import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("bot exposes the LBank Futures signal engine only", () => {
  assert.match(source, /async function runFuturesSignalScan/);
  assert.match(source, /function analyzeFuturesSymbol\(/);
  assert.match(source, /testDataSources\(\)/);
  assert.doesNotMatch(source, /callback_data: "analysis"/);
  assert.doesNotMatch(source, /callback_data: "watchlist"/);
  assert.doesNotMatch(source, /spot-engine|runSpotScan|runSpotAssetDetail|testSpotDataSources|spot-scan-lock|spotd:|command === "\/scan"/i);
  assert.match(source, /const FUTURES_PROVIDER_ORDER = \["LBank"\]/);
  assert.doesNotMatch(source, /futures\.kraken\.com|api\.kraken\.com|www\.okx\.com/i);
});

test("manual and scheduled Futures alerts both use the same Futures scan", () => {
  assert.match(source, /const result = await runFuturesSignalScan\(env\);/);
  assert.match(source, /async scheduled\(event, env, ctx\)\s*\{\s*env = withQuotaAwareKV\(env\);[\s\S]*?ctx\.waitUntil\(runAutomaticFuturesAlertScan\(env\)\);/);
});

test("the live Futures scan preserves the current KST EMA200 strategy while using LBank candles", () => {
  const start = source.indexOf("async function runFuturesSignalScan");
  const end = source.indexOf("\nasync function runFuturesSignalsForChat", start);
  assert.ok(start >= 0 && end > start);
  const scan = source.slice(start, end);
  assert.ok(scan.includes("getLbankFuturesUniverse()"));
  assert.ok(scan.includes('getLbankFuturesCandlesViaCoordinator(env, ticker.symbol, ["1h"])'));
  assert.ok(scan.includes("createKstEma200Signal(ticker, candles)"));
  assert.ok(scan.includes("candles.length < 200"));
  assert.match(source, /function analyzeFuturesSymbol\(/);
  assert.match(source, /function runFuturesEntryDiagnostics\(/);
  assert.doesNotMatch(source, /analyzePriceAction|TREND_SHORT|RALLY_FADE/);
  assert.doesNotMatch(source, /from ["']\.\/price-action-engine\.js["']/);
});

test("inactive Price Action engine is fully removed from the repository entry point", () => {
  assert.doesNotMatch(source, /price-action-engine|analyzePriceAction|resolvePriceActionSignals/i);
});


test("Gold HTF Point 1 remains a separate SHORT-only LBank engine in the scheduled scan", () => {
  assert.match(source, /import \{ fetchGoldShortSignal, formatGoldSignalMessage, getGoldTimeframesDue \} from "\.\/gold-engine\.js"/);
  assert.match(source, /async function runGoldEngineScan\(env\)/);
  assert.match(source, /fetchGoldShortSignal\(timeframe\)/);
  assert.match(source, /runAutomaticFuturesAlertScanInternal\(env\),\s*runGoldEngineScan\(env\)/);
  assert.match(source, /getLbankFuturesUniverse\(\)/);
  assert.doesNotMatch(source, /futures\.kraken\.com|api\.kraken\.com|www\.okx\.com/i);
});
