// scripts/price-action-engine.lookahead.test.mjs
//
// CHARACTERIZATION TEST for a known look-ahead bias.
//
// Bug: structureStrategy picks the stop swing via
//      bestSwing(findSwings(oneHour), side, breakout.index)
// which filters by `index < breakout.index` but ignores the pivot's
// *confirmation* index. A pivot at `breakout.index - 1` with PIVOT_RIGHT=2
// is confirmed only at `breakout.index + 1` (i.e. after the breakout candle
// closes), yet it can be selected as the stop reference.
//
// This test asserts the CURRENT (buggy) behavior so that when the fix lands,
// the assertions fail and force an explicit update of this test.
//
// Fixture preconditions verified below:
//   - 1H series has 48 candles.
//   - Low pivot at index 45 (price 100.5), confirmIndex 47 (NOT confirmed
//     at breakout time index 46).
//   - Low pivot at index 42 (price 99.5), confirmIndex 44 (confirmed at
//     breakout time).
//   - Breakout candle at index 46.
//   - 1H structure is BULLISH (HH 101.5 > 101.2; HL 100.5 > 99.5).
//   - market_structure emits a LONG signal with stop ~100.428 (= 100.5 - buf).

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

  // ---------- Precondition: fixture shape ----------

  assert.equal(oneHour.length, 48, "fixture must have 48 1H candles");

  // ---------- Precondition: pivots exist in full series ----------

  const fullSwings = findSwings(oneHour);

  const pivot45 = fullSwings.lows.find(l => l.index === 45);
  assert.ok(pivot45, "pivot low at index 45 must exist in full series");
  assert.equal(pivot45.price, 100.5, "pivot 45 low is 100.5");
  assert.equal(pivot45.index + right, 47,
    "pivot 45 confirmation index is 47 (= index + PIVOT_RIGHT)");

  const pivot42 = fullSwings.lows.find(l => l.index === 42);
  assert.ok(pivot42, "pivot low at index 42 must exist in full series");
  assert.equal(pivot42.price, 99.5, "pivot 42 low is 99.5");
  assert.equal(pivot42.index + right, 44,
    "pivot 42 confirmation index is 44");

  // ---------- Run engine ----------

  const result = analyzePriceAction(LOOKAHEAD_FIXTURE);
  const marketStructureSignal = result.signals.find(
    s => s.strategyId === "market_structure"
  );
  assert.ok(
    marketStructureSignal,
    `market_structure signal must be emitted. ` +
    `Got signals=${JSON.stringify(result.signals.map(s => s.strategyId))}, ` +
    `diagnostics=${JSON.stringify(result.diagnostics)}`
  );
  assert.equal(marketStructureSignal.side, "LONG", "signal is LONG");

  // ---------- Precondition: breakout index and look-ahead window ----------

  const breakoutTime = marketStructureSignal.context.breakoutTime;
  assert.ok(Number.isFinite(breakoutTime),
    "context.breakoutTime must be present on market_structure signal");

  const breakoutIndex = breakoutTime / 3_600_000;
  assert.ok(Number.isInteger(breakoutIndex),
    `breakoutTime (${breakoutTime}) must align with a 1H candle boundary`);
  assert.equal(breakoutIndex, 46,
    "precondition: breakout candle is at index 46");

  // findRecentBreakout uses findSwings(oneHour.slice(0, breakoutIndex)) to
  // look up the level. That slice has 46 elements -> pivot 45 is absent.
  // Pivot 45 is therefore NOT confirmed at breakout time.
  const atBreakout = findSwings(oneHour.slice(0, breakoutIndex));
  const pivot45AtBreakout = atBreakout.lows.find(l => l.index === 45);
  assert.equal(pivot45AtBreakout, undefined,
    "precondition: pivot 45 must NOT be confirmed at breakout time (index 46)");

  // An earlier pivot IS confirmed at breakout time. This is the pivot that
  // a correctly fixed engine should use instead.
  const pivot42AtBreakout = atBreakout.lows.find(l => l.index === 42);
  assert.ok(pivot42AtBreakout,
    "precondition: pivot 42 (99.5) must be confirmed at breakout time");
  assert.equal(pivot42AtBreakout.price, 99.5);

  // ---------- CHARACTERIZATION: assert current (buggy) behavior ----------

  const stop = marketStructureSignal.stop;

  // Current code: bestSwing(fullSwings, "LONG", 46) picks pivot 45 (100.5).
  // Buffer is max(medianRange * 0.18, entry * 0.0005) = max(0.072, 0.0509)
  // = 0.072. So stop = 100.5 - 0.072 = 100.428.
  assert.ok(stop > 100.4 && stop < 100.5,
    `CHARACTERIZATION: expected stop just below pivot 45 (100.5), got ${stop}. ` +
    `If this assertion fails after a code change, the look-ahead fix has ` +
    `taken effect. Update this test to assert the corrected behavior ` +
    `(stop should be ~99.428, near pivot 42).`);

  // Cross-check: stop is well above pivot 42 (99.5), proving the engine did
  // NOT use the earlier confirmed pivot.
  assert.ok(stop > 99.6,
    `CHARACTERIZATION: stop (${stop}) must be well above pivot 42 (99.5), ` +
    `proving the engine selected the unconfirmed pivot 45.`);

  // ---------- Report ----------

  console.log(
    `\n[look-ahead characterization]\n` +
    `  unconfirmed pivot 45: index=45, low=100.5, confirmIndex=47 (via PIVOT_RIGHT=${right})\n` +
    `  confirmed pivot 42:   index=42, low=99.5,  confirmIndex=44\n` +
    `  breakout candle:      index=${breakoutIndex}\n` +
    `  captured stop:        ${stop}\n` +
    `  expected after fix:   stop ~99.428 (uses pivot 42)\n`
  );
});
