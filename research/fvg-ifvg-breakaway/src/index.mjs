import fs from "node:fs/promises";
import path from "node:path";

const KRAKEN_BASE = process.env.KRAKEN_FUTURES_BASE_URL || "https://futures.kraken.com";
const KLINE_TYPE = process.env.KRAKEN_TICK_TYPE || "trade";
const INTERVALS = ["1m", "5m", "15m", "1h"];
const MS = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };
const LOOKBACK_CANDLES = 200;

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

  const volMedian = median(recent.map(x => x.volume));
  const volumeExpansion = volMedian > 0 && last.volume >= 1.5 * volMedian;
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

async function getJson(url, label) {
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  return response.json();
}

function tokenFromInstrument(instrument) {
  const explicit = [instrument.base, instrument.underlying, instrument.pair, instrument.symbol]
    .filter(Boolean).map(String);
  for (const raw of explicit) {
    const upper = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const stripped = upper.replace(/^(PF|PI|FI|FF)/, "");
    for (const quote of ["USDT", "USDC", "USD"]) {
      if (stripped.endsWith(quote)) return stripped.slice(0, -quote.length);
    }
    if (raw === instrument.base) return stripped;
  }
  return "";
}

async function loadInstrumentMap() {
  const url = new URL("/derivatives/api/v3/instruments", KRAKEN_BASE);
  const payload = await getJson(url, "Kraken Futures instruments");
  const instruments = payload.instruments ?? payload.result?.instruments ?? payload;
  if (!Array.isArray(instruments)) {
    throw new Error("Kraken instruments response did not contain an instruments array.");
  }
  return instruments;
}

function resolveInstrument(signal, instruments, overrides) {
  const base = signal.symbol.replace(/USDT$/i, "").replace(/USD$/i, "").toUpperCase();
  const override = overrides[signal.symbol] ?? overrides[base];
  if (override) {
    const found = instruments.find(x => x.symbol === override && x.tradeable !== false);
    return found ? { instrument: found, method: "explicit override" } : { error: `Configured Kraken symbol ${override} is not in the tradeable instrument list.` };
  }

  const candidates = instruments.filter(x =>
    x.tradeable !== false &&
    tokenFromInstrument(x) === base &&
    typeof x.symbol === "string"
  );
  if (!candidates.length) return { error: `No tradeable Kraken Futures contract matched base asset ${base}; no substitute symbol was used.` };
  if (candidates.length > 1) {
    const linear = candidates.filter(x => x.symbol.startsWith("PF_"));
    if (linear.length === 1) return { instrument: linear[0], method: "unique PF_ linear contract among matches" };
    return { error: `Ambiguous Kraken Futures matches for ${base}: ${candidates.map(x => x.symbol).join(", ")}. Set KRAKEN_SYMBOL_MAP to choose explicitly.` };
  }
  return { instrument: candidates[0], method: "exact base-asset match" };
}

async function fetchKlines(symbol, interval, signalMs) {
  const signalSec = Math.floor(signalMs / 1000);
  const from = Math.floor(signalMs / 1000 - (LOOKBACK_CANDLES * MS[interval]) / 1000);
  const to = signalSec - 1;
  const url = new URL(`/api/charts/v1/${KLINE_TYPE}/${encodeURIComponent(symbol)}/${interval}`, KRAKEN_BASE);
  url.searchParams.set("from", String(from));
  url.searchParams.set("to", String(to));
  url.searchParams.set("count", String(LOOKBACK_CANDLES));
  const payload = await getJson(url, `Kraken Futures candles ${symbol} ${interval}`);
  if (!Array.isArray(payload.candles)) {
    throw new Error(`Unexpected Kraken candle response for ${symbol} ${interval}: ${JSON.stringify(payload).slice(0, 300)}`);
  }
  return payload.candles.map(x => ({
    time: Number(x.time),
    open: Number(x.open), high: Number(x.high), low: Number(x.low),
    close: Number(x.close), volume: Number(x.volume)
  }))
    // Kraken returns candle OPEN timestamps. Exclude every candle that had not fully closed at signal time.
    .filter(x => x.time + MS[interval] <= signalMs &&
      [x.open, x.high, x.low, x.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
}

async function main() {
  const inputPath = new URL("../data/signals-2026-11-29.json", import.meta.url);
  const signals = JSON.parse(await fs.readFile(inputPath, "utf8"));
  const instruments = await loadInstrumentMap();
  let overrides = {};
  if (process.env.KRAKEN_SYMBOL_MAP) {
    try { overrides = JSON.parse(process.env.KRAKEN_SYMBOL_MAP); }
    catch { throw new Error("KRAKEN_SYMBOL_MAP must be valid JSON, e.g. {\\"TAGUSDT\\":\\"PF_TAGUSD\\"}."); }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    venue: "Kraken Futures",
    api: "Public Kraken Futures Charts API",
    klineType: KLINE_TYPE,
    methodology: "Only candles fully closed at or before the signal timestamp are analyzed; candles opening before but closing after the signal are excluded.",
    signals: []
  };

  for (const signal of signals) {
    const signalMs = Date.parse(signal.time_iran);
    const resolved = resolveInstrument(signal, instruments, overrides);
    const item = {
      ...signal,
      time_utc: new Date(signalMs).toISOString(),
      krakenInstrument: resolved.instrument?.symbol ?? null,
      symbolResolution: resolved.method ?? null,
      timeframes: {}
    };
    if (resolved.error) {
      item.instrumentError = resolved.error;
    } else {
      for (const interval of INTERVALS) {
        try {
          const candles = await fetchKlines(resolved.instrument.symbol, interval, signalMs);
          item.timeframes[interval] = detectFeatures(candles);
        } catch (error) {
          item.timeframes[interval] = { error: error.message };
        }
      }
    }
    report.signals.push(item);
    console.log(`Analyzed #${signal.id} ${signal.symbol} via ${item.krakenInstrument ?? "NO MATCH"} at ${item.time_utc}`);
  }

  const outDir = new URL("../reports/", import.meta.url);
  await fs.mkdir(outDir, { recursive: true });
  const outPath = new URL(`kraken-first-pass-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, outDir);
  await fs.writeFile(outPath, JSON.stringify(report, null, 2));
  console.log(`Report written: ${path.basename(outPath.pathname)}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
