import dns from "node:dns/promises";

const base = "https://futures.kraken.com/derivatives/api/v3";
const vipBase = "https://colo-london.vip.futures.kraken.com/derivatives/api/v3";
const chartBase = "https://futures.kraken.com/api/charts/v1";

async function probe(name, url, summarize = body => body.slice(0, 400)) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "CryptoPumpHunter-Kraken-Diagnostic/1.0" },
      signal: AbortSignal.timeout(15000)
    });
    const body = await response.text();
    let data = null;
    try { data = JSON.parse(body); } catch {}
    console.log(JSON.stringify({
      type: "http", name, status: response.status, durationMs: Date.now() - started,
      server: response.headers.get("server"), cfRay: response.headers.get("cf-ray"),
      contentType: response.headers.get("content-type"),
      summary: summarize(body, data)
    }));
    return { response, body, data };
  } catch (error) {
    console.log(JSON.stringify({ type: "network-error", name, durationMs: Date.now() - started,
      error: String(error?.message || error), cause: String(error?.cause?.message || error?.cause || "") }));
    return null;
  }
}

for (const host of ["futures.kraken.com"]) {
  try { console.log(JSON.stringify({ type: "dns", host, records: await dns.lookup(host, { all: true }) })); }
  catch (error) { console.log(JSON.stringify({ type: "dns", host, error: String(error?.message || error) })); }
}

const bulk = await probe("vip-bulk-tickers", vipBase + "/tickers", (body, data) => ({ result: data?.result, tickerCount: data?.tickers?.length, sample: data?.tickers?.slice(0, 2) }));
await probe("bulk-tickers", base + "/tickers", (body, data) => ({
  result: data?.result, tickerCount: data?.tickers?.length,
  samplePerpetuals: data?.tickers?.filter(t => t.tag === "perpetual" && /^(PI|PF)_/.test(t.symbol || "")).slice(0, 5)
}));
const instruments = await probe("instruments", base + "/instruments", (body, data) => ({
  result: data?.result, instrumentCount: data?.instruments?.length,
  samplePerpetuals: data?.instruments?.filter(t => /^(PI|PF)_/.test(t.symbol || "")).slice(0, 5)
}));

let symbol = "PF_XBTUSD";
if (instruments?.data?.instruments) {
  const candidate = instruments.data.instruments.find(x => x.symbol === symbol && x.tradeable);
  if (!candidate) symbol = instruments.data.instruments.find(x => x.tradeable && /^(PI|PF)_[A-Z0-9]+USD$/.test(x.symbol || ""))?.symbol || symbol;
}
await probe("vip-instruments", vipBase + "/instruments", (body, data) => ({ result: data?.result, instrumentCount: data?.instruments?.length }));
await probe("vip-ticker-filter-query", vipBase + "/tickers?symbol=" + encodeURIComponent(symbol), (body, data) => ({ result: data?.result, tickerCount: data?.tickers?.length, ticker: data?.tickers?.[0] }));
await probe("ticker-filter-query", base + "/tickers?symbol=" + encodeURIComponent(symbol), (body, data) => ({
  result: data?.result, tickerCount: data?.tickers?.length, ticker: data?.tickers?.[0]
}));
await probe("ticker-path-form", base + "/tickers/" + encodeURIComponent(symbol), (body, data) => data);
const chart = await probe("one-hour-chart-300", chartBase + "/trade/" + encodeURIComponent(symbol) + "/1h?count=300", (body, data) => ({
  candleCount: data?.candles?.length, moreCandles: data?.more_candles,
  first: data?.candles?.[0], latest: data?.candles?.at(-1)
}));
if (chart?.data?.candles) {
  const now = Date.now();
  const closed = chart.data.candles.filter(c => {
    const t = Number(c.time) < 1e12 ? Number(c.time) * 1000 : Number(c.time);
    return Number.isFinite(t) && t + 3600000 <= now;
  });
  console.log(JSON.stringify({ type: "candle-validation", symbol, returned: chart.data.candles.length, closed: closed.length }));
}
