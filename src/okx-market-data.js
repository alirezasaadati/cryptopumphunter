const OKX_BASE_URL = "https://www.okx.com";
const REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_MIN_QUOTE_VOLUME = 2_500_000;
const MAX_TICKER_AGE_MS = 120_000;
const HOUR_MS = 60 * 60 * 1000;

const OKX_MIN_REQUEST_INTERVAL_MS = 250;
const OKX_MAX_RATE_LIMIT_RETRIES = 3;
let okxRequestQueue = Promise.resolve();
let nextOkxRequestAt = 0;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function rateLimitedFetch(url) {
  const request = okxRequestQueue.then(async () => {
    const waitMs = Math.max(0, nextOkxRequestAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    try {
      return await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } finally {
      nextOkxRequestAt = Date.now() + OKX_MIN_REQUEST_INTERVAL_MS;
    }
  });
  okxRequestQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function okxJson(path, label) {
  let response;
  let body = "";
  for (let attempt = 0; attempt <= OKX_MAX_RATE_LIMIT_RETRIES; attempt++) {
    response = await rateLimitedFetch(`${OKX_BASE_URL}${path}`);
    body = await response.text();
    if (response.status !== 429) break;
    if (attempt === OKX_MAX_RATE_LIMIT_RETRIES) break;
    const retryAfter = Number(response.headers.get("Retry-After"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(5000, retryAfter * 1000)
      : 500 * (2 ** attempt);
    await sleep(delay);
  }
  if (!response.ok) {
    const detail = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    throw new Error(`${label}: HTTP ${response.status}${detail ? ` — ${detail}` : ""}`);
  }
  let data;
  try { data = JSON.parse(body); }
  catch { throw new Error(`${label}: invalid JSON response.`); }
  if (data?.code !== "0" || !Array.isArray(data?.data)) {
    throw new Error(`${label}: OKX API error ${data?.code || "unknown"} — ${data?.msg || "invalid data"}`);
  }
  return data.data;
}

export async function getOkxPerpetualUniverse({ minQuoteVolume = DEFAULT_MIN_QUOTE_VOLUME, now = Date.now() } = {}) {
  const [instruments, tickers] = await Promise.all([
    okxJson("/api/v5/public/instruments?instType=SWAP", "OKX SWAP instruments"),
    okxJson("/api/v5/market/tickers?instType=SWAP", "OKX SWAP tickers")
  ]);
  const tickerById = new Map(tickers.map(item => [item.instId, item]));
  const universe = instruments
    .filter(item => item.state === "live" && item.settleCcy === "USDT" && /^[A-Z0-9]+-USDT-SWAP$/.test(item.instId || ""))
    .map(item => {
      const ticker = tickerById.get(item.instId);
      const baseVolume24h = Number(ticker?.volCcy24h);
      const last = Number(ticker?.last);
      const tickerTs = Number(ticker?.ts);
      const quoteVolume = baseVolume24h * last;
      if (!ticker || !Number.isFinite(quoteVolume) || quoteVolume < minQuoteVolume ||
          !Number.isFinite(last) || last <= 0 || !Number.isFinite(tickerTs) ||
          tickerTs > now + 30_000 || now - tickerTs > MAX_TICKER_AGE_MS) return null;
      return {
        symbol: item.instId,
        exchange: "OKX",
        last,
        quoteVolume,
        priceChangePercent: Number(ticker.open24h) > 0
          ? ((last / Number(ticker.open24h)) - 1) * 100 : 0,
        fundingRate: null
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.quoteVolume - a.quoteVolume);
  if (!universe.length) throw new Error("OKX returned no eligible live USDT perpetual swaps with fresh ticker volume.");
  return universe;
}

export async function getOkxClosedCandles(instId, { bar = "1H", limit = 300, now = Date.now() } = {}) {
  if (!/^[A-Z0-9]+-USDT-SWAP$/.test(String(instId || ""))) {
    throw new Error("Invalid OKX USDT perpetual instrument ID.");
  }
  if (!["1H", "4H", "15m", "1D"].includes(bar)) throw new Error("Unsupported OKX candle interval.");
  const safeLimit = Math.max(60, Math.min(300, Math.trunc(Number(limit) || 300)));
  const rows = await okxJson(
    `/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${encodeURIComponent(bar)}&limit=${safeLimit}`,
    `OKX ${instId} ${bar} candles`
  );
  const intervalMs = bar === "1H" ? HOUR_MS : bar === "4H" ? 4 * HOUR_MS : bar === "15m" ? 15 * 60 * 1000 : 24 * HOUR_MS;
  return rows.map(row => ({
    time: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    confirm: String(row[8] ?? "0")
  })).filter(c =>
    Number.isFinite(c.time) && Number.isFinite(c.open) && Number.isFinite(c.high) &&
    Number.isFinite(c.low) && Number.isFinite(c.close) && c.close > 0 &&
    c.high >= c.low && c.low > 0 && Number.isFinite(c.volume) && c.volume >= 0 &&
    c.confirm === "1" && c.time + intervalMs <= now
  ).sort((a, b) => a.time - b.time).slice(-safeLimit);
}
