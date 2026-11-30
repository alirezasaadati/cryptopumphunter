const HOUR = 60 * 60 * 1000;
const M15 = 15 * 60 * 1000;

const DEFAULTS = Object.freeze({
  swingLeft: 3,
  swingRight: 3,
  displacementAtr: 1.2,
  orderBlockLookback: 5,
  minimumObScore: 65,
  maxObAgeHours: 96,
  invalidationAtr: 0.12,
  stopBufferAtr: 0.15,
  minRiskPct: 0.0025,
  maxRiskPct: 0.015,
  target1R: 1.5,
  target2R: 2.5,
  target1Fraction: 0.5,
  feePerSide: 0.0005,
  slippagePerSide: 0.0002,
  maxHoldHours: 24,
  startingEquity: 1000,
  riskPerTradePct: 0.005,
  onePositionAtATime: true,
});

function ema(values, period) {
  const out = Array(values.length).fill(null);
  const alpha = 2 / (period + 1);
  let value = null;
  for (let i = 0; i < values.length; i++) {
    value = value === null ? values[i] : values[i] * alpha + value * (1 - alpha);
    if (i >= period - 1) out[i] = value;
  }
  return out;
}

function atr(candles, period = 14) {
  const out = Array(candles.length).fill(null);
  let value = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    const tr = p
      ? Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close))
      : c.high - c.low;
    if (i < period) {
      value += tr;
      if (i === period - 1) out[i] = value / period;
    } else {
      value = (value * (period - 1) + tr) / period;
      out[i] = value;
    }
  }
  return out;
}

function sma(values, period) {
  const out = Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function validateCandles(candles, name) {
  if (!Array.isArray(candles) || candles.length < 100) {
    throw new Error(name + " requires at least 100 candles");
  }
  let previous = -Infinity;
  for (const c of candles) {
    if (![c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)) {
      throw new Error(name + " contains a non-numeric candle");
    }
    if (c.time <= previous || c.low <= 0 || c.high < c.low ||
        c.open < c.low || c.open > c.high || c.close < c.low || c.close > c.high ||
        c.volume < 0) {
      throw new Error(name + " contains an invalid or unordered candle");
    }
    previous = c.time;
  }
}

function confirmedPivots(candles, left, right) {
  const highs = Array(candles.length).fill(null);
  const lows = Array(candles.length).fill(null);
  for (let i = left + right; i < candles.length; i++) {
    const p = i - right;
    let isHigh = true, isLow = true;
    for (let j = p - left; j <= p + right; j++) {
      if (j === p) continue;
      if (candles[j].high >= candles[p].high) isHigh = false;
      if (candles[j].low <= candles[p].low) isLow = false;
    }
    if (isHigh) highs[i] = { price: candles[p].high, index: p };
    if (isLow) lows[i] = { price: candles[p].low, index: p };
  }
  return { highs, lows };
}

function buildOrderBlocks(h1, cfg) {
  const closes = h1.map(c => c.close);
  const volumes = h1.map(c => c.volume);
  const a = atr(h1, 14);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const v20 = sma(volumes, 20);
  const pivots = confirmedPivots(h1, cfg.swingLeft, cfg.swingRight);
  const zones = [];
  let lastHigh = null, lastLow = null;

  for (let i = 60; i < h1.length; i++) {
    if (pivots.highs[i]) lastHigh = pivots.highs[i];
    if (pivots.lows[i]) lastLow = pivots.lows[i];
    const c = h1[i], rangeAtr = a[i];
    if (!rangeAtr || !e20[i] || !e50[i]) continue;

    const bullBos = lastHigh && c.close > lastHigh.price && c.close > c.open &&
      c.close - c.open >= rangeAtr * cfg.displacementAtr;
    const bearBos = lastLow && c.close < lastLow.price && c.close < c.open &&
      c.open - c.close >= rangeAtr * cfg.displacementAtr;

    for (const side of ["LONG", "SHORT"]) {
      if (side === "LONG" && !bullBos) continue;
      if (side === "SHORT" && !bearBos) continue;

      let origin = -1;
      for (let j = i - 1; j >= Math.max(0, i - cfg.orderBlockLookback); j--) {
        const opposite = side === "LONG" ? h1[j].close < h1[j].open : h1[j].close > h1[j].open;
        if (opposite) { origin = j; break; }
      }
      if (origin < 0) continue;

      const ob = h1[origin];
      const low = side === "LONG" ? ob.low : ob.open;
      const high = side === "LONG" ? ob.open : ob.high;
      if (!(high > low)) continue;

      const hasFvg = i >= 2 && (side === "LONG"
        ? c.low > h1[i - 2].high
        : c.high < h1[i - 2].low);
      const volumeConfirmed = v20[i] !== null && c.volume >= v20[i] * 1.05;
      const trendAligned = side === "LONG"
        ? e20[i] > e50[i] && c.close > e20[i]
        : e20[i] < e50[i] && c.close < e20[i];
      const displacementRatio = Math.abs(c.close - c.open) / rangeAtr;
      const displacementPoints = displacementRatio >= 1.8 ? 25 : 20;
      const score = 30 + displacementPoints + (hasFvg ? 15 : 0) +
        (volumeConfirmed ? 10 : 0) + (trendAligned ? 15 : 0) + 10;

      const zone = {
        id: side + "-" + c.time + "-" + origin,
        side, low, high, createdAt: c.time + HOUR,
        originTime: ob.time, bosLevel: side === "LONG" ? lastHigh.price : lastLow.price,
        atrAtCreation: rangeAtr, score, hasFvg, volumeConfirmed, trendAligned,
        touched: false, used: false, invalid: false,
      };
      if (score >= cfg.minimumObScore) zones.push(zone);
    }
  }
  return zones;
}

function makeSignal(zone, candle, previous, atr15, h1Trend, cfg) {
  if (!previous || !atr15) return null;
  const intersects = candle.low <= zone.high && candle.high >= zone.low;
  if (!intersects) return null;
  const bullishConfirm = zone.side === "LONG" &&
    candle.close > candle.open && candle.close > previous.high &&
    candle.close >= candle.high - (candle.high - candle.low) * 0.30;
  const bearishConfirm = zone.side === "SHORT" &&
    candle.close < candle.open && candle.close < previous.low &&
    candle.close <= candle.low + (candle.high - candle.low) * 0.30;
  if (!bullishConfirm && !bearishConfirm) return null;

  const entry = candle.close;
  const stop = zone.side === "LONG"
    ? zone.low - cfg.stopBufferAtr * zone.atrAtCreation
    : zone.high + cfg.stopBufferAtr * zone.atrAtCreation;
  const risk = zone.side === "LONG" ? entry - stop : stop - entry;
  const riskPct = risk / entry;
  if (!(risk > 0) || riskPct < cfg.minRiskPct || riskPct > cfg.maxRiskPct) return null;

  const aligned = zone.side === "LONG" ? h1Trend === "BULL" : h1Trend === "BEAR";
  const score = Math.min(100, zone.score + (aligned ? 10 : 0));
  if (score < cfg.minimumObScore + 5) return null;
  const direction = zone.side === "LONG" ? 1 : -1;
  return {
    side: zone.side, signalTime: candle.time + M15, entry,
    stop, risk, riskPct, target1: entry + direction * risk * cfg.target1R,
    target2: entry + direction * risk * cfg.target2R,
    score, orderBlockId: zone.id, orderBlockLow: zone.low,
    orderBlockHigh: zone.high, orderBlockCreatedAt: zone.createdAt,
    bosLevel: zone.bosLevel, hasFvg: zone.hasFvg,
    volumeConfirmed: zone.volumeConfirmed, trendAligned: aligned,
  };
}

function summarize(trades) {
  const wins = trades.filter(t => t.netR > 0);
  const losses = trades.filter(t => t.netR < 0);
  const grossWin = wins.reduce((s, t) => s + t.netR, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netR, 0));
  let equityR = 0, peak = 0, maxDrawdownR = 0;
  for (const t of trades) {
    equityR += t.netR;
    peak = Math.max(peak, equityR);
    maxDrawdownR = Math.max(maxDrawdownR, peak - equityR);
  }
  return {
    trades: trades.length, wins: wins.length, losses: losses.length,
    winRatePct: trades.length ? wins.length / trades.length * 100 : 0,
    netR: trades.reduce((s, t) => s + t.netR, 0),
    expectancyR: trades.length ? trades.reduce((s, t) => s + t.netR, 0) / trades.length : 0,
    profitFactor: grossLoss ? grossWin / grossLoss : grossWin ? null : 0,
    maxDrawdownR,
  };
}

export function runXautOrderBlockBacktest(h1, m15, options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  validateCandles(h1, "1h data");
  validateCandles(m15, "15m data");
  const zones = buildOrderBlocks(h1, cfg);
  const h1Close = h1.map(c => c.close);
  const h1E20 = ema(h1Close, 20), h1E50 = ema(h1Close, 50);
  const m15Close = m15.map(c => c.close);
  const m15Atr = atr(m15, 14);
  const trades = [];
  const rejected = { noZoneTouch: 0, noEntryConfirmation: 0, invalidated: 0, riskOutsideRange: 0, scoreBelowThreshold: 0 };
  const usedZones = new Set();
  let activeUntil = -1;
  let hIndex = -1;
  let lastH1Trend = "NEUTRAL";

  for (let i = 60; i < m15.length - 2; i++) {
    const bar = m15[i], previous = m15[i - 1], closeTime = bar.time + M15;
    while (hIndex + 1 < h1.length && h1[hIndex + 1].time + HOUR <= closeTime) {
      hIndex++;
      if (h1E20[hIndex] && h1E50[hIndex]) {
        lastH1Trend = h1E20[hIndex] > h1E50[hIndex] && h1[hIndex].close > h1E20[hIndex]
          ? "BULL"
          : h1E20[hIndex] < h1E50[hIndex] && h1[hIndex].close < h1E20[hIndex]
            ? "BEAR" : "NEUTRAL";
      }
    }
    if (closeTime <= activeUntil) continue;

    const liveZones = zones.filter(z => !z.used && !z.invalid &&
      z.createdAt <= closeTime && closeTime - z.createdAt <= cfg.maxObAgeHours * HOUR);
    for (const zone of liveZones) {
      const buffer = (m15Atr[i] || zone.atrAtCreation) * cfg.invalidationAtr;
      if (zone.side === "LONG" && bar.close < zone.low - buffer) {
        zone.invalid = true; rejected.invalidated++; continue;
      }
      if (zone.side === "SHORT" && bar.close > zone.high + buffer) {
        zone.invalid = true; rejected.invalidated++; continue;
      }
      const touched = bar.low <= zone.high && bar.high >= zone.low;
      if (!touched) { rejected.noZoneTouch++; continue; }
      zone.touched = true;
      const signal = makeSignal(zone, bar, previous, m15Atr[i], lastH1Trend, cfg);
      if (!signal) { rejected.noEntryConfirmation++; continue; }

      const entryIndex = i + 1;
      const entryBar = m15[entryIndex];
      const direction = signal.side === "LONG" ? 1 : -1;
      const entry = entryBar.open * (1 + direction * cfg.slippagePerSide);
      const stop = signal.stop;
      const risk = direction === 1 ? entry - stop : stop - entry;
      const riskPct = risk / entry;
      if (!(risk > 0) || riskPct < cfg.minRiskPct || riskPct > cfg.maxRiskPct) {
        rejected.riskOutsideRange++; continue;
      }
      signal.entry = entry;
      signal.stop = stop;
      signal.risk = risk;
      signal.riskPct = riskPct;
      signal.target1 = entry + direction * risk * cfg.target1R;
      signal.target2 = entry + direction * risk * cfg.target2R;
      signal.entryTime = entryBar.time;
      zone.used = true;
      usedZones.add(zone.id);

      const trade = { ...signal, exitTime: null, exitPrice: null, exitReason: null,
        target1Hit: false, target2Hit: false, netR: 0, remaining: 1 };
      const maxTime = entryBar.time + cfg.maxHoldHours * HOUR;
      let target1BarTime = null;
      for (let k = entryIndex; k < m15.length && m15[k].time <= maxTime; k++) {
        const b = m15[k];
        const stopGap = direction === 1 ? b.open <= stop : b.open >= stop;
        const stopTouch = direction === 1 ? b.low <= stop : b.high >= stop;
        if (stopGap || stopTouch) {
          const rawExit = stopGap ? b.open : stop;
          const fill = rawExit * (1 - direction * cfg.slippagePerSide);
          const r = direction * (fill - entry) / risk;
          const feeR = cfg.feePerSide * (entry + fill) / risk;
          trade.netR += trade.remaining * (r - feeR);
          trade.remaining = 0;
          trade.exitTime = b.time; trade.exitPrice = fill; trade.exitReason = "STOP";
          break;
        }
        if (!trade.target1Hit && (direction === 1 ? b.high >= trade.target1 : b.low <= trade.target1)) {
          const fill = trade.target1 * (1 - direction * cfg.slippagePerSide);
          const r = direction * (fill - entry) / risk;
          const feeR = cfg.feePerSide * (entry + fill) / risk;
          trade.netR += cfg.target1Fraction * (r - feeR);
          trade.remaining -= cfg.target1Fraction;
          trade.target1Hit = true;
          target1BarTime = b.time;
        }
        if (trade.target1Hit && !trade.target2Hit && b.time > target1BarTime &&
            (direction === 1 ? b.high >= trade.target2 : b.low <= trade.target2)) {
          const fill = trade.target2 * (1 - direction * cfg.slippagePerSide);
          const r = direction * (fill - entry) / risk;
          const feeR = cfg.feePerSide * (entry + fill) / risk;
          trade.netR += trade.remaining * (r - feeR);
          trade.remaining = 0;
          trade.target2Hit = true;
          trade.exitTime = b.time; trade.exitPrice = fill; trade.exitReason = "TARGET_2";
          break;
        }
        if (b.time >= maxTime) {
          const fill = b.close * (1 - direction * cfg.slippagePerSide);
          const r = direction * (fill - entry) / risk;
          const feeR = cfg.feePerSide * (entry + fill) / risk;
          trade.netR += trade.remaining * (r - feeR);
          trade.remaining = 0;
          trade.exitTime = b.time; trade.exitPrice = fill; trade.exitReason = "TIME_EXIT";
        }
      }
      if (!trade.exitTime) {
        let last = null;
        for (let j = m15.length - 1; j >= entryIndex; j--) {
          if (m15[j].time <= maxTime) { last = m15[j]; break; }
        }
        if (!last) last = m15[m15.length - 1];
        const fill = last.close * (1 - direction * cfg.slippagePerSide);
        const r = direction * (fill - entry) / risk;
        const feeR = cfg.feePerSide * (entry + fill) / risk;
        trade.netR += trade.remaining * (r - feeR);
        trade.remaining = 0;
        trade.exitTime = last.time; trade.exitPrice = fill; trade.exitReason = "DATA_END";
      }
      trades.push(trade);
      activeUntil = trade.exitTime;
      i = Math.max(i, Math.floor((trade.exitTime - m15[0].time) / M15));
      break;
    }
  }

  const longs = trades.filter(t => t.side === "LONG");
  const shorts = trades.filter(t => t.side === "SHORT");
  return {
    symbol: options.symbol || "PF_XAUTUSD",
    settings: cfg,
    candles: { h1: h1.length, m15: m15.length },
    orderBlocks: zones.length,
    usedOrderBlocks: usedZones.size,
    summary: summarize(trades),
    long: summarize(longs),
    short: summarize(shorts),
    rejected,
    trades,
  };
}

export { DEFAULTS as XAUT_ORDER_BLOCK_DEFAULTS };
