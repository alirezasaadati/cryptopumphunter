import test from 'node:test';
import assert from 'node:assert/strict';
import { atr, ema, simulateTrade, runBacktest } from './engine.mjs';

test('EMA returns null before warmup and computes after warmup',()=>{
  assert.equal(ema([1,2],3),null);
  assert.ok(ema([1,2,3,4],3)>2);
});
test('ATR rejects insufficient history',()=>{
  assert.equal(atr([{high:2,low:1,close:1.5}],0),null);
});
test('same candle stop and target resolves to stop',()=>{
  const cs=Array.from({length:5},(_,i)=>({time:i,open:100,high:101,low:99,close:100,volume:1}));
  cs[2]={time:2,open:100,high:112,low:88,close:100,volume:1};
  const t=simulateTrade(cs,{direction:'LONG',entry:100,stop:90,target:110,entryIndex:1},{feeBpsPerSide:0,slippageBpsPerSide:0});
  assert.equal(t.outcome,'STOP');
  assert.equal(t.netR,-1);
});
test('empty history produces stable zero-trade report',()=>{
  const r=runBacktest([], 'LONG');
  assert.equal(r.trades,0);
  assert.equal(r.expectancyR,0);
});
