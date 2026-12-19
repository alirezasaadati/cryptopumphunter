import test from "node:test";
import assert from "node:assert/strict";
import { formatPriceActionSignalMessage } from "../src/index.js";
import { formatGoldSignalMessage } from "../src/gold-engine.js";

test("Price Action signal uses the approved mixed-language layout and display-only stop", () => {
  const message = formatPriceActionSignalMessage({
    symbol: "SKHYUSDT", side: "SHORT", score: 80,
    strategyId: "price-action-sr_rejection",
    strategyName: "برگشت از حمایت/مقاومت",
    entry: 132.78, target1: 132.06855, target2: 131.73654,
    target3: 131.3571, stop: 133.2543
  });
  assert.match(message, /سیگنال معتبر/);
  assert.match(message, /PRICE ACTION ENGINE/);
  assert.match(message, /امتیاز: <b>80\/100<\/b>/);
  assert.match(message, /استراتژی: برگشت از حمایت\/مقاومت \(اسکلپ\)/);
  assert.match(message, /SKHY \/ USDT/);
  assert.match(message, /🔴 SHORT/);
  assert.match(message, /Entry: <b>.*132\.78/);
  assert.match(message, /Stop Loss: <b>.*135\.91/);
  assert.match(message, /TP 1: <b>.*132\.06/);
  assert.match(message, /TP 2: <b>.*131\.73/);
  assert.match(message, /TP 3: <b>.*131\.35/);
  assert.doesNotMatch(message, /TradeYar \| تریدیار|تایم‌فریم|قیمت ورود|حد ضرر نمایشی/);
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
    assert.ok(message.includes(strategyName + " (" + style + ")"), strategyId);
  }
});

test("Gold signal uses the approved Gold HTF mixed-language layout", () => {
  const message = formatGoldSignalMessage({
    symbol: "XAUTUSDT", side: "SHORT", timeframe: "2h",
    entry: 4212.789, target: 4198.456, stop: 4220.123, targetR: 2
  });
  assert.match(message, /سیگنال معتبر/);
  assert.match(message, /GOLD HTF ENGINE/);
  assert.match(message, /تایم‌فریم: <b>2H<\/b>/);
  assert.match(message, /XAUT \/ USDT/);
  assert.match(message, /🔴 SHORT/);
  assert.match(message, /Entry: <b>.*4212\.78/);
  assert.match(message, /Stop Loss: <b>.*4304\.52/);
  assert.match(message, /TP 1: <b>.*4198\.45/);
  assert.doesNotMatch(message, /TradeYar \| تریدیار|سوئینگ ترید|اسکلپ|TP 2|TP 3|LBank/);
});


test("Price Action preserves distinct precision for tiny-priced assets", () => {
  const message = formatPriceActionSignalMessage({
    symbol: "PEPEUSDT", side: "LONG", score: 90,
    strategyId: "price-action-candlestick",
    entry: 0.00000412, stop: 0.00000391,
    target1: 0.00000456, target2: 0.00000483, target3: 0.00000517
  });
  assert.match(message, /Entry: <b>.*0\.00000412/);
  assert.match(message, /TP 1: <b>.*0\.00000456/);
  assert.match(message, /TP 2: <b>.*0\.00000483/);
  assert.match(message, /TP 3: <b>.*0\.00000517/);
  assert.match(message, /🔴 LONG|🟢 LONG/);
});
