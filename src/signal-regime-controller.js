export const SIGNAL_REGIME_STATE_KEY = "signal-regime:state:v1";

export function signalSideFromMovement(direction) {
  if (direction === "UP") return "LONG";
  if (direction === "DOWN") return "SHORT";
  return null;
}

export function trendForSignalSide(side) {
  if (side === "LONG") return "BULLISH";
  if (side === "SHORT") return "BEARISH";
  return null;
}

export function createInitialSignalRegime(hourlyTrend, now = Date.now()) {
  const activeSide = hourlyTrend === "BULLISH" ? "LONG" :
    hourlyTrend === "BEARISH" ? "SHORT" : null;
  return {
    version: 1,
    phase: activeSide ? "ACTIVE" : "AWAITING_BASELINE",
    activeSide,
    updatedAt: now
  };
}

export function beginSignalRegimeTransition(regime, movement, now = Date.now()) {
  if (!regime || regime.phase !== "ACTIVE" || !["LONG", "SHORT"].includes(regime.activeSide)) return regime;
  const targetSide = signalSideFromMovement(movement?.direction);
  if (!targetSide || targetSide === regime.activeSide) return regime;
  return {
    version: 1,
    phase: "AWAITING_15M",
    activeSide: regime.activeSide,
    previousSide: regime.activeSide,
    targetSide,
    movementId: movement?.id || null,
    startedAt: Number(movement?.startedAt) || now,
    updatedAt: now
  };
}

export function resolveFifteenMinuteTransition(regime, event, now = Date.now()) {
  if (!regime || regime.phase !== "AWAITING_15M") return regime;
  if (event?.action === "NO_CONFIRMATION" || event?.action === "EXPIRE") {
    return {
      version: 1, phase: "ACTIVE", activeSide: regime.previousSide,
      updatedAt: now, lastTransitionResult: "REJECTED"
    };
  }
  if (event?.action === "CONFIRMED") {
    return {
      ...regime,
      phase: "AWAITING_1H",
      confirmedAt: Number(event.timestamp) || now,
      updatedAt: now
    };
  }
  return regime;
}

export function confirmHourlySignalRegime(regime, hourlyTrend, latestClosedHour, now = Date.now()) {
  if (!regime || regime.phase !== "AWAITING_1H") return regime;
  const hourMs = 60 * 60_000;
  const candleStart = Number(latestClosedHour?.time);
  const candleEnd = candleStart + hourMs;
  if (!Number.isFinite(candleStart) || candleStart < Number(regime.confirmedAt) ||
      candleEnd > now || now - candleEnd > 2 * hourMs) return regime;
  if (hourlyTrend !== trendForSignalSide(regime.targetSide)) return regime;
  return {
    version: 1,
    phase: "ACTIVE",
    activeSide: regime.targetSide,
    updatedAt: now,
    lastTransitionResult: "CONFIRMED",
    previousSide: regime.previousSide,
    confirmedAt: regime.confirmedAt
  };
}

export function isSignalRegimePaused(regime) {
  return !regime || regime.phase !== "ACTIVE" || !["LONG", "SHORT"].includes(regime.activeSide);
}
