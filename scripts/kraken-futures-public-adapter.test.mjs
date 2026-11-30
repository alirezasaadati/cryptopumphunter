import test from "node:test";
import assert from "node:assert/strict";
import { KrakenFuturesPublicAdapter } from "../src/kraken-futures-public-adapter.js";

function mockFetch(payload, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => payload };
  };
}

test("selects eligible perpetuals dynamically by quote volume", async () => {
  const calls = [];
  const adapter = new KrakenFuturesPublicAdapter({
    fetchImpl: mockFetch({ result: "success", error: [], tickers: [
      { symbol: "PF_AUSD", tag: "perpetual", volumeQuote: 1200, suspended: false, postOnly: false },
      { symbol: "PF_BUSD", tag: "perpetual", volumeQuote: 3000, suspended: false, postOnly: false },
      { symbol: "FI_CUSD", tag: "futures_inverse", volumeQuote: 9000, suspended: false },
      { symbol: "PF_DUSD", tag: "perpetual", volumeQuote: 8000, suspended: true },
      { symbol: "PF_EUSD", tag: "perpetual", volumeQuote: 7000, suspended: false, postOnly: true }
    ]), calls
  });
  const universe = await adapter.getDynamicPerpetualUniverse({ limit: 2 });
  assert.deepEqual(universe.map(x => x.symbol), ["PF_BUSD", "PF_AUSD"]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("/api/history/v3/market/PF_XBTUSD/executions"));
});

test("requests public history using symbol and lastTime", async () => {
  const calls = [];
  const adapter = new KrakenFuturesPublicAdapter({
    fetchImpl: mockFetch({ result: "success", error: [], history: [] }, calls)
  });
  await adapter.getTradeHistory({ symbol: "PF_XBTUSD", lastTime: "2026-11-01T00:00:00.000Z" });
  assert.ok(calls[0].url.includes("/api/history/v3/market/PF_XBTUSD/executions"));
  assert.match(calls[0].url, /lastTime=2026-11-01T00%3A00%3A00.000Z/);
});

test("normalizes fills with an explicit base quantity multiplier", () => {
  const adapter = new KrakenFuturesPublicAdapter({ fetchImpl: mockFetch({}) });
  const normalized = adapter.normalizeFills([
    { type: "fill", time: "2026-11-01T00:00:02.000Z", price: 101, size: "3", side: "sell" },
    { type: "liquidation", time: "2026-11-01T00:00:03.000Z", price: 99, size: "8", side: "buy" },
    { type: "fill", time: "2026-11-01T00:00:01.000Z", price: 100, size: "2", side: "buy" }
  ], { baseQuantityMultiplier: 0.01 });
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].quantity, 0.02);
  assert.equal(normalized[1].quantity, 0.03);
  assert.equal(normalized[0].aggressorSide, "buy");
  assert.throws(() => adapter.normalizeFills([], {}), /baseQuantityMultiplier/);
});

test("rejects malformed API responses and HTTP failures", async () => {
  const badApi = new KrakenFuturesPublicAdapter({
    fetchImpl: mockFetch({ result: "success", error: ["apiLimitExceeded"] })
  });
  await assert.rejects(() => badApi.getTickers(), /API error/);
  const badHttp = new KrakenFuturesPublicAdapter({
    fetchImpl: async () => ({ ok: false, status: 429 })
  });
  await assert.rejects(() => badHttp.getTickers(), /HTTP error: 429/);
});

test("reads public execution events and normalizes taker direction as aggressor side", async () => {
  const calls = [];
  const adapter = new KrakenFuturesPublicAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true, status: 200,
        headers: { get: name => name.toLowerCase() === "next-continuation-token" ? "page-2" : null },
        json: async () => ({ len: 1, elements: [{
          uid: "outer-uid", timestamp: 1761955200000,
          event: { Execution: { execution: {
            uid: "execution-uid", timestamp: 1761955200000,
            price: "100", quantity: "2", usdValue: "200",
            takerOrder: { direction: "Sell" }
          } } }
        }] })
      };
    }
  });
  const page = await adapter.getPublicExecutionEvents({ tradeable: "PF_XBTUSD", since: 1761955200000, sort: "asc", count: 1000 });
  assert.equal(page.continuationToken, "page-2");
  assert.match(calls[0].url, /\\/api\\/history\\/v3\\/market\\/PF_XBTUSD\\/executions/);
  const normalized = adapter.normalizePublicExecutionEvents(page.elements);
  assert.deepEqual(normalized[0], {
    timestamp: 1761955200000, price: 100, quoteVolume: 200,
    aggressorSide: "sell", executionUid: "execution-uid"
  });
});

test("rejects public execution events without taker direction or USD notional", () => {
  const adapter = new KrakenFuturesPublicAdapter({ fetchImpl: mockFetch({}) });
  assert.throws(() => adapter.normalizePublicExecutionEvents([{
    timestamp: 1, event: { Execution: { execution: {
      uid: "x", timestamp: 1, price: "100", usdValue: "100",
      takerOrder: { direction: "Unknown" }
    } } }
  }]), /takerOrder.direction/);
});
