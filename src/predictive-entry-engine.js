// Experimental predictive entry layer for Price Action.
// This module is intentionally isolated from the production signal path.
// Inputs must contain only fully closed 5m candles; livePrice is the current quote.
export const PREDICTIVE_CONFIG = Object.freeze({
  LEVEL_TOLERANCE_PCT: 0.0025,
  MAX_ENTRY_DRIFT_PCT: 0.0035,
  MIN_RISK_PCT: 0.0015,
  MAX_RISK_PCT: 0.06,
  MIN_SCORE: 75,
  TARGET_R_MULTIPLES: [1.5, 2.2, 3],
  STOP_BUFFER_PCT: 0.0005
});

const finite = value => Number.isFinite(Number(value));
const candleValid = c => c && [c.open,c.high,c.low,c.close,c.time].every(finite) &&
  Number(c.open)>0 && Number(c.low)>0 &&
  Number(c.high)>=Math.max(Number(c.open),Number(c.close)) &&
  Number(c.low)<=Math.min(Number(c.open),Number(c.close));

export function validateFiveMinuteCandles(candles, min=2) {
  if (!Array.isArray(candles) || candles.length<min) return false;
  for (let i=0;i<candles.length;i++) {
    if (!candleValid(candles[i])) return false;
    if (i && Number(candles[i].time)<=Number(candles[i-1].time)) return false;
  }
  return true;
}

const aligned = (structure, side) =>
  (side==="LONG" && structure==="BULLISH") ||
  (side==="SHORT" && structure==="BEARISH");

function evaluateSide({side, oneHourStructure, fourHourStructure, level, fiveMin, livePrice, symbol}) {
  if (!finite(level) || Number(level)<=0) return null;
  if (!aligned(oneHourStructure,side)) return null;
  // v1 deliberately avoids counter-trend entries against the 4H structure.
  if (fourHourStructure!=="NEUTRAL" && !aligned(fourHourStructure,side)) return null;

  const tolerance=PREDICTIVE_CONFIG.LEVEL_TOLERANCE_PCT;
  const distance=Math.abs(Number(livePrice)-Number(level))/Number(level);
  if (distance>tolerance*1.5) return null;

  const current=fiveMin.at(-1), previous=fiveMin.at(-2);
  const touched=side==="LONG"
    ? current.low<=level*(1+tolerance)
    : current.high>=level*(1-tolerance);
  // A reclaim/rejection is valid only if this closed candle actually tested
  // the decision level. A directional close alone is not a level reaction.
  const reclaimed=touched && (side==="LONG"
    ? current.close>level && current.close>current.open && current.close>previous.high
    : current.close<level && current.close<current.open && current.close<previous.low);
  const direction=side==="LONG" ? 1 : -1;
  const buffer=Number(level)*PREDICTIVE_CONFIG.STOP_BUFFER_PCT;
  const stop=side==="LONG"
    ? Math.min(Number(level),Number(current.low))-buffer
    : Math.max(Number(level),Number(current.high))+buffer;
  const provisionalEntry=Number(level);
  const risk=side==="LONG" ? provisionalEntry-stop : stop-provisionalEntry;
  const riskPct=risk/provisionalEntry;
  const riskValid=risk>0 && riskPct>=PREDICTIVE_CONFIG.MIN_RISK_PCT &&
    riskPct<=PREDICTIVE_CONFIG.MAX_RISK_PCT;
  // WATCH scenarios can exist before a tradable stop is established.
  // Risk constraints remain mandatory for confirmed entries.
  if (!riskValid && reclaimed) return null;

  const score=60+(aligned(fourHourStructure,side)?10:0)+(touched?10:0)+(reclaimed?15:0)+
    (distance<=tolerance?5:0);
  const targets=PREDICTIVE_CONFIG.TARGET_R_MULTIPLES.map(r=>provisionalEntry+direction*risk*r);
  const scenario={
    symbol,side,status:reclaimed?"CONFIRMED_5M":"WATCH",
    score,level:Number(level),entryZone:{low:Number(level)*(1-tolerance),high:Number(level)*(1+tolerance)},
    plannedEntry:provisionalEntry,stop:riskValid?stop:null,
    target1:riskValid?targets[0]:null,target2:riskValid?targets[1]:null,target3:riskValid?targets[2]:null,
    invalidation:riskValid?stop:null,oneHourStructure,fourHourStructure,
    evidence:{levelProximityPct:distance*100,touched,reclaimed,confirmationTime:current.time},
    reason:reclaimed
      ? "ساختار 1H هم‌جهت است و کندل بسته‌شده 5M سطح را با قدرت بازپس‌گرفته است."
      : "ساختار 1H هم‌جهت است و قیمت به ناحیه تصمیم نزدیک شده؛ هنوز تأیید ورود 5M کامل نیست."
  };

  if (!reclaimed || score<PREDICTIVE_CONFIG.MIN_SCORE) return scenario;
  const drift=Math.abs(Number(livePrice)-provisionalEntry)/provisionalEntry;
  if (drift>PREDICTIVE_CONFIG.MAX_ENTRY_DRIFT_PCT) {
    return {...scenario,status:"EXPIRED",reason:"قیمت از محدوده ورود پیش‌بینی‌شده بیش از حد فاصله گرفته است."};
  }
  const actualRisk=side==="LONG" ? Number(livePrice)-stop : stop-Number(livePrice);
  if (!(actualRisk>0)) return {...scenario,status:"INVALIDATED",reason:"قیمت به نقطه ابطال سناریو رسیده است."};
  const actualTargets=PREDICTIVE_CONFIG.TARGET_R_MULTIPLES.map(r=>Number(livePrice)+direction*actualRisk*r);
  return {
    ...scenario,status:"SIGNAL",
    entry:Number(livePrice),
    stop,target1:actualTargets[0],target2:actualTargets[1],target3:actualTargets[2],
    rewardRisk:PREDICTIVE_CONFIG.TARGET_R_MULTIPLES
  };
}

// support/resistance are confirmed 1H swing levels supplied by the caller.
// fiveMin must end at the most recently CLOSED 5m candle; never pass a forming candle.
export function analyzePredictiveEntry({
  symbol, oneHourStructure, fourHourStructure="NEUTRAL",
  support, resistance, fiveMin, livePrice
}) {
  if (!finite(livePrice) || Number(livePrice)<=0 ||
      !validateFiveMinuteCandles(fiveMin,2)) {
    return {signals:[],watchlist:[],rejected:"داده زنده یا کندل‌های بسته‌شده 5M نامعتبر/ناکافی هستند."};
  }
  const candidates=[
    evaluateSide({symbol,side:"LONG",oneHourStructure,fourHourStructure,level:support,fiveMin,livePrice}),
    evaluateSide({symbol,side:"SHORT",oneHourStructure,fourHourStructure,level:resistance,fiveMin,livePrice})
  ].filter(Boolean);
  const signals=candidates.filter(x=>x.status==="SIGNAL");
  if (signals.length>1) return {
    signals:[],watchlist:candidates,conflict:true,
    rejected:"سناریوهای لانگ و شورت هم‌زمان فعال شده‌اند؛ هیچ سیگنالی صادر نشد."
  };
  return {
    signals,
    watchlist:candidates.filter(x=>x.status==="WATCH"),
    expired:candidates.filter(x=>x.status==="EXPIRED"),
    invalidated:candidates.filter(x=>x.status==="INVALIDATED"),
    conflict:false
  };
}
