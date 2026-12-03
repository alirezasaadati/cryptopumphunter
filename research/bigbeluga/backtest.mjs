import { DEFAULTS, trendFilter2Pole, kalmanTrendLevels, lastConfirmedSwing } from "./indicators.mjs";

const KST = { rocPeriods:[10,15,20,30], smooth:[10,10,10,15], weights:[1,2,3,4], signal:9, ema:200 };
const mean = (a, end, n) => {
  if (end - n + 1 < 0) return NaN;
  let s=0; for(let i=end-n+1;i<=end;i++){ if(!Number.isFinite(a[i])) return NaN; s+=a[i]; }
  return s/n;
};
function kstSignals(candles) {
  const close=candles.map(x=>Number(x.close)), ema=[], alpha=2/(KST.ema+1);
  ema[0]=close[0]; for(let i=1;i<close.length;i++) ema[i]=alpha*close[i]+(1-alpha)*ema[i-1];
  const rocs=KST.rocPeriods.map(p=>close.map((v,i)=>i>=p?(v/close[i-p]-1)*100:NaN));
  const kst=close.map((_,i)=>{let v=0; for(let j=0;j<rocs.length;j++){const s=mean(rocs[j],i,KST.smooth[j]);if(!Number.isFinite(s))return NaN;v+=KST.weights[j]*s;}return v;});
  const sig=close.map((_,i)=>mean(kst,i,KST.signal));
  return candles.map((_,i)=>i===0?0:(kst[i-1]<=sig[i-1]&&kst[i]>sig[i]&&close[i]>ema[i]?1:kst[i-1]>=sig[i-1]&&kst[i]<sig[i]&&close[i]<ema[i]?-1:0));
}

function buildSignals(candles) {
  const tf=trendFilter2Pole(candles), kal=kalmanTrendLevels(candles), kst=kstSignals(candles);
  const out={baseline:[],trendFilter:[],kalman:[],newPair:[],combined:[]};
  for(let i=1;i<candles.length;i++){
    const tfDir=tf[i].long?1:tf[i].short?-1:0;
    const kDir=kal[i].longSignal?1:kal[i].shortSignal?-1:0;
    const tfState=tf[i].trend, kState=kal[i].trend;
    // Standalone entries: first confirmed bar on which the indicator's direction changes.
    const tfEntry=tfDir;
    const kalEntry=kDir;
    // Paired new-indicator entry: a fresh trigger from either component, with the other confirming direction.
    const pair=(tfEntry && tfState===tfEntry && kState===tfEntry)?tfEntry:
      (kalEntry && tfState===kalEntry && kState===kalEntry)?kalEntry:0;
    // Combined strategy: existing KST/EMA200 trigger, confirmed by both BigBeluga trend states.
    const combined=kst[i] && tfState===kst[i] && kState===kst[i] ? kst[i] : 0;
    if(kst[i]) out.baseline.push({index:i,side:kst[i]===1?"LONG":"SHORT"});
    if(tfEntry) out.trendFilter.push({index:i,side:tfEntry===1?"LONG":"SHORT"});
    if(kalEntry) out.kalman.push({index:i,side:kalEntry===1?"LONG":"SHORT"});
    if(pair) out.newPair.push({index:i,side:pair===1?"LONG":"SHORT"});
    if(combined) out.combined.push({index:i,side:combined===1?"LONG":"SHORT"});
  }
  return out;
}

function simulate(candles, entries, opts) {
  const { feeRate=0.0004, slippageRate=0.0002, maxBars=240 }=opts;
  const trades=[]; let busyUntil=-1;
  for(const signal of entries){
    const i=signal.index;
    if(i<=busyUntil || i+1>=candles.length) continue;
    const side=signal.side, fill=Number(candles[i+1].open);
    const pivot=lastConfirmedSwing(candles,i,side);
    if(!pivot) continue;
    const risk=side==="LONG"?fill-pivot.price:pivot.price-fill;
    if(!(risk>0) || !Number.isFinite(risk)) continue;
    const stop=pivot.price, target=side==="LONG"?fill+risk:fill-risk;
    let exit=null, exitIndex=-1, resultR=0;
    const end=Math.min(candles.length-1,i+1+maxBars);
    for(let j=i+1;j<=end;j++){
      const c=candles[j], o=Number(c.open), h=Number(c.high), l=Number(c.low);
      const stopHit=side==="LONG"?l<=stop:h>=stop;
      const targetHit=side==="LONG"?h>=target:l<=target;
      if(stopHit || targetHit){
        // Conservative same-bar ambiguity rule: stop wins if both levels are touched.
        if(stopHit){exit=stop;resultR=-1;}
        else {exit=target;resultR=1;}
        exitIndex=j; break;
      }
    }
    if(exitIndex<0) continue; // open positions at dataset end are excluded.
    const gross=side==="LONG"?(exit-fill)/risk:(fill-exit)/risk;
    const roundTripCost=(fill+exit)*(feeRate+slippageRate)/risk;
    const net=gross-roundTripCost;
    trades.push({side,signalTime:Number(candles[i].time),entryTime:Number(candles[i+1].time),exitTime:Number(candles[exitIndex].time),entry:fill,stop,target,exit,grossR:gross,netR:net,exitReason:resultR<0?"STOP":"TARGET",barsHeld:exitIndex-i});
    busyUntil=exitIndex;
  }
  return trades;
}
function metrics(trades){
  const n=trades.length, wins=trades.filter(t=>t.netR>0), losses=trades.filter(t=>t.netR<=0);
  const sum=a=>a.reduce((s,x)=>s+x.netR,0);
  let equity=0,peak=0,maxDd=0;
  for(const t of trades){equity+=t.netR;peak=Math.max(peak,equity);maxDd=Math.max(maxDd,peak-equity);}
  const grossProfit=wins.reduce((s,t)=>s+t.netR,0),grossLoss=Math.abs(losses.reduce((s,t)=>s+t.netR,0));
  return {trades:n,wins:wins.length,losses:losses.length,winRate:n?wins.length/n:0,netR:sum(trades),avgR:n?sum(trades)/n:0,profitFactor:grossLoss?grossProfit/grossLoss:null,maxDrawdownR:maxDd};
}

export function runBacktest(candles, opts={}){
  const clean=candles.filter(c=>[c.time,c.open,c.high,c.low,c.close].every(v=>Number.isFinite(Number(v)))).sort((a,b)=>Number(a.time)-Number(b.time));
  const unique=clean.filter((c,i)=>!i||Number(c.time)!==Number(clean[i-1].time));
  const signals=buildSignals(unique), report={symbol:opts.symbol||"UNKNOWN",bars:unique.length,from:unique[0]?.time??null,to:unique.at(-1)?.time??null,strategies:{}};
  for(const [name,entries] of Object.entries(signals)){
    const trades=simulate(unique,entries,opts);
    report.strategies[name]={...metrics(trades),trades};
  }
  return report;
}

export { buildSignals, simulate, metrics };
