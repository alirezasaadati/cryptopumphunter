// CHARACTERIZATION TEST: records current behavior before the stop-pivot fix.
// This test should be deliberately updated when structureStrategy starts using
// only pivots confirmed at the breakout candle's close.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzePriceAction,
  findSwings,
  PA_CONFIG
} from "../src/price-action-engine.js";
import { LOOKAHEAD_FIXTURE } from "./fixtures/lookahead-scenario.mjs";

test("CHARACTERIZATION: structureStrategy stop uses unconfirmed pivot (look-ahead)", () => {
  const { oneHour } = LOOKAHEAD_FIXTURE;
  const right = PA_CONFIG.PIVOT_RIGHT;

  assert.equal(oneHour.length, 46, "fixture must have 46 1H candles");

  const fullSwings = findSwings(oneHour);
  const pivot43 = fullSwings.lows.find(p => p.index === 43);
  assert.ok(pivot43, "pivot low at index 43 must exist in full series");
  assert.equal(pivot43.price, 100.0);
  assert.equal(pivot43.index + right, 45);

  // At breakout index 44, pivot 43 is not confirmed yet.
  const atBreakout = findSwings(oneHour.slice(0, 45));
  assert.equal(
    atBreakout.lows.find(p => p.index === 43),
    undefined,
    "pivot 43 must not be confirmed at breakout index 44"
  );

  // An older confirmed pivot is available as a legitimate alternative.
  const pivot35AtBreakout = atBreakout.lows.find(p => p.index === 35);
  assert.ok(pivot35AtBreakout, "confirmed pivot 35 must exist at breakout");
  assert.equal(pivot35AtBreakout.price, 99.4);

  const result = analyzePriceAction(LOOKAHEAD_FIXTURE);
  const signal = result.signals.find(s => s.strategyId === "market_structure");

  assert.ok(
    signal,
    `market_structure LONG must be emitted. signals=${JSON.stringify(result.signals)}, diagnostics=${JSON.stringify(result.diagnostics)}`
  );
  assert.equal(signal.side, "LONG");

  // Current code chooses pivot 43 for the stop, rather than confirmed pivot 35.
  const stop = signal.stop;
  assert.ok(
    stop > 99.5 && stop < 100.0,
    `expected stop just below unconfirmed pivot 43 (100.0), got ${stop}`
  );
  assert.ok(
    stop > 99.5,
    `stop ${stop} should be clearly above the confirmed alternative pivot 35 (99.4)`
  );

  console.log(
    `\n[look-ahead characterization]\n` +
    `  unconfirmed pivot 43: low=100.0, confirmIndex=45\n` +
    `  confirmed pivot 35:   low=99.4\n` +
    `  breakout index:       44\n` +
    `  captured stop:        ${stop}\n`
  );
});
