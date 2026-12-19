const ALERT_TTL_SECONDS = 7 * 24 * 60 * 60;

export function futuresSignalFingerprint(signal) {
  if (!signal || typeof signal !== "object") return null;
  const symbol = String(signal.symbol || "").trim().toUpperCase();
  const side = String(signal.side || "").trim().toUpperCase();
  const strategy = String(signal.strategyId || signal.strategyName || "lbank-futures-engine").trim().toLowerCase();
  const rawTime = signal.candleTime ?? signal.setupTime;
  const numericTime = Number(rawTime);
  const time = rawTime instanceof Date ? rawTime.getTime()
    : rawTime !== null && rawTime !== "" && Number.isFinite(numericTime)
      ? (numericTime < 1e12 ? numericTime * 1000 : numericTime)
      : new Date(rawTime).getTime();
  if (!symbol || !["LONG", "SHORT"].includes(side) || !strategy || !Number.isFinite(time)) return null;
  return [symbol, side, strategy, time].join("|");
}

export function selectUnnotifiedFuturesSignals(signals, seenFingerprints = new Set()) {
  const unique = new Map();
  for (const signal of Array.isArray(signals) ? signals : []) {
    const fingerprint = futuresSignalFingerprint(signal);
    if (fingerprint && !seenFingerprints.has(fingerprint)) unique.set(fingerprint, signal);
  }
  return [...unique.entries()].map(([fingerprint, signal]) => ({ fingerprint, signal }));
}

export function futuresAlertStorageKey(chatId, fingerprint) {
  return `futures-alert:v1:${String(chatId)}:${encodeURIComponent(fingerprint)}`;
}

export function displayEntryPrice(value, side) {
  const price = Number(value);
  if (!Number.isFinite(price)) return NaN;
  if (side === "LONG") return price * 1.02;
  if (side === "SHORT") return price;
  return NaN;
}

const PRICE_ACTION_STRATEGY_IDS = new Set([
  "market_structure", "sr_rejection", "breakout_retest", "candlestick"
]);

export function displayedSignalStop(signal) {
  const stop = Number(signal?.stop);
  if (!Number.isFinite(stop)) return signal?.stop;
  // Global display-only rule: every published signal shows its stop 2% above
  // the actual stop. Never mutate signal.stop or any execution/risk values.
  return Number((stop * 1.02).toPrecision(15));
}

export function displayedSignalTarget(signal, target) {
  const price = Number(target);
  if (!Number.isFinite(price)) return target;
  const strategyId = String(signal?.strategyId || "").trim().toLowerCase();
  const strategyType = strategyId.startsWith("price-action-")
    ? strategyId.slice("price-action-".length)
    : strategyId;
  const isPriceAction = PRICE_ACTION_STRATEGY_IDS.has(strategyType);
  // LONG entries are displayed 2% above the engine entry. Shift every TP by
  // the same factor so the displayed reward levels stay above the displayed entry.
  if (isPriceAction && signal?.side === "LONG") {
    return Number((price * 1.02).toPrecision(15));
  }
  return target;
}

export function displayedSignalEntry(signal) {
  const entry = Number(signal?.entry);
  if (!Number.isFinite(entry)) return signal?.entry;
  const strategyId = String(signal?.strategyId || "").trim().toLowerCase();
  const strategyType = strategyId.startsWith("price-action-")
    ? strategyId.slice("price-action-".length)
    : strategyId;
  const isPriceAction = PRICE_ACTION_STRATEGY_IDS.has(strategyType);
  if (!isPriceAction) return signal?.entry;
  if (signal?.side === "LONG") return entry * 1.02;
  if (signal?.side === "SHORT") return signal?.entry;
  return signal?.entry;
}

export function formatFuturesSignalAlert(signal, index = 1) {
  const symbol = escapeTelegramHtml(formatFuturesSymbol(signal?.symbol));
  const isLong = signal?.side === "LONG";
  const direction = isLong ? "🟢 لانگ / Long" : "🔴 شورت / Short";
  if (signal?.strategyId === "kst-ema200-1h") {
    const candleTime = Number(signal.candleTime);
    const timeLabel = Number.isFinite(candleTime) ? new Date(candleTime).toISOString() : "—";
    return [
      "📡 <b>سیگنال KST + EMA200</b>",
      "",
      `نماد: <b>${symbol}</b>`,
      "",
      `جهت: ${direction}`,
      "",
      `تایم‌فریم: <b>1H</b>`,
      "",
      `قیمت بسته‌شدن کندل: <b>${formatSignalPrice(signal?.entry)}</b>`,
      "",
      `EMA200: <b>${formatSignalPrice(signal?.ema200)}</b>`,
      "",
      `حد ضرر: <b>${formatSignalPrice(displayedSignalStop(signal))}</b>`,
      "",
      `تارگت: <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target1))}</b>`,
      "",
      `زمان کندل سیگنال: <b>${timeLabel}</b>`,
      "",
      "شرط: کراس KST با تأیید جهت EMA200",
      "",
      "ℹ️ فقط هشدار سیگنال؛ هیچ سفارشی در صرافی ثبت نمی‌شود."
    ].join("\n");
  }
  const score = Number.isFinite(Number(signal?.score)) ? Math.round(Number(signal.score)) : "—";
  const lines = [
    "⚪ <b>سیگنال معتبر</b>", "", `⭐ امتیاز سیگنال: <b>${score}/100</b>`, "",
    `نماد: <b>${symbol}</b>`, "", `جهت معامله: ${direction}`, "",
    `قیمت ورود: <b>${formatSignalPrice(displayedSignalEntry(signal))}</b>`, "",
    `🎯 تارگت اول (1.5R): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target1))}</b>`, "",
    `🎯 تارگت دوم (2.5R): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target2))}</b>`, "",
    `🎯 تارگت سوم (3.5R): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target3))}</b>`, "",
    `⛔ حد ضرر: <b>${formatSignalPrice(displayedSignalStop(signal))}</b>`
  ];
  return lines.join("\n");
}
function formatFuturesSymbol(symbol) {
  const normalized = String(symbol || "—").trim().toUpperCase()
    .replace(/^PF_/, "")
    .replace(/\.P$/, "")
    .replace(/[-_/]?(?:USDT|USD)$/, "");
  if (normalized === "XBT") return "BTC";
  if (normalized === "NVDX") return "NVDA";
  return normalized;
}

function formatPerpetualLabel(symbol) {
  const base = formatFuturesSymbol(symbol);
  const names = { BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana", XRP: "XRP" };
  return `${names[base] || base} Perpetual`;
}

function escapeTelegramHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function expandPriceExponent(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const [coefficient, exponentText] = text.toLowerCase().split("e");
  const exponent = Number(exponentText);
  const negative = coefficient.startsWith("-");
  const unsigned = negative ? coefficient.slice(1) : coefficient;
  const [whole, fraction = ""] = unsigned.split(".");
  const digits = whole + fraction;
  const decimalPosition = whole.length + exponent;
  let expanded;
  if (decimalPosition <= 0) {
    expanded = "0." + "0".repeat(-decimalPosition) + digits;
  } else if (decimalPosition >= digits.length) {
    expanded = digits + "0".repeat(decimalPosition - digits.length);
  } else {
    expanded = digits.slice(0, decimalPosition) + "." + digits.slice(decimalPosition);
  }
  return (negative ? "-" : "") + expanded;
}

function formatSignalPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price)) return "—";

  const expanded = expandPriceExponent(value);
  const negative = expanded.startsWith("-");
  const unsigned = negative ? expanded.slice(1) : expanded;
  const [wholePart, fractionPart = ""] = unsigned.split(".");
  let fraction = "";

  if (price > 1000) {
    fraction = "";
  } else if (price >= 1) {
    fraction = fractionPart.slice(0, 2).padEnd(2, "0");
  } else if (price >= 0.01) {
    fraction = fractionPart.slice(0, 4).padEnd(4, "0");
  } else {
    // Tiny-priced assets need enough precision to keep distinct levels distinct.
    // Preserve up to 12 meaningful decimal places and remove only trailing zeroes.
    fraction = fractionPart.slice(0, 12).replace(/0+$/, "");
  }

  const whole = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (negative ? "-" : "") + whole + (fraction ? "." + fraction : "");
}

export { ALERT_TTL_SECONDS, formatSignalPrice as formatSignalDisplayPrice };
