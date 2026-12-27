import { analyzePriceAction, getBitcoin1HTrend, getBitcoin4HTrend } from "../../src/price-action-engine.js";
import fs from "node:fs";

const DAYS = Number(process.env.DAYS || 30);
const ASSETS = (process.env.SYMBOLS || "DOGE,PEPE,SHIB,ENA,FIL").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
const FEE = Number(process.env.FEE_PER_SIDE || 0.0005);
const SLIPPAGE = Number(process.env.SLIPPAGE_PER_SIDE || 0.0002);
const RISK_CAP = 0.06;
const OUT = "research/kraken_pa_backtest/results";
fs.mkdirSync(OUT,{recursive:true});
const MARKET = {BTC:"PF_XBTUSD",DOGE:"PF_DOGEUSD",PEPE:"PF_PEPEUSD",SHIB:"PF_SHIBUSD",ENA:"PF_ENAUSD",FIL:"PF_FILUSD",FLOKI:"PF_FLOKIUSD",ARB:"PF_ARBUSD",ZIL:"PF_ZILUSD",LTC:"PF_LTCUSD",UNI:"PF_UNIUSD",ONDO:"PF_ONDOUSD",WLD:"PF_WLDUSD"};
let instrumentSet=null;
async function loadInstruments(){const r=await fetch("https://futures.kraken.com/derivatives/api/v3/instruments");if(!r.ok)throw new Error("Kraken instruments HTTP "+r.status);const j=await r.json();instrumentSet=j.instruments||j.result||[];console.log("Kraken listed instruments:",instrumentSet.filter(x=>/DOGE|PEPE|SHIB|ENA|FIL|XBT/i.test(JSON.stringify(x))).map(x=>({symbol:x.symbol,underlying:x.underlying,tradeable:x.tradeable,type:x.type})));}
function resolveSymbol(asset){const expected=MARKET[asset];const match=instrumentSet?.find(x=>x.symbol===expected&&x.tradeable!==false);if(match)return match.symbol;const base=asset==="BTC"?"XBT":asset;const alt=instrumentSet?.find(x=>x.tradeable!==false&&String(x.underlying||x.symbol).toUpperCase().includes(base)&&/USD/i.test(String(x.symbol)));if(alt)return alt.symbol;throw new Error("Kraken Futures instrument not listed/tradeable: "+asset+"; expected "+expected);}
const RES = { "15m":"15m","1h":"1h","4h":"4h" };
const msNow=Date.now(), start=msNow-DAYS*86400000;
function normCandle(c){
  const time=Number(c.time??c.t??c.timestamp);
  return {time,open:Number(c.open??c.o),high:Number(c.high??c.h),low:Number(c.low??c.l),close:Number(c.close??c.c),volume:Number(c.volume??c.v??0)};
}
async function fetchCandles(symbol,resolution,from,to){
 const rows=[],chunkMs=9*86400000;
 for(let cursor=from;cursor<to;cursor+=chunkMs){
  const chunkEnd=Math.min(to,cursor+chunkMs),url=new URL(`https://futures.kraken.com/api/charts/v1/trade/${symbol}/${resolution}`);
  url.searchParams.set("from",String(Math.floor(cursor/1000)));url.searchParams.set("to",String(Math.floor(chunkEnd/1000)));
  const response=await fetch(url,{headers:{"accept":"application/json"},signal:AbortSignal.timeout(60000)});
  if(!response.ok){const body=await response.text();throw new Error(`Kraken HTTP ${response.status} for ${symbol} ${resolution}: ${body.slice(0,600)}`);}
  const json=await response.json(),arr=json.candles??json.data??json.result??[];
  if(!Array.isArray(arr))throw new Error("Unrecognized Kraken candle response: "+JSON.stringify(json).slice(0,300));
  rows.push(...arr.map(normCandle).filter(c=>[c.time,c.open,c.high,c.low,c.close].every(Number.isFinite)&&c.time>0&&c.open>0&&c.low>0&&c.high>=Math.max(c.open,c.close)&&c.low<=Math.min(c.open,c.close)));
 }
 return rows.sort((a,b)=>a.time-b.time).filter((c,i,x)=>i===0||c.time>x[i-1].time);
}
function summary(trades,asset){
 const n=trades.length,w=trades.filter(t=>t.netPct>0),l=trades.filter(t=>t.netPct<=0);
 const gp=w.reduce((s,t)=>s+t.netPct,0),gl=Math.abs(l.reduce((s,t)=>s+t.netPct,0));
 let eq=1,peak=1,dd=0; for(const t of trades){eq*=1+t.netPct/100;peak=Math.max(peak,eq);dd=Math.min(dd,(eq/peak-1)*100);}
 return {asset,trades:n,winRatePct:n?+(w.length/n*100).toFixed(2):0,profitFactor:gl?+(gp/gl).toFixed(3):(gp?999:0),netReturnPct:+((eq-1)*100).toFixed(2),maxDrawdownPct:+dd.toFixed(2),avgNetPct:n?+(trades.reduce((s,t)=>s+t.netPct,0)/n).toFixed(4):0,longs:trades.filter(t=>t.side==="LONG").length,shorts:trades.filter(t=>t.side==="SHORT").length};
}
async function runAsset(asset){
 const symbol=resolveSymbol(asset); if(!symbol)throw new Error("No Kraken Futures symbol mapping for "+asset);
 const warmup=start-45*86400000;
 const [m15,h1,h4,bh1,bh4]=await Promise.all([
 fetchCandles(symbol,"15m",warmup,msNow),fetchCandles(symbol,"1h",warmup,msNow),fetchCandles(symbol,"4h",warmup,msNow),
 fetchCandles(MARKET.BTC,"1h",warmup,msNow),fetchCandles(MARKET.BTC,"4h",warmup,msNow)]);
 const closed15=m15.filter(c=>c.time+900000<=msNow),closed1=h1.filter(c=>c.time+3600000<=msNow),closed4=h4.filter(c=>c.time+14400000<=msNow);
 const trades=[];let pos=null,lastSignalTime=-1;
 for(let i=0;i<closed15.length-1;i++){
  const c=closed15[i],next=closed15[i+1]; if(c.time<start)continue;
  const one=closed1.filter(x=>x.time+3600000<=c.time+900000).slice(-100);
  const four=closed4.filter(x=>x.time+14400000<=c.time+900000).slice(-80);
  const btc1=bh1.filter(x=>x.time+3600000<=c.time+900000).slice(-100);
  const btc4=bh4.filter(x=>x.time+14400000<=c.time+900000).slice(-80);
  if(one.length<40||four.length<30||btc1.length<40||btc4.length<30)continue;
  if(pos){
   const hitSL=pos.side==="LONG"?next.low<=pos.stop:next.high>=pos.stop;
   const hitTP=pos.side==="LONG"?next.high>=pos.target1:next.low<=pos.target1;
   if(hitSL||hitTP){
    const raw=hitSL?pos.stop:pos.target1;
    const exit=raw*(pos.side==="LONG"?1-SLIPPAGE:1+SLIPPAGE);
    const gross=pos.side==="LONG"?(exit-pos.entry)/pos.entry:(pos.entry-exit)/pos.entry;
    const netPct=(gross-2*FEE)*100;
    trades.push({...pos,exitTime:new Date(next.time).toISOString(),exit,result:hitSL?"SL":"TP",grossPct:+(gross*100).toFixed(4),netPct:+netPct.toFixed(4)});
    pos=null;
   }
   continue;
  }
  const analysis=analyzePriceAction({symbol:asset,oneHour:one,fourHour:four,fifteenMin:closed15.slice(0,i+1).slice(-120),livePrice:c.close});
  let signals=analysis.signals||[];
  // Approximate live BTC regime direction gate using current completed BTC structure.
  const btcTrend4=getBitcoin4HTrend(btc4),btcTrend1=getBitcoin1HTrend(btc1);
  const regime=btcTrend4!=="NEUTRAL"?btcTrend4:btcTrend1;
  signals=signals.filter(s=>(s.side==="LONG"&&regime==="BULLISH")||(s.side==="SHORT"&&regime==="BEARISH"));
  if(!signals.length||c.time===lastSignalTime)continue;
  const s=signals[0],entryRaw=next.open,entry=entryRaw*(s.side==="LONG"?1+SLIPPAGE:1-SLIPPAGE);
  const stop=s.stop,target1=s.target1,risk=Math.abs(entry-stop)/entry;
  if(![entry,stop,target1].every(Number.isFinite)||risk<=0||risk>RISK_CAP)continue;
  pos={asset,side:s.side,strategy:s.strategyId,score:s.score,signalTime:new Date(c.time).toISOString(),entryTime:new Date(next.time).toISOString(),entry,stop,target1,riskPct:risk};
  lastSignalTime=c.time;
 }
 if(pos){const last=closed15.at(-1),exit=last.close*(pos.side==="LONG"?1-SLIPPAGE:1+SLIPPAGE),gross=pos.side==="LONG"?(exit-pos.entry)/pos.entry:(pos.entry-exit)/pos.entry;trades.push({...pos,exitTime:new Date(last.time).toISOString(),exit,result:"EOD",grossPct:+(gross*100).toFixed(4),netPct:+((gross-2*FEE)*100).toFixed(4)});}
 return {trades,info:{asset,symbol,candles15m:closed15.length,candles1h:closed1.length,candles4h:closed4.length,tradeCount:trades.length}};
}
const all=[],info=[],errors=[];
try{await loadInstruments();}catch(e){console.error("Instrument lookup failed",String(e));}
for(const asset of ASSETS){try{const r=await runAsset(asset);all.push(...r.trades);info.push(r.info);console.log("DONE",r.info);}catch(e){errors.push({asset,error:String(e)});console.error("FAILED",asset,String(e));}}
const summaries=ASSETS.map(a=>summary(all.filter(t=>t.asset===a),a));
console.log("BACKTEST_SUMMARY",JSON.stringify(summaries));
fs.writeFileSync(OUT+"/summary.csv",["asset,trades,winRatePct,profitFactor,netReturnPct,maxDrawdownPct,avgNetPct,longs,shorts",...summaries.map(s=>Object.values(s).join(","))].join("\n"));
fs.writeFileSync(OUT+"/trades.csv",all.length?Object.keys(all[0]).join(",")+"\n"+all.map(t=>Object.values(t).join(",")).join("\n"):"asset,trades");
fs.writeFileSync(OUT+"/errors.json",JSON.stringify(errors,null,2));
fs.writeFileSync(OUT+"/run_info.json",JSON.stringify({runUtc:new Date().toISOString(),days:DAYS,startUtc:new Date(start).toISOString(),endUtc:new Date(msNow).toISOString(),assets:ASSETS,feePerSide:FEE,slippagePerSide:SLIPPAGE,engine:"src/price-action-engine.js",entry:"next 15m candle open",target:"engine target1 (1.5R)",btcGate:"approximated from closed BTC 4H/1H structure",funding:"not included",data:"Kraken Futures trade candles",symbols:info,errors},null,2));
if(!info.length)process.exit(1);
