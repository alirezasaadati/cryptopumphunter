#!/usr/bin/env node
/**
 * Offline replay/backtest for the three order-flow variants.
 *
 * Reads collector NDJSON files from data/order-flow/raw-executions.
 * Conservative assumptions: next-bar-open entry, invalidation reference stop,
 * fixed R-multiple target, stop-first if TP and SL touch in the same candle.
 * Fees/slippage are explicit command-line bps inputs (default zero).
 */
import { readdir, mkdir, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { buildVolumeDeltaProfile, detectOrderFlowSignals } from "../src/order-flow-engine.js";

const VARIANTS = ["vp_only", "vp_delta", "vp_delta_absorption"];
const DAY_MS = 86400000;
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function numberArg(name, fallback, min = 0) {
  const n = Number(arg(name, String(fallback)));
  if (!Number.isFinite(n) || n < min) throw new Error(`--${name} must be >= ${min}`);
  return n;
}
function parseDays(value) {
  const days = value.split(",").map(Number);
  if (!days.length || days.some(n => !Number.isInteger(n) || n < 1)) throw new Error("--days must be comma-separated positive integers");
  return days;
}
function parseExecution(line, file, lineNo) {
  const row = JSON.parse(line);
  const timestamp = Number(row.timestamp);
  const price = Number(row.price);
  const quoteVolume = Number(row.quoteVolume);
  const aggressorSide = String(row.aggressorSide || "").toLowerCase();
  if (!Number.isFinite(timestamp) || !Number.isFinite(price) || price <= 0 ||
      !Number.isFinite(quoteVolume) || quoteVolume <= 0 ||
      !["buy", "sell"].includes(aggressorSide) || !row.executionUid) {
    throw new Error(`Invalid execution at ${file}:${lineNo}`);
  }
  return { timestamp, price, quoteVolume, aggressorSide, executionUid: String(row.executionUid) };
}
export function buildCandles(executions, intervalMinutes = 60) {
  const intervalMs = intervalMinutes * 60000;
  const map = new Map();
  for (const trade of executions) {
    const start = Math.floor(trade.timestamp / intervalMs) * intervalMs;
    let candle = map.get(start);
    if (!candle) {
      candle = { openTime: start, closeTime: start + intervalMs, open: trade.price, high: trade.price, low: trade.price, close: trade.price, trades: [] };
      map.set(start, candle);
    }
    candle.high = Math.max(candle.high, trade.price);
    candle.low = Math.min(candle.low, trade.price);
    candle.close = trade.price;
    candle.trades.push(trade);
  }
  const observed = [...map.values()].sort((a, b) => a.openTime - b.openTime);
  if (!observed.length) return [];
  const complete = [];
  for (const candle of observed) {
    const previous = complete[complete.length - 1];
    if (previous) {
      for (let time = previous.openTime + intervalMs; time < candle.openTime; time += intervalMs) {
        complete.push({
          openTime: time, closeTime: time + intervalMs,
          open: previous.close, high: previous.close, low: previous.close, close: previous.close,
          trades: [], synthetic: true
        });
      }
    }
    complete.push(candle);
  }
  return complete;
}
function simulateTrade(signal, entryBar, futureCandles, options) {
  const entry = entryBar.open;
  const stop = Number(signal.invalidationReference);
  const long = signal.direction === "LONG";
  const risk = long ? entry - stop : stop - entry;
  if (!Number.isFinite(risk) || risk <= 0) return null;
  const target = long ? entry + risk * options.rr : entry - risk * options.rr;
  const maxBars = Math.min(options.maxHoldBars, futureCandles.length);
  let exitPrice = null;
  let exitIndex = -1;
  let exitReason = "time_exit";
  for (let k = 0; k < maxBars; k += 1) {
    const bar = futureCandles[k];
    if (long) {
      if (bar.open <= stop) { exitPrice = bar.open; exitReason = "stop_gap"; }
      else if (bar.open >= target) { exitPrice = target; exitReason = "target_gap"; }
      else if (bar.low <= stop && bar.high >= target) { exitPrice = stop; exitReason = "stop_first_same_bar"; }
      else if (bar.low <= stop) { exitPrice = stop; exitReason = "stop"; }
      else if (bar.high >= target) { exitPrice = target; exitReason = "target"; }
    } else {
      if (bar.open >= stop) { exitPrice = bar.open; exitReason = "stop_gap"; }
      else if (bar.open <= target) { exitPrice = target; exitReason = "target_gap"; }
      else if (bar.high >= stop && bar.low <= target) { exitPrice = stop; exitReason = "stop_first_same_bar"; }
      else if (bar.high >= stop) { exitPrice = stop; exitReason = "stop"; }
      else if (bar.low <= target) { exitPrice = target; exitReason = "target"; }
    }
    if (exitPrice !== null) { exitIndex = k; break; }
  }
  if (exitPrice === null) {
    exitIndex = Math.max(0, maxBars - 1);
    exitPrice = futureCandles[exitIndex].close;
  }
  const grossR = long ? (exitPrice - entry) / risk : (entry - exitPrice) / risk;
  const costR = (2 * (options.feeBps + options.slippageBps) / 10000) * entry / risk;
  return {
    direction: signal.direction, pattern: signal.pattern, score: signal.score,
    entry, stop, target, exit: exitPrice, exitReason, grossR,
    netR: grossR - costR, costR, holdBars: exitIndex + 1
  };
}
function summarize(trades) {
  const wins = trades.filter(t => t.netR > 0).length;
  const losses = trades.filter(t => t.netR <= 0).length;
  let equity = 0, peak = 0, maxDrawdownR = 0;
  for (const trade of trades) {
    equity += trade.netR;
    peak = Math.max(peak, equity);
    maxDrawdownR = Math.max(maxDrawdownR, peak - equity);
  }
  const netR = trades.reduce((sum, t) => sum + t.netR, 0);
  return {
    trades: trades.length, wins, losses,
    winRatePct: trades.length ? wins / trades.length * 100 : null,
    netR, expectancyR: trades.length ? netR / trades.length : null,
    maxDrawdownR, averageHoldBars: trades.length ? trades.reduce((s, t) => s + t.holdBars, 0) / trades.length : null
  };
}
export function replayVariant(executions, options) {
  const candles = buildCandles(executions, options.intervalMinutes);
  const closedTrades = [];
  let tradeStart = 0;
  let tradeEnd = 0;
  let i = 1;
  while (i < candles.length - 1) {
    const current = candles[i];
    const cutoff = current.closeTime;
    if (options.signalStartTime !== undefined && cutoff < options.signalStartTime) { i += 1; continue; }
    const windowStart = cutoff - options.profileHours * 3600000;
    while (tradeEnd < executions.length && executions[tradeEnd].timestamp <= cutoff) tradeEnd += 1;
    while (tradeStart < tradeEnd && executions[tradeStart].timestamp < windowStart) tradeStart += 1;
    const profileTrades = executions.slice(tradeStart, tradeEnd);
    if (profileTrades.length < options.minProfileTrades) { i += 1; continue; }
    const binSize = current.close * options.binPercent / 100;
    const result = detectOrderFlowSignals({
      trades: profileTrades, candles: [candles[i - 1], current], binSize,
      minScore: options.minScore, variant: options.variant, decisionTime: cutoff
    });
    const signal = result.signals[0];
    if (!signal) { i += 1; continue; }
    const entryBar = candles[i + 1];
    const trade = simulateTrade(signal, entryBar, candles.slice(i + 1), options);
    if (!trade) { i += 1; continue; }
    closedTrades.push({ ...trade, signalTime: cutoff, entryTime: entryBar.openTime });
    i += trade.holdBars + 1;
  }
  return { candles: candles.length, ...summarize(closedTrades), trades: closedTrades };
}
async function loadExecutions(directory, selectedSymbols) {
  const files = (await readdir(directory)).filter(name => name.endsWith(".ndjson"));
  const symbols = selectedSymbols?.length ? files.filter(f => selectedSymbols.includes(f.replace(/\.ndjson$/, ""))) : files;
  const output = [];
  for (const file of symbols) {
    const executions = [];
    const input = createInterface({ input: createReadStream(path.join(directory, file), { encoding: "utf8" }), crlfDelay: Infinity });
    let lineNo = 0;
    for await (const line of input) {
      lineNo += 1;
      if (!line.trim()) continue;
      const trade = parseExecution(line, file, lineNo);
      executions.push(trade);
    }
    executions.sort((a, b) => a.timestamp - b.timestamp || a.executionUid.localeCompare(b.executionUid));
    let writeIndex = 0;
    for (let readIndex = 0; readIndex < executions.length; readIndex += 1) {
      if (readIndex > 0 && executions[readIndex].executionUid === executions[readIndex - 1].executionUid) continue;
      executions[writeIndex++] = executions[readIndex];
    }
    executions.length = writeIndex;
    if (executions.length) output.push({ symbol: file.replace(/\.ndjson$/, ""), executions });
  }
  return output;
}
async function main() {
  const dataDir = path.resolve(arg("data-dir", "data/order-flow"));
  const rawDir = path.join(dataDir, "raw-executions");
  const selectedSymbols = arg("symbols", "").split(",").filter(Boolean);
  const daysList = parseDays(arg("days", "60,90,180,365"));
  const base = {
    intervalMinutes: numberArg("interval-minutes", 60, 1),
    profileHours: numberArg("profile-hours", 24, 1),
    binPercent: numberArg("bin-percent", 0.1, 0.0001),
    minScore: numberArg("min-score", 70, 0),
    minProfileTrades: numberArg("min-profile-trades", 1, 1),
    rr: numberArg("rr", 1.5, 0.1),
    maxHoldBars: numberArg("max-hold-bars", 48, 1),
    feeBps: numberArg("fee-bps", 0, 0),
    slippageBps: numberArg("slippage-bps", 0, 0)
  };
  const datasets = await loadExecutions(rawDir, selectedSymbols);
  const report = {
    generatedAt: new Date().toISOString(),
    assumptions: base,
    coverageNote: "Each requested window includes profile warm-up data before the scoring start. Duration coverage is checked; event-level gap completeness and historical listing/survivorship bias are not fully audited.",
    requestedDays: daysList,
    data: {},
    results: [],
    aggregates: []
  };
  const aggregateBuckets = new Map();
  for (const dataset of datasets) {
    const firstTimestamp = dataset.executions[0].timestamp;
    const lastTimestamp = dataset.executions[dataset.executions.length - 1].timestamp;
    report.data[dataset.symbol] = {
      executions: dataset.executions.length,
      first: new Date(firstTimestamp).toISOString(),
      last: new Date(lastTimestamp).toISOString(),
      coverageDays: (lastTimestamp - firstTimestamp) / DAY_MS
    };
  }
  for (const days of daysList) {
    for (const dataset of datasets) {
      const latest = dataset.executions[dataset.executions.length - 1].timestamp;
      const start = latest - days * DAY_MS;
      const windowTrades = dataset.executions.filter(t => t.timestamp >= start - base.profileHours * 3600000 && t.timestamp <= latest);
      const inRequestedWindow = dataset.executions.filter(t => t.timestamp >= start && t.timestamp <= latest);
      const observedStart = inRequestedWindow[0]?.timestamp;
      const observedEnd = inRequestedWindow.at(-1)?.timestamp;
      const coverageDays = observedStart !== undefined && observedEnd !== undefined
        ? Math.max(0, (observedEnd - Math.max(start, observedStart)) / DAY_MS)
        : 0;
      const durationEligible = observedStart !== undefined && observedStart <= start + days * DAY_MS * 0.02 &&
        observedEnd !== undefined && observedEnd >= latest - DAY_MS;
      for (const variant of VARIANTS) {
        if (!durationEligible) {
          report.results.push({ symbol: dataset.symbol, days, variant, status: "insufficient_duration", coverageDays, overall: null });
          continue;
        }
        const replay = replayVariant(windowTrades, { ...base, variant, signalStartTime: start });
        const key = `${days}:${variant}`;
        if (!aggregateBuckets.has(key)) aggregateBuckets.set(key, []);
        aggregateBuckets.get(key).push(...replay.trades);
        const byDirection = {};
        for (const direction of ["LONG", "SHORT"]) {
          byDirection[direction] = summarize(replay.trades.filter(t => t.direction === direction));
        }
        report.results.push({
          symbol: dataset.symbol, days, variant,
          status: "replayed_duration_eligible",
          coverageDays, candles: replay.candles,
          overall: summarize(replay.trades), byDirection
        });
      }
    }
  }
  for (const days of daysList) {
    for (const variant of VARIANTS) {
      const aggregateTrades = aggregateBuckets.get(`${days}:${variant}`) || [];
      const byDirection = {};
      for (const direction of ["LONG", "SHORT"]) {
        byDirection[direction] = summarize(aggregateTrades.filter(t => t.direction === direction));
      }
      report.aggregates.push({ days, variant, overall: summarize(aggregateTrades), byDirection });
    }
  }
  const out = path.resolve(arg("out", "reports/order-flow-backtest.json"));
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({
    output: out, symbols: datasets.length,
    replayed: report.results.filter(r => r.status === "replayed_duration_eligible").length,
    insufficient: report.results.filter(r => r.status !== "replayed_duration_eligible").length
  }));
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
