import { analyzePriceAction, getBitcoin4HTrend } from "../src/price-action-engine.js";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const SYMBOL = "BTCUSDT";
const INTERVALS = ["15m", "1h", "4h"];
const DAY = 86_400_000;
const FEE = 0.0005;
const SLIPPAGE = 0.0003;
const MAX_HOLD_BARS = 96;
const VARIANTS = [
  { id: "conservative_structure", label: "Conservative: market structure breakout + 15m confirmation", strategies: ["market_structure"] },
  { id: "balanced_structure_rejection", label: "Balanced: market structure + support/resistance rejection", strategies: ["market_structure", "sr_rejection"] }
];

async function fetchDailyCsv(interval, date, dir) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const file = `${SYMBOL}-${interval}-${y}-${m}-${d}.zip`;
  const url = `https://data.binance.vision/data/futures/um/daily/klines/${SYMBOL}/${interval}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (response.status === 404) return "";
  if (!response.ok) throw new Error(`Binance Vision ${response.status}: ${url}`);
  const zipPath = join(dir, file);
  await writeFile(zipPath, Buffer.from(await response.arrayBuffer()));
  try {
    return execFileSync("unzip", ["-p", zipPath], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  } finally {
    await rm(zipPath, { force: true });
  }
}
function parseCsv(csv) {
  const rows = [];
  for (const line of csv.split(/\\r?\\n/)) {
    if (!/^\\d+,/.test(line)) continue;
    const x = line.split(",");
    if (x.length < 7) continue;
    const c = { time: +x[0], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], closeTime: +x[6] };
    if ([c.time,c.open,c.high,c.low,c.close,c.closeTime].every(Number.isFinite) &&
        c.open > 0 && c.low > 0 && c.high >= Math.max(c.open,c.close) &&
        c.low <= Math.min(c.open,c.close) && c.close > 0) rows.push(c);
  }
  return rows;
}
async function loadCandles(interval, from, to) {
  const dir = await mkdtemp(join(tmpdir(), "btc-pa-backtest-"));
  const all = [];
  try {
    for (let t = from; t <= to; t += DAY) {
      const date = new Date(t);
      const csv = await fetchDailyCsv(interval, date, dir);
      if (csv) all.push(...parseCsv(csv));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const unique = new Map(all.map(c => [c.time, c]));
  return [...unique.values()].sort((a,b) => a.time-b.time);
}
function summarize(trades) {
  const wins = trades.filter(t => t.netR > 0);
  const losses = trades.filter(t => t.netR < 0);
  const grossWin = wins.reduce((s,t) => s+t.netR, 0);
  const grossLoss = Math.abs(losses.reduce((s,t) => s+t.netR, 0));
  let equity = 0, peak = 0, maxDrawdown = 0;
  for (const t of trades) {
    equity += t.netR;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak-equity);
  }
  const netR = trades.reduce((s,t) => s+t.netR, 0);
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length ? wins.length / trades.length * 100 : 0,
    netR,
    expectancyR: trades.length ? netR / trades.length : 0,
    profitFactor: grossLoss ? grossWin/grossLoss : grossWin ? null : 0,
    maxDrawdownR: maxDrawdown
  };
}
function simulate(signal, candles) {
  const dir = signal.side === "LONG" ? 1 : -1;
  const entry = signal.entry * (1 + dir*SLIPPAGE);
  const stop = signal.stop;
  const risk = dir === 1 ? entry-stop : stop-entry;
  if (!(risk > 0)) return null;
  let remaining = 1, netR = 0, targetHits = 0, exitReason = "TIME_EXIT";
  const entryFeeR = FEE*entry/risk;
  const closePart = (fraction, rawPrice, reason) => {
    const fill = rawPrice*(1-dir*SLIPPAGE);
    netR += fraction*(dir*(fill-entry)/risk - entryFeeR - FEE*fill/risk);
    remaining -= fraction;
    if (reason) exitReason = reason;
  };
  for (let i=0; i<Math.min(candles.length,MAX_HOLD_BARS) && remaining>1e-8; i++) {
    const c=candles[i];
    const stopHit = dir===1 ? c.low<=stop : c.high>=stop;
    if (stopHit) {
      closePart(remaining, stop, "STOP");
      break;
    }
    const targets=[signal.target1,signal.target2,signal.target3];
    const fractions=[0.40,0.35,0.25];
    for (let k=targetHits; k<3 && remaining>1e-8; k++) {
      const hit=dir===1 ? c.high>=targets[k] : c.low<=targets[k];
      if (!hit) break;
      const part=Math.min(remaining,fractions[k]);
      closePart(part,targets[k], "TARGETS");
      targetHits++;
    }
    if (remaining<=1e-8) break;
    if (i===Math.min(candles.length-1,MAX_HOLD_BARS-1)) closePart(remaining,c.close,"TIME_EXIT");
  }
  if (remaining>1e-8 && candles.length) closePart(remaining,candles[Math.min(candles.length-1,MAX_HOLD_BARS-1)].close,"TIME_EXIT");
  return { side:signal.side, entry, stop, netR, targetHits, exitReason, signalTime:signal.setupTime };
}
function metricsBySide(trades) {
  return {
    LONG: summarize(trades.filter(t=>t.side==="LONG")),
    SHORT: summarize(trades.filter(t=>t.side==="SHORT"))
  };
}
async function main() {
  const now=Date.now();
  const fetchFrom=now-36*DAY;
  const fetchTo=now;
  const loaded=await Promise.all(INTERVALS.map(async interval=>[interval,await loadCandles(interval,fetchFrom,fetchTo)]));
  const data=Object.fromEntries(loaded);
  for (const interval of INTERVALS) {
    if (data[interval].length < (interval==="15m"?500:interval==="1h"?100:35))
      throw new Error(`Not enough ${interval} history: ${data[interval].length}`);
  }
  const latest15=data["15m"].at(-1).closeTime;
  const periodStart=latest15-30*DAY;
  const results=[];
  for (const variant of VARIANTS) {
    const trades=[];
    let nextAllowedTime=periodStart;
    for (let i=0;i<data["15m"].length;i++) {
      const trigger=data["15m"][i];
      if (trigger.closeTime<periodStart || trigger.closeTime>latest15 || trigger.closeTime<nextAllowedTime) continue;
      const oneHour=data["1h"].filter(c=>c.closeTime<=trigger.closeTime);
      const fourHour=data["4h"].filter(c=>c.closeTime<=trigger.closeTime);
      const fifteenMin=data["15m"].slice(0,i+1);
      if (oneHour.length<40 || fourHour.length<30 || fifteenMin.length<40) continue;
      const trend=getBitcoin4HTrend(fourHour);
      const result=analyzePriceAction({
        symbol:SYMBOL,oneHour,fourHour,fifteenMin,
        livePrice:trigger.close,overallMarketTrend:trend,
        strategyIds:variant.strategies
      });
      const signal=result.signals?.[0];
      if (!signal) continue;
      const future=data["15m"].slice(i+1,i+1+MAX_HOLD_BARS);
      if (!future.length) continue;
      const trade=simulate(signal,future);
      if (!trade) continue;
      trades.push(trade);
      const exitBars=Math.max(1,Math.min(MAX_HOLD_BARS,future.findIndex(c=>c.closeTime>=trigger.closeTime+MAX_HOLD_BARS*900000)+1));
      nextAllowedTime=trigger.closeTime+exitBars*900000;
    }
    results.push({id:variant.id,label:variant.label,strategies:variant.strategies,overall:summarize(trades),bySide:metricsBySide(trades),trades});
  }
  const report={
    generatedAt:new Date().toISOString(),
    exchange:"Binance USDⓈ-M Futures historical public archive",
    symbol:SYMBOL,
    period:{from:new Date(periodStart).toISOString(),to:new Date(latest15).toISOString(),days:30},
    candles:{m15:data["15m"].length,h1:data["1h"].length,h4:data["4h"].length},
    assumptions:{
      signalEvaluation:"only fully closed candles; BTC 4H structure gates direction",
      entry:"signal 15m close; simulation begins on next 15m candle",
      feePerSidePct:FEE*100,slippagePerSidePct:SLIPPAGE*100,
      partialTargetsPct:[40,35,25],maxHoldHours:24,
      sameCandleStopTarget:"stop is evaluated first (conservative)",
      funding:"excluded; mark-price liquidation not modeled"
    },
    variants:results.map(({trades,...rest})=>rest),
    tradeLog:results.map(r=>({id:r.id,trades:r.trades}))
  };
  await mkdir("artifacts",{recursive:true});
  await writeFile("artifacts/btcusdt-pa-one-month.json",JSON.stringify(report,null,2));
  const fmt=x=>x===null?"n/a":Number(x).toFixed(2);
  const md=[
    "# BTCUSDT PA — 30-day historical backtest","",
    `Period: ${report.period.from} to ${report.period.to}`,
    `Candles: 15m ${data["15m"].length}; 1h ${data["1h"].length}; 4h ${data["4h"].length}`,
    "Costs: 0.05% fee + 0.03% slippage per side; funding excluded.","",
    "| Strategy | Trades | Win % | Net R | Expectancy R | Profit Factor | Max DD R | LONG net R | SHORT net R |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...results.map(r=>`| ${r.label} | ${r.overall.trades} | ${r.overall.winRatePct.toFixed(1)} | ${fmt(r.overall.netR)} | ${fmt(r.overall.expectancyR)} | ${fmt(r.overall.profitFactor)} | ${fmt(r.overall.maxDrawdownR)} | ${fmt(r.bySide.LONG.netR)} | ${fmt(r.bySide.SHORT.netR)} |`),
    "","Backtest is isolated from production. Funding and mark-price liquidation are not modeled."
  ];
  await writeFile("artifacts/btcusdt-pa-one-month.md",md.join("\n"));
  console.log(JSON.stringify({ok:true,symbol:SYMBOL,period:report.period,candles:report.candles,variants:report.variants,artifacts:["artifacts/btcusdt-pa-one-month.json","artifacts/btcusdt-pa-one-month.md"]},null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
