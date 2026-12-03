const SNAPSHOT_URL = "https://raw.githubusercontent.com/alirezasaadati/cryptopumphunter/market-data-snapshot/kraken-futures-1h.json";
const MAX_AGE_MS = 12 * 60 * 1000;

export function validateKrakenMarketSnapshot(snapshot, now = Date.now()) {
  if (!snapshot || snapshot.schemaVersion !== 1 ||
      !Array.isArray(snapshot.tickers) ||
      !snapshot.candles || typeof snapshot.candles !== "object" || Array.isArray(snapshot.candles)) {
    throw new Error("GitHub Actions Kraken market-data snapshot has an invalid schema.");
  }
  const generatedAt = Date.parse(snapshot.generatedAt || "");
  if (!Number.isFinite(generatedAt) || generatedAt > now + 60_000 || now - generatedAt > MAX_AGE_MS) {
    throw new Error("GitHub Actions Kraken market-data snapshot is stale or has an invalid timestamp.");
  }
  if (!snapshot.tickers.length) {
    throw new Error("GitHub Actions Kraken market-data snapshot contains no eligible Futures contracts.");
  }
  for (const ticker of snapshot.tickers) {
    const symbol = String(ticker?.symbol || "").toUpperCase();
    const candles = snapshot.candles[symbol];
    if (!/^(PI|PF)_[A-Z0-9]+USD$/.test(symbol) || !Array.isArray(candles) || candles.length < 200) {
      throw new Error("GitHub Actions snapshot is missing at least 200 closed 1h candles for " + (symbol || "an unknown contract") + ".");
    }
  }
  return snapshot;
}

export async function fetchKrakenMarketSnapshot({
  fetchImpl = fetch,
  now = Date.now(),
  url = SNAPSHOT_URL
} = {}) {
  const response = await fetchImpl(url + (url.includes("?") ? "&" : "?") + "v=" + now, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    cache: "no-store",
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) throw new Error("GitHub Actions market-data snapshot HTTP " + response.status + ".");
  let snapshot;
  try {
    snapshot = await response.json();
  } catch {
    throw new Error("GitHub Actions market-data snapshot is not valid JSON.");
  }
  return validateKrakenMarketSnapshot(snapshot, now);
}

export function getSnapshotCandles(snapshot, symbol) {
  return snapshot?.candles?.[String(symbol || "").toUpperCase()] || [];
}
