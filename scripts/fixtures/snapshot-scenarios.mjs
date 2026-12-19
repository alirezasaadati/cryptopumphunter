import {
  structuralCandles,
  triggerCandles,
  fourHour,
  mirrorCandles
} from "./scenarios.mjs";

export const SNAPSHOT_SCENARIOS = {
  // Original test #4
  market_structure_long: {
    symbol: "PF_TESTUSD",
    oneHour: structuralCandles(),
    fourHour,
    fifteenMin: triggerCandles({
      open: 101.1,
      high: 101.6,
      low: 101,
      close: 101.4
    }).map(c => ({ ...c, time: c.time + 40 * 3600000 })),
    livePrice: 101.4
  },

  // Original test #11
  market_structure_short: {
    symbol: "PF_TESTUSD",
    oneHour: mirrorCandles(structuralCandles()),
    fourHour,
    fifteenMin: mirrorCandles(
      triggerCandles({
        open: 101.1,
        high: 101.6,
        low: 101,
        close: 101.4
      })
    ),
    livePrice: 98.6
  },

  // Original test #5
  support_rejection_long: {
    symbol: "PF_TESTUSD",
    oneHour: structuralCandles(),
    fourHour,
    fifteenMin: triggerCandles({
      open: 99.8,
      high: 100.05,
      low: 99.4,
      close: 99.9
    }),
    livePrice: 99.9
  },

  // Original test #12
  resistance_rejection_short: {
    symbol: "PF_TESTUSD",
    oneHour: mirrorCandles(structuralCandles()),
    fourHour,
    fifteenMin: mirrorCandles(
      triggerCandles({
        open: 99.8,
        high: 100.05,
        low: 99.4,
        close: 99.9
      })
    ),
    livePrice: 100.1
  },

  // Original test #7
  candlestick_long: {
    symbol: "PF_TESTUSD",
    oneHour: structuralCandles(),
    fourHour,
    fifteenMin: triggerCandles({
      open: 99.8,
      high: 100,
      low: 99.4,
      close: 99.9
    }),
    livePrice: 99.9
  }
};
