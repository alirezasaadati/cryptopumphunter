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

export function displayedSignalStop(signal) {
  const stop = Number(signal?.stop);
  if (!Number.isFinite(stop)) return signal?.stop;
  // Display-only: adjust the original stop by 2% in the signal direction.
  const factor = signal?.side === "SHORT" ? 1.02 : signal?.side === "LONG" ? 0.98 : 1;
  return Number((stop * factor).toPrecision(15));
}

export function displayedSignalTarget(signal, target) {
  // Targets are displayed exactly as produced by the original signal engine.
  return target;
}

export function displayedSignalEntry(signal) {
  const entry = Number(signal?.entry);
  if (!Number.isFinite(entry)) return signal?.entry;
  const factor = signal?.side === "SHORT" ? 1.02 : signal?.side === "LONG" ? 0.98 : 1;
  return Number((entry * factor).toPrecision(15));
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
  const targetRs = signal?.strategyId === "market_structure" ? ["1.5R", "2R", "2.5R"] : ["1R", "1.2R", "1.5R"];
  const lines = [
    "⚪ <b>سیگنال معتبر</b>", "", `⭐ امتیاز سیگنال: <b>${score}/100</b>`, "",
    `نماد: <b>${symbol}</b>`, "", `جهت معامله: ${direction}`, "",
    `نقطه ورود ۱ (خام): <b>${formatSignalPrice(signal?.entry)}</b>`, "",
    `نقطه ورود ۲ (بهینه‌شده): <b>${formatSignalPrice(displayedSignalEntry(signal))}</b>`, "",
    `🎯 تارگت اول (${targetRs[0]}): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target1))}</b>`, "",
    `🎯 تارگت دوم (${targetRs[1]}): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target2))}</b>`, "",
    `🎯 تارگت سوم (${targetRs[2]}): <b>${formatSignalPrice(displayedSignalTarget(signal, signal?.target3))}</b>`, "",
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

  // Round display-only values to 12 significant digits to suppress IEEE-754
  // floating-point tails while retaining ample precision for low-priced tokens.
  // This changes formatting only; the underlying signal and 2% adjustments stay intact.
  const displayPrice = Number(price.toPrecision(12));
  const expanded = expandPriceExponent(String(displayPrice));
  const negative = expanded.startsWith("-");
  const unsigned = negative ? expanded.slice(1) : expanded;
  const [wholePart, fractionPart = ""] = unsigned.split(".");
  const fraction = fractionPart.replace(/0+$/, "");
  const whole = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (negative ? "-" : "") + whole + (fraction ? "." + fraction : "");
}

export { ALERT_TTL_SECONDS, formatSignalPrice as formatSignalDisplayPrice };
