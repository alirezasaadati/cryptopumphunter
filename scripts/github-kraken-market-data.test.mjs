import test from "node:test";
import assert from "node:assert/strict";
import { validateKrakenMarketSnapshot, fetchKrakenMarketSnapshot, getSnapshotCandles } from "../src/github-kraken-market-data.js";

function fixture(now = Date.now()) {
  const candles = Array.from({ length: 200 }, (_, i) => ({
    time: now - (200 - i) * 60 * 60 * 1000,
    open: 100, high: 102, low: 99, close: 101, volume: 10
  }));
  return {
    schemaVersion: 1,
    generatedAt: new Date(now - 30_000).toISOString(),
    source: "Kraken Futures public REST API via GitHub Actions",
    timeframe: "1h",
    tickers: [{ symbol: "PF_XBTUSD", quoteVolume: 5_000_000, last: 100 }],
    candles: { PF_XBTUSD: candles }
  };
}

test("accepts a fresh snapshot with 200 closed 1h candles", () => {
  const now = Date.now();
  const snapshot = validateKrakenMarketSnapshot(fixture(now), now);
  assert.equal(snapshot.tickers[0].symbol, "PF_XBTUSD");
  assert.equal(getSnapshotCandles(snapshot, "PF_XBTUSD").length, 200);
});

test("rejects stale snapshots", () => {
  const now = Date.now();
  const snapshot = fixture(now);
  snapshot.generatedAt = new Date(now - 13 * 60 * 1000).toISOString();
  assert.throws(() => validateKrakenMarketSnapshot(snapshot, now), /stale/);
});

test("rejects a contract without sufficient closed candles", () => {
  const now = Date.now();
  const snapshot = fixture(now);
  snapshot.candles.PF_XBTUSD = snapshot.candles.PF_XBTUSD.slice(0, 199);
  assert.throws(() => validateKrakenMarketSnapshot(snapshot, now), /200 closed 1h candles/);
});

test("fetches and validates the public GitHub snapshot", async () => {
  const now = Date.now();
  const snapshot = fixture(now);
  const fetchImpl = async url => {
    assert.match(String(url), /raw\.githubusercontent\.com/);
    return { ok: true, json: async () => snapshot };
  };
  const result = await fetchKrakenMarketSnapshot({ fetchImpl, now });
  assert.equal(result.tickers.length, 1);
});
