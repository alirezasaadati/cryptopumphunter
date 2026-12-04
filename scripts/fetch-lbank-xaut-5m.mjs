import fs from "node:fs/promises";
import path from "node:path";

const BASE_URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = process.env.LBANK_SYMBOL || "XAUTUSDT";
const INTERVAL = "5m";
const INTERVAL_MS = 5 * 60 * 1000;
const DAYS = Number(process.env.BACKTEST_DAYS || 365);
const LIMIT = 1000;
const OUTPUT_DIR = "artifacts";
const OUTPUT_CSV = path.join(OUTPUT_DIR, "lbank-xautusdt-5m.csv");
const OUTPUT_META = path.join(OUTPUT_DIR, "lbank-xautusdt-5m-meta.json");

if (!Number.isInteger(DAYS) || DAYS < 1 || DAYS > 730) {
  throw new Error("BACKTEST_DAYS must be an integer between 1 and 730");
}
if (SYMBOL !== "XAUTUSDT") {
  throw new Error("This workflow is intentionally scoped to XAUTUSDT");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestChunk(startTime) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await fetch(BASE_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "ex-timestamp": String(Date.now() * 1_000_000)
        },
        body: JSON.stringify({
          category: "linear",
          symbol: SYMBOL,
          interval: INTERVAL,
          startTime,
          limit: LIMIT,
          type: "mark"
        }),
        signal: AbortSignal.timeout(20000)
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (payload.code !== 200 || !Array.isArray(payload.data?.list)) {
        throw new Error(`Unexpected LBank response: ${JSON.stringify(payload).slice(0, 500)}`);
      }
      return payload.data.list;
    } catch (error) {
      lastError = error;
      if (attempt < 5) await sleep(500 * attempt * attempt);
    }
  }
  throw lastError;
}

const endTime = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS - INTERVAL_MS;
const startTime = endTime - DAYS * 24 * 60 * 60 * 1000;
const byTimestamp = new Map();
let cursor = endTime;
let previousOldest = Infinity;
let page = 0;

while (cursor >= startTime) {
  const rows = await requestChunk(cursor);
  if (rows.length === 0) {
    console.log(`No more LBank candles before ${new Date(cursor).toISOString()}`);
    break;
  }

  const pageTimestamps = [];
  for (const row of rows) {
    const timestamp = Number(row.timestamp);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = Number(row.qty);
    if (![timestamp, open, high, low, close, volume].every(Number.isFinite)) continue;
    if (timestamp < startTime || timestamp > endTime) continue;
    byTimestamp.set(timestamp, { timestamp, open, high, low, close, volume });
    pageTimestamps.push(timestamp);
  }

  if (pageTimestamps.length === 0) {
    throw new Error(`LBank returned ${rows.length} rows but none were inside the requested time range`);
  }

  const oldest = Math.min(...pageTimestamps);
  if (oldest >= previousOldest) {
    throw new Error(`LBank pagination made no backward progress at ${new Date(oldest).toISOString()}`);
  }
  previousOldest = oldest;
  cursor = oldest - INTERVAL_MS;
  page += 1;
  console.log(`Page ${page}: fetched ${rows.length} rows; oldest=${new Date(oldest).toISOString()}; unique=${byTimestamp.size}`);
  await sleep(250);
}

const candles = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
if (candles.length < 500) {
  throw new Error(`Too few candles returned (${candles.length}); check LBank symbol/API response`);
}

const gaps = [];
for (let i = 1; i < candles.length; i += 1) {
  const delta = candles[i].timestamp - candles[i - 1].timestamp;
  if (delta > INTERVAL_MS) gaps.push({ from: candles[i - 1].timestamp, to: candles[i].timestamp, missingBars: Math.round(delta / INTERVAL_MS) - 1 });
}

await fs.mkdir(OUTPUT_DIR, { recursive: true });
const header = "timestamp,datetime_utc,open,high,low,close,volume";
const lines = candles.map((c) =>
  [c.timestamp, new Date(c.timestamp).toISOString(), c.open, c.high, c.low, c.close, c.volume].join(",")
);
await fs.writeFile(OUTPUT_CSV, [header, ...lines].join("\n") + "\n");

const metadata = {
  source: "LBank public linear futures Kline API",
  endpoint: BASE_URL,
  category: "linear",
  symbol: SYMBOL,
  interval: INTERVAL,
  priceType: "mark",
  requestedDays: DAYS,
  start: new Date(startTime).toISOString(),
  end: new Date(endTime).toISOString(),
  candleCount: candles.length,
  expectedCandleCount: Math.floor((endTime - startTime) / INTERVAL_MS) + 1,
  gapCount: gaps.length,
  gaps: gaps.slice(0, 100),
  csv: OUTPUT_CSV,
  note: "Data collection only; no orders are placed. Gaps are reported, not synthetically filled."
};
await fs.writeFile(OUTPUT_META, JSON.stringify(metadata, null, 2) + "\n");
console.log(JSON.stringify(metadata, null, 2));
