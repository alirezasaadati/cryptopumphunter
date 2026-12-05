import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeLbankKlines, resampleHigherTimeframe, findLatestGoldShortSignal,
  formatGoldSignalMessage
} from "../src/gold-engine.js";

test("normalizes LBank klines and excludes the currently forming candle", () => {
  const now = 10 * 60 * 60 * 1000;
  const rows = [
    { timestamp: String(now), open: "100", high: "102", low: "99", close: "101", qty: "4" },
    { timestamp: String(now - 2 * 60 * 60 * 1000), open: "98", high: "101", low: "97", close: "100", qty: "3" }
  ];
  const result = normalizeLbankKlines(rows, "2h", now + 60_000);
  assert.equal(result.closed.length, 1);
  assert.equal(result.live.time, now);
  assert.equal(result.closed[0].close, 100);
});

test("resamples only complete, closed four-candle HTF bars", () => {
  const start = 0;
  const candles = Array.from({ length: 8 }, (_, i) => ({
    time: start + i * 2 * 60 * 60 * 1000,
    open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1
  }));
  const result = resampleHigherTimeframe(candles, 120, 8 * 2 * 60 * 60 * 1000);
  assert.equal(result.length, 1);
  assert.equal(result[0].count, 4);
  assert.equal(result[0].open, 100);
  assert.equal(result[0].close, 104);
});

test("does not emit a signal without enough history or a live next candle", () => {
  const candles = Array.from({ length: 100 }, (_, i) => ({
    time: i * 2 * 60 * 60 * 1000, open: 100, high: 101, low: 99, close: 100, volume: 1
  }));
  assert.equal(findLatestGoldShortSignal({ candles, timeframe: "2h" }), null);
});

test("gold signal formatter visibly labels the gold engine", () => {
  const message = formatGoldSignalMessage({
    timeframe: "2h", entry: 3500, stop: 3520, target: 3460, targetR: 2
  });
  assert.match(message, /موتور طلا/);
  assert.match(message, /XAUTUSDT/);
  assert.match(message, /شورت/);
  assert.match(message, /2H/);
});
