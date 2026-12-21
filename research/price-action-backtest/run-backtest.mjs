import fs from "node:fs/promises";
import path from "node:path";
import { analyzePriceAction, PA_CONFIG } from "./price-action-engine.mjs";

const OUT = "artifacts/lbank-pa-backtest";
const SYMBOL = process.env.BACKTEST_SYMBOL || "BTCUSDT";
const FEE_PER_SIDE = Number(process.env.FEE_PER_SIDE || 0.0005);
const SLIPPAGE_PER_SIDE = Number(process.env.SLIPPAGE_PER_SIDE || 0.0002);
const MAX_HOLD_BARS = Number(process.env.MAX_HOLD_BARS || 0); // 0 = hold until target/stop or end of data
const M15 = 15 * 60_000;
const M1H = 60 * 60_000;
const M4H = 4 * 60 * 60_000;

function readCsv(source) {
  const lines = source.trim().split(/\r?\n/);
  lines.shift();
  return lines.map(line => {
    const [time, , open, high, low, close, volume] = line.split(",");
    return {
      time: Number(time), open: Number(open), high: Number(high),
      low: Number(low), close: Number(close), volume: Number(volume || 0)
    };
  }).filter(c =>
    [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)
  );
}

function resample(candles, minutes) {
  const duration = minutes * 60_000;
  const expected = minutes / 15;
  const groups = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / duration) * duration;
    let g = groups.get(bucket);
    if (!g) groups.set(bucket, g = {
      time: bucket, open: c.open, high: c.high, low: c.low,
      close: c.close, volume: 0, count: 0
    });
    g.high = Math.max(g.high, c.high);
    g.low = Math.min(g.low, c.low);
    g.close = c.close;
    g.volume += c.volume;
    g.count++;
  }
  return [...groups.values()]
    .filter(c => c.count === expected)
    .sort((a, b) => a.time - b.time)
    .map(({ count, ...c }) => c);
}

function summarize(trades) {
  const closed = trades.filter(t => t.exitReason !== "OPEN");
  const open = trades.filter(t => t.exitReason === "OPEN");
  const wins = closed.filter(t => t.netR > 0);
  const losses = closed.filter(t => t.netR <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netR, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.netR, 0);
  let equity = 0, peak = 0, maxDD = 0;
  for (const t of closed) {
    equity += t.netR;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }
  return {
    trades: trades.length,
    closed: closed.length,
    open: open.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length ? +(wins.length * 100 / closed.length).toFixed(2) : null,
    netR: +closed.reduce((s, t) => s + t.netR, 0).toFixed(3),
    grossR: +closed.reduce((s, t) => s + t.grossR, 0).toFixed(3),
    costR: +closed.reduce((s, t) => s + t.costR, 0).toFixed(3),
    profitFactor: grossLoss ? +(grossWin / grossLoss).toFixed(3) : null,
    maxDrawdownR: +maxDD.toFixed(3)
  };
}

function simulate(signal, candles, targetName, targetPrice, targetR) {
  const entryIndex = signal.entryIndex;
  const entry = signal.entry;
  const stop = signal.stop;
  const risk = Math.abs(entry - stop);
  const isLong = signal.side === "LONG";
  const dir = isLong ? 1 : -1;
  let exit = null, exitReason = "OPEN", exitTime = null;
  const finalIndex = MAX_HOLD_BARS > 0
    ? Math.min(candles.length - 1, entryIndex + MAX_HOLD_BARS - 1)
    : candles.length - 1;

  for (let i = entryIndex; i <= finalIndex; i++) {
    const c = candles[i];
    const stopHit = isLong ? c.low <= stop : c.high >= stop;
    const targetHit = isLong ? c.high >= targetPrice : c.low <= targetPrice;

    // Conservative intrabar rule: if both levels trade in one candle, stop wins.
    if (stopHit) {
      exit = isLong ? (c.open < stop ? c.open : stop) : (c.open > stop ? c.open : stop);
      exitReason = targetHit ? "STOP_AND_TARGET_SAME_BAR_STOP_FIRST" : "STOP";
      exitTime = c.time;
      break;
    }
    if (targetHit) {
      exit = targetPrice;
      exitReason = targetName;
      exitTime = c.time;
      break;
    }
    if (MAX_HOLD_BARS > 0 && i === finalIndex) {
      exit = c.close;
      exitReason = "TIME_EXIT";
      exitTime = c.time + M15;
      break;
    }
  }

  const mark = exit ?? candles.at(-1).close;
  const grossR = ((mark - entry) * dir) / risk;
  const costR = ((entry + mark) * (FEE_PER_SIDE + SLIPPAGE_PER_SIDE)) / risk;
  return {
    signalId: signal.id,
    symbol: SYMBOL,
    side: signal.side,
    strategyId: signal.strategyId,
    score: signal.score,
    signalTime: new Date(signal.signalTime).toISOString(),
    entryTime: new Date(signal.entryTime).toISOString(),
    entry, stop, target: targetPrice, targetR,
    exit: exit ?? "",
    exitTime: exitTime ? new Date(exitTime).toISOString() : "",
    exitReason,
    grossR: +grossR.toFixed(4),
    costR: +costR.toFixed(4),
    netR: +(grossR - costR).toFixed(4)
  };
}

const raw = readCsv(await fs.readFile(path.join(OUT, "btc-usdt-15m.csv"), "utf8"));
if (raw.length < 500) throw new Error("Insufficient 15m candles: " + raw.length);

const oneHourAll = resample(raw, 60);
const fourHourAll = resample(raw, 240);
const index1h = new Map(oneHourAll.map((c, i) => [c.time, i]));
const index4h = new Map(fourHourAll.map((c, i) => [c.time, i]));
const signals = [];
const seen = new Set();
const rejected = {
  insufficientHistory: 0,
  noAcceptedSignal: 0,
  duplicateSetupSuppressed: 0,
  engineErrors: 0
};
const byReason = new Map();

for (let i = 0; i < raw.length - 1; i++) {
  const current = raw[i];
  const closeTime = current.time + M15;
  const oneHourCount = oneHourAll.findLastIndex(c => c.time + M1H <= closeTime) + 1;
  const fourHourCount = fourHourAll.findLastIndex(c => c.time + M4H <= closeTime) + 1;

  if (
    oneHourCount < PA_CONFIG.MIN_CANDLES_1H ||
    fourHourCount < PA_CONFIG.MIN_CANDLES_4H ||
    i + 1 < PA_CONFIG.MIN_CANDLES_15M
  ) {
    rejected.insufficientHistory++;
    continue;
  }

  // Only fully closed 1H and 4H bars are exposed to the engine.
  const oneHour = oneHourAll.slice(0, oneHourCount);
  const fourHour = fourHourAll.slice(0, fourHourCount);
  const fifteenMin = raw.slice(0, i + 1);
  const nextOpen = raw[i + 1].open;

  let result;
  try {
    result = analyzePriceAction({
      symbol: SYMBOL,
      oneHour,
      fourHour,
      fifteenMin,
      livePrice: nextOpen
    });
  } catch (error) {
    rejected.engineErrors++;
    continue;
  }

  if (!result.signals?.length) {
    rejected.noAcceptedSignal++;
    const reason = result.rejected || "no_signal";
    byReason.set(reason, (byReason.get(reason) || 0) + 1);
    continue;
  }

  for (const s of result.signals) {
    const setupTime = Number(s.setupTime ?? current.time);
    const key = [s.strategyId, s.side, setupTime].join("|");
    if (seen.has(key)) {
      rejected.duplicateSetupSuppressed++;
      continue;
    }
    seen.add(key);

    signals.push({
      id: "pa-" + signals.length,
      strategyId: s.strategyId,
      side: s.side,
      score: s.score,
      signalTime: closeTime,
      entryTime: raw[i + 1].time,
      entryIndex: i + 1,
      entry: s.entry,
      stop: s.stop,
      target1: s.target1,
      target2: s.target2,
      target3: s.target3,
      setupTime
    });
  }

  if (i % 2000 === 0) {
    console.log("BACKTEST_PROGRESS " + JSON.stringify({
      processed15m: i,
      total15m: raw.length,
      acceptedSignals: signals.length
    }));
  }
}

const targets = [
  { name: "TP1_1R", key: "target1", r: 1 },
  { name: "TP2_1_6R", key: "target2", r: 1.6 },
  { name: "TP3_2_5R", key: "target3", r: 2.5 }
];
const targetReports = targets.map(t => {
  const trades = signals.map(s =>
    simulate(s, raw, t.name, s[t.key], t.r)
  );
  const bySide = {};
  for (const side of ["LONG", "SHORT"]) {
    bySide[side] = summarize(trades.filter(x => x.side === side));
  }
  const strategyIds = [...new Set(trades.map(x => x.strategyId))];
  const byStrategy = {};
  for (const id of strategyIds) {
    byStrategy[id] = summarize(trades.filter(x => x.strategyId === id));
  }
  return {
    target: t.name,
    overall: summarize(trades),
    bySide,
    byStrategy,
    trades
  };
});

const report = {
  source: "LBank linear futures BTCUSDT Mark Price Kline API",
  symbol: SYMBOL,
  timeframe: "15m execution; 1h and 4h resampled only from fully closed 15m bars",
  window: {
    start: new Date(raw[0].time).toISOString(),
    end: new Date(raw.at(-1).time + M15).toISOString(),
    days: +((raw.at(-1).time + M15 - raw[0].time) / 86_400_000).toFixed(2),
    candles15m: raw.length,
    candles1h: oneHourAll.length,
    candles4h: fourHourAll.length
  },
  strategyConfig: PA_CONFIG,
  assumptions: {
    entry: "At next 15m candle open, supplied to engine as livePrice; entry-drift cap and risk range are applied by the exact supplied resolver.",
    duplicateHandling: "Repeated emission of the same strategy/side/setupTime is counted once; distinct strategies remain separate signals.",
    exits: "Three independent outcome tests: TP1=1R, TP2=1.6R, TP3=2.5R; each trade uses the same stop and one selected target.",
    intrabar: "Stop-first if stop and target are both touched in the same 15m candle; gap-through-stop fills at candle open.",
    costs: {
      takerFeePerSide: FEE_PER_SIDE,
      slippagePerSide: SLIPPAGE_PER_SIDE,
      totalRoundTripRate: 2 * (FEE_PER_SIDE + SLIPPAGE_PER_SIDE)
    },
    holding: MAX_HOLD_BARS > 0 ? MAX_HOLD_BARS + " 15m bars maximum" : "No forced time exit; unresolved positions are marked open at final close.",
    concurrency: "Overlapping trades are allowed; no portfolio position cap or compounding.",
    limitations: "Historical mark-price candles approximate fills. Funding payments, order-book impact, liquidation, partial exits, and exchange execution latency are not modeled."
  },
  diagnostics: {
    ...rejected,
    topNoSignalReasons: [...byReason.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([reason, count]) => ({ reason, count }))
  },
  results: targetReports.map(({ trades, ...x }) => x),
  trades: targetReports.flatMap(x => x.trades)
};

await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify(report, null, 2) + "\n");
const allTrades = report.trades;
const columns = Object.keys(allTrades[0] || {
  signalId: "", symbol: "", side: "", strategyId: "", target: "", netR: ""
});
const csv = [
  columns.join(","),
  ...allTrades.map(row => columns.map(k => JSON.stringify(row[k] ?? "")).join(","))
].join("\n") + "\n";
await fs.writeFile(path.join(OUT, "trades.csv"), csv);
const summary = {
  window: report.window,
  diagnostics: report.diagnostics,
  results: report.results.map(({ byStrategy, ...x }) => x)
};
console.log("LBANK_PA_BACKTEST_RESULT " + JSON.stringify(summary, null, 2));
