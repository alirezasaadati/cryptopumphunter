#!/usr/bin/env node
// Usage: node research/amd-fvg/run.mjs [days=60] [symbols=all]
// Writes JSON reports under research/amd-fvg/output (gitignored).
import {mkdir,writeFile} from 'node:fs/promises';
import {getTradeableSymbols,getCandles,validateCandles} from './kraken-data.mjs';
import {runBacktest} from './engine.mjs';
const days=Number(process.argv[2]||60), limit=Number(process.argv[3]||0);
if(![60,90,180,365].includes(days)) throw new Error('days must be 60, 90, 180, or 365');
const end=Math.floor(Date.now()/1000), start=end-days*86400;
const symbols=(await getTradeableSymbols()).slice(0,limit||undefined);
const output={venue:'Kraken Futures',days,start,end,universe:symbols.length,coverage:[],reports:[]};
await mkdir('research/amd-fvg/output',{recursive:true});
for(const symbol of symbols){
  try{
    const [candles,context]=await Promise.all([
      getCandles(symbol,'15m',start,end),
      getCandles(symbol,'1h',start,end)
    ]);
    const coverage=validateCandles(candles,'15m');
    const contextCoverage=validateCandles(context,'1h');
    output.coverage.push({symbol,...coverage,hourlyCandles:contextCoverage.count,hourlyGaps:contextCoverage.gaps.length});
    if(candles.length<100 || context.length<55) continue;
    for(const direction of ['LONG','SHORT']){
      const r=runBacktest(candles,direction,{},context);
      const {tradesLedger,...summary}=r;
      output.reports.push({symbol,...summary});
      await writeFile('research/amd-fvg/output/'+symbol+'-'+direction+'.trades.json',JSON.stringify(tradesLedger));
    }
  }catch(e){output.coverage.push({symbol,error:String(e)});}
}
await writeFile('research/amd-fvg/output/report.json',JSON.stringify(output,null,2));
console.log(JSON.stringify({symbols:symbols.length,completed:output.reports.length,errors:output.coverage.filter(x=>x.error).length,report:'research/amd-fvg/output/report.json'},null,2));
