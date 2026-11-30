import { KrakenFuturesPublicAdapter } from "../src/kraken-futures-public-adapter.js";

const api = new KrakenFuturesPublicAdapter();
const universe = await api.getDynamicPerpetualUniverse({ limit: 1 });
if (!universe.length) throw new Error("Kraken returned no eligible perpetual futures tickers");
const symbol = universe[0].symbol;
const page = await api.getPublicExecutionEvents({ tradeable: symbol, sort: "desc", count: 5 });
if (!page.elements.length) throw new Error(`Kraken returned no recent public executions for ${symbol}`);
const normalized = api.normalizePublicExecutionEvents(page.elements);
console.log(JSON.stringify({
  ok: true,
  symbol,
  events: normalized.length,
  sample: normalized.slice(0, 2)
}));
