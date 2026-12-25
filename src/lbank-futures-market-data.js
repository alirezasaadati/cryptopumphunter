const LBANK_BASE_URL = "https://openapi.lbank.com";
const LBANK_CATEGORY = "linear";

export const LBANK_FUTURES_CONFIG = Object.freeze({
  BASE_URL: LBANK_BASE_URL,
  CATEGORY: LBANK_CATEGORY,
  TICKERS_PATH: "/api/v3/market/tickers-full",
  SYMBOLS_PATH: "/api/v3/market/symbols",
  KLINE_PATH: "/api/v3/market/kline",
  MIN_QUOTE_TURNOVER: 1_000_000,
  REQUEST_TIMEOUT_MS: 10_000,
  MAX_ATTEMPTS: 3
});

const INTERVAL_MS = Object.freeze({
  "1m": 60_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000,
  "6h": 21_600_000, "8h": 28_800_000, "12h": 43_200_000,
  "1d": 86_400_000, "1w": 604_800_000
});

function timestampNs() {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

async function lbankPost(path, body, label, fetchImpl = fetch) {
  const retryable = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 526]);
  let lastError;
  for (let attempt = 1; attempt <= LBANK_FUTURES_CONFIG.MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetchImpl(LBANK_BASE_URL + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "ex-timestamp": timestampNs()
        },
        body: JSON.stringify({ category: LBANK_CATEGORY, ...body }),
        signal: AbortSignal.timeout(LBANK_FUTURES_CONFIG.REQUEST_TIMEOUT_MS)
      });
      const text = await response.text();
      if (!response.ok) {
        const detail = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
        lastError = new Error(`${label}: LBank HTTP ${response.status}${detail ? " — " + detail : ""}`);
        if (!retryable.has(response.status) || attempt === LBANK_FUTURES_CONFIG.MAX_ATTEMPTS) throw lastError;
      } else {
        let payload;
        try { payload = JSON.parse(text); }
        catch {
          const contentType = response.headers.get("content-type") || "unknown";
          const preview = text.replace(/<[^>]*>/g, " ").replace(/\\s+/g, " ").trim().slice(0, 160);
          lastError = new Error(`${label}: LBank returned invalid JSON (HTTP ${response.status}, content-type ${contentType}${preview ? ", body: " + preview : ", empty body"}).`);
          if (attempt === LBANK_FUTURES_CONFIG.MAX_ATTEMPTS) throw lastError;
          await new Promise(resolve => setTimeout(resolve, Math.min(6_000, 400 * (2 ** (attempt - 1)))));
          continue;
        }
        if (Number(payload?.code) !== 200) {
          throw new Error(`${label}: LBank API error ${payload?.code ?? "unknown"} — ${String(payload?.message || "request failed").slice(0, 180)}`);
        }
        return payload;
      }
    } catch (error) {
      lastError = error;
      if (attempt === LBANK_FUTURES_CONFIG.MAX_ATTEMPTS) break;
      const httpStatus = Number(error?.message?.match(/LBank HTTP (\d+)/)?.[1]);
      if (error?.message?.includes("LBank API error") || error?.message?.includes("invalid JSON") ||
          (Number.isFinite(httpStatus) && httpStatus > 0 && !retryable.has(httpStatus))) break;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(6_000, 400 * (2 ** (attempt - 1)))));
  }
  throw lastError || new Error(label + ": LBank request failed.");
}

function rawTickerFields(item) {
  return {
    symbol: String(item?.s ?? item?.symbol ?? "").trim().toUpperCase(),
    last: Number(item?.c ?? item?.lastPrice ?? item?.last),
    open24: Number(item?.o ?? item?.openPrice24),
    turnover: Number(item?.u ?? item?.turnover24 ?? item?.turnover),
    change: Number(item?.p ?? item?.price24hPcnt),
    funding: Number(item?.f ?? item?.fundingRate)
  };
}

export function isLbankLinearPerpetualTicker(item) {
  const t = rawTickerFields(item);
  return /^[A-Z0-9]+USDT$/.test(t.symbol) &&
    Number.isFinite(t.last) && t.last > 0 &&
    Number.isFinite(t.turnover) && t.turnover >= LBANK_FUTURES_CONFIG.MIN_QUOTE_TURNOVER;
}

// LBank's linear contract metadata identifies category/base/quote/status but does
// not reliably declare whether an underlying is crypto or a tokenized stock.
// Fail closed: only vetted crypto underlyings are admitted to automatic signals.
const VERIFIED_CRYPTO_BASES = new Set([
  "BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "DOGE", "AVAX", "TRX", "TON",
  "LINK", "DOT", "LTC", "BCH", "ETC", "ATOM", "NEAR", "APT", "ARB", "OP", "SUI", "SEI",
  "INJ", "TIA", "FIL", "ICP", "AAVE", "UNI", "MKR", "CRV", "SNX", "COMP", "SUSHI", "DYDX",
  "GMX", "RUNE", "EGLD", "ALGO", "VET", "FTM", "FET", "RENDER", "RNDR", "GRT", "OCEAN",
  "AI", "TAO", "WLD", "JUP", "PYTH", "WIF", "PEPE", "SHIB", "FLOKI", "BONK", "BRETT",
  "ORDI", "SATS", "1000SATS", "STX", "KAS", "QNT", "ZEC", "XMR", "DASH", "ENS", "LDO",
  "PENDLE", "ONDO", "ENA", "ETHFI", "STRK", "ZK", "BLUR", "APE", "MANA", "SAND", "AXS",
  "CHZ", "FLOW", "THETA", "KAVA", "EOS", "IOTA", "XTZ", "NEO", "WAVES", "ZIL", "1INCH",
  "BAT", "ZRX", "YFI", "BAL", "BAND", "COTI", "DENT", "HOT", "ICX", "ONT", "RVN", "SC",
  "STORJ", "ANKR", "CELO", "MINA", "ROSE", "AR", "JASMY", "GMT", "GALA", "IMX", "ILV",
  "KSM", "MANTA", "POL", "MATIC", "STRAX", "BOME", "NOT", "IO", "ZRO", "EIGEN", "W", "MNT",
  "USDC", "USDT", "DAI", "FDUSD", "TUSD", "USDE", "USDD", "PYUSD"
]);

export function isCryptoPerpetualSymbol(symbol) {
  const normalized = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Z0-9]+USDT$/.test(normalized)) return false;
  const base = normalized.slice(0, -4);
  return VERIFIED_CRYPTO_BASES.has(base);
}

export function normalizeLbankFuturesTicker(item) {
  const t = rawTickerFields(item);
  if (!/^[A-Z0-9]+USDT$/.test(t.symbol) || !Number.isFinite(t.last) || t.last <= 0) return null;
  return {
    symbol: t.symbol,
    last: t.last,
    quoteVolume: Number.isFinite(t.turnover) ? t.turnover : 0,
    priceChangePercent: Number.isFinite(t.change) ? Number((t.change * 100).toFixed(8)) : 0,
    premium: { lastFundingRate: Number.isFinite(t.funding) ? t.funding : null },
    exchange: "LBank"
  };
}

export async function getLbankFuturesUniverse(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const [tickerPayload, symbolPayload] = await Promise.all([
    lbankPost(LBANK_FUTURES_CONFIG.TICKERS_PATH, {}, "LBank linear futures tickers", fetchImpl),
    lbankPost(LBANK_FUTURES_CONFIG.SYMBOLS_PATH, {}, "LBank linear futures contract list", fetchImpl)
  ]);
  const tickers = tickerPayload?.data?.list;
  const contracts = symbolPayload?.data?.list;
  if (!Array.isArray(tickers)) throw new Error("LBank returned an invalid linear futures ticker list.");
  if (!Array.isArray(contracts)) throw new Error("LBank returned an invalid linear futures contract list.");
  const activeSymbols = new Set(contracts.filter(item =>
    String(item?.category || "linear").toLowerCase() === "linear" &&
    Number(item?.state) === 1 &&
    String(item?.status || "online").toLowerCase() === "online"
  ).map(item => String(item?.symbol || "").trim().toUpperCase()));
  const normalized = tickers
    .filter(item => activeSymbols.has(rawTickerFields(item).symbol))
    .filter(isLbankLinearPerpetualTicker)
    .filter(item => isCryptoPerpetualSymbol(rawTickerFields(item).symbol))
    .map(normalizeLbankFuturesTicker)
    .filter(Boolean)
    .sort((a, b) => b.quoteVolume - a.quoteVolume);
  if (!normalized.length) throw new Error("LBank returned no active USDT linear perpetuals meeting the minimum 24H quote-turnover threshold.");
  return normalized;
}

export async function getLbankFuturesCandles(symbol, interval, options = {}) {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Z0-9]+USDT$/.test(normalizedSymbol)) {
    throw new Error("Invalid LBank linear perpetual symbol for candle request.");
  }
  const intervalMs = INTERVAL_MS[interval];
  if (!intervalMs) throw new Error("Unsupported LBank candle interval: " + interval);
  const payload = await lbankPost(
    LBANK_FUTURES_CONFIG.KLINE_PATH,
    { symbol: normalizedSymbol, interval, limit: options.limit || 300, type: "mark" },
    `LBank ${normalizedSymbol} ${interval} Mark Price candles`,
    options.fetchImpl || fetch
  );
  const rows = payload?.data?.list;
  if (!Array.isArray(rows)) throw new Error(`LBank returned an invalid ${normalizedSymbol} ${interval} candle list.`);
  const now = options.now ?? Date.now();
  const candles = rows.map(row => ({
    time: Number(row.timestamp),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.qty ?? row.amount ?? 0)
  })).filter(c =>
    [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
    c.time > 0 && c.open > 0 && c.low > 0 && c.high >= c.low &&
    c.open >= c.low && c.open <= c.high && c.close >= c.low && c.close <= c.high &&
    c.volume >= 0 && c.time + intervalMs <= now
  ).sort((a, b) => a.time - b.time);
  return [...new Map(candles.map(c => [c.time, c])).values()].slice(-300);
}

export function normalizeLbankFuturesUnderlying(symbol) {
  return String(symbol || "").trim().toUpperCase().replace(/USDT$/, "");
}
