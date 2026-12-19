import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("LBank market-data network I/O stays outside Durable Objects", () => {
  const coordinatorStart = source.indexOf("export class SignalDeliveryCoordinator");
  const coordinatorEnd = source.indexOf("async function showRecentFuturesSignalReport", coordinatorStart);
  assert.ok(coordinatorStart >= 0 && coordinatorEnd > coordinatorStart);
  const coordinator = source.slice(coordinatorStart, coordinatorEnd);
  assert.ok(!coordinator.includes("market-data/candles"));
  assert.ok(!coordinator.includes("getLbankFuturesCandles("));
});

test("Worker market-data adapter fetches LBank candles directly and keeps the response shape", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  assert.ok(start >= 0 && end > start);
  const adapter = source.slice(start, end);
  assert.ok(adapter.includes("await getLbankFuturesCandles(normalizedSymbol, interval)"));
  assert.ok(adapter.includes('return { ok: true, exchange: "LBank", symbol: normalizedSymbol, candles, errors, cacheStats }'));
  assert.ok(!adapter.includes("env.SIGNAL_DELIVERY"));
});

test("market-data cache is in-memory, isolated by symbol and interval, and expires at the next candle boundary", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  const adapter = source.slice(start, end);
  assert.ok(source.includes("const FUTURES_MARKET_DATA_MEMORY_CACHE = new Map()"));
  assert.ok(adapter.includes('normalizedSymbol + "|" + interval'));
  assert.ok(adapter.includes("Math.floor(now / intervalMsMap[interval])"));
  assert.ok(adapter.includes("FUTURES_MARKET_DATA_MEMORY_CACHE.get(key)"));
  assert.ok(adapter.includes("FUTURES_MARKET_DATA_MEMORY_CACHE.set(key"));
  assert.ok(!adapter.includes("cache.put("));
});

test("LBank market-data adapter enforces USDT linear symbols and supported intervals", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  const adapter = source.slice(start, end);
  assert.ok(adapter.includes('/^[A-Z0-9]+USDT$/.test(normalizedSymbol)'));
  assert.ok(adapter.includes('"5m": 300000, "15m": 900000, "1h": 3600000, "4h": 14400000'));
});

test("scheduled signal scan runs Price Action and Gold independently", () => {
  assert.ok(source.includes("async function runPriceActionEngineScan(env, allowedSide = "SHORT")"));
  assert.ok(source.includes("async function runGoldEngineScan(env, allowedSide = "SHORT")"));
  assert.ok(source.includes("Promise.allSettled(["));
  assert.ok(source.includes("runPriceActionEngineScan(env, regime.activeSide),"));
  assert.ok(source.includes("runGoldEngineScan(env, regime.activeSide)"));
  assert.equal(source.includes("runFuturesSignalScan"), false);
  assert.equal(source.includes("createKstEma200Signal"), false);
});
