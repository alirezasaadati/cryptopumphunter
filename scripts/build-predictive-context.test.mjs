import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPredictiveDataset } from "./build-predictive-context.mjs";

test("higher-timeframe context only includes fully closed 1h and 4h bars",()=>{
  const bars=Array.from({length:1440},(_,i)=>({
    time:i*300000,open:100,high:101,low:99,close:100,volume:1
  }));
  const result=buildPredictiveDataset("TESTUSDT",bars);
  assert.equal(result.contextByBar[1438].fourHourBars,29);
  assert.equal(result.contextByBar[1439].fourHourBars,30);
  assert.equal(result.contextByBar[1439].oneHourBars,120);
  assert.equal(result.contextByBar[1439].asOf,bars[1439].time+300000);
});
