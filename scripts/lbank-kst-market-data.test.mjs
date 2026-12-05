import test from "node:test";
import assert from "node:assert/strict";
import {
  isLbankLinearPerpetualTicker, getLbankFuturesUniverse, getLbankFuturesCandles
} from "../src/lbank-futures-market-data.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" }
  });
}

test("LBank universe uses only linear contracts and ranks active USDT perpetuals by quote turnover", async () => {
  const requested = [];
  const fetchImpl = async (url, options) => {
    requested.push({ url: String(url), body: JSON.parse(options.body), headers: options.headers });
    if (String(url).endsWith("/market/tickers-full")) {
      return jsonResponse({ code: 200, data: { list: [
        { s: "BTCUSDT", c: "55000", o: "54000", u: "500000000", p: "0.0185", f: "0.0001" },
        { s: "SOLUSDT", c: "100", o: "98", u: "100000000", p: "-0.02", f: "-0.0001" },
        { s: "DOGEUSDT", c: "0.1", o: "0.11", u: "10000000", p: "-0.09", f: "0.0002" },
        { s: "TINYUSDT", c: "1", o: "1", u: "1000", p: "0", f: "0" }
      ] } });
    }
    return jsonResponse({ code: 200, data: { list: [
      { symbol: "BTCUSDT", category: "linear", state: 1, status: "online" },
      { symbol: "SOLUSDT", category: "linear", state: 1, status: "online" },
      { symbol: "DOGEUSDT", category: "linear", state: 0, status: "offline" },
      { symbol: "TINYUSDT", category: "linear", state: 1, status: "online" }
    ] } });
  };
  const universe = await getLbankFuturesUniverse({ fetchImpl });
  assert.deepEqual(universe.map(x => x.symbol), ["BTCUSDT", "SOLUSDT"]);
  assert.equal(universe[0].quoteVolume, 500_000_000);
  assert.equal(universe[0].priceChangePercent, 1.85);
  assert.equal(universe[0].exchange, "LBank");
  assert.equal(requested.length, 2);
  assert.ok(requested.every(x => x.url.startsWith("https://openapi.lbank.com/api/v3/market/")));
  assert.ok(requested.every(x => x.body.category === "linear"));
  assert.ok(requested.every(x => typeof x.headers["ex-timestamp"] === "string"));
});

test("LBank ticker filter rejects non-USDT or low-turnover markets", () => {
  assert.equal(isLbankLinearPerpetualTicker({ s: "BTCUSDT", c: "1", u: "3000000" }), true);
  assert.equal(isLbankLinearPerpetualTicker({ s: "BTCUSD", c: "1", u: "3000000" }), false);
  assert.equal(isLbankLinearPerpetualTicker({ s: "TINYUSDT", c: "1", u: "100" }), false);
});

test("LBank candle provider returns only valid closed Mark Price candles", async () => {
  const now = Date.now();
  const lastClosedOpen = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
  const rows = Array.from({ length: 300 }, (_, i) => ({
    timestamp: String(lastClosedOpen - (299 - i) * 3_600_000),
    open: "100", high: "102", low: "99", close: "101", qty: "10", amount: "1010"
  }));
  rows.push({
    timestamp: String(Math.floor(now / 3_600_000) * 3_600_000),
    open: "100", high: "102", low: "99", close: "101", qty: "10", amount: "1010"
  });
  let request;
  const fetchImpl = async (url, options) => {
    request = { url: String(url), body: JSON.parse(options.body), headers: options.headers };
    return jsonResponse({ code: 200, data: { list: rows } });
  };
  const candles = await getLbankFuturesCandles("BTCUSDT", "1h", { fetchImpl, now });
  assert.equal(request.url, "https://openapi.lbank.com/api/v3/market/kline");
  assert.equal(request.body.category, "linear");
  assert.equal(request.body.symbol, "BTCUSDT");
  assert.equal(request.body.interval, "1h");
  assert.equal(request.body.type, "mark");
  assert.equal(candles.length, 300);
  assert.ok(candles.every(c => c.time + 3_600_000 <= now));
  assert.ok(candles.every(c => c.close === 101 && c.volume === 10));
});

test("LBank candle provider rejects legacy Kraken symbol formats", async () => {
  await assert.rejects(() => getLbankFuturesCandles("PF_XBTUSD", "1h", {
    fetchImpl: async () => { throw new Error("fetch must not run"); }
  }), /Invalid LBank linear perpetual symbol/);
});
