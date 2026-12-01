// M15 liquidity sweep -> M1 CHoCH -> M1 FVG -> M5 opposing order block target.
// Closed candles only. Entry is the 50% FVG level; stop is the M15 sweep extreme.
export function pivots(c, left=2, right=2) {
  const out=[];
  for(let i=left;i<c.length-right;i++){
    let hi=true,lo=true;
    for(let k=i-left;k<=i+right;k++){
      if(k===i)continue;
      if(c[k].high>=c[i].high)hi=false;
      if(c[k].low<=c[i].low)lo=false;
    }
    if(hi||lo)out.push({i,confirmedAt:i+right,time:c[i].time,high:hi?c[i].high:null,low:lo?c[i].low:null});
  }
  return out;
}
function lastConfirmedPivotBefore(ps, idx, field) {
  for(let i=ps.length-1;i>=0;i--)
    if(ps[i].confirmedAt<idx&&ps[i][field]!=null)return ps[i];
  return null;
}
export function detectSweeps(m15){
  const ps=pivots(m15,2,2), out=[];
  for(let i=5;i<m15.length;i++){
    const low=lastConfirmedPivotBefore(ps,i,'low');
    const high=lastConfirmedPivotBefore(ps,i,'high');
    const c=m15[i];
    const longSweep=low&&c.low<low.low&&c.close>low.low;
    const shortSweep=high&&c.high>high.high&&c.close<high.high;
    // A candle sweeping both sides has no unambiguous directional intent.
    if(longSweep===shortSweep)continue;
    if(longSweep)out.push({direction:'LONG',index:i,time:c.time,level:low.low,extreme:c.low});
    else if(shortSweep)out.push({direction:'SHORT',index:i,time:c.time,level:high.high,extreme:c.high});
  }
  return out;
}
export function findOpposingObTarget({m5,direction,entry,fvgCloseTime}){
  const p5=pivots(m5,2,2),candidates=[];
  // A valid M5 OB must precede a close through an already-confirmed M5 swing.
  // LONG target: last bullish candle before bearish structure break.
  // SHORT target: last bearish candle before bullish structure break.
  for(let j=5;j<m5.length&&m5[j].time+300000<=fvgCloseTime;j++){
    const ref=lastConfirmedPivotBefore(p5,j,direction==='LONG'?'low':'high');
    if(!ref)continue;
    const structureBreak=direction==='LONG'?m5[j].close<ref.low:m5[j].close>ref.high;
    if(!structureBreak)continue;
    for(let k=j-1;k>=1;k--){
      const ob=m5[k],bullish=ob.close>ob.open;
      const isOpposing=direction==='LONG'?bullish:!bullish;
      if(!isOpposing)continue;
      if(ob.time+300000>fvgCloseTime)continue;
      // The near edge is the first boundary price meets when approaching from entry.
      const level=direction==='LONG'?ob.low:ob.high;
      if(direction==='LONG'?level>entry:level<entry)
        candidates.push({level,time:ob.time,confirmedAt:m5[j].time+300000,breakLevel:ref[direction==='LONG'?'low':'high']});
      break;
    }
  }
  if(!candidates.length)return null;
  candidates.sort((a,b)=>direction==='LONG'?a.level-b.level:b.level-a.level);
  return candidates[0];
}
export function findSetup({m15,m1,m5,feeBpsPerSide=5,slippageBpsPerSide=2}){
  const sweeps=detectSweeps(m15),p1=pivots(m1,2,2),setups=[];
  for(const sw of sweeps){
    const start=m1.findIndex(x=>x.time>=sw.time+900000);
    if(start<0)continue;
    let choch=-1,broken=null;
    for(let i=Math.max(start,5);i<m1.length-3;i++){
      const ref=lastConfirmedPivotBefore(p1,i,sw.direction==='LONG'?'high':'low');
      if(!ref)continue;
      if(sw.direction==='LONG'?m1[i].close>ref.high:m1[i].close<ref.low){choch=i;broken=ref;break;}
    }
    if(choch<0)continue;
    let fvg=null;
    for(let i=choch+1;i<m1.length;i++){
      const a=m1[i-2],c=m1[i];
      if(sw.direction==='LONG'&&c.low>a.high){fvg={index:i,low:a.high,high:c.low};break;}
      if(sw.direction==='SHORT'&&c.high<a.low){fvg={index:i,low:c.high,high:a.low};break;}
    }
    if(!fvg)continue;
    const entry=(fvg.low+fvg.high)/2,stop=sw.extreme;
    const risk=Math.abs(entry-stop);
    if(!risk||(sw.direction==='LONG'?stop>=entry:stop<=entry))continue;
    const fvgTime=m1[fvg.index].time,fvgCloseTime=fvgTime+60000;
    const ob=findOpposingObTarget({m5,direction:sw.direction,entry,fvgCloseTime});
    if(!ob)continue;
    const target=ob.level,reward=Math.abs(target-entry),rr=reward/risk;
    if(rr<=0)continue;
    setups.push({symbol:null,direction:sw.direction,sweepTime:sw.time,sweepLevel:sw.level,sweepExtreme:sw.extreme,
      chochTime:m1[choch].time,chochLevel:broken[sw.direction==='LONG'?'high':'low'],
      fvgTime,fvgLow:fvg.low,fvgHigh:fvg.high,entry,stop,target,obTime:ob.time,obConfirmedAt:ob.confirmedAt,rr,
      feeBpsPerSide,slippageBpsPerSide,entryIndex:fvg.index});
  }
  return setups.sort((a,b)=>a.entryIndex-b.entryIndex);
}
export function simulate(m1,s){
  let entered=false,entryIndex=-1;
  for(let i=s.entryIndex+1;i<m1.length;i++){
    const c=m1[i];
    if(!entered){
      const entryHit=s.direction==='LONG'?c.low<=s.entry:c.high>=s.entry;
      if(!entryHit)continue;
      entered=true;entryIndex=i;
      const stopHit=s.direction==='LONG'?c.low<=s.stop:c.high>=s.stop;
      // If entry and stop occur in one candle, assume the adverse sequence.
      if(stopHit)return finish(s,m1,entryIndex,i,'STOP');
      // Do not award a target in the entry candle: intrabar order is unknowable.
      continue;
    }
    const stopHit=s.direction==='LONG'?c.low<=s.stop:c.high>=s.stop;
    const targetHit=s.direction==='LONG'?c.high>=s.target:c.low<=s.target;
    if(stopHit||targetHit)return finish(s,m1,entryIndex,i,stopHit?'STOP':'TARGET');
  }
  return entered?{...s,outcome:'OPEN',entryTime:m1[entryIndex].time,_entryIndex:entryIndex,_exitIndex:Infinity}:{...s,outcome:'NO_FILL',_entryIndex:null,_exitIndex:null};
}
function finish(s,m1,entryIndex,exitIndex,outcome){
  const gross=(s.direction==='LONG'?1:-1)*((outcome==='STOP'?s.stop:s.target)-s.entry)/Math.abs(s.entry-s.stop);
  const cost=(2*s.feeBpsPerSide+2*s.slippageBpsPerSide)/10000*Math.abs(s.entry)/Math.abs(s.entry-s.stop);
  return {...s,outcome,entryTime:m1[entryIndex].time,exitTime:m1[exitIndex].time,
    grossR:gross,netR:gross-cost,holdMinutes:(m1[exitIndex].time-m1[entryIndex].time)/60000,
    _entryIndex:entryIndex,_exitIndex:exitIndex};
}
export function backtest({m15,m1,m5,feeBpsPerSide=5,slippageBpsPerSide=2}){
  const setups=findSetup({m15,m1,m5,feeBpsPerSide,slippageBpsPerSide});
  const trades=[];let blockedUntil=-1;
  for(const s of setups){
    if(s.entryIndex<=blockedUntil)continue;
    const t=simulate(m1,s);
    if(t.outcome==='NO_FILL')continue;
    trades.push(t);
    // One live position per symbol at a time; an open position blocks later setups.
    blockedUntil=t._exitIndex;
  }
  const closed=trades.filter(x=>x.outcome==='STOP'||x.outcome==='TARGET');
  const wins=closed.filter(x=>x.netR>0),sum=xs=>xs.reduce((a,x)=>a+x.netR,0);
  const grossWin=closed.filter(x=>x.netR>0).reduce((a,x)=>a+x.netR,0);
  const grossLoss=Math.abs(closed.filter(x=>x.netR<0).reduce((a,x)=>a+x.netR,0));
  let eq=0,peak=0,maxDD=0;
  for(const t of closed){eq+=t.netR;peak=Math.max(peak,eq);maxDD=Math.max(maxDD,peak-eq);}
  const ledger=trades.map(({_entryIndex,_exitIndex,...t})=>t);
  return {setups:setups.length,executed:trades.length,trades:closed.length,wins:wins.length,losses:closed.length-wins.length,
    winRate:closed.length?wins.length/closed.length:0,expectancyR:closed.length?sum(closed)/closed.length:0,
    profitFactor:grossLoss?grossWin/grossLoss:null,netR:sum(closed),maxDrawdownR:maxDD,
    open:trades.filter(x=>x.outcome==='OPEN').length,ledger};
}
