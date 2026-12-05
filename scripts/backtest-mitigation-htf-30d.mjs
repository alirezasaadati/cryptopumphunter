import fs from "node:fs/promises";
import path from "node:path";

const BASE="https://futures.kraken.com";
const DAYS=30, LOOKBACK_DAYS=120, TF_MS=4*3600000, HTF_MS=16*3600000;
const EMA_PERIOD=50, PIVOT=2, FEE=0.0005, SLIPPAGE=0.0002, RR=2;
const OUT="artifacts/mitigation-htf-30d";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function getJson(url){
  let last;
  for(let n=1;n<=5;n++){
    try{const r=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(30000)});if(!r.ok)throw new Error("HTTP "+r.status);return await r.json();}
    catch(e){last=e;if(n<5)await sleep(n*1000);}
  }throw last;
}
function arrFromTickers(x){
  if(Array.isArray(x?.tickers))return x.tickers;
  if(Array.isArray(x?.result))return x.result;
  if(Array.isArray(x))return x;
  return [];
}
function vol(t){for(const k of ["vol24h","volume24h","volume"]){const v=Number(t[k]);if(Number.isFinite(v)&&v>0)return v;}return 0;}
function quoteTurnover(t){const v=vol(t),p=Number(t.last||t.markPrice||t.lastPrice||t.price||0);return p>0?v*p:v;}
async function getUniverse(){
  const payload=await getJson(BASE+"/derivatives/api/v3/tickers");
  const tickers=arrFromTickers(payload);
  const active=tickers.filter(t=>String(t.symbol||"").startsWith("PF_")&&vol(t)>0);
  active.sort((a,b)=>quoteTurnover(b)-quoteTurnover(a));
  const btc=active.find(t=>t.symbol==="PF_XBTUSD");
  const chosen=[...(btc?[btc]:[])];
  for(const t of active){if(chosen.length>=10)break;if(!chosen.some(x=>x.symbol===t.symbol))chosen.push(t);}
  if(!chosen.some(x=>x.symbol==="PF_XBTUSD"))throw new Error("PF_XBTUSD missing from Kraken Futures tickers response");
  if(chosen.length<5)throw new Error("Only "+chosen.length+" active PF contracts found; cannot form a meaningful crypto universe");
  return chosen.map(t=>({symbol:t.symbol,vol24h:vol(t),quoteTurnover24h:quoteTurnover(t)}));
}
async function fetchHourly(symbol,fromSec,toSec){
  const url=BASE+"/api/charts/v1/trade/"+encodeURIComponent(symbol)+"/1h?from="+fromSec+"&to="+toSec;
  const p=await getJson(url), candles=Array.isArray(p.candles)?p.candles:[];
  const rows=candles.map(x=>({timestamp:Number(x.time),open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close),volume:Number(x.volume||0)}))
    .filter(x=>[x.timestamp,x.open,x.high,x.low,x.close].every(Number.isFinite))
    .sort((a,b)=>a.timestamp-b.timestamp);
  if(rows.length<1000)throw new Error(symbol+" insufficient hourly candles: "+rows.length);
  return rows;
}
function resample(rows,minutes){
  const span=minutes*60000,m=new Map();
  for(const c of rows){const t=Math.floor(c.timestamp/span)*span;let x=m.get(t);if(!x)m.set(t,x={timestamp:t,open:c.open,high:c.high,low:c.low,close:c.close,volume:0,count:0});x.high=Math.max(x.high,c.high);x.low=Math.min(x.low,c.low);x.close=c.close;x.volume+=c.volume;x.count++;}
  return [...m.values()].sort((a,b)=>a.timestamp-b.timestamp).filter(x=>x.count===minutes/60);
}
function ema(v,n){const k=2/(n+1),out=Array(v.length).fill(null);let e=null;for(let i=0;i<v.length;i++){e=e===null?v[i]:v[i]*k+e*(1-k);if(i>=n-1)out[i]=e;}return out;}
function pivots(c){
  const hi=[],lo=[];
  for(let i=PIVOT;i<c.length-PIVOT;i++){let H=true,L=true;for(let j=i-PIVOT;j<=i+PIVOT;j++){if(j===i)continue;if(c[j].high>=c[i].high)H=false;if(c[j].low<=c[i].low)L=false;}if(H)hi.push({i,p:c[i].high});if(L)lo.push({i,p:c[i].low});}
  return {hi,lo};
}
function htfTrend(c,htf){
  const e=ema(htf.map(x=>x.close),EMA_PERIOD),d=htf.map((x,i)=>e[i]===null?0:(x.close>e[i]?1:x.close<e[i]?-1:0));
  let j=-1;
  return c.map(x=>{while(j+1<htf.length&&htf[j+1].timestamp+HTF_MS<=x.timestamp)j++;return j>=0?d[j]:0;});
}
function runSymbol(symbol,hourly,windowStart,windowEnd){
  const c=resample(hourly,240), htf=resample(hourly,960), trend=htfTrend(c,htf);
  const {hi,lo}=pivots(c), diagnostics={pivotHighs:hi.length,pivotLows:lo.length,events:0,trendBullBars:trend.filter(x=>x===1).length,trendBearBars:trend.filter(x=>x===-1).length,breakFound:0,retestFound:0,entriesFound:0,entryBeforeWindow:0,entryInWindow:0,entryAfterWindow:0,entrySamples:[]}, merged=[...hi.map(x=>({...x,type:"H"})),...lo.map(x=>({...x,type:"L"}))].sort((a,b)=>a.i-b.i);
  const events=[];
  for(let k=0;k+2<merged.length;k++){
    const a=merged[k],b=merged[k+1],d=merged[k+2],known=d.i+PIVOT;
    if(known>=c.length)continue;
    if(a.type==="H"&&b.type==="L"&&d.type==="H"&&d.p<a.p&&trend[a.i]===-1)
      events.push({side:"SHORT",point1:a,point2:d,neck:b.p,known});
    if(a.type==="L"&&b.type==="H"&&d.type==="L"&&d.p>a.p&&trend[a.i]===1)
      events.push({side:"LONG",point1:a,point2:d,neck:b.p,known});
  }
  diagnostics.events=events.length;
  const trades=[];
  for(const ev of events){
    let broken=-1;
    for(let i=ev.known;i<c.length;i++){if(ev.side==="SHORT"?c[i].close<ev.neck:c[i].close>ev.neck){broken=i;break;}}
    if(broken<0)continue; diagnostics.breakFound++;
    let confirm=-1;
    for(let i=broken+1;i<c.length-1;i++){
      const x=c[i],touch=x.low<=ev.neck&&x.high>=ev.neck;
      const directional=ev.side==="SHORT"?(x.close<x.open&&x.close<ev.neck):(x.close>x.open&&x.close>ev.neck);
      if(touch&&directional){confirm=i;break;}
    }
    if(confirm<0)continue; diagnostics.retestFound++;
    const entryIndex=confirm+1, entry=c[entryIndex].open, stop=ev.side==="SHORT"?ev.point1.p:ev.point1.p;
    const risk=ev.side==="SHORT"?stop-entry:entry-stop;if(!(risk>0)){diagnostics.riskInvalid=(diagnostics.riskInvalid||0)+1;if((diagnostics.riskSamples||[]).length<10)(diagnostics.riskSamples||(diagnostics.riskSamples=[])).push({side:ev.side,entry,stop,point1Time:new Date(c[ev.point1.i].timestamp).toISOString()});continue;} diagnostics.riskValid=(diagnostics.riskValid||0)+1;
    const target=ev.side==="SHORT"?entry-RR*risk:entry+RR*risk;
    const entryTime=c[entryIndex].timestamp;
    diagnostics.entriesFound=(diagnostics.entriesFound||0)+1;
    if((diagnostics.entrySamples||[]).length<12)(diagnostics.entrySamples||(diagnostics.entrySamples=[])).push({side:ev.side,point1:new Date(c[ev.point1.i].timestamp).toISOString(),entry:new Date(entryTime).toISOString()});
    if(entryTime<windowStart){diagnostics.entryBeforeWindow=(diagnostics.entryBeforeWindow||0)+1;continue;}
    if(entryTime>=windowEnd){diagnostics.entryAfterWindow=(diagnostics.entryAfterWindow||0)+1;continue;}
    diagnostics.entryInWindow++;
    let exit=null,reason="OPEN";
    for(let j=entryIndex;j<c.length;j++){
      const z=c[j],sl=ev.side==="SHORT"?z.high>=stop:z.low<=stop,tp=ev.side==="SHORT"?z.low<=target:z.high>=target;
      if(sl&&tp){exit=stop;reason="STOP_AND_TARGET_SAME_BAR_STOP_FIRST";break;}
      if(sl){exit=stop;reason="STOP";break;}
      if(tp){exit=target;reason="TP_2R";break;}
    }
    const mark=exit===null?c.at(-1).close:exit;
    const gross=ev.side==="SHORT"?(entry-mark)/risk:(mark-entry)/risk;
    const cost=(entry+mark)*(FEE+SLIPPAGE)/risk;
    trades.push({symbol,side:ev.side,point1Time:new Date(c[ev.point1.i].timestamp).toISOString(),point2Time:new Date(c[ev.point2.i].timestamp).toISOString(),breakTime:new Date(c[broken].timestamp).toISOString(),confirmationTime:new Date(c[confirm].timestamp).toISOString(),entryTime:new Date(entryTime).toISOString(),entry,stopPoint1:stop,target2R:target,exit:exit??"",exitReason:reason,grossR:+gross.toFixed(4),costR:+cost.toFixed(4),netR:+(gross-cost).toFixed(4)});
  }
  return {candles4h:c.length,htfCandles16h:htf.length,diagnostics,trades};
}
function summarize(rows){
  const closed=rows.filter(x=>x.exitReason!=="OPEN"),wins=closed.filter(x=>x.netR>0),losses=closed.filter(x=>x.netR<=0);
  const grossWin=wins.reduce((s,x)=>s+x.netR,0),grossLoss=-losses.reduce((s,x)=>s+x.netR,0);
  const openR=rows.filter(x=>x.exitReason==="OPEN").reduce((s,x)=>s+x.netR,0);
  return {signals:rows.length,closed:closed.length,open:rows.length-closed.length,wins:wins.length,losses:losses.length,winRatePct:closed.length?+(100*wins.length/closed.length).toFixed(2):null,realizedNetR:+closed.reduce((s,x)=>s+x.netR,0).toFixed(2),openUnrealizedNetR:+openR.toFixed(2),netRIncludingOpen:+(openR+closed.reduce((s,x)=>s+x.netR,0)).toFixed(2),profitFactor:grossLoss?+(grossWin/grossLoss).toFixed(3):null};
}
await fs.mkdir(OUT,{recursive:true});
const end=Date.now(),windowStart=end-DAYS*86400000,fetchStart=end-LOOKBACK_DAYS*86400000;
const universe=await getUniverse();
console.log("Dynamic top-volume Kraken Futures PF universe (BTC included): "+JSON.stringify(universe));
const all=[],perSymbol=[],failures=[];
for(const item of universe){
  try{
    const rows=await fetchHourly(item.symbol,Math.floor(fetchStart/1000),Math.floor(end/1000));
    const result=runSymbol(item.symbol,rows,windowStart,end);
    all.push(...result.trades);
    perSymbol.push({symbol:item.symbol,vol24h:item.vol24h,hourlyCandles:rows.length,...summarize(result.trades),candles4h:result.candles4h,htfCandles16h:result.htfCandles16h,diagnostics:result.diagnostics});
    console.log(item.symbol+": "+result.trades.length+" signals from "+rows.length+" hourly candles; diagnostics="+JSON.stringify(result.diagnostics));
  }catch(e){failures.push({symbol:item.symbol,error:String(e.message||e)});console.error("FAILED "+item.symbol+": "+String(e.message||e));}
  await sleep(250);
}
const crypto=all.filter(x=>x.symbol!=="PF_XBTUSD"),btc=all.filter(x=>x.symbol==="PF_XBTUSD");
const report={source:"Kraken Futures public Charts API, trade-price candles",window:{start:new Date(windowStart).toISOString(),end:new Date(end).toISOString(),days:DAYS},universe,assumptions:{entryTimeframe:"4h",trendFilter:"16h HTF EMA50; only fully closed HTF candles",pivot:"2-left/2-right confirmed pivots",pattern:"H-L-lower-H short / L-H-higher-L long",break:"4h close beyond intervening swing",retest:"touch neckline then directional candle close",entry:"next 4h candle open",stop:"behind point 1",target:"2R",sameBar:"stop first",feePerSide:FEE,slippagePerSide:SLIPPAGE,signalsCountedBy:"entry timestamp within last 30 days",overlap:"signals can overlap; no portfolio position cap"},perSymbol,btcSummary:summarize(btc),altcoinSummary:summarize(crypto),allCryptoSummary:summarize(all),failures,trades:all};
const csv=(rows)=>{if(!rows.length)return "";const cols=Object.keys(rows[0]);return [cols.join(","),...rows.map(r=>cols.map(k=>JSON.stringify(r[k]??"")).join(","))].join("\n")+"\n";};
await fs.writeFile(path.join(OUT,"trades.csv"),csv(all));
await fs.writeFile(path.join(OUT,"per-symbol-summary.csv"),csv(perSymbol));
await fs.writeFile(path.join(OUT,"report.json"),JSON.stringify(report,null,2));
const md=["# 30-day Kraken Futures HTF / Point-1 Backtest","",`Window: ${report.window.start} to ${report.window.end}`,"","## Aggregate", "", "| Group | Signals | Closed | Open | Wins | Losses | Win rate | Realized Net R | Open R | PF |","|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"];
for(const [name,s] of [["BTC",report.btcSummary],["Altcoins",report.altcoinSummary],["All crypto",report.allCryptoSummary]])md.push(`| ${name} | ${s.signals} | ${s.closed} | ${s.open} | ${s.wins} | ${s.losses} | ${s.winRatePct??"n/a"}% | ${s.realizedNetR} | ${s.openUnrealizedNetR} | ${s.profitFactor??"n/a"} |`);
md.push("","## Per contract","","| Contract | Signals | Closed | Open | Win rate | Realized Net R | Open R | PF |","|---|---:|---:|---:|---:|---:|---:|---:|");
for(const s of perSymbol)md.push(`| ${s.symbol} | ${s.signals} | ${s.closed} | ${s.open} | ${s.winRatePct??"n/a"}% | ${s.realizedNetR} | ${s.openUnrealizedNetR} | ${s.profitFactor??"n/a"} |`);
md.push("","## Assumptions","","4h execution candles; 16h HTF EMA50; fully closed HTF candles only; entry next candle open after neckline retest and directional confirmation; stop behind point 1; 2R target; stop-first on same-bar conflict; 0.05% fee and 0.02% slippage per side. Signals counted by entry time in the last 30 days. Dynamic top 10 PF contracts by reported 24h volume, with BTC included. Signals may overlap; no portfolio position cap.","","## Data failures","");
for(const f of failures)md.push(`- ${f.symbol}: ${f.error}`);
await fs.writeFile(path.join(OUT,"report.md"),md.join("\n")+"\n");
console.log("FINAL "+JSON.stringify({window:report.window,universe:universe.map(x=>x.symbol),perSymbol,btcSummary:report.btcSummary,altcoinSummary:report.altcoinSummary,failures},null,2));
