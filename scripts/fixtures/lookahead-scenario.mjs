// Fixture for characterizing structureStrategy's current stop-pivot look-ahead.

import { structuralCandles, flatCandles, triggerCandles } from "./scenarios.mjs";

export function structureLookaheadCandles() {
  const data = structuralCandles();

  data.push({
    time: 40 * 3600000,
    open: 100.8, high: 101.0, low: 100.5, close: 100.9,
    volume: 100
  });
  data.push({
    time: 41 * 3600000,
    open: 100.9, high: 101.1, low: 100.4, close: 100.8,
    volume: 100
  });
  data.push({
    time: 42 * 3600000,
    open: 100.8, high: 101.0, low: 100.3, close: 100.7,
    volume: 100
  });

  // Candidate swing low at index 43; it is only confirmed by candle 45.
  data.push({
    time: 43 * 3600000,
    open: 100.7, high: 100.9, low: 100.0, close: 100.8,
    volume: 100
  });

  // Breakout at index 44 through the already-confirmed 101.2 swing high.
  data.push({
    time: 44 * 3600000,
    open: 100.9, high: 101.6, low: 100.8, close: 101.5,
    volume: 100
  });

  // Candle 45 confirms the index-43 pivot low.
  data.push({
    time: 45 * 3600000,
    open: 101.5, high: 101.8, low: 101.0, close: 101.6,
    volume: 100
  });

  return data;
}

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
