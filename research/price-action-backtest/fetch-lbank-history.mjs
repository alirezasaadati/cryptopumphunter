import fs from "node:fs/promises";
import path from "node:path";

const URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = process.env.BACKTEST_SYMBOL || "BTCUSDT";
const DAYS = Number(process.env.BACKTEST_DAYS || 180);
const INTERVAL = "15m";
const INTERVAL_MS = 15 * 60_000;
const LIMIT = 1000;
const OUT = "artifacts/lbank-pa-backtest";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

if (!Number.isInteger(DAYS) || DAYS < 30 || DAYS > 365) {
  throw new Error("BACKTEST_DAYS must be between 30 and 365");
}

async function requestChunk(cursor) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "ex-timestamp": String(BigInt(Date.now()) * 1_000_000n)
        },
        body: JSON.stringify({
          category: "linear",
          symbol: SYMBOL,
          interval: INTERVAL,
          startTime: cursor,
          limit: LIMIT,
          type: "mark"
        }),
        signal: AbortSignal.timeout(25_000)
      });
      if (!response.ok) throw new Error("LBank HTTP " + response.status);
      const payload = await response.json();
      if (Number(payload.code) !== 200 || !Array.isArray(payload.data?.list)) {
        throw new Error("Unexpected LBank response: " + JSON.stringify(payload).slice(0, 400));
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
let cursor = end;
let previousOldest = Infinity;
let page = 0;

while (cursor >= start) {
  const rows = await requestChunk(cursor);
  if (!rows.length) break;

  const timestamps = [];
  for (const row of rows) {
    const c = {
      time: Number(row.timestamp),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.qty ?? row.amount ?? 0)
    };
    if (
      ![c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) ||
      c.time < start || c.time > end ||
      c.open <= 0 || c.low <= 0 || c.high < Math.max(c.open, c.close) ||
      c.low > Math.min(c.open, c.close)
    ) continue;
    candles.set(c.time, c);
    timestamps.push(c.time);
  }

  if (!timestamps.length) throw new Error("LBank returned no in-range " + SYMBOL + " 15m candles.");
  const oldest = Math.min(...timestamps);
  if (oldest >= previousOldest) throw new Error("LBank pagination stalled at " + new Date(oldest).toISOString());
  previousOldest = oldest;
  cursor = oldest - INTERVAL_MS;
  page++;
  console.log(SYMBOL + " 15m page " + page + " | oldest " +
    new Date(oldest).toISOString() + " | total bars " + candles.size);
  await sleep(300);
}

const rows = [...candles.values()].sort((a, b) => a.time - b.time);
const minimum = Math.floor(DAYS * 24 * 4 * 0.97);
if (rows.length < minimum) {
  throw new Error("Insufficient LBank history: " + rows.length + " / minimum " + minimum);
}
const gaps = [];
for (let i = 1; i < rows.length; i++) {
  const missing = Math.round((rows[i].time - rows[i - 1].time) / INTERVAL_MS) - 1;
  if (missing > 0) gaps.push({
    from: rows[i - 1].time,
    to: rows[i].time,
    missingBars: missing
  });
}

await fs.mkdir(OUT, { recursive: true });
const csv = [
  "time,datetime_utc,open,high,low,close,volume",
  ...rows.map(c => [
    c.time, new Date(c.time).toISOString(),
    c.open, c.high, c.low, c.close, c.volume
  ].join(","))
].join("\n") + "\n";
await fs.writeFile(path.join(OUT, "btc-usdt-15m.csv"), csv);

const manifest = {
  source: "LBank linear futures Mark Price Kline API",
  category: "linear",
  symbol: SYMBOL,
  interval: INTERVAL,
  requestedDays: DAYS,
  candles: rows.length,
  start: new Date(rows[0].time).toISOString(),
  end: new Date(rows.at(-1).time + INTERVAL_MS).toISOString(),
  gapCount: gaps.length,
  gaps: gaps.slice(0, 200)
};
await fs.writeFile(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("LBANK_PA_FETCH_SUMMARY " + JSON.stringify(manifest));
