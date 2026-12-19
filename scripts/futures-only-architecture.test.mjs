import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
const gold = await readFile(new URL("../src/gold-engine.js", import.meta.url), "utf8");

test("Price Action and Gold are the only active signal engines", () => {
  assert.ok(source.includes('from "./gold-engine.js"'));
  assert.ok(source.includes('from "./price-action-engine.js"'));
  assert.ok(source.includes("analyzePriceAction"));
  assert.ok(source.includes("async function runPriceActionEngineScan(env, allowedSide = "SHORT")"));
  assert.ok(source.includes("async function runGoldEngineScan(env, allowedSide = "SHORT")"));
  assert.ok(source.includes("runPriceActionEngineScan(env, regime.activeSide),"));
  assert.ok(source.includes("runGoldEngineScan(env, regime.activeSide)"));
  for (const removed of ["kst-ema200", "createKstEma200Signal", "KST_EMA200_SCAN_DIAGNOSTICS",
    "runFuturesSignalScan", "runFuturesSignalsForChat", "runFuturesEntryDiagnostics"]) {
    assert.equal(source.includes(removed), false, "removed engine reference remains: " + removed);
  }
  assert.ok(source.includes("ctx.waitUntil(runAutomaticFuturesAlertScan(env))"));
});

test("Price Action uses LBank candles and has an independent scan lock", () => {
  const start = source.indexOf("async function runPriceActionEngineScan");
  const end = source.indexOf("\nasync function runAutomaticFuturesAlertScan", start);
  assert.ok(start >= 0 && end > start);
  const pa = source.slice(start, end);
  assert.ok(pa.includes('getLbankFuturesUniverse()'));
  assert.ok(pa.includes('"15m"'));
  assert.ok(pa.includes('"1h"'));
  assert.ok(pa.includes('"4h"'));
  assert.ok(pa.includes("global:price-action-scan-lock"));
  assert.ok(pa.includes("formatPriceActionSignalMessage(publishable)"));
  assert.ok(pa.includes("PRICE_ACTION_SCAN_SUMMARY"));
});

test("Gold engine retains its existing source and independent publication path", () => {
  assert.ok(source.includes("global:gold-engine-scan-lock"));
  assert.ok(source.includes("fetchGoldSignal(timeframe)"));
  assert.ok(source.includes("formatGoldSignalMessage(signal)"));
  assert.match(gold, /TARGET_R = 2/);
  assert.match(gold, /export async function fetchGoldShortSignal/);\n  assert.match(gold, /export async function fetchGoldLongSignal/);
  assert.match(gold, /Gold HTF Point-1 Short/);
  assert.equal(gold.includes("price-action"), false);
});

test("LBank is the only configured futures data provider", () => {
  assert.ok(source.includes('const FUTURES_PROVIDER_ORDER = ["LBank"]'));
  assert.doesNotMatch(source, /futures\.kraken\.com|api\.kraken\.com|www\.okx\.com/i);
});
