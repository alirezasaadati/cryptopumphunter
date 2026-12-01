// Research-only AMD + FVG detector and deterministic candle backtester.
// Candle shape: { time, open, high, low, close, volume } (time in ms).
export const DEFAULTS = Object.freeze({
  rangeBars: 16, minRangeBars: 8, maxRangeAtr: 3.5,
  sweepBufferAtr: 0.05, displacementBodyAtr: 1.2,
  maxBarsToDisplace: 4, maxBarsToRetest: 12,
  stopBufferAtr: 0.15, minRR: 1.5, maxHoldBars: 96,
  feeBpsPerSide: 5, slippageBpsPerSide: 2,
  onePositionPerSymbol: true
});

const mean = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : 0;
export function atr(candles, end, period=14) {
  if (end < period) return null;
  const tr=[];
  for(let i=end-period+1;i<=end;i++){
    const p=candles[i-1]?.close, c=candles[i];
    if(!c || !Number.isFinite(p)) return null;
    tr.push(Math.max(c.high-c.low,Math.abs(c.high-p),Math.abs(c.low-p)));
  }
  return mean(tr);
}
export function ema(values, period) {
  if(values.length<period) return null;
  const k=2/(period+1); let v=mean(values.slice(0,period));
  for(let i=period;i<values.length;i++) v=values[i]*k+v*(1-k);
  return v;
}
function valid(c){return c && [c.time,c.open,c.high,c.low,c.close].every(Number.isFinite) && c.high>=c.low;}
function contextAllows(direction, context) {
  if(!context || context.length<55) return true;
  const closes=context.map(x=>x.close);
  const fast=ema(closes,20), slow=ema(closes,50);
  return direction==='LONG' ? fast>slow : fast<slow;
}
function rangeAt(candles, end, n) {
  const s=candles.slice(end-n,end);
  return { high:Math.max(...s.map(x=>x.high)), low:Math.min(...s.map(x=>x.low)) };
}

// Detect only after the FVG has formed and a later candle retests its midpoint.
// The caller must pass only candles available at the decision timestamp.
export function detectSetup(candles, index, direction, context=null, config={}) {
  const p={...DEFAULTS,...config};
  if(index>=candles.length || index<Math.max(p.rangeBars+14,60)) return null;
  if(!contextAllows(direction,context)) return null;
  const a=atr(candles,index-1,14); if(!a) return null;
  const r=rangeAt(candles,index-p.maxBarsToRetest-p.maxBarsToDisplace-2,p.rangeBars);
  // Find the most recent completed sweep, then its first valid displacement/FVG.
  const sweepStart=Math.max(p.rangeBars+14,index-p.maxBarsToRetest-p.maxBarsToDisplace-3);
  for(let s=index-1;s>=sweepStart;s--){
    const sa=atr(candles,s,14); if(!sa) continue;
    const rr=rangeAt(candles,s-p.rangeBars,p.rangeBars);
    if((rr.high-rr.low)>sa*p.maxRangeAtr) continue;
    const sc=candles[s];
    const swept=direction==='LONG'
      ? sc.low<rr.low-sa*p.sweepBufferAtr && sc.close>rr.low
      : sc.high>rr.high+sa*p.sweepBufferAtr && sc.close<rr.high;
    if(!swept) continue;
    const extreme=direction==='LONG'?sc.low:sc.high;
    const stop=direction==='LONG'?extreme-sa*p.stopBufferAtr:extreme+sa*p.stopBufferAtr;
    for(let d=s+1;d<=Math.min(s+p.maxBarsToDisplace,index-2);d++){
      const dc=candles[d], body=Math.abs(dc.close-dc.open);
      const displacement=direction==='LONG'
        ? dc.close>dc.open && body>=sa*p.displacementBodyAtr && dc.close>sc.high
        : dc.close<dc.open && body>=sa*p.displacementBodyAtr && dc.close<sc.low;
      if(!displacement) continue;
      // Three-candle imbalance: current candle does not overlap candle two bars earlier.
      const left=candles[d-2];
      const fvg=direction==='LONG'
        ? {low:left.high,high:dc.low}
        : {low:dc.high,high:left.low};
      if(fvg.high<=fvg.low) continue;
      const entry=(fvg.low+fvg.high)/2;
      const target=direction==='LONG'?rr.high:rr.low;
      const risk=Math.abs(entry-stop), reward=direction==='LONG'?target-entry:entry-target;
      if(risk<=0 || reward/risk<p.minRR) continue;
      // Only first retest after FVG creation; never fill on the creation candle.
      for(let t=d+1;t<=Math.min(d+p.maxBarsToRetest,index);t++){
        const tc=candles[t];
        const touched=tc.low<=fvg.high && tc.high>=fvg.low;
        if(!touched) continue;
        if(t!==index) break; // if first retest passed without fill, invalidate this setup
        return {direction,sweepIndex:s,displacementIndex:d,entryIndex:t,
          entry,stop,target,rangeHigh:rr.high,rangeLow:rr.low,
          manipulationExtreme:extreme,fvg,atr:sa,rr:reward/risk};
      }
      break;
    }
  }
  return null;
}

export function simulateTrade(candles, setup, config={}) {
  const p={...DEFAULTS,...config};
  const dir=setup.direction==='LONG'?1:-1, risk=Math.abs(setup.entry-setup.stop);
  const fee=(p.feeBpsPerSide||0)/10000, slip=(p.slippageBpsPerSide||0)/10000;
  const entry=setup.entry*(1+dir*slip);
  for(let i=setup.entryIndex+1;i<Math.min(candles.length,setup.entryIndex+1+p.maxHoldBars);i++){
    const c=candles[i];
    const stopHit=dir===1?c.low<=setup.stop:c.high>=setup.stop;
    const targetHit=dir===1?c.high>=setup.target:c.low<=setup.target;
    if(stopHit || targetHit){
      const win=targetHit&&!stopHit;
      const exit=win?setup.target:setup.stop;
      const gross=dir*(exit-entry)/risk;
      const costs=((entry+exit)*fee+(entry+exit)*slip)/risk;
      return { ...setup, exitIndex:i, exit, outcome:win?'WIN':'STOP', grossR:gross, costsR:costs, netR:gross-costs, barsHeld:i-setup.entryIndex };
    }
  }
  const i=Math.min(candles.length-1,setup.entryIndex+p.maxHoldBars);
  const exit=candles[i].close, gross=dir*(exit-entry)/risk;
  const costs=((entry+exit)*fee+(entry+exit)*slip)/risk;
  return {...setup,exitIndex:i,exit,outcome:'TIMEOUT',grossR:gross,costsR:costs,netR:gross-costs,barsHeld:i-setup.entryIndex};
}

export function runBacktest(candles, direction, config={}, contextCandles=[]) {
  const p={...DEFAULTS,...config}, trades=[]; let i=60;
  while(i<candles.length-1){
    const closedContext=contextCandles.filter(c=>c.time+3600000<=candles[i].time);\n    const setup=detectSetup(candles,i,direction,closedContext,p);
    if(!setup){i++;continue;}
    const trade=simulateTrade(candles,setup,p); trades.push(trade);
    i=Math.max(i+1,trade.exitIndex+1);
  }
  const wins=trades.filter(t=>t.netR>0), losses=trades.filter(t=>t.netR<=0);
  const grossWin=wins.reduce((s,t)=>s+t.netR,0), grossLoss=-losses.reduce((s,t)=>s+t.netR,0);
  let equity=0,peak=0,maxDD=0;
  for(const t of trades){equity+=t.netR;peak=Math.max(peak,equity);maxDD=Math.max(maxDD,peak-equity);}
  return {direction,trades:trades.length,wins:wins.length,stops:trades.filter(t=>t.outcome==='STOP').length,
    timeouts:trades.filter(t=>t.outcome==='TIMEOUT').length,winRate:trades.length?wins.length/trades.length:0,
    expectancyR:trades.length?mean(trades.map(t=>t.netR)):0,
    profitFactor:grossLoss?grossWin/grossLoss:(grossWin?Infinity:0),maxDrawdownR:maxDD,
    averageWinR:wins.length?mean(wins.map(t=>t.netR)):0,
    averageLossR:losses.length?mean(losses.map(t=>t.netR)):0,tradesLedger:trades};
}
