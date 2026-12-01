import test from 'node:test';
import assert from 'node:assert/strict';
import {pivots,detectSweeps,backtest} from './engine.mjs';
test('pivot finder confirms local swing points',()=>{const c=[{high:1,low:0},{high:2,low:1},{high:5,low:2},{high:3,low:1},{high:2,low:0}];assert.equal(pivots(c,2,2)[0].high,5);});
test('sweep requires wick beyond pivot and close back through level',()=>{const c=Array.from({length:9},(_,i)=>({time:i*900000,open:10,high:11,low:9,close:10,volume:1}));c[2]={...c[2],low:8,close:9.5};c[5]={...c[5],low:7,close:10};const s=detectSweeps(c);assert.ok(s.some(x=>x.direction==='LONG'&&x.index===5));});
test('empty input gives deterministic empty report',()=>{const r=backtest({m15:[],m1:[],m5:[]});assert.equal(r.trades,0);assert.equal(r.winRate,0);});
