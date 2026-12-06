// Independent, balanced CISD reversal engine. Pure logic; market data is supplied by LBank.
export const CISD_CONFIG = Object.freeze({
  MIN_CANDLES_1H: 30,
  MIN_CANDLES_15M: 40,
  PIVOT_LEFT: 2,
  PIVOT_RIGHT: 2,
  SWEEP_LOOKBACK_1H: 4,
  OPPOSING_CANDLE_LOOKBACK_15M: 8,
  LEVEL_TOLERANCE_PCT: 0.0018,
  MIN_RISK_PCT: 0.0015,
  MAX_RISK_PCT: 0.06,
  MAX_ENTRY_DISTANCE_PCT: 0.35,
  MIN_REWARD_RISK: 2,
  TARGET_R_MULTIPLES: [2, 2.5, 3]
});

const finite = n => Number.isFinite(Number(n));
const body = c => Math.abs(Number(c.close) - Number(c.open));
const range = c => Number(c.high) - Number(c.low);
const direction = c => c.close > c.open ? "BULLISH" : c.close < c.open ? "BEARISH" : null;

export function validateCisdCandles(candles, min) {
  if (!Array.isArray(candles) || candles.length < min) return false;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || ![c.time,c.open,c.high,c.low,c.close].every(finite) ||
        c.time <= 0 || c.open <= 0 || c.low <= 0 ||
        c.high < Math.max(c.open,c.close) || c.low > Math.min(c.open,c.close) ||
        (i > 0 && c.time <= candles[i-1].time)) return false;
  }
  return true;
}

function confirmedPivots(candles) {
  const highs = [], lows = [];
  for (let i=CISD_CONFIG.PIVOT_LEFT; i<candles.length-CISD_CONFIG.PIVOT_RIGHT; i++) {
    const c=candles[i], before=candles.slice(i-CISD_CONFIG.PIVOT_LEFT,i),
      after=candles.slice(i+1,i+CISD_CONFIG.PIVOT_RIGHT+1);
    if (before.every(x=>c.high>x.high) && after.every(x=>c.high>=x.high))
      highs.push({index:i,time:c.time,price:c.high});
    if (before.every(x=>c.low<x.low) && after.every(x=>c.low<=x.low))
      lows.push({index:i,time:c.time,price:c.low});
  }
  return {highs,lows};
}

function structureDirection(candles) {
  const p=confirmedPivots(candles), h=p.highs.slice(-2), l=p.lows.slice(-2);
  if (h.length<2 || l.length<2) return "UNKNOWN";
  if (h[1].price>h[0].price && l[1].price>l[0].price) return "BULLISH";
  if (h[1].price<h[0].price && l[1].price<l[0].price) return "BEARISH";
  return "RANGE";
}

function findRecentSweep(oneHour) {
  const first=Math.max(CISD_CONFIG.PIVOT_LEFT+CISD_CONFIG.PIVOT_RIGHT+1,
    oneHour.length-CISD_CONFIG.SWEEP_LOOKBACK_1H);
  for(let i=oneHour.length-1;i>=first;i--) {
    const c=oneHour[i];
    // Only use pivots confirmed before the sweep candle; never look ahead.
    const pivots=confirmedPivots(oneHour.slice(0,i));
    const high=pivots.highs.at(-1);
    const low=pivots.lows.at(-1);
    const sweptHigh=Boolean(high && c.high>high.price && c.close<high.price);
    const sweptLow=Boolean(low && c.low<low.price && c.close>low.price);
    // A candle that sweeps both sides is directionally ambiguous; skip it.
    if(sweptHigh && sweptLow) continue;
    if(sweptHigh) return {side:"SHORT",level:high.price,extreme:c.high,time:c.time,index:i};
    if(sweptLow) return {side:"LONG",level:low.price,extreme:c.low,time:c.time,index:i};
  }
  return null;
}

function median(values) {
  const sorted=values.filter(x=>x>0).sort((a,b)=>a-b);
  if(!sorted.length)return 0;
  const m=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[m]:(sorted[m-1]+sorted[m])/2;
}

function findCisd(fifteenMin,sweep) {
  const side=sweep.side, wanted=side==="LONG"?"BEARISH":"BULLISH";
  const after=sweep.time+3_600_000;
  const start=Math.max(0,fifteenMin.length-24);
  for(let i=fifteenMin.length-1;i>=start;i--) {
    const trigger=fifteenMin[i];
    if(trigger.time<after) continue;
    const opposingStart=Math.max(0,i-CISD_CONFIG.OPPOSING_CANDLE_LOOKBACK_15M);
    let reference=null;
    for(let j=i-1;j>=opposingStart;j--) {
      if(fifteenMin[j].time>=after && direction(fifteenMin[j])===wanted) { reference=fifteenMin[j]; break; }
    }
    if(!reference) continue;
    const crossed=side==="LONG"?trigger.close>reference.open:trigger.close<reference.open;
    if(!crossed) continue;
    return {trigger,reference,level:reference.open,index:i};
  }
  return null;
}

function hasDisplacement(trigger, fifteenMin) {
  const baseline=median(fifteenMin.slice(-21,-1).map(body));
  const b=body(trigger), r=range(trigger);
  return r>0 && b>=baseline*1.2 && b/r>=0.55;
}

export function analyzeCisd({symbol,oneHour,fifteenMin,livePrice}) {
  if(!validateCisdCandles(oneHour,CISD_CONFIG.MIN_CANDLES_1H) ||
     !validateCisdCandles(fifteenMin,CISD_CONFIG.MIN_CANDLES_15M)) {
    return {signals:[],rejected:"دادهٔ 1H یا 15M ناکافی/نامعتبر است.",diagnostics:{status:"invalid_data"}};
  }
  const sweep=findRecentSweep(oneHour);
  if(!sweep) return {signals:[],rejected:"در چهار کندل بسته‌شدهٔ اخیر 1H جمع‌آوری نقدینگی از سقف/کف نوسانی تأییدشده پیدا نشد.",diagnostics:{status:"no_sweep"}};
  const cisd=findCisd(fifteenMin,sweep);
  if(!cisd) return {signals:[],rejected:"پس از بسته‌شدن کندل Sweep، شکست سطح Open حرکت مخالف با بسته‌شدن 15M پیدا نشد.",diagnostics:{status:"no_cisd",sweep}};
  const structure=structureDirection(oneHour);
  const displacement=hasDisplacement(cisd.trigger,fifteenMin);
  const structureAligned=structure=== (sweep.side==="LONG"?"BULLISH":"BEARISH");
  if(!displacement && !structureAligned)
    return {signals:[],rejected:"CISD تشکیل شده، اما نه جابه‌جایی قدرتمند و نه ساختار 1H هم‌جهت آن را تأیید می‌کند.",diagnostics:{status:"weak_confirmation",sweep,cisdLevel:cisd.level,structure}};
  const entry=Number(cisd.trigger.close);
  const buffer=Math.max(median(fifteenMin.slice(-20).map(range))*0.18,entry*0.0005);
  const stop=sweep.side==="LONG"?sweep.extreme-buffer:sweep.extreme+buffer;
  const risk=sweep.side==="LONG"?entry-stop:stop-entry;
  const riskPct=risk/entry;
  if(!(risk>0)||riskPct<CISD_CONFIG.MIN_RISK_PCT||riskPct>CISD_CONFIG.MAX_RISK_PCT)
    return {signals:[],rejected:"فاصلهٔ حدضرر CISD خارج از محدودهٔ ریسک مجاز است.",diagnostics:{status:"invalid_risk",sweep,cisdLevel:cisd.level}};
  const price=Number(livePrice);
  if(!finite(price)||price<=0||Math.abs(price-entry)/entry*100>CISD_CONFIG.MAX_ENTRY_DISTANCE_PCT)
    return {signals:[],rejected:"ورود دیرهنگام: قیمت لحظه‌ای بیش از 0.35٪ از نقطهٔ ورود CISD فاصله گرفته است.",diagnostics:{status:"late_entry",sweep,cisdLevel:cisd.level}};
  const sign=sweep.side==="LONG"?1:-1;
  const targets=CISD_CONFIG.TARGET_R_MULTIPLES.map(r=>entry+sign*risk*r);
  const signal={
    symbol,side:sweep.side,strategyId:"cisd",strategyName:"CISD Reversal",
    score:displacement&&structureAligned?95:85,
    entry,stop,target1:targets[0],target2:targets[1],target3:targets[2],
    rewardRisk:CISD_CONFIG.MIN_REWARD_RISK,
    reason:"Liquidity Sweep + CISD close + "+(displacement?"Displacement":"1H structure confirmation"),
    timeframes:["1h","15m"],setupTime:cisd.trigger.time,
    context:{sweepLevel:sweep.level,sweepExtreme:sweep.extreme,sweepTime:sweep.time,
      cisdLevel:cisd.level,cisdTime:cisd.trigger.time,displacement,structure}
  };
  return {signals:[signal],diagnostics:{status:"accepted",sweep,cisdLevel:cisd.level,displacement,structure}};
}
