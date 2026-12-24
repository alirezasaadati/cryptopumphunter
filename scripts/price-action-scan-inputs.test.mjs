import test from "node:test";
import assert from "node:assert/strict";
import { selectValidPriceActionTickers } from "../src/price-action-scan-inputs.js";

test("Price Action universe selection skips undefined and malformed ticker entries", () => {
  const selected = selectValidPriceActionTickers([
    undefined,
    null,
    {},
    { symbol: "" },
    { symbol: "BTCUSDT", last: 100 },
    { symbol: "ethusdt", last: "50" },
    { symbol: "ETH/USD", last: 50 },
    "SOLUSDT",
    { symbol: "SOLUSDT", last: 25 }
  ]);
  assert.deepEqual(selected.map(item => item.symbol), ["BTCUSDT", "ethusdt", "SOLUSDT"]);
});

test("Price Action universe selection preserves source order and caps the scan at ten", () => {
  const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "ADAUSDT", "DOGEUSDT", "AVAXUSDT", "TRXUSDT", "TONUSDT", "LINKUSDT", "DOTUSDT", "LTCUSDT", "BCHUSDT"];\n  const tickers = symbols.map(symbol => ({ symbol }));
  assert.deepEqual(
    selectValidPriceActionTickers(tickers).map(item => item.symbol),
    symbols.slice(0, 10)
  );
});

test("Price Action universe selection safely handles invalid input and limits", () => {
  assert.deepEqual(selectValidPriceActionTickers(undefined), []);
  assert.deepEqual(selectValidPriceActionTickers({}), []);
  assert.deepEqual(selectValidPriceActionTickers([{ symbol: "BTCUSDT" }], 0), []);
});
