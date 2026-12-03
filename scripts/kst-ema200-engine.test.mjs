import test from "node:test";
import assert from "node:assert/strict";
import { calculateKstEma200, createKstEma200Signal } from "../src/kst-ema200-engine.js";

function candlesFromCloses(closes) {
  return closes.map((close, i) => ({
    time: 1_700_000_000_000 + i * 3_600_000,
    open: close, high: close + 0.5, low: close - 0.5, close, volume: 1
  }));
}

test("KST + EMA200 waits for 200 closed candles", () => {
  assert.equal(calculateKstEma200(candlesFromCloses(Array(199).fill(100))).ready, false);
});

test("bullish KST cross above EMA200 creates a LONG signal on the last closed candle", () => {
  const closes = Array.from({ length: 260 }, (_, i) =>
    100 + 0.05 * i + Math.sin(i * 2 * Math.PI / 5)
  );
  closes[259] += 0.5;
  const candles = candlesFromCloses(closes);
  const signal = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles);
  assert.equal(signal?.side, "LONG");
  assert.equal(signal?.timeframe, "1h");
  assert.equal(signal?.candleTime, candles.at(-1).time);
  assert.equal(signal?.entry, candles.at(-1).close);
  assert.ok(signal?.atr14 > 0);
  assert.ok(signal?.stop > signal?.entry);
  assert.ok(Math.abs((signal.stop - signal.entry) - signal.atr14 * 1.5) < 1e-9);
  assert.ok(signal?.atr14 > 0);
  assert.ok(signal?.stop < signal?.entry);
  assert.ok(Math.abs((signal.entry - signal.stop) - signal.atr14 * 1.5) < 1e-9);
});

test("bearish KST cross below EMA200 creates a SHORT signal on the last closed candle", () => {
  const closes = Array.from({ length: 260 }, (_, i) =>
    100 - 0.05 * i + Math.sin(i * 2 * Math.PI / 8)
  );
  closes[259] -= 15;
  const candles = candlesFromCloses(closes);
  const signal = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles);
  assert.equal(signal?.side, "SHORT");
  assert.equal(signal?.timeframe, "1h");
  assert.equal(signal?.candleTime, candles.at(-1).time);
  assert.equal(signal?.entry, candles.at(-1).close);
});

test("signal builder does not create a signal without a qualifying crossover", () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.1);
  assert.equal(createKstEma200Signal({ symbol: "PF_XBTUSD" }, candlesFromCloses(closes)), null);
});

test("signal identity is deterministic for repeated scans of the same candle", () => {
  const closes = Array.from({ length: 260 }, (_, i) =>
    100 + 0.05 * i + Math.sin(i * 2 * Math.PI / 5)
  );
  closes[259] += 0.5;
  const candles = candlesFromCloses(closes);
  const first = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles, 123);
  const second = createKstEma200Signal({ symbol: "PF_XBTUSD" }, candles, 456);
  assert.equal(first.id, second.id);
});
