import test from "node:test";
import assert from "node:assert/strict";
import {validateSmartMoneyCandles,findConfirmedPivots,classifySmartMoneyTrend,analyzeSmartMoneyLong} from "../src/smart-money-long.js";

function candles(n,step=900000,base=100) {
  return Array.from({length:n},(_,i)=>({time:(i+1)*step,open:base,high:base+0.2,low:base-0.2,close:base+0.05,volume:100}));
}
function risingStructure(n=100,step=14400000) {
  const a=candles(n,step);
  for(let i=0;i<n;i++) {
    const wave=Math.floor(i/10), base=100+wave*2;
    const highPivot=i%10===2, lowPivot=i%10===7;
    a[i]={...a[i],open:base,high:highPivot?base+3:base+1,
      low:lowPivot?base-2:base-1,close:base+0.2};
  }
  return a;
}
test("validates OHLCV candles and rejects malformed data",()=>{
  assert.equal(validateSmartMoneyCandles(candles(30)),true);
  const bad=candles(30);bad[5].low=999;
  assert.equal(validateSmartMoneyCandles(bad),false);
});
test("detects confirmed pivots without treating unconfirmed tail as a pivot",()=>{
  const a=[
    {time:1,open:5,high:6,low:4,close:5,volume:1},
    {time:2,open:5,high:7,low:4.5,close:6,volume:1},
    {time:3,open:6,high:10,low:5,close:7,volume:1},
    {time:4,open:7,high:8,low:3,close:5,volume:1},
    {time:5,open:5,high:7,low:4,close:6,volume:1},
    {time:6,open:6,high:7,low:4,close:6,volume:1},
    {time:7,open:6,high:7,low:4,close:6,volume:1}
  ];
  assert.deepEqual(findConfirmedPivots(a,2,2).highs.map(x=>x.index),[2]);
});
test("classifies a clear higher-high and higher-low sequence as bullish",()=>{
  assert.equal(classifySmartMoneyTrend(risingStructure()),"BULLISH");
});
test("does not create a signal when higher-timeframe trend is not bullish",()=>{
  const r=analyzeSmartMoneyLong({symbol:"TESTUSDT",fourHour:candles(80,14400000),daily:candles(40,86400000),fifteenMin:candles(120)});
  assert.equal(r.signal,null);
  assert.ok(r.diagnostics.includes("4h_trend_not_bullish"));
});
test("requires enough valid history on every timeframe",()=>{
  const r=analyzeSmartMoneyLong({fourHour:candles(10),daily:candles(10),fifteenMin:candles(10)});
  assert.equal(r.signal,null);
  assert.ok(r.diagnostics.includes("insufficient_or_invalid_candles"));
});
