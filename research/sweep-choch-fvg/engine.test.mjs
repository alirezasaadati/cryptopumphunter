import test from 'node:test';
import assert from 'node:assert/strict';
import {pivots,detectSweeps,findOpposingObTarget,simulate,backtest} from './engine.mjs';
test('pivot becomes usable only after right-side confirmation candles close',()=>{
  const c=[{high:1,low:0},{high:2,low:1},{high:5,low:2},{high:3,low:1},{high:2,low:0}];
  const p=pivots(c,2,2)[0];assert.equal(p.high,5);assert.equal(p.confirmedAt,4);
});
test('sweep requires wick beyond a previously confirmed pivot and close back through level',()=>{
  const c=Array.from({length:12},(_,i)=>({time:i*900000,open:10,high:11,low:9,close:10,volume:1}));
  c[2]={...c[2],low:8,close:9.5};c[5]={...c[5],low:7,close:10};
  const s=detectSweeps(c);assert.ok(s.some(x=>x.direction==='LONG'&&x.index===5));
});
test('a candle sweeping both sides is not assigned an arbitrary direction',()=>{
  const c=Array.from({length:12},()=>({time:0,open:10,high:11,low:9,close:10}));
  c[2]={...c[2],low:8,high:14};c[5]={...c[5],low:7,high:15,close:10};
  assert.equal(detectSweeps(c).length,0);
});
test('target cannot be booked on the same candle that fills the entry',()=>{
  const m1=[{time:0,low:10,high:11},{time:60000,low:8,high:13},{time:120000,low:10,high:13}];
  const t=simulate(m1,{direction:'LONG',entry:10,stop:7,target:12,entryIndex:0,feeBpsPerSide:0,slippageBpsPerSide:0});
  assert.equal(t.outcome,'TARGET');assert.equal(t.exitTime,120000);
});
test('same-candle entry and stop is conservatively recorded as stop',()=>{
  const m1=[{time:0,low:10,high:11},{time:60000,low:6,high:11}];
  const t=simulate(m1,{direction:'LONG',entry:10,stop:7,target:12,entryIndex:0,feeBpsPerSide:0,slippageBpsPerSide:0});
  assert.equal(t.outcome,'STOP');
});
test('empty input gives deterministic empty report',()=>{
  const r=backtest({m15:[],m1:[],m5:[]});assert.equal(r.trades,0);assert.equal(r.winRate,0);
});

test('M5 OB target requires a close through a previously confirmed swing',()=>{
  const m5=Array.from({length:10},(_,i)=>({time:i*300000,open:10,high:11,low:6,close:10}));
  m5[2]={...m5[2],high:12,low:5};
  m5[5]={...m5[5],open:10,close:10.5,high:11.5,low:9};
  m5[6]={...m5[6],open:5,close:4.5,high:10,low:4};
  const ob=findOpposingObTarget({m5,direction:'LONG',entry:8,fvgCloseTime:7*300000});
  assert.equal(ob.level,9);assert.equal(ob.confirmedAt,7*300000);
});
test('M5 OB confirmation after FVG close is not used',()=>{
  const m5=Array.from({length:10},(_,i)=>({time:i*300000,open:10,high:11,low:6,close:10}));
  m5[2]={...m5[2],high:12,low:5};
  m5[5]={...m5[5],open:10,close:10.5,high:11.5,low:9};
  m5[6]={...m5[6],open:5,close:4.5,high:10,low:4};
  const ob=findOpposingObTarget({m5,direction:'LONG',entry:8,fvgCloseTime:6*300000+60000});
  assert.equal(ob,null);
});
