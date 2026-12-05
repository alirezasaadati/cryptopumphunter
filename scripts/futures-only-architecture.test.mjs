import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("Gold HTF Point-1 is the only active signal engine", () => {
  assert.match(source, /import \\{ fetchGoldShortSignal, formatGoldSignalMessage, getGoldTimeframesDue \\} from "\\.\\/gold-engine\\.js"/);
  assert.match(source, /async function runGoldEngineScan\\(env\\)/);
  assert.match(source, /fetchGoldShortSignal\\(timeframe\\)/);
  assert.match(source, /return await runGoldEngineScan\\(env\\)/);
  assert.doesNotMatch(source, /kst-ema200|createKstEma200Signal|KST_EMA200_SCAN_DIAGNOSTICS/i);
  assert.doesNotMatch(source, /runFuturesSignalScan|runFuturesSignalsForChat|runFuturesEntryDiagnostics/);
  assert.doesNotMatch(source, /price-action-engine|analyzePriceAction|resolvePriceActionSignals/i);
  assert.match(source, /async scheduled\\(event, env, ctx\\)[\\s\\S]*?ctx\\.waitUntil\\(runAutomaticFuturesAlertScan\\(env\\)\\)/);
});

test("Gold engine has its own isolated lock and publishes its own signals", () => {
  const start = source.indexOf("async function runGoldEngineScan");
  const end = source.indexOf("\\nasync function runAutomaticFuturesAlertScan", start);
  assert.ok(start >= 0 && end > start);
  const gold = source.slice(start, end);
  assert.match(gold, /global:gold-engine-scan-lock/);
  assert.match(gold, /publishSignalToArchive\\([\\s\\S]*?formatGoldSignalMessage\\(signal\\)/);
  assert.match(gold, /GOLD_ENGINE_SIGNAL_RESULT/);
  assert.doesNotMatch(gold, /KST|EMA200|runFuturesSignalScan/);
});

test("only LBank remains as the configured futures data provider", () => {
  assert.match(source, /const FUTURES_PROVIDER_ORDER = \\[\\"LBank\\"\\]/);
  assert.doesNotMatch(source, /futures\\.kraken\\.com|api\\.kraken\\.com|www\\.okx\\.com/i);
});
