import fs from "node:fs/promises";
import path from "node:path";

const OUT = "artifacts/gold-engine-backtest";
const DAYS = 180, PIVOT_WIDTH = 2, EMA_PERIOD = 50, RR = 2;
const FEE_PER_SIDE = Number(process.env.FEE_PER_SIDE || 0.0005);
const SLIPPAGE_PER_SIDE = Number(process.env.SLIPPAGE_PER_SIDE || 0.0002);
const EXECUTION_MINUTES = [120, 240];

function readCsv(source) {
  const lines = source.trim().split(/\r?\n/);
  lines.shift();
  return lines.map(line => {
    const [timestamp, , open, high, low, close, volume] = line.split(",");
    return { time: Number(timestamp), open: Number(open), high: Number(high),
      low: Number(low), close: Number(close), volume: Number(volume || 0) };
  }).filter(c => [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite));
}

function resample(candles, minutes, sourceMinutes = 5) {
  const duration = minutes * 60_000, groups = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / duration) * duration;
    let g = groups.get(bucket);
    if (!g) groups.set(bucket, g = { time: bucket, open: c.open, high: c.high,
      low: c.low, close: c.close, volume: 0, count: 0 });
    g.high = Math.max(g.high, c.high);
    g.low = Math.min(g.low, c.low);
    g.close = c.close;
    g.volume += c.volume;
    g.count++;
  }
  const expected = minutes / sourceMinutes;
  return [...groups.values()].filter(c => c.count === expected)
    .sort((a, b) => a.time - b.time);
}

function ema(values, period) {
  if (values.length < period) return [];
  const out = Array(values.length).fill(null), k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((sum, x) => sum + x, 0) / period;
  out[period - 1] = value;
  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
    out[i] = value;
  }
  return out;
}

function pivots(candles) {
  const points = [];
  for (let i = PIVOT_WIDTH; i < candles.length - PIVOT_WIDTH; i++) {
    let high = true, low = true;
    for (let j = i - PIVOT_WIDTH; j <= i + PIVOT_WIDTH; j++) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) high = false;
      if (candles[j].low <= candles[i].low) low = false;
    }
    if (high) points.push({ i, price: candles[i].high, type: "H" });
    if (low) points.push({ i, price: candles[i].low, type: "L" });
  }
  return points.sort((a, b) => a.i - b.i);
}

function bearishHtfAt(candle, higher, htfMinutes) {
  const values = ema(higher.map(c => c.close), EMA_PERIOD);
  let index = -1;
  for (let i = 0; i < higher.length; i++) {
    if (higher[i].time + htfMinutes * 60_000 <= candle.time) index = i;
    else break;
  }
  return index >= 0 && Number.isFinite(values[index]) && higher[index].close < values[index];
}

function maxDrawdownR(trades) {
  let equity = 0, peak = 0, max = 0;
  for (const trade of trades) {
    equity += trade.netR;
    peak = Math.max(peak, equity);
    max = Math.max(max, peak - equity);
  }
  return +max.toFixed(2);
}

function summary(trades) {
  const closed = trades.filter(t => t.exitReason !== "OPEN");
  const open = trades.filter(t => t.exitReason === "OPEN");
  const wins = closed.filter(t => t.netR > 0);
  const losses = closed.filter(t => t.netR <= 0);
  const grossProfit = wins.reduce((s, t) => s + t.netR, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.netR, 0);
  return {
    signals: trades.length, closed: closed.length, open: open.length,
    wins: wins.length, losses: losses.length,
    winRatePct: closed.length ? +(wins.length * 100 / closed.length).toFixed(2) : null,
    realizedNetR: +closed.reduce((s, t) => s + t.netR, 0).toFixed(2),
    openUnrealizedNetR: +open.reduce((s, t) => s + t.netR, 0).toFixed(2),
    profitFactor: grossLoss ? +(grossProfit / grossLoss).toFixed(3) : null,
    maxDrawdownR: maxDrawdownR(closed)
  };
}

function backtest(execution, executionMinutes, windowStart, windowEnd) {
  const htfMinutes = executionMinutes * 4;
  const higher = resample(execution, htfMinutes, executionMinutes);
  const points = pivots(execution);
  const candidates = [];
  const diagnostics = {
    executionCandles: execution.length, htfCandles: higher.length,
    pivots: points.length, patterns: 0, trendQualified: 0,
    breaks: 0, retests: 0, invalidRisk: 0, duplicateConfirmations: 0
  };

  for (let k = 0; k + 2 < points.length; k++) {
    const p1 = points[k], p2 = points[k + 1], p3 = points[k + 2];
    if (!(p1.type === "H" && p2.type === "L" && p3.type === "H" &&
      p3.price < p1.price)) continue;
    diagnostics.patterns++;
    const knownAt = p3.i + PIVOT_WIDTH;
    if (knownAt >= execution.length || !bearishHtfAt(execution[p1.i], higher, htfMinutes)) continue;
    diagnostics.trendQualified++;

    let breakIndex = -1;
    for (let i = knownAt; i < execution.length; i++) {
      if (execution[i].close < p2.price) { breakIndex = i; break; }
    }
    if (breakIndex < 0) continue;
    diagnostics.breaks++;

    let confirmationIndex = -1;
    for (let i = breakIndex + 1; i < execution.length - 1; i++) {
      const c = execution[i];
      const touched = c.high >= p2.price && c.low <= p2.price;
      const bearishClose = c.close < c.open && c.close < p2.price;
      if (touched && bearishClose) { confirmationIndex = i; break; }
    }
    if (confirmationIndex < 0) continue;
    diagnostics.retests++;
    const entryIndex = confirmationIndex + 1;
    const entryTime = execution[entryIndex].time;
    if (entryTime < windowStart || entryTime >= windowEnd) continue;

    const entry = execution[entryIndex].open;
    const stop = p1.price;
    const risk = stop - entry;
    if (!(risk > 0)) { diagnostics.invalidRisk++; continue; }
    const target = entry - RR * risk;
    candidates.push({
      id: `gold-xaut-${executionMinutes === 120 ? "2h" : "4h"}-${execution[confirmationIndex].time}`,
      confirmationIndex, entryIndex, entryTime, entry, stop, target, risk,
      patternTime: execution[p1.i].time,
      breakTime: execution[breakIndex].time,
      confirmationTime: execution[confirmationIndex].time
    });
  }

  // Match live engine behavior: at most one signal per just-closed candle.
  const byConfirmation = new Map();
  for (const c of candidates) {
    if (byConfirmation.has(c.confirmationIndex)) diagnostics.duplicateConfirmations++;
    else byConfirmation.set(c.confirmationIndex, c);
  }
  const signals = [...byConfirmation.values()].sort((a, b) => a.entryTime - b.entryTime);
  const trades = [];
  for (const s of signals) {
    let exit = null, exitReason = "OPEN", exitTime = null;
    for (let i = s.entryIndex; i < execution.length; i++) {
      const candle = execution[i];
      const stopHit = candle.high >= s.stop;
      const targetHit = candle.low <= s.target;
      if (stopHit && targetHit) {
        exit = s.stop; exitReason = "STOP_AND_TARGET_SAME_BAR_STOP_FIRST"; exitTime = candle.time; break;
      }
      if (stopHit) { exit = s.stop; exitReason = "STOP"; exitTime = candle.time; break; }
      if (targetHit) { exit = s.target; exitReason = "TP_2R"; exitTime = candle.time; break; }
    }
    const mark = exit ?? execution.at(-1).close;
    const grossR = (s.entry - mark) / s.risk;
    const costR = ((s.entry + mark) * (FEE_PER_SIDE + SLIPPAGE_PER_SIDE)) / s.risk;
    trades.push({
      id: s.id, symbol: "XAUTUSDT", side: "SHORT",
      patternTime: new Date(s.patternTime).toISOString(),
      breakTime: new Date(s.breakTime).toISOString(),
      confirmationTime: new Date(s.confirmationTime).toISOString(),
      entryTime: new Date(s.entryTime).toISOString(),
      entry: s.entry, stopPoint1: s.stop, target2R: s.target,
      exit: exit ?? "", exitTime: exitTime ? new Date(exitTime).toISOString() : "",
      exitReason, grossR: +grossR.toFixed(4), costR: +costR.toFixed(4),
      netR: +(grossR - costR).toFixed(4)
    });
  }
  return { trades, diagnostics };
}

const raw2h = readCsv(await fs.readFile("artifacts/market-data/xautusdt-2h.csv", "utf8"));
const raw4h = readCsv(await fs.readFile("artifacts/market-data/xautusdt-4h.csv", "utf8"));
if (raw2h.length < 200 || raw4h.length < 100) {
  throw new Error("Insufficient closed XAUTUSDT execution candles: 2H=" + raw2h.length + ", 4H=" + raw4h.length);
}
const windowEnd = Math.min(
  raw2h.at(-1).time + 120 * 60_000,
  raw4h.at(-1).time + 240 * 60_000
);
const windowStart = windowEnd - DAYS * 86_400_000;
const reports = [];
for (const minutes of EXECUTION_MINUTES) {
  const duration = minutes * 60_000;
  const source = minutes === 120 ? raw2h : raw4h;
  const execution = source.filter(c => c.time + duration <= windowEnd);
  const label = minutes === 120 ? "2H" : "4H";
  const result = backtest(execution, minutes, windowStart, windowEnd);
  reports.push({
    timeframe: label, ...summary(result.trades),
    diagnostics: result.diagnostics, trades: result.trades
  });
}
const report = {
  source: "LBank linear futures XAUTUSDT Mark Price Kline API",
  window: { start: new Date(windowStart).toISOString(), end: new Date(windowEnd).toISOString(), days: DAYS },
  assumptions: {
    strategy: "SHORT only; confirmed H-L-lower-H Point-1 structure; Point-3 close break; retest touch plus bearish close; next execution candle open",
    trend: "EMA50 on 4x higher timeframe, only fully closed HTF candles",
    stop: "Point 1 high", target: "2R", sameBar: "Stop first",
    feePerSide: FEE_PER_SIDE, slippagePerSide: SLIPPAGE_PER_SIDE,
    priceSource: "Mark Price", entryWindow: "Last 180 days",
    concurrency: "Overlapping signals allowed; no portfolio cap",
    note: "Uses LBank's native closed 2H and 4H candles; HTF bars are resampled from the same execution candles as the live engine. This is a historical simulation, not a live execution guarantee."
  },
  results: reports.map(({ trades, ...row }) => row),
  trades: reports.flatMap(x => x.trades)
};
await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify(report, null, 2) + "\n");
const csv = rows => {
  if (!rows.length) return "";
  const keys = Object.keys(rows[0]);
  return [keys.join(","), ...rows.map(row => keys.map(k => JSON.stringify(row[k] ?? "")).join(","))].join("\n") + "\n";
};
await fs.writeFile(path.join(OUT, "trades.csv"), csv(report.trades));
await fs.writeFile(path.join(OUT, "summary.csv"), csv(report.results.map(({ diagnostics, ...row }) => ({
  ...row, diagnostics: JSON.stringify(diagnostics)
}))));
const md = [
  "# Gold Engine — XAUTUSDT SHORT Backtest",
  "",
  `Window: ${report.window.start} — ${report.window.end} (${DAYS} days)`,
  "",
  "| Timeframe | Signals | Closed | Open | Wins | Losses | Win rate | Net R | PF | Sequential DD (R) |",
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ...report.results.map(x => `| ${x.timeframe} | ${x.signals} | ${x.closed} | ${x.open} | ${x.wins} | ${x.losses} | ${x.winRatePct ?? "n/a"}% | ${x.realizedNetR} | ${x.profitFactor ?? "n/a"} | ${x.maxDrawdownR} |`),
  "",
  "## Methodology",
  "",
  "Native LBank linear futures XAUTUSDT Mark Price 2H and 4H execution candles are used. The trend filter uses EMA50 on 8H for 2H execution and 16H for 4H execution, resampled from the same execution candles as the live engine. Pivots require two candles on each side. The setup is H-L-lower-H, a close below Point 3, then a retest touch and bearish close. Entry is the next candle open, stop is Point 1 high, and target is 2R. If stop and target touch in the same candle, stop is assumed first. Fees are 0.05% and slippage 0.02% per side. Only trades entered in the last 180 days are included. Open trades are marked at the last close and separated from realized results. Sequential drawdown is calculated from closed trade R values in entry order; it is not portfolio mark-to-market drawdown, and overlapping positions are allowed.",
  "",
  "## Diagnostics",
  "",
  ...report.results.map(x => `### ${x.timeframe}\n\n\`\`\`json\n${JSON.stringify(x.diagnostics, null, 2)}\n\`\`\``),
  ""
].join("\n");
await fs.writeFile(path.join(OUT, "report.md"), md);
console.log("GOLD_BACKTEST_RESULT " + JSON.stringify({
  window: report.window, results: report.results.map(({ diagnostics, trades, ...x }) => ({ ...x, diagnostics }))
}, null, 2));
