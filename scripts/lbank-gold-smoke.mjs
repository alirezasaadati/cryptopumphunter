import { fetchGoldShortSignal } from "../src/gold-engine.js";

for (const timeframe of ["2h", "4h"]) {
  const signal = await fetchGoldShortSignal(timeframe);
  console.log(JSON.stringify({
    exchange: "LBank",
    symbol: "XAUTUSDT",
    timeframe,
    marketData: "OK",
    signalFound: Boolean(signal),
    signalId: signal?.id || null
  }));
}
