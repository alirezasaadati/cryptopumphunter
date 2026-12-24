// Defensive validation and crypto-only allowlist for the dynamic Price Action scan universe.
import { isCryptoPerpetualSymbol } from "./lbank-futures-market-data.js";
export function selectValidPriceActionTickers(universe, limit = 10) {
  if (!Array.isArray(universe) || !Number.isInteger(limit) || limit <= 0) return [];
  return universe
    .filter(ticker => {
      if (!ticker || typeof ticker !== "object") return false;
      const symbol = String(ticker.symbol || "").trim().toUpperCase();
      return isCryptoPerpetualSymbol(symbol);
    })
    .slice(0, limit);
}
