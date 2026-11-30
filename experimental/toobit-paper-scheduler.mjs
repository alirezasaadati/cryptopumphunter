// Scheduled Toobit public-market-data paper simulation.
// This module only uses unauthenticated GET market-data endpoints and Durable Object
// storage. It contains no exchange account, order, wallet, or signing integration.

import { XautFiveAnalystPaperTrader, fetchToobitCandles } from "./toobit-five-analyst-paper-runner.mjs";

const STATE_URL = "https://paper-state.internal";
const CONCURRENCY = 2;
const INITIAL_OPTIONS = Object.freeze({
  mode: "paper",
  initialBalance: 100,
  leverage: 10,
  riskPerTradePct: 0.01,
  maxDailyLossPct: 0.03,
  maxOpenPositions: 3,
  maxMarginUsagePct: 0.8,
});

async function durableRequest(env, path, payload = {}) {
  if (!env.SIGNAL_DELIVERY || !env.SIGNAL_DELIVERY_AUTH_SECRET) {
    throw new Error("Paper persistence requires the existing Signal Delivery Durable Object and its service secret.");
  }
  const id = env.SIGNAL_DELIVERY.idFromName("toobit-paper-portfolio-v1");
  const stub = env.SIGNAL_DELIVERY.get(id);
  const response = await stub.fetch(STATE_URL + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signal-delivery-secret": env.SIGNAL_DELIVERY_AUTH_SECRET,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error("Paper Durable Object " + path + " returned HTTP " + response.status);
  return response.json();
}

async function processSymbol(trader, symbol, now) {
  const [m15Raw, h1, h4] = await Promise.all([
    fetchToobitCandles(symbol, "15m", 61, fetch, now),
    fetchToobitCandles(symbol, "1h", 61, fetch, now),
    fetchToobitCandles(symbol, "4h", 56, fetch, now),
  ]);
  if (m15Raw.length < 61 || h1.length < 60 || h4.length < 55) {
    return { symbol, skipped: true, reason: "insufficient_closed_candles" };
  }
  const nextCandle = m15Raw[m15Raw.length - 1];
  const analysisCandles = m15Raw.slice(0, -1);
  const result = trader.step({
    symbol,
    h1: h1.slice(-60),
    m15: analysisCandles.slice(-60),
    h4: h4.slice(-55),
    next15mCandle: nextCandle,
  });
  return {
    symbol,
    skipped: result.skipped === true,
    decision: result.analysis?.decision || "NO_TRADE",
    decisionScore: result.analysis?.decisionScore ?? null,
    acceptedForPaperEntry: result.acceptedForPaperEntry === true,
    events: result.events || [],
  };
}

export async function runToobitPaperCycle(env, now = Date.now()) {
  const lockToken = crypto.randomUUID();
  const lock = await durableRequest(env, "/paper/lock/acquire", { token: lockToken });
  if (!lock.acquired) return { mode: "paper", skipped: true, reason: "another_cycle_is_running" };
  try {
  const startedAt = new Date(now).toISOString();
  const stored = await durableRequest(env, "/paper/state/load");
  const trader = new XautFiveAnalystPaperTrader(INITIAL_OPTIONS);
  if (stored.state) trader.restore(stored.state);

  const universe = await trader.refreshUniverse();
  if (!universe.length) throw new Error("Toobit returned no active USDT-M futures contracts; paper cycle aborted.");

  const results = new Array(universe.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= universe.length) return;
      const symbol = universe[index].symbol;
      try {
        results[index] = await processSymbol(trader, symbol, now);
      } catch (error) {
        results[index] = { symbol, error: String(error?.message || error).slice(0, 240) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, universe.length) }, worker));

  const snapshot = trader.snapshot();
  const allEvents = results.flatMap(x => x?.events || []);
  const report = {
    mode: "paper",
    startedAt,
    completedAt: new Date().toISOString(),
    universeCount: universe.length,
    scanned: results.filter(x => x && !x.error && !x.skipped).length,
    skipped: results.filter(x => x?.skipped).length,
    errors: results.filter(x => x?.error).length,
    decisions: {
      long: results.filter(x => x?.decision === "LONG").length,
      short: results.filter(x => x?.decision === "SHORT").length,
      noTrade: results.filter(x => x?.decision === "NO_TRADE").length,
    },
    acceptedForPaperEntry: results.filter(x => x?.acceptedForPaperEntry).length,
    events: allEvents.length,
    portfolio: snapshot.portfolio,
    errorSamples: results.filter(x => x?.error).slice(0, 10),
  };

  await durableRequest(env, "/paper/state/save", { state: snapshot, report });
  console.log("TOOBIT_PAPER_CYCLE", JSON.stringify(report));
  return report;
  } finally {
    await durableRequest(env, "/paper/lock/release", { token: lockToken }).catch(error => {
      console.error("TOOBIT_PAPER_LOCK_RELEASE_FAILED", String(error?.message || error));
    });
  }
}
