import test from "node:test";
import assert from "node:assert/strict";
import { calculateKstEma200, createKstEma200Signal } from "../src/kst-ema200-engine.js";

function candlesFromCloses(closes) {
  return closes.map((close, i) => ({
    time: 1_700_000_000_000 + i * 3_600_000,
    open: close, high: close, low: close, close, volume: 1
  }));
}

test("KST + EMA200 waits for 200 closed candles", () => {
  assert.equal(calculateKstEma200(candlesFromCloses(Array(199).fill(100))).ready, false);
});

test("KST engine reports valid closed-candle diagnostics and deterministic signal identity", () => {
  const closes = Array.from({ length: 240 }, (_, i) => 100 + i * 0.1 + Math.sin(i / 5));
  const candles = candlesFromCloses(closes);
  const result = calculateKstEma200(candles);
  assert.equal(result.ready, true);
  assert.equal(Number.isFinite(result.ema200), true);
  assert.equal(Number.isFinite(result.kst), true);
  assert.equal(Number.isFinite(result.kstSignal), true);
  const signal = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles);
  if (signal) {
    assert.equal(signal.timeframe, "1h");
    assert.equal(signal.candleTime, candles.at(-1).time);
    assert.equal(signal.id, `kst-ema200-PF_XBTUSD-${signal.side}-${candles.at(-1).time}`);
  }
});

test("signal builder never invents a direction when the last candle has no qualifying cross", () => {
  const closes = Array.from({ length: 240 }, (_, i) => 100 + i * 0.1);
  assert.equal(createKstEma200Signal({ symbol: "PF_XBTUSD" }, candlesFromCloses(closes)), null);
});
