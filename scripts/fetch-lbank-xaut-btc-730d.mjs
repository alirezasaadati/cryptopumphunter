import fs from "node:fs/promises";
import path from "node:path";

const BASE_URL = "https://openapi.lbank.com/api/v3/market/kline";
const SYMBOLS = (process.env.LBANK_SYMBOLS || "XAUTUSDT,BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,ADAUSDT,LINKUSDT,LTCUSDT")
  .split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
const DAYS = Number(process.env.BACKTEST_DAYS || 365);
const INTERVAL = "5m";
const INTERVAL_MS = 300000;
const LIMIT = 1000;
const OUT = "artifacts/market-data";
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!Number.isInteger(DAYS) || DAYS < 30 || DAYS > 730) throw new Error("BACKTEST_DAYS must be 30..730");
if (!SYMBOLS.includes("XAUTUSDT")) throw new Error("XAUTUSDT must be included for the gold/crypto comparison");

async function requestChunk(symbol, cursor) {
  let last;
  for (let attempt=1; attempt<=5; attempt++) {
    try {
      const res = await fetch(BASE_URL, {
        method:"POST",
        headers:{"content-type":"application/json","accept":"application/json","ex-timestamp":String(Date.now()*1_000_000)},
        body:JSON.stringify({category:"linear",symbol,interval:INTERVAL,startTime:cursor,limit:LIMIT,type:"mark"}),
        signal:AbortSignal.timeout(25000)
      });
      if (!res.ok) throw new Error("HTTP "+res.status);
      const payload=await res.json();
      if (payload.code!==200 || !Array.isArray(payload.data?.list)) throw new Error("Unexpected API payload "+JSON.stringify(payload).slice(0,300));
      return payload.data.list;
    } catch(e) { last=e; if(attempt<5) await sleep(attempt*attempt*700); }
  }
  throw last;
}

async function fetchSymbol(symbol,start,end) {
  const map=new Map(); let cursor=end, previous=Infinity, pages=0;
  while(cursor>=start) {
    const rows=await requestChunk(symbol,cursor);
    if(!rows.length) break;
    const ts=[];
    for(const row of rows) {
      const timestamp=Number(row.timestamp), open=Number(row.open), high=Number(row.high), low=Number(row.low), close=Number(row.close), volume=Number(row.qty);
      if(![timestamp,open,high,low,close,volume].every(Number.isFinite)) continue;
      if(timestamp<start || timestamp>end) continue;
      map.set(timestamp,{timestamp,open,high,low,close,volume}); ts.push(timestamp);
    }
    if(!ts.length) throw new Error(symbol+": page contained no in-range rows");
    const oldest=Math.min(...ts);
    if(oldest>=previous) throw new Error(symbol+": pagination stalled");
    previous=oldest; cursor=oldest-INTERVAL_MS; pages++;
    console.log(symbol+" page "+pages+" oldest "+new Date(oldest).toISOString()+" unique "+map.size);
    await sleep(300);
  }
  const candles=[...map.values()].sort((a,b)=>a.timestamp-b.timestamp);
  if(candles.length<1000) throw new Error(symbol+": insufficient candles "+candles.length);
  const gaps=[];
  for(let i=1;i<candles.length;i++) {
    const missing=Math.round((candles[i].timestamp-candles[i-1].timestamp)/INTERVAL_MS)-1;
    if(missing>0) gaps.push({from:candles[i-1].timestamp,to:candles[i].timestamp,missingBars:missing});
  }
  await fs.mkdir(OUT,{recursive:true});
  const safe=symbol.toLowerCase();
  const csv=["timestamp,datetime_utc,open,high,low,close,volume",...candles.map(c=>[c.timestamp,new Date(c.timestamp).toISOString(),c.open,c.high,c.low,c.close,c.volume].join(","))].join("\n")+"\n";
  await fs.writeFile(path.join(OUT,safe+"-5m.csv"),csv);
  return {symbol,interval:INTERVAL,priceType:"mark",requestedDays:DAYS,candleCount:candles.length,start:new Date(candles[0].timestamp).toISOString(),end:new Date(candles.at(-1).timestamp).toISOString(),gapCount:gaps.length,gaps:gaps.slice(0,100),file:path.join(OUT,safe+"-5m.csv")};
}

const end=Math.floor(Date.now()/INTERVAL_MS)*INTERVAL_MS-INTERVAL_MS;
const start=end-DAYS*86400000;
const results=[];
for(const symbol of SYMBOLS) {
  try { results.push(await fetchSymbol(symbol,start,end)); }
  catch(error) { console.error("FAILED "+symbol+": "+error.message); results.push({symbol,error:error.message}); }
}
await fs.writeFile(path.join(OUT,"manifest.json"),JSON.stringify({source:"LBank linear futures public Kline API",category:"linear",interval:INTERVAL,priceType:"mark",requestedDays:DAYS,requestedSymbols:SYMBOLS,results},null,2)+"\n");
console.log(JSON.stringify(results,null,2));
if(results.filter(x=>!x.error).length<2 || !results.some(x=>x.symbol==="XAUTUSDT"&&!x.error)) process.exitCode=1;
