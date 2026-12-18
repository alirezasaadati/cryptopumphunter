// Temporary safety gate: suppress all LONG signal issuance until the Long setup is repaired.
// SHORT signals remain eligible; Gold HTF is SHORT-only already.
export function isAllowedSignalDirection(signal) {
  return signal?.side === "SHORT";
}

export function filterAllowedSignals(signals) {
  return Array.isArray(signals) ? signals.filter(isAllowedSignalDirection) : [];
}
