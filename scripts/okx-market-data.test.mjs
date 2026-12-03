import test from "node:test";
import assert from "node:assert/strict";
import { getOkxPerpetualUniverse, getOkxClosedCandles } from "../src/okx-market-data.js";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify({ code: "0", msg: "", data }), {
    status, headers: { "content-type": "application/json" }
  });
}

test("OKX universe joins live USDT swaps to fresh tickers and sorts by quote volume", async t => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async url => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path.endsWith("/public/instruments")) return jsonResponse([
      { instId: "BTC-USDT-SWAP", settleCcy: "USDT", state: "live" },
      { instId: "ETH-USDT-SWAP", settleCcy: "USDT", state: "live" },
      { instId: "BTC-USD-SWAP", settleCcy: "BTC", state: "live" },
      { instId: "OLD-USDT-SWAP", settleCcy: "USDT", state: "suspend" }
    ]);
    if (path.endsWith("/market/tickers")) return jsonResponse([
      { instId: "BTC-USDT-SWAP", last: "90000", volCcy24h: "100", ts: String(Date.UTC(2026, 11, 3, 11, 59, 0)), open24h: "88000" },
      { instId: "ETH-USDT-SWAP", last: "3000", volCcy24h: "2000", ts: String(Date.UTC(2026, 11, 3, 11, 59, 0)), open24h: "3100" },
      { instId: "BTC-USD-SWAP", last: "90000", volCcy24h: "1000", ts: String(Date.UTC(2026, 11, 3, 11, 59, 0)), open24h: "88000" }
    ]);
    throw new Error("Unexpected request");
  });
  const result = await getOkxPerpetualUniverse({ now: Date.UTC(2026, 11, 3, 12, 0, 0) });
  assert.deepEqual(result.map(x => x.symbol), ["BTC-USDT-SWAP", "ETH-USDT-SWAP"]);
  assert.equal(result[0].quoteVolume, 9000000);
  assert.ok(paths.some(x => x.endsWith("/public/instruments")));
  assert.ok(paths.some(x => x.endsWith("/market/tickers")));
});

test("OKX candles retain only valid, closed candles and normalize OHLCV", async t => {
  const now = Date.UTC(2026, 11, 3, 12, 0, 0);
  const closedTs = now - 2 * 60 * 60 * 1000;
  t.mock.method(globalThis, "fetch", async () => jsonResponse([
    [String(closedTs), "100", "110", "90", "105", "12", "1200", "1200", "1"],
    [String(now - 60 * 60 * 1000), "105", "115", "100", "110", "10", "1100", "1100", "0"],
    [String(closedTs - 60 * 60 * 1000), "100", "90", "95", "105", "12", "1200", "1200", "1"]
  ]));
  const result = await getOkxClosedCandles("BTC-USDT-SWAP", { now });
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    time: closedTs, open: 100, high: 110, low: 90, close: 105, volume: 12, confirm: "1"
  });
});

test("OKX candle adapter rejects non-USDT perpetual IDs", async () => {
  await assert.rejects(getOkxClosedCandles("BTC-USD-SWAP"), /Invalid OKX/);
});

test("OKX candle requests retry HTTP 429 before returning fresh closed candles", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "50011", msg: "Too Many Requests", data: [] }), {
        status: 429, headers: { "content-type": "application/json" }
      });
    }
    return jsonResponse([]);
  });
  const result = await getOkxClosedCandles("BTC-USDT-SWAP", {
    now: Date.UTC(2026, 11, 3, 12, 0, 0), limit: 300
  });
  assert.deepEqual(result, []);
  assert.equal(calls, 2);
});
