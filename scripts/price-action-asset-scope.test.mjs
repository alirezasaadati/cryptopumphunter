import test from "node:test";
import assert from "node:assert/strict";
import { isCryptoPerpetualSymbol } from "../src/lbank-futures-market-data.js";
import { selectValidPriceActionTickers } from "../src/price-action-scan-inputs.js";

test("crypto allowlist admits established crypto perpetuals", () => {
  for (const symbol of ["BTCUSDT", "ETHUSDT", "SOLUSDT", "ZECUSDT", "BNBUSDT", "DOGEUSDT"]) {
    assert.equal(isCryptoPerpetualSymbol(symbol), true, symbol);
  }
});

test("crypto allowlist rejects tokenized stocks, commodities, and unknown symbols", () => {
  for (const symbol of ["NVDAUSDT", "NVDXUSDT", "SNDKUSDT", "TAIUSDT", "SOLXUSDT", "XAUTUSDT", "XAUUSDT", "UNKNOWNUSDT"]) {
    assert.equal(isCryptoPerpetualSymbol(symbol), false, symbol);
  }
});

test("Price Action scan input filters non-crypto symbols before applying its scan limit", () => {
  const universe = [
    { symbol: "NVDAUSDT" },
    { symbol: "SNDKUSDT" },
    { symbol: "BTCUSDT" },
    { symbol: "XAUTUSDT" },
    { symbol: "SOLUSDT" },
    { symbol: "TAIUSDT" },
    { symbol: "ETHUSDT" }
  ];
  assert.deepEqual(
    selectValidPriceActionTickers(universe, 2).map(item => item.symbol),
    ["BTCUSDT", "SOLUSDT"]
  );
});

test("Price Action scan input fails closed on malformed or unclassified tickers", () => {
  assert.deepEqual(selectValidPriceActionTickers([
    null, {}, { symbol: "NVDA" }, { symbol: "BTC- USDT" }, { symbol: "SOLXUSDT" }
  ]), []);
});
