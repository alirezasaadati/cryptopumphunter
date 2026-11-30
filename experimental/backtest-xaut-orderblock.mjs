import { mkdir, writeFile } from "node:fs/promises";
import { runXautOrderBlockBacktest } from "./xaut-orderblock-engine.mjs";

const BASE = "https://futures.kraken.com";
const SYMBOL = "PF_XAUTUSD";
const HOUR = 3_600_000;
const M15 = 900_000;
const DAY = 86_400_000;
const DAYS = Math.max(30, Math.min(365, Number(process.env.XAUT_DAYS || 180)));
const WARMUP_DAYS = 45;
const FEE = Number(process.env.XAUT_FEE || 0.0005);
const SLIPPAGE = Number(process.env.XAUT_SLIPPAGE || 0.0002);

async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error("Kraken HTTP " + response.status + ": " + body.slice(0, 300));
  const json = JSON.parse(body);
  if (json.result === "error" || json.error) {
    throw new Error("Kraken API error: " + JSON.stringify(json.error || json.errors));
  }
  return json;
}

async function verifyContract() {
  const data = await getJson(BASE + "/derivatives/api/v3/instruments");
  const instruments = data.instruments || data.result?.instruments || [];
  const instrument = instruments.find(x => String(x.symbol).toUpperCase() === SYMBOL);
  if (!instrument) throw new Error("Kraken Futures does not currently return " + SYMBOL + " in its instruments list.");
  if (instrument.tradeable === false) throw new Error(SYMBOL + " exists but Kraken marks it non-tradeable.");
  return instrument;
}

async function fetchCandles(resolution, interval, fromMs, toMs) {
  const rows = [];
  const chunkMs = interval * 1400;
  for (let start = fromMs; start < toMs; start += chunkMs) {
    const end = Math.min(toMs, start + chunkMs);
    const url = new URL(BASE + "/api/charts/v1/trade/" + SYMBOL + "/" + resolution);
    url.searchParams.set("from", String(Math.floor(start / 1000)));
    url.searchParams.set("to", String(Math.floor(end / 1000)));
    url.searchParams.set("count", "1500");
    const response = await getJson(url);
    rows.push(...(response.candles || []));
  }
  const map = new Map();
  for (const raw of rows) {
    const candle = {
      time: Number(raw.time),
      open: Number(raw.open),
      high: Number(raw.high),
      low: Number(raw.low),
      close: Number(raw.close),
      volume: Number(raw.volume),
    };
    if (Object.values(candle).every(Number.isFinite) && candle.time + interval <= Date.now()) {
      map.set(candle.time, candle);
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

function toCsv(trades) {
  const headers = [
    "side", "signalTime", "entryTime", "entry", "stop", "target1", "target2",
    "score", "riskPct", "exitTime", "exitPrice", "exitReason", "target1Hit",
    "target2Hit", "netR", "orderBlockId", "hasFvg", "volumeConfirmed", "trendAligned",
  ];
  const quote = value => {
    const s = value == null ? "" : String(value);
    return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  };
  return [headers.join(","), ...trades.map(t => headers.map(k => quote(t[k])).join(","))].join("\n") + "\n";
}

const now = Date.now();
const cutoff = now - DAYS * DAY;
const fetchFrom = cutoff - WARMUP_DAYS * DAY;
console.log("Checking Kraken Futures contract " + SYMBOL + "...");
const contract = await verifyContract();
console.log("Contract confirmed: " + contract.symbol + " (tradeable=" + contract.tradeable + ")");
console.log("Downloading Kraken trade candles for " + DAYS + " days plus warmup...");
const [h1, m15] = await Promise.all([
  fetchCandles("1h", HOUR, fetchFrom, now),
  fetchCandles("15m", M15, fetchFrom, now),
]);
if (h1.length < 200 || m15.length < 500) {
  throw new Error("Insufficient Kraken futures history: 1h=" + h1.length + ", 15m=" + m15.length);
}

const result = runXautOrderBlockBacktest(h1, m15, {
  feePerSide: FEE,
  slippagePerSide: SLIPPAGE,
});
const trades = result.trades.filter(t => t.entryTime >= cutoff);
const long = trades.filter(t => t.side === "LONG");
const short = trades.filter(t => t.side === "SHORT");
const summarize = list => {
  const wins = list.filter(t => t.netR > 0);
  const losses = list.filter(t => t.netR < 0);
  const grossWin = wins.reduce((s, t) => s + t.netR, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netR, 0));
  return {
    trades: list.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: list.length ? wins.length / list.length * 100 : 0,
    netR: list.reduce((s, t) => s + t.netR, 0),
    expectancyR: list.length ? list.reduce((s, t) => s + t.netR, 0) / list.length : 0,
    profitFactor: grossLoss ? grossWin / grossLoss : grossWin ? null : 0,
  };
};
const splitAt = cutoff + Math.floor(DAYS * 2 / 3) * DAY;
const variants = [
  { name: "baseline_65_1.2", minimumObScore: 65, displacementAtr: 1.2 },
  { name: "score_60", minimumObScore: 60, displacementAtr: 1.2 },
  { name: "score_70", minimumObScore: 70, displacementAtr: 1.2 },
  { name: "score_75", minimumObScore: 75, displacementAtr: 1.2 },
  { name: "displacement_1.4", minimumObScore: 65, displacementAtr: 1.4 },
  { name: "score70_disp1.4", minimumObScore: 70, displacementAtr: 1.4 },
];
const trainH1 = h1.filter(c => c.time < splitAt);
const trainM15 = m15.filter(c => c.time < splitAt);
const testH1 = h1.filter(c => c.time >= splitAt - WARMUP_DAYS * DAY);
const testM15 = m15.filter(c => c.time >= splitAt - WARMUP_DAYS * DAY);
const walkForward = variants.map(v => {
  const trainResult = runXautOrderBlockBacktest(trainH1, trainM15, {
    feePerSide: FEE, slippagePerSide: SLIPPAGE,
    minimumObScore: v.minimumObScore, displacementAtr: v.displacementAtr,
  });
  const testResult = runXautOrderBlockBacktest(testH1, testM15, {
    feePerSide: FEE, slippagePerSide: SLIPPAGE,
    minimumObScore: v.minimumObScore, displacementAtr: v.displacementAtr,
  });
  const trainTrades = trainResult.trades.filter(t => t.entryTime >= cutoff && t.entryTime < splitAt);
  const testTrades = testResult.trades.filter(t => t.entryTime >= splitAt && t.entryTime < now);
  return {
    name: v.name,
    parameters: { minimumObScore: v.minimumObScore, displacementAtr: v.displacementAtr },
    train: summarize(trainTrades),
    holdout: summarize(testTrades),
    trainLong: summarize(trainTrades.filter(t => t.side === "LONG")),
    trainShort: summarize(trainTrades.filter(t => t.side === "SHORT")),
    holdoutLong: summarize(testTrades.filter(t => t.side === "LONG")),
    holdoutShort: summarize(testTrades.filter(t => t.side === "SHORT")),
  };
});
const walkForwardPeriod = {
  trainFrom: new Date(cutoff).toISOString(),
  trainTo: new Date(splitAt).toISOString(),
  holdoutFrom: new Date(splitAt).toISOString(),
  holdoutTo: new Date(now).toISOString(),
};

const report = {
  symbol: SYMBOL,
  contract: {
    symbol: contract.symbol,
    tradeable: contract.tradeable,
    type: contract.type,
    underlying: contract.underlying,
    contractSize: contract.contractSize,
    tickSize: contract.tickSize,
  },
  period: { from: new Date(cutoff).toISOString(), to: new Date(now).toISOString() },
  candles: { h1: h1.length, m15: m15.length },
  settings: {
    strategy: "Independent XAUT Order Block BOS + displacement + FVG/volume scoring + 15m retest confirmation",
    minimumOrderBlockScore: 65,
    riskPerTradePct: 0.5,
    target1R: 1.5,
    target2R: 2.5,
    target1ScaleOutPct: 50,
    maxHoldHours: 24,
    sameCandlePriority: "STOP_FIRST",
    feePerSide: FEE,
    slippagePerSide: SLIPPAGE,
    fundingModeled: false,
    liveTradingEnabled: false,
  },
  detectedOrderBlocks: result.orderBlocks,
  usedOrderBlocks: result.usedOrderBlocks,
  summary: summarize(trades),
  long: summarize(long),
  short: summarize(short),
  rejected: result.rejected,
  walkForwardPeriod,
  walkForward,
  trades,
};
await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/xaut-orderblock-report.json", JSON.stringify(report, null, 2));
await writeFile("artifacts/xaut-orderblock-trades.csv", toCsv(trades));
const n = x => Number(x).toFixed(3);
const md = [
  "# XAUT Futures Order Block Engine — historical evaluation",
  "",
  "Contract: " + SYMBOL + " (Kraken Futures)",
  "Period: " + report.period.from + " to " + report.period.to,
  "Candles: 1h=" + h1.length + ", 15m=" + m15.length,
  "Detected OBs: " + result.orderBlocks + " | Used OBs: " + result.usedOrderBlocks,
  "",
  "| Metric | Combined | LONG | SHORT |",
  "|---|---:|---:|---:|",
  "| Trades | " + report.summary.trades + " | " + report.long.trades + " | " + report.short.trades + " |",
  "| Win rate | " + n(report.summary.winRatePct) + "% | " + n(report.long.winRatePct) + "% | " + n(report.short.winRatePct) + "% |",
  "| Net R | " + n(report.summary.netR) + " | " + n(report.long.netR) + " | " + n(report.short.netR) + " |",
  "| Expectancy R | " + n(report.summary.expectancyR) + " | " + n(report.long.expectancyR) + " | " + n(report.short.expectancyR) + " |",
  "| Profit factor | " + (report.summary.profitFactor === null ? "∞" : n(report.summary.profitFactor)) + " | " + (report.long.profitFactor === null ? "∞" : n(report.long.profitFactor)) + " | " + (report.short.profitFactor === null ? "∞" : n(report.short.profitFactor)) + " |",
  "",
  "",
  "## Walk-forward parameter sensitivity (in-sample train vs untouched holdout)",
  "Train: " + walkForwardPeriod.trainFrom + " to " + walkForwardPeriod.trainTo,
  "Holdout: " + walkForwardPeriod.holdoutFrom + " to " + walkForwardPeriod.holdoutTo,
  "",
  "| Variant | Train trades | Train Net R | Train PF | Holdout trades | Holdout Net R | Holdout PF |",
  "|---|---:|---:|---:|---:|---:|---:|",
  ...walkForward.map(v => "| " + v.name + " | " + v.train.trades + " | " + n(v.train.netR) + " | " + (v.train.profitFactor === null ? "∞" : n(v.train.profitFactor)) + " | " + v.holdout.trades + " | " + n(v.holdout.netR) + " | " + (v.holdout.profitFactor === null ? "∞" : n(v.holdout.profitFactor)) + " |"),
  "",
  "Costs include configured fees and slippage. Funding, liquidation, and account-specific margin rules are not modeled. No live orders are sent.",
  "",
];
await writeFile("artifacts/xaut-orderblock-report.md", md.join("\n"));
console.log(md.join("\n"));
