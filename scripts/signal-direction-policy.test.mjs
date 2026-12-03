import test from "node:test";
import assert from "node:assert/strict";
import { filterAllowedSignals, isAllowedSignalDirection } from "../src/signal-direction-policy.js";

const make = (side, riskLevel = "STANDARD") => ({ id: side + riskLevel, side, riskLevel });

test("KST + EMA200 signal policy permits both LONG and SHORT candidates", () => {
  assert.equal(isAllowedSignalDirection(make("LONG")), true);
  assert.equal(isAllowedSignalDirection(make("LONG", "HIGH_RISK")), true);
  assert.equal(isAllowedSignalDirection(make("SHORT")), true);
  assert.equal(isAllowedSignalDirection(make("SHORT", "HIGH_RISK")), true);
});

test("signal direction policy rejects malformed or unsupported directions", () => {
  assert.equal(isAllowedSignalDirection(make("BUY")), false);
  assert.equal(isAllowedSignalDirection(null), false);
  assert.equal(isAllowedSignalDirection({ side: "" }), false);
});

test("filter preserves valid LONG and SHORT objects and removes malformed candidates", () => {
  const standardLong = make("LONG");
  const riskyLong = make("LONG", "HIGH_RISK");
  const standardShort = make("SHORT");
  const riskyShort = make("SHORT", "HIGH_RISK");
  const result = filterAllowedSignals([standardLong, riskyLong, standardShort, riskyShort, make("BUY"), null]);
  assert.deepEqual(result, [standardLong, riskyLong, standardShort, riskyShort]);
  assert.equal(filterAllowedSignals(null).length, 0);
});
