// Price Action supports both LONG and SHORT; engine-level checks validate each setup.
// Gold HTF direction is independently restricted to SHORT by its own signal builder.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "LONG" || signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
