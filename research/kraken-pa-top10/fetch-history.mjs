import fs from "node:fs/promises";
import path from "node:path";

const BASE = "https://futures.kraken.com";
const DAYS = Number(process.env.BACKTEST_DAYS || 180);
const RESOLUTION = "15m";
const BAR_MS = 15 * 60_000;
const BARS_PER_PAGE = 450;
const OUT = "artifacts/kraken-pa-top10";
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!Number.isInteger(DAYS) || DAYS < 30 || DAYS > 365) {
  throw new Error("BACKTEST_DAYS must be between 30 and 365");
}

async function getJson(url) {
  let last;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "TradeYar-Historical-Research/1.0" },
        signal: AbortSignal.timeout(30_000)
      });
      if (!res.ok) throw new Error("HTTP " + res.status + " for " + url);
      return await res.json();
    } catch (e) {
      last = e;
      if (attempt < 6) await sleep(Math.min(10_000, attempt * attempt * 500));
    }
  }
  throw last;
}

const tickerPayload = await getJson(BASE + "/derivatives/api/v3/tickers");
if (tickerPayload.result !== "success" || !Array.isArray(tickerPayload.tickers)) {
  throw new Error("Unexpected Kraken Futures tickers payload: " + JSON.stringify(tickerPayload).slice(0, 500));
}

// Only active crypto perpetual contracts; exclude indices and dated futures.
// Rank by 24h USD quote volume where supplied, otherwise estimate from base volume x mark price.
const universe = tickerPayload.tickers
  .filter(t => {
    const symbol = String(t.symbol || "").toUpperCase();
    return symbol.startsWith("PF_") &&
      String(t.tag || "").toLowerCase() === "perpetual" &&
      Number(t.markPrice) > 0 &&
      Number(t.vol24h) > 0;
  })
  .map(t => ({
    symbol: String(t.symbol).toUpperCase(),
    pair: t.pair || null,
    markPrice: Number(t.markPrice),
    volume24hBase: Number(t.vol24h),
    volume24hQuoteUsd: Number(t.volumeQuote) > 0
      ? Number(t.volumeQuote)
      : Number(t.vol24h) * Number(t.markPrice)
  }))
  .sort((a, b) => b.volume24hQuoteUsd - a.volume24hQuoteUsd);

const selected = universe.slice(0, 10);
if (selected.length !== 10) {
  throw new Error("Kraken returned only " + selected.length + " eligible PF_ perpetual contracts; cannot claim a top-10 test.");
}
console.log("KRAKEN_TOP10 " + JSON.stringify(selected));

const endMs = Math.floor(Date.now() / BAR_MS) * BAR_MS - BAR_MS;
const startMs = endMs - DAYS * 86_400_000;

async function fetchSymbol(item) {
  const candles = new Map();
  let cursor = Math.floor(startMs / 1000);
  const endSec = Math.floor(endMs / 1000);
  let page = 0;

  while (cursor <= endSec) {
    const to = Math.min(endSec, cursor + BARS_PER_PAGE * 900);
    const url = BASE + "/api/charts/v1/trade/" + encodeURIComponent(item.symbol) +
      "/" + RESOLUTION + "?from=" + cursor + "&to=" + to;
    const payload = await getJson(url);
    if (!Array.isArray(payload.candles)) {
      throw new Error(item.symbol + " unexpected OHLC response: " + JSON.stringify(payload).slice(0, 400));
    }

    let maxTime = -Infinity;
    for (const row of payload.candles) {
      const c = {
        time: Number(row.time),
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume || 0)
      };
      if (c.time < 1e12) c.time *= 1000;
      if (
        ![c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite) ||
        c.time < startMs || c.time > endMs ||
        c.open <= 0 || c.low <= 0 ||
        c.high < Math.max(c.open,c.close) ||
        c.low > Math.min(c.open,c.close)
      ) continue;
      candles.set(c.time, c);
      maxTime = Math.max(maxTime, c.time);
    }

    page++;
    if (page % 5 === 0) {
      console.log("KRAKEN_FETCH_PROGRESS " + JSON.stringify({
        symbol:item.symbol,page,candles:candles.size,
        through:maxTime > 0 ? new Date(maxTime).toISOString() : null
      }));
    }

    if (to >= endSec) break;
    const next = Math.floor(maxTime / 1000) + 1;
    if (!Number.isFinite(next) || next <= cursor) {
      // Some chart responses can be empty over a short period; advance by the requested page window.
      cursor = to + 1;
    } else {
      cursor = Math.max(to + 1, next);
    }
    await sleep(250);
  }

  const rows = [...candles.values()].sort((a,b)=>a.time-b.time);
  const minimum = Math.floor(DAYS * 24 * 4 * 0.90);
  if (rows.length < minimum) {
    return {
      ...item, status:"insufficient_history",candles:rows.length,
      minimumRequired:minimum,
      first:rows[0]?.time ? new Date(rows[0].time).toISOString() : null,
      last:rows.at(-1)?.time ? new Date(rows.at(-1).time).toISOString() : null
    };
  }

  const gaps=[];
  for(let i=1;i<rows.length;i++){
    const missing=Math.round((rows[i].time-rows[i-1].time)/BAR_MS)-1;
    if(missing>0) gaps.push({from:rows[i-1].time,to:rows[i].time,missingBars:missing});
  }

  const filename=item.symbol.replace(/[^A-Z0-9_-]/g,"_")+".csv";
  const csv=[
    "time,datetime_utc,open,high,low,close,volume",
    ...rows.map(c=>[c.time,new Date(c.time).toISOString(),c.open,c.high,c.low,c.close,c.volume].join(","))
  ].join("\n")+"\n";
  await fs.writeFile(path.join(OUT,filename),csv);
  return {
    ...item,status:"ok",file:filename,candles:rows.length,
    start:new Date(rows[0].time).toISOString(),
    end:new Date(rows.at(-1).time+BAR_MS).toISOString(),
    gapCount:gaps.length,gaps:gaps.slice(0,100)
  };
}

await fs.mkdir(OUT,{recursive:true});
const results=[];
for(const item of selected){
  try{
    const result=await fetchSymbol(item);
    results.push(result);
    console.log("KRAKEN_SYMBOL_FETCHED "+JSON.stringify({
      symbol:result.symbol,status:result.status,candles:result.candles,
      start:result.start,end:result.end,gapCount:result.gapCount
    }));
  }catch(error){
    results.push({...item,status:"fetch_error",error:String(error)});
    console.error("KRAKEN_SYMBOL_FETCH_ERROR "+item.symbol+" "+String(error));
  }
}

const manifest={
  source:"Kraken Futures public OHLC chart API (trade candles)",
  ranking:"Top 10 PF_ perpetual crypto contracts by current 24h USD quote volume (volumeQuote; fallback vol24h x markPrice)",
  resolution:RESOLUTION,requestedDays:DAYS,
  requestedStart:new Date(startMs).toISOString(),
  requestedEnd:new Date(endMs+BAR_MS).toISOString(),
  selected,results,
  successfulSymbols:results.filter(x=>x.status==="ok").map(x=>x.symbol),
  skippedSymbols:results.filter(x=>x.status!=="ok")
};
await fs.writeFile(path.join(OUT,"manifest.json"),JSON.stringify(manifest,null,2)+"\n");
console.log("KRAKEN_FETCH_SUMMARY "+JSON.stringify({
  requested:10,successful:manifest.successfulSymbols.length,
  symbols:manifest.successfulSymbols,skipped:manifest.skippedSymbols
}));
