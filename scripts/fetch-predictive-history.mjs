// Fetch 30-day 5m historical Kraken Futures candles for isolated research backtests.
// This research-only provider does not alter the production bot's LBank market-data path.
import { writeFile } from "node:fs/promises";

const BASE = "https://futures.kraken.com";
const INTERVAL = "5m";
const INTERVAL_MS = 300_000;
const REQUEST_TIMEOUT_MS = 20_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function normalizeCandle(row) {
  const rawTime = Number(row?.time ?? row?.timestamp);
  const time = rawTime > 10_000_000_000 ? rawTime : rawTime * 1000;
  const candle = {
    time,
    open: Number(row?.open),
    high: Number(row?.high),
    low: Number(row?.low),
    close: Number(row?.close),
    volume: Number(row?.volume ?? 0)
  };
  if (![candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite) ||
      candle.time <= 0 || candle.open <= 0 || candle.low <= 0 ||
      candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) || candle.volume < 0) return null;
  return candle;
}

async function getCandles(symbol, fromSeconds, toSeconds) {
  const url = new URL(`/api/charts/v1/trade/${encodeURIComponent(symbol)}/${INTERVAL}`, BASE);
  url.search = new URLSearchParams({ from: String(fromSeconds), to: String(toSeconds) });
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await response.text();
  if (!response.ok) throw new Error(`${symbol} Kraken Charts HTTP ${response.status}: ${body.slice(0, 240)}`);
  const payload = JSON.parse(body);
  if (!Array.isArray(payload?.candles)) {
    throw new Error(`${symbol} Kraken Charts returned an invalid payload: ${body.slice(0, 240)}`);
  }
  return payload.candles.map(normalizeCandle).filter(Boolean);
}


async function getTopKrakenPerpetualSymbols(top) {
  const response = await fetch(`${BASE}/derivatives/api/v3/tickers`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { accept: "application/json" }
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Kraken tickers HTTP ${response.status}: ${body.slice(0, 240)}`);
  const payload = JSON.parse(body);
  if (payload?.result !== "success" || !Array.isArray(payload?.tickers)) {
    throw new Error("Kraken tickers endpoint returned an invalid payload");
  }
  return payload.tickers
    .filter(t => t?.tag === "perpetual" && /^(PF|PI)_[A-Z0-9]+USD$/.test(String(t.symbol || "")) && t.suspended !== true)
    .sort((a, b) => Number(b.volumeQuote ?? b.vol24h ?? 0) - Number(a.volumeQuote ?? a.vol24h ?? 0))
    .slice(0, top)
    .map(t => t.symbol);
}

export async function fetchSymbolHistory(symbol, { days = 30, now = Date.now() } = {}) {
  const end = Math.floor(now / INTERVAL_MS) * INTERVAL_MS - INTERVAL_MS;
  const start = Math.floor((now - days * 86_400_000) / INTERVAL_MS) * INTERVAL_MS;
  const maxCandlesPerRequest = 1_800; // Charts responses are capped at 2,000 rows; stay below the cap to avoid pagination gaps.
  const windowMs = (maxCandlesPerRequest - 1) * INTERVAL_MS;
  const all = new Map();
  let cursor = start;
  let pages = 0;

  while (cursor <= end) {
    const windowEnd = Math.min(end, cursor + windowMs);
    const rows = await getCandles(symbol, Math.floor(cursor / 1000), Math.floor(windowEnd / 1000));
    pages++;
    if (!rows.length) throw new Error(`${symbol} Kraken returned an empty page at ${cursor}`);
    const minTime = Math.min(...rows.map(c => c.time));
    const maxTime = Math.max(...rows.map(c => c.time));
    console.log(JSON.stringify({
      source: "kraken-futures", symbol, page: pages, rows: rows.length,
      minTime, maxTime, cursor, windowEnd
    }));
    for (const candle of rows) {
      if (candle.time >= start && candle.time <= end && candle.time + INTERVAL_MS <= now) {
        all.set(candle.time, candle);
      }
    }
    if (maxTime < cursor || minTime > windowEnd) {
      throw new Error(`${symbol} Kraken returned candles outside the requested time window`);
    }
    cursor = windowEnd + INTERVAL_MS;
    await sleep(150);
    if (pages > Math.ceil(days * 24 * 60 / 5 / maxCandlesPerRequest) + 2) {
      throw new Error(`${symbol} exceeded expected Kraken history page count`);
    }
  }

  const bars5m = [...all.values()].sort((a, b) => a.time - b.time);
  const minimumBars = Math.floor(days * 24 * 60 / 5 * 0.9);
  if (bars5m.length < minimumBars) {
    throw new Error(`${symbol} returned only ${bars5m.length} valid closed 5m candles; minimum is ${minimumBars}`);
  }
  return {
    symbol, bars5m, pages,
    firstTime: bars5m[0].time,
    lastTime: bars5m.at(-1).time
  };
}

const days = Math.max(5, Math.min(730, Number(arg("--days", "30")) || 30));
const top = Math.max(1, Math.min(10, Number(arg("--top", "10")) || 10));
const out = arg("--out", "predictive-history.json");
const requested = arg("--symbols", "");
// Kraken Futures contract symbols (multi-collateral USD perpetuals).
const fallback = [
  "PF_XBTUSD", "PF_ETHUSD", "PF_SOLUSD", "PF_XRPUSD", "PF_DOGEUSD",
  "PF_ADAUSD", "PF_LINKUSD", "PF_AVAXUSD", "PF_LTCUSD", "PF_BCHUSD"
];
let symbols;
if (requested) {
  symbols = requested.split(",").map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, top);
} else {
  try {
    symbols = await getTopKrakenPerpetualSymbols(top);
    if (!symbols.length) throw new Error("Kraken returned no eligible perpetual contracts");
    console.log(JSON.stringify({ source: "kraken-futures", selection: "top-perpetuals-by-24h-quote-volume", symbols }));
  } catch (error) {
    console.error("KRAKEN_UNIVERSE_FALLBACK", String(error?.message || error));
    symbols = fallback.slice(0, top);
  }
}

const datasets = [];
const failures = [];
for (const symbol of symbols) {
  try {
    const data = await fetchSymbolHistory(symbol, { days });
    datasets.push({ symbol, bars5m: data.bars5m });
    console.log(JSON.stringify({
      symbol, bars: data.bars5m.length, pages: data.pages,
      firstTime: data.firstTime, lastTime: data.lastTime
    }));
  } catch (error) {
    failures.push({ symbol, error: String(error?.message || error) });
    console.error("HISTORY_FETCH_FAILED", symbol, String(error?.message || error));
  }
}

if (datasets.length < Math.min(5, symbols.length)) {
  throw new Error(`Insufficient valid Kraken Futures history: ${datasets.length}/${symbols.length} symbols; minimum ${Math.min(5, symbols.length)}`);
}

await writeFile(out, JSON.stringify({
  metadata: {
    source: "Kraken Futures Charts API (trade OHLC)",
    interval: INTERVAL,
    daysRequested: days,
    selectedSymbols: symbols,
    successfulSymbols: datasets.map(d => d.symbol),
    failures,
    fetchedAt: Date.now()
  },
  datasets
}, null, 2) + "\n");
console.log(JSON.stringify({ output: out, successful: datasets.length, failed: failures.length }));
