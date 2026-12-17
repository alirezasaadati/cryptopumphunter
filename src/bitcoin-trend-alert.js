export function bitcoinTrendChangeAlert(previousTrend, currentTrend) {
  if (previousTrend === "BULLISH" && currentTrend === "BEARISH") {
    return [
      "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>",
      "",
      "روند بیت‌کوین در تایم‌فریم ۴ ساعته از صعودی به نزولی تغییر پیدا کرد.",
      "",
      "لطفاً معاملات لانگ خود را مدیریت کنید."
    ].join("\n");
  }

  if (previousTrend === "BEARISH" && currentTrend === "BULLISH") {
    return [
      "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>",
      "",
      "روند بیت‌کوین در تایم‌فریم ۴ ساعته از نزولی به صعودی تغییر پیدا کرد.",
      "",
      "لطفاً معاملات شورت خود را مدیریت کنید."
    ].join("\n");
  }

  return null;
}
