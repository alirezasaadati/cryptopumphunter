import test from "node:test";
import assert from "node:assert/strict";
import { calculateKstEma200, createKstEma200Signal, findLastConfirmedSwing } from "../src/kst-ema200-engine.js";
function candlesFromCloses(closes) {
  return closes.map((close, i) => ({ time: 1_700_000_000_000 + i * 3_600_000,
    open: close, high: close + 0.1, low: close - 0.1, close, volume: 1 }));
}
function addConfirmedSwing(candles, side, index = candles.length - 3) {
  if (side === "LONG") candles[index].low = Math.min(...candles.slice(index - 2, index + 3).map(c => c.low)) - 5;
  else candles[index].high = Math.max(...candles.slice(index - 2, index + 3).map(c => c.high)) + 5;
  return candles;
}
test("KST + EMA200 waits for 200 closed candles", () => {
  assert.equal(calculateKstEma200(candlesFromCloses(Array(199).fill(100))).ready, false);
});
test("LONG signal uses last confirmed swing low and 1R target", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + 0.05 * i + Math.sin(i * 2 * Math.PI / 5));
  closes[259] += 0.5;
  const candles = addConfirmedSwing(candlesFromCloses(closes), "LONG");
  const signal = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles);
  assert.equal(signal?.side, "LONG"); assert.equal(signal?.timeframe, "1h");
  assert.equal(signal?.candleTime, candles.at(-1).time); assert.equal(signal?.entry, candles.at(-1).close);
  assert.equal(signal?.stop, candles.at(-3).low); assert.equal(signal?.targetR, 1);
  assert.ok(Math.abs(signal.target2 - (signal.entry + 2 * (signal.entry - signal.stop))) < 1e-10);
  assert.ok(Math.abs(signal.target3 - (signal.entry + 3 * (signal.entry - signal.stop))) < 1e-10);
  assert.ok(Math.abs(signal.target1 - (signal.entry + signal.entry - signal.stop)) < 1e-10);
});
test("SHORT signal uses last confirmed swing high and 1R target", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 - 0.05 * i + Math.sin(i * 2 * Math.PI / 8));
  closes[259] -= 15;
  const candles = addConfirmedSwing(candlesFromCloses(closes), "SHORT");
  const signal = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles);
  assert.equal(signal?.side, "SHORT"); assert.equal(signal?.timeframe, "1h");
  assert.equal(signal?.candleTime, candles.at(-1).time); assert.equal(signal?.entry, candles.at(-1).close);
  assert.equal(signal?.stop, candles.at(-3).high); assert.equal(signal?.targetR, 1);
  assert.ok(Math.abs(signal.target2 - (signal.entry - 2 * (signal.stop - signal.entry))) < 1e-10);
  assert.ok(Math.abs(signal.target3 - (signal.entry - 3 * (signal.stop - signal.entry))) < 1e-10);
  assert.ok(Math.abs(signal.target1 - (signal.entry - (signal.stop - signal.entry))) < 1e-10);
});
test("no qualifying crossover means no signal", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.1);
  assert.equal(createKstEma200Signal({ symbol: "PF_XBTUSD" }, candlesFromCloses(closes)), null);
});
test("crossover is rejected if no confirmed swing exists", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + 0.05 * i + Math.sin(i * 2 * Math.PI / 5));
  closes[259] += 0.5;
  const candles = candlesFromCloses(closes);
  candles.forEach((c, i) => { c.low = 50 + i * 0.01; });
  assert.equal(createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles), null);
});
test("signal identity is deterministic for repeated scans of the same candle", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + 0.05 * i + Math.sin(i * 2 * Math.PI / 5));
  closes[259] += 0.5;
  const candles = addConfirmedSwing(candlesFromCloses(closes), "LONG");
  const a = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles, 123);
  const b = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles, 456);
  assert.equal(a.id, b.id);
});
test("a pivot needs two closed candles to its right", () => {
  const candles = candlesFromCloses(Array.from({ length: 10 }, (_, i) => 100 + i));
  candles[7].low = 80;
  assert.equal(findLastConfirmedSwing(candles, 8, "LONG"), null);
  assert.equal(findLastConfirmedSwing(candles, 9, "LONG")?.index, 7);
});
