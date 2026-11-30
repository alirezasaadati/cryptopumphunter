// Central direction allowlist for all signal creation and delivery paths.
// SHORT-only mode blocks LONG candidates before registration, archive, and delivery.
// The existing SHORT strategy, scoring, risk, and entry filters remain unchanged.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
