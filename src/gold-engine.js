const LBANK_KLINE_URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOL = "XAUTUSDT";
const INTERVAL_MINUTES = { "2h": 120, "4h": 240 };
const PIVOT_WIDTH = 2;
const EMA_PERIOD = 50;
const TARGET_R = 2;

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

function bearishHtfAt(executionCandle, higherCandles) {
  if (higherCandles.length < EMA_PERIOD) return false;
  const ema = calculateEma(higherCandles.map(c => c.close), EMA_PERIOD);
  let index = -1;
  for (let i = 0; i < higherCandles.length; i++) {
    if (higherCandles[i].time + (higherCandles[i + 1]?.time - higherCandles[i].time || 0) <= executionCandle.time) {
      index = i;
    } else break;
  }
  if (index < 0) {
    const inferredDuration = higherCandles.length > 1
      ? higherCandles[1].time - higherCandles[0].time : 0;
    for (let i = 0; i < higherCandles.length; i++) {
      if (higherCandles[i].time + inferredDuration <= executionCandle.time) index = i;
      else break;
    }
  }
  return index >= 0 && Number.isFinite(ema[index]) && higherCandles[index].close < ema[index];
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
    if (knownAt > lastClosedIndex || !bearishHtfAt(candles[first.i], htf)) continue;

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

export async function fetchGoldShortSignal(timeframe, options = {}) {
  const now = options.now ?? Date.now();
  const interval = INTERVAL_MINUTES[timeframe];
  if (!interval) throw new Error(`Unsupported gold timeframe: ${timeframe}`);
  const timestampNs = (BigInt(Math.trunc(now)) * 1_000_000n).toString();
  const response = await (options.fetchImpl || fetch)(LBANK_KLINE_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "ex-timestamp": timestampNs },
    body: JSON.stringify({ category: "linear", symbol: SYMBOL, interval: timeframe, type: "mark", limit: 1000 })
  });
  if (!response.ok) throw new Error(`LBank kline HTTP ${response.status}`);
  const payload = await response.json();
  if (Number(payload?.code) !== 200 || !Array.isArray(payload?.data?.list)) {
    throw new Error("LBank returned an invalid XAUTUSDT mark-kline response.");
  }
  const normalized = normalizeLbankKlines(payload.data.list, timeframe, now);
  return findLatestGoldShortSignal({
    candles: normalized.closed, liveCandle: normalized.live, timeframe, now
  });
}

export function formatGoldSignalMessage(signal) {
  const price = value => Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2, maximumFractionDigits: 5
  });
  return [
    "🟡 <b>موتور طلا | سیگنال معتبر</b>",
    "",
    "نماد: <b>XAUTUSDT</b>",
    "جهت: 🔴 <b>شورت / Short</b>",
    `تایم‌فریم: <b>${signal.timeframe.toUpperCase()}</b>`,
    "",
    `ورود: <b>${price(signal.entry)}</b>`,
    `حد ضرر: <b>${price(signal.stop)}</b>`,
    `هدف (${signal.targetR}R): <b>${price(signal.target)}</b>`,
    "",
    "<i>موتور مستقل طلا | LBank Mark Price</i>"
  ].join("\n");
}
