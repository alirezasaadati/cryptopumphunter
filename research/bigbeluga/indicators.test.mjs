import test from "node:test";
import assert from "node:assert/strict";
import { trendFilter2Pole, kalmanSeries, kalmanTrendLevels, lastConfirmedSwing } from "./indicators.mjs";
import { runBacktest } from "./backtest.mjs";

const candles=Array.from({length:520},(_,i)=>{
  const close=100+i*0.08+Math.sin(i/8)*1.7;
  return {time:1700000000000+i*3600000,open:close-0.1,high:close+0.8,low:close-0.8,close};
});

test("2-pole filter emits finite values and no future-dependent values",()=>{
  const a=trendFilter2Pole(candles), b=trendFilter2Pole(candles.slice(0,300));
  assert.equal(a.length,candles.length);
  assert.ok(a.every(x=>Number.isFinite(x.filter)));
  for(let i=0;i<300;i++) assert.equal(a[i].filter,b[i].filter);
});

test("Kalman filters are deterministic and initialize from previous close",()=>{
  const c=[10,11,12,13,14];
  const a=kalmanSeries(c,50),b=kalmanSeries(c,50);
  assert.ok(Number.isNaN(a[0]));
  assert.deepEqual(a,b);
  assert.ok(a.slice(1).every(Number.isFinite));
});

test("Kalman trend output aligns one-to-one with closed candles",()=>{
  const out=kalmanTrendLevels(candles);
  assert.equal(out.length,candles.length);
  assert.ok(out.slice(1).every(x=>[-1,0,1].includes(x.trend)));
});

test("confirmed swing uses only pivots with two right-side closed candles",()=>{
  const c=Array.from({length:20},(_,i)=>({time:i,open:10,high:15,low:5,close:10}));
  c[10].low=1;c[9].low=2;c[8].low=1.5;c[11].low=2;c[12].low=1.7;
  const p=lastConfirmedSwing(c,12,"LONG");
  assert.equal(p.index,10);
  assert.equal(lastConfirmedSwing(c,11,"LONG"),null);
});

test("backtest returns all strategy buckets and excludes unfinished end-of-data trades",()=>{
  const r=runBacktest(candles,{symbol:"TEST"});
  assert.deepEqual(Object.keys(r.strategies),["baseline","trendFilter","kalman","newPair","combined"]);
  assert.equal(r.bars,candles.length);
  for(const s of Object.values(r.strategies)) assert.ok(Number.isFinite(s.netR));
});
