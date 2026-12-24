import assert from "node:assert/strict";
import { getLbankFuturesUniverse, getLbankFuturesCandles } from "../src/lbank-futures-market-data.js";

const universe = await getLbankFuturesUniverse();
assert.ok(universe.length > 0, "LBank returned no active, liquid linear perpetual contracts.");
assert.ok(universe.every(x => x.exchange === "LBank" && x.symbol.endsWith("USDT")));
const sample = universe[0];
const sampleCandles = await getLbankFuturesCandles(sample.symbol, "1h");
assert.ok(sampleCandles.length >= 200, "LBank sample contract returned fewer than 200 closed 1H candles.");
// Gold is intentionally excluded from the crypto scan universe. The Gold HTF
// engine fetches XAUT candles directly and remains independently smoke-tested.
const gold2h = await getLbankFuturesCandles("XAUTUSDT", "2h");
const gold4h = await getLbankFuturesCandles("XAUTUSDT", "4h");
assert.ok(gold2h.length >= 100 && gold4h.length >= 100, "LBank XAUTUSDT 2H/4H candle history is insufficient.");
console.log(JSON.stringify({
  exchange: "LBank",
  category: "linear",
  activeLiquidPerpetuals: universe.length,
  topByQuoteTurnover: universe.slice(0, 5).map(x => ({ symbol: x.symbol, quoteTurnover24h: x.quoteVolume })),
  sample: { symbol: sample.symbol, closed1hCandles: sampleCandles.length },
  gold: { symbol: "XAUTUSDT", closed2hCandles: gold2h.length, closed4hCandles: gold4h.length }
}, null, 2));
