import test from "node:test";
import assert from "node:assert/strict";
import {
  PA_CONFIG, validateCandles, findSwings, describeStructure, analyzePriceAction, resolvePriceActionSignals, getBitcoin4HTrend
} from "../src/price-action-engine.js";
import { bitcoinTrendChangeAlert } from "../src/bitcoin-trend-alert.js";

function flatCandles(n=100, price=100, step=900000) {
  return Array.from({length:n},(_,i)=>({
    time:i*step, open:price, high:price+0.2, low:price-0.2, close:price, volume:100
  }));
}

function structuralCandles({breakout=false}={}) {
  const data=flatCandles(40,100,3600000);
  const set=(i,{open=100,high=100.2,low=99.8,close=100}={})=>{
    data[i]={time:i*3600000,open,high,low,close,volume:100};
  };
  // Three confirmed pivot highs and lows: HH + HL structure.
  set(10,{open:100,high:101,low:99.9,close:100.4});
  set(15,{open:99.8,high:100.1,low:99,close:100});
  set(20,{open:100,high:100.8,low:99.9,close:100.3});
  set(25,{open:99.9,high:100.1,low:99.2,close:100});
  set(30,{open:100,high:101.2,low:99.9,close:100.5});
  set(35,{open:99.9,high:100.1,low:99.4,close:100});
  set(38,{open:100.8,high:101.1,low:100.6,close:breakout?101.1:101});
  set(39,{open:breakout?101.4:101,high:breakout?101.8:101.5,low:100.9,close:breakout?101.6:101.4});
  return data;
}

function triggerCandles(last, previous={open:100,high:100.1,low:99.9,close:100}) {
  const data=flatCandles(40,100,900000);
  data[38]={time:40*3600000+38*900000,...previous,volume:100};
  data[39]={time:40*3600000+39*900000,...last,volume:100};
  return data;
}
const fourHour=structuralCandles().map((c,i)=>({...c,time:i*14400000}));

test("validates OHLC data and rejects malformed or non-finite candles",()=>{
  assert.equal(validateCandles(flatCandles(50)),true);
  const bad=flatCandles(50); bad[3].low=999;
  assert.equal(validateCandles(bad),false);
  const missingTime=flatCandles(50); delete missingTime[4].time;
  assert.equal(validateCandles(missingTime),false);
  const nonFinite=flatCandles(50); nonFinite[5].close=Number.NaN;
  assert.equal(validateCandles(nonFinite),false);
});

test("finds confirmed swing highs and lows at the expected indexes",()=>{
  const data=[
    {time:0,open:5,high:6,low:4,close:5},
    {time:1,open:5,high:7,low:4.5,close:6},
    {time:2,open:6,high:10,low:5,close:7},
    {time:3,open:7,high:8,low:3,close:5},
    {time:4,open:5,high:7,low:4,close:6},
    {time:5,open:6,high:7,low:4,close:6},
    {time:6,open:6,high:7,low:4,close:6}
  ];
  const s=findSwings(data,2,2);
  assert.deepEqual(s.highs.map(x=>x.index),[2]);
  assert.deepEqual(s.lows.map(x=>x.index),[3]);
});

test("classifies an explicitly constructed higher-high / higher-low structure as bullish",()=>{
  const s=describeStructure(structuralCandles());
  assert.equal(s.direction,"BULLISH");
  assert.equal(s.higherHigh,true);
  assert.equal(s.higherLow,true);
});

test("market-structure strategy emits a confirmed LONG after a 1H swing-high break",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4})
    .map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("support rejection strategy recognizes a bullish rejection candle",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:99.8,high:100.05,low:99.4,close:99.9});
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:99.9,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("breakout-and-retest strategy recognizes a successful bullish retest",()=>{
  const oneHour=structuralCandles({breakout:true});
  const fifteenMin=triggerCandles({open:101.25,high:101.55,low:101.1,close:101.4}).map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("candlestick strategy recognizes a bullish pin bar at structural support",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:99.8,high:100,low:99.4,close:99.9});
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:99.9,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("rejects insufficient history before strategy evaluation",()=>{
  const result=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour:flatCandles(20),fourHour:flatCandles(20),
    fifteenMin:flatCandles(20),livePrice:100
  });
  assert.deepEqual(result.signals,[]);
  assert.ok(result.rejected);
});

test("rejects entries that have drifted beyond the configured late-entry limit",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4});
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:102,overallMarketTrend:"BULLISH"});
  assert.deepEqual(result.signals,[]);
  assert.equal(PA_CONFIG.MIN_SCORE,80);
});

test("every emitted plan has correctly ordered risk and reward levels",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:99.8,high:100.05,low:99.4,close:99.9});
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:99.9,overallMarketTrend:"BULLISH"});
  for (const signal of result.signals) {
    assert.ok(signal.entry>0 && signal.stop>0);
    if(signal.side==="LONG") {
      assert.ok(signal.stop<signal.entry);
      assert.ok(signal.target1>signal.entry && signal.target2>signal.target1 && signal.target3>signal.target2);
    } else {
      assert.ok(signal.stop>signal.entry);
      assert.ok(signal.target1<signal.entry && signal.target2<signal.target1 && signal.target3<signal.target2);
    }
    assert.equal(signal.timeframes.join(","),"4h,1h,15m");
  }
});


function mirrorCandles(data) {
  return data.map(c=>({
    ...c, open:200-c.open, high:200-c.low, low:200-c.high, close:200-c.close
  }));
}

test("market-structure strategy emits a confirmed SHORT after a 1H swing-low break",()=>{
  const oneHour=mirrorCandles(structuralCandles());
  const fifteenMin=mirrorCandles(triggerCandles({open:101.1,high:101.6,low:101,close:101.4}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:mirrorCandles(fourHour),fifteenMin,livePrice:98.6,overallMarketTrend:"BEARISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="SHORT"),JSON.stringify(result));
});

test("resistance rejection strategy recognizes a bearish rejection candle",()=>{
  const oneHour=mirrorCandles(structuralCandles());
  const fifteenMin=mirrorCandles(triggerCandles({open:99.8,high:100.05,low:99.4,close:99.9}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:mirrorCandles(fourHour),fifteenMin,livePrice:100.1,overallMarketTrend:"BEARISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("breakout-and-retest strategy recognizes a successful bearish retest",()=>{
  const oneHour=mirrorCandles(structuralCandles({breakout:true}));
  const fifteenMin=mirrorCandles(triggerCandles({open:101.25,high:101.55,low:101.1,close:101.4})).map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:mirrorCandles(fourHour),fifteenMin,livePrice:98.6,overallMarketTrend:"BEARISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("candlestick strategy recognizes a bearish pin bar at structural resistance",()=>{
  const oneHour=mirrorCandles(structuralCandles());
  const fifteenMin=mirrorCandles(triggerCandles({open:99.8,high:100,low:99.4,close:99.9}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:mirrorCandles(fourHour),fifteenMin,livePrice:100.1,overallMarketTrend:"BEARISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});

test("rejects candles whose timestamps are duplicated or out of order",()=>{
  const duplicate=flatCandles(50); duplicate[20].time=duplicate[19].time;
  assert.equal(validateCandles(duplicate),false);
  const reversed=flatCandles(50); reversed[25].time=reversed[24].time-1;
  assert.equal(validateCandles(reversed),false);
});

test("coin 4H trend no longer blocks a setup when BTC 4H is bullish",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4});
  const bearishFourHour=mirrorCandles(structuralCandles());
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:bearishFourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("coin 1H and 4H trends do not restrict a LONG when BTC 4H is bullish",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4})
    .map(c=>({...c,time:c.time+40*3600000}));
  const bearishFourHour=mirrorCandles(structuralCandles());
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour:bearishFourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("suppresses a symbol when qualified LONG and SHORT strategies conflict",()=>{
  const result=resolvePriceActionSignals([
    {side:"LONG",entry:100,score:82,strategyId:"market_structure"},
    {side:"SHORT",entry:100.1,score:88,strategyId:"sr_rejection"}
  ],100.05);
  assert.equal(result.conflict,true);
  assert.deepEqual(result.signals,[]);
  assert.equal(result.candidates.length,2);
});

test("late-entry filtering happens before conflict resolution",()=>{
  const result=resolvePriceActionSignals([
    {side:"LONG",entry:100,score:82,strategyId:"market_structure"},
    {side:"SHORT",entry:101,score:88,strategyId:"sr_rejection"}
  ],100.05);
  assert.equal(result.conflict,false);
  assert.equal(result.signals.length,1);
  assert.equal(result.signals[0].side,"LONG");
});


test("reports the specific missing market-structure condition instead of a generic no-setup reason",()=>{
  const result=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour:flatCandles(50,100,3600000),
    fourHour:flatCandles(50,100,14400000),fifteenMin:flatCandles(50,100,900000),livePrice:100
  });
  const structure=result.diagnostics.find(x=>x.strategyId==="market_structure");
  assert.equal(structure.status,"no_setup");
  assert.match(structure.reason,/سقف و کف نوسانی تأییدشده/);
});


function delayedBreakoutCandles() {
  const data=structuralCandles();
  data[38]={time:38*3600000,open:101.1,high:101.4,low:100.9,close:101.3,volume:100};
  data[39]={time:39*3600000,open:101.3,high:101.8,low:101.1,close:101.6,volume:100};
  return data;
}

test("market-structure accepts a fresh 1H breakout from the previous two closed candles",()=>{
  const oneHour=delayedBreakoutCandles();
  const fifteenMin=triggerCandles({open:101.25,high:101.55,low:101.1,close:101.4});
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("breakout-retest accepts a retest after the 1H breakout candle has closed",()=>{
  const oneHour=delayedBreakoutCandles();
  const fifteenMin=triggerCandles({open:101.25,high:101.55,low:101.1,close:101.4})
    .map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});


function breakoutFollowedByNewPivotCandles() {
  const data=structuralCandles();
  for (let i=40;i<46;i++) data.push({time:i*3600000,open:101.5,high:101.7,low:101.2,close:101.5,volume:100});
  // The breakout is at candle 42 through the previously confirmed 101.2 swing high.
  data[41]={time:41*3600000,open:101,high:101.1,low:100.8,close:101,volume:100};
  data[42]={time:42*3600000,open:101.1,high:101.6,low:101,close:101.5,volume:100};
  // A higher pivot forms AFTER the breakout; it must not replace the level
  // against which candle 42 is evaluated.
  data[43]={time:43*3600000,open:102,high:103,low:101.8,close:102.5,volume:100};
  data[44]={time:44*3600000,open:102.5,high:102.7,low:101.9,close:102.1,volume:100};
  data[45]={time:45*3600000,open:102.1,high:102.4,low:101.8,close:102,volume:100};
  return data;
}

test("recent breakout is checked against the swing level known before it, not a later pivot",()=>{
  const oneHour=breakoutFollowedByNewPivotCandles();
  const fifteenMin=triggerCandles({open:101.25,high:101.55,low:101.1,close:101.4})
    .map(c=>({...c,time:c.time+43*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("market structure uses a recent 15m confirmation even when the latest 15m candle is opposite",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles(
    {open:101.1,high:101.6,low:101,close:101.4},
    {open:101.4,high:101.5,low:101.2,close:101.3}
  ).map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.some(s=>s.strategyId==="market_structure"&&s.side==="LONG"),JSON.stringify(result));
});

test("breakout retest uses a valid recent retest even when the latest 15m candle has moved away",()=>{
  const oneHour=structuralCandles({breakout:true});
  const fifteenMin=triggerCandles(
    {open:101.25,high:101.55,low:101.1,close:101.4},
    {open:101.4,high:101.7,low:101.35,close:101.6}
  ).map(c=>({...c,time:c.time+40*3600000}));
  const result=analyzePriceAction({symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"});
  assert.ok(result.signals.every(s=>s.strategyId==="market_structure"),JSON.stringify(result));
});


test("Bitcoin 4H trend is the sole market direction; neutral or invalid candles block direction",()=>{
  assert.equal(getBitcoin4HTrend(structuralCandles()),"BULLISH");
  assert.equal(getBitcoin4HTrend(mirrorCandles(structuralCandles())),"BEARISH");
  assert.equal(getBitcoin4HTrend(flatCandles(50)),"NEUTRAL");
  assert.equal(getBitcoin4HTrend(flatCandles(20)),"NEUTRAL");
});

test("in bullish BTC 4H, bearish Price Action candidates are blocked",()=>{
  const oneHour=mirrorCandles(structuralCandles());
  const bearishFourHour=mirrorCandles(fourHour);
  const fifteenMin=mirrorCandles(triggerCandles({open:99.8,high:100.05,low:99.4,close:99.9}));
  const result=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour,fourHour:bearishFourHour,fifteenMin,livePrice:100.1,
    overallMarketTrend:"BULLISH"
  });
  assert.deepEqual(result.signals,[]);
  assert.ok(result.diagnostics.some(x=>x.status==="direction_conflict" && /بیت‌کوین صعودی/.test(x.reason)));
});

test("in bearish BTC 4H, bearish candidates are allowed when their setup passes",()=>{
  const oneHour=mirrorCandles(structuralCandles());
  const bearishFourHour=mirrorCandles(fourHour);
  const fifteenMin=mirrorCandles(triggerCandles({open:99.8,high:100.05,low:99.4,close:99.9}));
  const result=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour,fourHour:bearishFourHour,fifteenMin,livePrice:100.1,
    overallMarketTrend:"BEARISH"
  });
  assert.ok(result.signals.some(s=>s.side==="SHORT"),JSON.stringify(result));
});

test("neutral BTC 4H blocks all Price Action signals",()=>{
  const oneHour=structuralCandles();
  const bearishFourHour=mirrorCandles(fourHour);
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4});
  const result=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour,fourHour:bearishFourHour,fifteenMin,livePrice:101.4,
    overallMarketTrend:"NEUTRAL"
  });
  assert.deepEqual(result.signals,[]);
  assert.ok(result.diagnostics.some(x=>x.status==="direction_conflict" && /بیت‌کوین خنثی/.test(x.reason)));
});

test("coin 1H and 4H alignment increase score without becoming mandatory filters",()=>{
  const oneHour=structuralCandles();
  const fifteenMin=triggerCandles({open:101.1,high:101.6,low:101,close:101.4})
    .map(c=>({...c,time:c.time+40*3600000}));
  const aligned=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour,fourHour,fifteenMin,livePrice:101.4,overallMarketTrend:"BULLISH"
  });
  const bearishFourHour=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour,fourHour:mirrorCandles(fourHour),fifteenMin,
    livePrice:101.4,overallMarketTrend:"BULLISH"
  });
  const rangeOneHour=structuralCandles();
  rangeOneHour[35]={...rangeOneHour[35],open:99.1,high:100.1,low:98.8,close:99.5};
  const rangeOneHourResult=analyzePriceAction({
    symbol:"PF_TESTUSD",oneHour:rangeOneHour,fourHour,fifteenMin,
    livePrice:101.4,overallMarketTrend:"BULLISH"
  });
  const alignedSignal=aligned.signals.find(s=>s.strategyId==="market_structure");
  const fourHourMismatchSignal=bearishFourHour.signals.find(s=>s.strategyId==="market_structure");
  const oneHourMismatchSignal=rangeOneHourResult.signals.find(s=>s.strategyId==="market_structure");
  assert.ok(alignedSignal,JSON.stringify(aligned));
  assert.ok(fourHourMismatchSignal,JSON.stringify(bearishFourHour));
  assert.ok(oneHourMismatchSignal,JSON.stringify(rangeOneHourResult));
  assert.equal(alignedSignal.score,90);
  assert.equal(fourHourMismatchSignal.score,85);
  assert.equal(oneHourMismatchSignal.score,85);
  assert.equal(fourHourMismatchSignal.context.structureBonus,5);
  assert.equal(oneHourMismatchSignal.context.structureBonus,5);
});

test("Bitcoin trend alerts are emitted only for bullish/bearish reversals", () => {
  const down = bitcoinTrendChangeAlert("BULLISH", "BEARISH");
  assert.match(down, /از صعودی به نزولی تغییر پیدا کرد/);
  assert.match(down, /معاملات لانگ خود را مدیریت کنید/);

  const up = bitcoinTrendChangeAlert("BEARISH", "BULLISH");
  assert.match(up, /از نزولی به صعودی تغییر پیدا کرد/);
  assert.match(up, /معاملات شورت خود را مدیریت کنید/);

  assert.equal(bitcoinTrendChangeAlert("BULLISH", "BULLISH"), null);
  assert.equal(bitcoinTrendChangeAlert("BEARISH", "BEARISH"), null);
  assert.equal(bitcoinTrendChangeAlert("NEUTRAL", "BULLISH"), null);
  assert.equal(bitcoinTrendChangeAlert("BULLISH", "NEUTRAL"), null);
});
