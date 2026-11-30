// Central direction allowlist for all signal creation and delivery paths.
// LONG and SHORT signals are both enabled; each direction keeps its own
// existing strategy, scoring, risk, and entry-filter logic unchanged.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "LONG" || signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
