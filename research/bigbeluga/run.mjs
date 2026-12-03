import { readdir, readFile, writeFile } from "node:fs/promises";
import { runBacktest, metrics } from "./backtest.mjs";

const DIR="research/bigbeluga/data";
const excluded=new Set(["universe.json","download-report.json","backtest-summary.json"]);
const files=(await readdir(DIR)).filter(x=>x.endsWith(".json")&&!excluded.has(x));
const reports=[], allTrades={baseline:[],trendFilter:[],kalman:[],newPair:[],combined:[]};
for(const file of files){
  const symbol=file.slice(0,-5), candles=JSON.parse(await readFile(DIR+"/"+file,"utf8"));
  if(!Array.isArray(candles)||candles.length<300) continue;
  const report=runBacktest(candles,{symbol,feeRate:Number(process.env.FEE_RATE||0.0004),slippageRate:Number(process.env.SLIPPAGE_RATE||0.0002),maxBars:Number(process.env.MAX_HOLD_BARS||240)});
  reports.push({symbol,bars:report.bars,from:report.from,to:report.to});
  for(const name of Object.keys(allTrades)) allTrades[name].push(...report.strategies[name].trades.map(t=>({...t,symbol})));
}
const starts=reports.map(x=>Number(x.from)).filter(Number.isFinite), ends=reports.map(x=>Number(x.to)).filter(Number.isFinite);
const globalStart=Math.min(...starts), globalEnd=Math.max(...ends), splitTime=globalStart+(globalEnd-globalStart)*0.7;
const summary={generatedAt:new Date().toISOString(),dataSource:"LBank linear USDT 1h closed candles",universe:reports.length,
  history:{from:globalStart,to:globalEnd,chronologicalSplit:"70% in-sample / 30% out-of-sample",splitTime},
  execution:{entry:"next 1h candle open",stopPriority:"stop first when stop and target touch same candle",stopGap:"adverse opening price",targetR:1,feeRate:Number(process.env.FEE_RATE||0.0004),slippageRate:Number(process.env.SLIPPAGE_RATE||0.0002),maxHoldBars:Number(process.env.MAX_HOLD_BARS||240),fundingIncluded:false},
  symbols:reports,strategies:{}};
for(const [name,trades] of Object.entries(allTrades)){
  const ordered=trades.sort((a,b)=>a.entryTime-b.entryTime);
  const inSample=ordered.filter(t=>t.entryTime<splitTime), outOfSample=ordered.filter(t=>t.entryTime>=splitTime);
  summary.strategies[name]={overall:metrics(ordered),inSample:metrics(inSample),outOfSample:metrics(outOfSample)};
}
await writeFile(DIR+"/backtest-summary.json",JSON.stringify(summary,null,2));
const rows=["strategy,symbol,side,signalTime,entryTime,exitTime,entry,stop,target,exit,grossR,netR,exitReason,barsHeld"];
for(const [strategy,trades] of Object.entries(allTrades)) for(const t of trades) rows.push([strategy,t.symbol,t.side,t.signalTime,t.entryTime,t.exitTime,t.entry,t.stop,t.target,t.exit,t.grossR,t.netR,t.exitReason,t.barsHeld].join(","));
await writeFile(DIR+"/trades.csv",rows.join("\n"));
console.log(JSON.stringify({universe:reports.length,history:summary.history,strategies:summary.strategies},null,2));
