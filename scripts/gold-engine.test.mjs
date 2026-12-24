import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeLbankKlines, resampleHigherTimeframe, findLatestGoldShortSignal, findLatestGoldLongSignal,
  formatGoldSignalMessage, getGoldTimeframesDue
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
  const result = resampleHigherTimeframe(candles, 120, 8 * 60 * 60 * 1000);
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

test("gold signal formatter uses the approved Gold HTF template and display-only stop", () => {
  const message = formatGoldSignalMessage({
    timeframe: "2h", side: "SHORT", entry: 3500, stop: 3520, target: 3460, targetR: 2
  });
  assert.match(message, /سیگنال معتبر/);
  assert.match(message, /GOLD HTF ENGINE/);
  assert.match(message, /تایم‌فریم: <b>2H<\/b>/);
  assert.match(message, /XAUT \/ USDT/);
  assert.match(message, /🔴 SHORT/);
  const longMessage = formatGoldSignalMessage({ timeframe: "2h", side: "LONG", entry: 3500, stop: 3480, target: 3540 });
  assert.match(longMessage, /🟢 LONG/);
  assert.match(longMessage, /Entry 1 \(Raw\): <b>.*3500\.00/);\n  assert.match(longMessage, /Entry 2 \(Adjusted\): <b>.*3430\.00/);
  assert.match(longMessage, /TP 1: <b>.*3540\.00/);
  assert.match(longMessage, /Stop Loss: <b>.*3410\.40/);
  assert.match(message, /Entry 1 \(Raw\): <b>.*3500\.00/);\n  assert.match(message, /Entry 2 \(Adjusted\): <b>.*3570\.00/);
  assert.match(message, /TP 1: <b>.*3460\.00/);
  assert.match(message, /Stop Loss: <b>.*3590\.40/);
  assert.doesNotMatch(message, /سوئینگ ترید|اسکلپ|موتور:|قیمت ورود|حد ضرر نمایشی/);
});

function syntheticShortSetup(timeframe) {
  const stepMinutes = timeframe === "2h" ? 120 : 240;
  const step = stepMinutes * 60_000;
  const candles = Array.from({ length: 400 }, (_, i) => {
    const base = 140 - i * 0.1;
    return { time: i * step, open: base + 0.1, high: base + 0.8,
      low: base - 0.8, close: base, volume: 1 };
  });
  Object.assign(candles[340], { open: 108, high: 110, low: 107, close: 109 });
  Object.assign(candles[350], { open: 104, high: 105.5, low: 100, close: 105 });
  Object.assign(candles[360], { open: 105, high: 108, low: 103, close: 104 });
  Object.assign(candles[398], { open: 100.5, high: 101, low: 98.8, close: 99 });
  Object.assign(candles[399], { open: 100.2, high: 100.5, low: 98.5, close: 99 });
  const liveCandle = { time: 400 * step, open: 99.5, high: 100, low: 99, close: 99.5, volume: 1 };
  return { candles, liveCandle, now: liveCandle.time + 60_000 };
}

for (const timeframe of ["2h", "4h"]) {
  test(`emits only the intended XAUT SHORT setup on ${timeframe}`, () => {
    const setup = syntheticShortSetup(timeframe);
    const signal = findLatestGoldShortSignal({ ...setup, timeframe });
    assert.ok(signal, "expected a confirmed Point-1 retest short signal");
    assert.equal(signal.symbol, "XAUTUSDT");
    assert.equal(signal.side, "SHORT");
    assert.equal(signal.timeframe, timeframe);
    assert.equal(signal.entry, setup.liveCandle.open);
    assert.equal(signal.stop, 110);
    assert.equal(signal.target, signal.entry - 2 * (signal.stop - signal.entry));
  });
}

function syntheticLongSetup(timeframe) {
  const bearish = syntheticShortSetup(timeframe);
  const mirror = candle => ({
    ...candle,
    open: 250 - candle.open,
    high: 250 - candle.low,
    low: 250 - candle.high,
    close: 250 - candle.close
  });
  return {
    candles: bearish.candles.map(mirror),
    liveCandle: mirror(bearish.liveCandle),
    now: bearish.now
  };
}

for (const timeframe of ["2h", "4h"]) {
  test(`emits the mirrored XAUT LONG setup on ${timeframe}`, () => {
    const setup = syntheticLongSetup(timeframe);
    const signal = findLatestGoldLongSignal({ ...setup, timeframe });
    assert.ok(signal, "expected a confirmed Point-1 retest long signal");
    assert.equal(signal.symbol, "XAUTUSDT");
    assert.equal(signal.side, "LONG");
    assert.equal(signal.strategyId, "gold-htf-point1-long");
    assert.equal(signal.timeframe, timeframe);
    assert.equal(signal.entry, setup.liveCandle.open);
    assert.ok(signal.stop < signal.entry);
    assert.equal(signal.target, signal.entry + 2 * (signal.entry - signal.stop));
  });
}
test("gold engine scans only after a newly closed UTC 2H or 4H candle", () => {
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T12:00:00Z")), []);
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T12:05:00Z")), ["2h", "4h"]);
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T12:10:00Z")), []);
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T14:05:00Z")), ["2h"]);
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T15:05:00Z")), []);
  assert.deepEqual(getGoldTimeframesDue(Date.parse("2026-12-05T12:15:00Z")), []);
});
