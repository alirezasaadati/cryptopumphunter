import test from "node:test";
import assert from "node:assert/strict";
import { isCryptoPerpetualSymbol } from "../src/lbank-futures-market-data.js";

test("crypto universe accepts crypto assets and rejects tokenized stock perpetuals", () => {
  for (const symbol of ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XAUTUSDT", "DOGEUSDT"]) {
    assert.equal(isCryptoPerpetualSymbol(symbol), true, symbol);
  }
  for (const symbol of ["SNDKUSDT", "NVDAUSDT", "AAPLUSDT", "TSLAUSDT", "MSFTUSDT", "SNDKUSDT", "NVDAUSDT", "XYZUSDT"]) {
    assert.equal(isCryptoPerpetualSymbol(symbol), false, symbol);
  }
});

test("crypto perpetual symbol filter rejects malformed symbols", () => {
  for (const symbol of ["NVDA", "BTCUSD", "BTC/USDT", "", null]) {
    assert.equal(isCryptoPerpetualSymbol(symbol), false);
  }
});
