import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateBitcoinAbnormalMovement,
  formatBitcoinAbnormalMovementAlert
} from "../src/bitcoin-sharp-move-alert.js";

const interval = 5 * 60_000;
const now = 1_800_000_000_000;

function makeCandles(count = 300, start = now - count * interval, closeAt = 100) {
  return Array.from({ length: count }, (_, i) => ({
    time: start + i * interval,
    open: closeAt,
    high: closeAt + 0.05,
    low: closeAt - 0.05,
    close: closeAt,
    volume: 10
  }));
}

test("detects an abnormal initial 5-minute move using a minimum and ATR threshold", () => {
  const candles = makeCandles();
  const last = candles.at(-1);
  last.open = 100;
  last.high = 101.05;
  last.low = 99.95;
  last.close = 100.9;
  const event = evaluateBitcoinAbnormalMovement(candles, null, now);
  assert.equal(event.action, "INITIAL");
  assert.equal(event.windowMinutes, 5);
  assert.equal(event.movement.direction, "UP");
  assert.match(formatBitcoinAbnormalMovementAlert(event), /هشدار اولیه/);
  assert.match(formatBitcoinAbnormalMovementAlert(event), /هنوز تأیید نشده/);
});

test("confirms the same movement after 15 minutes of continuation", () => {
  const candles = makeCandles();
  for (const candle of candles.slice(-3)) {
    candle.open = 100;
    candle.high = 102.25;
    candle.low = 99.95;
    candle.close = 102.2;
  }
  const startedAt = now - 20 * 60_000;
  const active = { id: "BTC-test-UP", direction: "UP", startPrice: 100.9, startedAt, stage: 1 };
  const event = evaluateBitcoinAbnormalMovement(candles, active, now + 20 * 60_000);
  assert.equal(event.action, "CONFIRMED");
  assert.equal(event.windowMinutes, 15);
  assert.match(formatBitcoinAbnormalMovementAlert(event), /حرکت تأییدشده/);
});

test("critical alert requires an already confirmed movement and one-hour continuation", () => {
  const candles = makeCandles();
  for (const candle of candles.slice(-12)) {
    candle.open = 100;
    candle.high = 103.25;
    candle.low = 99.95;
    candle.close = 103.2;
  }
  const active = { id: "BTC-test-UP", direction: "UP", startPrice: 100.9, startedAt: now - 90 * 60_000, stage: 2 };
  const event = evaluateBitcoinAbnormalMovement(candles, active, now);
  assert.equal(event.action, "CRITICAL");
  assert.equal(event.windowMinutes, 60);
  assert.match(formatBitcoinAbnormalMovementAlert(event), /هشدار بحرانی/);
});

test("invalidates the prior movement when price reverses materially", () => {
  const candles = makeCandles();
  const last = candles.at(-1);
  last.open = 100;
  last.high = 100.05;
  last.low = 99.0;
  last.close = 99.1;
  const active = { id: "BTC-test-UP", direction: "UP", startPrice: 100, startedAt: now - 20 * 60_000, stage: 1 };
  const event = evaluateBitcoinAbnormalMovement(candles, active, now);
  assert.equal(event.action, "REVERSED");
  assert.match(formatBitcoinAbnormalMovementAlert({ ...event, action: "REVERSED" }), /دیگر معتبر نیست/);
});

test("does not trigger on ordinary low-volatility candles", () => {
  const event = evaluateBitcoinAbnormalMovement(makeCandles(), null, now);
  assert.equal(event.action, "NONE");
});
