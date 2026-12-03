import test from "node:test";
import assert from "node:assert/strict";
import { filterAllowedSignals, isAllowedSignalDirection } from "../src/signal-direction-policy.js";

const make = side => ({ id: side, side });

test("both LONG and SHORT signals are allowed", () => {
  assert.equal(isAllowedSignalDirection(make("LONG")), true);
  assert.equal(isAllowedSignalDirection(make("SHORT")), true);
});

test("unknown and malformed directions are rejected", () => {
  assert.equal(isAllowedSignalDirection(make("FLAT")), false);
  assert.equal(isAllowedSignalDirection(null), false);
});

test("filter preserves both supported directions and rejects invalid candidates", () => {
  const long = make("LONG"), short = make("SHORT");
  assert.deepEqual(filterAllowedSignals([long, make("FLAT"), null, short]), [long, short]);
  assert.deepEqual(filterAllowedSignals(null), []);
});
