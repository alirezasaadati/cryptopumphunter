import test from "node:test";
import assert from "node:assert/strict";
import { executionsToNdjson, nextExecutionCursor, normalizeExecutionEvents, selectPerpetualUniverse } from "../src/order-flow-collector-core.js";

test("universe is dynamic perpetual-only and sorted by quote volume", () => {
  const result = selectPerpetualUniverse([
    { tag: "perpetual", symbol: "PF_A", volumeQuote: 10 },
    { tag: "perpetual", symbol: "PF_B", volumeQuote: 20 },
    { tag: "month", symbol: "PF_C", volumeQuote: 1000 },
    { tag: "perpetual", symbol: "PF_D", volumeQuote: 30, suspended: true }
  ], 2);
  assert.deepEqual(result.map(x => x.symbol), ["PF_B", "PF_A"]);
});

test("aggressor direction comes from taker order and not candle direction", () => {
  const rows = normalizeExecutionEvents([{
    event: { Execution: { execution: {
      price: "100", usdValue: "250", timestamp: 1760000000000, uid: "u1",
      takerOrder: { direction: "Sell" }
    } } }
  }], "PF_XBTUSD");
  assert.equal(rows[0].aggressorSide, "sell");
  assert.equal(rows[0].quoteVolume, 250);
  assert.equal(rows[0].symbol, "PF_XBTUSD");
});

test("continuation retains the original since cursor", () => {
  assert.deepEqual(nextExecutionCursor({
    since: 1000, continuationToken: "next", rows: [{ timestamp: 2000 }]
  }), { since: 1000, continuationToken: "next" });
});

test("completed page advances with a one-second overlap", () => {
  assert.deepEqual(nextExecutionCursor({
    since: 1000, continuationToken: null, rows: [{ timestamp: 9000 }], now: 10000
  }), { since: 8000, continuationToken: null });
});

test("empty completed page advances to current time with overlap", () => {
  assert.deepEqual(nextExecutionCursor({ since: 1000, continuationToken: null, rows: [], now: 10000 }),
    { since: 9000, continuationToken: null });
});

test("NDJSON serializes one event per line", () => {
  assert.equal(executionsToNdjson([{ a: 1 }, { a: 2 }]), '{"a":1}\n{"a":2}\n');
});
