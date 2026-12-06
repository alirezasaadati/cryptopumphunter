import { writeFile } from "node:fs/promises";
import { analyzeCisd } from "../src/cisd-engine.js";

const SYMBOLS = ["BTCUSDT","HYPEUSDT","ZECUSDT","SOXLUSDT","ETHUSDT","EVAAUSDT","KORUUSDT","SOXSUSDT","SKHYNIXUSDT","NVDAUSDT"];
const END = Date.now();
const START = END - 30*24*60*60*1000;
const FEE_PER_SIDE = 0.0006;
const SLIPPAGE_PER_SIDE = 0.0002;
const MAX_HOLD_BARS = 48;
const BASE = "https://openapi.lbank.com/api/v3/market/kline";

async function fetchKlines(symbol, interval, intervalMs) {
  const all=[];
  let cursor=END, previousOldest=Infinity;
  for(let page=0;page<6 && cursor>START;page++) {
    const response=await fetch(BASE,{method:"POST",headers:{"content-type":"application/json","accept":"application/json","ex-timestamp":(BigInt(Date.now())*1000000n).toString()},
      // LBank documents startTime-only requests as a backward window of up to 1,000 candles.
      body:JSON.stringify({category:"linear",symbol,interval,type:"mark",startTime:cursor,limit:1000})});
    if(!response.ok) throw new Error(`${symbol} ${interval}: HTTP ${response.status}`);
    const json=await response.json();
    if(Number(json.code)!==200 || !Array.isArray(json.data?.list))
      throw new Error(`${symbol} ${interval}: API error ${JSON.stringify(json).slice(0,250)}`);
    const pageRows=json.data.list.map(k=>{
      let time=Number(k.timestamp ?? k.time);
      if(time>0 && time<1e12) time*=1000;
      return {time,open:Number(k.open),high:Number(k.high),low:Number(k.low),close:Number(k.close),volume:Number(k.qty||k.amount||0)};
    }).filter(c=>Number.isFinite(c.time)&&c.time>0);
    if(!pageRows.length) break;
    all.push(...pageRows);
    const oldest=Math.min(...pageRows.map(c=>c.time));
    if(oldest>=previousOldest || oldest<=0) break;
    previousOldest=oldest;
    cursor=oldest-1;
    if(pageRows.length<900) break;
    await new Promise(resolve=>setTimeout(resolve,130));
  }
  const unique=new Map(all.map(c=>[c.time,c]));
  return [...unique.values()].filter(c=>c.time>=START&&c.time<END).sort((a,b)=>a.time-b.time);
}
function simulate(signal, candles, entryIndex) {
  const side=signal.side, entryRaw=candles[entryIndex].open;
  const entry=side==="LONG"?entryRaw*(1+SLIPPAGE_PER_SIDE):entryRaw*(1-SLIPPAGE_PER_SIDE);
  const stop=signal.stop, target=signal.target1;
  const risk=side==="LONG"?entry-stop:stop-entry;
  if(!(risk>0)) return null;
  const end=Math.min(candles.length-1,entryIndex+MAX_HOLD_BARS);
  for(let i=entryIndex;i<=end;i++){
    const c=candles[i], stopHit=side==="LONG"?c.low<=stop:c.high>=stop, targetHit=side==="LONG"?c.high>=target:c.low<=target;
    if(stopHit) {
      const exit=side==="LONG"?stop*(1-SLIPPAGE_PER_SIDE):stop*(1+SLIPPAGE_PER_SIDE);
      const pnl=side==="LONG"?(exit-entry)/entry:(entry-exit)/entry;
      return {outcome:"loss",r:-1,netPct:pnl-2*FEE_PER_SIDE,entryTime:candles[entryIndex].time,exitTime:c.time};
    }
    if(targetHit) {
      const exit=side==="LONG"?target*(1-SLIPPAGE_PER_SIDE):target*(1+SLIPPAGE_PER_SIDE);
      const pnl=side==="LONG"?(exit-entry)/entry:(entry-exit)/entry;
      return {outcome:"win",r:Math.abs(exit-entry)/risk,netPct:pnl-2*FEE_PER_SIDE,entryTime:candles[entryIndex].time,exitTime:c.time};
    }
  }
  const c=candles[end], raw=c.close, exit=side==="LONG"?raw*(1-SLIPPAGE_PER_SIDE):raw*(1+SLIPPAGE_PER_SIDE);
  const pnl=side==="LONG"?(exit-entry)/entry:(entry-exit)/entry;
  return {outcome:"timeout",r:(side==="LONG"?(exit-entry):(entry-exit))/risk,netPct:pnl-2*FEE_PER_SIDE,entryTime:candles[entryIndex].time,exitTime:c.time};
}
async function runSymbol(symbol) {
  const [m15,h1]=await Promise.all([fetchKlines(symbol,"15m",900000),fetchKlines(symbol,"1h",3600000)]);
  const min15=Math.floor((END-START)/900000)*0.85, min1h=Math.floor((END-START)/3600000)*0.85;
  if(m15.length<min15||h1.length<min1h) return {symbol,dataError:"Insufficient history",candles15m:m15.length,candles1h:h1.length,expected15m:min15,expected1h:min1h,trades:[]};
  const trades=[],seen=new Set(); let evaluated=0,rejected={},activeUntil=0;
  for(let i=40;i<m15.length-1;i++){
    const evalTime=m15[i].time+900000, closed15=m15.slice(0,i+1), closed1h=h1.filter(c=>c.time+3600000<=evalTime);
    if(closed1h.length<30)continue;
    evaluated++;
    const entryTime=m15[i+1].time;
    if(entryTime<=activeUntil)continue;
    const result=analyzeCisd({symbol,oneHour:closed1h,fifteenMin:closed15,livePrice:m15[i+1].open}),sig=result.signals?.[0];
    if(!sig){const key=result.diagnostics?.status||"rejected";rejected[key]=(rejected[key]||0)+1;continue;}
    const key=`${sig.side}:${sig.setupTime}`; if(seen.has(key))continue; seen.add(key);
    const trade=simulate(sig,m15,i+1);
    if(trade){trades.push({symbol,side:sig.side,score:sig.score,...trade});activeUntil=trade.exitTime;}
  }
  return {symbol,candles15m:m15.length,candles1h:h1.length,evaluated,rejected,trades};
}
const results=[];
for(const symbol of SYMBOLS){try{results.push(await runSymbol(symbol));}catch(error){results.push({symbol,dataError:String(error?.message||error),trades:[]});}}
const trades=results.flatMap(x=>x.trades||[]).sort((a,b)=>a.entryTime-b.entryTime);
const wins=trades.filter(x=>x.outcome==="win").length,losses=trades.filter(x=>x.outcome==="loss").length;
const grossWin=trades.filter(x=>x.netPct>0).reduce((a,x)=>a+x.netPct,0),grossLoss=Math.abs(trades.filter(x=>x.netPct<0).reduce((a,x)=>a+x.netPct,0));
let equity=1,peak=1,maxDrawdown=0; for(const t of trades){equity*=1+t.netPct;peak=Math.max(peak,equity);maxDrawdown=Math.max(maxDrawdown,(peak-equity)/peak);}
const netPct=trades.reduce((a,x)=>a+x.netPct,0);
const report={period:{start:new Date(START).toISOString(),end:new Date(END).toISOString(),days:30},universe:SYMBOLS,
 assumptions:{feePerSidePct:FEE_PER_SIDE*100,slippagePerSidePct:SLIPPAGE_PER_SIDE*100,target:"TP1 (2R)",maxHoldHours:12,
 sameCandleStopAndTarget:"stop first",entry:"next 15m open",candlePrice:"LBank linear mark-price candles",
 positionOverlap:"one open trade per symbol; next entry after prior exit",universeBias:"current top-10 universe proxy; not historically reconstituted"},
 summary:{symbols:results.length,dataErrors:results.filter(x=>x.dataError).length,trades:trades.length,wins,losses,
 timeouts:trades.filter(x=>x.outcome==="timeout").length,winRate:trades.length?wins/trades.length:0,
 profitFactor:grossLoss?grossWin/grossLoss:null,netReturnPct:(equity-1)*100,maxDrawdownPct:maxDrawdown*100,
 averageNetTradePct:trades.length?netPct/trades.length*100:0},
 bySymbol:results.map(x=>({symbol:x.symbol,candles15m:x.candles15m,candles1h:x.candles1h,expected15m:x.expected15m,expected1h:x.expected1h,
 evaluated:x.evaluated,dataError:x.dataError,rejected:x.rejected,trades:(x.trades||[]).length,
 wins:(x.trades||[]).filter(t=>t.outcome==="win").length,netPct:(x.trades||[]).reduce((a,t)=>a+t.netPct,0)*100})),trades};
await writeFile("cisd-30d-backtest-report.json",JSON.stringify(report,null,2));
console.log(JSON.stringify({period:report.period,assumptions:report.assumptions,summary:report.summary,bySymbol:report.bySymbol},null,2));
