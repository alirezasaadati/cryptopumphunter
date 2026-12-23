#!/usr/bin/env node
/**
 * Download closed Kraken Futures OHLC candles for isolated Price Action research.
 * Public chart endpoints only; no API keys, account access, or orders.
 *
 * Usage: node research/price-action-entry/download-kraken-futures.mjs <data-dir> [BTCUSDT,ETHUSDT,SOLUSDT] [days]
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const BASE="https://futures.kraken.com/api/charts/v1";
const INTERVALS={"15m":{ms:900_000,resolution:"15m"},"1h":{ms:3_600_000,resolution:"1h"},"4h":{ms:14_400_000,resolution:"4h"}};
const CONTRACTS={BTCUSDT:"PF_XBTUSD",ETHUSDT:"PF_ETHUSD",SOLUSDT:"PF_SOLUSD"};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function requestCandles(tickType,contract,interval,fromSec,toSec) {
  // Kraken Futures chart responses are capped at 2,000 candles.
  // Request smaller, non-overlapping time windows to cover the full range.
  const intervalSec=INTERVALS[interval].ms/1000;
  const pageCandles=1800;
  const all=[];
  let cursor=fromSec,pages=0;
  while(cursor<=toSec) {
    const pageEnd=Math.min(toSec,cursor+pageCandles*intervalSec-1);
    const url=new URL(`${BASE}/${tickType}/${contract}/${INTERVALS[interval].resolution}`);
    url.searchParams.set("from",String(cursor));
    url.searchParams.set("to",String(pageEnd));
    let payload,lastError;
    for(let attempt=0;attempt<4;attempt++) {
      try {
        const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(25_000)});
        const raw=await response.text();
        if(!response.ok) throw new Error("HTTP "+response.status+" "+raw.slice(0,300));
        payload=JSON.parse(raw);
        if(!Array.isArray(payload?.candles??payload?.result?.candles)) throw new Error("Unexpected Kraken chart response: "+raw.slice(0,500));
        break;
      } catch(error) {
        lastError=error;
        if(attempt===3) throw lastError;
        await sleep(600*(attempt+1));
      }
    }
    const rows=payload.candles??payload.result.candles;
    if(!rows.length) throw new Error(`Kraken returned no ${tickType} ${interval} candles for ${contract} page ${pages+1} (${cursor}..${pageEnd})`);
    all.push(...rows);
    pages++;
    const more=payload.more_candles??payload.moreCandles??false;
    console.log(`[Kraken page] ${tickType} ${contract} ${interval}: page=${pages}, rows=${rows.length}, more_candles=${more}`);
    if(pageEnd>=toSec) break;
    cursor=pageEnd+1;
    await sleep(120);
  }
  return {candles:all,moreCandles:false,pages};
}

function normalizeCandles(rows,interval,startTime,endTime,now) {
  const step=INTERVALS[interval].ms, byTime=new Map();
  for(const row of rows) {
    const rawTime=Number(row.time??row.timestamp);
    const time=rawTime<1e12?rawTime*1000:rawTime;
    const open=Number(row.open),high=Number(row.high),low=Number(row.low),close=Number(row.close);
    const volume=Number(row.volume??0);
    if(![time,open,high,low,close,volume].every(Number.isFinite) ||
      time<startTime || time>endTime || time+step>now || open<=0 || low<=0 ||
      high<Math.max(open,close) || low>Math.min(open,close)) continue;
    byTime.set(time,{time,open,high,low,close,volume});
  }
  return [...byTime.values()].sort((a,b)=>a.time-b.time);
}
function toCsv(rows) {
  return ["timestamp,open,high,low,close,volume",...rows.map(c=>
    [c.time,c.open,c.high,c.low,c.close,c.volume].join(",")
  )].join("\n")+"\n";
}
function intersectCandles(a,b) {
  const right=new Map(b.map(c=>[c.time,c]));
  const common=a.filter(c=>right.has(c.time));
  return [common,common.map(c=>right.get(c.time))];
}
async function main() {
  const dataDir=process.argv[2];
  if(!dataDir) throw new Error("Usage: node research/price-action-entry/download-kraken-futures.mjs <data-dir> [symbols] [days]");
  const symbols=(process.argv[3]||"BTCUSDT,ETHUSDT,SOLUSDT").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
  const days=Number(process.argv[4]||30);
  if(!Number.isFinite(days)||days<7||days>180) throw new Error("days must be between 7 and 180");
  for(const symbol of symbols) if(!CONTRACTS[symbol]) throw new Error("Unsupported research symbol "+symbol+"; supported: "+Object.keys(CONTRACTS).join(", "));
  const now=Date.now();
  const endTime=Math.floor(now/INTERVALS["15m"].ms)*INTERVALS["15m"].ms;
  const startTime=endTime-days*86_400_000;
  const manifest={source:"Kraken Futures public charts API",startTime,endTime,days,symbols:[]};
  for(const symbol of symbols) {
    const contract=CONTRACTS[symbol],dir=path.join(dataDir,symbol);
    await mkdir(dir,{recursive:true});
    const mark15raw=await requestCandles("mark",contract,"15m",Math.floor(startTime/1000),Math.floor(endTime/1000));
    const trade15raw=await requestCandles("trade",contract,"15m",Math.floor(startTime/1000),Math.floor(endTime/1000));
    const mark15=normalizeCandles(mark15raw.candles,"15m",startTime,endTime,now);
    const trade15=normalizeCandles(trade15raw.candles,"15m",startTime,endTime,now);
    const [alignedMark15,alignedTrade15]=intersectCandles(mark15,trade15);
    const h1raw=await requestCandles("mark",contract,"1h",Math.floor(startTime/1000),Math.floor(endTime/1000));
    const h4raw=await requestCandles("mark",contract,"4h",Math.floor(startTime/1000),Math.floor(endTime/1000));
    const h1=normalizeCandles(h1raw.candles,"1h",startTime,endTime,now);
    const h4=normalizeCandles(h4raw.candles,"4h",startTime,endTime,now);
    const expected15=days*96,expected1h=days*24,expected4h=days*6;
    const minimums={"15m aligned":Math.floor(expected15*0.70),"1h":Math.floor(expected1h*0.70),"4h":Math.floor(expected4h*0.70)};
    const counts={"15m aligned":alignedMark15.length,"1h":h1.length,"4h":h4.length};
    for(const [name,count] of Object.entries(counts)) {
      console.log(`[Kraken coverage] ${symbol} ${name}: ${count}; expected about ${name==="15m aligned"?expected15:name==="1h"?expected1h:expected4h}`);
      if(count<minimums[name]) throw new Error(`${symbol} ${name}: insufficient historical coverage (${count}; minimum ${minimums[name]})`);
    }
    if(!alignedMark15.length||alignedMark15.length!==alignedTrade15.length) throw new Error(symbol+": mark/trade 15m alignment failed");
    await writeFile(path.join(dir,"15m-signal.csv"),toCsv(alignedMark15));
    await writeFile(path.join(dir,"15m.csv"),toCsv(alignedTrade15));
    await writeFile(path.join(dir,"1h.csv"),toCsv(h1));
    await writeFile(path.join(dir,"4h.csv"),toCsv(h4));
    manifest.symbols.push({symbol,contract,series:{
      "15m-signal.csv":{candles:alignedMark15.length,first:alignedMark15[0].time,last:alignedMark15.at(-1).time},
      "15m.csv":{candles:alignedTrade15.length,first:alignedTrade15[0].time,last:alignedTrade15.at(-1).time},
      "1h.csv":{candles:h1.length,first:h1[0].time,last:h1.at(-1).time},
      "4h.csv":{candles:h4.length,first:h4[0].time,last:h4.at(-1).time}
    }});
    console.log(`${symbol} (${contract}): wrote aligned mark/trade 15m and mark 1h/4h candles`);
    await sleep(150);
  }
  await writeFile(path.join(dataDir,"download-manifest.json"),JSON.stringify(manifest,null,2)+"\n");
  console.log("Kraken historical data saved to "+dataDir);
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
