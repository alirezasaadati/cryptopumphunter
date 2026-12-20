// Deterministic, no-lookahead replay harness for predictive-entry research.
// Dataset contract: contextByBar[i] must contain only 4H/1H information available
// at or before bars5m[i].time. The replay passes only bars up to index i.
import { readFile } from "node:fs/promises";
import { analyzePredictiveEntry } from "../src/predictive-entry-engine.js";
import { buildPredictiveDataset } from "./build-predictive-context.mjs";

function exitTrade(trade, futureBars, maxHoldingBars) {
  const side=trade.side;
  for (let j=0;j<Math.min(futureBars.length,maxHoldingBars);j++) {
    const bar=futureBars[j];
    const stopHit=side==="LONG" ? bar.low<=trade.stop : bar.high>=trade.stop;
    const targets=[
      ["TP1",trade.target1],["TP2",trade.target2],["TP3",trade.target3]
    ].filter(([,price])=>side==="LONG"?bar.high>=price:bar.low<=price);
    // Conservative OHLC assumption: if stop and any target occur in one bar,
    // assume stop was hit first. Do not infer intrabar ordering from OHLC alone.
    if (stopHit) return {exitPrice:trade.stop,exitReason:"STOP",rMultiple:-1,barsHeld:j+1};
    if (targets.length) {
      const [target,price]=targets.at(-1);
      const risk=Math.abs(trade.entry-trade.stop);
      return {exitPrice:price,exitReason:target,rMultiple:Math.abs(price-trade.entry)/risk,barsHeld:j+1};
    }
  }
  const last=futureBars[Math.min(futureBars.length,maxHoldingBars)-1];
  if (!last) return {exitPrice:trade.entry,exitReason:"NO_FORWARD_DATA",rMultiple:0,barsHeld:0};
  const signed=side==="LONG"?last.close-trade.entry:trade.entry-last.close;
  return {exitPrice:last.close,exitReason:"TIME_EXIT",rMultiple:signed/Math.abs(trade.entry-trade.stop),barsHeld:Math.min(futureBars.length,maxHoldingBars)};
}

export function runPredictiveBacktest({datasets,maxHoldingBars=72}) {
  const trades=[];
  for (const dataset of datasets) {
    const bars=dataset.bars5m||[];
    const contexts=dataset.contextByBar||buildPredictiveDataset(dataset.symbol,bars).contextByBar;
    let busyUntil=-1;
    for (let i=1;i<bars.length-1;i++) {
      if (i<=busyUntil) continue;
      const context=contexts[i];
      if (!context) continue;
      const result=analyzePredictiveEntry({
        symbol:dataset.symbol,
        oneHourStructure:context.oneHourStructure,
        fourHourStructure:context.fourHourStructure,
        support:context.support,
        resistance:context.resistance,
        fiveMin:bars.slice(0,i+1),
        livePrice:bars[i].close
      });
      const trade=result.signals[0];
      if (!trade) continue;
      const future=bars.slice(i+1,i+1+maxHoldingBars);
      const outcome=exitTrade(trade,future,maxHoldingBars);
      trades.push({
        symbol:dataset.symbol,side:trade.side,signalTime:bars[i].time,
        entry:trade.entry,stop:trade.stop,target1:trade.target1,
        target2:trade.target2,target3:trade.target3,...outcome
      });
      busyUntil=i+outcome.barsHeld;
    }
  }
  const wins=trades.filter(t=>t.rMultiple>0).length;
  const losses=trades.filter(t=>t.rMultiple<0).length;
  const sumR=trades.reduce((sum,t)=>sum+t.rMultiple,0);
  const longs=trades.filter(t=>t.side==="LONG");
  const shorts=trades.filter(t=>t.side==="SHORT");
  const stats=list=>({
    trades:list.length,
    wins:list.filter(t=>t.rMultiple>0).length,
    losses:list.filter(t=>t.rMultiple<0).length,
    winRatePct:list.length?Number((list.filter(t=>t.rMultiple>0).length/list.length*100).toFixed(2)):0,
    averageR:list.length?Number((list.reduce((s,t)=>s+t.rMultiple,0)/list.length).toFixed(3)):0
  });
  return {
    summary:{
      trades:trades.length,wins,losses,
      winRatePct:trades.length?Number((wins/trades.length*100).toFixed(2)):0,
      averageR:trades.length?Number((sumR/trades.length).toFixed(3)):0,
      totalR:Number(sumR.toFixed(3))
    },
    long:stats(longs),short:stats(shorts),trades
  };
}

if (process.argv[1] && import.meta.url===new URL(`file://${process.argv[1]}`).href) {
  const path=process.argv[2];
  if (!path) {
    console.error("Usage: node scripts/predictive-entry-backtest.mjs <dataset.json>");
    process.exitCode=2;
  } else {
    const parsed=JSON.parse(await readFile(path,"utf8"));
    const report=runPredictiveBacktest({datasets:parsed.datasets||parsed});
    console.log(JSON.stringify(report,null,2));
  }
}
