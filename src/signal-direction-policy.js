// Global direction policy: LONG signals are disabled across every signal engine.
// Price Action and Gold HTF may publish SHORT signals only.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
