import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("LBank market-data network I/O stays outside Durable Objects", () => {
  const coordinatorStart = source.indexOf("export class SignalDeliveryCoordinator");
  const coordinatorEnd = source.indexOf("async function showRecentFuturesSignalReport", coordinatorStart);
  assert.ok(coordinatorStart >= 0 && coordinatorEnd > coordinatorStart);
  const coordinator = source.slice(coordinatorStart, coordinatorEnd);
  assert.doesNotMatch(coordinator, /market-data\\/candles/);
  assert.doesNotMatch(coordinator, /getLbankFuturesCandles\\(/);
});

test("Worker market-data adapter fetches LBank candles directly and keeps the response shape", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  assert.ok(start >= 0 && end > start);
  const adapter = source.slice(start, end);
  assert.match(adapter, /await getLbankFuturesCandles\\(normalizedSymbol, interval\\)/);
  assert.match(adapter, /return \\{ ok: true, exchange: "LBank", symbol: normalizedSymbol, candles, errors, cacheStats \\}/);
  assert.doesNotMatch(adapter, /env\\.SIGNAL_DELIVERY/);
});

test("market-data cache is in-memory, isolated by symbol and interval, and expires at the next candle boundary", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  const adapter = source.slice(start, end);
  assert.match(source, /const FUTURES_MARKET_DATA_MEMORY_CACHE = new Map\\(\\)/);
  assert.ok(adapter.includes('normalizedSymbol + "|" + interval'));
  assert.match(adapter, /Math\\.floor\\(now \\/ intervalMsMap\\[interval\\]\\)/);
  assert.match(adapter, /FUTURES_MARKET_DATA_MEMORY_CACHE\\.get\\(key\\)/);
  assert.match(adapter, /FUTURES_MARKET_DATA_MEMORY_CACHE\\.set\\(key/);
  assert.doesNotMatch(adapter, /caches\\?\\.default|cache\\.match\\(|cache\\.put\\(/);
});

test("LBank market-data adapter enforces USDT linear symbols and supported intervals", () => {
  const start = source.indexOf("async function getLbankFuturesCandlesViaCoordinator");
  const end = source.indexOf("\n\nasync function getFuturesUniverse", start);
  const adapter = source.slice(start, end);
  assert.match(adapter, /\\^\\[A-Z0-9\\]\\+USDT\\$/);
  assert.ok(adapter.includes('"5m": 300000, "15m": 900000, "1h": 3600000, "4h": 14400000'));
});

test("production KST scan uses only LBank closed 1H candles and preserves the EMA200 strategy", () => {
  const start = source.indexOf("async function runFuturesSignalScan");
  const end = source.indexOf("\nasync function runFuturesSignalsForChat", start);
  assert.ok(start >= 0 && end > start);
  const scan = source.slice(start, end);
  assert.match(scan, /getLbankFuturesUniverse\\(\\)/);
  assert.match(scan, /getLbankFuturesCandlesViaCoordinator\\(env, ticker\\.symbol, \\["1h"\\]\\)/);
  assert.match(scan, /createKstEma200Signal\\(ticker, candles\\)/);
  assert.match(scan, /candles\\.length < 200/);
});
