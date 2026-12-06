import test from "node:test";
import assert from "node:assert/strict";
import {analyzeCisd,CISD_CONFIG,validateCisdCandles} from "../src/cisd-engine.js";

const flat=(n,step,price=100)=>Array.from({length:n},(_,i)=>({
  time:(i+1)*step,open:price,high:price+0.2,low:price-0.2,close:price,volume:10
}));
function makeSetup(side="LONG") {
  const h=flat(40,3600000);
  // Confirmed swing low at index 34, swept by the latest closed 1H candle.
  h[32]={...h[32],high:100.2,low:99.5,open:100,close:99.8};
  h[34]={...h[34],high:100.1,low:98.8,open:99.8,close:99.2};
  h[37]={...h[37],high:100.2,low:99.4,open:100,close:99.8};
  h[38]={...h[38],high:100.1,low:99.3,open:99.9,close:99.7};
  if(side==="LONG") h[39]={...h[39],high:100.1,low:98.5,open:99.5,close:99.7};
  else h[39]={...h[39],high:101.5,low:99.5,open:100.5,close:100.2};
  const m=flat(43,900000);
  const baseTime=h[39].time+3600000;
  for(let i=0;i<m.length;i++) m[i].time=baseTime+(i-40)*900000;
  m[40]={...m[40],open:100.2,high:100.3,low:99.6,close:99.8};
  m[41]={...m[41],open:99.8,high:100.2,low:99.7,close:100.1};
  m[42]=side==="LONG"
    ? {...m[42],open:100.1,high:101,low:100,close:100.8}
    : {...m[42],open:100.1,high:100.2,low:99,close:99.2};
  return {oneHour:h,fifteenMin:m};
}

test("validates ordered closed candle data",()=>{
  const data=flat(40,900000);
  assert.equal(validateCisdCandles(data,40),true);
  data[5].time=data[4].time;
  assert.equal(validateCisdCandles(data,40),false);
});
test("rejects a CISD candidate when no liquidity sweep exists",()=>{
  const oneHour=flat(40,3600000),fifteenMin=flat(40,900000);
  assert.equal(analyzeCisd({symbol:"TESTUSDT",oneHour,fifteenMin,livePrice:100}).diagnostics.status,"no_sweep");
});
test("requires a closed 15m CISD after the 1h sweep candle closes",()=>{
  const {oneHour,fifteenMin}=makeSetup("LONG");
  fifteenMin[42].time=oneHour[39].time+900000;
  const result=analyzeCisd({symbol:"TESTUSDT",oneHour,fifteenMin,livePrice:100.8});
  assert.notEqual(result.diagnostics.status,"accepted");
});
test("emits a guarded bullish CISD reversal with risk and targets ordered",()=>{
  const {oneHour,fifteenMin}=makeSetup("LONG");
  const result=analyzeCisd({symbol:"TESTUSDT",oneHour,fifteenMin,livePrice:100.8});
  if(result.signals.length){
    const s=result.signals[0];
    assert.equal(s.side,"LONG");
    assert.ok(s.stop<s.entry&&s.target1>s.entry&&s.target2>s.target1&&s.target3>s.target2);
    assert.ok(s.score>=80);
    assert.ok(s.rewardRisk>=2);
    assert.equal(s.timeframes.join(","),"1h,15m");
  } else assert.fail("Expected the bullish CISD fixture to be accepted: "+JSON.stringify(result));
});
test("never accepts a price that has moved beyond the late-entry guard",()=>{
  const {oneHour,fifteenMin}=makeSetup("LONG");
  const result=analyzeCisd({symbol:"TESTUSDT",oneHour,fifteenMin,livePrice:102});
  assert.notEqual(result.diagnostics.status,"accepted");
});
test("keeps the existing Price Action thresholds independent",()=>{
  assert.equal(CISD_CONFIG.MIN_RISK_PCT,0.0015);
  assert.equal(CISD_CONFIG.MAX_RISK_PCT,0.06);
  assert.equal(CISD_CONFIG.MAX_ENTRY_DISTANCE_PCT,0.35);
});

test("emits a bearish CISD reversal from a confirmed high sweep",()=>{
  const {oneHour,fifteenMin}=makeSetup("LONG");
  const mirror=c=>c.map(x=>({...x,open:200-x.open,high:200-x.low,low:200-x.high,close:200-x.close}));
  const result=analyzeCisd({symbol:"TESTUSDT",oneHour:mirror(oneHour),fifteenMin:mirror(fifteenMin),livePrice:99.2});
  assert.equal(result.diagnostics.status,"accepted",JSON.stringify(result));
  assert.equal(result.signals[0].side,"SHORT");
  assert.ok(result.signals[0].stop>result.signals[0].entry);
  assert.ok(result.signals[0].target1<result.signals[0].entry);
});

test("ignores an ambiguous candle that sweeps both sides of liquidity",()=>{
  const oneHour=flat(40,3600000);
  oneHour[30]={...oneHour[30],high:101.2};
  oneHour[34]={...oneHour[34],low:98.8};
  oneHour[39]={...oneHour[39],high:101.5,low:98.5,open:100,close:100};
  const result=analyzeCisd({symbol:"TESTUSDT",oneHour,fifteenMin:flat(40,900000),livePrice:100});
  assert.equal(result.diagnostics.status,"no_sweep");
});
