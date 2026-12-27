import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  futuresSignalFingerprint,
  selectUnnotifiedFuturesSignals,
  futuresAlertStorageKey,
  formatFuturesSignalAlert,
  displayEntryPrice,
  displayedSignalEntry,
  displayedSignalTarget,
  displayedSignalStop
} from "../src/futures-alerts.js";

const base = {
  symbol: "BTCUSDT",
  side: "SHORT",
  strategyId: "market_structure",
  candleTime: "2026-11-17T09:15:00.000Z"
};

test("display entry price uses the real SHORT entry and keeps the LONG adjustment", () => {
  assert.equal(displayEntryPrice(65000, "SHORT"), 65000);
  assert.equal(displayEntryPrice(65000, "LONG"), 66300);
  assert.equal(displayEntryPrice(0.5, "SHORT"), 0.5);
  assert.equal(displayEntryPrice(0.5, "LONG"), 0.51);
  assert.ok(Number.isNaN(displayEntryPrice(undefined, "LONG")));
  assert.ok(Number.isNaN(displayEntryPrice(65000, "UNKNOWN")));
});

test("signal fingerprint is stable across repeated scans with different generated ids", () => {
  assert.equal(futuresSignalFingerprint({...base, id:"one"}), futuresSignalFingerprint({...base, id:"two"}));
});

test("different candle, side, symbol or strategy creates a distinct signal identity", () => {
  const first = futuresSignalFingerprint(base);
  assert.notEqual(first, futuresSignalFingerprint({...base, candleTime:"2026-11-17T09:30:00.000Z"}));
  assert.notEqual(first, futuresSignalFingerprint({...base, side:"LONG"}));
  assert.notEqual(first, futuresSignalFingerprint({...base, symbol:"ETHUSDT"}));
  assert.notEqual(first, futuresSignalFingerprint({...base, strategyId:"sr_rejection"}));
});

test("LBank Futures engine signals without strategy metadata receive a stable fingerprint", () => {
  const engineSignal = { symbol: "XRPUSDT", side: "LONG", candleTime: "2026-11-17T09:15:00.000Z" };
  assert.ok(futuresSignalFingerprint(engineSignal));
  assert.equal(futuresSignalFingerprint(engineSignal), futuresSignalFingerprint({...engineSignal, id: "new-generated-id"}));
});

test("invalid signal identity is rejected", () => {
  assert.equal(futuresSignalFingerprint({...base, candleTime:null}), null);
  assert.equal(futuresSignalFingerprint({...base, side:"BUY"}), null);
});

test("only unseen unique signals are selected", () => {
  const repeated = {...base, id:"different"};
  const next = {...base, symbol:"ETHUSDT"};
  const seen = new Set([futuresSignalFingerprint(base)]);
  const selected = selectUnnotifiedFuturesSignals([base, repeated, next], seen);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].signal.symbol, "ETHUSDT");
});

test("per-chat storage keys are distinct and stable", () => {
  const fp = futuresSignalFingerprint(base);
  assert.equal(futuresAlertStorageKey("123", fp), futuresAlertStorageKey("123", fp));
  assert.notEqual(futuresAlertStorageKey("123", fp), futuresAlertStorageKey("456", fp));
});

test("signal alert keeps the approved Persian message layout", () => {
  const signal = {...base, strategyId:"other_engine", symbol:"PF_BTCUSD", entry:65000, stop:64500, target1:65800, target2:66400, target3:67200, score:82};
  const short = formatFuturesSignalAlert(signal, 1);
  const long = formatFuturesSignalAlert({...signal, symbol:"PF_ETHUSD", side:"LONG", strategyId:"price-action-market_structure"}, 2);
  assert.ok(short.includes("⚪ <b>سیگنال معتبر</b>"));
  assert.ok(short.includes("جهت معامله: 🔴 شورت / Short"));
  assert.ok(short.includes("نقطه ورود ۱ (خام): <b>65,000</b>"));
  assert.ok(short.includes("نقطه ورود ۲ (بهینه‌شده): <b>66,300</b>"));
  assert.ok(short.includes("🎯 تارگت اول (0.75R): <b>65,800</b>"));
  assert.ok(short.includes("🎯 تارگت دوم (1.1R): <b>66,400</b>"));
  assert.ok(short.includes("🎯 تارگت سوم (1.5R): <b>67,200</b>"));
  assert.ok(short.includes("⛔ حد ضرر: <b>65,790</b>"));
  assert.ok(long.includes("جهت معامله: 🟢 لانگ / Long"));
  assert.ok(long.includes("نقطه ورود ۱ (خام): <b>65,000</b>"));
  assert.ok(long.includes("نقطه ورود ۲ (بهینه‌شده): <b>63,700</b>"));
  assert.ok(long.includes("⛔ حد ضرر: <b>63,210</b>"));
  assert.ok(!short.includes("\\u200E"));
  assert.ok(short.includes("\n"));
  assert.ok(!short.includes("\\n"));
});
test("numeric candle timestamps in seconds and milliseconds produce the same identity", () => {
  const seconds = 1794906900;
  const milliseconds = seconds * 1000;
  assert.equal(
    futuresSignalFingerprint({...base, candleTime: seconds}),
    futuresSignalFingerprint({...base, candleTime: milliseconds})
  );
});


test("manual Futures signal formatter matches the approved plain-text layout", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(source.includes("`Entry Zone 1 : ${formatSignalDisplayPrice(item.entry)}`"));
  assert.ok(source.includes("`Entry Zone 2 : ${formatSignalDisplayPrice(displayedSignalEntry(item))}`"));
  assert.ok(source.includes("`⛔ SL : ${formatSignalDisplayPrice(displayedSignalStop(item))}`"));
  assert.ok(source.includes('return lines.join("\\n");'));
});


test("signal price display preserves all meaningful decimals without rounding or truncation", () => {
  const render = value => formatFuturesSignalAlert({
    ...base, strategyId:"other_engine", side:"LONG",
    entry:value, stop:value, target1:value, target2:value, target3:value
  });
  assert.ok(render(0.935678).includes("<b>0.935678</b>"));
  assert.ok(render(0.0035784).includes("<b>0.0035784</b>"));
  assert.ok(render(0.000123456).includes("<b>0.000123456</b>"));
  assert.ok(render(125.678).includes("<b>125.678</b>"));
  assert.ok(render(1000).includes("<b>1,000</b>"));
  assert.ok(render(1000.99).includes("<b>1,000.99</b>"));
  assert.ok(!render(1000.99).includes("<b>1,000</b></b>"));
});


test("all signal engines display raw and adjusted entries while preserving stop and targets", () => {
  const signal = {...base, entry:65000, stop:64000, target1:66000, target2:67000, target3:68000, score:90};
  const paLong = formatFuturesSignalAlert({...signal, side:"LONG", strategyId:"price-action-market_structure"});
  const paShort = formatFuturesSignalAlert({...signal, side:"SHORT", strategyId:"price-action-market_structure"});
  const otherLong = formatFuturesSignalAlert({...signal, side:"LONG", strategyId:"other_engine"});
  for (const message of [paLong, paShort, otherLong]) {
    assert.ok(message.includes("نقطه ورود ۱ (خام): <b>65,000</b>"));
    assert.ok(message.includes("🎯 تارگت اول (0.75R): <b>66,000</b>"));
  }
  assert.ok(paLong.includes("نقطه ورود ۲ (بهینه‌شده): <b>63,700</b>"));
  assert.ok(paShort.includes("نقطه ورود ۲ (بهینه‌شده): <b>66,300</b>"));
  assert.ok(otherLong.includes("نقطه ورود ۲ (بهینه‌شده): <b>63,700</b>"));
  assert.ok(paLong.includes("⛔ حد ضرر: <b>62,720</b>"));
  assert.ok(paShort.includes("⛔ حد ضرر: <b>65,280</b>"));
  assert.ok(otherLong.includes("⛔ حد ضرر: <b>62,720</b>"));
});

test("sub-cent meme-token prices and 2% adjusted levels retain every decimal in Telegram output", () => {
  const signal = {
    ...base, strategyId: "other_engine", symbol: "PEPEUSDT", side: "LONG",
    entry: 0.0000053, stop: 0.0000053,
    target1: 0.000005194, target2: 0.0000056789, target3: 0.000006123456
  };
  const message = formatFuturesSignalAlert(signal);
  assert.ok(message.includes("<b>0.0000053</b>"));
  assert.ok(message.includes("<b>0.000005194</b>"));
  assert.ok(message.includes("<b>0.0000056789</b>"));
  assert.ok(message.includes("<b>0.000006123456</b>"));
  assert.equal(displayedSignalEntry(signal), 0.000005194);
  assert.equal(displayedSignalStop(signal), 0.000005194);
});

test("every strategy stop is displayed 2% in the signal direction without mutating the actual stop", () => {
  for (const strategyId of ["other_engine", "price-action-market_structure", "gold-htf-point1-short", "equity-engine", "kst-ema200-1h"]) {
    const signal = { strategyId, side: "SHORT", stop: 100 };
    assert.equal(displayedSignalStop(signal), 102);
    assert.equal(signal.stop, 100);
    const longSignal = { strategyId, side: "LONG", stop: 100 };
    assert.equal(displayedSignalStop(longSignal), 98);
    assert.equal(longSignal.stop, 100);
  }
});

test("high-risk signals are blocked in both publication paths", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const archivePublisher = source.slice(
    source.indexOf("async function publishSignalToArchive"),
    source.indexOf("async function sendAndArchiveFuturesSignal")
  );
  const directPublisher = source.slice(
    source.indexOf("async function sendAndArchiveFuturesSignal"),
    source.indexOf("\nasync function ", source.indexOf("async function sendAndArchiveFuturesSignal") + 1)
  );
  assert.match(archivePublisher, /riskLabel === "HIGH_RISK"/);
  assert.match(directPublisher, /riskLabel === "HIGH_RISK"/);
  assert.match(archivePublisher, /signal\?\.highRisk === true/);
  assert.match(directPublisher, /signal\?\.isHighRisk === true/);
});

test("signal direction policy defaults to SHORT but follows an explicitly confirmed regime", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const policy = await readFile(new URL("../src/signal-direction-policy.js", import.meta.url), "utf8");
  assert.match(policy, /allowedSide = "SHORT"/);
  assert.match(policy, /signal\?\.side === allowedSide/);
  assert.match(source, /candidates = filterAllowedSignals\(candidates, isSignalRegimePaused\(regime\) \? null : regime\.activeSide\)/);
  assert.match(source, /signals = filterAllowedSignals\(signals, isSignalRegimePaused\(regime\) \? null : regime\.activeSide\)/);
  assert.match(source, /assertSignalMatchesActiveRegime\(env, signal\)/);
});

test("Price Action display adjusts entry and stop by side while leaving targets unchanged", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(source.includes("price(displayedSignalEntry(signal))"));
  assert.ok(source.includes("price(displayedSignalTarget(signal, signal.target1))"));
  assert.ok(source.includes("price(displayedSignalStop(signal))"));
  const long = { strategyId: "price-action-market_structure", side: "LONG", entry: 100, stop: 95 };
  const short = { strategyId: "price-action-market_structure", side: "SHORT", entry: 100, stop: 105 };
  assert.equal(displayedSignalEntry(long), 98);
  assert.equal(displayedSignalTarget(long, 110), 110);
  assert.equal(displayedSignalStop(long), 93.1);
  assert.equal(displayedSignalEntry(short), 102);
  assert.equal(displayedSignalTarget(short, 90), 90);
  assert.equal(displayedSignalStop(short), 107.1);
  assert.ok(displayedSignalTarget(long, 110) > displayedSignalEntry(long));
});


test("signal display removes floating-point tails and keeps useful low-price precision", () => {
  const message = formatFuturesSignalAlert({
    ...base, strategyId: "price-action-candlestick", symbol: "ALGOUSDT", side: "LONG",
    entry: 0.11118, stop: 0.108071852,
    target1: 0.11253389999999999, target2: 0.11316571999999998,
    target3: 0.11388779999999997
  });
  assert.ok(message.includes("<b>0.1125339</b>"));
  assert.ok(message.includes("<b>0.11316572</b>"));
  assert.ok(message.includes("<b>0.1138878</b>"));
  assert.ok(message.includes("<b>0.10591041496</b>"));
  assert.doesNotMatch(message, /0\\.11253389999999999|0\\.11316571999999998|0\\.11388779999999997/);
});
