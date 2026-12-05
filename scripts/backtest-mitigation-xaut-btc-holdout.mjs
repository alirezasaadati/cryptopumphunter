import fs from "node:fs/promises";
import path from "node:path";

const INPUT="data/market-data";
const HOLDOUT_DAYS=365;
const OUT="artifacts/mitigation-backtest";
const SYMBOLS=["XAUTUSDT","BTCUSDT"];
const TIMEFRAMES=[5,15,30,60,240];
const FEE=Number(process.env.FEE_PER_SIDE||0.0005);
const SLIPPAGE=Number(process.env.SLIPPAGE_PER_SIDE||0.0002);
const PIVOT=2;
const EMA_PERIOD=50;

function parseCsv(s){
 const lines=s.trim().split(/\r?\n/), head=lines.shift().split(",");
 return lines.map(line=>{const a=line.split(","),o={};head.forEach((k,i)=>o[k]=a[i]);return {timestamp:Number(o.timestamp),open:Number(o.open),high:Number(o.high),low:Number(o.low),close:Number(o.close),volume:Number(o.volume||0)};}).filter(x=>[x.timestamp,x.open,x.high,x.low,x.close].every(Number.isFinite));
}
function resample(rows,mins){
 const ms=mins*60000, out=new Map();
 for(const c of rows){const t=Math.floor(c.timestamp/ms)*ms;let x=out.get(t);if(!x)out.set(t,x={timestamp:t,open:c.open,high:c.high,low:c.low,close:c.close,volume:0,count:0});x.high=Math.max(x.high,c.high);x.low=Math.min(x.low,c.low);x.close=c.close;x.volume+=c.volume;x.count++;}
 return [...out.values()].sort((a,b)=>a.timestamp-b.timestamp).filter(x=>x.count===mins/5);
}
function ema(values,n){const k=2/(n+1),out=Array(values.length).fill(null);let v=null;for(let i=0;i<values.length;i++){v=v===null?values[i]:values[i]*k+v*(1-k);if(i>=n-1)out[i]=v;}return out;}
function pivots(c){
 const hi=[],lo=[];
 for(let i=PIVOT;i<c.length-PIVOT;i++){
  let isH=true,isL=true;
  for(let j=i-PIVOT;j<=i+PIVOT;j++){if(j===i)continue;if(c[j].high>=c[i].high)isH=false;if(c[j].low<=c[i].low)isL=false;}
  if(isH)hi.push({i,p:c[i].high,t:c[i].timestamp});
  if(isL)lo.push({i,p:c[i].low,t:c[i].timestamp});
 }
 return {hi,lo};
}
function trendSeries(c,method,htf,htfMinutes){
 const e=ema(c.map(x=>x.close),EMA_PERIOD);
 if(method==="EMA") return c.map((x,i)=>e[i]===null?0:(x.close>e[i]?1:x.close<e[i]?-1:0));
 if(method==="STRUCTURE"){
  const {hi,lo}=pivots(c),out=Array(c.length).fill(0);
  const h=hi.map(x=>({...x,knownAt:x.i+PIVOT})),l=lo.map(x=>({...x,knownAt:x.i+PIVOT}));
  let ih=0,il=0,lastH=[],lastL=[];
  for(let i=0;i<c.length;i++){
   while(ih<h.length&&h[ih].knownAt<=i){lastH.push(h[ih++].p);if(lastH.length>2)lastH.shift();}
   while(il<l.length&&l[il].knownAt<=i){lastL.push(l[il++].p);if(lastL.length>2)lastL.shift();}
   if(lastH.length===2&&lastL.length===2){const hh=lastH[1]>lastH[0],hl=lastL[1]>lastL[0],lh=lastH[1]<lastH[0],ll=lastL[1]<lastL[0];out[i]=hh&&hl?1:lh&&ll?-1:0;}
  }return out;
 }
 if(method==="HTF"){
  const he=ema(htf.map(x=>x.close),EMA_PERIOD), dirs=htf.map((x,i)=>he[i]===null?0:(x.close>he[i]?1:x.close<he[i]?-1:0));
  let j=-1;return c.map(x=>{while(j+1<htf.length&&htf[j+1].timestamp+htfMinutes*60000<=x.timestamp)j++;return j>=0?(dirs[j]||0):0;});
 }
}
function simulate(c,tf,symbol,method,trend){
 const {hi,lo}=pivots(c), trades=[];
 const merged=[...hi.map(x=>({...x,type:"H"})),...lo.map(x=>({...x,type:"L"}))].sort((a,b)=>a.i-b.i);
 const events=[];
 for(let k=0;k+2<merged.length;k++){
  const a=merged[k],b=merged[k+1],d=merged[k+2];
  const confirmAt=d.i+PIVOT;if(confirmAt>=c.length)continue;
  if(a.type==="H"&&b.type==="L"&&d.type==="H"&&d.p<a.p&&trend[a.i]===-1){
   events.push({side:"SHORT",h1:a,l:b,h2:d,level:b.p,from:confirmAt,id:"S:"+a.i+":"+b.i+":"+d.i});
  }
  if(a.type==="L"&&b.type==="H"&&d.type==="L"&&d.p>a.p&&trend[a.i]===1){
   events.push({side:"LONG",l1:a,h:b,l2:d,level:b.p,from:confirmAt,id:"L:"+a.i+":"+b.i+":"+d.i});
  }
 }
 events.sort((a,b)=>a.from-b.from);
 for(const ev of events){
  let broken=-1;
  for(let i=ev.from;i<c.length;i++){
   if(ev.side==="SHORT"&&c[i].close<ev.level){broken=i;break;}
   if(ev.side==="LONG"&&c[i].close>ev.level){broken=i;break;}
  }
  if(broken<0)continue;
  let entrySignal=-1;
  for(let i=broken+1;i<c.length-1;i++){
   const x=c[i],touch=ev.side==="SHORT"?(x.high>=ev.level&&x.low<=ev.level):(x.low<=ev.level&&x.high>=ev.level);
   const confirm=ev.side==="SHORT"?(x.close<x.open&&x.close<ev.level):(x.close>x.open&&x.close>ev.level);
   if(touch&&confirm){entrySignal=i;break;}
  }
  if(entrySignal<0)continue;
  const entryIndex=entrySignal+1,entry=c[entryIndex].open;
  // Compare both permitted structural stop placements: behind first or second swing.
  const stops=ev.side==="SHORT"?[{name:"STOP_1",price:ev.h1.p},{name:"STOP_2",price:ev.h2.p}]:[{name:"STOP_1",price:ev.l1.p},{name:"STOP_2",price:ev.l2.p}];
  for(const st of stops){
   const risk=ev.side==="SHORT"?st.price-entry:entry-st.price;if(!(risk>0))continue;
   const target=ev.side==="SHORT"?entry-2*risk:entry+2*risk;
   let exit=null,reason="OPEN";
   for(let j=entryIndex;j<c.length;j++){
    const z=c[j],sl=ev.side==="SHORT"?z.high>=st.price:z.low<=st.price,tp=ev.side==="SHORT"?z.low<=target:z.high>=target;
    if(sl&&tp){exit=st.price;reason="STOP_AND_TARGET_SAME_BAR_STOP_FIRST";break;}
    if(sl){exit=st.price;reason="STOP";break;}
    if(tp){exit=target;reason="TP_2R";break;}
   }
   if(exit===null){exit=c.at(-1).close;reason="END_OF_DATA";}
   const gross=ev.side==="SHORT"?(entry-exit)/risk:(exit-entry)/risk;
   const cost=(entry+exit)*(FEE+SLIPPAGE)/risk;
   const net=gross-cost;
   trades.push({symbol,timeframe:tf,trendMethod:method,side:ev.side,stopModel:st.name,patternTime:new Date(c[ev.from].timestamp).toISOString(),breakTime:new Date(c[broken].timestamp).toISOString(),entrySignalTime:new Date(c[entrySignal].timestamp).toISOString(),entryTime:new Date(c[entryIndex].timestamp).toISOString(),entry,stop:st.price,target2R:target,exit,exitReason:reason,grossR:gross,costR:cost,netR:net,win:net>0});
  }
 }
 return trades;
}
function summarize(rows,keys){
 const groups=new Map();for(const r of rows){const k=keys.map(x=>r[x]).join("|");if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
 return [...groups.entries()].map(([key,a])=>{const wins=a.filter(x=>x.netR>0),gp=a.filter(x=>x.netR>0).reduce((s,x)=>s+x.netR,0),gl=-a.filter(x=>x.netR<=0).reduce((s,x)=>s+x.netR,0);let eq=0,peak=0,dd=0;for(const x of a){eq+=x.netR;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq);}const obj={};keys.forEach((x,i)=>obj[x]=key.split("|")[i]);return {...obj,trades:a.length,wins:wins.length,winRatePct:+(100*wins.length/a.length).toFixed(2),netR:+a.reduce((s,x)=>s+x.netR,0).toFixed(2),profitFactor:gl?+(gp/gl).toFixed(3):null,maxDrawdownR:+dd.toFixed(2)};});
}
await fs.mkdir(OUT,{recursive:true});
const all=[];
for(const symbol of SYMBOLS){
 const rawAll=parseCsv(await fs.readFile(path.join(INPUT,symbol.toLowerCase()+"-5m.csv"),"utf8"));
 const cutoff=rawAll.at(-1).timestamp-HOLDOUT_DAYS*86400000;
 const raw=rawAll.filter(x=>x.timestamp<cutoff);
 console.log(symbol+" holdout "+new Date(raw[0]?.timestamp||0).toISOString()+" .. "+new Date(raw.at(-1)?.timestamp||0).toISOString()+"; excluded recent period from selection window");
 for(const tf of TIMEFRAMES){
  const candles=tf===5?raw:resample(raw,tf);if(candles.length<EMA_PERIOD+100)continue;
  const higher=tf===240?candles:resample(raw,Math.min(tf*4,1440));
  for(const method of ["EMA","STRUCTURE","HTF"]){
   const tr=trendSeries(candles,method,higher,Math.min(tf*4,1440));
   all.push(...simulate(candles,tf,symbol,method,tr));
  }
 }
}
const summary=summarize(all,["symbol","timeframe","trendMethod","stopModel"]);
const csv=(rows)=>{if(!rows.length)return "";const cols=Object.keys(rows[0]);return [cols.join(","),...rows.map(r=>cols.map(k=>JSON.stringify(r[k]??"")).join(","))].join("\n")+"\n";};
await fs.writeFile(path.join(OUT,"trades.csv"),csv(all));
await fs.writeFile(path.join(OUT,"summary.csv"),csv(summary));
await fs.writeFile(path.join(OUT,"report.json"),JSON.stringify({assumptions:{timeframes:TIMEFRAMES,trendMethods:["EMA","STRUCTURE","HTF"],emaPeriod:EMA_PERIOD,pivotLeftRight:PIVOT,entry:"next candle open after retest-touch plus directional confirmation candle close",stopModels:["behind swing 1","behind swing 2"],target:"2R",sameBarRule:"stop first",feePerSide:FEE,slippagePerSide:SLIPPAGE},symbols:SYMBOLS,holdout:{days:HOLDOUT_DAYS,rule:"oldest 365 days from 730-day archive; most recent 365 days excluded"},summary},null,2));
const md=["# Mitigation Block / Failed Double-Tap — Independent Historical Holdout","", "Markets: XAUTUSDT and BTCUSDT. Each market is reported separately. Holdout is the older 365-day segment of a freshly fetched 730-day archive; the recent 365-day segment is excluded.","","Rules: first swing touch, second failed swing (lower high for short / higher low for long), break of intervening neckline, retest of exact broken level, directional confirmation candle close, entry at next candle open, 2R target.","","Mechanical assumptions: confirmed 2-left/2-right pivots; EMA50 for EMA and HTF EMA methods; HTF uses 4x chart timeframe; structure trend requires last two pivot highs and lows to form HH+HL or LH+LL; both swing-1 and swing-2 stop placements are reported separately; if stop and target touch in one candle, stop wins; 0.05% fee and 0.02% slippage per side by default. These are test definitions, not user-specified strategy rules.","","Important: trades are signal-level and may overlap; summary drawdown is sequential per group, not portfolio-level equity. No leverage or fixed-margin model is applied.","","## XAUTUSDT","","| TF | Trend | Stop | Trades | Win% | Net R | PF | Max DD R |","|---:|---|---|---:|---:|---:|---:|---:|"];
for(const r of summary.filter(x=>x.symbol==="XAUTUSDT"))md.push(`| ${r.timeframe}m | ${r.trendMethod} | ${r.stopModel} | ${r.trades} | ${r.winRatePct}% | ${r.netR} | ${r.profitFactor} | ${r.maxDrawdownR} |`);
md.push("","## BTCUSDT","","| TF | Trend | Stop | Trades | Win% | Net R | PF | Max DD R |","|---:|---|---|---:|---:|---:|---:|---:|");
for(const r of summary.filter(x=>x.symbol==="BTCUSDT"))md.push(`| ${r.timeframe}m | ${r.trendMethod} | ${r.stopModel} | ${r.trades} | ${r.winRatePct}% | ${r.netR} | ${r.profitFactor} | ${r.maxDrawdownR} |`);
await fs.writeFile(path.join(OUT,"report.md"),md.join("\n")+"\n");
console.log("trades="+all.length+" groups="+summary.length);
