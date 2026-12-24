const LBANK_KLINE_URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = "XAUTUSDT";
const INTERVAL_MINUTES = { "2h": 120, "4h": 240 };
const PIVOT_WIDTH = 2;
const EMA_PERIOD = 50;
const TARGET_R = 2;
const HISTORY_DAYS = 195;
const HISTORY_LIMIT = 1000;

function validCandle(c) {
  return [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
    c.time > 0 && c.open > 0 && c.low > 0 && c.high >= c.low &&
    c.open >= c.low && c.open <= c.high && c.close >= c.low && c.close <= c.high;
}

export function normalizeLbankKlines(rows, interval, now = Date.now()) {
  const intervalMs = INTERVAL_MINUTES[interval] * 60_000;
  if (!Array.isArray(rows) || !intervalMs) return { closed: [], live: null };
  const candles = rows.map(row => ({
    time: Number(row.timestamp),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.qty ?? row.amount ?? 0)
  })).filter(validCandle).sort((a, b) => a.time - b.time);
  const unique = [...new Map(candles.map(c => [c.time, c])).values()];
  return {
    closed: unique.filter(c => c.time + intervalMs <= now),
    live: unique.find(c => c.time <= now && c.time + intervalMs > now) || null
  };
}

export function resampleHigherTimeframe(candles, executionMinutes, now = Date.now()) {
  const executionMs = executionMinutes * 60_000;
  const htfMs = executionMs * 4;
  const groups = new Map();
  for (const candle of candles) {
    const bucket = Math.floor(candle.time / htfMs) * htfMs;
    let group = groups.get(bucket);
    if (!group) {
      group = { time: bucket, open: candle.open, high: candle.high, low: candle.low,
        close: candle.close, volume: 0, count: 0 };
      groups.set(bucket, group);
    }
    group.high = Math.max(group.high, candle.high);
    group.low = Math.min(group.low, candle.low);
    group.close = candle.close;
    group.volume += candle.volume;
    group.count++;
  }
  return [...groups.values()].filter(c =>
    c.count === 4 && c.time + htfMs <= now
  ).sort((a, b) => a.time - b.time);
}

function calculateEma(values, period) {
  if (values.length < period) return [];
  const result = Array(values.length).fill(null);
  const multiplier = 2 / (period + 1);
  let value = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  result[period - 1] = value;
  for (let i = period; i < values.length; i++) {
    value = values[i] * multiplier + value * (1 - multiplier);
    result[i] = value;
  }
  return result;
}

function confirmedPivots(candles) {
  const highs = [], lows = [];
  for (let i = PIVOT_WIDTH; i < candles.length - PIVOT_WIDTH; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - PIVOT_WIDTH; j <= i + PIVOT_WIDTH; j++) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) isHigh = false;
      if (candles[j].low <= candles[i].low) isLow = false;
    }
    if (isHigh) highs.push({ i, price: candles[i].high, type: "H" });
    if (isLow) lows.push({ i, price: candles[i].low, type: "L" });
  }
  return [...highs, ...lows].sort((a, b) => a.i - b.i);
}

function bearishHtfAt(executionCandle, higherCandles, htfDurationMs) {
  if (higherCandles.length < EMA_PERIOD) return false;
  const ema = calculateEma(higherCandles.map(c => c.close), EMA_PERIOD);
  let index = -1;
  for (let i = 0; i < higherCandles.length; i++) {
    if (higherCandles[i].time + htfDurationMs <= executionCandle.time) index = i;
    else break;
  }
  return index >= 0 && Number.isFinite(ema[index]) && higherCandles[index].close < ema[index];
}

function bullishHtfAt(executionCandle, higherCandles, htfDurationMs) {
  if (higherCandles.length < EMA_PERIOD) return false;
  const ema = calculateEma(higherCandles.map(c => c.close), EMA_PERIOD);
  let index = -1;
  for (let i = 0; i < higherCandles.length; i++) {
    if (higherCandles[i].time + htfDurationMs <= executionCandle.time) index = i;
    else break;
  }
  return index >= 0 && Number.isFinite(ema[index]) && higherCandles[index].close > ema[index];
}

export function findLatestGoldShortSignal({ candles, liveCandle, timeframe, now = Date.now() }) {
  const executionMinutes = INTERVAL_MINUTES[timeframe];
  if (!executionMinutes || !Array.isArray(candles) || candles.length < 220 || !liveCandle) return null;
  const htf = resampleHigherTimeframe(candles, executionMinutes, now);
  if (htf.length < EMA_PERIOD) return null;

  const pivots = confirmedPivots(candles);
  const lastClosedIndex = candles.length - 1;
  const candidates = [];

  for (let k = 0; k + 2 < pivots.length; k++) {
    const first = pivots[k], middle = pivots[k + 1], third = pivots[k + 2];
    if (!(first.type === "H" && middle.type === "L" && third.type === "H" &&
      third.price < first.price)) continue;
    const knownAt = third.i + PIVOT_WIDTH;
    if (knownAt > lastClosedIndex || !bearishHtfAt(candles[first.i], htf, executionMinutes * 4 * 60_000)) continue;

    let breakIndex = -1;
    for (let i = knownAt; i <= lastClosedIndex; i++) {
      if (candles[i].close < middle.price) { breakIndex = i; break; }
    }
    if (breakIndex < 0) continue;

    let confirmationIndex = -1;
    for (let i = breakIndex + 1; i <= lastClosedIndex; i++) {
      const candle = candles[i];
      const touched = candle.high >= middle.price && candle.low <= middle.price;
      const bearishClose = candle.close < candle.open && candle.close < middle.price;
      if (touched && bearishClose) { confirmationIndex = i; break; }
    }
    // Issue only on the freshly closed retest-confirmation candle.
    if (confirmationIndex !== lastClosedIndex) continue;

    const entry = liveCandle.open;
    const stop = first.price;
    const risk = stop - entry;
    if (!(Number.isFinite(entry) && entry > 0 && Number.isFinite(risk) && risk > 0)) continue;
    const target = entry - TARGET_R * risk;
    candidates.push({
      id: `gold-xaut-${timeframe}-${candles[confirmationIndex].time}`,
      symbol: SYMBOL,
      side: "SHORT",
      exchange: "LBank",
      strategyId: "gold-htf-point1-short",
      strategyName: "Gold HTF Point-1 Short",
      timeframe,
      entry,
      stop,
      target,
      targetR: TARGET_R,
      candleTime: candles[confirmationIndex].time,
      patternTime: candles[first.i].time,
      reason: "HTF bearish EMA50; H-L-lower-H structure; Point-3 close break; retest rejection; entry at next candle open."
    });
  }
  candidates.sort((a, b) => b.candleTime - a.candleTime);
  return candidates[0] || null;
}

export function findLatestGoldLongSignal({ candles, liveCandle, timeframe, now = Date.now() }) {
  const executionMinutes = INTERVAL_MINUTES[timeframe];
  if (!executionMinutes || !Array.isArray(candles) || candles.length < 220 || !liveCandle) return null;
  const htf = resampleHigherTimeframe(candles, executionMinutes, now);
  if (htf.length < EMA_PERIOD) return null;

  const pivots = confirmedPivots(candles);
  const lastClosedIndex = candles.length - 1;
  const candidates = [];

  for (let k = 0; k + 2 < pivots.length; k++) {
    const first = pivots[k], middle = pivots[k + 1], third = pivots[k + 2];
    if (!(first.type === "L" && middle.type === "H" && third.type === "L" &&
      third.price > first.price)) continue;
    const knownAt = third.i + PIVOT_WIDTH;
    if (knownAt > lastClosedIndex || !bullishHtfAt(candles[first.i], htf, executionMinutes * 4 * 60_000)) continue;

    let breakIndex = -1;
    for (let i = knownAt; i <= lastClosedIndex; i++) {
      if (candles[i].close > middle.price) { breakIndex = i; break; }
    }
    if (breakIndex < 0) continue;

    let confirmationIndex = -1;
    for (let i = breakIndex + 1; i <= lastClosedIndex; i++) {
      const candle = candles[i];
      const touched = candle.high >= middle.price && candle.low <= middle.price;
      const bullishClose = candle.close > candle.open && candle.close > middle.price;
      if (touched && bullishClose) { confirmationIndex = i; break; }
    }
    if (confirmationIndex !== lastClosedIndex) continue;

    const entry = liveCandle.open;
    const stop = first.price;
    const risk = entry - stop;
    if (!(Number.isFinite(entry) && entry > 0 && Number.isFinite(risk) && risk > 0)) continue;
    const target = entry + TARGET_R * risk;
    candidates.push({
      id: `gold-xaut-${timeframe}-long-${candles[confirmationIndex].time}`,
      symbol: SYMBOL,
      side: "LONG",
      exchange: "LBank",
      strategyId: "gold-htf-point1-long",
      strategyName: "Gold HTF Point-1 Long",
      timeframe,
      entry,
      stop,
      target,
      targetR: TARGET_R,
      candleTime: candles[confirmationIndex].time,
      patternTime: candles[first.i].time,
      reason: "HTF bullish EMA50; L-H-higher-L structure; Point-3 close break; retest support; entry at next candle open."
    });
  }
  candidates.sort((a, b) => b.candleTime - a.candleTime);
  return candidates[0] || null;
}

async function fetchLbankHistory(timeframe, now, fetchImpl) {
  const intervalMs = INTERVAL_MINUTES[timeframe] * 60_000;
  const latestStart = Math.floor(now / intervalMs) * intervalMs;
  const earliestStart = latestStart - HISTORY_DAYS * 86_400_000;
  const rowsByTime = new Map();
  let cursor = latestStart;
  let previousOldest = Infinity;
  let pages = 0;

  while (cursor >= earliestStart) {
    const timestampNs = (BigInt(Math.trunc(now)) * 1_000_000n).toString();
    const response = await fetchImpl(LBANK_KLINE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "ex-timestamp": timestampNs },
      body: JSON.stringify({
        category: "linear", symbol: SYMBOL, interval: timeframe,
        startTime: cursor, limit: HISTORY_LIMIT, type: "mark"
      }),
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`LBank ${timeframe} kline HTTP ${response.status}`);
    const payload = await response.json();
    if (Number(payload?.code) !== 200 || !Array.isArray(payload?.data?.list)) {
      throw new Error("LBank returned an invalid XAUTUSDT mark-kline response.");
    }
    const pageRows = payload.data.list;
    if (!pageRows.length) break;

    const pageTimes = [];
    for (const row of pageRows) {
      const timestamp = Number(row.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < earliestStart || timestamp > latestStart) continue;
      rowsByTime.set(timestamp, row);
      pageTimes.push(timestamp);
    }
    if (!pageTimes.length) break;

    const oldest = Math.min(...pageTimes);
    if (oldest >= previousOldest) throw new Error(`LBank ${timeframe} history pagination stalled.`);
    previousOldest = oldest;
    cursor = oldest - intervalMs;
    pages++;
    if (pages > 10) throw new Error(`LBank ${timeframe} history exceeded the safe page limit.`);
    if (pageRows.length < HISTORY_LIMIT) break;
  }

  const rows = [...rowsByTime.values()];
  const minimumCandles = Math.floor(HISTORY_DAYS * 24 * 60 / INTERVAL_MINUTES[timeframe]) - 10;
  if (rows.length < minimumCandles) {
    throw new Error(`Insufficient XAUTUSDT ${timeframe} history: ${rows.length}/${minimumCandles} candles.`);
  }
  return rows;
}

export function getGoldTimeframesDue(now = Date.now()) {
  const date = new Date(now);
  if (date.getUTCMinutes() < 5 || date.getUTCMinutes() >= 10) return [];
  const due = [];
  if (date.getUTCHours() % 2 === 0) due.push("2h");
  if (date.getUTCHours() % 4 === 0) due.push("4h");
  return due;
}

export async function fetchGoldShortSignal(timeframe, options = {}) {
  const now = options.now ?? Date.now();
  if (!INTERVAL_MINUTES[timeframe]) throw new Error(`Unsupported gold timeframe: ${timeframe}`);
  const rows = await fetchLbankHistory(timeframe, now, options.fetchImpl || fetch);
  const normalized = normalizeLbankKlines(rows, timeframe, now);
  return findLatestGoldShortSignal({
    candles: normalized.closed, liveCandle: normalized.live, timeframe, now
  });
}

export async function fetchGoldLongSignal(timeframe, options = {}) {
  const now = options.now ?? Date.now();
  if (!INTERVAL_MINUTES[timeframe]) throw new Error(`Unsupported gold timeframe: ${timeframe}`);
  const rows = await fetchLbankHistory(timeframe, now, options.fetchImpl || fetch);
  const normalized = normalizeLbankKlines(rows, timeframe, now);
  return findLatestGoldLongSignal({
    candles: normalized.closed, liveCandle: normalized.live, timeframe, now
  });
}

export function formatGoldSignalMessage(signal) {
  const price = value => {
    const number = Number(value);
    if (!Number.isFinite(number)) return "—";
    const decimals = number >= 1 ? 2 : number >= 0.01 ? 4 : 6;
    return (Math.trunc(number * (10 ** decimals)) / (10 ** decimals)).toFixed(decimals);
  };
  const isolate = value => `\u2068${value}\u2069`;
  const factor = signal.side === "SHORT" ? 1.02 : signal.side === "LONG" ? 0.98 : 1;
  return [
    "⚪ <b>سیگنال معتبر</b>",
    "<b>( GOLD HTF ENGINE )</b>",
    "",
    `تایم‌فریم: <b>${String(signal.timeframe || "—").toUpperCase()}</b>`,
    "",
    "<b>XAUT / USDT</b>",
    signal.side === "LONG" ? "<b>🟢 LONG</b>" : "<b>🔴 SHORT</b>",
    "━━━━━━━━━━━━━━━━━━",
    "",
    `Entry 1 (Raw): <b>${isolate(price(signal.entry))}</b>`,\n    "",\n    `Entry 2 (Adjusted): <b>${isolate(price(Number(signal.entry) * factor))}</b>`,
    "",
    `TP 1: <b>${isolate(price(signal.target))}</b>`,
    "",
    `Stop Loss: <b>${isolate(price(Number(signal.stop) * factor))}</b>`
  ].join("\n");
}