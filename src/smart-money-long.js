// Experimental Smart Money Long strategy. Isolated from all live signal engines.
export const SMART_MONEY_LONG_CONFIG = Object.freeze({
  MIN_4H_CANDLES: 30,
  MIN_1D_CANDLES: 20,
  MIN_15M_CANDLES: 80,
  PIVOT_LEFT: 2,
  PIVOT_RIGHT: 2,
  SWEEP_LOOKBACK: 32,
  MAX_RISK_PCT: 0.06,
  MIN_RISK_PCT: 0.0015,
  MIN_SCORE: 80,
  MIN_REWARD_RISK: 2,
  TARGET_R_MULTIPLES: [2, 3],
  VOLUME_MULTIPLIER: 1.5,
  DISPLACEMENT_MULTIPLIER: 1.3
});

const finite = value => Number.isFinite(Number(value));
export function validateSmartMoneyCandles(candles, minimum = 1) {
  if (!Array.isArray(candles) || candles.length < minimum) return false;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || ![c.time,c.open,c.high,c.low,c.close,c.volume ?? 0].every(finite) ||
      c.time <= 0 || c.open <= 0 || c.low <= 0 || c.high < Math.max(c.open,c.close) ||
      c.low > Math.min(c.open,c.close) || c.volume < 0 ||
      (i && c.time <= candles[i-1].time)) return false;
  }
  return true;
}

export function findConfirmedPivots(candles, left = 2, right = 2) {
  const highs = [], lows = [];
  if (!validateSmartMoneyCandles(candles, left + right + 3)) return { highs, lows };
  for (let i=left; i<candles.length-right; i++) {
    const c=candles[i], before=candles.slice(i-left,i), after=candles.slice(i+1,i+right+1);
    if (before.every(x=>c.high>x.high) && after.every(x=>c.high>=x.high))
      highs.push({index:i,time:c.time,price:c.high,confirmedAt:i+right});
    if (before.every(x=>c.low<x.low) && after.every(x=>c.low<=x.low))
      lows.push({index:i,time:c.time,price:c.low,confirmedAt:i+right});
  }
  return {highs,lows};
}

export function classifySmartMoneyTrend(candles) {
  const {highs,lows}=findConfirmedPivots(candles);
  const h=highs.slice(-2), l=lows.slice(-2);
  if (h.length<2 || l.length<2) return "UNKNOWN";
  if (h[1].price>h[0].price && l[1].price>l[0].price) return "BULLISH";
  if (h[1].price<h[0].price && l[1].price<l[0].price) return "BEARISH";
  return "RANGE";
}

const median = values => {
  const a=values.filter(x=>Number.isFinite(x)&&x>0).sort((x,y)=>x-y);
  if (!a.length) return 0;
  const m=Math.floor(a.length/2);
  return a.length%2?a[m]:(a[m-1]+a[m])/2;
};
const average = values => values.length ? values.reduce((a,b)=>a+b,0)/values.length : 0;
const candleBody = c => Math.abs(c.close-c.open);
const isBull = c => c.close>c.open;

function findLiquiditySweep(candles) {
  const start=Math.max(5,candles.length-SMART_MONEY_LONG_CONFIG.SWEEP_LOOKBACK);
  for(let i=candles.length-3;i>=start;i--) {
    // Only pivots confirmed before the sweep candle are eligible.
    const prior=findConfirmedPivots(candles.slice(0,i-SMART_MONEY_LONG_CONFIG.PIVOT_RIGHT));
    const support=prior.lows.at(-1);
    if(!support || support.index>=i-2) continue;
    const c=candles[i];
    if(c.low<support.price && c.close>support.price) {
      return {index:i,level:support.price,low:c.low,time:c.time};
    }
  }
  return null;
}

function findChoch(candles, sweep) {
  const prior=findConfirmedPivots(candles.slice(0,sweep.index));
  const resistance=prior.highs.at(-1);
  if(!resistance) return null;
  const priorBodies=candles.slice(Math.max(0,sweep.index-20),sweep.index).map(candleBody);
  const typicalBody=median(priorBodies);
  for(let i=sweep.index+1;i<candles.length-2;i++) {
    const c=candles[i];
    const displacement=isBull(c) && c.close>resistance.price &&
      candleBody(c)>=typicalBody*SMART_MONEY_LONG_CONFIG.DISPLACEMENT_MULTIPLIER;
    if(displacement) return {index:i,level:resistance.price,time:c.time,bodyRatio:typicalBody?candleBody(c)/typicalBody:0};
  }
  return null;
}

function findBullishFvg(candles, afterIndex) {
  for(let i=afterIndex+2;i<candles.length-1;i++) {
    const left=candles[i-2], right=candles[i];
    if(right.low>left.high) return {index:i,low:left.high,high:right.low,time:right.time};
  }
  return null;
}

function findFvgRetest(candles, fvg) {
  // Emit only on the currently closed candle; old retests must not be replayed.
  const i=candles.length-1;
  if(i<=fvg.index) return null;
  const c=candles[i];
  const touched=c.low<=fvg.high && c.high>=fvg.low;
  return touched && isBull(c) && c.close>fvg.low
    ? {index:i,time:c.time,entry:c.close,low:c.low,volume:c.volume}
    : null;
}

function averageVolume(candles, endIndex, count=20) {
  return average(candles.slice(Math.max(0,endIndex-count),endIndex).map(c=>c.volume).filter(v=>v>0));
}
function atr(candles, endIndex, period=14) {
  const rows=candles.slice(Math.max(1,endIndex-period+1),endIndex+1);
  const trs=rows.map((c,j)=>{
    const prev=candles[Math.max(0,endIndex-rows.length+j)];
    return Math.max(c.high-c.low,Math.abs(c.high-prev.close),Math.abs(c.low-prev.close));
  });
  return average(trs);
}

export function analyzeSmartMoneyLong(input = {}) {
  const {symbol, fourHour, daily, fifteenMin, bitcoinTrend="UNKNOWN", derivatives=null}=input;
  const diagnostics=[];
  if(!validateSmartMoneyCandles(fourHour,SMART_MONEY_LONG_CONFIG.MIN_4H_CANDLES) ||
     !validateSmartMoneyCandles(daily,SMART_MONEY_LONG_CONFIG.MIN_1D_CANDLES) ||
     !validateSmartMoneyCandles(fifteenMin,SMART_MONEY_LONG_CONFIG.MIN_15M_CANDLES)) {
    return {signal:null,score:0,diagnostics:["insufficient_or_invalid_candles"]};
  }
  const trend4h=classifySmartMoneyTrend(fourHour);
  const trend1d=classifySmartMoneyTrend(daily);
  if(trend4h!=="BULLISH") return {signal:null,score:0,diagnostics:["4h_trend_not_bullish"]};
  if(String(bitcoinTrend).toUpperCase()==="BEARISH")
    return {signal:null,score:0,diagnostics:["bitcoin_trend_bearish"]};

  const sweep=findLiquiditySweep(fifteenMin);
  if(!sweep) return {signal:null,score:0,diagnostics:["liquidity_sweep_not_found"]};
  const choch=findChoch(fifteenMin,sweep);
  if(!choch) return {signal:null,score:0,diagnostics:["bullish_choch_or_displacement_not_found"]};
  const fvg=findBullishFvg(fifteenMin,choch.index);
  if(!fvg) return {signal:null,score:0,diagnostics:["bullish_fvg_not_found"]};
  const retest=findFvgRetest(fifteenMin,fvg);
  if(!retest) return {signal:null,score:0,diagnostics:["fvg_retest_not_found"]};

  const volumeBase=averageVolume(fifteenMin,retest.index,20);
  const volumeConfirmed=volumeBase>0 && retest.volume>=volumeBase*SMART_MONEY_LONG_CONFIG.VOLUME_MULTIPLIER;
  const funding=Number(derivatives?.fundingRate);
  const oiChange=Number(derivatives?.openInterestChangePct);
  const priceChange=Number(derivatives?.priceChangePct);
  const derivativesConfirmed=Number.isFinite(funding)&&Number.isFinite(oiChange)&&Number.isFinite(priceChange)&&
    funding<0&&oiChange>0&&priceChange>0;
  const score=20+(trend1d==="BULLISH"?10:0)+20+20+15+(volumeConfirmed?10:0)+(derivativesConfirmed?5:0);
  if(trend1d==="BEARISH" && score<90)
    return {signal:null,score,diagnostics:["daily_trend_bearish_score_too_low"]};
  if(score<SMART_MONEY_LONG_CONFIG.MIN_SCORE)
    return {signal:null,score,diagnostics:["score_below_threshold"]};

  const entry=retest.entry;
  const stopBuffer=Math.max(atr(fifteenMin,retest.index)*0.2,entry*0.0005);
  const stop=sweep.low-stopBuffer;
  const risk=entry-stop, riskPct=risk/entry;
  if(!(risk>0)||riskPct<SMART_MONEY_LONG_CONFIG.MIN_RISK_PCT||riskPct>SMART_MONEY_LONG_CONFIG.MAX_RISK_PCT)
    return {signal:null,score,diagnostics:["invalid_risk_distance"]};
  const targets=SMART_MONEY_LONG_CONFIG.TARGET_R_MULTIPLES.map(r=>entry+risk*r);
  const laterPivots=findConfirmedPivots(fifteenMin.slice(0,retest.index));
  const nextResistance=laterPivots.highs.filter(p=>p.price>entry).at(-1)?.price ?? null;
  if(nextResistance!==null && nextResistance<targets[0])
    return {signal:null,score,diagnostics:["insufficient_room_to_2r_resistance"]};

  return {
    signal:{
      symbol:String(symbol||"").toUpperCase(),side:"LONG",strategyId:"smart_money_long",
      strategyName:"Smart Money Long",score,entry,stop,target1:targets[0],target2:targets[1],
      rewardRisk:2,setupTime:retest.time,timeframes:["1d","4h","15m"],
      context:{trend4h,trend1d,bitcoinTrend,sweepLevel:sweep.level,sweepLow:sweep.low,
        chochLevel:choch.level,displacementBodyRatio:+choch.bodyRatio.toFixed(2),
        fvg:{low:fvg.low,high:fvg.high},volumeConfirmed,derivativesConfirmed}
    },
    score,diagnostics
  };
}
