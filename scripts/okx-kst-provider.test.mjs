import test from "node:test";
import assert from "node:assert/strict";
import { normalizeLbankFuturesUnderlying } from "../src/index.js";

test("LBank USDT perpetual symbols normalize to their underlying assets", () => {
  assert.equal(normalizeLbankFuturesUnderlying("BTCUSDT"), "BTC");
  assert.equal(normalizeLbankFuturesUnderlying("ETHUSDT"), "ETH");
  assert.equal(normalizeLbankFuturesUnderlying("XAUTUSDT"), "XAUT");
});
