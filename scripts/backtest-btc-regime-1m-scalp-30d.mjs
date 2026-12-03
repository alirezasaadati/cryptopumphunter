import { mkdir, writeFile } from "node:fs/promises";
import { ema, prepareScalpSeries, findScalpEntry, simulateScalpTrade, SCALP_CONFIG } from "../src/btc-regime-scalp-engine.js";
const BASE="https://openapi.lbank.com", M=60000, H=60*M, D=24*H, DAYS=30, WARM=60*H;
const END=Math.floor(Date.now()/M)*M, START=END-DAYS*D, FETCH_START=START-WARM;
const SLIP=.0003, HOLDS=[3,5,8], TARGETS=[.8,1,1.2,1.5], SAMPLE=15, CONCURRENCY=6;
const BLOCK=new Set(["SOXL","SOXS","SILVER","GOLD","KORU","QQQ","NVDA","MSTR","SKHY","SKHYNIX","SNXX","MUSTOCK","KWEB","TSLA","AAPL","MSFT","GOOGL","AMZN","META","COIN","SPX","USOIL","XAU","XAG","SPY","TQQQ","SQQQ","NVDL","NVDX","TSLL","TSLS","CONL","CONI","BITX","IBIT","GBTC","ARKK","ARKB","SMCI","AMD","PLTR","HOOD","ORCL","INTC","BABA","PDD","JD","DIS","NFLX","GOOG","BRK","DJI","DOW","NASDAQ","HANGSENG","HSI","US500","US30","US100","WTI","BRENT","DRAM","NBIS","MRVL","CRWV","SAMSUNG","FLNC","RKLB","XAUT","PAXG"]);
async function post(path,body,label,attempt=0){
 const r=await fetch(BASE+path,{method:"POST",headers:{"content-type":"application/json",accept:"application/json","ex-timestamp":String(Date.now()*1e6)},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
 const raw=await r.text();let j;try{j=JSON.parse(raw)}catch{throw Error(label+" invalid JSON HTTP "+r.status)}
 if((!r.ok||Number(j?.code)!==200)&&attempt<5&&(r.status===429||r.status>=500)){await new Promise(x=>setTimeout(x,500*(attempt+1)));return post(path,body,label,attempt+1)}
 if(!r.ok||Number(j?.code)!==200||!Array.isArray(j?.data?.list))throw Error(label+" HTTP "+r.status+" code "+j?.code+" "+String(j?.message||raw).slice(0,120));
 return j.data.list;
}
async function universe(){
 const [ts,ins,cr]=await Promise.all([post("/api/v3/market/tickers-full",{category:"linear"},"tickers"),post("/api/v3/market/symbols",{category:"linear"},"instruments"),fetch("https://api.coingecko.com/api/v3/coins/list?include_platform=false")]);
 if(!cr.ok)throw Error("CoinGecko HTTP "+cr.status);const coins=await cr.json();if(!Array.isArray(coins)||coins.length<1000)throw Error("CoinGecko list incomplete");
 const cs=new Set(coins.map(x=>String(x.symbol||"").toUpperCase()));
 const active=new Map(ins.filter(x=>x.category==="linear"&&x.quoteCoin==="USDT"&&String(x.status).toLowerCase()==="online"&&Number(x.state)===1).map(x=>[String(x.symbol).toUpperCase(),x]));
 const a=ts.map(t=>{const s=String(t.s||"").toUpperCase(),i=active.get(s),b=String(i?.baseCoin||s.replace(/USDT$/,"")).toUpperCase();return {symbol:s,base:b,ins:i,turnover:Number(t.u),volume:Number(t.v)}})
 .filter(x=>/^[A-Z0-9]+USDT$/.test(x.symbol)&&x.ins&&cs.has(x.base)&&!BLOCK.has(x.base)&&!/(STOCK|ETF|INDEX)$/.test(x.base)&&x.turnover>0&&Number.isFinite(x.turnover));
 a.sort((x,y)=>y.turnover-x.turnover||y.volume-x.volume||x.symbol.localeCompare(y.symbol));
 const chosen=a.slice(0,SAMPLE);if(!chosen.some(x=>x.symbol==="BTCUSDT")){const b=a.find(x=>x.symbol==="BTCUSDT");if(b)chosen.push(b)}
 if(!chosen.some(x=>x.symbol==="BTCUSDT"))throw Error("BTCUSDT not eligible");
 return {chosen,count:a.length};
}
async function candles(symbol,interval,ms){
 const out=[];let cursor=Math.floor((END-ms)/ms)*ms;const pages=Math.ceil((END-FETCH_START)/ms/1000)+3;
 for(let p=0;p<pages&&cursor>=FETCH_START;p++){
  const rows=await post("/api/v3/market/kline",{category:"linear",symbol,interval,startTime:cursor,limit:1000,type:"mark"},symbol+" "+interval+" "+p);
  if(!rows.length)break;
  const parsed=rows.map(x=>{let t=Number(x.timestamp??x.time??x.t);if(t<1e12)t*=1000;return {time:t,open:Number(x.open),high:Number(x.high),low:Number(x.low),close:Number(x.close),volume:Number(x.qty??x.amount??0)}})
   .filter(x=>Number.isFinite(x.time)&&[x.open,x.high,x.low,x.close].every(v=>Number.isFinite(v)&&v>0)&&x.high>=x.low);
  if(!parsed.length)break;out.push(...parsed);const oldest=Math.min(...parsed.map(x=>x.time));if(oldest>=cursor)break;cursor=oldest-1;if(parsed.length<900)break;
 }
 const seen=new Set();return out.filter(x=>x.time>=FETCH_START&&x.time+ms<=END&&!seen.has(x.time)&&(seen.add(x.time),true)).sort((a,b)=>a.time-b.time);
}
async function pool(xs,fn){const out=new Array(xs.length);let n=0;await Promise.all(Array.from({length:Math.min(CONCURRENCY,xs.length)},async()=>{while(true){const i=n++;if(i>=xs.length)return;try{out[i]=await fn(xs[i])}catch(e){out[i]={error:String(e?.message||e)}}}}));return out}
function trend(c,fastN,slowN){const close=c.map(x=>x.close);return {close,fast:ema(close,fastN),slow:ema(close,slowN)}}
function confirm(c){const close=c.map(x=>x.close);return {close,line:ema(close,20)}}
function idx(c,ms,t){let l=0,h=c.length-1,a=-1;while(l<=h){const m=(l+h)>>1;if(c[m].time+ms<=t){a=m;l=m+1}else h=m-1}return a}
function dir(t,i,fastN,slowN){if(i<slowN+4||i>=t.close.length)return "NEUTRAL";if(t.close[i]>t.fast[i]&&t.fast[i]>t.slow[i]&&t.fast[i]>t.fast[i-4])return "LONG";if(t.close[i]<t.fast[i]&&t.fast[i]<t.slow[i]&&t.fast[i]<t.fast[i-4])return "SHORT";return "NEUTRAL"}
function confirmSide(t,i,s){if(i<23||i>=t.close.length)return false;return s==="LONG"?t.close[i]>t.line[i]&&t.line[i]>t.line[i-3]:t.close[i]<t.line[i]&&t.line[i]<t.line[i-3]}
function regime(b,t){const i15=idx(b.c15,15*M,t),i5=idx(b.c5,5*M,t),k=i15+":"+i5;if(!b.cache.has(k)){const s=dir(b.t15,i15,50,200);b.cache.set(k,s!=="NEUTRAL"&&confirmSide(b.c5i,i5,s)?s:"NEUTRAL")}return b.cache.get(k)}
function aligned(d,t,s){const i15=idx(d.c15,15*M,t),i5=idx(d.c5,5*M,t),k=i15+":"+i5;if(!d.cache.has(k))d.cache.set(k,dir(d.t15,i15,20,50)===s&&confirmSide(d.c5i,i5,s));return d.cache.get(k)}
function metrics(ts){
 const c=ts.filter(x=>Number.isFinite(x.netR)),w=c.filter(x=>x.netR>0),l=c.filter(x=>x.netR<0),sum=a=>a.reduce((s,x)=>s+x.netR,0);
 let e=0,p=0,dd=0;for(const x of [...c].sort((a,b)=>a.exitTime-b.exitTime)){e+=x.netR;p=Math.max(p,e);dd=Math.max(dd,p-e)}
 const side={};for(const s of ["LONG","SHORT"]){const a=c.filter(x=>x.side===s);side[s]={trades:a.length,wins:a.filter(x=>x.netR>0).length,winRatePct:a.length?a.filter(x=>x.netR>0).length/a.length*100:0,netR:sum(a),expectancyR:a.length?sum(a)/a.length:0}}
 return {entries:ts.length,closed:c.length,wins:w.length,losses:l.length,winRatePct:c.length?w.length/c.length*100:0,netR:sum(c),expectancyR:c.length?sum(c)/c.length:0,profitFactor:Math.abs(sum(l))?sum(w)/Math.abs(sum(l)):null,maxDrawdownR:dd,timeExits:c.filter(x=>x.reason==="TIME").length,side};
}
function run(rows,btc,p,start,end){
 const all=[];
 for(const r of rows){const d=r.data,prep=prepareScalpSeries(d.c1);let i=0;
  while(i<d.c1.length-1){const t=d.c1[i].time+M;if(t<start||t>=end){i++;continue}
   const s=regime(btc,t);if(s==="NEUTRAL"||!aligned(d,t,s)){i++;continue}
   const setup=findScalpEntry(d.c1,i,s,{targetR:p.targetR,maxHoldingBars:p.hold},prep);if(!setup){i++;continue}
   const o=simulateScalpTrade(d.c1,setup,{maxHoldingBars:p.hold,takerFeeRate:r.fee,slippagePerSide:SLIP});if(!o){i++;continue}
   const exitTime=d.c1[o.exitIndex].time+M;if(exitTime>=end){i++;continue}
   all.push({symbol:r.symbol,side:s,entryTime:d.c1[setup.entryIndex].time,exitTime,reason:o.reason,netR:o.netR});i=o.exitIndex+1;
  }
 }
 return metrics(all);
}
async function main(){
 const u=await universe();
 const fetched=await pool(u.chosen,async r=>{const [c1,c5,c15]=await Promise.all([candles(r.symbol,"1m",M),candles(r.symbol,"5m",5*M),candles(r.symbol,"15m",15*M)]);if(c1.filter(x=>x.time>=START).length<DAYS*D/M*.95)throw Error("1m history below 95%");if(c5.length<250||c15.length<205)throw Error("higher timeframe warmup incomplete");return {symbol:r.symbol,fee:Number.isFinite(Number(r.ins.takerFeeRate))?Number(r.ins.takerFeeRate):SCALP_CONFIG.takerFeeFallback,turnover24USDT:r.turnover,data:{c1,c5,c15,t15:trend(c15,20,50),c5i:confirm(c5),cache:new Map()}}});
 const failures=fetched.filter(x=>x?.error).map(x=>x.error),loaded=fetched.filter(x=>x&&!x.error),btcRow=loaded.find(x=>x.symbol==="BTCUSDT");if(!btcRow)throw Error("BTC data unavailable: "+failures.join("; "));
 const btc={c5:btcRow.data.c5,c15:btcRow.data.c15,t15:trend(btcRow.data.c15,50,200),c5i:btcRow.data.c5i,cache:new Map()},alts=loaded.filter(x=>x.symbol!=="BTCUSDT");
 const cut=START+20*D,results=[];
 for(const hold of HOLDS)for(const targetR of TARGETS){const p={hold,targetR};results.push({params:p,development:run(alts,btc,p,START,cut),holdout:run(alts,btc,p,cut,END)})}
 const eligible=results.filter(x=>x.development.closed>=20).sort((a,b)=>b.development.expectancyR-a.development.expectancyR),best=eligible[0]||null;
 const report={ok:true,period:{start:new Date(START).toISOString(),end:new Date(END).toISOString(),developmentDays:20,holdoutDays:10},universe:{eligibleCryptoContracts:u.count,selected:u.chosen.map(x=>x.symbol),loaded:loaded.map(x=>x.symbol),failures},method:{btc:"15m EMA50/200 structure+slope, confirmed by 5m EMA20 slope",alt:"15m EMA20/50 structure and 5m EMA20 slope aligned to BTC",entry:"1m EMA20 pullback within 0.25 ATR in prior 3 bars, directional close breaks previous high/low; next candle open fill",stop:"8-bar swing extreme + 0.1 ATR; risk constrained to 0.3-1.5 ATR",fees:"instrument taker fee or 0.04% fallback",slippagePerSide:SLIP,sameBarStopTarget:"stop first"},results,bestDevelopmentVariant:best?{params:best.params,development:best.development,holdout:best.holdout}:null,limitations:["Top-15 chosen from current 24h USDT turnover snapshot, not historical turnover.","Current active universe causes survivorship bias.","Final 10-day holdout is not used to select parameters.","No live orders or production changes."]};
 await mkdir("artifacts",{recursive:true});await writeFile("artifacts/btc-regime-1m-scalp-30d.json",JSON.stringify(report,null,2));
 const lines=["# BTC-regime 1m scalp — 30-day backtest","", "Period: "+report.period.start+" → "+report.period.end,"Loaded: "+loaded.length+" / "+u.chosen.length+"; failures: "+failures.length,"","| Hold bars | Target R | Dev trades | Dev net R | Dev expectancy | Holdout trades | Holdout net R | Holdout expectancy |","|---:|---:|---:|---:|---:|---:|---:|---:|"];
 for(const x of results)lines.push("| "+x.params.hold+" | "+x.params.targetR+" | "+x.development.closed+" | "+x.development.netR.toFixed(3)+" | "+x.development.expectancyR.toFixed(4)+" | "+x.holdout.closed+" | "+x.holdout.netR.toFixed(3)+" | "+x.holdout.expectancyR.toFixed(4)+" |");
 lines.push("","## Best development variant",best?JSON.stringify({params:best.params,development:best.development,holdout:best.holdout},null,2):"No variant met the minimum 20 development trades.","","## Limitations",...report.limitations.map(x=>"- "+x));
 await writeFile("artifacts/btc-regime-1m-scalp-30d.md",lines.join("\\n"));
 console.log(JSON.stringify({ok:true,period:report.period,selected:report.universe.selected,loaded:loaded.length,failures,best:report.bestDevelopmentVariant,results:results.map(x=>({params:x.params,devTrades:x.development.closed,devNetR:x.development.netR,devExp:x.development.expectancyR,holdoutTrades:x.holdout.closed,holdoutNetR:x.holdout.netR,holdoutExp:x.holdout.expectancyR}))},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1});

// Backtest only: never deploy this script to the production Worker.
