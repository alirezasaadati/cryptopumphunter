export function bitcoinTrendChangeAlert(previousTrend, currentTrend) {
  if (previousTrend === "BULLISH" && currentTrend === "BEARISH") {
    return [
      "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>",
      "",
      "روند بازار از صعودی به نزولی تغییر کرد.",
      "",
      "معاملات لانگ خود را مدیریت کنید."
    ].join("\n");
  }

  if (previousTrend === "BEARISH" && currentTrend === "BULLISH") {
    return [
      "⚠️ <b>هشدار تغییر روند بیت‌کوین</b>",
      "",
      "روند بازار از نزولی به صعودی تغییر کرد.",
      "",
      "معاملات شورت خود را مدیریت کنید."
    ].join("\n");
  }

  return null;
}
