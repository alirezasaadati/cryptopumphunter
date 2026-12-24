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

// Select a rotating window from the top-ranked vetted crypto pool. The caller
// supplies a deterministic slot (the five-minute cron slot), so no KV/DO cursor
// writes are needed and overlapping scans remain protected by the existing lock.
export function selectRotatingPriceActionTickers(universe, {
  poolLimit = 100,
  scanLimit = 25,
  slot = 0
} = {}) {
  if (!Array.isArray(universe) ||
      !Number.isInteger(poolLimit) || poolLimit <= 0 ||
      !Number.isInteger(scanLimit) || scanLimit <= 0 ||
      !Number.isInteger(slot) || slot < 0) return { pool: [], selected: [], slot: 0, windowCount: 0 };

  const pool = selectValidPriceActionTickers(universe, poolLimit);
  if (!pool.length) return { pool, selected: [], slot: 0, windowCount: 0 };

  const windowCount = Math.ceil(pool.length / scanLimit);
  const normalizedSlot = slot % windowCount;
  const start = normalizedSlot * scanLimit;
  return {
    pool,
    selected: pool.slice(start, start + scanLimit),
    slot: normalizedSlot,
    windowCount
  };
}
