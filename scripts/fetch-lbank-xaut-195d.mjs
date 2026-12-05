import fs from "node:fs/promises";
import path from "node:path";

const URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = "XAUTUSDT";
const DAYS = Number(process.env.BACKTEST_DAYS || 195);
const INTERVALS = [{ name: "2h", minutes: 120 }, { name: "4h", minutes: 240 }];
const LIMIT = 1000;
const OUT = "artifacts/market-data";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
if (!Number.isInteger(DAYS) || DAYS < 185 || DAYS > 365) throw new Error("BACKTEST_DAYS must be 185..365");

async function requestChunk(interval, cursor) {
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
          category: "linear", symbol: SYMBOL, interval,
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

async function fetchInterval({ name, minutes }) {
  const intervalMs = minutes * 60_000;
  const end = Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs;
  const start = end - DAYS * 86_400_000;
  const candles = new Map();
  let cursor = end, previous = Infinity, page = 0;
  while (cursor >= start) {
    const rows = await requestChunk(name, cursor);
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
    if (!timestamps.length) throw new Error(name + " page contained no in-range XAUTUSDT candles");
    const oldest = Math.min(...timestamps);
    if (oldest >= previous) throw new Error(name + " pagination stalled at " + new Date(oldest).toISOString());
    previous = oldest;
    cursor = oldest - intervalMs;
    page++;
    console.log("XAUTUSDT " + name + " page " + page + " | oldest " +
      new Date(oldest).toISOString() + " | bars " + candles.size);
    await sleep(300);
  }
  const rows = [...candles.values()].sort((a, b) => a.timestamp - b.timestamp);
  const minimum = Math.floor(DAYS * 24 * 60 / minutes) - 10;
  if (rows.length < minimum) throw new Error(name + " insufficient history: " + rows.length + " / " + minimum);
  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const missing = Math.round((rows[i].timestamp - rows[i - 1].timestamp) / intervalMs) - 1;
    if (missing > 0) gaps.push({ from: rows[i - 1].timestamp, to: rows[i].timestamp, missingBars: missing });
  }
  const csv = [
    "timestamp,datetime_utc,open,high,low,close,volume",
    ...rows.map(c => [c.timestamp, new Date(c.timestamp).toISOString(), c.open, c.high, c.low, c.close, c.volume].join(","))
  ].join("\n") + "\n";
  await fs.writeFile(path.join(OUT, "xautusdt-" + name + ".csv"), csv);
  return {
    interval: name, priceType: "mark", candles: rows.length,
    start: new Date(rows[0].timestamp).toISOString(),
    end: new Date(rows.at(-1).timestamp + intervalMs).toISOString(),
    gapCount: gaps.length, gaps: gaps.slice(0, 100)
  };
}

await fs.mkdir(OUT, { recursive: true });
const results = [];
for (const interval of INTERVALS) results.push(await fetchInterval(interval));
const manifest = {
  source: "LBank linear futures Mark Price Kline API",
  symbol: SYMBOL, requestedDays: DAYS, results
};
await fs.writeFile(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("FETCH_SUMMARY " + JSON.stringify(manifest));
