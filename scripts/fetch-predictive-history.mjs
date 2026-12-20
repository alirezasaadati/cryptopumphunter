// Fetch 30-day 5m historical USD-M Futures candles from Binance's public API.
// Research-only source; this does not alter production signal data providers.
import { writeFile } from "node:fs/promises";
const BASE="https://fapi.binance.com";
const INTERVAL="5m";
const INTERVAL_MS=300_000;
const REQUEST_TIMEOUT_MS=20_000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function arg(name,fallback){const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:fallback;}
async function getKlines(symbol,startTime,endTime,limit=1000){
  const url=new URL(BASE+"/fapi/v1/klines");
  url.search=new URLSearchParams({symbol,interval:INTERVAL,startTime:String(startTime),endTime:String(endTime),limit:String(limit)});
  const response=await fetch(url,{signal:AbortSignal.timeout(REQUEST_TIMEOUT_MS)});
  const body=await response.text();
  if(!response.ok)throw new Error(symbol+" Binance Klines HTTP "+response.status+": "+body.slice(0,200));
  const rows=JSON.parse(body);
  if(!Array.isArray(rows))throw new Error(symbol+" invalid Binance Klines response");
  return rows.map(r=>({time:Number(r[0]),open:Number(r[1]),high:Number(r[2]),low:Number(r[3]),close:Number(r[4]),volume:Number(r[5])}))
    .filter(c=>[c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite)&&c.time>0&&c.open>0&&c.low>0&&c.high>=Math.max(c.open,c.close)&&c.low<=Math.min(c.open,c.close)&&c.volume>=0);
}
export async function fetchSymbolHistory(symbol,{days=30,now=Date.now()}={}){
  const end=Math.floor(now/INTERVAL_MS)*INTERVAL_MS-INTERVAL_MS;
  const start=Math.floor((now-days*86_400_000)/INTERVAL_MS)*INTERVAL_MS;
  let cursor=start;const all=new Map();let pages=0;
  // Binance Futures Klines supports bounded startTime/endTime queries, max 1500 rows.
  // Use 1000-candle chunks and move forward by timestamp to avoid duplicate pages.
  while(cursor<=end){
    const windowEnd=Math.min(end,cursor+999*INTERVAL_MS);
    const rows=await getKlines(symbol,cursor,windowEnd,1000);pages++;
    if(!rows.length)throw new Error(symbol+" Binance returned an empty page at "+cursor);
    const minTime=Math.min(...rows.map(c=>c.time)),maxTime=Math.max(...rows.map(c=>c.time));
    console.log(JSON.stringify({source:"binance-usdm",symbol,page:pages,rows:rows.length,minTime,maxTime,cursor,windowEnd}));
    for(const c of rows)if(c.time>=start&&c.time<=end&&c.time+INTERVAL_MS<=now)all.set(c.time,c);
    if(maxTime<cursor||minTime>windowEnd)throw new Error(symbol+" API returned out-of-window data");
    cursor=windowEnd+INTERVAL_MS;await sleep(100);
    if(pages>Math.ceil(days*24*60/5/999)+2)throw new Error(symbol+" exceeded expected pages");
  }
  const bars5m=[...all.values()].sort((a,b)=>a.time-b.time);
  const minimumBars=Math.floor(days*24*60/5*0.9);
  if(bars5m.length<minimumBars)throw new Error(symbol+" only "+bars5m.length+" bars; minimum "+minimumBars);
  return {symbol,bars5m,pages,firstTime:bars5m[0].time,lastTime:bars5m.at(-1).time};
}
const days=Math.max(5,Math.min(90,Number(arg("--days","30"))||30));
const top=Math.max(1,Math.min(10,Number(arg("--top","10"))||10));
const out=arg("--out","predictive-history.json");
const requested=arg("--symbols","");
const fallback=["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT","DOGEUSDT","ADAUSDT","LINKUSDT","AVAXUSDT","LTCUSDT"];
const symbols=(requested?requested.split(",").map(s=>s.trim().toUpperCase()).filter(Boolean):fallback).slice(0,top);
const datasets=[],failures=[];
for(const symbol of symbols){try{const data=await fetchSymbolHistory(symbol,{days});datasets.push({symbol,bars5m:data.bars5m});console.log(JSON.stringify({symbol,bars:data.bars5m.length,pages:data.pages,firstTime:data.firstTime,lastTime:data.lastTime}));}catch(e){failures.push({symbol,error:String(e?.message||e)});console.error("HISTORY_FETCH_FAILED",symbol,String(e?.message||e));}}
if(datasets.length<Math.min(5,symbols.length))throw new Error("Insufficient valid Binance Futures history: "+datasets.length+"/"+symbols.length+" symbols; minimum "+Math.min(5,symbols.length));
await writeFile(out,JSON.stringify({metadata:{source:"Binance USD-M Futures public klines",interval:INTERVAL,daysRequested:days,selectedSymbols:symbols,successfulSymbols:datasets.map(d=>d.symbol),failures,fetchedAt:Date.now()},datasets},null,2)+"\n");
console.log(JSON.stringify({output:out,successful:datasets.length,failed:failures.length}));
