const base = "https://www.okx.com";
async function get(path) {
  const response = await fetch(base + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const body = await response.json();
  if (body.code !== "0" || !Array.isArray(body.data)) throw new Error(`${path}: OKX ${body.code} ${body.msg}`);
  return body.data;
}
const [instruments, tickers] = await Promise.all([
  get("/api/v5/public/instruments?instType=SWAP"),
  get("/api/v5/market/tickers?instType=SWAP")
]);
const tickerMap = new Map(tickers.map(x => [x.instId, x]));
const report = [];
for (const symbol of ["BTC-USDT-SWAP", "ETH-USDT-SWAP"]) {
  const instrument = instruments.find(x => x.instId === symbol && x.state === "live" && x.settleCcy === "USDT");
  if (!instrument) throw new Error(`Missing live USDT swap instrument: ${symbol}`);
  const ticker = tickerMap.get(symbol);
  if (!ticker) throw new Error(`Missing ticker: ${symbol}`);
  const ts = Number(ticker.ts);
  const ageMs = Date.now() - ts;
  if (!Number.isFinite(ts) || ageMs < -30000 || ageMs > 120000) throw new Error(`Stale ticker ${symbol}: ageMs=${ageMs}`);
  const last = Number(ticker.last);
  const quoteVolume = Number(ticker.volCcy24h) * last;
  if (!(last > 0) || !(quoteVolume > 0)) throw new Error(`Invalid ticker values: ${symbol}`);
  const rows = await get(`/api/v5/market/candles?instId=${encodeURIComponent(symbol)}&bar=1H&limit=300`);
  const candles = rows.map(r => ({ ts: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), vol: Number(r[5]), confirm: String(r[8]) }))
    .filter(c => c.confirm === "1" && Number.isFinite(c.ts) && c.ts + 3600000 <= Date.now() &&
      c.o > 0 && c.c > 0 && c.h >= c.l && c.l > 0 && c.vol >= 0)
    .sort((a,b) => a.ts-b.ts);
  if (candles.length < 200) throw new Error(`Insufficient confirmed 1H candles for ${symbol}: ${candles.length}`);
  const latestAgeMs = Date.now() - (candles.at(-1).ts + 3600000);
  if (latestAgeMs > 2 * 3600000) throw new Error(`Latest closed candle too old for ${symbol}: ${latestAgeMs}ms`);
  report.push({ symbol, last, tickerAgeSeconds: Math.round(ageMs/1000), quoteVolume24hApproxUSDT: Math.round(quoteVolume), closed1hCandles: candles.length, latestClosedCandleAgeMinutes: Math.round(latestAgeMs/60000) });
}
console.log(JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), instrumentsReturned: instruments.length, tickersReturned: tickers.length, markets: report }, null, 2));
