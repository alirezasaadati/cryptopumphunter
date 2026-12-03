import { readdir, readFile, writeFile } from "node:fs/promises";
import { runBacktest, metrics } from "./backtest.mjs";

const DIR="research/bigbeluga/data";
const files=(await readdir(DIR)).filter(x=>x.endsWith(".json")&&!["universe.json","download-report.json"].includes(x));
const reports=[], allTrades={baseline:[],trendFilter:[],kalman:[],newPair:[],combined:[]};
for(const file of files){
  const symbol=file.slice(0,-5);
  const candles=JSON.parse(await readFile(DIR+"/"+file,"utf8"));
  if(!Array.isArray(candles)||candles.length<250) continue;
  const report=runBacktest(candles,{symbol,feeRate:Number(process.env.FEE_RATE||0.0004),slippageRate:Number(process.env.SLIPPAGE_RATE||0.0002),maxBars:Number(process.env.MAX_HOLD_BARS||240)});
  reports.push({symbol,bars:report.bars,from:report.from,to:report.to});
  for(const name of Object.keys(allTrades)) allTrades[name].push(...report.strategies[name].trades.map(t=>({...t,symbol})));
}
const summary={generatedAt:new Date().toISOString(),dataSource:"LBank linear USDT 1h closed candles",universe:files.length,feeRate:Number(process.env.FEE_RATE||0.0004),slippageRate:Number(process.env.SLIPPAGE_RATE||0.0002),maxHoldBars:Number(process.env.MAX_HOLD_BARS||240),symbols:reports,strategies:{}};
for(const [name,trades] of Object.entries(allTrades)) summary.strategies[name]={...metrics(trades),trades:trades.length};
await writeFile(DIR+"/backtest-summary.json",JSON.stringify(summary,null,2));
const rows=["strategy,symbol,side,signalTime,entryTime,exitTime,entry,stop,target,exit,grossR,netR,exitReason,barsHeld"];
for(const [strategy,trades] of Object.entries(allTrades)) for(const t of trades) rows.push([strategy,t.symbol,t.side,t.signalTime,t.entryTime,t.exitTime,t.entry,t.stop,t.target,t.exit,t.grossR,t.netR,t.exitReason,t.barsHeld].join(","));
await writeFile(DIR+"/trades.csv",rows.join("\n"));
console.log(JSON.stringify({universe:files.length,summary:summary.strategies},null,2));
