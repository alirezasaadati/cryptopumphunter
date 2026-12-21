export const BTC_ABNORMAL_MOVE_CONFIG = Object.freeze({
  initial: { windowMinutes: 5, minPercent: 0.65, atrMultiplier: 2.0 },
  confirmed: { windowMinutes: 15, minPercent: 1.0, atrMultiplier: 2.0 },
  reversal: { minPercent: 0.55, atrMultiplier: 1.8 },
  stateTtlSeconds: 86400,
  maxMovementAgeMs: 6 * 60 * 60 * 1000
});

const INTERVAL_MS = Object.freeze({ "5m": 300_000, "15m": 900_000 });

function validCandles(candles, intervalMs, now) {
  return (Array.isArray(candles) ? candles : [])
    .filter(c => [c?.time, c?.open, c?.high, c?.low, c?.close].every(Number.isFinite) &&
      c.time > 0 && c.open > 0 && c.low > 0 && c.high >= c.low &&
      c.open >= c.low && c.open <= c.high && c.close >= c.low && c.close <= c.high &&
      c.time + intervalMs <= now)
    .sort((a, b) => a.time - b.time);
}

function atrPercent(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const current = candles[i], previous = candles[i - 1];
    ranges.push(Math.max(current.high - current.low,
      Math.abs(current.high - previous.close), Math.abs(current.low - previous.close)));
  }
  const sample = ranges.slice(-period);
  const average = sample.reduce((sum, value) => sum + value, 0) / sample.length;
  const close = candles.at(-1)?.close;
  return close > 0 ? average / close * 100 : null;
}

function meetsMove(changePercent, volatilityPercent, rule) {
  return Number.isFinite(changePercent) && Number.isFinite(volatilityPercent) &&
    Math.abs(changePercent) >= Math.max(rule.minPercent, volatilityPercent * rule.atrMultiplier);
}

function directionOf(value) {
  return value > 0 ? "UP" : value < 0 ? "DOWN" : null;
}

function formatPrice(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/**
 * Stage 1 is detected from a closed LBank 5m candle.
 * Stage 2 is evaluated from the first closed LBank 5m candle after 15 minutes.
 * Its volatility threshold remains anchored to independently fetched 15m ATR.
 */
export function evaluateBitcoinAbnormalMovement(fiveMinuteCandles, fifteenMinuteCandles, activeMovement = null, now = Date.now()) {
  const five = validCandles(fiveMinuteCandles, INTERVAL_MS["5m"], now);
  const fifteen = validCandles(fifteenMinuteCandles, INTERVAL_MS["15m"], now);

  if (activeMovement) {
    if (now - Number(activeMovement.startedAt || 0) > BTC_ABNORMAL_MOVE_CONFIG.maxMovementAgeMs) {
      return { action: "EXPIRE", movement: activeMovement };
    }

    const confirmationDueAt = Number(activeMovement.startedAt) + 15 * 60_000;
    if (activeMovement.stage < 2 && now >= confirmationDueAt) {
      // Use the first fully closed 5m candle whose interval starts at or
      // after the 15m deadline. This avoids waiting for the next 15m close.
      if (five.length < 20) return { action: "NONE", reason: "awaiting_closed_5m_candle", movement: activeMovement };
      const latest5 = five.at(-1);
      const latest5End = latest5.time + INTERVAL_MS["5m"];
      if (latest5.time < Number(activeMovement.startedAt) || latest5End < confirmationDueAt) {
        return { action: "NONE", reason: "awaiting_5m_candle_after_15m_delay", movement: activeMovement };
      }
      // Never confirm or reject from old 5m data after an exchange data gap.
      if (now - latest5End > 2 * INTERVAL_MS["5m"]) {
        return { action: "NONE", reason: "stale_5m_confirmation_data", movement: activeMovement };
      }

      // Keep the volatility threshold based on independently fetched 15m data.
      if (fifteen.length < 16) return { action: "NONE", reason: "insufficient_15m_history", movement: activeMovement };
      const latest15 = fifteen.at(-1);
      const latest15End = latest15.time + INTERVAL_MS["15m"];
      if (now - latest15End > 2 * INTERVAL_MS["15m"]) {
        return { action: "NONE", reason: "stale_15m_data", movement: activeMovement };
      }
      const atr15 = atrPercent(fifteen.slice(0, -1), 14);
      if (!Number.isFinite(atr15)) return { action: "NONE", reason: "insufficient_15m_atr", movement: activeMovement };
      const startPrice = Number(activeMovement.startPrice);
      if (!(startPrice > 0)) return {
        action: "NONE", reason: "invalid_initial_reference_price", movement: activeMovement
      };
      const cumulativeChange = (latest5.close - startPrice) / startPrice * 100;
      const cumulativeDirection = directionOf(cumulativeChange);
      if (cumulativeDirection === activeMovement.direction &&
          meetsMove(cumulativeChange, atr15, BTC_ABNORMAL_MOVE_CONFIG.confirmed)) {
        return {
          action: "CONFIRMED", movement: activeMovement, changePercent: cumulativeChange,
          currentPrice: latest5.close, windowMinutes: 15, timestamp: latest5End,
          confirmationBasis: "cumulative_from_initial_alert_5m_close"
        };
      }
      return {
        action: "NO_CONFIRMATION", movement: activeMovement,
        changePercent: cumulativeChange, currentPrice: latest5.close,
        windowMinutes: 15, timestamp: latest5End,
        reason: "cumulative_move_from_initial_alert_below_confirmation_threshold",
        confirmationBasis: "cumulative_from_initial_alert_5m_close"
      };
    }
    return { action: "NONE", reason: "movement_active", movement: activeMovement };
  }

  if (five.length < 20) return { action: "NONE", reason: "insufficient_5m_history" };
  const latest5 = five.at(-1);
  const previous5 = five.at(-2);
  const atr5 = atrPercent(five.slice(0, -1), 14);
  if (!Number.isFinite(atr5)) return { action: "NONE", reason: "insufficient_5m_atr" };
  // Stage 1 must be based on recent closed 5m data, not a stale API response.
  if (now - (latest5.time + INTERVAL_MS["5m"]) > 2 * INTERVAL_MS["5m"]) {
    return { action: "NONE", reason: "stale_5m_data" };
  }

  const oneBarChange = (latest5.close - previous5.close) / previous5.close * 100;
  if (!meetsMove(oneBarChange, atr5, BTC_ABNORMAL_MOVE_CONFIG.initial)) {
    return { action: "NONE", reason: "normal_volatility" };
  }
  return {
    action: "INITIAL",
    movement: {
      id: "BTC-" + (latest5.time + INTERVAL_MS["5m"]) + "-" + directionOf(oneBarChange),
      direction: directionOf(oneBarChange),
      startPrice: latest5.close,
      startedAt: latest5.time + INTERVAL_MS["5m"],
      stage: 1
    },
    changePercent: oneBarChange,
    currentPrice: latest5.close,
    windowMinutes: 5,
    timestamp: latest5.time + INTERVAL_MS["5m"]
  };
}

export function formatBitcoinAbnormalMovementAlert(event) {
  const up = event.action === "REVERSED" ? event.changePercent > 0 : event.movement.direction === "UP";
  const arrow = up ? "▲" : "▼";
  const direction = up ? "صعودی" : "نزولی";
  const pct = (event.changePercent > 0 ? "+" : "") + event.changePercent.toFixed(2) + "%";
  const stage = event.action === "INITIAL" ? "هشدار اولیه" :
    event.action === "CONFIRMED" ? "هشدار نهایی" : "تغییر وضعیت";
  const title = event.action === "REVERSED" ? "جهت حرکت بیت‌کوین تغییر کرده است" :
    event.action === "INITIAL" ? "حرکت غیرعادی " + direction + " بیت‌کوین شناسایی شد" :
    event.action === "CONFIRMED" ? "حرکت غیرعادی " + direction + " در تایم‌فریم ۱۵ دقیقه تأیید شد" :
    "هشدار قبلی بیت‌کوین دیگر معتبر نیست";
  const lines = [
    "🟠 <b>TRADEYAR | BITCOIN</b>",
    "<b>" + stage + "</b>",
    "",
    "<b>" + title + "</b>",
    "<b>" + arrow + " " + pct + "</b>",
    "تایم‌فریم بررسی: <b>" + event.windowMinutes + " دقیقه</b>",
    "قیمت فعلی: <b>" + formatPrice(event.currentPrice) + " USDT</b>",
    ""
  ];
  if (event.action === "INITIAL") {
    lines.push("وضعیت: حرکت غیرعادی در تایم‌فریم ۵ دقیقه شناسایی شده؛ هنوز تأیید نهایی نشده است.");
    lines.push("اقدام: ریسک معاملات باز را زیر نظر بگیرید.");
  } else if (event.action === "CONFIRMED") {
    lines.push("وضعیت: حرکت غیرعادی به‌صورت مستقل در کندل بسته‌شده ۱۵ دقیقه‌ای تأیید شده است.");
    lines.push("اقدام: ریسک معاملات باز را مجدداً ارزیابی کنید.");
  } else if (event.action === "REVERSED") {
    lines.push("وضعیت: حرکت قبلی متوقف شده و جهت قیمت معکوس شده است.");
    lines.push("توجه: هشدار قبلی را مبنای وضعیت فعلی بازار قرار ندهید.");
  }
  lines.push("", "این پیام فقط هشدار مدیریت ریسک است و سیگنال ورود به معامله نیست.");
  return lines.join("\n");
}
