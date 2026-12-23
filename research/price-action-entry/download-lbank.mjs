#!/usr/bin/env node
/**
 * Download closed LBank linear-perpetual candles for isolated Price Action research.
 * Public market-data endpoint only; no API keys or trading permissions are used.
 *
 * Usage: node research/price-action-entry/download-lbank.mjs <data-dir> [BTCUSDT,ETHUSDT,SOLUSDT] [days]
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const BASE="https://openapi.lbank.com";
const ENDPOINT="/api/v3/market/kline";
const INTERVALS={"15m":900_000,"1h":3_600_000,"4h":14_400_000};
const LIMIT=1000;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function requestKlines(symbol,interval,type,startTime) {
  const body={category:"linear",symbol,interval,startTime,limit:LIMIT,type};
  let lastError;
  for(let attempt=0;attempt<4;attempt++) {
    try {
      const response=await fetch(BASE+ENDPOINT,{
        method:"POST",
        headers:{"content-type":"application/json",accept:"application/json","ex-timestamp":(BigInt(Date.now())*1_000_000n).toString()},
        body:JSON.stringify(body),
        signal:AbortSignal.timeout(20_000)
      });
      const raw=await response.text();
      if(!response.ok) throw new Error("HTTP "+response.status+" "+raw.slice(0,200));
      const payload=JSON.parse(raw);
      if(Number(payload?.code)!==200) throw new Error("LBank API "+payload?.code+": "+String(payload?.message||"request failed"));
      if(!Array.isArray(payload?.data?.list)) throw new Error("Unexpected kline response schema");
      return payload.data.list;
    } catch(error) {
      lastError=error;
      if(attempt===3) break;
      await sleep(500*(attempt+1));
    }
  }
  throw lastError;
}

async function downloadSeries(symbol,interval,type,startTime,endTime) {
  const step=INTERVALS[interval], byTime=new Map();
  let cursor=startTime, pages=0;
  while(cursor<=endTime) {
    const rows=await requestKlines(symbol,interval,type,cursor);
    pages++;
    if(!rows.length) {
      if(pages===1) throw new Error(symbol+" "+interval+" "+type+": LBank returned an empty historical page");
      break;
    }
    const rawTimestamps=rows.map(row=>Number(row.timestamp)).filter(Number.isFinite);
    const timestamps=rawTimestamps.map(t=>t<1e12?t*1000:t);
    if(pages===1) console.log("[LBank kline diagnostic] "+symbol+" "+interval+" "+type+" rows="+rows.length+" first="+JSON.stringify(rows[0])+" now="+Date.now()+" range="+startTime+".."+endTime);
    if(!timestamps.length) throw new Error(symbol+" "+interval+" "+type+": response contains no valid timestamps");
    for(const row of rows) {
      const rawTime=Number(row.timestamp);
      const time=rawTime<1e12?rawTime*1000:rawTime;
      const open=Number(row.open),high=Number(row.high),low=Number(row.low),close=Number(row.close);
      const volume=Number(row.qty??row.amount??0);
      if(![time,open,high,low,close,volume].every(Number.isFinite) ||
        time<startTime || time>endTime || time+step>Date.now() || open<=0 || low<=0 ||
        high<Math.max(open,close) || low>Math.min(open,close)) continue;
      byTime.set(time,{time,open,high,low,close,volume});
    }
    const newest=Math.max(...timestamps);
    if(newest>=endTime || rows.length<LIMIT) break;
    if(newest<cursor) throw new Error(symbol+" "+interval+": pagination cursor did not move forwards");
    cursor=newest+step;
    await sleep(125);
  }
  return {candles:[...byTime.values()].sort((a,b)=>a.time-b.time),pages};
}
function toCsv(rows) {
  return ["timestamp,open,high,low,close,volume",...rows.map(c=>
    [c.time,c.open,c.high,c.low,c.close,c.volume].join(",")
  )].join("\n")+"\n";
}

async function main() {
  const dataDir=process.argv[2];
  if(!dataDir) throw new Error("Usage: node research/price-action-entry/download-lbank.mjs <data-dir> [symbols] [days]");
  const symbols=(process.argv[3]||"BTCUSDT,ETHUSDT,SOLUSDT").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
  const days=Number(process.argv[4]||30);
  if(!Number.isFinite(days)||days<7||days>180) throw new Error("days must be between 7 and 180");
  for(const symbol of symbols) if(!/^[A-Z0-9]+USDT$/.test(symbol)) throw new Error("Invalid linear USDT symbol: "+symbol);
  const endTime=Math.floor(Date.now()/60_000)*60_000;
  const startTime=endTime-days*86_400_000;
  const manifest={source:"LBank public linear kline API",category:"linear",startTime,endTime,days,symbols:[]};
  for(const symbol of symbols) {
    const dir=path.join(dataDir,symbol);
    await mkdir(dir,{recursive:true});
    const tasks=[
      ["15m","mark","15m-signal.csv"],
      ["15m","market","15m.csv"],
      ["1h","mark","1h.csv"],
      ["4h","mark","4h.csv"]
    ];
    const symbolInfo={symbol,series:{}};
    for(const [interval,type,file] of tasks) {
      const result=await downloadSeries(symbol,interval,type,startTime,endTime);
      await writeFile(path.join(dir,file),toCsv(result.candles));
      symbolInfo.series[file]={candles:result.candles.length,pages:result.pages};
      console.log(symbol+" "+file+": "+result.candles.length+" closed candles ("+result.pages+" pages)");
    }
    manifest.symbols.push(symbolInfo);
  }
  const empty=manifest.symbols.flatMap(s=>Object.entries(s.series).filter(([,v])=>v.candles===0).map(([file])=>s.symbol+"/"+file));
  if(empty.length) throw new Error("No usable historical candles downloaded for: "+empty.join(", "));
  await writeFile(path.join(dataDir,"download-manifest.json"),JSON.stringify(manifest,null,2)+"\n");
  console.log("Historical data saved to "+dataDir);
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
