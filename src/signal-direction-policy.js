// Signal direction is selected by the persisted market regime.
// Keep SHORT as the safe default for legacy callers that do not pass a regime.
export function isAllowedSignalDirection(signal, allowedSide = "SHORT") {
  return (allowedSide === "LONG" || allowedSide === "SHORT") && signal?.side === allowedSide;
}

export function filterAllowedSignals(signals, allowedSide = "SHORT") {
  return Array.isArray(signals) ? signals.filter(signal => isAllowedSignalDirection(signal, allowedSide)) : [];
}
