import test from "node:test";
import assert from "node:assert/strict";
import { detectBitcoinSharpMoves, formatBitcoinSharpMoveAlert } from "../src/bitcoin-sharp-move-alert.js";

const now = 1_800_000_000_000;
function candles(startPrice, endPrice, minutes = 720) {
  return [
    { time: now - minutes * 60_000, close: startPrice },
    { time: now - 5 * 60_000, close: endPrice }
  ];
}

test("detects fast upward moves and warns about SHORT risk", () => {
  const moves = detectBitcoinSharpMoves(candles(43_800, 47_100), now);
  assert.ok(moves.some(m => m.windowMinutes === 720 && m.direction === "UP" && m.changePercent > 7));
  const alert = formatBitcoinSharpMoveAlert(moves.find(m => m.windowMinutes === 720));
  assert.match(alert, /مدیریت معاملات SHORT/);
  assert.match(alert, /هشدار مدیریت ریسک/);
});

test("detects downward sharp moves and warns about LONG risk", () => {
  const moves = detectBitcoinSharpMoves(candles(50_000, 47_000), now);
  assert.ok(moves.some(m => m.windowMinutes === 720 && m.direction === "DOWN"));
  assert.match(formatBitcoinSharpMoveAlert(moves.find(m => m.direction === "DOWN")), /مدیریت معاملات LONG/);
});

test("does not trigger below thresholds or with insufficient history", () => {
  assert.deepEqual(detectBitcoinSharpMoves(candles(100, 100.5), now), []);
  assert.deepEqual(detectBitcoinSharpMoves([{ time: now - 5_000, close: 100 }, { time: now, close: 102 }], now), []);
});

test("alerts include shorter window detections when move is rapid", () => {
  const data = [
    { time: now - 15 * 60_000, close: 100 },
    { time: now - 5 * 60_000, close: 102 }
  ];
  assert.ok(detectBitcoinSharpMoves(data, now).some(m => m.windowMinutes === 15 && m.changePercent >= 1));
});
