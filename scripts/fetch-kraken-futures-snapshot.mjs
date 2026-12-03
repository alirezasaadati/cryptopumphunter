import { writeFile } from "node:fs/promises";

const TICKERS_URL = "https://futures.kraken.com/derivatives/api/v3/tickers";
const CHARTS_URL = "https://futures.kraken.com/api/charts/v1";
const MIN_QUOTE_VOLUME = 2_500_000;
const CANDLE_COUNT = 300;
const CONCURRENCY = 4;
const INTERVAL_MS = 60 * 60 * 1000;

async function getJson(url, label) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "CryptoPumpHunter-GitHubActions/1.0" },
        signal: AbortSignal.timeout(20_000)
      });
      const body = await response.text();
      if (!response.ok) throw new Error(label + " HTTP " + response.status + ": " + body.slice(0, 180));
      let data;
      try { data = JSON.parse(body); } catch { throw new Error(label + " returned invalid JSON."); }
      if (data?.result === "error" || (Array.isArray(data?.errors) && data.errors.length)) {
        throw new Error(label + " API error: " + (data.errors || []).join(", "));
      }
      return data;
    } catch (error) {
      lastError = error;
      if (attempt === 4) break;
      await new Promise(resolve => setTimeout(resolve, attempt * 1200));
    }
  }
  throw lastError || new Error(label + " request failed.");
}

function eligibleTicker(t) {
  const symbol = String(t?.symbol || "").toUpperCase();
  return t?.tag === "perpetual" && t?.suspended !== true &&
    /^(PI|PF)_[A-Z0-9]+USD$/.test(symbol) &&
    Number(t.volumeQuote) >= MIN_QUOTE_VOLUME && Number(t.last) > 0;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

async function getClosedOneHourCandles(symbol, now) {
  const url = CHARTS_URL + "/trade/" + encodeURIComponent(symbol) + "/1h?count=" + CANDLE_COUNT;
  const data = await getJson(url, "Kraken Futures " + symbol + " 1h candles");
  if (!Array.isArray(data?.candles)) throw new Error("Invalid candle response for " + symbol + ".");
  const candles = data.candles.map(row => ({
    time: Number(row.time) < 1e12 ? Number(row.time) * 1000 : Number(row.time),
    open: Number(row.open), high: Number(row.high), low: Number(row.low),
    close: Number(row.close), volume: Number(row.volume)
  })).filter(c =>
    Number.isFinite(c.time) && Number.isFinite(c.open) && Number.isFinite(c.high) &&
    Number.isFinite(c.low) && Number.isFinite(c.close) && c.close > 0 &&
    c.high >= c.low && c.low > 0 && Number.isFinite(c.volume) && c.volume >= 0 &&
    c.time + INTERVAL_MS <= now
  ).sort((a, b) => a.time - b.time).slice(-CANDLE_COUNT);
  if (candles.length < 200) throw new Error(symbol + " returned only " + candles.length + " closed 1h candles; at least 200 are required.");
  return candles;
}

const tickerData = await getJson(TICKERS_URL, "Kraken Futures tickers");
if (!Array.isArray(tickerData?.tickers)) throw new Error("Kraken Futures ticker response has an invalid schema.");
const tickers = tickerData.tickers.filter(eligibleTicker)
  .sort((a, b) => Number(b.volumeQuote) - Number(a.volumeQuote))
  .map(t => ({
    symbol: String(t.symbol).toUpperCase(),
    tag: t.tag,
    suspended: false,
    last: Number(t.last),
    quoteVolume: Number(t.volumeQuote),
    volumeQuote: Number(t.volumeQuote),
    priceChangePercent: Number(t.change24h) || 0,
    premium: { lastFundingRate: Number(t.fundingRate) }
  }));
if (!tickers.length) throw new Error("No eligible Kraken Futures perpetual contracts met the volume threshold.");

const now = Date.now();
const pairs = await mapLimit(tickers, CONCURRENCY, async ticker => ({
  symbol: ticker.symbol,
  candles: await getClosedOneHourCandles(ticker.symbol, now)
}));
const candles = Object.fromEntries(pairs.map(item => [item.symbol, item.candles]));
const snapshot = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  source: "Kraken Futures public REST API via GitHub Actions",
  timeframe: "1h",
  candleCount: CANDLE_COUNT,
  tickerCount: tickers.length,
  tickers,
  candles
};
const output = process.env.OUTPUT_PATH || "/tmp/kraken-futures-1h.json";
await writeFile(output, JSON.stringify(snapshot));
console.log(JSON.stringify({
  ok: true, generatedAt: snapshot.generatedAt, eligibleContracts: tickers.length,
  candlesPerContract: Object.fromEntries(pairs.map(p => [p.symbol, p.candles.length])),
  output
}));
