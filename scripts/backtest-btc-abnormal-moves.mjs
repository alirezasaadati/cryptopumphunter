import { evaluateBitcoinAbnormalMovement } from "../src/bitcoin-sharp-move-alert.js";

const symbol = "BTCUSDT";
const interval = "5m";
const intervalMs = 5 * 60_000;
const backtestDays = Number(process.env.BTC_BACKTEST_DAYS || 90);
const now = Date.now();
const backtestStart = now - backtestDays * 86_400_000;
const fetchStart = backtestStart - 300 * intervalMs;

async function fetchCandles() {
  const candles = [];
  let cursor = fetchStart;
  while (cursor < now) {
    const url = new URL("https://api.binance.com/api/v3/klines");
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("startTime", String(cursor));
    url.searchParams.set("endTime", String(now));
    url.searchParams.set("limit", "1000");

    let response;
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch(url);
      if (response.ok) break;
      if (response.status !== 429 && response.status < 500) {
        throw new Error(`Binance API error ${response.status}: ${await response.text()}`);
      }
      await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
    }
    if (!response?.ok) throw new Error(`Binance API failed after retries: ${response?.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length === 0) break;

    for (const row of rows) {
      candles.push({
        time: Number(row[0]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5])
      });
    }
    const next = Number(rows.at(-1)[0]) + intervalMs;
    if (next <= cursor) throw new Error("Binance pagination did not advance");
    cursor = next;
    if (rows.length < 1000) break;
  }
  return [...new Map(candles.map(c => [c.time, c])).values()]
    .sort((a, b) => a.time - b.time);
}

const candles = await fetchCandles();
const testCandles = candles.filter(c => c.time >= backtestStart && c.time + intervalMs <= now);
if (testCandles.length < 1000) {
  throw new Error(`Insufficient BTCUSDT history: received ${testCandles.length} candles`);
}

const counts = { INITIAL: 0, CONFIRMED: 0, CRITICAL: 0, REVERSED: 0, EXPIRE: 0 };
const reversalByStage = { initial: 0, confirmed: 0, critical: 0 };
let active = null;
let lastEventTime = null;

for (let i = 300; i < candles.length; i++) {
  const candle = candles[i];
  const scanTime = candle.time + intervalMs;
  if (scanTime < backtestStart || scanTime > now) continue;
  const event = evaluateBitcoinAbnormalMovement(candles.slice(0, i + 1), active, scanTime);
  if (!counts.hasOwnProperty(event.action) || event.action === "NONE") continue;
  counts[event.action]++;
  lastEventTime = scanTime;

  if (event.action === "INITIAL") {
    active = event.movement;
  } else if (event.action === "CONFIRMED") {
    active = { ...event.movement, stage: 2 };
  } else if (event.action === "CRITICAL") {
    active = { ...event.movement, stage: 3 };
  } else if (event.action === "REVERSED") {
    reversalByStage[active.stage === 1 ? "initial" : active.stage === 2 ? "confirmed" : "critical"]++;
    active = null;
  } else if (event.action === "EXPIRE") {
    active = null;
  }
}

const report = {
  symbol,
  interval,
  periodDays: backtestDays,
  from: new Date(backtestStart).toISOString(),
  to: new Date(now).toISOString(),
  candles: testCandles.length,
  alerts: counts,
  reversalsByStage: reversalByStage,
  activeMovementAtEnd: active ? { direction: active.direction, stage: active.stage, startedAt: new Date(active.startedAt).toISOString() } : null,
  caveat: "Historical event-frequency and reversal analysis only; not a profitability test or proof of predictive accuracy."
};
console.log("BTC_ABNORMAL_MOVEMENT_BACKTEST");
console.log(JSON.stringify(report, null, 2));
