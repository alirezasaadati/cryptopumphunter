import fs from "node:fs/promises";
import path from "node:path";

const BASE = process.env.BITUNIX_BASE_URL || "https://fapi.bitunix.com";
const KLINE_TYPE = process.env.KLINE_TYPE || "LAST_PRICE";
const INTERVALS = ["1m", "5m", "15m", "1h"];
const MS = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };

function median(values) {
  if (!values.length) return 0;
  const a = [...values].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function detectFeatures(candles) {
  const c = candles.filter(x => Number.isFinite(x.time)).sort((a, b) => a.time - b.time);
  if (c.length < 25) return { enoughHistory: false, candleCount: c.length };

  const last = c.at(-1);
  const previous = c.slice(0, -1);
  const recent = previous.slice(-20);
  const ranges = recent.map(x => x.high - x.low);
  const medRange = median(ranges);
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const bullish = last.close > last.open;
  const bearish = last.close < last.open;

  const fvg = [];
  for (let i = Math.max(2, c.length - 60); i < c.length; i++) {
    const left = c[i - 2], right = c[i];
    if (right.low > left.high) fvg.push({ side: "BULLISH", low: left.high, high: right.low, createdAt: right.time });
    if (right.high < left.low) fvg.push({ side: "BEARISH", low: right.high, high: left.low, createdAt: right.time });
  }

  const ifvg = [];
  for (const zone of fvg) {
    const after = c.filter(x => x.time > zone.createdAt);
    const invalidation = zone.side === "BULLISH"
      ? after.find(x => x.close < zone.low)
      : after.find(x => x.close > zone.high);
    if (!invalidation) continue;
    const retest = after.find(x => x.time > invalidation.time && x.low <= zone.high && x.high >= zone.low);
    if (retest) ifvg.push({
      flippedFrom: zone.side,
      side: zone.side === "BULLISH" ? "BEARISH" : "BULLISH",
      low: zone.low, high: zone.high,
      invalidatedAt: invalidation.time, retestAt: retest.time
    });
  }

  const priorHigh = Math.max(...recent.map(x => x.high));
  const priorLow = Math.min(...recent.map(x => x.low));
  const displacement = medRange > 0 && range >= 1.5 * medRange &&
    ((bullish && last.close > priorHigh) || (bearish && last.close < priorLow));

  const volMedian = median(recent.map(x => x.baseVol));
  const volumeExpansion = volMedian > 0 && last.baseVol >= 1.5 * volMedian;
  const fvgCurrent = fvg.filter(z => z.createdAt === last.time);
  const recentIfvg = ifvg.filter(z => z.retestAt >= c[Math.max(0, c.length - 4)].time);

  const directional = bullish ? "LONG" : bearish ? "SHORT" : "NEUTRAL";
  const score = Math.min(100,
    (displacement ? 35 : 0) +
    (volumeExpansion ? 20 : 0) +
    (fvgCurrent.some(z => z.side === (bullish ? "BULLISH" : "BEARISH")) ? 25 : 0) +
    (recentIfvg.some(z => z.side === (bullish ? "BULLISH" : "BEARISH")) ? 20 : 0)
  );

  return {
    enoughHistory: true,
    candleCount: c.length,
    lastClosedCandle: last,
    directionalBias: directional,
    displacementBreakawayCandidate: displacement,
    volumeExpansion,
    medianRange20: medRange,
    currentFvgs: fvgCurrent,
    recentIfvgRetests: recentIfvg,
    score,
    note: "Diagnostic score only; not a validated trading signal."
  };
}

async function fetchKlines(symbol, interval, signalMs) {
  const endTime = Math.floor(signalMs / MS[interval]) * MS[interval];
  const url = new URL("/api/v1/futures/market/kline", BASE);
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("endTime", String(endTime));
  url.searchParams.set("limit", "200");
  url.searchParams.set("type", KLINE_TYPE);
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Bitunix ${response.status} for ${symbol} ${interval}`);
  const payload = await response.json();
  if (payload.code !== 0 || !Array.isArray(payload.data)) {
    throw new Error(`Unexpected Bitunix payload for ${symbol} ${interval}: ${JSON.stringify(payload).slice(0, 300)}`);
  }
  return payload.data
    .map(x => ({
      time: Number(x.time),
      open: Number(x.open), high: Number(x.high), low: Number(x.low),
      close: Number(x.close), baseVol: Number(x.baseVol), quoteVol: Number(x.quoteVol)
    }))
    .filter(x => x.time < signalMs && [x.open, x.high, x.low, x.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
}

async function main() {
  const inputPath = new URL("../data/signals-2026-11-29.json", import.meta.url);
  const signals = JSON.parse(await fs.readFile(inputPath, "utf8"));
  const report = {
    generatedAt: new Date().toISOString(),
    venue: "Bitunix Futures (assumed; user has not confirmed exchange)",
    klineType: KLINE_TYPE,
    methodology: "Only closed candles strictly earlier than signal timestamp are analyzed.",
    signals: []
  };

  for (const signal of signals) {
    const signalMs = Date.parse(signal.time_iran);
    const item = { ...signal, time_utc: new Date(signalMs).toISOString(), timeframes: {} };
    for (const interval of INTERVALS) {
      try {
        const candles = await fetchKlines(signal.symbol, interval, signalMs);
        item.timeframes[interval] = detectFeatures(candles);
      } catch (error) {
        item.timeframes[interval] = { error: error.message };
      }
    }
    report.signals.push(item);
    console.log(`Analyzed #${signal.id} ${signal.symbol} at ${item.time_utc}`);
  }

  const outDir = new URL("../reports/", import.meta.url);
  await fs.mkdir(outDir, { recursive: true });
  const outPath = new URL(`first-pass-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, outDir);
  await fs.writeFile(outPath, JSON.stringify(report, null, 2));
  console.log(`Report written: ${path.basename(outPath.pathname)}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
