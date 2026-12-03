// Pure KST + EMA200 signal logic. Input candles must already be closed.
export const KST_CONFIG = Object.freeze({
  rocPeriods: [10, 15, 20, 30],
  rocSmoothing: [10, 10, 10, 15],
  rocWeights: [1, 2, 3, 4],
  signalLength: 9,
  emaLength: 200,
  atrLength: 14,
  atrMultiplier: 1.5,
  timeframe: "1h"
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

export function calculateKstEma200(candles) {
  if (!Array.isArray(candles) || candles.length < KST_CONFIG.emaLength) {
    return { ready: false, reason: "At least 200 closed 1h candles are required." };
  }
  const closes = candles.map(c => Number(c?.close));
  if (!closes.every(v => Number.isFinite(v) && v > 0)) {
    return { ready: false, reason: "Candle close data is invalid." };
  }

  const trueRanges = new Array(closes.length);
  for (let i = 0; i < candles.length; i++) {
    const high = Number(candles[i]?.high);
    const low = Number(candles[i]?.low);
    if (!Number.isFinite(high) || !Number.isFinite(low) || high < low) {
      return { ready: false, reason: "Candle high/low data is invalid; ATR14 cannot be calculated." };
    }
    const previousClose = i === 0 ? closes[i] : closes[i - 1];
    trueRanges[i] = Math.max(
      high - low,
      Math.abs(high - previousClose),
      Math.abs(low - previousClose)
    );
  }
  const atr = new Array(closes.length).fill(NaN);
  const firstAtrIndex = KST_CONFIG.atrLength - 1;
  if (closes.length > firstAtrIndex) {
    const initialTrueRange = trueRanges.slice(0, KST_CONFIG.atrLength);
    atr[firstAtrIndex] = initialTrueRange.reduce((sum, value) => sum + value, 0) / KST_CONFIG.atrLength;
    for (let i = KST_CONFIG.atrLength; i < closes.length; i++) {
      atr[i] = (atr[i - 1] * (KST_CONFIG.atrLength - 1) + trueRanges[i]) / KST_CONFIG.atrLength;
    }
  }

  const ema = new Array(closes.length);
  const alpha = 2 / (KST_CONFIG.emaLength + 1);
  ema[0] = closes[0];
  for (let i = 1; i < closes.length; i++) {
    ema[i] = alpha * closes[i] + (1 - alpha) * ema[i - 1];
  }

  const rocSeries = KST_CONFIG.rocPeriods.map(period =>
    closes.map((close, i) => i >= period ? (close / closes[i - period] - 1) * 100 : NaN)
  );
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
  const last = closes.length - 1;
  const previous = last - 1;
  if (last < KST_CONFIG.emaLength - 1 ||
      ![ema[last], atr[last], kst[previous], kst[last], signal[previous], signal[last]].every(Number.isFinite)) {
    return { ready: false, reason: "KST or EMA200 is not warmed up." };
  }

  const longCross = kst[previous] <= signal[previous] && kst[last] > signal[last];
  const shortCross = kst[previous] >= signal[previous] && kst[last] < signal[last];
  const close = closes[last];
  const side = longCross && close > ema[last] ? "LONG"
    : shortCross && close < ema[last] ? "SHORT" : null;

  return {
    ready: true, side, close, ema200: ema[last], atr14: atr[last],
    kst: kst[last], kstSignal: signal[last],
    previousKst: kst[previous], previousKstSignal: signal[previous],
    candleTime: Number(candles[last].time)
  };
}

export function createKstEma200Signal(ticker, candles, now = Date.now()) {
  const result = calculateKstEma200(candles);
  if (!result.ready || !result.side) return null;
  const symbol = String(ticker?.symbol || "").trim().toUpperCase();
  if (!symbol || !Number.isFinite(result.candleTime)) return null;
  const candleTime = result.candleTime;
  return {
    id: ["kst-ema200", symbol, result.side, candleTime].join("-"),
    symbol, exchange: "Kraken", side: result.side,
    strategyId: "kst-ema200-1h", strategyName: "KST + EMA200 (1H)",
    timeframe: "1h", entry: result.close, ema200: result.ema200,
    atr14: result.atr14,
    stop: result.side === "LONG"
      ? result.close - result.atr14 * KST_CONFIG.atrMultiplier
      : result.close + result.atr14 * KST_CONFIG.atrMultiplier,
    kst: result.kst, kstSignal: result.kstSignal,
    candleTime, setupTime: candleTime,
    createdAt: now, expiresAt: candleTime + 2 * 60 * 60 * 1000,
    status: "PENDING", score: 100,
    reason: result.side === "LONG"
      ? "Completed 1h KST bullish crossover; candle close above EMA200."
      : "Completed 1h KST bearish crossover; candle close below EMA200."
  };
}
