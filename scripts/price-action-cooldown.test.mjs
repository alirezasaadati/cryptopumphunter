import test from "node:test";
import assert from "node:assert/strict";
import { isPriceActionCooldownActive } from "../src/price-action-cooldown.js";

test("blocks the same Price Action symbol and side for seven hours", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "BTCUSDT", side: "LONG", strategyId: "market_structure", createdAt: now - 6 * 60 * 60 * 1000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "BTCUSDT", side: "LONG", strategyId: "sr_rejection" }, [previous], now), true);
});

test("allows a new Price Action signal after seven hours", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "BTCUSDT", side: "SHORT", strategyId: "breakout_retest", createdAt: now - 7 * 60 * 60 * 1000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "BTCUSDT", side: "SHORT", strategyId: "candlestick" }, [previous], now), false);
});

test("keeps LONG and SHORT cooldowns independent", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "ETHUSDT", side: "LONG", strategyId: "market_structure", createdAt: now - 60_000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "ETHUSDT", side: "SHORT", strategyId: "sr_rejection" }, [previous], now), false);
});

test("does not apply the cooldown to Gold", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "XAUTUSDT", side: "SHORT", strategyId: "gold_htf_point1", createdAt: now - 60_000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "XAUTUSDT", side: "SHORT", strategyId: "gold_htf_point1" }, [previous], now), false);
});

test("does not apply the cooldown to unrelated engines", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "BTCUSDT", side: "LONG", strategyId: "gold_htf_point1", createdAt: now - 60_000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "BTCUSDT", side: "LONG", strategyId: "other_engine" }, [previous], now), false);
});
test("recognizes persisted Price Action strategy IDs with the production prefix", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "SOLUSDT", side: "LONG", strategyId: "price-action-market_structure", createdAt: now - 60 * 60 * 1000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "SOLUSDT", side: "LONG", strategyId: "price-action-sr_rejection" }, [previous], now), true);
});

test("recognizes prefixed persisted IDs for SHORT without blocking LONG", () => {
  const now = 1_800_000_000_000;
  const previous = { symbol: "ADAUSDT", side: "SHORT", strategyId: "price-action-breakout_retest", createdAt: now - 60 * 60 * 1000 };
  assert.equal(isPriceActionCooldownActive({ symbol: "ADAUSDT", side: "SHORT", strategyId: "price-action-candlestick" }, [previous], now), true);
  assert.equal(isPriceActionCooldownActive({ symbol: "ADAUSDT", side: "LONG", strategyId: "price-action-candlestick" }, [previous], now), false);
});
