import fs from "node:fs/promises";
import path from "node:path";
import { analyzePriceAction, PA_CONFIG } from "./price-action-engine.mjs";

const OUT="artifacts/kraken-pa-top10";
const FEE_PER_SIDE=Number(process.env.FEE_PER_SIDE||0.0005);
const SLIPPAGE_PER_SIDE=Number(process.env.SLIPPAGE_PER_SIDE||0.0002);
const MAX_HOLD_BARS=Number(process.env.MAX_HOLD_BARS||0);
const M15=15*60_000, M1H=60*60_000, M4H=4*60*60_000;

function readCsv(source){
  const lines=source.trim().split(/\r?\n/); lines.shift();
  return lines.map(line=>{
    const [time,,open,high,low,close,volume]=line.split(",");
    return {time:Number(time),open:Number(open),high:Number(high),low:Number(low),close:Number(close),volume:Number(volume||0)};
  }).filter(c=>[c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite));
}
function resample(candles,minutes){
  const duration=minutes*60_000, expected=minutes/15, groups=new Map();
  for(const c of candles){
    const bucket=Math.floor(c.time/duration)*duration;
    let g=groups.get(bucket);
    if(!g)groups.set(bucket,g={time:bucket,open:c.open,high:c.high,low:c.low,close:c.close,volume:0,count:0});
    g.high=Math.max(g.high,c.high);g.low=Math.min(g.low,c.low);g.close=c.close;g.volume+=c.volume;g.count++;
  }
  return [...groups.values()].filter(c=>c.count===expected).sort((a,b)=>a.time-b.time).map(({count,...c})=>c);
}
function summarize(trades){
  const closed=trades.filter(t=>t.exitReason!=="OPEN"),open=trades.filter(t=>t.exitReason==="OPEN");
  const wins=closed.filter(t=>t.netR>0),losses=closed.filter(t=>t.netR<=0);
  const grossWin=wins.reduce((s,t)=>s+t.netR,0),grossLoss=-losses.reduce((s,t)=>s+t.netR,0);
  let equity=0,peak=0,maxDD=0;
  for(const t of [...closed].sort((a,b)=>a.entryTime.localeCompare(b.entryTime))){
    equity+=t.netR;peak=Math.max(peak,equity);maxDD=Math.max(maxDD,peak-equity);
  }
  return {
    trades:trades.length,closed:closed.length,open:open.length,wins:wins.length,losses:losses.length,
    winRatePct:closed.length?+(wins.length*100/closed.length).toFixed(2):null,
    netR:+closed.reduce((s,t)=>s+t.netR,0).toFixed(3),
    grossR:+closed.reduce((s,t)=>s+t.grossR,0).toFixed(3),
    costR:+closed.reduce((s,t)=>s+t.costR,0).toFixed(3),
    profitFactor:grossLoss?+(grossWin/grossLoss).toFixed(3):null,
    maxDrawdownR:+maxDD.toFixed(3)
  };
}
function simulate(signal,candles,targetName,targetPrice,targetR,symbol){
  const entry=signal.entry,stop=signal.stop,risk=Math.abs(entry-stop);
  const isLong=signal.side==="LONG",dir=isLong?1:-1;
  let exit=null,exitReason="OPEN",exitTime=null;
  const finalIndex=MAX_HOLD_BARS>0?Math.min(candles.length-1,signal.entryIndex+MAX_HOLD_BARS-1):candles.length-1;
  for(let i=signal.entryIndex;i<=finalIndex;i++){
    const c=candles[i],stopHit=isLong?c.low<=stop:c.high>=stop,targetHit=isLong?c.high>=targetPrice:c.low<=targetPrice;
    if(stopHit){
      exit=isLong?(c.open<stop?c.open:stop):(c.open>stop?c.open:stop);
      exitReason=targetHit?"STOP_AND_TARGET_SAME_BAR_STOP_FIRST":"STOP";exitTime=c.time;break;
    }
    if(targetHit){exit=targetPrice;exitReason=targetName;exitTime=c.time;break;}
    if(MAX_HOLD_BARS>0&&i===finalIndex){exit=c.close;exitReason="TIME_EXIT";exitTime=c.time+M15;break;}
  }
  const mark=exit??candles.at(-1).close;
  const grossR=((mark-entry)*dir)/risk;
  const costR=((entry+mark)*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE))/risk;
  return {
    signalId:signal.id,symbol,side:signal.side,strategyId:signal.strategyId,score:signal.score,
    signalTime:new Date(signal.signalTime).toISOString(),entryTime:new Date(signal.entryTime).toISOString(),
    entry,stop,target:targetPrice,targetR,exit:exit??"",
    exitTime:exitTime?new Date(exitTime).toISOString():"",
    exitReason,grossR:+grossR.toFixed(4),costR:+costR.toFixed(4),netR:+(grossR-costR).toFixed(4)
  };
}
function backtestSymbol(symbol,raw){
  const oneHourAll=resample(raw,60),fourHourAll=resample(raw,240);
  const signals=[],seen=new Set();
  const rejected={insufficientHistory:0,noAcceptedSignal:0,duplicateSetupSuppressed:0,engineErrors:0};
  const byReason=new Map();
  let h=0,f=0;
  for(let i=0;i<raw.length-1;i++){
    const current=raw[i],closeTime=current.time+M15;
    while(h<oneHourAll.length&&oneHourAll[h].time+M1H<=closeTime)h++;
    while(f<fourHourAll.length&&fourHourAll[f].time+M4H<=closeTime)f++;
    if(h<PA_CONFIG.MIN_CANDLES_1H||f<PA_CONFIG.MIN_CANDLES_4H||i+1<PA_CONFIG.MIN_CANDLES_15M){
      rejected.insufficientHistory++;continue;
    }
    // Rolling context windows preserve the engine's 48x1h level lookback and recent swing structure,
    // while keeping the ten-symbol historical run computationally bounded.
    const oneHour=oneHourAll.slice(Math.max(0,h-300),h);
    const fourHour=fourHourAll.slice(Math.max(0,f-300),f);
    const fifteenMin=raw.slice(Math.max(0,i-119),i+1);
    let result;
    try{
      result=analyzePriceAction({symbol,oneHour,fourHour,fifteenMin,livePrice:raw[i+1].open});
    }catch(e){rejected.engineErrors++;continue;}
    if(!result.signals?.length){
      rejected.noAcceptedSignal++;
      const reason=result.rejected||"no_signal";byReason.set(reason,(byReason.get(reason)||0)+1);continue;
    }
    for(const s of result.signals){
      const setupTime=Number(s.setupTime??current.time),key=[s.strategyId,s.side,setupTime].join("|");
      if(seen.has(key)){rejected.duplicateSetupSuppressed++;continue;}
      seen.add(key);
      signals.push({
        id:symbol+"-pa-"+signals.length,strategyId:s.strategyId,side:s.side,score:s.score,
        signalTime:closeTime,entryTime:raw[i+1].time,entryIndex:i+1,entry:s.entry,stop:s.stop,
        target1:s.target1,target2:s.target2,target3:s.target3,setupTime
      });
    }
  }
  const targets=[
    {name:"TP1_1R",key:"target1",r:1},
    {name:"TP2_1_6R",key:"target2",r:1.6},
    {name:"TP3_2_5R",key:"target3",r:2.5}
  ];
  const reports=targets.map(t=>{
    const trades=signals.map(s=>simulate(s,raw,t.name,s[t.key],t.r,symbol));
    const bySide={};
    for(const side of ["LONG","SHORT"])bySide[side]=summarize(trades.filter(x=>x.side===side));
    const byStrategy={};
    for(const id of [...new Set(trades.map(x=>x.strategyId))])byStrategy[id]=summarize(trades.filter(x=>x.strategyId===id));
    return {target:t.name,overall:summarize(trades),bySide,byStrategy,trades};
  });
  return {
    symbol,window:{start:new Date(raw[0].time).toISOString(),end:new Date(raw.at(-1).time+M15).toISOString(),candles15m:raw.length,candles1h:oneHourAll.length,candles4h:fourHourAll.length},
    diagnostics:{...rejected,topNoSignalReasons:[...byReason.entries()].sort((a,b)=>b[1]-a[1]).slice(0,12).map(([reason,count])=>({reason,count}))},
    results:reports.map(({trades,...r})=>r),trades:reports.flatMap(x=>x.trades)
  };
}

const manifest=JSON.parse(await fs.readFile(path.join(OUT,"manifest.json"),"utf8"));
const completed=[];
for(const item of manifest.results){
  if(item.status!=="ok")continue;
  const raw=readCsv(await fs.readFile(path.join(OUT,item.file),"utf8"));
  const report=backtestSymbol(item.symbol,raw);
  completed.push(report);
  console.log("KRAKEN_SYMBOL_BACKTEST "+JSON.stringify({
    symbol:item.symbol,window:report.window,diagnostics:report.diagnostics,
    targets:report.results.map(x=>({target:x.target,overall:x.overall,bySide:x.bySide}))
  }));
}
if(!completed.length)throw new Error("No Kraken symbol had sufficient historical candles.");
const targets=["TP1_1R","TP2_1_6R","TP3_2_5R"];
const aggregate=targets.map(target=>{
  const reports=completed.map(x=>x.results.find(r=>r.target===target));
  const trades=reports.flatMap(x=>x.trades||[]);
  const bySide={};
  for(const side of ["LONG","SHORT"])bySide[side]=summarize(trades.filter(t=>t.side===side));
  const bySymbol={};
  for(const symbol of completed.map(x=>x.symbol))bySymbol[symbol]=summarize(trades.filter(t=>t.symbol===symbol));
  const byStrategy={};
  for(const id of ["market_structure","sr_rejection","breakout_retest","candlestick"])byStrategy[id]=summarize(trades.filter(t=>t.strategyId===id));
  return {target,overall:summarize(trades),bySide,bySymbol,byStrategy};
});
const allTrades=completed.flatMap(x=>x.trades);
const report={
  source:"Kraken Futures public trade OHLC chart API",
  universe:"Top 10 PF_ perpetual crypto contracts ranked by current 24h USD quote volume.",
  symbolsSelected:manifest.selected,
  symbolsBacktested:completed.map(x=>x.symbol),
  symbolsSkipped:manifest.skippedSymbols,
  window:manifest.requestedStart+" to "+manifest.requestedEnd,
  timeframe:"15m execution; 1h and 4h resampled only from fully closed 15m candles.",
  strategyConfig:PA_CONFIG,
  assumptions:{
    entry:"At next 15m candle open; engine receives that open as livePrice and applies the exact 0.2% entry-drift cap.",
    exits:"Separate independent outcomes for TP1=1R, TP2=1.6R and TP3=2.5R.",
    intrabar:"Conservative stop-first if stop and target are both touched in one 15m candle; gap-through-stop fills at candle open.",
    fees:{takerFeePerSide:FEE_PER_SIDE,slippagePerSide:SLIPPAGE_PER_SIDE,roundTripRate:2*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE)},
    holding:MAX_HOLD_BARS>0?MAX_HOLD_BARS+" 15m bars maximum":"No forced time exit; unresolved trades marked open at final candle.",
    concurrency:"Overlapping signals are allowed; no portfolio position cap or compounding.",
    rollingWindows:"300 closed 1h bars, 300 closed 4h bars, 120 closed 15m bars passed into engine; 1h window covers the 48-bar level lookback.",
    limitations:"Current top-10 universe introduces survivorship/selection bias over the historical window. Trade OHLC approximates fills; funding, order-book impact, liquidation, partial exits and exchange latency are not modeled."
  },
  perSymbol:completed.map(({trades,...x})=>x),
  aggregate,
  trades:allTrades
};
await fs.writeFile(path.join(OUT,"report.json"),JSON.stringify(report,null,2)+"\n");
const columns=Object.keys(allTrades[0]||{signalId:"",symbol:"",side:"",strategyId:"",target:"",netR:""});
const csv=[columns.join(","),...allTrades.map(row=>columns.map(k=>JSON.stringify(row[k]??"")).join(","))].join("\n")+"\n";
await fs.writeFile(path.join(OUT,"trades.csv"),csv);
console.log("KRAKEN_TOP10_BACKTEST_RESULT "+JSON.stringify({
  selected:manifest.selected.map(x=>x.symbol),
  backtested:completed.map(x=>x.symbol),skipped:manifest.skippedSymbols,
  aggregate
},null,2));
