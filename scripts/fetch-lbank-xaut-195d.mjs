import fs from "node:fs/promises";
import path from "node:path";

const URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = "XAUTUSDT";
const DAYS = Number(process.env.BACKTEST_DAYS || 195);
const INTERVAL_MS = 300_000;
const LIMIT = 1000;
const OUT = "artifacts/market-data";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
if (!Number.isInteger(DAYS) || DAYS < 185 || DAYS > 365) throw new Error("BACKTEST_DAYS must be 185..365");

async function requestChunk(cursor) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "ex-timestamp": String(Date.now() * 1_000_000)
        },
        body: JSON.stringify({
          category: "linear", symbol: SYMBOL, interval: "5m",
          startTime: cursor, limit: LIMIT, type: "mark"
        }),
        signal: AbortSignal.timeout(25_000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (payload.code !== 200 || !Array.isArray(payload.data?.list)) {
        throw new Error("Unexpected LBank response: " + JSON.stringify(payload).slice(0, 300));
      }
      return payload.data.list;
    } catch (error) {
      lastError = error;
      if (attempt < 5) await sleep(attempt * attempt * 700);
    }
  }
  throw lastError;
}

const end = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS - INTERVAL_MS;
const start = end - DAYS * 86_400_000;
const candles = new Map();
let cursor = end, previous = Infinity, page = 0;
while (cursor >= start) {
  const rows = await requestChunk(cursor);
  if (!rows.length) break;
  const timestamps = [];
  for (const row of rows) {
    const candle = {
      timestamp: Number(row.timestamp), open: Number(row.open),
      high: Number(row.high), low: Number(row.low),
      close: Number(row.close), volume: Number(row.qty ?? row.amount ?? 0)
    };
    if (!Object.values(candle).every(Number.isFinite) ||
        candle.timestamp < start || candle.timestamp > end) continue;
    candles.set(candle.timestamp, candle);
    timestamps.push(candle.timestamp);
  }
  if (!timestamps.length) throw new Error("LBank page contained no in-range XAUTUSDT candles");
  const oldest = Math.min(...timestamps);
  if (oldest >= previous) throw new Error("LBank pagination stalled at " + new Date(oldest).toISOString());
  previous = oldest;
  cursor = oldest - INTERVAL_MS;
  page++;
  console.log("XAUTUSDT page " + page + " | oldest " + new Date(oldest).toISOString() + " | bars " + candles.size);
  await sleep(250);
}
const rows = [...candles.values()].sort((a, b) => a.timestamp - b.timestamp);
if (rows.length < 5_000) throw new Error("Insufficient XAUTUSDT history: " + rows.length);
const gaps = [];
for (let i = 1; i < rows.length; i++) {
  const missing = Math.round((rows[i].timestamp - rows[i - 1].timestamp) / INTERVAL_MS) - 1;
  if (missing > 0) gaps.push({ from: rows[i - 1].timestamp, to: rows[i].timestamp, missingBars: missing });
}
await fs.mkdir(OUT, { recursive: true });
const csv = [
  "timestamp,datetime_utc,open,high,low,close,volume",
  ...rows.map(c => [c.timestamp, new Date(c.timestamp).toISOString(), c.open, c.high, c.low, c.close, c.volume].join(","))
].join("\n") + "\n";
await fs.writeFile(path.join(OUT, "xautusdt-5m.csv"), csv);
const manifest = {
  source: "LBank linear futures Mark Price Kline API",
  symbol: SYMBOL, interval: "5m", requestedDays: DAYS,
  start: new Date(rows[0].timestamp).toISOString(),
  end: new Date(rows.at(-1).timestamp).toISOString(),
  candles: rows.length, gapCount: gaps.length, gaps: gaps.slice(0, 100)
};
await fs.writeFile(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("FETCH_SUMMARY " + JSON.stringify(manifest));
