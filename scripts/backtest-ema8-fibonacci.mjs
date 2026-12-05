import fs from "node:fs/promises";
import path from "node:path";

const DATA_DIR="artifacts/market-data";
const OUT_DIR="artifacts/ema8-fibonacci";
const PIVOT=3;
const ENTRY_LEVELS=[0.382,0.5,0.618];
const FEE_PER_SIDE=0.0005;
const SLIPPAGE_PER_SIDE=0.0002;
const COST_PER_ROUND_TRIP=2*(FEE_PER_SIDE+SLIPPAGE_PER_SIDE);

function parseCsv(text) {
  const lines=text.trim().split(/\r?\n/);
  return lines.slice(1).map(line=>{
    const p=line.split(",");
    return {timestamp:+p[0],open:+p[2],high:+p[3],low:+p[4],close:+p[5],volume:+p[6]};
  }).filter(c=>[c.timestamp,c.open,c.high,c.low,c.close].every(Number.isFinite));
}
function ema(values,period=8) {
  const out=Array(values.length).fill(null), k=2/(period+1);
  let prev=values[0];
  out[0]=prev;
  for(let i=1;i<values.length;i++){prev=values[i]*k+prev*(1-k);out[i]=prev;}
  return out;
}
function isPivotHigh(c,i,n) {
  for(let j=i-n;j<=i+n;j++) if(j!==i && c[j].high>=c[i].high) return false;
  return true;
}
function isPivotLow(c,i,n) {
  for(let j=i-n;j<=i+n;j++) if(j!==i && c[j].low<=c[i].low) return false;
  return true;
}
function calcPivots(c) {
  const highs=[],lows=[];
  for(let i=PIVOT;i<c.length-PIVOT;i++){
    if(isPivotHigh(c,i,PIVOT)) highs.push({i,p:c[i].high});
    if(isPivotLow(c,i,PIVOT)) lows.push({i,p:c[i].low});
  }
  return {highs,lows};
}
function lastConfirmed(list,i) { let k=list.length-1; while(k>=0 && list[k].i+PIVOT>i) k--; return k>=0?list[k]:null; }
function twoConfirmed(list,i) { let k=list.length-1; while(k>=0 && list[k].i+PIVOT>i) k--; return k>=1?[list[k-1],list[k]]:null; }

function runVariant(candles,symbol,side,level,pivots,ema8) {
  const trades=[];
  let cursor=0;
  for(let i=2*PIVOT+10;i<candles.length-10;i++){
    if(i<cursor) continue;
    const hs=twoConfirmed(pivots.highs,i), ls=twoConfirmed(pivots.lows,i);
    if(!hs||!ls) continue;
    const [h0,h1]=hs,[l0,l1]=ls;
    const bearish=h1.p<h0.p && l1.p<l0.p;
    const bullish=h1.p>h0.p && l1.p>l0.p;
    if(side==="SHORT"&&!bearish) continue;
    if(side==="LONG"&&!bullish) continue;
    const swingHigh=lastConfirmed(pivots.highs,i), swingLow=lastConfirmed(pivots.lows,i);
    if(!swingHigh||!swingLow) continue;
    let impulseHigh,impulseLow;
    if(side==="SHORT"){
      impulseHigh=hs[1].i>ls[1].i?hs[0]:hs[1];
      impulseLow=ls[1];
      if(impulseHigh.i>=impulseLow.i || impulseHigh.p<=impulseLow.p) continue;
    } else {
      impulseLow=ls[1].i>hs[1].i?ls[0]:ls[1];
      impulseHigh=hs[1];
      if(impulseLow.i>=impulseHigh.i || impulseHigh.p<=impulseLow.p) continue;
    }
    const range=impulseHigh.p-impulseLow.p;
    const fib=side==="SHORT"?impulseLow.p+range*level:impulseHigh.p-range*level;
    const bar=candles[i];
    const touches=side==="SHORT"?(bar.high>=fib && bar.low<=impulseLow.p+range*0.618):(bar.low<=fib && bar.high>=impulseHigh.p-range*0.618);
    const confirm=side==="SHORT"?(bar.close<bar.open && bar.close<ema8[i]):(bar.close>bar.open && bar.close>ema8[i]);
    if(!touches||!confirm) continue;
    const trigger=side==="SHORT"?bar.low:bar.high;
    const stop=side==="SHORT"?swingHigh.p:swingLow.p;
    const risk=side==="SHORT"?stop-trigger:trigger-stop;
    if(!(risk>0)) continue;
    let entryIndex=-1,entry=NaN;
    for(let j=i+1;j<=Math.min(i+5,candles.length-1);j++){
      if(side==="SHORT"&&candles[j].low<=trigger){entryIndex=j;entry=Math.min(trigger,candles[j].open);break;}
      if(side==="LONG"&&candles[j].high>=trigger){entryIndex=j;entry=Math.max(trigger,candles[j].open);break;}
    }
    if(entryIndex<0) continue;
    const tp1=side==="SHORT"?impulseLow.p:impulseHigh.p;
    const tp2=side==="SHORT"?impulseLow.p-range:impulseHigh.p+range;
    if(side==="SHORT"?(tp1>=entry||tp2>=tp1):(tp1<=entry||tp2<=tp1)) continue;
    let halfAtTp1=false,exitReason="OPEN",exitPrice=candles.at(-1).close,exitIndex=candles.length-1;
    for(let j=entryIndex;j<candles.length;j++){
      const x=candles[j];
      const stopHit=side==="SHORT"?x.high>=stop:x.low<=stop;
      const tp1Hit=side==="SHORT"?x.low<=tp1:x.high>=tp1;
      const tp2Hit=side==="SHORT"?x.low<=tp2:x.high>=tp2;
      if(stopHit){exitReason=halfAtTp1?"TP1_THEN_SL":"SL";exitPrice=stop;exitIndex=j;break;}
      if(!halfAtTp1&&tp1Hit) halfAtTp1=true;
      if(tp2Hit){exitReason="TP1_TP2";exitPrice=tp2;exitIndex=j;break;}
    }
    const sign=side==="SHORT"?-1:1;
    const r1=((tp1-entry)*sign)/risk;
    const r2=((tp2-entry)*sign)/risk;
    let grossR;
    if(exitReason==="SL") grossR=-1;
    else if(exitReason==="TP1_THEN_SL") grossR=0.5*r1-0.5;
    else if(exitReason==="TP1_TP2") grossR=0.5*r1+0.5*r2;
    else grossR=((exitPrice-entry)*sign)/risk;
    const grossPct=((exitPrice-entry)*sign)/entry;
    const netPct=grossPct-COST_PER_ROUND_TRIP;
    const netR=grossR-(COST_PER_ROUND_TRIP*entry/risk);
    trades.push({symbol,side,fibLevel:level,signalTime:new Date(bar.timestamp).toISOString(),entryTime:new Date(candles[entryIndex].timestamp).toISOString(),entry,stop,tp1,tp2,exitTime:new Date(candles[exitIndex].timestamp).toISOString(),exitPrice,exitReason,grossR,netR,grossPct,netPct,barsHeld:exitIndex-entryIndex});
    cursor=exitIndex+1;
    i=cursor-1;
  }
  return trades;
}

await fs.mkdir(OUT_DIR,{recursive:true});
const manifest=JSON.parse(await fs.readFile(path.join(DATA_DIR,"manifest.json"),"utf8"));
const allTrades=[];
const summaries=[];
for(const item of manifest.results.filter(x=>!x.error)){
  const csv=await fs.readFile(path.join(DATA_DIR,item.symbol.toLowerCase()+"-5m.csv"),"utf8");
  const candles=parseCsv(csv);
  const e8=ema(candles.map(c=>c.close),8);
  const pivots=calcPivots(candles);
  for(const side of ["LONG","SHORT"]) for(const level of ENTRY_LEVELS){
    const trades=runVariant(candles,item.symbol,side,level,pivots,e8);
    allTrades.push(...trades);
    const wins=trades.filter(t=>t.netR>0).length;
    const sumR=trades.reduce((s,t)=>s+t.netR,0);
    let equity=1,peak=1,maxDd=0;
    for(const t of trades){equity*=1+t.netPct;peak=Math.max(peak,equity);maxDd=Math.max(maxDd,(peak-equity)/peak);}
    summaries.push({symbol:item.symbol,assetClass:item.symbol==="XAUTUSDT"?"GOLD":"CRYPTO",side,fibLevel:level,trades:trades.length,wins,losses:trades.length-wins,winRate:trades.length?wins/trades.length:0,netR:sumR,avgNetR:trades.length?sumR/trades.length:0,netReturnPct:(equity-1)*100,maxDrawdownPct:maxDd*100,profitFactor:trades.filter(t=>t.netR>0).reduce((s,t)=>s+t.netR,0)/Math.abs(trades.filter(t=>t.netR<0).reduce((s,t)=>s+t.netR,0)||1)});
  }
}
const csv=(rows,keys)=>[keys.join(","),...rows.map(r=>keys.map(k=>JSON.stringify(r[k]??"")).join(","))].join("\n")+"\n";
const tradeKeys=["symbol","side","fibLevel","signalTime","entryTime","entry","stop","tp1","tp2","exitTime","exitPrice","exitReason","grossR","netR","grossPct","netPct","barsHeld"];
const summaryKeys=["symbol","assetClass","side","fibLevel","trades","wins","losses","winRate","netR","avgNetR","netReturnPct","maxDrawdownPct","profitFactor"];
await fs.writeFile(path.join(OUT_DIR,"trades.csv"),csv(allTrades,tradeKeys));
await fs.writeFile(path.join(OUT_DIR,"summary.csv"),csv(summaries,summaryKeys));
const grouped={};
for(const s of summaries){const k=s.assetClass+"|"+s.side+"|"+s.fibLevel;(grouped[k]??=[]).push(s);}
const aggregate=Object.entries(grouped).map(([key,rows])=>({group:key,symbols:rows.length,trades:rows.reduce((n,r)=>n+r.trades,0),wins:rows.reduce((n,r)=>n+r.wins,0),winRate:rows.reduce((n,r)=>n+r.wins,0)/(rows.reduce((n,r)=>n+r.trades,0)||1),netR:rows.reduce((n,r)=>n+r.netR,0),avgNetR:rows.reduce((n,r)=>n+r.netR,0)/(rows.reduce((n,r)=>n+r.trades,0)||1)}));
await fs.writeFile(path.join(OUT_DIR,"aggregate.json"),JSON.stringify({method:{timeframe:"5m",ema:"EMA 8",pivotBarsEachSide:PIVOT,trend:"two lower highs + two lower lows for short; inverse for long",entry:"fib retracement level touch + rejection candle closing beyond EMA8; entry on confirmation candle break within 5 bars",stop:"last confirmed swing extreme",tp1:"prior impulse extreme",tp2:"100% impulse projection beyond TP1",partialExit:"50% at TP1, 50% at TP2",sameCandle:"stop has priority",feesPerSide:FEE_PER_SIDE,slippagePerSide:SLIPPAGE_PER_SIDE,roundTripCostPct:COST_PER_ROUND_TRIP*100,notes:["Pivot width of 3 bars is a mechanical swing definition because the screenshots do not specify a pivot width.","TP1/TP2 operationalize the screenshots' prior-swing and next-support/next-lower-low language; TP2 uses a 100% impulse projection as a reproducible proxy."]},aggregate,symbolSummaries:summaries},null,2)+"\n");
console.log(JSON.stringify({symbols:manifest.results.map(x=>x.symbol),trades:allTrades.length,summary:summaries,aggregate},null,2));
