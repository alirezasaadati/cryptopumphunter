import test from "node:test";
import assert from "node:assert/strict";
import {
  selectValidPriceActionTickers,
  selectRotatingPriceActionTickers
} from "../src/price-action-scan-inputs.js";

test("Price Action universe selection skips undefined and malformed ticker entries", () => {
  const selected = selectValidPriceActionTickers([
    undefined, null, {}, { symbol: "" }, { symbol: "BTCUSDT", last: 100 },
    { symbol: "ethusdt", last: "50" }, { symbol: "ETH/USD", last: 50 },
    "SOLUSDT", { symbol: "SOLUSDT", last: 25 }
  ]);
  assert.deepEqual(selected.map(item => item.symbol), ["BTCUSDT", "ethusdt", "SOLUSDT"]);
});

test("Price Action universe selection preserves source order and caps the scan at ten by default", () => {
  const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "ADAUSDT", "DOGEUSDT", "AVAXUSDT", "TRXUSDT", "TONUSDT", "LINKUSDT", "DOTUSDT", "LTCUSDT", "BCHUSDT"];
  const tickers = symbols.map(symbol => ({ symbol }));
  assert.deepEqual(selectValidPriceActionTickers(tickers).map(item => item.symbol), symbols.slice(0, 10));
});

test("Price Action universe selection safely handles invalid input and limits", () => {
  assert.deepEqual(selectValidPriceActionTickers(undefined), []);
  assert.deepEqual(selectValidPriceActionTickers({}), []);
  assert.deepEqual(selectValidPriceActionTickers([{ symbol: "BTCUSDT" }], 0), []);
});

test("rotation covers a 100-symbol vetted pool in four disjoint batches of 25", () => {
  const bases = [
    "BTC","ETH","SOL","BNB","XRP","ADA","DOGE","AVAX","TRX","TON","LINK","DOT","LTC","BCH",
    "ETC","ATOM","NEAR","APT","ARB","OP","SUI","SEI","INJ","TIA","FIL","ICP","AAVE","UNI",
    "MKR","CRV","SNX","COMP","SUSHI","DYDX","GMX","RUNE","EGLD","ALGO","VET","FTM","FET",
    "RENDER","RNDR","GRT","OCEAN","AI","TAO","WLD","JUP","PYTH","WIF","PEPE","SHIB","FLOKI",
    "BONK","ORDI","SATS","STX","KAS","QNT","ZEC","XMR","DASH","ENS","LDO","PENDLE","ONDO",
    "ENA","ETHFI","STRK","ZK","BLUR","APE","MANA","SAND","AXS","CHZ","FLOW","THETA","KAVA",
    "EOS","IOTA","XTZ","NEO","WAVES","ZIL","1INCH","BAT","ZRX","YFI","BAL","BAND","COTI",
    "DENT","HOT","ICX","ONT","RVN","SC","STORJ","ANKR"
  ];
  const universe = bases.map(base => ({ symbol: base + "USDT" }));
  const batches = [0, 1, 2, 3].map(slot =>
    selectRotatingPriceActionTickers(universe, { poolLimit: 100, scanLimit: 25, slot })
  );
  for (const batch of batches) assert.equal(batch.selected.length, 25);
  const flattened = batches.flatMap(batch => batch.selected.map(ticker => ticker.symbol));
  assert.equal(new Set(flattened).size, 100);
  assert.deepEqual(flattened, universe.map(ticker => ticker.symbol));
});

test("rotation fails closed for tokenized stocks and unknown symbols", () => {
  const universe = [
    { symbol: "BTCUSDT" }, { symbol: "SUIUSDT" }, { symbol: "NVDAUSDT" },
    { symbol: "TSLAUSDT" }, { symbol: "PENGUUSDT" }, { symbol: "VELVETUSDT" },
    { symbol: "XAUTUSDT" }, { symbol: "UNKNOWNUSDT" }
  ];
  const result = selectRotatingPriceActionTickers(universe, { poolLimit: 100, scanLimit: 25, slot: 0 });
  assert.deepEqual(result.selected.map(ticker => ticker.symbol), ["BTCUSDT", "SUIUSDT"]);
  assert.deepEqual(result.pool.map(ticker => ticker.symbol), ["BTCUSDT", "SUIUSDT"]);
});

test("rotation normalizes slots and handles partial final batches", () => {
  const universe = ["BTCUSDT", "ETHUSDT", "SOLUSDT"].map(symbol => ({ symbol }));
  const first = selectRotatingPriceActionTickers(universe, { poolLimit: 100, scanLimit: 2, slot: 0 });
  const second = selectRotatingPriceActionTickers(universe, { poolLimit: 100, scanLimit: 2, slot: 1 });
  const wrapped = selectRotatingPriceActionTickers(universe, { poolLimit: 100, scanLimit: 2, slot: 2 });
  assert.deepEqual(first.selected.map(x => x.symbol), ["BTCUSDT", "ETHUSDT"]);
  assert.deepEqual(second.selected.map(x => x.symbol), ["SOLUSDT"]);
  assert.deepEqual(wrapped.selected.map(x => x.symbol), ["BTCUSDT", "ETHUSDT"]);
});
