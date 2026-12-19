// scripts/fixtures/lookahead-scenario.mjs
//
// Fixture specifically constructed to exercise the look-ahead bias in
// `structureStrategy`'s stop selection (bestSwing).
//
// Mechanism (PIVOT_RIGHT = 2):
//   - 1H series has 48 candles (indices 0..47).
//   - Low pivot at index 42 (price 99.5). Confirm index = 44.
//   - Low pivot at index 45 (price 100.5). Confirm index = 47.
//   - Breakout (close above 101.5) at index 46.
//
// At the moment the breakout candle (46) closes:
//   - `findSwings(oneHour.slice(0, 46))` has 46 elements, max pivot index 43.
//     -> pivot 45 is NOT yet confirmed. (confirmIndex 47 > 46)
//     -> pivot 42 IS confirmed. (confirmIndex 44 <= 46)
//   - `bestSwing(findSwings(oneHour), "LONG", 46)` uses the FULL series and
//     picks the latest low with index < 46: pivot 45 (100.5). This is the
//     look-ahead: a pivot created by data not yet available at decision time.
//
// After the fix (confirmedSwingsAt(swingIndex, 46)):
//   -> pivot 45 excluded (confirmIndex 47 > 46)
//   -> pivot 42 (99.5) selected instead
//   -> stop moves from ~100.43 to ~99.43. Difference ~1.0 (characterizable).
//
// Structure preserved:
//   - High pivots: 10 (101.0), 20 (100.8), 30 (101.2), 39 (101.5)
//   - Low pivots:  15 (99.0), 25 (99.2), 35 (99.4), 42 (99.5), 45 (100.5)
//   - Last 3 highs: [20, 30, 39] -> HH (101.5 > 101.2) ✓
//   - Last 3 lows:  [35, 42, 45] -> HL (100.5 > 99.5) ✓
//   -> 1H structure = BULLISH, so directionalRejection passes the LONG.

import { structuralCandles, flatCandles, triggerCandles } from "./scenarios.mjs";

export function structureLookaheadCandles() {
  const data = structuralCandles(); // 40 candles, pivots 10/15/20/25/30/35

  // 40..41: mild pullback before forming 42's low
  data.push({
    time: 40 * 3600000,
    open: 100.9, high: 101.1, low: 100.6, close: 100.8,
    volume: 100
  });
  data.push({
    time: 41 * 3600000,
    open: 100.8, high: 101.0, low: 100.4, close: 100.6,
    volume: 100
  });

  // 42: swing low at 99.5. Confirm index = 42 + 2 = 44.
  //     Before lows (40,41) = 100.6, 100.4 -> 99.5 is lower ✓
  //     After lows (43,44) = 100.6, 100.7 -> 99.5 is lower ✓
  data.push({
    time: 42 * 3600000,
    open: 100.5, high: 100.6, low: 99.5, close: 100.6,
    volume: 100
  });

  // 43: recovery, low above 45's eventual low (100.5)
  data.push({
    time: 43 * 3600000,
    open: 100.6, high: 100.9, low: 100.6, close: 100.8,
    volume: 100
  });

  // 44: continuation, low above 100.5
  data.push({
    time: 44 * 3600000,
    open: 100.8, high: 100.9, low: 100.7, close: 100.8,
    volume: 100
  });

  // 45: swing low at 100.5. Confirm index = 45 + 2 = 47.
  //     Before lows (43,44) = 100.6, 100.7 -> 100.5 is lower ✓
  //     After lows (46,47) = 100.7, 101.5 -> 100.5 is lower-or-equal ✓
  //     At breakout (46), pivot 45 is NOT confirmed (47 > 46).
  data.push({
    time: 45 * 3600000,
    open: 100.8, high: 100.8, low: 100.5, close: 100.7,
    volume: 100
  });

  // 46: breakout. previous.close (45.close = 100.7) <= level (101.5) ✓
  //     current.close (101.7) > level (101.5) ✓
  data.push({
    time: 46 * 3600000,
    open: 100.7, high: 101.9, low: 100.7, close: 101.7,
    volume: 100
  });

  // 47: confirms pivot 45 (low 101.5 >= 100.5)
  data.push({
    time: 47 * 3600000,
    open: 101.7, high: 102.0, low: 101.5, close: 101.8,
    volume: 100
  });

  return data;
}

// Full analyzePriceAction input.
// The 15m trigger candle (open 101.5, close 101.8) does NOT retest level
// 101.5 within tolerance, so breakout_retest also fires but with its own
// stop. Only the market_structure signal's stop is asserted in the
// characterization test.
export const LOOKAHEAD_FIXTURE = Object.freeze({
  symbol: "PF_TESTUSD",
  oneHour: structureLookaheadCandles(),
  fourHour: flatCandles(40, 100, 14400000),
  fifteenMin: triggerCandles({
    open: 101.5,
    high: 102.0,
    low: 101.5,
    close: 101.8
  }),
  livePrice: 101.8
});
