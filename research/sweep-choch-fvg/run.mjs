#!/usr/bin/env node
import {mkdir,writeFile} from 'node:fs/promises';
import {getTradeableSymbols,getCandles,validateCandles} from '../amd-fvg/kraken-data.mjs';
import {backtest} from './engine.mjs';
const days=Number(process.argv[2]||60),limit=Number(process.argv[3]||10);
if(![60,90,180,365].includes(days))throw new Error('days must be 60,90,180,365');
if(!Number.isInteger(limit)||limit<1)throw new Error('symbol limit must be a positive integer');
const end=Math.floor(Date.now()/1000),start=end-days*86400;
const symbols=(await getTradeableSymbols()).slice(0,limit);
const out={venue:'Kraken Futures',days,start,end,universeMethod:'Current 24h quote-volume ranking of tradeable PF_* USD perpetuals',symbols:[],reports:[]};
await mkdir('research/sweep-choch-fvg/output',{recursive:true});
for(const symbol of symbols){
 try{
  const [m15,m1,m5]=await Promise.all([getCandles(symbol,'15m',start,end),getCandles(symbol,'1m',start,end),getCandles(symbol,'5m',start,end)]);
  const coverage={m15:validateCandles(m15,'15m'),m1:validateCandles(m1,'1m'),m5:validateCandles(m5,'5m')};
  const gapCount=coverage.m15.gaps.length+coverage.m1.gaps.length+coverage.m5.gaps.length;
  out.symbols.push({symbol,coverage,gapCount});
  if(gapCount){out.symbols[out.symbols.length-1].skipped='Candle gaps detected; excluded to avoid false continuity';continue;}
  if(m15.length<30||m1.length<100||m5.length<30){out.symbols[out.symbols.length-1].skipped='Insufficient candle history';continue;}
  const r=backtest({m15,m1,m5});
  const {ledger,...summary}=r;out.reports.push({symbol,...summary});
  await writeFile('research/sweep-choch-fvg/output/'+symbol+'.trades.json',JSON.stringify(ledger));
 }catch(e){out.symbols.push({symbol,error:String(e)});}
}
await writeFile('research/sweep-choch-fvg/output/report.json',JSON.stringify(out,null,2));
console.log(JSON.stringify({symbols:symbols.length,reports:out.reports.length,errors:out.symbols.filter(x=>x.error).length,report:'research/sweep-choch-fvg/output/report.json'},null,2));
