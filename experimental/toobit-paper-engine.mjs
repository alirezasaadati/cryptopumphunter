// Toobit-compatible paper execution simulator.
// SAFETY: this module is simulation-only. It has no authenticated API client,
// order endpoint, wallet access, or real-execution adapter.

export const PAPER_DEFAULTS = Object.freeze({
  mode: "paper",
  initialBalance: 100,
  leverage: 10,
  riskPerTradePct: 0.01,
  maxDailyLossPct: 0.03,
  maxOpenPositions: 3,
  maxMarginUsagePct: 0.8,
  feePerSide: 0.0005,
  slippagePerSide: 0.0002,
  target1R: 1.5,
  target2R: 2.5,
  target1ClosePct: 0.5,
});

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new Error(name + " must be a positive finite number");
}

function validateCandle(c) {
  if (!c || ![c.time,c.open,c.high,c.low,c.close].every(Number.isFinite) ||
      c.low <= 0 || c.high < c.low || c.open < c.low || c.open > c.high ||
      c.close < c.low || c.close > c.high) {
    throw new Error("Invalid OHLC candle");
  }
}

function normalizeContract(c) {
  const symbol = String(c.symbol ?? c.contractCode ?? c.contractName ?? "").trim().toUpperCase();
  const status = String(c.status ?? "").toUpperCase();
  const type = String(c.type ?? c.contractType ?? "FUTURE").toUpperCase();
  return { symbol, status, type, raw: c };
}

// Public metadata only. This function never authenticates and never places orders.
export async function discoverToobitTradableFutures(fetchImpl = fetch) {
  const response = await fetchImpl("https://api.toobit.com/api/v1/exchangeInfo", {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("Toobit exchangeInfo HTTP " + response.status);
  const payload = await response.json();
  const contracts = Array.isArray(payload.contracts) ? payload.contracts : [];
  return contracts.map(normalizeContract)
    .filter(c => c.symbol && c.status === "TRADING" && c.type === "FUTURE" && c.raw.inverse !== true && String(c.raw.quoteAsset ?? "USDT").toUpperCase() === "USDT")
    .map(c => ({ symbol: c.symbol, status: c.status, type: c.type, metadata: c.raw }));
}

export class PaperTradingEngine {
  constructor(options = {}) {
    const cfg = { ...PAPER_DEFAULTS, ...options };
    if (cfg.mode !== "paper") throw new Error("Safety lock: only mode='paper' is supported");
    finitePositive(cfg.initialBalance, "initialBalance");
    finitePositive(cfg.leverage, "leverage");
    finitePositive(cfg.riskPerTradePct, "riskPerTradePct");
    finitePositive(cfg.maxDailyLossPct, "maxDailyLossPct");
    if (cfg.leverage > 10) throw new Error("Safety lock: paper leverage cannot exceed the approved 10x setting");
    if (!(cfg.riskPerTradePct > 0 && cfg.riskPerTradePct <= 0.02)) throw new Error("riskPerTradePct must be <= 2%");
    if (!(cfg.maxDailyLossPct > 0 && cfg.maxDailyLossPct <= 0.05)) throw new Error("maxDailyLossPct must be <= 5%");
    this.config = Object.freeze(cfg);
    this.balance = cfg.initialBalance;
    this.peakBalance = this.balance;
    this.maxDrawdownPct = 0;
    this.positions = new Map();
    this.closedTrades = [];
    this.events = [];
    this.dayKey = null;
    this.dayStartBalance = this.balance;
    this.halted = false;
  }

  restoreState(snapshot) {
    if (!snapshot || snapshot.mode !== "paper" || snapshot.config?.mode !== "paper") throw new Error("Invalid paper state snapshot");
    if (Number(snapshot.config.leverage) > 10 || Number(snapshot.config.leverage) !== this.config.leverage) throw new Error("Persisted leverage does not match the approved paper configuration");
    if (!Number.isFinite(snapshot.balance) || snapshot.balance <= 0 || !Array.isArray(snapshot.positions) || !Array.isArray(snapshot.closedTrades)) throw new Error("Corrupt paper state snapshot");
    this.balance = snapshot.balance;
    this.peakBalance = Number(snapshot.peakBalance) || this.balance;
    this.maxDrawdownPct = Number(snapshot.maxDrawdownPct) || 0;
    this.dayKey = snapshot.dayKey || null;
    this.dayStartBalance = Number(snapshot.dayStartBalance) || this.balance;
    this.halted = snapshot.halted === true;
    this.positions = new Map(snapshot.positions);
    this.closedTrades = snapshot.closedTrades.slice(-500);
    this.events = [];
    return this;
  }

  get usedMargin() {
    return [...this.positions.values()].reduce((sum, p) => sum + p.margin, 0);
  }

  get availableMargin() {
    return Math.max(0, this.balance - this.usedMargin);
  }

  get summary() {
    const wins = this.closedTrades.filter(t => t.netPnl > 0);
    const losses = this.closedTrades.filter(t => t.netPnl < 0);
    const grossWin = wins.reduce((s,t) => s + t.netPnl, 0);
    const grossLoss = Math.abs(losses.reduce((s,t) => s + t.netPnl, 0));
    return {
      mode: "paper",
      balance: round(this.balance, 8),
      peakBalance: round(this.peakBalance, 8),
      openPositions: this.positions.size,
      closedTrades: this.closedTrades.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: this.closedTrades.length ? round(100 * wins.length / this.closedTrades.length, 2) : 0,
      netPnl: round(this.closedTrades.reduce((s,t) => s + t.netPnl, 0), 8),
      profitFactor: grossLoss ? round(grossWin / grossLoss, 4) : grossWin ? null : 0,
      maxDrawdownPct: round(this.maxDrawdownPct, 2),
      usedMargin: round(this.usedMargin, 8),
      availableMargin: round(this.availableMargin, 8),
      halted: this.halted,
    };
  }

  onClosedCandle({ symbol, candle, decision = null }) {
    if (this.config.mode !== "paper") throw new Error("Safety lock: non-paper execution is disabled");
    validateCandle(candle);
    const key = new Date(candle.time).toISOString().slice(0, 10);
    if (this.dayKey !== key) {
      this.dayKey = key;
      this.dayStartBalance = this.balance;
      this.halted = false;
      this.events.push({ type: "DAY_RESET", time: candle.time, balance: this.balance });
    }

    const normalized = String(symbol || "").toUpperCase();
    const existing = this.positions.get(normalized);
    const hadPositionAtCandleStart = Boolean(existing);
    if (existing) this.#managePosition(existing, candle);

    if (!hadPositionAtCandleStart && !this.halted && !this.positions.has(normalized) && decision &&
        (decision.decision === "LONG" || decision.decision === "SHORT")) {
      this.#tryOpen(normalized, candle, decision);
      const opened = this.positions.get(normalized);
      if (opened) this.#managePosition(opened, candle, true);
    }

    this.#checkDailyStop(candle.time);
    this.peakBalance = Math.max(this.peakBalance, this.balance);
    if (this.peakBalance > 0) this.maxDrawdownPct = Math.max(this.maxDrawdownPct, 100 * (this.peakBalance - this.balance) / this.peakBalance);
    return { summary: this.summary, events: this.events.splice(0) };
  }

  #tryOpen(symbol, candle, decision) {
    if (!symbol || this.positions.size >= this.config.maxOpenPositions) return;
    if (Number(decision.decisionScore) < 72 || decision.vetoed) return;
    const direction = decision.decision === "LONG" ? 1 : -1;
    const entry = candle.open * (1 + direction * this.config.slippagePerSide);
    const stop = Number(decision.stop);
    if (!Number.isFinite(stop) || (direction === 1 ? stop >= entry : stop <= entry)) return;
    const riskPerUnit = Math.abs(entry - stop);
    const riskCash = this.balance * this.config.riskPerTradePct;
    let quantity = riskCash / riskPerUnit;
    const notional = quantity * entry;
    const margin = notional / this.config.leverage;
    const marginCap = this.balance * this.config.maxMarginUsagePct - this.usedMargin;
    if (margin > marginCap) {
      quantity = Math.max(0, marginCap * this.config.leverage / entry);
    }
    if (!(quantity > 0)) return;
    const finalNotional = quantity * entry;
    const finalMargin = finalNotional / this.config.leverage;
    const actualRisk = quantity * riskPerUnit;
    const target1 = entry + direction * riskPerUnit * this.config.target1R;
    const target2 = entry + direction * riskPerUnit * this.config.target2R;
    const entryFee = finalNotional * this.config.feePerSide;
    this.balance -= entryFee;
    this.positions.set(symbol, {
      symbol, side: decision.decision, direction, entry, initialStop: stop, stop,
      target1, target2, riskPerUnit, quantity, remainingQty: quantity, margin: finalMargin,
      entryFee, realizedPnl: -entryFee, target1Hit: false, openedAt: candle.time,
      decisionScore: Number(decision.decisionScore), consensus: decision.consensus ?? null,
    });
    this.events.push({ type: "OPEN", symbol, side: decision.decision, entry, stop, target1, target2,
      quantity, margin: finalMargin, leverage: this.config.leverage, riskCash: actualRisk, time: candle.time });
  }

  #managePosition(p, candle, justOpened = false) {
    const d = p.direction;
    const stopHit = d === 1 ? candle.low <= p.stop : candle.high >= p.stop;
    // Conservative intrabar ordering: if stop and target are both touched, stop wins.
    if (stopHit) {
      const raw = d === 1 ? (candle.open <= p.stop ? candle.open : p.stop) : (candle.open >= p.stop ? candle.open : p.stop);
      this.#closeQty(p, p.remainingQty, raw * (1 - d * this.config.slippagePerSide), "STOP", candle.time);
      return;
    }

    if (!p.target1Hit && (d === 1 ? candle.high >= p.target1 : candle.low <= p.target1)) {
      const qty = p.quantity * this.config.target1ClosePct;
      this.#closeQty(p, qty, p.target1 * (1 - d * this.config.slippagePerSide), "TARGET_1", candle.time);
      p.target1Hit = true;
      p.stop = p.entry; // protect remaining paper position at breakeven after TP1
      this.events.push({ type: "STOP_MOVED_TO_BREAKEVEN", symbol: p.symbol, stop: p.stop, time: candle.time });
    } else if (p.target1Hit && (d === 1 ? candle.high >= p.target2 : candle.low <= p.target2)) {
      this.#closeQty(p, p.remainingQty, p.target2 * (1 - d * this.config.slippagePerSide), "TARGET_2", candle.time);
    }
  }

  #closeQty(p, qty, exitPrice, reason, time) {
    const closedQty = Math.min(qty, p.remainingQty);
    if (!(closedQty > 0)) return;
    const pnl = closedQty * p.direction * (exitPrice - p.entry);
    const exitFee = closedQty * exitPrice * this.config.feePerSide;
    const net = pnl - exitFee;
    this.balance += pnl - exitFee;
    p.realizedPnl += net;
    p.remainingQty -= closedQty;
    p.margin *= p.remainingQty / (p.remainingQty + closedQty);
    this.events.push({ type: "PARTIAL_CLOSE", symbol: p.symbol, reason, quantity: closedQty, exitPrice, pnl: net, time });
    if (p.remainingQty <= p.quantity * 1e-10) {
      this.positions.delete(p.symbol);
      this.closedTrades.push({ symbol: p.symbol, side: p.side, openedAt: p.openedAt, closedAt: time,
        entry: p.entry, exit: exitPrice, netPnl: p.realizedPnl, reason, decisionScore: p.decisionScore });
      if (this.closedTrades.length > 500) this.closedTrades.splice(0, this.closedTrades.length - 500);
      this.events.push({ type: "CLOSE", symbol: p.symbol, reason, netPnl: p.realizedPnl, time });
    }
    this.#checkDailyStop(time);
  }

  #checkDailyStop(time) {
    const lossLimit = this.dayStartBalance * this.config.maxDailyLossPct;
    const dailyLoss = this.dayStartBalance - this.balance;
    if (dailyLoss >= lossLimit && !this.halted) {
      this.halted = true;
      this.events.push({ type: "DAILY_LOSS_LIMIT", dailyLoss, limit: lossLimit, time });
    }
  }

  exportState() {
    return JSON.parse(JSON.stringify({
      mode: "paper", config: this.config, balance: this.balance, peakBalance: this.peakBalance, maxDrawdownPct: this.maxDrawdownPct,
      dayKey: this.dayKey, dayStartBalance: this.dayStartBalance, halted: this.halted,
      positions: [...this.positions.entries()], closedTrades: this.closedTrades,
    }));
  }
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
