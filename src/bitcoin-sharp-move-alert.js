export const BTC_ABNORMAL_MOVE_CONFIG = Object.freeze({
  initial: { windowMinutes: 5, minPercent: 0.65, atrMultiplier: 2.0 },
  confirmed: { windowMinutes: 15, minPercent: 1.0, atrMultiplier: 2.0 },
  critical: { windowMinutes: 60, minPercent: 1.8, atrMultiplier: 2.4 },
  reversal: { minPercent: 0.55, atrMultiplier: 1.8 },
  stateTtlSeconds: 86400,
  maxMovementAgeMs: 6 * 60 * 60 * 1000
});

function validCandles(candles) {
  return (Array.isArray(candles) ? candles : [])
    .filter(c => [c?.time, c?.open, c?.high, c?.low, c?.close].every(Number.isFinite) &&
      c.time > 0 && c.open > 0 && c.low > 0 && c.high >= c.low &&
      c.open >= c.low && c.open <= c.high && c.close >= c.low && c.close <= c.high)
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

function aggregateCandles(candles, windowMinutes) {
  const windowMs = windowMinutes * 60_000;
  const groups = new Map();
  for (const candle of candles) {
    const bucket = Math.floor(candle.time / windowMs) * windowMs;
    const group = groups.get(bucket) || [];
    group.push(candle);
    groups.set(bucket, group);
  }
  const expected = windowMinutes / 5;
  return [...groups.entries()].sort((a, b) => a[0] - b[0])
    .filter(([, group]) => group.length === expected)
    .map(([time, group]) => ({
      time,
      endTime: time + windowMs,
      open: group[0].open,
      high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)),
      close: group.at(-1).close
    }));
}

function meetsMove(changePercent, volatilityPercent, rule) {
  if (!Number.isFinite(changePercent) || !Number.isFinite(volatilityPercent)) return false;
  return Math.abs(changePercent) >= Math.max(rule.minPercent, volatilityPercent * rule.atrMultiplier);
}

function directionOf(value) {
  return value > 0 ? "UP" : value < 0 ? "DOWN" : null;
}

function formatPrice(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function evaluateBitcoinAbnormalMovement(candles, activeMovement = null, now = Date.now()) {
  const data = validCandles(candles).filter(c => c.time + 300_000 <= now);
  if (data.length < 20) return { action: "NONE", reason: "insufficient_history" };
  const latest = data.at(-1);
  const previous = data.at(-2);
  const initialAtr = atrPercent(data.slice(0, -1), 14);
  if (!Number.isFinite(initialAtr)) return { action: "NONE", reason: "insufficient_atr" };

  if (activeMovement) {
    if (now - Number(activeMovement.startedAt || 0) > BTC_ABNORMAL_MOVE_CONFIG.maxMovementAgeMs) {
      return { action: "EXPIRE", movement: activeMovement };
    }
    const currentChange = (latest.close - activeMovement.startPrice) / activeMovement.startPrice * 100;
    const oppositeChange = activeMovement.direction === "UP" ? -currentChange : currentChange;
    const reversalThreshold = Math.max(
      BTC_ABNORMAL_MOVE_CONFIG.reversal.minPercent,
      initialAtr * BTC_ABNORMAL_MOVE_CONFIG.reversal.atrMultiplier
    );
    const lastBarChange = (latest.close - previous.close) / previous.close * 100;
    const oppositeBar = activeMovement.direction === "UP" ? -lastBarChange : lastBarChange;
    if (oppositeChange >= reversalThreshold || oppositeBar >= reversalThreshold) {
      return {
        action: "REVERSED",
        movement: activeMovement,
        changePercent: currentChange,
        currentPrice: latest.close,
        windowMinutes: 5,
        timestamp: latest.time + 300_000
      };
    }

    if (activeMovement.stage < 2) {
      const bars15 = aggregateCandles(data, 15);
      const last15 = bars15.at(-1);
      const atr15 = atrPercent(bars15.slice(0, -1), 14);
      if (last15 && atr15 !== null && last15.endTime - activeMovement.startedAt >= 15 * 60_000) {
        const change15 = (last15.close - activeMovement.startPrice) / activeMovement.startPrice * 100;
        const candleContinues = activeMovement.direction === "UP" ? last15.close > last15.open : last15.close < last15.open;
        if (directionOf(change15) === activeMovement.direction && candleContinues &&
            meetsMove(change15, atr15, BTC_ABNORMAL_MOVE_CONFIG.confirmed)) {
          return {
            action: "CONFIRMED", movement: activeMovement, changePercent: change15,
            currentPrice: last15.close, windowMinutes: 15, timestamp: last15.endTime
          };
        }
      }
    }

    if (activeMovement.stage >= 2 && activeMovement.stage < 3) {
      const bars60 = aggregateCandles(data, 60);
      const last60 = bars60.at(-1);
      const atr60 = atrPercent(bars60.slice(0, -1), 14);
      if (last60 && atr60 !== null && last60.endTime - activeMovement.startedAt >= 60 * 60_000) {
        const change60 = (last60.close - activeMovement.startPrice) / activeMovement.startPrice * 100;
        const candleContinues = activeMovement.direction === "UP" ? last60.close > last60.open : last60.close < last60.open;
        if (directionOf(change60) === activeMovement.direction && candleContinues &&
            meetsMove(change60, atr60, BTC_ABNORMAL_MOVE_CONFIG.critical)) {
          return {
            action: "CRITICAL", movement: activeMovement, changePercent: change60,
            currentPrice: last60.close, windowMinutes: 60, timestamp: last60.endTime
          };
        }
      }
    }
    return { action: "NONE", reason: "movement_active", movement: activeMovement };
  }

  const oneBarChange = (latest.close - previous.close) / previous.close * 100;
  if (!meetsMove(oneBarChange, initialAtr, BTC_ABNORMAL_MOVE_CONFIG.initial)) {
    return { action: "NONE", reason: "normal_volatility" };
  }
  return {
    action: "INITIAL",
    movement: {
      id: "BTC-" + (latest.time + 300_000) + "-" + directionOf(oneBarChange),
      direction: directionOf(oneBarChange),
      startPrice: latest.close,
      startedAt: latest.time + 300_000,
      stage: 1
    },
    changePercent: oneBarChange,
    currentPrice: latest.close,
    windowMinutes: 5,
    timestamp: latest.time + 300_000
  };
}

export function formatBitcoinAbnormalMovementAlert(event) {
  const up = event.action === "REVERSED" ? event.changePercent > 0 : event.movement.direction === "UP";
  const arrow = up ? "▲" : "▼";
  const direction = up ? "صعودی" : "نزولی";
  const pct = (event.changePercent > 0 ? "+" : "") + event.changePercent.toFixed(2) + "%";
  const stage = event.action === "INITIAL" ? "هشدار اولیه" :
    event.action === "CONFIRMED" ? "حرکت تأییدشده" :
    event.action === "CRITICAL" ? "هشدار بحرانی" : "تغییر وضعیت";
  const title = event.action === "REVERSED" ? "جهت حرکت تغییر کرده؛ هشدار قبلی دیگر معتبر نیست" :
    event.action === "INITIAL" ? "حرکت غیرعادی " + direction + " بیت‌کوین شناسایی شد" :
    event.action === "CONFIRMED" ? "حرکت " + direction + " بیت‌کوین ادامه یافته و تأیید شد" :
    event.action === "CRITICAL" ? "حرکت شدید " + direction + " بیت‌کوین تأیید شد" :
    "هشدار قبلی بیت‌کوین دیگر معتبر نیست";
  const windowLabel = event.windowMinutes === 60 ? "۱ ساعت" : event.windowMinutes + " دقیقه";
  const lines = [
    "🟠 <b>TRADEYAR | BITCOIN</b>",
    "<b>" + stage + "</b>",
    "",
    "<b>" + title + "</b>",
    "<b>" + arrow + " " + pct + "</b>",
    "بازه بررسی: <b>" + windowLabel + "</b>",
    "قیمت فعلی: <b>" + formatPrice(event.currentPrice) + " USDT</b>",
    ""
  ];
  if (event.action === "INITIAL") {
    lines.push("وضعیت: حرکت غیرعادی شناسایی شده، اما هنوز تأیید نشده است.");
    lines.push("اقدام: معاملات باز و میزان ریسک را زیر نظر بگیرید.");
  } else if (event.action === "CONFIRMED") {
    lines.push("وضعیت: حرکت اولیه ادامه یافته و در بازه ۱۵ دقیقه تأیید شده است.");
    lines.push("اقدام: ریسک معاملات باز را مجدداً ارزیابی کنید.");
  } else if (event.action === "CRITICAL") {
    lines.push("وضعیت: حرکت شدید در بازه یک‌ساعته تأیید شده است.");
    lines.push("اقدام: مدیریت ریسک معاملات باز را در اولویت قرار دهید.");
  } else if (event.action === "REVERSED") {
    lines.push("وضعیت: حرکت قبلی متوقف شده و جهت قیمت نسبت به شروع آن معکوس شده است.");
    lines.push("توجه: هشدار قبلی را مبنای وضعیت فعلی بازار قرار ندهید. حرکت جدید هنوز نیازمند تأیید است.");
  }
  lines.push("", "این پیام فقط هشدار مدیریت ریسک است و سیگنال ورود به معامله نیست.");
  return lines.join("\n");
}
