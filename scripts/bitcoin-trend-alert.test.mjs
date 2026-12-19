import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bitcoinTrendChangeAlert } from "../src/bitcoin-trend-alert.js";

test("BTC bearish reversal warns users to manage LONG positions", () => {
  assert.equal(
    bitcoinTrendChangeAlert("BULLISH", "BEARISH"),
    "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>\n\nروند بازار از صعودی به نزولی تغییر کرد.\n\nمعاملات لانگ خود را مدیریت کنید."
  );
});

test("BTC bullish reversal warns users to manage SHORT positions", () => {
  assert.equal(
    bitcoinTrendChangeAlert("BEARISH", "BULLISH"),
    "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>\n\nروند بازار از نزولی به صعودی تغییر کرد.\n\nمعاملات شورت خود را مدیریت کنید."
  );
});

test("no alert is generated without a confirmed direction change", () => {
  assert.equal(bitcoinTrendChangeAlert("BULLISH", "BULLISH"), null);
  assert.equal(bitcoinTrendChangeAlert("BEARISH", "BEARISH"), null);
  assert.equal(bitcoinTrendChangeAlert(null, "BULLISH"), null);
});

test("BTC abnormal-move controller gates both signal engines by the persisted regime", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const dispatcherStart = source.indexOf("async function runAutomaticFuturesAlertScan");
  const dispatcherEnd = source.indexOf("\nasync function deliverFuturesSignalAlerts", dispatcherStart);
  const scanStart = source.indexOf("async function runBitcoinTrendAlertScan");
  const scanEnd = source.indexOf("async function runAutomaticFuturesAlertScan", scanStart);
  assert.ok(dispatcherStart >= 0 && dispatcherEnd > dispatcherStart);
  assert.ok(scanStart >= 0 && scanEnd > scanStart);
  const dispatcher = source.slice(dispatcherStart, dispatcherEnd);
  const scan = source.slice(scanStart, scanEnd);
  assert.match(dispatcher, /runBitcoinTrendAlertScan\(env\)/);
  assert.match(dispatcher, /isSignalRegimePaused\(regime\)/);
  assert.match(dispatcher, /runPriceActionEngineScan\(env, regime.activeSide\)/);
  assert.match(dispatcher, /runGoldEngineScan\(env, regime.activeSide\)/);
  assert.match(scan, /getLbankFuturesCandles\("BTCUSDT", "5m"/);
  assert.match(scan, /getLbankFuturesCandles\("BTCUSDT", "15m"/);
  assert.match(scan, /getLbankFuturesCandles\("BTCUSDT", "1h"/);
  assert.match(scan, /beginSignalRegimeTransition/);
  assert.match(scan, /resolveFifteenMinuteTransition/);
  assert.match(scan, /confirmHourlySignalRegime/);
  assert.match(scan, /writePersistedSignalRegime/);
});
