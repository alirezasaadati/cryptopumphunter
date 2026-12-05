import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");

test("Gold HTF Point-1 is the only active signal engine", () => {
  assert.ok(source.includes('from "./gold-engine.js"'));
  assert.ok(source.includes("async function runGoldEngineScan(env)"));
  assert.ok(source.includes("fetchGoldShortSignal(timeframe)"));
  assert.ok(source.includes("return await runGoldEngineScan(env)"));
  for (const removed of ["kst-ema200", "createKstEma200Signal", "KST_EMA200_SCAN_DIAGNOSTICS",
    "runFuturesSignalScan", "runFuturesSignalsForChat", "runFuturesEntryDiagnostics",
    "price-action-engine", "analyzePriceAction", "resolvePriceActionSignals"]) {
    assert.equal(source.includes(removed), false, "removed engine reference remains: " + removed);
  }
  assert.ok(source.includes("ctx.waitUntil(runAutomaticFuturesAlertScan(env))"));
});

test("Gold engine keeps its independent lock and publication path", () => {
  const start = source.indexOf("async function runGoldEngineScan");
  const end = source.indexOf("\nasync function runAutomaticFuturesAlertScan", start);
  assert.ok(start >= 0 && end > start);
  const gold = source.slice(start, end);
  assert.ok(gold.includes("global:gold-engine-scan-lock"));
  assert.ok(gold.includes("formatGoldSignalMessage(signal)"));
  assert.ok(gold.includes("GOLD_ENGINE_SIGNAL_RESULT"));
  assert.equal(gold.includes("KST"), false);
  assert.equal(gold.includes("EMA200"), false);
});

test("LBank is the only configured futures data provider", () => {
  assert.ok(source.includes('const FUTURES_PROVIDER_ORDER = ["LBank"]'));
  assert.doesNotMatch(source, /futures\.kraken\.com|api\.kraken\.com|www\.okx\.com/i);
});
