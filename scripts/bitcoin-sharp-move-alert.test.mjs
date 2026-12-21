import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateBitcoinAbnormalMovement,
  formatBitcoinAbnormalMovementAlert
} from "../src/bitcoin-sharp-move-alert.js";

const fiveMs = 5 * 60_000;
const fifteenMs = 15 * 60_000;
const now = 1_800_000_000_000;

function makeCandles(count, interval, start, price = 100) {
  return Array.from({ length: count }, (_, i) => ({
    time: start + i * interval,
    open: price,
    high: price + 0.05,
    low: price - 0.05,
    close: price,
    volume: 10
  }));
}

function abnormalFiveMinuteSet() {
  const candles = makeCandles(30, fiveMs, now - 30 * fiveMs);
  const last = candles.at(-1);
  last.open = 100;
  last.high = 101.05;
  last.low = 99.95;
  last.close = 100.9;
  return candles;
}

function activeMovement(startedAt = now - 20 * 60_000) {
  return { id: "BTC-test-UP", direction: "UP", startPrice: 100.9, startedAt, stage: 1 };
}

function abnormalFifteenMinuteSet(endAt = now) {
  const candles = makeCandles(30, fifteenMs, endAt - 30 * fifteenMs);
  const last = candles.at(-1);
  last.open = 100;
  last.high = 102.2;
  last.low = 99.95;
  last.close = 102.0;
  return candles;
}

test("detects initial abnormality from a closed 5m LBank candle", () => {
  const event = evaluateBitcoinAbnormalMovement(abnormalFiveMinuteSet(), [], null, now);
  assert.equal(event.action, "INITIAL");
  assert.equal(event.windowMinutes, 5);
  assert.equal(event.movement.direction, "UP");
  const message = formatBitcoinAbnormalMovementAlert(event);
  assert.match(message, /هشدار اولیه/);
  assert.match(message, /۵ دقیقه/);
});

test("final alert uses the first closed 5m candle after the 15-minute delay", () => {
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs);
  five.at(-1).close = 102.0;
  five.at(-1).high = 102.2;
  const event = evaluateBitcoinAbnormalMovement(
    five, abnormalFifteenMinuteSet(now), activeMovement(), now
  );
  assert.equal(event.action, "CONFIRMED");
  assert.equal(event.windowMinutes, 15);
  assert.match(formatBitcoinAbnormalMovementAlert(event), /هشدار نهایی/);
});
 
test("5m confirmation requires a closed post-deadline candle and 15m ATR history", () => {
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs);
  five.at(-1).close = 102.0;
  five.at(-1).high = 102.2;
  const event = evaluateBitcoinAbnormalMovement(
    five, abnormalFifteenMinuteSet(now), activeMovement(), now
  );
  assert.equal(event.action, "CONFIRMED");
});

test("confirms cumulative multi-candle decline even if latest 15m candle is not independently abnormal", () => {
  const fifteen = makeCandles(30, fifteenMs, now - 30 * fifteenMs, 100);
  const latest = fifteen.at(-1);
  latest.open = 100;
  latest.high = 100.05;
  latest.low = 98.2;
  latest.close = 98.3;
  const movement = {
    id: "BTC-test-DOWN", direction: "DOWN", startPrice: 100.9,
    startedAt: now - 20 * 60_000, stage: 1
  };
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs, 100);
  five.at(-1).close = 98.3;
  five.at(-1).low = 98.2;
  const event = evaluateBitcoinAbnormalMovement(five, fifteen, movement, now);
  assert.equal(event.action, "CONFIRMED");
  assert.ok(event.changePercent < -2.5);
  assert.equal(event.confirmationBasis, "cumulative_from_initial_alert_5m_close");
});

test("does not reject an active movement using stale 15m candles", () => {
  const startedAt = now - 90 * 60_000;
  const stale15 = makeCandles(30, fifteenMs, now - 30 * fifteenMs - 45 * 60_000);
  const freshFive = makeCandles(30, fiveMs, now - 30 * fiveMs);
  const event = evaluateBitcoinAbnormalMovement(
    freshFive, stale15, activeMovement(startedAt), now
  );
  assert.equal(event.action, "NONE");
  assert.equal(event.reason, "stale_15m_data");
});

test("does not issue an initial alert from stale 5m candles", () => {
  const staleFive = abnormalFiveMinuteSet().map(c => ({ ...c, time: c.time - 30 * 60_000 }));
  const event = evaluateBitcoinAbnormalMovement(staleFive, [], null, now);
  assert.equal(event.action, "NONE");
  assert.equal(event.reason, "stale_5m_data");
});

test("confirms a sustained cumulative move measured from the initial alert reference", () => {
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs);
  for (const candle of five.slice(-3)) {
    candle.open = 100;
    candle.high = 102.1;
    candle.low = 99.95;
    candle.close = 102;
  }
  const normal15 = makeCandles(30, fifteenMs, now - 30 * fifteenMs);
  const event = evaluateBitcoinAbnormalMovement(five, normal15, activeMovement(), now);
  assert.equal(event.action, "CONFIRMED");
  assert.equal(event.confirmationBasis, "cumulative_from_initial_alert_5m_close");
});

test("does not confirm before the 15-minute delay has elapsed", () => {
  const startedAt = now - 10 * 60_000;
  const event = evaluateBitcoinAbnormalMovement(
    makeCandles(30, fiveMs, now - 30 * fiveMs),
    abnormalFifteenMinuteSet(now),
    activeMovement(startedAt),
    now
  );
  assert.equal(event.action, "NONE");
  assert.equal(event.reason, "movement_active");
});

test("does not reuse a 5m candle that started before the confirmation deadline", () => {
  const startedAt = now - 20 * 60_000;
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs - 10 * 60_000);
  const latest = five.at(-1);
  assert.ok(latest.time < startedAt + 15 * 60_000);
  const event = evaluateBitcoinAbnormalMovement(
    five, abnormalFifteenMinuteSet(now),
    activeMovement(startedAt), now
  );
  assert.equal(event.action, "NONE");
  assert.equal(event.reason, "awaiting_5m_candle_after_15m_delay");
});

test("confirms on the first closed 5m candle starting at the confirmation deadline", () => {
  const startedAt = now - 20 * 60_000;
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs);
  five.at(-1).close = 102.0;
  five.at(-1).high = 102.2;
  const event = evaluateBitcoinAbnormalMovement(
    five, abnormalFifteenMinuteSet(now),
    activeMovement(startedAt), now
  );
  assert.equal(event.action, "CONFIRMED");
});

test("a 5m reversal does not create an extra alert stage; cumulative confirmation rejects reversal", () => {
  const five = makeCandles(30, fiveMs, now - 30 * fiveMs);
  const last = five.at(-1);
  last.open = 100;
  last.high = 100.05;
  last.low = 99.0;
  last.close = 99.1;
  const event = evaluateBitcoinAbnormalMovement(
    five, makeCandles(30, fifteenMs, now - 30 * fifteenMs), activeMovement(), now
  );
  assert.equal(event.action, "NO_CONFIRMATION");
  assert.equal(event.reason, "cumulative_move_from_initial_alert_below_confirmation_threshold");
});

test("does not trigger on ordinary 5m candles", () => {
  const event = evaluateBitcoinAbnormalMovement(
    makeCandles(30, fiveMs, now - 30 * fiveMs),
    makeCandles(30, fifteenMs, now - 30 * fifteenMs),
    null, now
  );
  assert.equal(event.action, "NONE");
  assert.equal(event.reason, "normal_volatility");
});
