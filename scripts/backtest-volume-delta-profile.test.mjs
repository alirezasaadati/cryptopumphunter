import test from "node:test";
import assert from "node:assert/strict";
import { buildCandles, replayVariant } from "./backtest-volume-delta-profile.mjs";

const events = [
  { timestamp: 1000, price: 100, quoteVolume: 100, aggressorSide: "buy", executionUid: "a" },
  { timestamp: 2000, price: 101, quoteVolume: 101, aggressorSide: "sell", executionUid: "b" },
  { timestamp: 3601000, price: 102, quoteVolume: 102, aggressorSide: "buy", executionUid: "c" },
  { timestamp: 7201000, price: 103, quoteVolume: 103, aggressorSide: "sell", executionUid: "d" }
];

test("aggregates public executions into chronological OHLC candles", () => {
  const candles = buildCandles(events, 60);
  assert.equal(candles.length, 3);
  assert.equal(candles[0].open, 100);
  assert.equal(candles[0].high, 101);
  assert.equal(candles[0].low, 100);
  assert.equal(candles[0].close, 101);
  assert.equal(candles[0].closeTime, 3600000);
});

test("replay harness evaluates closed candles and returns a stable empty result when filtered", () => {
  const result = replayVariant(events, {
    intervalMinutes: 60, profileHours: 24, binPercent: 0.1,
    minScore: 101, minProfileTrades: 1, rr: 1.5,
    maxHoldBars: 2, feeBps: 0, slippageBps: 0,
    variant: "vp_only"
  });
  assert.equal(result.candles, 3);
  assert.equal(result.trades.length, 0);
  assert.equal(result.netR, 0);
});

test("fills missing time buckets with flat synthetic candles", () => {
  const candles = buildCandles([
    { timestamp: 1000, price: 100, quoteVolume: 100, aggressorSide: "buy", executionUid: "x" },
    { timestamp: 3 * 3600000 + 1000, price: 103, quoteVolume: 103, aggressorSide: "sell", executionUid: "y" }
  ], 60);
  assert.equal(candles.length, 4);
  assert.equal(candles[1].synthetic, true);
  assert.equal(candles[1].open, 100);
  assert.equal(candles[1].closeTime, 7200000);
});
