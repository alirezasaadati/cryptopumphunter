// Defensive validation for the dynamic Price Action scan universe.
export function selectValidPriceActionTickers(universe, limit = 10) {
  if (!Array.isArray(universe) || !Number.isInteger(limit) || limit <= 0) return [];
  return universe
    .filter(ticker => {
      if (!ticker || typeof ticker !== "object") return false;
      const symbol = String(ticker.symbol || "").trim().toUpperCase();
      return /^[A-Z0-9]+USDT$/.test(symbol);
    })
    .slice(0, limit);
}
