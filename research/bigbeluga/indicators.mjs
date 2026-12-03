// Research-only mathematical implementations for closed 1h candles.
// Trend Filter (2-pole) [BigBeluga], TradingView publication updated 2025-01-20.
// Kalman Trend Levels [BigBeluga], TradingView publication 2024-11-15.
// Adapted indicator mathematics; no original Pine source is redistributed.
// Attribution: © BigBeluga. Available source copies identify CC BY-NC-SA 4.0.
// https://creativecommons.org/licenses/by-nc-sa/4.0/

export const DEFAULTS = Object.freeze({
  trendFilter: { length: 20, damping: 0.9, risingFalling: 5, bands: 1.0 },
  kalman: { shortLength: 50, longLength: 150, R: 0.01, Q: 0.1, atrLength: 200, atrMultiplier: 0.5 }
});

export function trendFilter2Pole(candles, cfg = DEFAULTS.trendFilter) {
  const { length, damping, risingFalling } = { ...DEFAULTS.trendFilter, ...cfg };
  const omega = 2 * Math.PI / length, alpha = damping * omega, beta = omega ** 2;
  let f1 = 0, f2 = 0, rising = 0, falling = 0;
  const out = [];
  for (let i = 0; i < candles.length; i++) {
    const close = Number(candles[i].close);
    f1 = f1 + alpha * (close - f1);
    f2 = f2 + beta * (f1 - f2);
    const up = i >= 2 && f2 > out[i - 2].filter;
    const down = i >= 2 && f2 < out[i - 2].filter;
    if (up) { rising++; falling = 0; }
    if (down) { rising = 0; falling++; }
    const long = rising >= risingFalling && (i === 0 || out[i - 1].rising < risingFalling);
    const short = falling >= risingFalling && (i === 0 || out[i - 1].falling < risingFalling);
    out.push({ filter: f2, rising, falling, long, short, trend: rising >= risingFalling ? 1 : falling >= risingFalling ? -1 : 0 });
  }
  return out;
}

export function kalmanSeries(values, length, R = 0.01, Q = 0.1) {
  let estimate = NaN, errorEst = 1.0;
  const errorMeas = R * length, out = [];
  for (let i = 0; i < values.length; i++) {
    // Pine initializes estimate from src[1]. On the first bar estimate remains na,
    // but Pine still updates error_est; preserve that state transition exactly.
    if (!Number.isFinite(estimate)) estimate = i > 0 ? Number(values[i - 1]) : NaN;
    const prediction = estimate, gain = errorEst / (errorEst + errorMeas);
    estimate = prediction + gain * (Number(values[i]) - prediction);
    errorEst = (1 - gain) * errorEst + Q / length;
    out.push(estimate);
  }
  return out;
}

export function atrRma(candles, length = 200) {
  const tr = candles.map((c, i) => {
    const h = Number(c.high), l = Number(c.low), prev = i ? Number(candles[i - 1].close) : Number(c.close);
    return Math.max(h - l, Math.abs(h - prev), Math.abs(l - prev));
  });
  const out = new Array(candles.length).fill(NaN);
  if (tr.length < length) return out;
  let seed = 0;
  for (let i = 0; i < length; i++) seed += tr[i];
  let prev = seed / length;
  out[length - 1] = prev;
  for (let i = length; i < tr.length; i++) { prev = (prev * (length - 1) + tr[i]) / length; out[i] = prev; }
  return out;
}

export function kalmanTrendLevels(candles, cfg = DEFAULTS.kalman) {
  const c = { ...DEFAULTS.kalman, ...cfg }, closes = candles.map(x => Number(x.close));
  const short = kalmanSeries(closes, c.shortLength, c.R, c.Q);
  const long = kalmanSeries(closes, c.longLength, c.R, c.Q);
  const atr = atrRma(candles, c.atrLength);
  return candles.map((_, i) => {
    const ready = Number.isFinite(short[i]) && Number.isFinite(long[i]);
    const up = ready && short[i] > long[i];
    const prevUp = i > 0 && Number.isFinite(short[i - 1]) && Number.isFinite(long[i - 1]) && short[i - 1] > long[i - 1];
    return { short: short[i], long: long[i], atrZone: atr[i] * c.atrMultiplier,
      trend: ready ? (up ? 1 : -1) : 0,
      longSignal: ready && i > 0 && up && !prevUp,
      shortSignal: ready && i > 0 && !up && prevUp };
  });
}

// Same asymmetric 2-left/2-right comparisons as the live KST engine.
export function lastConfirmedSwing(candles, signalIndex, side, left = 2, right = 2, lookback = 300) {
  const oldestAllowedPivot = Math.max(left, signalIndex - lookback + left);
  for (let i = signalIndex - right; i >= oldestAllowedPivot; i--) {
    const candle = candles[i], x = side === "LONG" ? Number(candle?.low) : Number(candle?.high);
    if (!Number.isFinite(x) || !Number.isFinite(Number(candle?.high)) || !Number.isFinite(Number(candle?.low)) || !(Number(candle.low) > 0) || Number(candle.high) < Number(candle.low)) continue;
    let ok = true;
    for (let j = 1; j <= left; j++) {
      const v = side === "LONG" ? Number(candles[i - j]?.low) : Number(candles[i - j]?.high);
      ok &&= j === 1 ? (side === "LONG" ? x < v : x > v) : (side === "LONG" ? x <= v : x >= v);
    }
    for (let j = 1; j <= right; j++) {
      const v = side === "LONG" ? Number(candles[i + j]?.low) : Number(candles[i + j]?.high);
      ok &&= j === 1 ? (side === "LONG" ? x < v : x > v) : (side === "LONG" ? x <= v : x >= v);
    }
    if (ok) return { index: i, price: x, time: Number(candle.time) };
  }
  return null;
}
