// BTC-regime-filtered 1m scalp engine. Pure functions; closed candles only.
export const SCALP_CONFIG = Object.freeze({
  btcTrendTimeframe: "15m", btcConfirmTimeframe: "5m",
  trendEmaFast: 50, trendEmaSlow: 200, confirmEma: 20,
  entryEma: 20, atrLength: 14, pullbackLookback: 3,
  pullbackAtr: 0.25, stopLookback: 8, stopAtrBuffer: 0.1,
  minRiskAtr: 0.3, maxRiskAtr: 1.5, targetR: 1.2,
  maxHoldingBars: 5, takerFeeFallback: 0.0004, slippagePerSide: 0.0003
});

function valid(c) {
  return c && [c.open,c.high,c.low,c.close].every(v => Number.isFinite(Number(v)) && Number(v)>0) &&
    Number(c.high)>=Number(c.low);
}
export function ema(values, length) {
  const out=new Array(values.length).fill(NaN), a=2/(length+1);
  let seed=-1;
  for(let i=0;i<values.length;i++) if(Number.isFinite(values[i])) {seed=i;break;}
  if(seed<0) return out;
  out[seed]=values[seed];
  for(let i=seed+1;i<values.length;i++) out[i]=a*values[i]+(1-a)*out[i-1];
  return out;
}
export function atr(candles, length=14) {
  const tr=new Array(candles.length).fill(NaN), out=new Array(candles.length).fill(NaN);
  for(let i=1;i<candles.length;i++) {
    if(!valid(candles[i])||!valid(candles[i-1])) continue;
    tr[i]=Math.max(candles[i].high-candles[i].low,
      Math.abs(candles[i].high-candles[i-1].close),
      Math.abs(candles[i].low-candles[i-1].close));
    if(i>=length) {
      const xs=tr.slice(i-length+1,i+1);
      if(xs.every(Number.isFinite)) out[i]=xs.reduce((a,b)=>a+b,0)/length;
    }
  }
  return out;
}
function trendAt(candles, index, fastLength, slowLength) {
  if(!Array.isArray(candles)||index<slowLength+4||index>=candles.length) return "NEUTRAL";
  const closes=candles.map(c=>Number(c.close));
  const fast=ema(closes,fastLength), slow=ema(closes,slowLength);
  if(!valid(candles[index])||![fast[index],slow[index],fast[index-4]].every(Number.isFinite)) return "NEUTRAL";
  const up=candles[index].close>fast[index]&&fast[index]>slow[index]&&fast[index]>fast[index-4];
  const down=candles[index].close<fast[index]&&fast[index]<slow[index]&&fast[index]<fast[index-4];
  return up?"LONG":down?"SHORT":"NEUTRAL";
}
function confirmAt(candles,index,side) {
  if(!Array.isArray(candles)||index<24||index>=candles.length) return false;
  const values=candles.map(c=>Number(c.close)), e=ema(values,20);
  if(!Number.isFinite(e[index])||!Number.isFinite(e[index-3])) return false;
  return side==="LONG"
    ? candles[index].close>e[index]&&e[index]>e[index-3]
    : candles[index].close<e[index]&&e[index]<e[index-3];
}
// index15/index5 must point to the latest fully closed candles at decision time.
export function classifyBtcRegime(candles15m,candles5m,index15=candles15m.length-1,index5=candles5m.length-1) {
  const major=trendAt(candles15m,index15,50,200);
  if(major==="NEUTRAL"||!confirmAt(candles5m,index5,major)) return {side:"NEUTRAL",major,confirmed:false};
  return {side:major,major,confirmed:true};
}
export function isSymbolAligned(candles15m,candles5m,side,index15=candles15m.length-1,index5=candles5m.length-1) {
  if(!["LONG","SHORT"].includes(side)) return false;
  return trendAt(candles15m,index15,20,50)===side&&confirmAt(candles5m,index5,side);
}
function recentExtreme(candles,index,side,lookback) {
  const start=Math.max(0,index-lookback);
  const slice=candles.slice(start,index);
  if(!slice.length||!slice.every(valid)) return null;
  return side==="LONG"?Math.min(...slice.map(c=>c.low)):Math.max(...slice.map(c=>c.high));
}
// One confirmed 1m entry candidate; actual simulated fill is next candle open.
const preparedCache = new WeakMap();
export function prepareScalpSeries(candles, overrides={}) {
  const cfg={...SCALP_CONFIG,...overrides};
  const closes=candles.map(c=>Number(c.close));
  return {ema:ema(closes,cfg.entryEma),atr:atr(candles,cfg.atrLength)};
}
export function findScalpEntry(candles,index,side,overrides={},prepared=null) {
  const cfg={...SCALP_CONFIG,...overrides};
  if(!Array.isArray(candles)||!["LONG","SHORT"].includes(side)||index<30||index>=candles.length-1) return null;
  const checkFrom=Math.max(0,index-Math.max(cfg.stopLookback,cfg.pullbackLookback)-2);
  if(!candles.slice(checkFrom,index+2).every(valid)) return null;
  const series=prepared||preparedCache.get(candles)||prepareScalpSeries(candles,cfg);
  if(!prepared) preparedCache.set(candles,series);
  const e=series.ema, a=series.atr;
  const c=candles[index], atrNow=a[index], emaNow=e[index];
  if(!Number.isFinite(atrNow)||atrNow<=0||!Number.isFinite(emaNow)) return null;
  const from=Math.max(1,index-cfg.pullbackLookback+1);
  let touched=false;
  for(let j=from;j<=index;j++) {
    if(candles[j].low<=e[j]+cfg.pullbackAtr*a[j]&&candles[j].high>=e[j]-cfg.pullbackAtr*a[j]) touched=true;
  }
  if(!touched) return null;
  const previous=candles[index-1];
  const confirmed=side==="LONG"
    ? c.close>c.open&&c.close>previous.high&&c.close>emaNow
    : c.close<c.open&&c.close<previous.low&&c.close<emaNow;
  if(!confirmed) return null;
  const extreme=recentExtreme(candles,index,side,cfg.stopLookback);
  if(!Number.isFinite(extreme)) return null;
  const stop=side==="LONG"?extreme-cfg.stopAtrBuffer*atrNow:extreme+cfg.stopAtrBuffer*atrNow;
  const entry=candles[index+1].open, risk=side==="LONG"?entry-stop:stop-entry;
  if(!(risk>0)||risk<cfg.minRiskAtr*atrNow||risk>cfg.maxRiskAtr*atrNow) return null;
  return {side,signalIndex:index,entryIndex:index+1,entry,stop,
    target:side==="LONG"?entry+cfg.targetR*risk:entry-cfg.targetR*risk,
    risk,atr:atrNow,targetR:cfg.targetR,maxHoldingBars:cfg.maxHoldingBars};
}
export function simulateScalpTrade(candles,setup,options={}) {
  const fee=Number(options.takerFeeRate??SCALP_CONFIG.takerFeeFallback);
  const slip=Number(options.slippagePerSide??SCALP_CONFIG.slippagePerSide);
  const maxBars=Number(options.maxHoldingBars??setup.maxHoldingBars??SCALP_CONFIG.maxHoldingBars);
  if(!setup||!Number.isFinite(fee)||fee<0||!Number.isFinite(slip)||slip<0||maxBars<1) return null;
  const dir=setup.side==="LONG"?1:-1, end=Math.min(candles.length-1,setup.entryIndex+maxBars-1);
  for(let i=setup.entryIndex;i<=end;i++) {
    const c=candles[i]; if(!valid(c)) return null;
    const stopHit=setup.side==="LONG"?c.low<=setup.stop:c.high>=setup.stop;
    const targetHit=setup.side==="LONG"?c.high>=setup.target:c.low<=setup.target;
    let exit,reason;
    if(stopHit) {
      exit=setup.side==="LONG"&&c.open<=setup.stop?c.open:
        setup.side==="SHORT"&&c.open>=setup.stop?c.open:setup.stop;
      reason="STOP";
    } else if(targetHit) {
      exit=setup.side==="LONG"&&c.open>=setup.target?c.open:
        setup.side==="SHORT"&&c.open<=setup.target?c.open:setup.target;
      reason="TARGET";
    } else if(i===end) {exit=c.close;reason="TIME";}
    else continue;
    const gross=dir*(exit-setup.entry)/setup.entry;
    const costs=(fee+slip)*(setup.entry+exit)/setup.entry;
    const netR=(gross-costs)/(setup.risk/setup.entry);
    return {exitIndex:i,exit,reason,grossR:gross/(setup.risk/setup.entry),netR,
      holdingBars:i-setup.entryIndex+1,feesAndSlippageR:costs/(setup.risk/setup.entry)};
  }
  return null;
}

// Research-only module: no exchange order placement or production bindings.

// Precomputed EMA/ATR arrays are reusable across every minute in a historical run.
