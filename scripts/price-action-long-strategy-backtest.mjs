// Independent LONG-only replay of current Price Action strategy signals on Kraken 5m history.
import { readFile } from "node:fs/promises";
import { analyzePriceAction } from "../src/price-action-engine.js";

const FIVE = 300000;
const M15 = 900000;
const H1 = 3600000;
const H4 = 14400000;

function aggregate(bars, span, asOf) {
  const groups = new Map();
  for (const bar of bars) {
    if (Number(bar.time) + FIVE > asOf) continue;
    const bucket = Math.floor(Number(bar.time) / span) * span;
    if (bucket + span > asOf) continue;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(bar);
  }
  const output = [];
  for (const [time, rows] of [...groups].sort((a, b) => a[0] - b[0])) {
    rows.sort((a, b) => a.time - b.time);
    if (rows.length !== span / FIVE) continue;
    if (rows.some((row, index) => index > 0 && row.time - rows[index - 1].time !== FIVE)) continue;
    output.push({
      time,
      open: Number(rows[0].open),
      high: Math.max(...rows.map(row => Number(row.high))),
      low: Math.min(...rows.map(row => Number(row.low))),
      close: Number(rows[rows.length - 1].close),
      volume: rows.reduce((sum, row) => sum + Number(row.volume || 0), 0)
    });
  }
  return output;
}

function simulateExit(trade, bars, startIndex) {
  const risk = trade.entry - trade.stop;
  for (let j = startIndex; j < Math.min(startIndex + 72, bars.length); j++) {
    const bar = bars[j];
    if (bar.low <= trade.stop) return { r: -1, reason: "SL", end: j };
    if (bar.high >= trade.target1) {
      return { r: (trade.target1 - trade.entry) / risk, reason: "TP1", end: j };
    }
  }
  const end = Math.min(bars.length - 1, startIndex + 71);
  return { r: (bars[end].close - trade.entry) / risk, reason: "TIME", end };
}

const strategyNames = {
  market_structure: "Market Structure",
  sr_rejection: "Support/Resistance Rejection",
  breakout_retest: "Breakout Retest",
  candlestick: "Candlestick Patterns"
};

const inputPath = process.argv[2];
if (!inputPath) throw new Error("Provide the historical data JSON path.");
const parsed = JSON.parse(await readFile(inputPath, "utf8"));
const datasets = parsed.datasets || parsed;
const tradesByStrategy = Object.fromEntries(
  Object.keys(strategyNames).map(id => [id, []])
);

for (const dataset of datasets) {
  const bars = dataset.bars5m || [];
  let cooldownUntil = -1;
  for (let i = 0; i < bars.length; i++) {
    const asOf = Number(bars[i].time) + FIVE;
    if (asOf % M15 !== 0 || i <= cooldownUntil) continue;

    const result = analyzePriceAction({
      symbol: dataset.symbol,
      oneHour: aggregate(bars.slice(0, i + 1), H1, asOf),
      fourHour: aggregate(bars.slice(0, i + 1), H4, asOf),
      fifteenMin: aggregate(bars.slice(0, i + 1), M15, asOf),
      livePrice: Number(bars[i].close)
    });

    const longs = (result.signals || []).filter(signal => signal.side === "LONG");
    for (const trade of longs) {
      if (!tradesByStrategy[trade.strategyId]) continue;
      const outcome = simulateExit(trade, bars, i + 1);
      tradesByStrategy[trade.strategyId].push({
        symbol: dataset.symbol,
        time: asOf,
        entry: trade.entry,
        stop: trade.stop,
        target: trade.target1,
        ...outcome
      });
      cooldownUntil = outcome.end;
    }
  }
}

const report = Object.entries(tradesByStrategy)
  .map(([id, trades]) => {
    const wins = trades.filter(trade => trade.r > 0).length;
    const losses = trades.filter(trade => trade.r <= 0).length;
    const totalR = trades.reduce((sum, trade) => sum + trade.r, 0);
    return {
      strategyId: id,
      strategy: strategyNames[id],
      trades: trades.length,
      wins,
      losses,
      winRatePct: trades.length ? Number((wins / trades.length * 100).toFixed(2)) : 0,
      totalR: Number(totalR.toFixed(3)),
      avgR: trades.length ? Number((totalR / trades.length).toFixed(3)) : 0,
      stops: trades.filter(trade => trade.reason === "SL").length,
      targets: trades.filter(trade => trade.reason === "TP1").length
    };
  })
  .sort((a, b) => b.winRatePct - a.winRatePct);

console.log(JSON.stringify({
  method: "Accepted LONG signals only from current PA engine; shared per-symbol cooldown; next 72 5m bars; stop prioritized; TP1 only; no fees/slippage.",
  symbols: datasets.map(dataset => dataset.symbol),
  strategies: report
}, null, 2));

// Syntax-validated rerun trigger.
