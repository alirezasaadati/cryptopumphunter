import { writeFile } from "node:fs/promises";
import { fetchSymbolHistory } from "./fetch-predictive-history.mjs";

const days = 730;
const symbol = "PF_XBTUSD";
const history = await fetchSymbolHistory(symbol, { days });
await writeFile("/tmp/btc-kraken-history.json", JSON.stringify({
  metadata: { source: "Kraken Futures Charts API", symbol, daysRequested: days, interval: "5m", bars: history.bars5m.length, firstTime: history.firstTime, lastTime: history.lastTime },
  datasets: [{ symbol, bars5m: history.bars5m }]
}, null, 2) + "\n");
console.log(JSON.stringify({ symbol, days, bars: history.bars5m.length, firstTime: history.firstTime, lastTime: history.lastTime }));
