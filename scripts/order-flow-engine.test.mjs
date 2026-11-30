import test from "node:test";
import assert from "node:assert/strict";
import { buildVolumeDeltaProfile, detectOrderFlowSignals } from "../src/order-flow-engine.js";

const trades = [
  { timestamp: 1, price: 100, quantity: 2, aggressorSide: "buy" },
  { timestamp: 2, price: 100, quantity: 1, aggressorSide: "sell" },
  { timestamp: 3, price: 101, quantity: 3, aggressorSide: "buy" },
  { timestamp: 4, price: 102, quantity: 2, aggressorSide: "sell" }
];

test("builds volume and delta bins with quote notional", () => {
  const p = buildVolumeDeltaProfile(trades, { binSize: 1 });
  assert.equal(p.tradeCount, 4);
  assert.equal(p.totalVolume, 100*3 + 101*3 + 102*2);
  assert.equal(p.totalDelta, 100*2 - 100 + 101*3 - 102*2);
  assert.equal(p.poc, 100.5);
  assert.ok(p.vah >= p.val);
  assert.equal(p.bins.length, 3);
});

test("rejects trades without a known aggressor side", () => {
  assert.throws(() => buildVolumeDeltaProfile([{ timestamp: 1, price: 10, quantity: 1 }], { binSize: 1 }), /aggressorSide/);
});

test("returns no signals when only one closed candle is provided", () => {
  assert.throws(() => detectOrderFlowSignals({ trades, candles: [{ open: 100, high: 101, low: 99, close: 100 }], binSize: 1 }), /two closed candles/);
});

test("detects a POC reclaim only after a closed candle and positive delta", () => {
  const p = buildVolumeDeltaProfile(trades, { binSize: 1 });
  const result = detectOrderFlowSignals({
    trades: [...trades, { timestamp: 5, price: 103, quantity: 5, aggressorSide: "buy" }],
    candles: [
      { open: 99, high: 100, low: 98, close: 99.5, trades: [{ timestamp: 1, price: 99, quantity: 1, aggressorSide: "sell" }] },
      { open: 100, high: 104, low: 99.5, close: 103, trades: [{ timestamp: 5, price: 103, quantity: 5, aggressorSide: "buy" }] }
    ],
    binSize: 1,
    minScore: 65
  });
  assert.ok(result.profile.poc > 0);
  assert.ok(result.signals.some(s => s.pattern === "POC_RECLAIM" && s.direction === "LONG"));
});
