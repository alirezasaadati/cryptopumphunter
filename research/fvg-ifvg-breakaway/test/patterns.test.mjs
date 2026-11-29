import test from "node:test";
import assert from "node:assert/strict";
import { detectFeatures } from "../src/index.mjs";

function fixture() {
  const rows = [];
  for (let i = 0; i < 29; i++) {
    rows.push({
      time: i * 60_000, open: 100, high: 101, low: 99, close: 100,
      baseVol: 10, quoteVol: 1000
    });
  }
  rows.push({
    time: 29 * 60_000, open: 102.5, high: 103.5, low: 102, close: 103.2,
    baseVol: 20, quoteVol: 2064
  });
  return rows;
}

test("detects a bullish three-candle FVG on the latest closed candle", () => {
  const result = detectFeatures(fixture());
  assert.equal(result.enoughHistory, true);
  assert.equal(result.currentFvgs.some(x => x.side === "BULLISH"), true);
});

test("reports volume expansion against the prior 20-bar median", () => {
  const result = detectFeatures(fixture());
  assert.equal(result.volumeExpansion, true);
});

test("does not claim an insufficient history is a valid setup", () => {
  const result = detectFeatures(fixture().slice(0, 10));
  assert.equal(result.enoughHistory, false);
});
