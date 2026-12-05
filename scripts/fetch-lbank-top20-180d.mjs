import fs from "node:fs/promises";
import path from "node:path";

const BASE_URL="https://openapi.lbank.com/api/v3/market/kline";
const TOP_N=Number(process.env.TOP_N||10);
const EXCLUDED=new Set(["BTCUSDT"]);
const CRYPTO_BASES=new Set("ETH SOL XRP DOGE BNB ADA LINK LTC BCH AVAX HYPE ZEC WLD TRX TON SHIB UNI NEAR APT SUI ETC ATOM ARB OP FIL INJ ICP RENDER TAO PEPE DOT XLM XMR AAVE MKR CRV LDO FET SEI TIA JUP ONDO ENA PENDLE DYDX KAS KAVA GRT IMX SAND MANA EOS ALGO VET THETA FLOW EGLD RUNE COMP SNX ZRO STRK BLUR BONK WIF FLOKI JTO PYTH CORE STX".split(" "));
let SYMBOLS=(process.env.LBANK_SYMBOLS||"").split(",").map(s=>s.trim().toUpperCase()).filter(Boolean);
async function discoverTopSymbols(){
 const res=await fetch("https://openapi.lbank.com/api/v3/market/tickers-full",{method:"POST",headers:{"content-type":"application/json","accept":"application/json","ex-timestamp":String(Date.now()*1_000_000)},body:JSON.stringify({category:"linear"}),signal:AbortSignal.timeout(25000)});
 if(!res.ok)throw new Error("LBank ticker HTTP "+res.status);
 const p=await res.json();if(p.code!==200||!Array.isArray(p.data?.list))throw new Error("Unexpected LBank ticker response "+JSON.stringify(p).slice(0,400));
 const ranked=p.data.list.filter(x=>typeof x.s==="string"&&x.s.endsWith("USDT")&&!EXCLUDED.has(x.s)&&CRYPTO_BASES.has(x.s.slice(0,-4))&&Number(x.u)>0).sort((a,b)=>Number(b.u)-Number(a.u)).slice(0,TOP_N);
 if(ranked.length<TOP_N)throw new Error("Only "+ranked.length+" eligible non-BTC linear USDT contracts found; need "+TOP_N);
 console.log("TOP_VOLUME_UNIVERSE "+JSON.stringify(ranked.map((x,i)=>({rank:i+1,symbol:x.s,turnover24:Number(x.u)}))));
 return ranked.map(x=>x.s);
}
const DAYS=Number(process.env.BACKTEST_DAYS||195);
const INTERVAL="5m", INTERVAL_MS=300000, LIMIT=1000, OUT="artifacts/market-data";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
if(!Number.isInteger(DAYS)||DAYS<185||DAYS>365)throw new Error("BACKTEST_DAYS must be 185..365 to allow HTF EMA warmup");

async function requestChunk(symbol,cursor){
 let last;
 for(let attempt=1;attempt<=5;attempt++){
  try{
   const res=await fetch(BASE_URL,{method:"POST",headers:{"content-type":"application/json","accept":"application/json","ex-timestamp":String(Date.now()*1_000_000)},body:JSON.stringify({category:"linear",symbol,interval:INTERVAL,startTime:cursor,limit:LIMIT,type:"mark"}),signal:AbortSignal.timeout(25000)});
   if(!res.ok)throw new Error("HTTP "+res.status);
   const payload=await res.json();
   if(payload.code!==200||!Array.isArray(payload.data?.list))throw new Error("Unexpected LBank response "+JSON.stringify(payload).slice(0,300));
   return payload.data.list;
  }catch(e){last=e;if(attempt<5)await sleep(attempt*attempt*700);}
 }
 throw last;
}
async function fetchSymbol(symbol,start,end){
 const map=new Map();let cursor=end,previous=Infinity,pages=0;
 while(cursor>=start){
  const rows=await requestChunk(symbol,cursor);if(!rows.length)break;
  const ts=[];
  for(const row of rows){
   const timestamp=Number(row.timestamp),open=Number(row.open),high=Number(row.high),low=Number(row.low),close=Number(row.close),volume=Number(row.qty);
   if(![timestamp,open,high,low,close,volume].every(Number.isFinite)||timestamp<start||timestamp>end)continue;
   map.set(timestamp,{timestamp,open,high,low,close,volume});ts.push(timestamp);
  }
  if(!ts.length)throw new Error(symbol+": page contained no in-range rows");
  const oldest=Math.min(...ts);if(oldest>=previous)throw new Error(symbol+": pagination stalled");
  previous=oldest;cursor=oldest-INTERVAL_MS;pages++;console.log(symbol+" page "+pages+" oldest "+new Date(oldest).toISOString()+" unique "+map.size);await sleep(250);
 }
 const candles=[...map.values()].sort((a,b)=>a.timestamp-b.timestamp);
 if(candles.length<5000)throw new Error(symbol+": insufficient 5m candles "+candles.length);
 const gaps=[];for(let i=1;i<candles.length;i++){const missing=Math.round((candles[i].timestamp-candles[i-1].timestamp)/INTERVAL_MS)-1;if(missing>0)gaps.push({from:candles[i-1].timestamp,to:candles[i].timestamp,missingBars:missing});}
 await fs.mkdir(OUT,{recursive:true});
 const csv=["timestamp,datetime_utc,open,high,low,close,volume",...candles.map(c=>[c.timestamp,new Date(c.timestamp).toISOString(),c.open,c.high,c.low,c.close,c.volume].join(","))].join("\n")+"\n";
 await fs.writeFile(path.join(OUT,symbol.toLowerCase()+"-5m.csv"),csv);
 return {symbol,interval:INTERVAL,priceType:"mark",candles:candles.length,start:new Date(candles[0].timestamp).toISOString(),end:new Date(candles.at(-1).timestamp).toISOString(),gapCount:gaps.length,gaps:gaps.slice(0,30)};
}
const end=Math.floor(Date.now()/INTERVAL_MS)*INTERVAL_MS-INTERVAL_MS,start=end-DAYS*86400000;
if(!SYMBOLS.length)SYMBOLS=await discoverTopSymbols();
const results=[];for(const symbol of SYMBOLS){try{results.push(await fetchSymbol(symbol,start,end));}catch(e){console.error("FAILED "+symbol+": "+e.message);results.push({symbol,error:e.message});}}
await fs.writeFile(path.join(OUT,"manifest.json"),JSON.stringify({source:"LBank linear futures Kline API",category:"linear",interval:INTERVAL,priceType:"mark",requestedDays:DAYS,requestedSymbols:SYMBOLS,universeSelection:process.env.LBANK_SYMBOLS?"explicit":"top-20-by-current-24h-turnover-excluding-BTC",selectionTimestamp:new Date().toISOString(),results},null,2)+"\n");
console.log("FETCH_SUMMARY "+JSON.stringify(results));
if(results.filter(x=>!x.error).length<TOP_N)process.exitCode=1;
