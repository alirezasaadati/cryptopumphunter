import test from "node:test";
import assert from "node:assert/strict";
import { normalizeKrakenFuturesUnderlying } from "../src/index.js";

test("KST universe recognizes OKX USDT perpetual underlyings", () => {
  assert.equal(normalizeKrakenFuturesUnderlying("BTC-USDT-SWAP"), "BTC");
  assert.equal(normalizeKrakenFuturesUnderlying("ETH-USDT-SWAP"), "ETH");
  assert.equal(normalizeKrakenFuturesUnderlying("PI_XBTUSD"), "BTC");
});
