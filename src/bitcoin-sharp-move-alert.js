export const BTC_SHARP_MOVE_THRESHOLDS = Object.freeze([
  { windowMinutes: 15, thresholdPercent: 1.0, severity: "rapid" },
  { windowMinutes: 60, thresholdPercent: 2.0, severity: "severe" },
  { windowMinutes: 240, thresholdPercent: 3.5, severity: "strong" },
  { windowMinutes: 720, thresholdPercent: 5.0, severity: "major" }
]);

export function detectBitcoinSharpMoves(candles, now = Date.now(), thresholds = BTC_SHARP_MOVE_THRESHOLDS) {
  if (!Array.isArray(candles) || candles.length < 2) return [];
  const sorted = candles.filter(c => Number.isFinite(c?.time) && Number.isFinite(c?.close) && c.close > 0)
    .sort((a, b) => a.time - b.time);
  const latest = sorted.filter(c => c.time <= now).at(-1);
  if (!latest) return [];
  return thresholds.flatMap(rule => {
    const targetTime = latest.time - rule.windowMinutes * 60_000;
    const start = sorted.find(c => c.time >= targetTime && c.time < latest.time);
    if (!start || latest.time - start.time < rule.windowMinutes * 60_000 * 0.75) return [];
    const changePercent = (latest.close - start.close) / start.close * 100;
    if (Math.abs(changePercent) < rule.thresholdPercent) return [];
    return [{
      windowMinutes: rule.windowMinutes,
      thresholdPercent: rule.thresholdPercent,
      severity: rule.severity,
      direction: changePercent > 0 ? "UP" : "DOWN",
      changePercent,
      startPrice: start.close,
      currentPrice: latest.close,
      startTime: start.time,
      endTime: latest.time
    }];
  });
}

export function formatBitcoinSharpMoveAlert(move) {
  const up = move.direction === "UP";
  const direction = up ? "📈 صعود شارپ" : "📉 ریزش شارپ";
  const risk = up ? "⚠️ هشدار مدیریت معاملات SHORT" : "⚠️ هشدار مدیریت معاملات LONG";
  const windowLabel = move.windowMinutes < 60 ? move.windowMinutes + " دقیقه" :
    move.windowMinutes % 60 === 0 ? (move.windowMinutes / 60) + " ساعت" : move.windowMinutes + " دقیقه";
  const pct = (move.changePercent > 0 ? "+" : "") + move.changePercent.toFixed(2) + "%";
  return [
    "🚨 <b>هشدار حرکت شارپ بیت‌کوین</b>",
    "",
    direction + " در بازه " + windowLabel,
    "",
    "BTC / USDT",
    "قیمت شروع: <b>" + move.startPrice.toLocaleString("en-US", { maximumFractionDigits: 2 }) + "$</b>",
    "قیمت فعلی: <b>" + move.currentPrice.toLocaleString("en-US", { maximumFractionDigits: 2 }) + "$</b>",
    "📊 تغییر قیمت: <b>" + pct + "</b>",
    "",
    risk,
    up ? "حرکت صعودی شدید می‌تواند به معاملات شورت فشار وارد کند." : "حرکت نزولی شدید می‌تواند به معاملات لانگ فشار وارد کند.",
    "",
    "این پیام هشدار مدیریت ریسک است، نه سیگنال ورود به معامله."
  ].join("\\n");
}
