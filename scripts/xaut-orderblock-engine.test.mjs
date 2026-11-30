import test from "node:test";
import assert from "node:assert/strict";
import { runXautOrderBlockBacktest, XAUT_ORDER_BLOCK_DEFAULTS } from "../experimental/xaut-orderblock-engine.mjs";

function candles(count, interval, start, drift = 0) {
  return Array.from({ length: count }, (_, i) => {
    const close = start + drift * i + Math.sin(i / 3) * 0.04;
    const open = close - Math.sin(i) * 0.015;
    return {
      time: 1_700_000_000_000 + i * interval,
      open,
      high: Math.max(open, close) + 0.05,
      low: Math.min(open, close) - 0.05,
      close,
      volume: 100 + (i % 7),
    };
  });
}

test("balanced XAUT OB defaults are explicit and bounded", () => {
  assert.equal(XAUT_ORDER_BLOCK_DEFAULTS.minimumObScore, 65);
  assert.equal(XAUT_ORDER_BLOCK_DEFAULTS.target1R, 1.5);
  assert.equal(XAUT_ORDER_BLOCK_DEFAULTS.target2R, 2.5);
  assert.equal(XAUT_ORDER_BLOCK_DEFAULTS.onePositionAtATime, true);
});

test("flat/no-displacement market produces no fabricated signals", () => {
  const h1 = candles(180, 3_600_000, 3000, 0);
  const m15 = candles(720, 900_000, 3000, 0);
  const result = runXautOrderBlockBacktest(h1, m15);
  assert.equal(result.symbol, "PF_XAUTUSD");
  assert.equal(result.summary.trades, 0);
  assert.equal(result.long.trades, 0);
  assert.equal(result.short.trades, 0);
  assert.ok(result.orderBlocks >= 0);
});

test("invalid or unordered market data is rejected", () => {
  const h1 = candles(180, 3_600_000, 3000, 0);
  const m15 = candles(720, 900_000, 3000, 0);
  m15[20].time = m15[19].time;
  assert.throws(() => runXautOrderBlockBacktest(h1, m15), /invalid or unordered/);
});
