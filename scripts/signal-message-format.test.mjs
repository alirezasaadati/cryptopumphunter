import test from "node:test";
import assert from "node:assert/strict";
import { formatPriceActionSignalMessage } from "../src/index.js";
import { formatGoldSignalMessage } from "../src/gold-engine.js";

test("Price Action signal uses the requested Persian layout and base symbol", () => {
  const message = formatPriceActionSignalMessage({
    symbol: "SKHYUSDT", side: "SHORT", score: 80,
    strategyName: "برگشت از حمایت/مقاومت",
    entry: 132.78, target1: 132.06855, target2: 131.73654,
    target3: 131.3571, stop: 133.2543
  });
  assert.match(message, /⚪ <b>سیگنال معتبر \(موتور پرایس اکشن\)<\/b>/);
  assert.match(message, /⭐ <b>امتیاز : 80\/100<\/b>/);
  assert.match(message, /نماد: <b>SKHY<\/b>/);
  assert.match(message, /<b>جهت: 🔴 شورت \/ Short<\/b>/);
  assert.match(message, /<b>استراتژی:<\/b>\nبرگشت از حمایت\/مقاومت/);
  assert.match(message, /نقطه ورود : 132\.78/);
  assert.match(message, /تارگت 1 : 132\.06/);
  assert.match(message, /تارگت 2 : 131\.73/);
  assert.match(message, /تارگت 3 : 131\.35/);
  assert.match(message, /استاپ : 133\.25/);
  assert.doesNotMatch(message, /USDT|تایم‌فریم|دلیل:/);
});

test("Gold signal uses the dedicated engine label and target layout", () => {
  const message = formatGoldSignalMessage({
    symbol: "XAUTUSDT", side: "SHORT", timeframe: "2h",
    entry: 4212.789, target: 4198.456, stop: 4220.123, targetR: 2
  });
  assert.match(message, /⚪ <b>سیگنال معتبر \(موتور طلا\)<\/b>/);
  assert.match(message, /نماد: <b>XAUT<\/b>/);
  assert.match(message, /نقطه ورود : 4212\.78/);
  assert.ok(message.includes("🎯 تارگت نهایی (2R) : 4198.45"));
  assert.match(message, /استاپ : 4220\.12/);
  assert.doesNotMatch(message, /تارگت 1|تارگت 2|تارگت 3|USDT|تایم‌فریم|LBank/);
});
