// Pure KST + EMA200 signal logic. Input candles must already be closed.
export const KST_CONFIG = Object.freeze({
  rocPeriods: [10, 15, 20, 30], rocSmoothing: [10, 10, 10, 15],
  rocWeights: [1, 2, 3, 4], signalLength: 9, emaLength: 200,
  timeframe: "1h", swingLeft: 2, swingRight: 2, targetR: 1
});
function rollingMean(values, endIndex, length) {
  const start = endIndex - length + 1;
  if (start < 0) return NaN;
  let sum = 0;
  for (let i = start; i <= endIndex; i++) {
    if (!Number.isFinite(values[i])) return NaN;
    sum += values[i];
  }
  return sum / length;
}
function validCandleRange(candle) {
  const high = Number(candle?.high), low = Number(candle?.low);
  return Number.isFinite(high) && Number.isFinite(low) && high >= low && low > 0;
}
function isConfirmedSwingLow(candles, index) {
  const low = Number(candles[index]?.low);
  return validCandleRange(candles[index]) &&
    low < Number(candles[index - 1]?.low) && low <= Number(candles[index - 2]?.low) &&
    low < Number(candles[index + 1]?.low) && low <= Number(candles[index + 2]?.low);
}
function isConfirmedSwingHigh(candles, index) {
  const high = Number(candles[index]?.high);
  return validCandleRange(candles[index]) &&
    high > Number(candles[index - 1]?.high) && high >= Number(candles[index - 2]?.high) &&
    high > Number(candles[index + 1]?.high) && high >= Number(candles[index + 2]?.high);
}
// A pivot is usable only after its two right-side confirmation candles have closed.
export function findLastConfirmedSwing(candles, signalIndex, side) {
  if (!Array.isArray(candles) || !["LONG", "SHORT"].includes(side)) return null;
  for (let index = signalIndex - KST_CONFIG.swingRight; index >= KST_CONFIG.swingLeft; index--) {
    const confirmed = side === "LONG"
      ? isConfirmedSwingLow(candles, index)
      : isConfirmedSwingHigh(candles, index);
    if (confirmed) return {
      index, price: side === "LONG" ? Number(candles[index].low) : Number(candles[index].high),
      candleTime: Number(candles[index].time)
    };
  }
  return null;
}
export function calculateKstEma200(candles) {
  if (!Array.isArray(candles) || candles.length < KST_CONFIG.emaLength)
    return { ready: false, reason: "At least 200 closed 1h candles are required." };
  const closes = candles.map(c => Number(c?.close));
  if (!closes.every(v => Number.isFinite(v) && v > 0))
    return { ready: false, reason: "Candle close data is invalid." };
  const ema = new Array(closes.length), alpha = 2 / (KST_CONFIG.emaLength + 1);
  ema[0] = closes[0];
  for (let i = 1; i < closes.length; i++) ema[i] = alpha * closes[i] + (1 - alpha) * ema[i - 1];
  const rocSeries = KST_CONFIG.rocPeriods.map(period =>
    closes.map((close, i) => i >= period ? (close / closes[i - period] - 1) * 100 : NaN));
  const kst = closes.map((_, i) => {
    let value = 0;
    for (let j = 0; j < rocSeries.length; j++) {
      const smooth = rollingMean(rocSeries[j], i, KST_CONFIG.rocSmoothing[j]);
      if (!Number.isFinite(smooth)) return NaN;
      value += KST_CONFIG.rocWeights[j] * smooth;
    }
    return value;
  });
  const signal = closes.map((_, i) => rollingMean(kst, i, KST_CONFIG.signalLength));
  const last = closes.length - 1, previous = last - 1;
  if (last < KST_CONFIG.emaLength - 1 ||
      ![ema[last], kst[previous], kst[last], signal[previous], signal[last]].every(Number.isFinite))
    return { ready: false, reason: "KST or EMA200 is not warmed up." };
  const longCross = kst[previous] <= signal[previous] && kst[last] > signal[last];
  const shortCross = kst[previous] >= signal[previous] && kst[last] < signal[last];
  const close = closes[last];
  const side = longCross && close > ema[last] ? "LONG"
    : shortCross && close < ema[last] ? "SHORT" : null;
  return { ready: true, side, close, ema200: ema[last], kst: kst[last], kstSignal: signal[last],
    previousKst: kst[previous], previousKstSignal: signal[previous], candleTime: Number(candles[last].time) };
}
export function createKstEma200Signal(ticker, candles, now = Date.now()) {
  const result = calculateKstEma200(candles);
  if (!result.ready || !result.side) return null;
  const symbol = String(ticker?.symbol || "").trim().toUpperCase();
  if (!symbol || !Number.isFinite(result.candleTime)) return null;
  const swing = findLastConfirmedSwing(candles, candles.length - 1, result.side);
  if (!swing) return null;
  const stop = swing.price;
  const risk = result.side === "LONG" ? result.close - stop : stop - result.close;
  if (!Number.isFinite(risk) || risk <= 0) return null;
  const target1 = result.side === "LONG" ? result.close + risk : result.close - risk;
  if (!Number.isFinite(target1) || target1 <= 0) return null;
  const candleTime = result.candleTime;
  return {
    id: ["kst-ema200", symbol, result.side, candleTime].join("-"),
    symbol, exchange: ticker?.exchange || "LBank", side: result.side, strategyId: "kst-ema200-1h",
    strategyName: "KST + EMA200 (1H)", timeframe: "1h",
    entry: result.close, stop, risk, target1,
    // Keep the strategy's primary TP at 1R while providing valid staged levels
    // required by the shared signal-registration and lifecycle schema.
    target2: result.side === "LONG" ? result.close + risk * 2 : result.close - risk * 2,
    target3: result.side === "LONG" ? result.close + risk * 3 : result.close - risk * 3,
    targetR: KST_CONFIG.targetR,
    stopSwingTime: swing.candleTime, ema200: result.ema200, kst: result.kst, kstSignal: result.kstSignal,
    candleTime, setupTime: candleTime, createdAt: now,
    expiresAt: candleTime + 2 * 60 * 60 * 1000, status: "PENDING", score: 100,
    reason: result.side === "LONG"
      ? "Completed 1h KST bullish crossover; close above EMA200; stop at last confirmed swing low; target 1R."
      : "Completed 1h KST bearish crossover; close below EMA200; stop at last confirmed swing high; target 1R."
  };
}
