import test from "node:test";
import assert from "node:assert/strict";
import { filterAllowedSignals, isAllowedSignalDirection } from "../src/signal-direction-policy.js";

const make = (side, riskLevel = "STANDARD") => ({ id: side + riskLevel, side, riskLevel });

test("legacy default remains SHORT-only while an explicit bullish regime permits LONG", () => {
  assert.equal(isAllowedSignalDirection(make("LONG")), false);
  assert.equal(isAllowedSignalDirection(make("LONG"), "LONG"), true);
  assert.equal(isAllowedSignalDirection(make("SHORT"), "LONG"), false);
  assert.equal(isAllowedSignalDirection(make("LONG", "HIGH_RISK")), false);
  assert.equal(isAllowedSignalDirection(make("SHORT")), true);
  assert.equal(isAllowedSignalDirection(make("SHORT", "HIGH_RISK")), true);
});

test("signal direction policy rejects malformed or unsupported directions", () => {
  assert.equal(isAllowedSignalDirection(make("BUY")), false);
  assert.equal(isAllowedSignalDirection(null), false);
  assert.equal(isAllowedSignalDirection({ side: "" }), false);
});

test("filter follows the active side and preserves only matching signals", () => {
  const standardLong = make("LONG");
  const riskyLong = make("LONG", "HIGH_RISK");
  const standardShort = make("SHORT");
  const riskyShort = make("SHORT", "HIGH_RISK");
  const result = filterAllowedSignals([standardLong, riskyLong, standardShort, riskyShort, make("BUY"), null]);
  assert.deepEqual(result, [standardShort, riskyShort]);
  assert.deepEqual(filterAllowedSignals([standardLong, standardShort], "LONG"), [standardLong]);
  assert.equal(filterAllowedSignals(null).length, 0);
});
