import fs from "node:fs/promises";

const BASE = "https://futures.kraken.com";
const DAYS = Number(process.env.BACKTEST_DAYS || 30);
const MAX_MARKETS = Number(process.env.MAX_MARKETS || 25);
const FEE = Number(process.env.FEE_RATE || 0.0005);
const SLIPPAGE = Number(process.env.SLIPPAGE_RATE || 0.0002);
const START_BALANCE = 10000;
const RISK_PCT = 0.01;
const MIN_SCORE = 4.5;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function json(url) {
  const r = await fetch(url, {headers:{accept:"application/json"}});
  if (!r.ok) throw new Error("HTTP "+r.status+" "+url);
  return r.json();
}
async function candles(symbol, tf, from, to) {
  const secs = {"15m":900,"1h":3600}[tf];
  const u = new URL("/api/charts/v1/trade/"+encodeURIComponent(symbol)+"/"+tf, BASE);
  u.searchParams.set("from",String(from)); u.searchParams.set("to",String(to));
  u.searchParams.set("count",String(Math.ceil((to-from)/secs)));
  const j=await json(u);
  if(!Array.isArray(j.candles)) throw new Error("Bad candle response for "+symbol+" "+tf);
  return j.candles.map(x=>({time:+x.time,open:+x.open,high:+x.high,low:+x.low,close:+x.close,volume:+x.volume}))
    .filter(x=>x.time+secs*1000<=Date.now() && [x.time,x.open,x.high,x.low,x.close,x.volume].every(Number.isFinite))
    .sort((a,b)=>a.time-b.time);
}
function ema(a,n){const out=Array(a.length).fill(null), k=2/(n+1);let v=null;for(let i=0;i<a.length;i++){if(!Number.isFinite(a[i]))continue;v=v===null?a[i]:a[i]*k+v*(1-k);out[i]=v;}return out;}
function sma(a,n){return a.map((_,i)=>i+1<n?null:a.slice(i-n+1,i+1).reduce((x,y)=>x+y,0)/n);}
function rsi(a,n=14){const out=Array(a.length).fill(null);let ag=0,al=0;for(let i=1;i<a.length;i++){const d=a[i]-a[i-1],g=Math.max(d,0),l=Math.max(-d,0);if(i<=n){ag+=g/n;al+=l/n;if(i<n)continue;}else{ag=(ag*(n-1)+g)/n;al=(al*(n-1)+l)/n;}out[i]=al===0?100:100-100/(1+ag/al);}return out;}
function indicators(c){
 const close=c.map(x=>x.close), high=c.map(x=>x.high), low=c.map(x=>x.low), vol=c.map(x=>x.volume);
 const e9=ema(close,9),e21=ema(close,21),e50=ema(close,50),r=rsi(close);
 const m1=ema(close,12),m2=ema(close,26),ml=m1.map((x,i)=>x===null||m2[i]===null?null:x-m2[i]),ms=ema(ml.map(x=>x??NaN),9),mh=ml.map((x,i)=>x===null||ms[i]===null?null:x-ms[i]);
 const k=close.map((x,i)=>{if(i<13)return null;const hh=Math.max(...high.slice(i-13,i+1)),ll=Math.min(...low.slice(i-13,i+1));return hh===ll?0:100*(x-ll)/(hh-ll);});
 const d=sma(k.map(x=>x??NaN),3);
 const tr=close.map((x,i)=>i===0?high[i]-low[i]:Math.max(high[i]-low[i],Math.abs(high[i]-close[i-1]),Math.abs(low[i]-close[i-1])));
 const atr=Array(c.length).fill(null);let av=0;for(let i=0;i<c.length;i++){if(i<14){av+=tr[i]/14;if(i===13)atr[i]=av;}else{av=(av*13+tr[i])/14;atr[i]=av;}}
 const pd=high.map((x,i)=>i===0?0:Math.max(x-high[i-1],0)),md=low.map((x,i)=>i===0?0:Math.max(low[i-1]-x,0));
 const smTR=atr.map(x=>x===null?null:x*14),pdi=pd.map((x,i)=>smTR[i]?100*x/smTR[i]:null),mdi=md.map((x,i)=>smTR[i]?100*x/smTR[i]:null);
 const dx=pdi.map((x,i)=>x===null||mdi[i]===null||x+mdi[i]===0?null:100*Math.abs(x-mdi[i])/(x+mdi[i]));
 const adx=Array(c.length).fill(null);let dxsum=0,dxn=0,adxv=null;for(let i=0;i<c.length;i++){if(dx[i]===null)continue;if(dxn<14){dxsum+=dx[i];dxn++;if(dxn===14){adxv=dxsum/14;adx[i]=adxv;}}else{adxv=(adxv*13+dx[i])/14;adx[i]=adxv;}}
 const vma=sma(vol,20);
 return c.map((x,i)=>({...x,rsi:r[i],macd:ml[i],macds:ms[i],macdh:mh[i],ema9:e9[i],ema21:e21[i],ema50:e50[i],stochk:k[i],stochd:d[i],adx:adx[i],atr:atr[i],volume_ma:vma[i]}));
}
function trendAt(h,i){
 const x=h[i]; if(!x)return "NEUTRAL";
 if(x.ema9>x.ema21&&x.ema21>x.ema50&&x.rsi>50)return "BULLISH";
 if(x.ema9<x.ema21&&x.ema21<x.ema50&&x.rsi<50)return "BEARISH";
 return "NEUTRAL";
}
function scoreAt(x,p,trend){
 let L=0,S=0,lr=[],sr=[];
 if(x.rsi<33){L+=1.2;lr.push("RSI oversold");}
 if(x.macd> x.macds&&p.macd<=p.macds&&x.macdh>0){L+=1.5;lr.push("MACD bullish cross");}
 if(x.ema9>x.ema21&&x.ema21>x.ema50){L+=1.2;lr.push("EMA bullish alignment");}
 if(x.stochk<28&&x.stochk>x.stochd){L+=1;lr.push("Stoch oversold cross");}
 if(x.volume>x.volume_ma*1.45){L+=1;lr.push("High volume");}
 if(x.adx>=23){L+=0.6;lr.push("ADX trend strength");}
 if(trend==="BULLISH"){L+=1;lr.push("HTF bullish");}else if(trend==="BEARISH")L-=1.5;
 if(x.rsi>67){S+=1.2;sr.push("RSI overbought");}
 if(x.macd<x.macds&&p.macd>=p.macds&&x.macdh<0){S+=1.5;sr.push("MACD bearish cross");}
 if(x.ema9<x.ema21&&x.ema21<x.ema50){S+=1.2;sr.push("EMA bearish alignment");}
 if(x.stochk>72&&x.stochk<x.stochd){S+=1;sr.push("Stoch overbought cross");}
 if(x.volume>x.volume_ma*1.45){S+=1;sr.push("High volume");}
 if(x.adx>=23){S+=0.6;sr.push("ADX trend strength");}
 if(trend==="BEARISH"){S+=1;sr.push("HTF bearish");}else if(trend==="BULLISH")S-=1.5;
 if(L>=MIN_SCORE&&L>S)return {side:"LONG",score:L,reasons:lr};
 if(S>=MIN_SCORE&&S>L)return {side:"SHORT",score:S,reasons:sr};
 return null;
}
function backtest(symbol,raw15,raw1h){
 const a=indicators(raw15), h=indicators(raw1h), trades=[];
 let lastSignal=-Infinity, i=0;
 while(i<a.length-1){
  const x=a[i],p=a[i-1]; if(!p||![x.rsi,x.macd,x.macds,x.ema50,x.stochk,x.stochd,x.adx,x.atr,x.volume_ma].every(Number.isFinite)){i++;continue;}
  let hi=-1;for(let j=0;j<h.length;j++)if(h[j].time+3600000<=x.time+900000)hi=j;else break;
  const signal=scoreAt(x,p,trendAt(h,hi));
  if(!signal||x.time-lastSignal<45*60000){i++;continue;}
  lastSignal=x.time;
  const entry=x.close*(signal.side==="LONG"?1+SLIPPAGE:1-SLIPPAGE),dist=x.atr*1.6;
  const stop=entry+(signal.side==="LONG"?-dist:dist);
  const targets=[1.5,2.5,4].map(r=>entry+(signal.side==="LONG"?1:-1)*dist*r);
  let remaining=1, pnl=0, hits=[],exitTime=null,exitReason="OPEN",end=i+1;
  for(let j=i+1;j<a.length&&remaining>0;j++){
   const b=a[j], stopHit=signal.side==="LONG"?b.low<=stop:b.high>=stop;
   if(stopHit){const px=stop*(signal.side==="LONG"?1-SLIPPAGE:1+SLIPPAGE);pnl+=remaining*((signal.side==="LONG"?px-entry:entry-px)/entry)-remaining*FEE*2;remaining=0;exitReason="STOP";exitTime=b.time;end=j;break;}
   for(let t=0;t<3;t++){if(!hits.includes(t)){const hit=signal.side==="LONG"?b.high>=targets[t]:b.low<=targets[t];if(hit){const px=targets[t]*(signal.side==="LONG"?1-SLIPPAGE:1+SLIPPAGE);pnl+=(1/3)*((signal.side==="LONG"?px-entry:entry-px)/entry)-(1/3)*FEE*2;remaining-=1/3;hits.push(t);exitReason="TP"+(t+1);exitTime=b.time;}}}
   if(remaining<=0){end=j;break;}
   if(j===a.length-1){const px=b.close*(signal.side==="LONG"?1-SLIPPAGE:1+SLIPPAGE);pnl+=remaining*((signal.side==="LONG"?px-entry:entry-px)/entry)-remaining*FEE*2;remaining=0;exitReason="END_OF_DATA";exitTime=b.time;end=j;}
  }
  if(remaining>0){pnl-=remaining*FEE*2;}
  const riskCash=START_BALANCE*RISK_PCT, pnlCash=pnl/dist*entry*riskCash/entry;
  trades.push({symbol,side:signal.side,signalTime:new Date(x.time).toISOString(),entry:+entry.toPrecision(9),stop:+stop.toPrecision(9),targets:targets.map(v=>+v.toPrecision(9)),score:+signal.score.toFixed(1),reasons:signal.reasons,exitTime:exitTime?new Date(exitTime).toISOString():null,exitReason,hits: hits.map(v=>"TP"+(v+1)),returnPct:+(pnl*100).toFixed(4),rMultiple:+(pnl/(dist/entry)).toFixed(4),pnlOnFixedRiskUsd:+(pnlCash).toFixed(2)});
  i=Math.max(i+1,end);
 }
 return trades;
}
async function main(){
 const now=Math.floor(Date.now()/1000),from=now-DAYS*86400;
 const [ij,tj]=await Promise.all([json(BASE+"/derivatives/api/v3/instruments"),json(BASE+"/derivatives/api/v3/tickers")]);
 const instruments=ij.instruments??ij.result?.instruments??[],tickers=tj.tickers??tj.result?.tickers??[];
 const tickerMap=new Map(tickers.map(t=>[t.symbol,t]));
 const markets=instruments.filter(x=>/^PF_/.test(x.symbol||"")&&!/PI_|FI_/.test(x.symbol||""))
  .map(x=>({...x,volume:+(tickerMap.get(x.symbol)?.vol24h??tickerMap.get(x.symbol)?.volume??0)}))
  .filter(x=>x.volume>0).sort((a,b)=>b.volume-a.volume).slice(0,MAX_MARKETS);
 const all=[];
 for(const m of markets){
  try{
   const [c15,c1h]=await Promise.all([candles(m.symbol,"15m",from,now),candles(m.symbol,"1h",from-60*86400,now)]);
   const ts=backtest(m.symbol,c15,c1h);all.push(...ts);
   console.log("DONE",m.symbol,"15m",c15.length,"1h",c1h.length,"trades",ts.length);
  }catch(e){console.log("ERROR",m.symbol,String(e));}
  await sleep(120);
 }
 const wins=all.filter(t=>t.returnPct>0),losses=all.filter(t=>t.returnPct<=0);
 const grossWin=wins.reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0),grossLoss=Math.abs(losses.reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0));
 const summary={venue:"Kraken Futures",periodDays:DAYS,timeframe:"15m",higherTimeframe:"1h",marketsRequested:markets.length,trades:all.length,wins:wins.length,losses:losses.length,winRatePct:all.length?+(wins.length/all.length*100).toFixed(2):0,netPnlUsd:+all.reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0).toFixed(2),profitFactor:grossLoss?+(grossWin/grossLoss).toFixed(3):null,avgReturnPct:all.length?+(all.reduce((s,t)=>s+t.returnPct,0)/all.length).toFixed(4):0,feesAndSlippage:"0.05% fee each side + 0.02% slippage each side",exitModel:"1/3 position at each TP; stop exits remaining; stop prioritized if stop and target touched in same candle",long:all.filter(t=>t.side==="LONG").length,short:all.filter(t=>t.side==="SHORT").length,bySide:{}};
 for(const side of ["LONG","SHORT"]){const z=all.filter(t=>t.side===side),w=z.filter(t=>t.returnPct>0),gW=w.reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0),gL=Math.abs(z.filter(t=>t.returnPct<=0).reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0));summary.bySide[side]={trades:z.length,wins:w.length,winRatePct:z.length?+(w.length/z.length*100).toFixed(2):0,netPnlUsd:+z.reduce((s,t)=>s+t.pnlOnFixedRiskUsd,0).toFixed(2),profitFactor:gL?+(gW/gL).toFixed(3):null};}
 const report={generatedAt:new Date().toISOString(),summary,trades:all};
 await fs.mkdir("reports",{recursive:true});await fs.writeFile("reports/indicator-strategy-kraken-backtest.json",JSON.stringify(report,null,2));
 console.log("SUMMARY",JSON.stringify(summary));
}
main().catch(e=>{console.error(e);process.exit(1);});
