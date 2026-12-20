import { test } from "node:test";
import assert from "node:assert/strict";
import { runPredictiveBacktest } from "./predictive-entry-backtest.mjs";

const candle=(time,open,high,low,close)=>({time,open,high,low,close});

test("replay opens from information available at the signal bar and records a forward TP",()=>{
  const bars=[
    candle(1,99.9,100.1,99.8,100.0),
    candle(2,100.0,100.3,99.85,100.2),
    candle(3,100.2,101.0,100.1,100.9),
    candle(4,100.9,101.1,100.8,101.0)
  ];
  const contexts=[
    null,
    {oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",support:100},
    {oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",support:100},
    {oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",support:100}
  ];
  const report=runPredictiveBacktest({datasets:[{symbol:"TEST",bars5m:bars,contextByBar:contexts}]});
  assert.equal(report.summary.trades,1);
  assert.equal(report.summary.wins,1);
  assert.equal(report.trades[0].exitReason,"TP1");
  assert.ok(report.trades[0].signalTime===2);
});

test("same-bar stop and target is conservatively counted as stop",()=>{
  const bars=[
    candle(1,99.9,100.1,99.8,100.0),
    candle(2,100.0,100.3,99.85,100.2),
    candle(3,100.2,101.0,99.7,100.9)
  ];
  const contexts=[null,{oneHourStructure:"BULLISH",fourHourStructure:"BULLISH",support:100},null];
  const report=runPredictiveBacktest({datasets:[{symbol:"TEST",bars5m:bars,contextByBar:contexts}]});
  assert.equal(report.summary.trades,1);
  assert.equal(report.trades[0].exitReason,"STOP");
  assert.equal(report.trades[0].rMultiple,-1);
});
