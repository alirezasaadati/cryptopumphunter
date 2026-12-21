// Active Price Action signal engine. Pure strategy logic; market data is supplied by the LBank adapter.
// Pure Price Action engine. No indicators are used for signal decisions.
export const PA_CONFIG = Object.freeze({
  MIN_CANDLES_4H: 30,
  MIN_CANDLES_1H: 40,
  MIN_CANDLES_15M: 40,
  PIVOT_LEFT: 2,
  PIVOT_RIGHT: 2,
  LEVEL_TOLERANCE_PCT: 0.0018,
  MIN_RISK_PCT: 0.005,
  MAX_RISK_PCT: 0.025,
  MAX_ENTRY_DRIFT_PCT: 0.002,
  MIN_REWARD_RISK: 1,
  TARGET_R_MULTIPLES: [1, 1.6, 2.5],
  MIN_SCORE: 80
});

const finite = n => Number.isFinite(Number(n));
const median = values => {
  if (!values.length) return 0;
  const a = [...values].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

export function validateCandles(candles, min = 1) {
  if (!Array.isArray(candles) || candles.length < min) return false;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || ![c.open,c.high,c.low,c.close,c.time].every(finite) ||
        Number(c.open) <= 0 || Number(c.low) <= 0 ||
        Number(c.high) < Math.max(Number(c.open), Number(c.close)) ||
        Number(c.low) > Math.min(Number(c.open), Number(c.close))) return false;
    if (i > 0 && Number(c.time) <= Number(candles[i - 1].time)) return false;
  }
  return true;
}

export function findSwings(candles, left = PA_CONFIG.PIVOT_LEFT, right = PA_CONFIG.PIVOT_RIGHT) {
  if (!validateCandles(candles, left + right + 3)) return { highs: [], lows: [] };
  const highs = [], lows = [];
  for (let i = left; i < candles.length - right; i++) {
    const c = candles[i];
    const before = candles.slice(i-left, i);
    const after = candles.slice(i+1, i+right+1);
    if (before.every(x => c.high > x.high) && after.every(x => c.high >= x.high))
      highs.push({ index:i, time:c.time, price:c.high });
    if (before.every(x => c.low < x.low) && after.every(x => c.low <= x.low))
      lows.push({ index:i, time:c.time, price:c.low });
  }
  return { highs, lows };
}

export function describeStructure(candles) {
  const swings = findSwings(candles);
  const h = swings.highs.slice(-3), l = swings.lows.slice(-3);
  if (h.length < 2 || l.length < 2) return { direction:"UNKNOWN", swings };
  const higherHigh = h.at(-1).price > h.at(-2).price;
  const higherLow = l.at(-1).price > l.at(-2).price;
  const lowerHigh = h.at(-1).price < h.at(-2).price;
  const lowerLow = l.at(-1).price < l.at(-2).price;
  const direction = higherHigh && higherLow ? "BULLISH" :
    lowerHigh && lowerLow ? "BEARISH" : "RANGE";
  return { direction, higherHigh, higherLow, lowerHigh, lowerLow, swings };
}

export function getBitcoin4HTrend(candles) {
  if (!validateCandles(candles, PA_CONFIG.MIN_CANDLES_4H)) return "NEUTRAL";
  const direction = describeStructure(candles).direction;
  return direction === "BULLISH" || direction === "BEARISH" ? direction : "NEUTRAL";
}

// BTC regime switching uses independently fetched, closed 1h candles.
// Keep the same confirmed swing-structure definition, with the 1h history requirement.
export function getBitcoin1HTrend(candles) {
  if (!validateCandles(candles, PA_CONFIG.MIN_CANDLES_1H)) return "NEUTRAL";
  const direction = describeStructure(candles).direction;
  return direction === "BULLISH" || direction === "BEARISH" ? direction : "NEUTRAL";
}

function candleDirection(c) { return c.close > c.open ? "LONG" : c.close < c.open ? "SHORT" : null; }
function body(c) { return Math.abs(c.close-c.open); }
function range(c) { return c.high-c.low; }
function lowerWick(c) { return Math.min(c.open,c.close)-c.low; }
function upperWick(c) { return c.high-Math.max(c.open,c.close); }
function near(price, level) {
  return Math.abs(price-level)/level <= PA_CONFIG.LEVEL_TOLERANCE_PCT;
}
function recentMedianRange(candles) {
  return median(candles.slice(-20).map(range).filter(x=>x>0));
}
function levelBuffer(candles, entry) {
  return Math.max(recentMedianRange(candles)*0.18, entry*0.0005);
}
function makePlan({symbol, side, strategyId, strategyName, score, reason, entry, invalidation, context}) {
  if (![entry,invalidation].every(finite) || entry<=0) return null;
  const risk = side==="LONG" ? entry-invalidation : invalidation-entry;
  const riskPct = risk/entry;
  if (!(risk>0) || riskPct<PA_CONFIG.MIN_RISK_PCT || riskPct>PA_CONFIG.MAX_RISK_PCT) return null;
  const direction = side==="LONG" ? 1 : -1;
  const targets = PA_CONFIG.TARGET_R_MULTIPLES.map(r=>entry+direction*risk*r);
  return {
    symbol, side, strategyId, strategyName, score,
    entry, stop:invalidation, target1:targets[0], target2:targets[1], target3:targets[2],
    rewardRisk:PA_CONFIG.MIN_REWARD_RISK, reason, context,
    timeframes:["4h","1h","15m"], setupTime:context.triggerTime
  };
}
function bestSwing(swings, side, beforeIndex=Infinity) {
  const list = side==="LONG" ? swings.lows : swings.highs;
  return [...list].reverse().find(x=>x.index<beforeIndex) || null;
}
function lastClosed(candles) { return candles[candles.length-1]; }
function recentDirectionalCandle(candles, side, afterTime, maxBars=4) {
  const start=Math.max(0,candles.length-maxBars);
  for(let i=candles.length-1;i>=start;i--) {
    const c=candles[i];
    if(c.time>=afterTime && candleDirection(c)===side) return c;
  }
  return null;
}
function recentRetestCandle(candles, side, level, afterTime, maxBars=8) {
  const start=Math.max(0,candles.length-maxBars);
  for(let i=candles.length-1;i>=start;i--) {
    const c=candles[i];
    if(c.time<afterTime || candleDirection(c)!==side) continue;
    const retested=side==="LONG"
      ? c.low<=level*(1+PA_CONFIG.LEVEL_TOLERANCE_PCT) && c.close>level
      : c.high>=level*(1-PA_CONFIG.LEVEL_TOLERANCE_PCT) && c.close<level;
    if(retested) return c;
  }
  return null;
}
function findRecentBreakout(oneHour, swings, maxBars = 3) {
  // Evaluate each possible breakout against levels that were already confirmed
  // BEFORE that candle. Using the latest swings from the full series can leak
  // post-breakout pivots backward and hide an otherwise valid recent breakout.
  const first = Math.max(1, oneHour.length - maxBars);
  for (let index = oneHour.length - 1; index >= first; index--) {
    const previous = oneHour[index - 1], current = oneHour[index];
    const priorSwings = findSwings(oneHour.slice(0, index));
    const high = priorSwings.highs.at(-1), low = priorSwings.lows.at(-1);
    if (high && previous.close <= high.price && current.close > high.price) {
      return { side: "LONG", level: high.price, index, time: current.time };
    }
    if (low && previous.close >= low.price && current.close < low.price) {
      return { side: "SHORT", level: low.price, index, time: current.time };
    }
  }
  return null;
}
function scoreBase(...checks) { return Math.min(98, 60+checks.filter(Boolean).length*10); }

function structureStrategy({symbol, oneHour, fourHour, fifteenMin}) {
  const s1=describeStructure(oneHour), s4=describeStructure(fourHour);
  const swings=findSwings(oneHour);
  const breakout=findRecentBreakout(oneHour,swings,3);
  if (!breakout) return null;
  const trigger=recentDirectionalCandle(fifteenMin,breakout.side,breakout.time+3_600_000,4);
  if (!trigger) return null;
  const side=breakout.side;
  if (side === "LONG" && trigger.close <= breakout.level) return null;
  if (side === "SHORT" && trigger.close >= breakout.level) return null;
  const swing=bestSwing(swings,side,breakout.index);
  if (!swing) return null;
  const evidence=side==="LONG"
    ? "شکست صعودی تازه سقف نوسانی در 1H طی سه کندل اخیر و تأیید 15M"
    : "شکست نزولی تازه کف نوسانی در 1H طی سه کندل اخیر و تأیید 15M";
  return makePlan({symbol,side,strategyId:"market_structure",strategyName:"ساختار بازار",score:scoreBase(true,candleDirection(trigger)===side),reason:evidence,entry:trigger.close,invalidation:side==="LONG"?swing.price-levelBuffer(fifteenMin,trigger.close):swing.price+levelBuffer(fifteenMin,trigger.close),context:{oneHourStructure:s1.direction,fourHourStructure:s4.direction,breakoutTime:breakout.time,triggerTime:trigger.time}});
}

function rejectionStrategy({symbol, oneHour, fourHour, fifteenMin}) {
  const swings=findSwings(oneHour), c=lastClosed(fifteenMin), prev=fifteenMin.at(-2);
  const candidates=[
    ...swings.lows.map(x=>({side:"LONG",level:x.price,index:x.index})),
    ...swings.highs.map(x=>({side:"SHORT",level:x.price,index:x.index}))
  ].filter(x=>x.index<oneHour.length-2 && oneHour.length-1-x.index<=48 &&
    oneHour.slice(x.index+1).every(k=>x.side==="LONG"?k.close>x.level:k.close<x.level));
  const touched=candidates.filter(x=>x.side==="LONG"
    ? c.low<=x.level*(1+PA_CONFIG.LEVEL_TOLERANCE_PCT) && c.close>x.level
    : c.high>=x.level*(1-PA_CONFIG.LEVEL_TOLERANCE_PCT) && c.close<x.level);
  const hit=touched.sort((a,b)=>Math.abs((a.side==="LONG"?c.low:c.high)-a.level)-
    Math.abs((b.side==="LONG"?c.low:c.high)-b.level))[0];
  if (!hit) return null;
  const bullish=hit.side==="LONG" && lowerWick(c)>body(c)*1.5 && c.close>c.open;
  const bearish=hit.side==="SHORT" && upperWick(c)>body(c)*1.5 && c.close<c.open;
  if (!(bullish||bearish)) return null;
  const pad=levelBuffer(fifteenMin,c.close);
  return makePlan({symbol,side:hit.side,strategyId:"sr_rejection",strategyName:"برگشت از حمایت/مقاومت",score:scoreBase(true,range(c)>0, candleDirection(prev)===hit.side),reason:"واکنش و سایه رد قیمت در سطح ساختاری 1H همراه با بسته‌شدن تأییدی 15M",entry:c.close,invalidation:hit.side==="LONG"?Math.min(c.low,hit.level)-pad:Math.max(c.high,hit.level)+pad,context:{level:hit.level,triggerTime:c.time}});
}

function breakoutRetestStrategy({symbol, oneHour, fourHour, fifteenMin}) {
  const swings=findSwings(oneHour);
  const breakout=findRecentBreakout(oneHour,swings,4);
  if (!breakout) return null;
  const side=breakout.side, level=breakout.level;
  const breakoutClosedAt=breakout.time+3_600_000;
  const c=recentRetestCandle(fifteenMin,side,level,breakoutClosedAt,8);
  if (!c) return null;
  const pad=levelBuffer(fifteenMin,c.close);
  return makePlan({symbol,side,strategyId:"breakout_retest",strategyName:"شکست و پولبک",score:scoreBase(true,true,Math.abs(c.close-level)/level<0.01),reason:"شکست تثبیت‌شده سطح 1H طی چهار کندل اخیر، بازآزمایی بعدی سطح و بسته‌شدن 15M در جهت شکست",entry:c.close,invalidation:side==="LONG"?Math.min(c.low,level)-pad:Math.max(c.high,level)+pad,context:{level,breakoutTime:breakout.time,triggerTime:c.time}});
}

function candlestickStrategy({symbol, oneHour, fourHour, fifteenMin}) {
  const swings=findSwings(oneHour), c=lastClosed(fifteenMin), p=fifteenMin.at(-2);
  const support=swings.lows.at(-1), resistance=swings.highs.at(-1);
  const bullEngulf=c.close>c.open && p.close<p.open && c.open<=p.close && c.close>=p.open;
  const bearEngulf=c.close<c.open && p.close>p.open && c.open>=p.close && c.close<=p.open;
  const bullPin=lowerWick(c)>body(c)*2 && upperWick(c)<=body(c) && c.close>c.open;
  const bearPin=upperWick(c)>body(c)*2 && lowerWick(c)<=body(c) && c.close<c.open;
  let side=null, anchor=null, pattern="";
  if ((bullEngulf||bullPin)&&support&&near(c.low,support.price)) {side="LONG";anchor=support.price;pattern=bullEngulf?"Bullish Engulfing":"Bullish Pin Bar";}
  if ((bearEngulf||bearPin)&&resistance&&near(c.high,resistance.price)) {side="SHORT";anchor=resistance.price;pattern=bearEngulf?"Bearish Engulfing":"Bearish Pin Bar";}
  if (!side) return null;
  const pad=levelBuffer(fifteenMin,c.close);
  return makePlan({symbol,side,strategyId:"candlestick",strategyName:"الگوهای کندلی",score:scoreBase(true,range(c)>0,Math.abs(c.close-anchor)/anchor<0.01),reason:pattern+" در مجاورت سطح ساختاری 1H",entry:c.close,invalidation:side==="LONG"?Math.min(c.low,anchor)-pad:Math.max(c.high,anchor)+pad,context:{pattern,level:anchor,triggerTime:c.time}});
}

function explainNoSetup(strategyId, {oneHour, fifteenMin}) {
  const swings = findSwings(oneHour);
  const last1h = lastClosed(oneHour), prev1h = oneHour.at(-2);
  const trigger = lastClosed(fifteenMin);
  const high = swings.highs.at(-1), low = swings.lows.at(-1);

  if (strategyId === "market_structure") {
    if (!high || !low) return "سقف و کف نوسانی تأییدشده برای تشخیص شکست در 1H کافی نیست.";
    const breakout = findRecentBreakout(oneHour,swings,3);
    if (!breakout) return "در سه کندل بسته‌شده اخیر 1H شکست تازه‌ای بالای آخرین سقف یا پایین آخرین کف رخ نداده است.";
    if (!recentDirectionalCandle(fifteenMin,breakout.side,breakout.time+3_600_000,4)) return breakout.side === "LONG"
      ? "شکست صعودی تازه 1H رخ داده، اما در چهار کندل بسته‌شده 15M پس از شکست، تأیید صعودی وجود ندارد."
      : "شکست نزولی تازه 1H رخ داده، اما در چهار کندل بسته‌شده 15M پس از شکست، تأیید نزولی وجود ندارد.";
    return "شکست شناسایی شده، اما نقطه ابطال معتبر برای تعیین حد ضرر پیدا نشد یا ریسک خارج از محدوده 0.15٪ تا 6٪ است.";
  }

  if (strategyId === "sr_rejection") {
    const candidates = [
      ...swings.lows.map(x => ({side:"LONG",level:x.price,index:x.index})),
      ...swings.highs.map(x => ({side:"SHORT",level:x.price,index:x.index}))
    ].filter(x => x.index < oneHour.length - 2 && oneHour.length - 1 - x.index <= 48);
    if (!candidates.length) return "سطح حمایت یا مقاومت نوسانیِ تأییدشده در 48 کندل اخیر 1H پیدا نشد.";
    const touched = candidates.filter(x => x.side === "LONG"
      ? trigger.low <= x.level * (1 + PA_CONFIG.LEVEL_TOLERANCE_PCT) && trigger.close > x.level
      : trigger.high >= x.level * (1 - PA_CONFIG.LEVEL_TOLERANCE_PCT) && trigger.close < x.level);
    if (!touched.length) return "آخرین کندل 15M سطح حمایت/مقاومت را لمس نکرده و با بسته‌شدن از آن برگشت نکرده است.";
    const hit = touched.sort((a,b) => Math.abs((a.side === "LONG" ? trigger.low : trigger.high)-a.level) -
      Math.abs((b.side === "LONG" ? trigger.low : trigger.high)-b.level))[0];
    const validRejection = hit.side === "LONG"
      ? lowerWick(trigger) > body(trigger) * 1.5 && trigger.close > trigger.open
      : upperWick(trigger) > body(trigger) * 1.5 && trigger.close < trigger.open;
    if (!validRejection) return "قیمت به سطح رسیده، اما سایه رد قیمت حداقل 1.5 برابر بدنه و بسته‌شدن هم‌جهت تأیید نشده است.";
    return "الگوی برگشت دیده شده، اما فاصله حد ضرر خارج از محدوده ریسک 0.15٪ تا 6٪ است.";
  }

  if (strategyId === "breakout_retest") {
    if (!high || !low) return "برای شکست و پولبک، سقف و کف نوسانی تأییدشده در 1H کافی نیست.";
    const breakout = findRecentBreakout(oneHour,swings,4);
    if (!breakout) return "در چهار کندل بسته‌شده اخیر 1H شکست تازه سقف/کف تأیید نشده است.";
    if (trigger.time < breakout.time + 3_600_000) return "شکست 1H رخ داده، اما هنوز کندل 15M پس از بسته‌شدن کندل شکست تشکیل نشده است.";
    if (!recentRetestCandle(fifteenMin,breakout.side,breakout.level,breakout.time+3_600_000,8))
      return "شکست 1H رخ داده، اما در هشت کندل بسته‌شده 15M پس از شکست، پولبک معتبر همراه با بسته‌شدن هم‌جهت پیدا نشد.";
    return "شکست و پولبک دیده شده، اما حد ضرر معتبر با ریسک مجاز ساخته نشده است.";
  }

  if (strategyId === "candlestick") {
    if (!high || !low) return "سطح ساختاری حمایت/مقاومت برای تأیید الگوی کندلی پیدا نشد.";
    const previous = fifteenMin.at(-2);
    const bullEngulf = trigger.close > trigger.open && previous.close < previous.open &&
      trigger.open <= previous.close && trigger.close >= previous.open;
    const bearEngulf = trigger.close < trigger.open && previous.close > previous.open &&
      trigger.open >= previous.close && trigger.close <= previous.open;
    const bullPin = lowerWick(trigger) > body(trigger) * 2 &&
      upperWick(trigger) <= body(trigger) && trigger.close > trigger.open;
    const bearPin = upperWick(trigger) > body(trigger) * 2 &&
      lowerWick(trigger) <= body(trigger) && trigger.close < trigger.open;
    if (!(bullEngulf || bearEngulf || bullPin || bearPin))
      return "آخرین کندل 15M الگوی پوشای صعودی/نزولی یا پین‌بار معتبر ندارد.";
    if ((bullEngulf || bullPin) && !near(trigger.low, low.price))
      return "الگوی صعودی تشکیل شده، اما کف کندل به حمایت ساختاری نزدیک نیست.";
    if ((bearEngulf || bearPin) && !near(trigger.high, high.price))
      return "الگوی نزولی تشکیل شده، اما سقف کندل به مقاومت ساختاری نزدیک نیست.";
    return "الگوی کندلی در سطح مناسب تشکیل شده، اما حد ضرر خارج از محدوده ریسک مجاز است.";
  }

  return "شرط ورود این استراتژی برقرار نشده است.";
}

const STRATEGIES=[
  {id:"market_structure",name:"ساختار بازار",fn:structureStrategy},
  {id:"sr_rejection",name:"برگشت از حمایت/مقاومت",fn:rejectionStrategy},
  {id:"breakout_retest",name:"شکست و پولبک",fn:breakoutRetestStrategy},
  {id:"candlestick",name:"الگوهای کندلی",fn:candlestickStrategy}
];
const STRATEGY_STATUS_LABELS = Object.freeze({
  no_setup:"ستاپی پیدا نشد",
  candidate:"ستاپ اولیه پیدا شد",
  below_score:"رد به‌دلیل امتیاز ناکافی",
  late_entry:"رد به‌دلیل فاصله قیمت از ورود",
  conflict:"رد به‌دلیل تعارض جهت",
  accepted:"تأیید نهایی",
  direction_conflict:"رد به‌دلیل تعارض روند تایم‌فریم‌ها",
  strategy_error:"خطای داخلی استراتژی",
  invalid_data:"داده کندلی نامعتبر/ناکافی"
});
export function resolvePriceActionSignals(results, livePrice) {
  const price=Number(livePrice);
  const qualified=(Array.isArray(results)?results:[]).filter(x =>
    x && x.score>=PA_CONFIG.MIN_SCORE && finite(x.entry) && x.entry>0
  );
  const valid=qualified.filter(x => {
    if (!(price>0) || Math.abs(price-x.entry)/x.entry>PA_CONFIG.MAX_ENTRY_DRIFT_PCT) return false;
    const dir=x.side==="LONG"?1:-1;
    const risk=(price-x.stop)*dir;
    const riskPct=risk/price;
    if (!(riskPct>=PA_CONFIG.MIN_RISK_PCT) || riskPct>PA_CONFIG.MAX_RISK_PCT) return false;
    x.entry=price;
    [x.target1,x.target2,x.target3]=PA_CONFIG.TARGET_R_MULTIPLES.map(r=>price+dir*risk*r);
    return true;
  });
  if (!valid.length && qualified.length && price>0) return {
    signals:[],conflict:false,
    rejected:"ورود دیرهنگام: قیمت لحظه‌ای از نقطه ورود فاصله گرفته یا ریسک از محدوده مجاز خارج شده است."
  };
  const sides=new Set(valid.map(x=>x.side));
  if(sides.size>1) return {
    signals:[],conflict:true,
    rejected:"دو استراتژی مستقل جهت‌های متضاد صادر کرده‌اند؛ برای این نماد سیگنال صادر نشد.",
    candidates:valid
  };
  return {signals:valid.sort((a,b)=>b.score-a.score),conflict:false};
}

function sideMatchesStructure(direction, side) {
  return (side==="LONG" && direction==="BULLISH") ||
    (side==="SHORT" && direction==="BEARISH");
}

function directionalRejection(candidate, oneHourStructure, fourHourStructure) {
  if (candidate.side === "LONG" &&
      (fourHourStructure !== "BULLISH" || oneHourStructure === "BEARISH")) {
    return "لانگ فقط در روند صعودی 4H مجاز است.";
  }
  const oneHourAligned=sideMatchesStructure(oneHourStructure,candidate.side);
  const fourHourAligned=sideMatchesStructure(fourHourStructure,candidate.side);
  const fourHourOpposes=sideMatchesStructure(fourHourStructure,candidate.side==="LONG"?"SHORT":"LONG");
  // A setup must be supported by the 1H structure or by the 4H trend.
  if (!oneHourAligned && !fourHourAligned) {
    return "ساختار 1H و روند 4H هیچ‌کدام جهت این معامله را تأیید نمی‌کنند.";
  }
  // Counter-trend entries are reserved for strong, confirmed reversal patterns.
  if (fourHourOpposes) {
    const reversalSetup=["sr_rejection","candlestick"].includes(candidate.strategyId);
    if (!oneHourAligned || !reversalSetup || candidate.score<90) {
      return "روند 4H مخالف است؛ فقط برگشت قوی با تأیید ساختار 1H و امتیاز حداقل 90 پذیرفته می‌شود.";
    }
  }
  // Do not take a lower-timeframe signal directly against a confirmed 1H structure.
  if (!oneHourAligned && sideMatchesStructure(oneHourStructure,candidate.side==="LONG"?"SHORT":"LONG")) {
    return "جهت سیگنال با ساختار تأییدشده 1H مخالف است.";
  }
  return null;
}

export function analyzePriceAction({symbol, oneHour, fourHour, fifteenMin, livePrice}) {
  if (!validateCandles(oneHour,PA_CONFIG.MIN_CANDLES_1H) ||
      !validateCandles(fourHour,PA_CONFIG.MIN_CANDLES_4H) ||
      !validateCandles(fifteenMin,PA_CONFIG.MIN_CANDLES_15M)) {
    return {
      signals:[],
      rejected:"تعداد یا ساختار کندل‌های بسته‌شده کافی/معتبر نیست.",
      diagnostics:STRATEGIES.map(s=>({
        strategyId:s.id,strategyName:s.name,status:"invalid_data",
        statusLabel:STRATEGY_STATUS_LABELS.invalid_data,
        reason:"داده ورودی برای اجرای معتبر استراتژی کافی نیست."
      }))
    };
  }
  const oneHourStructure=describeStructure(oneHour).direction;
  const fourHourStructure=describeStructure(fourHour).direction;
  const evaluated=STRATEGIES.map(strategy=>{
    try {
      const candidate=strategy.fn({symbol,oneHour,fourHour,fifteenMin});
      if(candidate) candidate.context={
        ...(candidate.context||{}),oneHourStructure,fourHourStructure
      };
      return {strategy,candidate,error:null};
    } catch(error) {
      return {strategy,candidate:null,error:String(error?.message||error||"خطای ناشناخته")};
    }
  });
  const candidates=evaluated.filter(x=>x.candidate).map(x=>x.candidate);
  const qualified=candidates.filter(x=>x.score>=PA_CONFIG.MIN_SCORE);
  const directionalChecks=new Map(qualified.map(candidate=>[
    candidate,directionalRejection(candidate,oneHourStructure,fourHourStructure)
  ]));
  const directionallyValid=qualified.filter(candidate=>!directionalChecks.get(candidate));
  const resolution=resolvePriceActionSignals(directionallyValid,livePrice);
  const diagnostics=evaluated.map(({strategy,candidate,error})=>{
    let status="no_setup",reason="شرایط لازم این استراتژی در کندل‌های بررسی‌شده هم‌زمان برقرار نبود.";
    if(error) {
      status="strategy_error";reason=error;
    } else if(!candidate) {
      reason=explainNoSetup(strategy.id,{oneHour,fourHour,fifteenMin});
    } else if(candidate) {
      reason=candidate.reason||"ستاپ اولیه شناسایی شد.";
      if(candidate.score<PA_CONFIG.MIN_SCORE) {
        status="below_score";
        reason += ` | امتیاز ${candidate.score} کمتر از حداقل ${PA_CONFIG.MIN_SCORE}`;
      } else if(directionalChecks.has(candidate) && directionalChecks.get(candidate)) {
        status="direction_conflict";reason=directionalChecks.get(candidate);
      } else if(resolution.conflict && (resolution.candidates||[]).includes(candidate)) {
        status="conflict";reason=resolution.rejected;
      } else if(resolution.rejected?.startsWith("ورود دیرهنگام")) {
        status="late_entry";reason=resolution.rejected;
      } else if(resolution.signals?.includes(candidate)) {
        status="accepted";
      } else {
        status="candidate";
      }
    }
    return {
      strategyId:strategy.id,strategyName:strategy.name,status,
      statusLabel:STRATEGY_STATUS_LABELS[status],
      score:candidate?.score ?? null,side:candidate?.side ?? null,reason
    };
  });
  const rejectedDirection=diagnostics.find(x=>x.status==="direction_conflict");
  return {
    ...resolution,
    rejected:resolution.rejected || (rejectedDirection ? rejectedDirection.reason : undefined),
    diagnostics
  };
}
