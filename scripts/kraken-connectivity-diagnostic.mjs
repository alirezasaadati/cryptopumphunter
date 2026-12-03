import dns from "node:dns/promises";

const probes = [
  ["futures-tickers", "https://futures.kraken.com/derivatives/api/v3/tickers"],
  ["futures-instruments", "https://futures.kraken.com/derivatives/api/v3/instruments"],
  ["futures-btc-ticker", "https://futures.kraken.com/derivatives/api/v3/tickers/PF_BTCUSD"],
  ["charts-btc-1h", "https://futures.kraken.com/api/charts/v1/trade/PF_BTCUSD/1h?count=3"],
  ["demo-tickers-control", "https://demo-futures.kraken.com/derivatives/api/v3/tickers"]
];

for (const host of ["futures.kraken.com", "demo-futures.kraken.com"]) {
  try {
    const records = await dns.lookup(host, { all: true });
    console.log(JSON.stringify({ type: "dns", host, records }));
  } catch (error) {
    console.log(JSON.stringify({ type: "dns", host, error: String(error?.message || error) }));
  }
}

for (const [name, url] of probes) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "CryptoPumpHunter-Kraken-Diagnostic/1.0" },
      signal: AbortSignal.timeout(15000)
    });
    const body = await response.text();
    console.log(JSON.stringify({
      type: "http", name, status: response.status, durationMs: Date.now() - started,
      server: response.headers.get("server"),
      cfRay: response.headers.get("cf-ray"),
      contentType: response.headers.get("content-type"),
      body: body.slice(0, 500)
    }));
  } catch (error) {
    console.log(JSON.stringify({
      type: "network-error", name, durationMs: Date.now() - started,
      error: String(error?.message || error),
      cause: String(error?.cause?.message || error?.cause || "")
    }));
  }
}
