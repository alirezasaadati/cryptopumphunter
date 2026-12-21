import { evaluateBitcoinAbnormalMovement } from "../src/bitcoin-sharp-move-alert.js";

const symbol = "BTCUSDT";
const interval = "5m";
const intervalMs = 5 * 60_000;
const confirmationInterval = "15m";
const confirmationIntervalMs = 15 * 60_000;
const backtestDays = Number(process.env.BTC_BACKTEST_DAYS || 90);
const now = Date.now();
const backtestStart = now - backtestDays * 86_400_000;
const endpoint = "https://openapi.lbank.com/api/v3/market/kline";

async function fetchCandlePage(startTime, candleInterval) {
  const body = { category: "linear", symbol, interval: candleInterval, type: "mark", startTime, limit: 1000 };
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "ex-timestamp": (BigInt(Date.now()) * 1_000_000n).toString()
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000)
      });
      const raw = await response.text();
      if (!response.ok) throw new Error(`LBank HTTP ${response.status}: ${raw.slice(0, 250)}`);
      const payload = JSON.parse(raw);
      if (Number(payload?.code) !== 200 || !Array.isArray(payload?.data?.list)) {
        throw new Error(`LBank API error: ${payload?.code ?? "unknown"} ${payload?.message ?? ""}`);
      }
      return payload.data.list.map(row => ({
        time: Number(row.timestamp), open: Number(row.open), high: Number(row.high),
        low: Number(row.low), close: Number(row.close), volume: Number(row.qty ?? row.amount ?? 0)
      })).filter(c =>
        [c.time, c.open, c.high, c.low, c.close].every(Number.isFinite) &&
        c.time > 0 && c.time <= now && c.open > 0 && c.low > 0 &&
        c.high >= c.low && c.open >= c.low && c.open <= c.high &&
        c.close >= c.low && c.close <= c.high
      );
    } catch (error) {
      lastError = error;
      if (attempt === 4) break;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError || new Error("LBank candle request failed.");
}

// LBank returns up to 1000 candles backwards from startTime. Avoid passing
// startTime and endTime together, which previously produced sparse history.
async function fetchCandles(candleInterval, candleIntervalMs) {
  const all = [];
  const fetchStart = backtestStart - 300 * candleIntervalMs;
  let cursor = now;
  let previousOldest = Infinity;
  const maxPages = Math.ceil((backtestDays * 24 * 60) / (1000 * (candleIntervalMs / 60_000))) + 3;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const page = await fetchCandlePage(cursor, candleInterval);
    if (!page.length) throw new Error(`LBank returned an empty BTCUSDT page at cursor ${cursor}`);
    all.push(...page);
    const oldest = Math.min(...page.map(c => c.time));
    if (oldest >= previousOldest) {
      throw new Error(`LBank pagination did not move backward (oldest=${oldest}, previous=${previousOldest})`);
    }
    previousOldest = oldest;
    if (oldest <= fetchStart) break;
    cursor = oldest - 1;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  const unique = [...new Map(all.map(c => [c.time, c])).values()].sort((a, b) => a.time - b.time);
  if (!unique.length || unique[0].time > fetchStart) {
    throw new Error(`LBank history does not reach warm-up start; oldest candle=${unique[0]?.time ?? "none"}`);
  }
  return unique;
}

const [candles, confirmationCandles] = await Promise.all([
  fetchCandles(interval, intervalMs),
  fetchCandles(confirmationInterval, confirmationIntervalMs)
]);
const testCandles = candles.filter(c => c.time >= backtestStart && c.time + intervalMs <= now);
if (testCandles.length < 1000) {
  throw new Error(`Insufficient LBank BTCUSDT history: received ${testCandles.length} closed candles`);
}

const counts = { INITIAL: 0, CONFIRMED: 0, CRITICAL: 0, REVERSED: 0, EXPIRE: 0 };
const reversalsByStage = { initial: 0, confirmed: 0, critical: 0 };
let active = null;
let confirmationIndex = 0;
for (let i = 300; i < candles.length; i++) {
  const candle = candles[i];
  const scanTime = candle.time + intervalMs;
  if (scanTime < backtestStart || scanTime > now) continue;
  while (confirmationIndex < confirmationCandles.length &&
         confirmationCandles[confirmationIndex].time + confirmationIntervalMs <= scanTime) {
    confirmationIndex++;
  }
  const closedConfirmationCandles = confirmationCandles.slice(0, confirmationIndex);
  const event = evaluateBitcoinAbnormalMovement(
    candles.slice(0, i + 1), closedConfirmationCandles, active, scanTime
  );
  if (event.action === "NONE" || !Object.hasOwn(counts, event.action)) continue;
  counts[event.action]++;
  if (event.action === "INITIAL") active = event.movement;
  else if (event.action === "CONFIRMED") active = { ...event.movement, stage: 2 };
  else if (event.action === "CRITICAL") active = { ...event.movement, stage: 3 };
  else if (event.action === "REVERSED") {
    reversalsByStage[active.stage === 1 ? "initial" : active.stage === 2 ? "confirmed" : "critical"]++;
    active = null;
  } else if (event.action === "EXPIRE") active = null;
}

console.log("BTC_ABNORMAL_MOVEMENT_BACKTEST");
console.log(JSON.stringify({
  exchange: "LBank Futures", category: "linear", symbol, interval,
  confirmationInterval, priceType: "mark",
  periodDays: backtestDays, from: new Date(backtestStart).toISOString(),
  to: new Date(now).toISOString(), candles: testCandles.length, alerts: counts,
  reversalsByStage,
  activeMovementAtEnd: active ? {
    direction: active.direction, stage: active.stage, startedAt: new Date(active.startedAt).toISOString()
  } : null,
  caveat: "Historical event-frequency and reversal analysis only; not a profitability test or proof of predictive accuracy."
}, null, 2));
