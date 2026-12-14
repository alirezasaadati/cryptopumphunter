import test from "node:test";
import assert from "node:assert/strict";
import { formatPriceActionSignalMessage } from "../src/index.js";
import { formatGoldSignalMessage } from "../src/gold-engine.js";

test("Price Action signal uses the current Persian layout, base symbol, and strategy style", () => {
  const message = formatPriceActionSignalMessage({
    symbol: "SKHYUSDT", side: "SHORT", score: 80,
    strategyId: "price-action-sr_rejection",
    strategyName: "برگشت از حمایت/مقاومت",
    entry: 132.78, target1: 132.06855, target2: 131.73654,
    target3: 131.3571, stop: 133.2543
  });
  assert.match(message, /TradeYar \| تریدیار/);
  assert.match(message, /موتور: <b>پرایس اکشن<\/b>/);
  assert.match(message, /SKHY/);
  assert.match(message, /جهت: <b>🔴 شورت \/ Short<\/b>/);
  assert.match(message, /استراتژی: <b>برگشت از حمایت\/مقاومت \( اسکلپ \)<\/b>/);
  assert.match(message, /132\.78/);
  assert.match(message, /حد ضرر نمایشی: <b>.*135\.91/);
  assert.match(message, /هدف اول: <b>[\u2066-\u2069]*132\.06/);
  assert.match(message, /هدف دوم: <b>[\u2066-\u2069]*131\.73/);
  assert.match(message, /هدف سوم: <b>[\u2066-\u2069]*131\.35/);
  assert.match(message, /80\/100/);
  assert.doesNotMatch(message, /USDT|تایم‌فریم|دلیل:/);
});

test("Price Action strategy styles are displayed without changing strategy identifiers", () => {
  const cases = [
    ["market_structure", "ساختار بازار", "سوئینگ ترید"],
    ["breakout_retest", "شکست و پولبک", "اسکلپ"],
    ["sr_rejection", "برگشت از حمایت/مقاومت", "اسکلپ"],
    ["candlestick", "کندل‌استیک", "اسکلپ"]
  ];
  for (const [strategyId, strategyName, style] of cases) {
    const message = formatPriceActionSignalMessage({
      symbol: "BTCUSDT", side: "SHORT", strategyId: "price-action-" + strategyId,
      strategyName, entry: 100, stop: 101, target1: 99, target2: 98, target3: 97
    });
    assert.ok(message.includes(strategyName + " ( " + style + " )"), strategyId);
  }
});

test("Gold signal keeps its dedicated engine label and Gold HTF layout", () => {
  const message = formatGoldSignalMessage({
    symbol: "XAUTUSDT", side: "SHORT", timeframe: "2h",
    entry: 4212.789, target: 4198.456, stop: 4220.123, targetR: 2
  });
  assert.match(message, /TradeYar \| تریدیار/);
  assert.match(message, /موتور: <b>Gold HTF<\/b>/);
  assert.match(message, /XAUT/);
  assert.match(message, /قیمت ورود: <b>.*4212\.78/);
  assert.match(message, /حد ضرر نمایشی: <b>.*4304\.52/);
  assert.ok(message.includes("🎯 <b>اهداف قیمتی</b>"));
  assert.match(message, /هدف اول: <b>.*4198\.45/);
  assert.doesNotMatch(message, /سوئینگ ترید|اسکلپ|تارگت 2|تارگت 3|USDT|LBank/);
});
