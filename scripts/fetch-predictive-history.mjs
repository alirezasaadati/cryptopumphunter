// Fetch 5m traded-market-price history from the same LBank linear-futures market-data API
// used by the Worker. Public market-data endpoint; no API key is required.
import { writeFile } from "node:fs/promises";
import { getLbankFuturesUniverse } from "../src/lbank-futures-market-data.js";
import { selectValidPriceActionTickers } from "../src/price-action-scan-inputs.js";

const BASE="https://openapi.lbank.com";
const INTERVAL="5m";
const INTERVAL_MS=300_000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const REQUEST_TIMEOUT_MS=20_000;

function arg(name,fallback) {
  const index=process.argv.indexOf(name);
  return index>=0?process.argv[index+1]:fallback;
}

async function postKlines(symbol,startTime,limit=1000,endTime) {
  const response=await fetch(BASE+"/api/v3/market/kline",{signal:AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    method:"POST",
    headers:{
      "content-type":"application/json",
      accept:"application/json",
      "ex-timestamp":(BigInt(Date.now())*1_000_000n).toString()
    },
    body:JSON.stringify({
      category:"linear",symbol,interval:INTERVAL,
      ...(Number.isFinite(startTime)?{startTime}:{}),
      ...(Number.isFinite(endTime)?{endTime}:{}),limit,type:"market"
    })
  });
  const body=await response.text();
  if(!response.ok) throw new Error(symbol+" Kline HTTP "+response.status+": "+body.slice(0,200));
  const payload=JSON.parse(body);
  if(Number(payload?.code)!==200||!Array.isArray(payload?.data?.list))
    throw new Error(symbol+" Kline API returned an invalid payload: "+String(payload?.message||payload?.code));
  return payload.data.list.map(row=>({
    time:Number(row.timestamp),open:Number(row.open),high:Number(row.high),
    low:Number(row.low),close:Number(row.close),volume:Number(row.qty??row.amount??0)
  })).filter(c=>[c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite)&&
    c.time>0&&c.open>0&&c.low>0&&c.high>=Math.max(c.open,c.close)&&
    c.low<=Math.min(c.open,c.close)&&c.volume>=0);
}

export async function fetchSymbolHistory(symbol,{days=30,now=Date.now()}={}) {
  const end=Math.floor(now/INTERVAL_MS)*INTERVAL_MS-INTERVAL_MS;
  const start=Math.floor((now-days*86_400_000)/INTERVAL_MS)*INTERVAL_MS;
  let cursor=start;
  const all=new Map();
  let pages=0;
  // Request bounded time windows. LBank's startTime-only live responses were
  // observed to repeat the newest page; explicit [startTime,endTime] windows
  // avoid relying on undocumented cursor behavior and stay below 1000 candles.
  const windowMs=999*INTERVAL_MS;
  while(cursor<=end) {
    const windowEnd=Math.min(end,cursor+windowMs);
    const rows=await postKlines(symbol,cursor,1000,windowEnd);
    pages++;
    if(!rows.length) throw new Error(symbol+" returned an empty historical page at "+cursor+".");
    const minTime=Math.min(...rows.map(c=>c.time));
    const maxTime=Math.max(...rows.map(c=>c.time));
    console.log(JSON.stringify({symbol,page:pages,rows:rows.length,minTime,maxTime,cursor,windowEnd,
      inRequestedRange:rows.filter(c=>c.time>=start&&c.time<=end).length}));
    for(const candle of rows) {
      if(candle.time>=start&&candle.time<=end&&candle.time+INTERVAL_MS<=now)
        all.set(candle.time,candle);
    }
    if(maxTime<cursor||minTime>windowEnd)
      throw new Error(symbol+" API returned candles outside requested window.");
    cursor=windowEnd+INTERVAL_MS;
    await sleep(150);
    if(pages>Math.ceil(days*24*60/5/999)+2)
      throw new Error(symbol+" exceeded expected historical page count.");
  }
  const bars5m=[...all.values()].sort((a,b)=>a.time-b.time);
  const minimumBars=Math.floor(days*24*60/5*0.9);
  if(bars5m.length<minimumBars) throw new Error(symbol+" returned only "+bars5m.length+" valid closed 5m bars; minimum for "+days+" days is "+minimumBars+".");
  return {symbol,bars5m,pages,firstTime:bars5m[0].time,lastTime:bars5m.at(-1).time};
}

const days=Math.max(5,Math.min(90,Number(arg("--days","30"))||30));
const top=Math.max(1,Math.min(10,Number(arg("--top","10"))||10));
const out=arg("--out","predictive-history.json");
const requested=arg("--symbols","");
const symbols=requested
  ? requested.split(",").map(s=>s.trim().toUpperCase()).filter(Boolean).slice(0,top)
  : selectValidPriceActionTickers(await getLbankFuturesUniverse(),top).map(t=>t.symbol);

if(!symbols.length) throw new Error("No eligible symbols found for predictive history.");
const datasets=[];
const failures=[];
for(const symbol of symbols) {
  try {
    const data=await fetchSymbolHistory(symbol,{days});
    datasets.push({symbol,bars5m:data.bars5m});
    console.log(JSON.stringify({
      symbol,bars:data.bars5m.length,pages:data.pages,
      firstTime:data.firstTime,lastTime:data.lastTime
    }));
  } catch(error) {
    failures.push({symbol,error:String(error?.message||error)});
    console.error("HISTORY_FETCH_FAILED",symbol,String(error?.message||error));
  }
}
if(datasets.length<Math.min(5,symbols.length)) throw new Error("Insufficient valid history: only "+datasets.length+"/"+symbols.length+" symbols passed validation; minimum required is "+Math.min(5,symbols.length)+".");
await writeFile(out,JSON.stringify({
  metadata:{interval:INTERVAL,daysRequested:days,selectedSymbols:symbols,
    successfulSymbols:datasets.map(d=>d.symbol),failures,fetchedAt:Date.now()},
  datasets
},null,2)+"\n");
console.log(JSON.stringify({output:out,successful:datasets.length,failed:failures.length}));
