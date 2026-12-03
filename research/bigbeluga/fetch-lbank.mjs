import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const BASE="https://openapi.lbank.com";
const HOUR=60*60*1000;
const DAYS=Number(process.env.DAYS||180);
const LIMIT=1000;
const GAP_MS=Number(process.env.REQUEST_GAP_MS||150);
const OUT="research/bigbeluga/data";
const now=Date.now();
const from=now-DAYS*24*HOUR;

async function post(path,body,attempt=0){
  await sleep(GAP_MS);
  const res=await fetch(BASE+path,{method:"POST",headers:{"content-type":"application/json","ex-timestamp":(BigInt(Date.now())*1000000n).toString()},body:JSON.stringify(body)});
  if(!res.ok){
    if(attempt<5 && (res.status===429||res.status>=500)){await sleep(1000*(attempt+1));return post(path,body,attempt+1);}
    throw new Error("LBank HTTP "+res.status+" for "+path);
  }
  const json=await res.json();
  if(Number(json.code)!==200) throw new Error("LBank response error: "+JSON.stringify(json).slice(0,250));
  return json.data?.list||[];
}

async function main(){
  await mkdir(OUT,{recursive:true});
  const all=await post("/api/v3/market/symbols",{category:"linear"});
  const symbols=all.filter(x=>String(x.quoteCoin||"").toUpperCase()==="USDT" && String(x.status||"").toLowerCase()==="online" && Number(x.state)===1)
    .map(x=>String(x.symbol||"").toUpperCase()).filter(Boolean).sort();
  await writeFile(OUT+"/universe.json",JSON.stringify({source:"LBank linear USDT online instruments",generatedAt:now,days:DAYS,count:symbols.length,symbols},null,2));
  console.log("Active linear USDT instruments:",symbols.length,"(no liquidity/volume filter)");
  let done=0,failed=[];
  for(const symbol of symbols){
    try{
      const byTime=new Map();
      let cursor=now, pages=0;
      while(cursor>from && pages<Math.ceil(DAYS*24/LIMIT)+3){
        const batch=await post("/api/v3/market/kline",{category:"linear",symbol,interval:"1h",limit:LIMIT,startTime:cursor});
        if(!batch.length) break;
        let oldest=Infinity;
        for(const row of batch){
          const t=Number(row.timestamp);
          if(!Number.isFinite(t)||t<from||t+HOUR>now) continue;
          oldest=Math.min(oldest,t);
          byTime.set(t,{time:t,open:Number(row.open),high:Number(row.high),low:Number(row.low),close:Number(row.close),volume:Number(row.qty),turnover:Number(row.amount)});
        }
        pages++;
        if(!Number.isFinite(oldest)||oldest<=from||oldest>=cursor) break;
        cursor=oldest-1;
      }
      const candles=[...byTime.values()].sort((a,b)=>a.time-b.time);
      await writeFile(OUT+"/"+symbol+".json",JSON.stringify(candles));
      done++;
      if(done%25===0||done===symbols.length) console.log("Downloaded",done,"/",symbols.length,"; latest file bars:",candles.length);
    }catch(e){failed.push({symbol,error:String(e.message||e)});console.error("FAILED",symbol,String(e.message||e));}
  }
  await writeFile(OUT+"/download-report.json",JSON.stringify({generatedAt:Date.now(),days:DAYS,requested:symbols.length,downloaded:done,failed},null,2));
  console.log("Finished. Downloaded:",done,"Failed:",failed.length);
  if(failed.length) process.exitCode=2;
}
main().catch(e=>{console.error(e);process.exitCode=1;});
