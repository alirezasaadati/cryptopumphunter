const PRICE_ACTION_STRATEGY_IDS = new Set(["market_structure", "sr_rejection", "breakout_retest", "candlestick"]);
const PRICE_ACTION_COOLDOWN_MS = 7 * 60 * 60 * 1000;

function isPriceActionSignal(signal) {
  const strategyId = String(signal?.strategyId || "").trim().toLowerCase().replace(/^price-action-/, "");
  return PRICE_ACTION_STRATEGY_IDS.has(strategyId);
}

function timestampOf(value) {
  if (value === null || value === undefined || value === "") return NaN;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric;
  return Date.parse(value);
}

export function isPriceActionCooldownActive(signal, records, now = Date.now()) {
  if (!isPriceActionSignal(signal)) return false;
  const symbol = String(signal?.symbol || "").trim().toUpperCase();
  const side = String(signal?.side || "").trim().toUpperCase();
  if (!symbol || !["LONG", "SHORT"].includes(side)) return false;
  const latestIssuedAt = (Array.isArray(records) ? records : []).reduce((latest, record) => {
    if (!isPriceActionSignal(record) ||
        String(record?.symbol || "").trim().toUpperCase() !== symbol ||
        String(record?.side || "").trim().toUpperCase() !== side) return latest;
    const createdAt = timestampOf(record?.createdAt);
    return Number.isFinite(createdAt) ? Math.max(latest, createdAt) : latest;
  }, 0);
  return latestIssuedAt > 0 && now - latestIssuedAt < PRICE_ACTION_COOLDOWN_MS;
}
