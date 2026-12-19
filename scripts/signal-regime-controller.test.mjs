import test from "node:test";
import assert from "node:assert/strict";
import {
  createInitialSignalRegime,
  beginSignalRegimeTransition,
  resolveFifteenMinuteTransition,
  confirmHourlySignalRegime,
  isSignalRegimePaused
} from "../src/signal-regime-controller.js";

const now = 1_800_000_000_000;
const hour = 60 * 60_000;

test("initial regime follows independently confirmed 1h structure", () => {
  assert.equal(createInitialSignalRegime("BEARISH", now).activeSide, "SHORT");
  assert.equal(createInitialSignalRegime("BULLISH", now).activeSide, "LONG");
  assert.equal(createInitialSignalRegime("RANGE", now).phase, "AWAITING_BASELINE");
});

test("opposite 5m movement pauses the previous side pending 15m confirmation", () => {
  const active = createInitialSignalRegime("BEARISH", now);
  const pending = beginSignalRegimeTransition(active, {
    id: "btc-up", direction: "UP", startedAt: now
  }, now);
  assert.equal(pending.phase, "AWAITING_15M");
  assert.equal(pending.activeSide, "SHORT");
  assert.equal(pending.targetSide, "LONG");
  assert.equal(isSignalRegimePaused(pending), true);
});

test("same-direction abnormal movement does not pause the current regime", () => {
  const active = createInitialSignalRegime("BEARISH", now);
  const next = beginSignalRegimeTransition(active, {
    id: "btc-down", direction: "DOWN", startedAt: now
  }, now);
  assert.equal(next, active);
  assert.equal(isSignalRegimePaused(next), false);
});

test("rejected 15m warning restores the previous signal side", () => {
  const pending = beginSignalRegimeTransition(createInitialSignalRegime("BEARISH", now), {
    id: "btc-up", direction: "UP", startedAt: now
  }, now);
  const restored = resolveFifteenMinuteTransition(pending, { action: "NO_CONFIRMATION" }, now + 15 * 60_000);
  assert.equal(restored.phase, "ACTIVE");
  assert.equal(restored.activeSide, "SHORT");
  assert.equal(isSignalRegimePaused(restored), false);
});

test("confirmed 15m warning keeps all signals paused until a post-confirmation 1h candle agrees", () => {
  const pending = beginSignalRegimeTransition(createInitialSignalRegime("BEARISH", now), {
    id: "btc-up", direction: "UP", startedAt: now
  }, now);
  const waiting = resolveFifteenMinuteTransition(pending, {
    action: "CONFIRMED", timestamp: now + 15 * 60_000
  }, now + 15 * 60_000);
  assert.equal(waiting.phase, "AWAITING_1H");
  assert.equal(isSignalRegimePaused(waiting), true);

  const preConfirmationCandle = { time: now - hour };
  assert.equal(confirmHourlySignalRegime(waiting, "BULLISH", preConfirmationCandle, now + 2 * hour), waiting);
  const postConfirmationCandle = { time: now + 15 * 60_000 };
  const active = confirmHourlySignalRegime(waiting, "BULLISH", postConfirmationCandle, now + 2 * hour);
  assert.equal(active.phase, "ACTIVE");
  assert.equal(active.activeSide, "LONG");
  assert.equal(isSignalRegimePaused(active), false);
});

test("hourly confirmation in the old direction cannot flip the signal side", () => {
  const pending = beginSignalRegimeTransition(createInitialSignalRegime("BEARISH", now), {
    id: "btc-up", direction: "UP", startedAt: now
  }, now);
  const waiting = resolveFifteenMinuteTransition(pending, {
    action: "CONFIRMED", timestamp: now + 15 * 60_000
  }, now + 15 * 60_000);
  const unchanged = confirmHourlySignalRegime(waiting, "BEARISH", {
    time: now + 15 * 60_000
  }, now + 2 * hour);
  assert.equal(unchanged.phase, "AWAITING_1H");
  assert.equal(isSignalRegimePaused(unchanged), true);
});
