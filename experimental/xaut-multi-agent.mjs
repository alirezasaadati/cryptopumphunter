// Experimental five-analyst ensemble for XAUT Futures.
// Deterministic analysts first; external LLM providers can be added behind the same interface later.
// This module only evaluates closed candles. It does not place orders.

const HOUR = 3_600_000;
const M15 = 900_000;

function ema(values, period) {
  const alpha = 2 / (period + 1);
  let current = null;
  const out = [];
  for (const value of values) {
    current = current === null ? value : alpha * value + (1 - alpha) * current;
    out.push(current);
  }
  return out;
}

function atr(candles, period = 14) {
  const trs = candles.map((c, i) => {
    const p = candles[i - 1];
    return p ? Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)) : c.high - c.low;
  });
  return trs.map((_, i) => {
    const start = Math.max(0, i - period + 1);
    const window = trs.slice(start, i + 1);
    return window.reduce((a, b) => a + b, 0) / window.length;
  });
}

function validate(candles, label, min = 30) {
  if (!Array.isArray(candles) || candles.length < min) throw new Error(label + " requires at least " + min + " closed candles");
  let last = -Infinity;
  for (const c of candles) {
    if (![c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite) ||
      c.time <= last || c.low <= 0 || c.high < c.low ||
      c.open < c.low || c.open > c.high || c.close < c.low || c.close > c.high || c.volume < 0) {
      throw new Error(label + " contains invalid or unordered candles");
    }
    last = c.time;
  }
}

function result(name, direction, confidence, reasons, veto = false) {
  return { name, direction, confidence: Math.max(0, Math.min(100, Math.round(confidence))), reasons, veto };
}

function trendAnalyst(h1, h4) {
  const c = h1.map(x => x.close);
  const e20 = ema(c, 20), e50 = ema(c, 50);
  const last = c.length - 1;
  let direction = "FLAT", confidence = 45;
  if (e20[last] > e50[last] && c[last] > e20[last]) { direction = "LONG"; confidence = 78; }
  if (e20[last] < e50[last] && c[last] < e20[last]) { direction = "SHORT"; confidence = 78; }
  const reasons = ["1h EMA20/EMA50 alignment", "1h close relative to EMA20"];
  if (h4?.length >= 55) {
    const h4c = h4.map(x => x.close), a = ema(h4c, 20), b = ema(h4c, 50), k = h4c.length - 1;
    const h4dir = a[k] > b[k] && h4c[k] > a[k] ? "LONG" : a[k] < b[k] && h4c[k] < a[k] ? "SHORT" : "FLAT";
    if (h4dir === direction && direction !== "FLAT") confidence += 12;
    else if (h4dir !== "FLAT" && direction !== "FLAT" && h4dir !== direction) confidence -= 25;
    reasons.push("4h regime: " + h4dir);
  }
  return result("trend", direction, confidence, reasons);
}

function structureAnalyst(h1) {
  const last = h1.length - 1, c = h1[last], window = h1.slice(-21, -1);
  const priorHigh = Math.max(...window.map(x => x.high));
  const priorLow = Math.min(...window.map(x => x.low));
  const a = atr(h1, 14)[last] || (c.high - c.low);
  if (c.close > priorHigh && c.close - c.open >= 0.8 * a)
    return result("market_structure", "LONG", 82, ["1h close broke prior 20-bar high", "bullish displacement"]);
  if (c.close < priorLow && c.open - c.close >= 0.8 * a)
    return result("market_structure", "SHORT", 82, ["1h close broke prior 20-bar low", "bearish displacement"]);
  return result("market_structure", "FLAT", 35, ["no confirmed 20-bar structure break"]);
}

function momentumAnalyst(m15) {
  const c = m15.map(x => x.close), last = c.length - 1;
  const fast = ema(c, 9), slow = ema(c, 21);
  const recent = m15.slice(-5);
  const up = recent.filter(x => x.close > x.open).length;
  const down = recent.length - up;
  if (fast[last] > slow[last] && up >= 3)
    return result("momentum", "LONG", 72 + (up === 5 ? 8 : 0), ["15m EMA9 above EMA21", up + "/5 recent candles bullish"]);
  if (fast[last] < slow[last] && down >= 3)
    return result("momentum", "SHORT", 72 + (down === 5 ? 8 : 0), ["15m EMA9 below EMA21", down + "/5 recent candles bearish"]);
  return result("momentum", "FLAT", 40, ["15m momentum is mixed"]);
}

function liquidityVolumeAnalyst(m15) {
  const last = m15.length - 1, c = m15[last], prior = m15.slice(-21, -1);
  const avgVol = prior.reduce((s, x) => s + x.volume, 0) / Math.max(1, prior.length);
  const sweptLow = c.low < Math.min(...prior.map(x => x.low)) && c.close > Math.min(...prior.map(x => x.low));
  const sweptHigh = c.high > Math.max(...prior.map(x => x.high)) && c.close < Math.max(...prior.map(x => x.high));
  const highVolume = avgVol > 0 && c.volume >= avgVol * 1.5;
  if (sweptLow && highVolume) return result("liquidity_volume", "LONG", 80, ["sell-side liquidity sweep and reclaim", "volume >= 1.5x 20-bar average"]);
  if (sweptHigh && highVolume) return result("liquidity_volume", "SHORT", 80, ["buy-side liquidity sweep and rejection", "volume >= 1.5x 20-bar average"]);
  return result("liquidity_volume", "FLAT", 38, ["no high-volume liquidity sweep confirmed"]);
}

function riskCritic(h1, m15, votes, cfg) {
  const last = m15[m15.length - 1], a = atr(m15, 14).at(-1);
  const rangePct = a / last.close;
  const longs = votes.filter(x => x.direction === "LONG").length;
  const shorts = votes.filter(x => x.direction === "SHORT").length;
  const conflict = longs > 0 && shorts > 0 && Math.abs(longs - shorts) <= 1;
  const excessiveVolatility = rangePct > cfg.maxAtrPct;
  const lastH1 = h1[h1.length - 1];
  const hugeBar = (lastH1.high - lastH1.low) > 3 * (atr(h1,14).at(-1) || 0);
  const veto = conflict || excessiveVolatility || hugeBar;
  const reasons = [];
  if (conflict) reasons.push("directional analyst conflict");
  if (excessiveVolatility) reasons.push("15m ATR percentage exceeds configured ceiling");
  if (hugeBar) reasons.push("last 1h candle range exceeds 3 ATR");
  if (!reasons.length) reasons.push("no hard risk veto detected");
  return result("risk_critic", "FLAT", veto ? 95 : 60, reasons, veto);
}

export const XAUT_ENSEMBLE_DEFAULTS = Object.freeze({
  minConsensus: 3,
  minDecisionScore: 72,
  maxAtrPct: 0.012,
  minConfidence: 55,
});

export function analyzeXautEnsemble({ h1, m15, h4 = null }, options = {}) {
  const cfg = { ...XAUT_ENSEMBLE_DEFAULTS, ...options };
  validate(h1, "1h", 60);
  validate(m15, "15m", 60);
  if (h4) validate(h4, "4h", 55);

  const analysts = [
    trendAnalyst(h1, h4),
    structureAnalyst(h1),
    momentumAnalyst(m15),
    liquidityVolumeAnalyst(m15),
  ];
  analysts.push(riskCritic(h1, m15, analysts, cfg));

  const eligible = analysts.filter(x => x.name !== "risk_critic" && x.confidence >= cfg.minConfidence);
  const counts = {
    LONG: eligible.filter(x => x.direction === "LONG").length,
    SHORT: eligible.filter(x => x.direction === "SHORT").length,
  };
  const side = counts.LONG === counts.SHORT ? "NO_TRADE" : counts.LONG > counts.SHORT ? "LONG" : "SHORT";
  const aligned = side === "NO_TRADE" ? [] : eligible.filter(x => x.direction === side);
  const avgConfidence = aligned.length ? aligned.reduce((s,x) => s + x.confidence, 0) / aligned.length : 0;
  const consensusRatio = aligned.length / 4;
  const decisionScore = Math.round(avgConfidence * 0.65 + consensusRatio * 35);
  const critic = analysts.find(x => x.name === "risk_critic");
  const vetoReasons = critic.reasons.filter(x => x !== "no hard risk veto detected");
  const decision = !critic.veto && aligned.length >= cfg.minConsensus && decisionScore >= cfg.minDecisionScore
    ? side : "NO_TRADE";

  return {
    symbol: "PF_XAUTUSD",
    evaluatedAt: m15[m15.length - 1].time + M15,
    decision,
    decisionScore,
    consensus: { long: counts.LONG, short: counts.SHORT, required: cfg.minConsensus },
    vetoed: critic.veto,
    vetoReasons,
    analysts,
    note: "Experimental decision support only; no orders are placed. External AI/ML providers are not yet connected.",
  };
}
