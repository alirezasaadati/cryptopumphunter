// KST + EMA200 emits either direction after its directional EMA200 check.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "LONG" || signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
