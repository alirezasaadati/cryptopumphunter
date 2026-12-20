import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePredictiveEntry } from "../src/predictive-entry-engine.js";

const candle=(time,open,high,low,close)=>({time,open,high,low,close});
const longBars=[
  candle(1,99.9,100.1,99.8,100.0),
  candle(2,100.0,100.3,99.85,100.2)
];
const shortBars=[
  candle(1,99.95,100.0,99.9,99.92),
  candle(2,100.0,100.15,99.7,99.8)
];

test("predictive engine emits a long after a closed 5m reclaim, before any 15m close dependency",()=>{
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",
    support:100,resistance:null,fiveMin:longBars,livePrice:100.2
  });
  assert.equal(result.signals.length,1);
  assert.equal(result.signals[0].side,"LONG");
  assert.equal(result.signals[0].status,"SIGNAL");
  assert.ok(result.signals[0].stop<result.signals[0].entry);
  assert.ok(result.signals[0].target1>result.signals[0].entry);
});

test("predictive engine emits a short after a closed 5m rejection",()=>{
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BEARISH",fourHourStructure:"BEARISH",
    support:null,resistance:100,fiveMin:shortBars,livePrice:99.8
  });
  assert.equal(result.signals.length,1);
  assert.equal(result.signals[0].side,"SHORT");
  assert.ok(result.signals[0].stop>result.signals[0].entry);
  assert.ok(result.signals[0].target1<result.signals[0].entry);
});

test("near-level scenario is watch-only until 5m confirmation",()=>{
  const bars=[
    candle(1,100.0,100.15,99.9,100.02),
    candle(2,100.01,100.12,99.8,100.03)
  ];
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"NEUTRAL",
    support:100,resistance:null,fiveMin:bars,livePrice:100.03
  });
  assert.equal(result.signals.length,0);
  assert.equal(result.watchlist.length,1);
  assert.equal(result.watchlist[0].status,"WATCH");
});

test("4h opposing structure blocks counter-trend predictive setup in v1",()=>{
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"BEARISH",
    support:100,resistance:null,fiveMin:longBars,livePrice:100.2
  });
  assert.equal(result.signals.length,0);
  assert.equal(result.watchlist.length,0);
});

test("late price extension expires the forecast instead of chasing",()=>{
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",
    support:100,resistance:null,fiveMin:longBars,livePrice:100.36
  });
  assert.equal(result.signals.length,0);
  assert.equal(result.expired.length,1);
  assert.equal(result.expired[0].status,"EXPIRED");
});

test("invalid or insufficient 5m data cannot create a signal",()=>{
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",
    support:100,resistance:null,fiveMin:[longBars[0]],livePrice:100.2
  });
  assert.equal(result.signals.length,0);
  assert.match(result.rejected,/نامعتبر/);
});

test("long directional breakout without touching support remains WATCH, not SIGNAL",()=>{
  const bars=[candle(1,100.0,100.1,99.95,100.02),candle(2,100.1,100.5,100.05,100.4)];
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",
    support:100,resistance:null,fiveMin:bars,livePrice:100.4
  });
  assert.equal(result.signals.length,0);
  assert.equal(result.watchlist[0].status,"WATCH");
  assert.equal(result.watchlist[0].evidence.touched,false);
});

test("short directional breakdown without touching resistance remains WATCH, not SIGNAL",()=>{
  const bars=[candle(1,100.0,100.05,99.9,99.98),candle(2,99.9,99.95,99.5,99.6)];
  const result=analyzePredictiveEntry({
    symbol:"TESTUSDT",oneHourStructure:"BEARISH",fourHourStructure:"BEARISH",
    support:null,resistance:100,fiveMin:bars,livePrice:99.6
  });
  assert.equal(result.signals.length,0);
  assert.equal(result.watchlist[0].status,"WATCH");
  assert.equal(result.watchlist[0].evidence.touched,false);
});
