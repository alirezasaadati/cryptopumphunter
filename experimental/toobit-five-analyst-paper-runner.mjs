// Read-only Toobit public market-data adapter + five-analyst paper trader.
// No authenticated endpoints or order submission are used.

import { analyzeXautEnsemble } from "./xaut-multi-agent.mjs";
import { PaperTradingEngine, discoverToobitTradableFutures } from "./toobit-paper-engine.mjs";

const INTERVAL_MS = Object.freeze({ "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 });

export async function fetchToobitCandles(symbol, interval, limit = 200, fetchImpl = fetch, now = Date.now()) {
  if (!Object.hasOwn(INTERVAL_MS, interval)) throw new Error("Unsupported interval: " + interval);
  if (!Number.isInteger(limit) || limit < 60 || limit > 1000) throw new Error("limit must be between 60 and 1000");
  const url = new URL("https://api.toobit.com/quote/v1/klines");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(limit));
  const response = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("Toobit klines HTTP " + response.status + " for " + symbol + " " + interval);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("Unexpected Toobit kline response for " + symbol);
  const duration = INTERVAL_MS[interval];
  return rows.map(row => ({
    time: Number(row[0]), open: Number(row[1]), high: Number(row[2]),
    low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]),
  })).filter(c => Object.values(c).every(Number.isFinite) && c.time + duration <= now)
    .sort((a,b) => a.time - b.time);
}

function makeStop(direction, m15, entry) {
  const prior = m15.slice(-9, -1);
  if (prior.length !== 8) return null;
  const ranges = m15.slice(-15, -1).map(c => c.high - c.low);
  if (ranges.length !== 14) return null;
  const avgRange = ranges.reduce((s,x) => s + x, 0) / ranges.length;
  const swing = direction === "LONG" ? Math.min(...prior.map(c => c.low)) : Math.max(...prior.map(c => c.high));
  const stop = direction === "LONG" ? swing - 0.2 * avgRange : swing + 0.2 * avgRange;
  const riskPct = Math.abs(entry - stop) / entry;
  if (!Number.isFinite(stop) || !(riskPct >= 0.0025 && riskPct <= 0.015)) return null;
  return stop;
}

export class XautFiveAnalystPaperTrader {
  constructor(options = {}) {
    this.engine = new PaperTradingEngine(options);
    this.lastProcessed = new Map();
    this.universe = [];
  }

  async refreshUniverse(fetchImpl = fetch) {
    this.universe = await discoverToobitTradableFutures(fetchImpl);
    return this.universe;
  }

  // h1/m15/h4 must contain CLOSED candles; next15mCandle is the next candle
  // used for the simulated entry at its open and subsequent OHLC risk handling.
  step({ symbol, h1, m15, h4, next15mCandle }) {
    if (!symbol || !Array.isArray(h1) || !Array.isArray(m15) || !Array.isArray(h4) || !next15mCandle) {
      throw new Error("symbol, h1, m15, h4 and next15mCandle are required");
    }
    const lastTime = this.lastProcessed.get(symbol);
    if (lastTime !== undefined && next15mCandle.time <= lastTime) {
      return { skipped: true, reason: "duplicate_or_old_candle", summary: this.engine.summary, events: [] };
    }
    const rawAnalysis = analyzeXautEnsemble({ h1, m15, h4 });
    const analysis = { ...rawAnalysis, symbol };
    let decision = null;
    if (analysis.decision === "LONG" || analysis.decision === "SHORT") {
      const stop = makeStop(analysis.decision, m15, next15mCandle.open);
      if (stop !== null) decision = { ...analysis, stop };
    }
    const result = this.engine.onClosedCandle({
      symbol, candle: next15mCandle, decision,
    });
    this.lastProcessed.set(symbol, next15mCandle.time);
    return { skipped: false, analysis, acceptedForPaperEntry: Boolean(decision), ...result };
  }

  restore(snapshot) {
    if (!snapshot || snapshot.mode !== "paper" || !Array.isArray(snapshot.lastProcessed)) throw new Error("Invalid paper runner snapshot");
    this.engine.restoreState(snapshot.state);
    this.lastProcessed = new Map(snapshot.lastProcessed);
    this.universe = Array.isArray(snapshot.universe) ? snapshot.universe.map(symbol => ({ symbol })) : [];
    return this;
  }

  snapshot() {
    return {
      mode: "paper",
      universeCount: this.universe.length,
      universe: this.universe.map(x => x.symbol),
      lastProcessed: [...this.lastProcessed.entries()],
      portfolio: this.engine.summary,
      state: this.engine.exportState(),
    };
  }
}
