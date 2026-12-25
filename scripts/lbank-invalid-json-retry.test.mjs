import test from "node:test";
import assert from "node:assert/strict";
import { getLbankFuturesUniverse } from "../src/lbank-futures-market-data.js";

const tickerPayload = { code: 200, data: { list: [
  { s: "BTCUSDT", c: "60000", o: "59000", u: "500000000", p: "0.01", f: "0" }
] } };
const contractsPayload = { code: 200, data: { list: [
  { symbol: "BTCUSDT", category: "linear", state: 1, status: "online" }
] } };
const jsonResponse = body => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json" }
});

test("retries malformed LBank response and completes universe fetch on next valid response", async () => {
  let symbolsAttempts = 0;
  const fetchImpl = async url => {
    if (String(url).endsWith("/market/tickers-full")) return jsonResponse(tickerPayload);
    symbolsAttempts++;
    if (symbolsAttempts === 1) return new Response("<html>temporary gateway error</html>", {
      status: 200, headers: { "content-type": "text/html" }
    });
    return jsonResponse(contractsPayload);
  };
  const universe = await getLbankFuturesUniverse({ fetchImpl });
  assert.equal(symbolsAttempts, 2);
  assert.deepEqual(universe.map(item => item.symbol), ["BTCUSDT"]);
});

test("reports status, content type and safe body preview after malformed responses exhaust retries", async () => {
  let attempts = 0;
  const fetchImpl = async url => {
    if (String(url).endsWith("/market/tickers-full")) return jsonResponse(tickerPayload);
    attempts++;
    return new Response("upstream temporarily unavailable", {
      status: 200, headers: { "content-type": "text/plain" }
    });
  };
  await assert.rejects(getLbankFuturesUniverse({ fetchImpl }), /invalid JSON \(HTTP 200, content-type text\/plain, body: upstream temporarily unavailable\)/);
  assert.equal(attempts, 3);
});
