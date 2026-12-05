import { mkdir, readFile, writeFile } from "node:fs/promises";

const DAY = 86400_000;
const INTERVAL = "5m";
const BAR_MS = 300_000;
const END = Date.now();
const START = END - 365 * DAY;
const FEE = Number(process.env.FEE_PER_SIDE ?? 0.0005);
const SLIPPAGE = Number(process.env.SLIPPAGE_PER_SIDE ?? 0.0002);
const SYMBOLS = ["BTCUSDT","ETHUSDT","SOLUSDT","XRPUSDT","DOGEUSDT","BNBUSDT","ADAUSDT","LINKUSDT","LTCUSDT"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJson(url) {
  for (let n=0;n<7;n++) {
    const r=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(30000)});
    if(r.status===429 || r.status>=500){await sleep(1000*(n+1));continue;}
    if(!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0,200)}`);
    return r.json();
  }
  throw new Error("API retries exhausted: "+url);
}

async function loadBinance(symbol) {
  const rows=[]; let cursor=START, calls=0;
  while(cursor<END){
    const url=new URL("https://api.binance.com/api/v3/klines");
    url.searchParams.set("symbol",symbol);url.searchParams.set("interval",INTERVAL);
    url.searchParams.set("startTime",String(cursor));url.searchParams.set("endTime",String(END));
    url.searchParams.set("limit","1000");
    const batch=await fetchJson(url); calls++;
    if(!Array.isArray(batch)) throw new Error(`Unexpected Binance response for ${symbol}`);
    if(!batch.length) break;
    for(const k of batch) rows.push({time:+k[0],open:+k[1],high:+k[2],low:+k[3],close:+k[4],volume:+k[5]});
    const next=+batch[batch.length-1][0]+BAR_MS;
    if(next<=cursor) break;
    cursor=next;
    if(calls%25===0) console.log(`${symbol}: ${rows.length} candles / ${calls} requests`);
    await sleep(110);
  }
  const map=new Map(rows.filter(x=>x.time>=START&&x.time<END).map(x=>[x.time,x]));
  const out=[...map.values()].sort((a,b)=>a.time-b.time);
  if(out.length<10000) throw new Error(`Insufficient ${symbol} candles: ${out.length}`);
  return {symbol,exchange:"Binance Spot",candles:out,requests:calls};
}

async function loadXaut() {
  const {execFileSync}=await import("node:child_process");
  execFileSync("unzip",["-o","data/lbank-xaut.zip","-d","data/xaut"],{stdio:"inherit"});
  const {readdir}=await import("node:fs/promises");
  async function findCsv(dir){
    for(const ent of await readdir(dir,{withFileTypes:true})){
      const p=dir+"/"+ent.name;
      if(ent.isDirectory()){const x=await findCsv(p);if(x)return x;}
      else if(ent.name.toLowerCase().endsWith(".csv")) return p;
    }
    return null;
  }
  const path=await findCsv("data/xaut");
  if(!path) throw new Error("XAUT artifact contains no CSV");
  const raw=(await readFile(path,"utf8")).trim().split(/\r?\n/);
  const head=raw.shift().split(",").map(x=>x.trim().toLowerCase());
  const idx=(names)=>head.findIndex(x=>names.includes(x));
  const ti=idx(["timestamp","time","ts","open_time","opentime","date"]);
  const oi=idx(["open","o"]),hi=idx(["high","h"]),li=idx(["low","l"]),ci=idx(["close","c"]),vi=idx(["volume","vol","v"]);
  if([ti,oi,hi,li,ci].some(x=>x<0)) throw new Error("Unrecognized XAUT CSV header: "+head.join(","));
  const candles=[];
  for(const line of raw){const a=line.split(",");let t=Number(a[ti]);if(t<1e12)t*=1000;
    const c={time:t,open:+a[oi],high:+a[hi],low:+a[li],close:+a[ci],volume:vi>=0?+a[vi]:0};
    if(c.time>=START&&c.time<END&&[c.open,c.high,c.low,c.close].every(Number.isFinite)&&c.low>0&&c.high>=c.low)candles.push(c);
  }
  candles.sort((a,b)=>a.time-b.time);
  if(candles.length<10000) throw new Error("Insufficient XAUT candles: "+candles.length);
  return {symbol:"XAUTUSDT",exchange:"LBank Spot",candles,requests:0};
}

function ema(values,period){const k=2/(period+1),out=Array(values.length).fill(null);let v=null;
  for(let i=0;i<values.length;i++){v=v===null?values[i]:values[i]*k+v*(1-k);out[i]=v;}return out;}
function pivots(c,left=3,right=3){
  const out=[];
  for(let i=left;i<c.length-right;i++){
    let hi=true,lo=true;
    for(let j=i-left;j<=i+right;j++){if(j===i)continue;if(c[j].high>=c[i].high)hi=false;if(c[j].low<=c[i].low)lo=false;}
    if(hi)out.push({i,type:"H",price:c[i].high,confirmed:i+right});
    if(lo)out.push({i,type:"L",price:c[i].low,confirmed:i+right});
  }
  return out.sort((a,b)=>a.confirmed-b.confirmed);
}
function lastImpulse(ps,dir,at){
  const valid=ps.filter(p=>p.confirmed<=at);
  if(dir==="SHORT"){
    for(let j=valid.length-1;j>=1;j--){const b=valid[j],a=valid[j-1];
      if(a.type==="H"&&b.type==="L"&&b.i>a.i&&b.price<a.price)return {high:a.price,low:b.price,from:a.i,to:b.i,confirmed:b.confirmed};}
  } else {
    for(let j=valid.length-1;j>=1;j--){const b=valid[j],a=valid[j-1];
      if(a.type==="L"&&b.type==="H"&&b.i>a.i&&b.price>a.price)return {low:a.price,high:b.price,from:a.i,to:b.i,confirmed:b.confirmed};}
  }
  return null;
}
function evaluate(symbolData){
  const {candles:c,symbol,exchange}=symbolData;
  const e=ema(c.map(x=>x.close),8), ps=pivots(c,3,3);
  const trades=[], signalLog=[];
  let activeImpulse={LONG:null,SHORT:null}, lastSignal=-1;
  for(let i=30;i<c.length-2;i++){
    const b=c[i],prev=c[i-1];
    const trendUp=b.close>e[i]&&e[i]>e[i-3],trendDown=b.close<e[i]&&e[i]<e[i-3];
    const dir=trendUp?"LONG":trendDown?"SHORT":null;
    if(!dir)continue;
    const imp=lastImpulse(ps,dir,i);
    if(!imp)continue;
    const key=dir+":"+imp.from+":"+imp.to;
    if(activeImpulse[dir]===key)continue;
    const range=imp.high-imp.low;if(!(range>0))continue;
    let z382,z50,z618,tp1,tp2,zoneLow,zoneHigh;
    if(dir==="SHORT"){
      z382=imp.low+range*.382;z50=imp.low+range*.5;z618=imp.low+range*.618;
      zoneLow=z382;zoneHigh=z618;tp1=imp.low-range*.5;tp2=imp.low-range;
    } else {
      z382=imp.high-range*.382;z50=imp.high-range*.5;z618=imp.high-range*.618;
      zoneLow=z618;zoneHigh=z382;tp1=imp.high+range*.5;tp2=imp.high+range;
    }
    const touched=b.high>=zoneLow&&b.low<=zoneHigh;
    // Per supplied rules: bullish pullback candle confirms a short setup; bearish pullback candle confirms a long setup.
    const confirm=dir==="SHORT"?(b.close>b.open&&b.close>=zoneLow&&b.close<=zoneHigh):(b.close<b.open&&b.close>=zoneLow&&b.close<=zoneHigh);
    if(!touched||!confirm||i<=lastSignal)continue;
    const entryBar=c[i+1],entry=entryBar.open;
    const stop=dir==="SHORT"?Math.max(imp.high,zoneHigh):Math.min(imp.low,zoneLow);
    const risk=dir==="SHORT"?stop-entry:entry-stop;
    if(!(risk>0))continue;
    const t={symbol,exchange,side:dir,signalTime:new Date(b.time).toISOString(),entryTime:new Date(entryBar.time).toISOString(),
      impulseStart:new Date(c[imp.from].time).toISOString(),impulseEnd:new Date(c[imp.to].time).toISOString(),
      impulseHigh:imp.high,impulseLow:imp.low,fib382:z382,fib50:z50,fib618:z618,entry,stop,tp1,tp2,riskPct:risk/entry*100};
    for(const targetName of ["TP1","TP2"]){
      const target=targetName==="TP1"?tp1:tp2;let exit=null,reason=null,exitTime=null;
      for(let k=i+1;k<c.length;k++){
        const x=c[k],stopHit=dir==="SHORT"?x.high>=stop:x.low<=stop,targetHit=dir==="SHORT"?x.low<=target:x.high>=target;
        if(stopHit){exit=stop;reason="STOP";exitTime=x.time;break;}
        if(targetHit){exit=target;reason=targetName;exitTime=x.time;break;}
        if(k===c.length-1){exit=x.close;reason="DATA_END";exitTime=x.time;}
      }
      const d=dir==="LONG"?1:-1;
      const exitFill=exit*(1-d*SLIPPAGE),entryFill=entry*(1+d*SLIPPAGE);
      const gross=d*(exitFill-entryFill)/risk;
      const fee=FEE*(entryFill+exitFill)/risk;
      t[targetName.toLowerCase()+"Exit"]=reason;t[targetName.toLowerCase()+"NetR"]=gross-fee;
      t[targetName.toLowerCase()+"ExitTime"]=new Date(exitTime).toISOString();
    }
    trades.push(t);signalLog.push(t);activeImpulse[dir]=key;lastSignal=i;
  }
  return {symbol,exchange,candles:c.length,first:new Date(c[0].time).toISOString(),last:new Date(c.at(-1).time).toISOString(),trades};
}
function summarize(rows,target){
  const n=rows.length,w=rows.filter(x=>x[target+"NetR"]>0),loss=rows.filter(x=>x[target+"NetR"]<0);
  const winSum=w.reduce((s,x)=>s+x[target+"NetR"],0),lossSum=-loss.reduce((s,x)=>s+x[target+"NetR"],0);
  let eq=0,peak=0,dd=0;for(const x of rows){eq+=x[target+"NetR"];peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq);}
  return {trades:n,wins:w.length,losses:loss.length,winRatePct:n?100*w.length/n:0,netR:rows.reduce((s,x)=>s+x[target+"NetR"],0),
    profitFactor:lossSum?winSum/lossSum:null,expectancyR:n?rows.reduce((s,x)=>s+x[target+"NetR"],0)/n:0,maxDrawdownR:dd,
    stopCount:rows.filter(x=>x[target+"Exit"]==="STOP").length,targetCount:rows.filter(x=>x[target+"Exit"]===target.toUpperCase()).length};
}
async function main(){
  await mkdir("artifacts",{recursive:true});
  const markets=[await loadXaut()];
  for(const s of SYMBOLS){console.log("Loading Binance",s);markets.push(await loadBinance(s));}
  const all=[];const summary=[];
  for(const m of markets){
    console.log("Backtesting",m.symbol,m.candles.length);
    const r=evaluate(m);all.push(...r.trades);
    for(const side of ["LONG","SHORT"]){const rows=r.trades.filter(x=>x.side===side);
      summary.push({symbol:r.symbol,exchange:r.exchange,side,target:"TP1",...summarize(rows,"tp1")});
      summary.push({symbol:r.symbol,exchange:r.exchange,side,target:"TP2",...summarize(rows,"tp2")});}
  }
  const keys=Object.keys(all[0]??{symbol:"",side:""});
  const csv=(arr,cols)=>[cols.join(","),...arr.map(x=>cols.map(k=>JSON.stringify(x[k]??"")).join(","))].join("\n");
  await writeFile("artifacts/fib-ema8-trades.csv",csv(all,keys));
  await writeFile("artifacts/fib-ema8-comparison.csv",csv(summary,Object.keys(summary[0]??{})));
  const report={strategy:"EMA8 + Fibonacci 38.2-61.8 pullback / -50 & -100 extensions",period:{start:new Date(START).toISOString(),end:new Date(END).toISOString()},
    rules:{trend:"close vs EMA8 and EMA8 slope over 3 bars",swing:"confirmed 3-left/3-right pivots, latest impulse in trend direction",entry:"pullback candle within 38.2-61.8 zone; short requires bullish candle, long requires bearish candle; next bar open",stop:"prior impulse extreme beyond retracement zone",targets:"extension 50% and 100% beyond impulse end",ambiguousBar:"stop checked before target",positionManagement:"TP1 and TP2 tested as separate all-out scenarios; no invented partial allocation"},
    costs:{feePerSide:FEE,slippagePerSide:SLIPPAGE},markets:markets.map(m=>({symbol:m.symbol,exchange:m.exchange,candles:m.candles.length,first:new Date(m.candles[0].time).toISOString(),last:new Date(m.candles.at(-1).time).toISOString()})),summary,tradeCount:all.length};
  await writeFile("artifacts/fib-ema8-report.json",JSON.stringify(report,null,2));
  await writeFile("artifacts/fib-ema8-report.md","# EMA8 + Fibonacci — Gold vs Crypto\n\n"+
    "Period: "+report.period.start+" → "+report.period.end+"\n\n"+
    "Rules and assumptions:\n"+Object.entries(report.rules).map(([k,v])=>"- "+k+": "+v).join("\n")+
    "\n\nCosts: "+JSON.stringify(report.costs)+"\n\n"+
    "| Symbol | Side | Target | Trades | Win % | Net R | PF | Max DD R |\n|---|---|---:|---:|---:|---:|---:|---:|\n"+
    summary.map(x=>`| ${x.symbol} | ${x.side} | ${x.target} | ${x.trades} | ${x.winRatePct.toFixed(1)} | ${x.netR.toFixed(2)} | ${x.profitFactor===null?"—":x.profitFactor.toFixed(2)} | ${x.maxDrawdownR.toFixed(2)} |`).join("\n"));
  console.log("BACKTEST COMPLETE. Trades:",all.length);
  console.log(report.summary);
}
main().catch(e=>{console.error(e);process.exit(1);});
