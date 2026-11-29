import fs from "node:fs/promises";
import {scannerAgent,regimeAgent,signalAgent,riskAgent,executionAgent} from "./agents.mjs";
const BASE=process.env.KRAKEN_FUTURES_BASE_URL||"https://futures.kraken.com";
const MAX_MARKETS=Number(process.env.MAX_MARKETS||25);
const CONCURRENCY=Number(process.env.CONCURRENCY||5);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function json(url){const r=await fetch(url,{headers:{accept:"application/json"}});if(!r.ok)throw new Error(`HTTP ${r.status}: ${url}`);return r.json();}
async function pool(items,fn){let i=0;const out=[];await Promise.all(Array.from({length:CONCURRENCY},async()=>{while(i<items.length){const n=i++;try{out[n]=await fn(items[n]);}catch(e){out[n]={symbol:items[n].symbol,error:String(e)};}}}));return out;}
async function candles(symbol,resolution="15m",count=220){
  const secondsPerCandle={"1m":60,"5m":300,"15m":900,"1h":3600,"4h":14400}[resolution];
  if(!secondsPerCandle)throw new Error(`Unsupported candle resolution: ${resolution}`);
  const to=Math.floor(Date.now()/1000),from=to-count*secondsPerCandle;
  const u=new URL(`/api/charts/v1/trade/${encodeURIComponent(symbol)}/${resolution}`,BASE);
  u.searchParams.set("from",String(from));u.searchParams.set("to",String(to));u.searchParams.set("count",String(count));
  const j=await json(u);
  if(!Array.isArray(j.candles))throw new Error("Unexpected Kraken candles payload");
  return j.candles.map(x=>({time:Number(x.time),open:+x.open,high:+x.high,low:+x.low,close:+x.close,volume:+x.volume}))
    .filter(x=>x.time+(secondsPerCandle*1000)<=Date.now() && [x.time,x.open,x.high,x.low,x.close].every(Number.isFinite))
    .sort((a,b)=>a.time-b.time);
}
async function main(){
  const [ij,tj]=await Promise.all([json(new URL("/derivatives/api/v3/instruments",BASE)),json(new URL("/derivatives/api/v3/tickers",BASE))]);
  const instruments=ij.instruments??ij.result?.instruments??[];
  const tickers=tj.tickers??tj.result?.tickers??[];
  if(!instruments.length||!tickers.length)throw new Error("Kraken instruments/tickers response missing expected arrays.");
  const universe=scannerAgent(instruments,tickers,{maxMarkets:MAX_MARKETS});
  const btcInstrument=instruments.find(x=>/^PF_(XBT|BTC)USD$/i.test(x.symbol||""));
  if(!btcInstrument)throw new Error("Kraken BTC perpetual not found.");
  const btcHourly=await candles(btcInstrument.symbol,"1h",260);
  const buckets=new Map();
  for(const c of btcHourly){
    const bucket=Math.floor(c.time/(4*60*60*1000))*(4*60*60*1000);
    const g=buckets.get(bucket)||{time:bucket,open:c.open,high:c.high,low:c.low,close:c.close,count:0};
    g.high=Math.max(g.high,c.high);g.low=Math.min(g.low,c.low);g.close=c.close;g.count++;
    buckets.set(bucket,g);
  }
  const btcFourHour=[...buckets.values()].filter(g=>g.count===4).sort((x,y)=>x.time-y.time);
  const regime=regimeAgent(btcFourHour);
  const marketResults=await pool(universe,async m=>{
    const cs=await candles(m.symbol);
    const signal=signalAgent(m.symbol,cs,regime);
    const risk=riskAgent(signal,{equity:Number(process.env.PAPER_EQUITY||10000),maxRiskPct:Number(process.env.MAX_RISK_PCT||0.5)});
    return {market:m,signal,risk,execution:executionAgent(signal,risk),candles:cs.length};
  });
  const report={generatedAt:new Date().toISOString(),venue:"Kraken Futures",timeframe:"15m",mode:"READ_ONLY_PAPER_ONLY",
    agents:["scanner","btc-regime","fvg-signal","risk","paper-execution"],universeSize:universe.length,
    btcRegime:regime,results:marketResults,summary:{candidates:marketResults.filter(x=>x.signal?.status==="CANDIDATE").length,
      approved:marketResults.filter(x=>x.risk?.approved).length,errors:marketResults.filter(x=>x.error).length,
      paperIntents:marketResults.filter(x=>x.execution?.action==="PAPER_INTENT").length}};
  await fs.mkdir(new URL("../../reports/",import.meta.url),{recursive:true});
  const out=new URL("../../reports/multi-agent-scan-latest.json",import.meta.url);
  await fs.writeFile(out,JSON.stringify(report,null,2));
  console.log(JSON.stringify({generatedAt:report.generatedAt,universeSize:report.universeSize,btcRegime:report.btcRegime,summary:report.summary,report:"reports/multi-agent-scan-latest.json"},null,2));
}
main().catch(e=>{console.error(e);process.exit(1);});
