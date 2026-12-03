import test from "node:test";
import assert from "node:assert/strict";
import { getKrakenFuturesUniverse } from "../src/index.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("Kraken universe falls back to instruments and fresh per-symbol tickers", async t => {
  const requested = [];
  t.mock.method(globalThis, "fetch", async url => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    if (path.endsWith("/tickers")) return jsonResponse({ error: "bulk route unavailable" }, 404);
    if (path.endsWith("/instruments")) {
      return jsonResponse({
        result: "success",
        instruments: [
          { symbol: "PF_XBTUSD", tradeable: true, isExpired: false },
          { symbol: "PI_ETHUSD", tradeable: true, isExpired: false },
          { symbol: "FI_XBTUSD_270101", tradeable: true, isExpired: false },
          { symbol: "PF_DOGEUSD", tradeable: false, isExpired: false }
        ]
      });
    }
    if (path.endsWith("/tickers/PF_XBTUSD")) {
      return jsonResponse({ result: "success", ticker: {
        symbol: "PF_XBTUSD", tag: "perpetual", suspended: false,
        last: 100000, volumeQuote: 3_000_000, change24h: 2, fundingRate: 0.0001
      }});
    }
    if (path.endsWith("/tickers/PI_ETHUSD")) {
      return jsonResponse({ result: "success", ticker: {
        symbol: "PI_ETHUSD", tag: "perpetual", suspended: false,
        last: 3000, volumeQuote: 5_000_000, change24h: -1, fundingRate: -0.0001
      }});
    }
    return jsonResponse({ error: "unexpected path" }, 404);
  });

  const universe = await getKrakenFuturesUniverse();
  assert.deepEqual(universe.map(item => item.symbol), ["PI_ETHUSD", "PF_XBTUSD"]);
  assert.equal(universe[0].quoteVolume, 5_000_000);
  assert.equal(universe[1].quoteVolume, 3_000_000);
  assert.ok(requested.includes("/derivatives/api/v3/instruments"));
  assert.ok(requested.includes("/derivatives/api/v3/tickers/PF_XBTUSD"));
  assert.ok(requested.includes("/derivatives/api/v3/tickers/PI_ETHUSD"));
});

test("Kraken universe remains unavailable when both bulk and instruments endpoints fail", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/tickers")) return jsonResponse({ error: "bulk unavailable" }, 404);
    if (path.endsWith("/instruments")) return jsonResponse({ error: "instruments unavailable" }, 503);
    return jsonResponse({}, 404);
  });

  await assert.rejects(
    getKrakenFuturesUniverse(),
    /bulk tickers failed.*instruments fallback also failed/
  );
});
