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
 * Stage 2 is evaluated from a real, independently fetched, closed LBank 15m candle.
 * No 5m-to-15m aggregation and no 1h/critical stage are used.
 */
export function evaluateBitcoinAbnormalMovement(fiveMinuteCandles, fifteenMinuteCandles, activeMovement = null, now = Date.now()) {
  const five = validCandles(fiveMinuteCandles, INTERVAL_MS["5m"], now);
  const fifteen = validCandles(fifteenMinuteCandles, INTERVAL_MS["15m"], now);

  if (five.length < 20) return { action: "NONE", reason: "insufficient_5m_history" };
  const latest5 = five.at(-1);
  const previous5 = five.at(-2);
  const atr5 = atrPercent(five.slice(0, -1), 14);
  if (!Number.isFinite(atr5)) return { action: "NONE", reason: "insufficient_5m_atr" };

  if (activeMovement) {
    if (now - Number(activeMovement.startedAt || 0) > BTC_ABNORMAL_MOVE_CONFIG.maxMovementAgeMs) {
      return { action: "EXPIRE", movement: activeMovement };
    }

    const currentChange = (latest5.close - activeMovement.startPrice) / activeMovement.startPrice * 100;
    const oppositeChange = activeMovement.direction === "UP" ? -currentChange : currentChange;
    const reversalThreshold = Math.max(
      BTC_ABNORMAL_MOVE_CONFIG.reversal.minPercent,
      atr5 * BTC_ABNORMAL_MOVE_CONFIG.reversal.atrMultiplier
    );
    const lastBarChange = (latest5.close - previous5.close) / previous5.close * 100;
    const oppositeBar = activeMovement.direction === "UP" ? -lastBarChange : lastBarChange;
    if (oppositeChange >= reversalThreshold || oppositeBar >= reversalThreshold) {
      return {
        action: "REVERSED", movement: activeMovement, changePercent: currentChange,
        currentPrice: latest5.close, windowMinutes: 5, timestamp: latest5.time + INTERVAL_MS["5m"]
      };
    }

    const confirmationDueAt = Number(activeMovement.startedAt) + 15 * 60_000;
    if (activeMovement.stage < 2 && now >= confirmationDueAt) {
      if (fifteen.length < 15) return { action: "NONE", reason: "awaiting_closed_15m_candle", movement: activeMovement };
      const latest15 = fifteen.at(-1);
      const latest15End = latest15.time + INTERVAL_MS["15m"];
      // The confirmation candle must begin at or after the initial 5m alert.
      // A 15m candle that was already in progress when the initial alert fired
      // cannot independently confirm that later movement, even if it closes
      // after the 15-minute waiting period.
      if (latest15.time < Number(activeMovement.startedAt) || latest15End < confirmationDueAt) {
        return { action: "NONE", reason: "awaiting_15m_candle_after_15m_delay", movement: activeMovement };
      }

      const atr15 = atrPercent(fifteen.slice(0, -1), 14);
      if (!Number.isFinite(atr15)) return { action: "NONE", reason: "insufficient_15m_atr", movement: activeMovement };
      const independent15mChange = (latest15.close - latest15.open) / latest15.open * 100;
      const independent15mDirection = directionOf(independent15mChange);
      if (independent15mDirection === activeMovement.direction &&
          meetsMove(independent15mChange, atr15, BTC_ABNORMAL_MOVE_CONFIG.confirmed)) {
        return {
          action: "CONFIRMED", movement: activeMovement, changePercent: independent15mChange,
          currentPrice: latest15.close, windowMinutes: 15, timestamp: latest15End
        };
      }
      return {
        action: "NO_CONFIRMATION", movement: activeMovement,
        changePercent: independent15mChange, currentPrice: latest15.close,
        windowMinutes: 15, timestamp: latest15End,
        reason: "independent_15m_abnormality_not_detected"
      };
    }
    return { action: "NONE", reason: "movement_active", movement: activeMovement };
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
