import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bitcoinTrendChangeAlert } from "../src/bitcoin-trend-alert.js";

test("BTC bearish reversal warns users to manage LONG positions", () => {
  assert.equal(
    bitcoinTrendChangeAlert("BULLISH", "BEARISH"),
    "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>\\n\\nروند بازار از صعودی به نزولی تغییر کرد.\\n\\nمعاملات لانگ خود را مدیریت کنید."
  );
});

test("BTC bullish reversal warns users to manage SHORT positions", () => {
  assert.equal(
    bitcoinTrendChangeAlert("BEARISH", "BULLISH"),
    "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>\\n\\nروند بازار از نزولی به صعودی تغییر کرد.\\n\\nمعاملات شورت خود را مدیریت کنید."
  );
});

test("no alert is generated without a confirmed direction change", () => {
  assert.equal(bitcoinTrendChangeAlert("BULLISH", "BULLISH"), null);
  assert.equal(bitcoinTrendChangeAlert("BEARISH", "BEARISH"), null);
  assert.equal(bitcoinTrendChangeAlert(null, "BULLISH"), null);
});

test("BTC trend monitoring is isolated from signal eligibility and both engines", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const alertStart = source.indexOf("async function notifyBitcoinTrendChange");
  const alertEnd = source.indexOf("\\nasync function runPriceActionEngineScan", alertStart);
  const dispatcherStart = source.indexOf("async function runAutomaticFuturesAlertScan");
  const dispatcherEnd = source.indexOf("\\nasync function deliverFuturesSignalAlerts", dispatcherStart);
  const scanStart = source.indexOf("async function runPriceActionEngineScan");
  const scanEnd = source.indexOf("async function runBitcoinTrendAlertScan", scanStart);
  assert.ok(alertStart >= 0 && alertEnd > alertStart);
  assert.ok(dispatcherStart >= 0 && dispatcherEnd > dispatcherStart);
  const alertFunction = source.slice(alertStart, alertEnd);
  const dispatcher = source.slice(dispatcherStart, dispatcherEnd);
  const paScan = source.slice(scanStart, scanEnd);
  assert.doesNotMatch(alertFunction, /btc-4h-signal-direction|allowedSide|previousAllowedSide|LOCKED/);
  assert.match(dispatcher, /runBitcoinTrendAlertScan\\(env\\)/);
  assert.match(dispatcher, /Promise\\.allSettled/);
  assert.match(dispatcher, /runPriceActionEngineScan\\(env\\)[\\s\\S]*runGoldEngineScan\\(env\\)/);
  assert.match(paScan, /\\["LONG", "SHORT"\\]\\.includes\\(signal\\.side\\)/);
  assert.match(paScan, /isValidFuturesSignalLevels\\(publishable\\)/);
  assert.doesNotMatch(paScan, /PRICE_ACTION_LONG_SUPPRESSED/);
  assert.doesNotMatch(paScan, /notifyBitcoinTrendChange|getBitcoinSignalDirection|btcSignalDirection/);
});
