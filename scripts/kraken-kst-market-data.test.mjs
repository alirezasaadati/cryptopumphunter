import test from "node:test";
import assert from "node:assert/strict";
import { FUTURES_CONFIG, getKrakenFuturesUniverse, getKrakenFuturesCandles } from "../src/index.js";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

test("KST provider reads Kraken USD perpetual universe from live ticker response", async t => {
  let requestedUrl = "";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requestedUrl = String(url);
    assert.equal(options.headers.Accept, "application/json");
    assert.equal(options.headers["User-Agent"], undefined);
    return jsonResponse({
      result: "success",
      tickers: [
        { symbol: "PF_XBTUSD", tag: "perpetual", suspended: false, last: 55000,
          volumeQuote: 500_000_000, change24h: -1.5, fundingRate: 0.0001 },
        { symbol: "FF_SOLUSD_261225", tag: "month", suspended: false, last: 100,
          volumeQuote: 100_000_000 },
        { symbol: "PF_DOGEUSD", tag: "perpetual", suspended: true, last: 0.1,
          volumeQuote: 10_000_000 }
      ]
    });
  });
  const universe = await getKrakenFuturesUniverse();
  assert.equal(new URL(requestedUrl).pathname, "/derivatives/api/v3/tickers");
  assert.deepEqual(universe.map(x => x.symbol), ["PF_XBTUSD"]);
  assert.equal(universe[0].quoteVolume, 500_000_000);
  assert.equal(universe[0].exchange, undefined);
});

test("KST provider returns only closed Kraken 1H candles with sufficient history", async t => {
  const now = Date.now();
  const lastClosedOpen = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
  const rows = Array.from({ length: FUTURES_CONFIG.KLINE_LIMIT }, (_, i) => {
    const time = lastClosedOpen - (FUTURES_CONFIG.KLINE_LIMIT - 1 - i) * 3_600_000;
    return { time, open: "100", high: "102", low: "99", close: "101", volume: "10" };
  });
  let requestedUrl = "";
  t.mock.method(globalThis, "fetch", async url => {
    requestedUrl = String(url);
    return jsonResponse({ candles: rows, more_candles: false });
  });
  const candles = await getKrakenFuturesCandles("PF_XBTUSD", "1h");
  const parsed = new URL(requestedUrl);
  assert.equal(parsed.pathname, "/api/charts/v1/trade/PF_XBTUSD/1h");
  assert.equal(parsed.searchParams.get("count"), String(FUTURES_CONFIG.KLINE_LIMIT));
  assert.equal(candles.length, 300);
  assert.ok(candles.every(c => c.time + 3_600_000 <= Date.now()));
  assert.ok(candles.length >= 200);
});
