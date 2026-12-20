// Controlled comparison: existing Price Action engine vs predictive entry engine.
// Both use the same 5m Kraken dataset and conservative 5m forward exits.
// PA signals are evaluated only at completed 15m boundaries; predictive signals at 5m closes.
import { readFile, writeFile } from "node:fs/promises";
import { analyzePriceAction } from "../src/price-action-engine.js";
import { runPredictiveBacktest } from "./predictive-entry-backtest.mjs";

const FIVE=5*60_000, FIFTEEN=15*60_000, HOUR=60*60_000, FOUR_HOURS=4*HOUR;
function aggregate(bars, interval, asOf) {
  const groups=new Map();
  for (const b of bars) {
    if (Number(b.time)+FIVE>asOf) continue;
    const key=Math.floor(Number(b.time)/interval)*interval;
    if (key+interval>asOf) continue;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(b);
  }
  const expected=interval/FIVE, out=[];
  for (const [time,rows] of [...groups].sort((a,b)=>a[0]-b[0])) {
    rows.sort((a,b)=>a.time-b.time);
    if(rows.length!==expected) continue;
    let contiguous=true;
    for(let i=1;i<rows.length;i++) if(rows[i].time-rows[i-1].time!==FIVE) contiguous=false;
    if(!contiguous) continue;
    out.push({time,open:Number(rows[0].open),high:Math.max(...rows.map(x=>+x.high)),
      low:Math.min(...rows.map(x=>+x.low)),close:Number(rows.at(-1).close),
      volume:rows.reduce((s,x)=>s+Number(x.volume||0),0)});
  }
  return out;
}
function exit5m(trade, bars, start, maxBars=72) {
  const risk=Math.abs(trade.entry-trade.stop);
  for(let j=start;j<Math.min(bars.length,start+maxBars);j++) {
    const b=bars[j], stop=trade.side==="LONG"?b.low<=trade.stop:b.high>=trade.stop;
    const hit=[
      ["TP1",trade.target1],["TP2",trade.target2],["TP3",trade.target3]
    ].filter(([,p])=>trade.side==="LONG"?b.high>=p:b.low<=p);
    if(stop) return {exitReason:"STOP",exitPrice:trade.stop,rMultiple:-1,barsHeld:j-start+1,exitIndex:j};
    if(hit.length) {
      const [reason,price]=hit.at(-1);
      return {exitReason:reason,exitPrice:price,rMultiple:Math.abs(price-trade.entry)/risk,barsHeld:j-start+1,exitIndex:j};
    }
  }
  const k=Math.min(bars.length-1,start+maxBars-1), b=bars[k];
  const signed=trade.side==="LONG"?b.close-trade.entry:trade.entry-b.close;
  return {exitReason:"TIME_EXIT",exitPrice:b.close,rMultiple:signed/risk,barsHeld:Math.max(0,k-start+1),exitIndex:k};
}
function summarize(trades, feeBps, slippageBps) {
  const costRate=2*(feeBps+slippageBps)/10000;
  const decorate=t=>{
    const risk=Math.abs(t.entry-t.stop);
    const costR=t.entry*costRate/risk;
    return {...t,costR:Number(costR.toFixed(4)),netR:Number((t.rMultiple-costR).toFixed(4))};
  };
  const rows=trades.map(decorate);
  const stats=list=>{
    const gross=list.reduce((s,t)=>s+t.rMultiple,0), net=list.reduce((s,t)=>s+t.netR,0);
    let equity=0,peak=0,maxDrawdown=0;
    for(const t of list){equity+=t.netR;peak=Math.max(peak,equity);maxDrawdown=Math.max(maxDrawdown,peak-equity);}
    const wins=list.filter(t=>t.rMultiple>0).length;
    return {trades:list.length,wins,losses:list.filter(t=>t.rMultiple<0).length,
      winRatePct:list.length?Number((wins/list.length*100).toFixed(2)):0,
      grossTotalR:Number(gross.toFixed(3)),netTotalR:Number(net.toFixed(3)),
      grossAverageR:list.length?Number((gross/list.length).toFixed(3)):0,
      netAverageR:list.length?Number((net/list.length).toFixed(3)):0,
      maxDrawdownR:Number(maxDrawdown.toFixed(3))};
  };
  return {summary:stats(rows),long:stats(rows.filter(t=>t.side==="LONG")),
    short:stats(rows.filter(t=>t.side==="SHORT")),trades:rows};
}
function runPriceAction(datasets, feeBps, slippageBps) {
  const trades=[];
  for(const ds of datasets) {
    const bars=ds.bars5m||[];
    let busyUntil=-1;
    for(let i=0;i<bars.length;i++) {
      const asOf=Number(bars[i].time)+FIVE;
      if(asOf%FIFTEEN!==0 || i<=busyUntil) continue;
      const oneHour=aggregate(bars.slice(0,i+1),HOUR,asOf);
      const fourHour=aggregate(bars.slice(0,i+1),FOUR_HOURS,asOf);
      const fifteenMin=aggregate(bars.slice(0,i+1),FIFTEEN,asOf);
      const result=analyzePriceAction({symbol:ds.symbol,oneHour,fourHour,fifteenMin,livePrice:bars[i].close});
      const trade=result.signals?.[0];
      if(!trade) continue;
      const outcome=exit5m(trade,bars,i+1);
      trades.push({symbol:ds.symbol,side:trade.side,signalTime:asOf,entry:trade.entry,
        stop:trade.stop,target1:trade.target1,target2:trade.target2,target3:trade.target3,...outcome});
      busyUntil=outcome.exitIndex;
    }
  }
  return summarize(trades,feeBps,slippageBps);
}
const input=process.argv[2];
if(!input) throw new Error("Usage: node scripts/predictive-entry-comparison.mjs <history.json> [--fee-bps=5] [--slippage-bps=2]");
const feeBps=Number(process.argv.find(x=>x.startsWith("--fee-bps="))?.split("=")[1]??5);
const slippageBps=Number(process.argv.find(x=>x.startsWith("--slippage-bps="))?.split("=")[1]??2);
const parsed=JSON.parse(await readFile(input,"utf8"));
const datasets=parsed.datasets||parsed;
const pa=runPriceAction(datasets,feeBps,slippageBps);
const predictiveRaw=runPredictiveBacktest({datasets});
const predictive=summarize(predictiveRaw.trades,feeBps,slippageBps);
const report={
  metadata:{symbols:datasets.map(x=>x.symbol),days:30,candle:"5m",feeBpsPerSide:feeBps,slippageBpsPerSide:slippageBps,
    note:"Same Kraken history; PA evaluated at completed 15m boundaries, predictive at completed 5m closes. Costs are estimated round-trip assumptions, not exchange-specific fee tier."},
  baselinePriceAction:pa,
  predictiveV1:predictive
};
console.log(JSON.stringify(report,null,2));
if(process.argv[3]) await writeFile(process.argv[3],JSON.stringify(report,null,2));
