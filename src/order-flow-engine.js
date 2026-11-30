/**
 * Experimental Volume Profile + Delta Profile engine.
 *
 * Input trades must be normalized by the exchange adapter:
 * { timestamp, price, quoteVolume, aggressorSide: "buy" | "sell" }
 * quoteVolume is quote-currency notional; alternatively verified base quantity
 * may be supplied as quantity and is multiplied by price.
 * Only closed candles should be passed to detectOrderFlowSignals.
 */

function finitePositive(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new TypeError(`${name} must be a positive finite number`);
  return n;
}

function normalizeTrades(trades) {
  if (!Array.isArray(trades)) throw new TypeError("trades must be an array");
  return trades.map((trade, index) => {
    const price = finitePositive(trade.price, `trades[${index}].price`);
    const quoteVolume = trade.quoteVolume === undefined ? null : finitePositive(trade.quoteVolume, `trades[${index}].quoteVolume`);
    const quantity = quoteVolume === null ? finitePositive(trade.quantity, `trades[${index}].quantity`) : null;
    const side = String(trade.aggressorSide || "").toLowerCase();
    if (side !== "buy" && side !== "sell") {
      throw new TypeError(`trades[${index}].aggressorSide must be buy or sell`);
    }
    const timestamp = Number(trade.timestamp);
    if (!Number.isFinite(timestamp)) throw new TypeError(`trades[${index}].timestamp must be finite`);
    return { timestamp, price, quantity, quoteVolume: quoteVolume ?? price * quantity, aggressorSide: side };
  }).sort((a, b) => a.timestamp - b.timestamp);
}

function valueArea(bins, pocIndex, targetFraction, binSize) {
  const indices = [...bins.keys()].sort((a, b) => a - b);
  if (!indices.length) return { vah: null, val: null };
  const minIndex = indices[0];
  const maxIndex = indices[indices.length - 1];
  const total = indices.reduce((sum, index) => sum + bins.get(index).volume, 0);
  const target = total * targetFraction;
  let low = pocIndex;
  let high = pocIndex;
  let accumulated = bins.get(pocIndex).volume;
  while (accumulated < target) {
    const lower = low > minIndex ? (bins.get(low - 1)?.volume ?? 0) : -1;
    const upper = high < maxIndex ? (bins.get(high + 1)?.volume ?? 0) : -1;
    if (lower < 0 && upper < 0) break;
    if (upper > lower) {
      high += 1;
      accumulated += upper;
    } else {
      low -= 1;
      accumulated += lower;
    }
  }
  return {
    vah: bins.get(high)?.high ?? (high + 1) * binSize,
    val: bins.get(low)?.low ?? low * binSize
  };
}

export function buildVolumeDeltaProfile(rawTrades, options = {}) {
  const trades = normalizeTrades(rawTrades);
  const binSize = finitePositive(options.binSize, "binSize");
  const valueAreaPercent = options.valueAreaPercent ?? 0.70;
  if (!(valueAreaPercent > 0 && valueAreaPercent <= 1)) {
    throw new RangeError("valueAreaPercent must be in (0, 1]");
  }
  if (!trades.length) {
    return { tradeCount: 0, totalVolume: 0, totalDelta: 0, deltaPercent: 0, poc: null, vah: null, val: null, bins: [] };
  }

  const bins = new Map();
  let totalVolume = 0;
  let totalDelta = 0;
  let buyVolume = 0;
  let sellVolume = 0;
  for (const trade of trades) {
    const index = Math.floor(trade.price / binSize);
    let bin = bins.get(index);
    if (!bin) {
      const low = index * binSize;
      bin = { index, low, high: low + binSize, volume: 0, buyVolume: 0, sellVolume: 0, delta: 0, trades: 0 };
      bins.set(index, bin);
    }
    bin.volume += trade.quoteVolume;
    bin.trades += 1;
    totalVolume += trade.quoteVolume;
    if (trade.aggressorSide === "buy") {
      bin.buyVolume += trade.quoteVolume;
      buyVolume += trade.quoteVolume;
      bin.delta += trade.quoteVolume;
      totalDelta += trade.quoteVolume;
    } else {
      bin.sellVolume += trade.quoteVolume;
      sellVolume += trade.quoteVolume;
      bin.delta -= trade.quoteVolume;
      totalDelta -= trade.quoteVolume;
    }
  }

  const sorted = [...bins.values()].sort((a, b) => a.index - b.index);
  const pocBin = sorted.reduce((best, bin) => bin.volume > best.volume ? bin : best, sorted[0]);
  const area = valueArea(bins, pocBin.index, valueAreaPercent, binSize);
  const publicBins = sorted.map(bin => ({
    ...bin,
    deltaPercent: bin.volume ? (bin.delta / bin.volume) * 100 : 0
  }));
  return {
    tradeCount: trades.length,
    totalVolume,
    buyVolume,
    sellVolume,
    totalDelta,
    deltaPercent: totalVolume ? (totalDelta / totalVolume) * 100 : 0,
    poc: (pocBin.low + pocBin.high) / 2,
    pocVolume: pocBin.volume,
    vah: area.vah,
    val: area.val,
    bins: publicBins
  };
}

function candleDelta(rawTrades) {
  const trades = normalizeTrades(rawTrades);
  let buy = 0;
  let sell = 0;
  for (const trade of trades) {
    if (trade.aggressorSide === "buy") buy += trade.quoteVolume;
    else sell += trade.quoteVolume;
  }
  return { buy, sell, delta: buy - sell, total: buy + sell };
}

/**
 * Candidate detector. candles must be chronological, closed OHLC candles;
 * trades must cover the same profile/session window and carry true aggressor side.
 * Returns candidates only; it does not execute trades or publish signals.
 */
export function detectOrderFlowSignals({ trades, candles, binSize, valueAreaPercent = 0.70, minScore = 70, variant = "vp_delta_absorption", decisionTime } = {}) {
  const variants = new Set(["vp_only", "vp_delta", "vp_delta_absorption"]);
  if (!variants.has(variant)) throw new RangeError("variant must be vp_only, vp_delta, or vp_delta_absorption");
  if (!Array.isArray(candles) || candles.length < 2) {
    throw new TypeError("at least two closed candles are required");
  }
  let eligibleCandles = candles;
  let eligibleTrades = trades;
  if (decisionTime !== undefined && decisionTime !== null) {
    const cutoff = Number(decisionTime);
    if (!Number.isFinite(cutoff)) throw new TypeError("decisionTime must be a finite timestamp in milliseconds");
    if (candles.some(candle => !Number.isFinite(Number(candle.closeTime)))) {
      throw new TypeError("every candle must include closeTime when decisionTime is supplied");
    }
    eligibleCandles = candles.filter(candle => Number(candle.closeTime) <= cutoff);
    eligibleTrades = (Array.isArray(trades) ? trades : []).filter(trade => Number(trade.timestamp) <= cutoff);
    if (eligibleCandles.length < 2) throw new TypeError("at least two candles closed by decisionTime are required");
  }
  const profile = buildVolumeDeltaProfile(eligibleTrades, { binSize, valueAreaPercent });
  if (!profile.tradeCount) return { profile, signals: [] };

  const last = eligibleCandles[eligibleCandles.length - 1];
  const previous = eligibleCandles[eligibleCandles.length - 2];
  for (const [key, candle] of [["last", last], ["previous", previous]]) {
    for (const field of ["open", "high", "low", "close"]) finitePositive(candle[field], `${key}.${field}`);
    if (candle.high < candle.low || candle.high < Math.max(candle.open, candle.close) || candle.low > Math.min(candle.open, candle.close)) {
      throw new RangeError(`${key} candle has inconsistent OHLC values`);
    }
  }

  const candleTrades = decisionTime === undefined || decisionTime === null
    ? (last.trades || [])
    : (last.trades || []).filter(trade => Number(trade.timestamp) <= Number(decisionTime));
  const lastDelta = candleDelta(candleTrades);
  const candleRange = last.high - last.low;
  const closeLocation = candleRange ? (last.close - last.low) / candleRange : 0.5;
  const deltaPct = lastDelta.total ? (lastDelta.delta / lastDelta.total) * 100 : 0;
  const signals = [];
  const useDelta = variant !== "vp_only";
  const useAbsorption = variant === "vp_delta_absorption";

  if (useAbsorption && last.low <= profile.val && last.close > profile.val && lastDelta.delta < 0 && closeLocation >= 0.60) {
    const score = Math.min(100, 60 + Math.min(20, Math.abs(deltaPct) * 0.4) + Math.min(20, closeLocation * 20));
    if (score >= minScore) signals.push({ direction: "LONG", pattern: "VAL_SELL_ABSORPTION", score, confirmation: "closed candle reclaimed VAL after negative delta", entryReference: last.close, invalidationReference: last.low });
  }

  if (useAbsorption && last.high >= profile.vah && last.close < profile.vah && lastDelta.delta > 0 && closeLocation <= 0.40) {
    const score = Math.min(100, 60 + Math.min(20, Math.abs(deltaPct) * 0.4) + Math.min(20, (1 - closeLocation) * 20));
    if (score >= minScore) signals.push({ direction: "SHORT", pattern: "VAH_BUY_ABSORPTION", score, confirmation: "closed candle rejected VAH after positive delta", entryReference: last.close, invalidationReference: last.high });
  }

  const longPoc = previous.close < profile.poc && last.close > profile.poc && (!useDelta || lastDelta.delta > 0);
  if (longPoc) {
    const score = variant === "vp_only" ? 70 : Math.min(100, 65 + Math.min(25, Math.abs(deltaPct) * 0.5));
    if (score >= minScore) signals.push({ direction: "LONG", pattern: "POC_RECLAIM", score, confirmation: useDelta ? "closed candle reclaimed POC with positive delta" : "closed candle reclaimed POC", entryReference: last.close, invalidationReference: Math.min(last.low, profile.poc) });
  }
  const shortPoc = previous.close > profile.poc && last.close < profile.poc && (!useDelta || lastDelta.delta < 0);
  if (shortPoc) {
    const score = variant === "vp_only" ? 70 : Math.min(100, 65 + Math.min(25, Math.abs(deltaPct) * 0.5));
    if (score >= minScore) signals.push({ direction: "SHORT", pattern: "POC_REJECTION", score, confirmation: useDelta ? "closed candle lost POC with negative delta" : "closed candle lost POC", entryReference: last.close, invalidationReference: Math.max(last.high, profile.poc) });
  }

  if (last.close > profile.vah && (!useDelta || lastDelta.delta > 0)) {
    const score = variant === "vp_only" ? 72 : Math.min(100, 62 + Math.min(28, Math.abs(deltaPct) * 0.5));
    if (score >= minScore) signals.push({ direction: "LONG", pattern: "VAH_BREAKOUT", score, confirmation: useDelta ? "closed above VAH with positive delta" : "closed above VAH", entryReference: last.close, invalidationReference: profile.vah });
  }
  if (last.close < profile.val && (!useDelta || lastDelta.delta < 0)) {
    const score = variant === "vp_only" ? 72 : Math.min(100, 62 + Math.min(28, Math.abs(deltaPct) * 0.5));
    if (score >= minScore) signals.push({ direction: "SHORT", pattern: "VAL_BREAKDOWN", score, confirmation: useDelta ? "closed below VAL with negative delta" : "closed below VAL", entryReference: last.close, invalidationReference: profile.val });
  }

  return { profile, signals: signals.sort((a, b) => b.score - a.score), variant };
}
