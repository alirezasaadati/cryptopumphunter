import { evaluateBitcoinAbnormalMovement } from "../src/bitcoin-sharp-move-alert.js";

const symbol = "BTCUSDT";
const interval = "1m";
const intervalMs = 60_000;
const backtestDays = Number(process.env.BTC_EARLY_BACKTEST_DAYS || 90);
const now = Date.now();
const backtestStart = now - backtestDays * 86_400_000;
const fetchStart = backtestStart - 300 * intervalMs;
const endpoint = "https://openapi.lbank.com/api/v3/market/kline";

async function fetchCandlePage(startTime) {
  const body = { category: "linear", symbol, interval, type: "mark", startTime, limit: 1000 };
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
        [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
        c.time > 0 && c.time <= now && c.open > 0 && c.low > 0 &&
        c.high >= c.low && c.open >= c.low && c.open <= c.high &&
        c.close >= c.low && c.close <= c.high && c.volume >= 0
      );
    } catch (error) {
      lastError = error;
      if (attempt === 4) break;
      await new Promise(resolve => setTimeout(resolve, 800 * attempt));
    }
  }
  throw lastError || new Error("LBank 1m candle request failed.");
}

async function fetchCandles() {
  const all = [];
  let cursor = now;
  let previousOldest = Infinity;
  const maxPages = Math.ceil((backtestDays * 24 * 60) / 1000) + 4;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const page = await fetchCandlePage(cursor);
    if (!page.length) throw new Error(`LBank returned an empty BTCUSDT 1m page at cursor ${cursor}`);
    all.push(...page);
    const oldest = Math.min(...page.map(c => c.time));
    if (oldest >= previousOldest) {
      throw new Error(`LBank pagination did not move backward (oldest=${oldest}, previous=${previousOldest})`);
    }
    previousOldest = oldest;
    if (oldest <= fetchStart) break;
    cursor = oldest - 1;
    await new Promise(resolve => setTimeout(resolve, 180));
  }
  const unique = [...new Map(all.map(c => [c.time, c])).values()].sort((a, b) => a.time - b.time);
  if (!unique.length || unique[0].time > fetchStart) {
    throw new Error(`LBank history does not reach warm-up start; oldest candle=${unique[0]?.time ?? "none"}`);
  }
  return unique;
}

function atrPercent(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    ranges.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const sample = ranges.slice(-period);
  return sample.reduce((sum, value) => sum + value, 0) / sample.length / candles.at(-1).close * 100;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

// Candidate Stage 0: bullish one-minute impulse + local high breakout + volume expansion.
// It is intentionally a risk warning for SHORT exposure, not a trend-change or trade signal.
function detectEarlyShortRisk(candles, index) {
  if (index < 25) return null;
  const sample = candles.slice(0, index + 1);
  const current = sample.at(-1);
  const previous = sample.at(-2);
  const atr = atrPercent(sample.slice(-30), 14);
  if (!Number.isFinite(atr)) return null;
  const change = (current.close - previous.close) / previous.close * 100;
  const prior = sample.slice(-6, -1);
  const priorHigh = Math.max(...prior.map(c => c.high));
  const volumeBaseline = median(sample.slice(-21, -1).map(c => c.volume).filter(v => v > 0));
  const volumeExpansion = volumeBaseline > 0 ? current.volume >= volumeBaseline * 1.25 : true;
  const impulse = change >= Math.max(0.12, atr * 1.8);
  const breakout = current.close > priorHigh;
  if (!impulse || !breakout || !volumeExpansion) return null;
  return { time: current.time + intervalMs, price: current.close, change, atr, volumeExpansion };
}

function aggregate5m(candles) {
  const groups = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / 300_000) * 300_000;
    const group = groups.get(bucket) || [];
    group.push(c);
    groups.set(bucket, group);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0])
    .filter(([, group]) => group.length === 5)
    .map(([time, group]) => ({
      time, open: group[0].open, high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)), close: group.at(-1).close,
      volume: group.reduce((sum, c) => sum + c.volume, 0)
    }));
}

const candles = await fetchCandles();
const testCandles = candles.filter(c => c.time >= backtestStart && c.time + intervalMs <= now);
if (testCandles.length < backtestDays * 24 * 30) {
  throw new Error(`Insufficient LBank BTCUSDT 1m history: received ${testCandles.length} closed candles`);
}
const fiveMinute = aggregate5m(candles);
const fiveByEnd = new Map(fiveMinute.map(c => [c.time + 300_000, c]));
const counts = { earlyWarnings: 0, baselineInitial: 0, matchedWithin15m: 0, unmatched: 0 };
const leadMinutes = [];
const samples = [];
let lastEarlyTime = -Infinity;
let activeMovement = null;
let pendingEarly = [];
let baselineInitialTimes = [];
for (let i = 30; i < candles.length; i++) {
  const c = candles[i];
  const scanTime = c.time + intervalMs;
  if (scanTime < backtestStart || scanTime > now) continue;

  const early = detectEarlyShortRisk(candles, i);
  if (early && early.time - lastEarlyTime >= 15 * 60_000) {
    counts.earlyWarnings++;
    lastEarlyTime = early.time;
    pendingEarly.push(early);
  }

  if (scanTime % 300_000 !== 0) continue;
  const bar = fiveByEnd.get(scanTime);
  if (!bar) continue;
  const upto = fiveMinute.filter(x => x.time + 300_000 <= scanTime);
  if (upto.length < 20) continue;
  const event = evaluateBitcoinAbnormalMovement(upto, activeMovement, scanTime);
  if (event.action === "INITIAL" && event.movement.direction === "UP") {
    counts.baselineInitial++;
    baselineInitialTimes.push(scanTime);
    const matchIndex = pendingEarly.findIndex(p => p.time <= scanTime && scanTime - p.time <= 15 * 60_000);
    if (matchIndex >= 0) {
      const matched = pendingEarly.splice(matchIndex, 1)[0];
      const lead = (scanTime - matched.time) / 60_000;
      counts.matchedWithin15m++;
      leadMinutes.push(lead);
      if (samples.length < 12) samples.push({
        earlyAt: new Date(matched.time).toISOString(),
        baselineAt: new Date(scanTime).toISOString(),
        leadMinutes: lead,
        earlyPrice: matched.price,
        baselinePrice: event.currentPrice
      });
    }
    activeMovement = event.movement;
  } else if (event.action === "INITIAL") {
    activeMovement = event.movement;
  } else if (event.action === "CONFIRMED") {
    activeMovement = { ...event.movement, stage: 2 };
  } else if (event.action === "CRITICAL") {
    activeMovement = { ...event.movement, stage: 3 };
  } else if (event.action === "REVERSED" || event.action === "EXPIRE") {
    activeMovement = null;
  }
}
counts.unmatched = counts.earlyWarnings - counts.matchedWithin15m;
leadMinutes.sort((a, b) => a - b);
const averageLead = leadMinutes.length ? leadMinutes.reduce((a, b) => a + b, 0) / leadMinutes.length : null;
console.log("BTC_EARLY_SHORT_RISK_BACKTEST");
console.log(JSON.stringify({
  exchange: "LBank Futures", category: "linear", symbol, interval, priceType: "mark",
  periodDays: backtestDays, from: new Date(backtestStart).toISOString(),
  to: new Date(now).toISOString(), candles: testCandles.length, counts,
  leadTimeMinutes: leadMinutes.length ? {
    average: Number(averageLead.toFixed(2)),
    median: leadMinutes[Math.floor(leadMinutes.length / 2)],
    min: Math.min(...leadMinutes), max: Math.max(...leadMinutes)
  } : null,
  matchedExamples: samples,
  methodology: "Stage 0 is counted as matched only when the existing 5m bullish INITIAL alert follows within 15 minutes. Unmatched warnings are potential false positives, not a definitive error rate.",
  caveat: "Historical event timing only; not a profitability test or guarantee that all short stop-outs can be anticipated."
}, null, 2));
