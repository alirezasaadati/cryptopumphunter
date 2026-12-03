import fs from "node:fs/promises";
import path from "node:path";

const API = "https://futures.kraken.com";
const INTERVAL_MS = 60 * 60 * 1000;
const MAX_CANDLES = 5000;
const MIN_QUOTE_VOLUME = 2_500_000;
const CONCURRENCY = 4;
const TARGETS = [1, 1.5, 2];
const PIVOT_LEFT = 2;
const PIVOT_RIGHT = 2;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getJson(url, label) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "KST-Swing-Backtest/1.0" },
        signal: AbortSignal.timeout(30_000)
      });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get("retry-after")) || (2 ** attempt);
        await sleep(Math.min(15_000, retryAfter * 1000));
        continue;
      }
      if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(500 * (attempt + 1));
    }
  }
  throw new Error(`${label}: ${String(lastError?.message || lastError || "request failed")}`);
}

function isEligibleTicker(t) {
  const symbol = String(t?.symbol || "").toUpperCase();
  return t?.tag === "perpetual" &&
    t?.suspended !== true &&
    /^(PI|PF)_[A-Z0-9]+USD$/.test(symbol) &&
    Number.isFinite(Number(t.volumeQuote)) &&
    Number(t.volumeQuote) >= MIN_QUOTE_VOLUME &&
    Number.isFinite(Number(t.last)) && Number(t.last) > 0;
}

async function fetchCandles(symbol) {
  const url = `${API}/api/charts/v1/trade/${encodeURIComponent(symbol)}/1h?count=${MAX_CANDLES}`;
  const data = await getJson(url, `candles ${symbol}`);
  if (!Array.isArray(data?.candles)) throw new Error(`Invalid candles payload for ${symbol}`);
  const now = Date.now();
  return data.candles.map(row => ({
    time: Number(row.time) < 1e12 ? Number(row.time) * 1000 : Number(row.time),
    open: Number(row.open), high: Number(row.high), low: Number(row.low),
    close: Number(row.close), volume: Number(row.volume)
  })).filter(c =>
    Number.isFinite(c.time) && Number.isFinite(c.open) && Number.isFinite(c.high) &&
    Number.isFinite(c.low) && Number.isFinite(c.close) && c.close > 0 &&
    c.high >= c.low && c.low > 0 && c.time + INTERVAL_MS <= now
  ).sort((a, b) => a.time - b.time).slice(-MAX_CANDLES);
}

function rollingMean(values, end, length) {
  const start = end - length + 1;
  if (start < 0) return NaN;
  let sum = 0;
  for (let i = start; i <= end; i++) {
    if (!Number.isFinite(values[i])) return NaN;
    sum += values[i];
  }
  return sum / length;
}

function indicators(candles) {
  const closes = candles.map(c => c.close);
  const ema = new Array(closes.length);
  const alpha = 2 / 201;
  ema[0] = closes[0];
  for (let i = 1; i < closes.length; i++) ema[i] = alpha * closes[i] + (1 - alpha) * ema[i - 1];

  const periods = [10, 15, 20, 30];
  const smooth = [10, 10, 10, 15];
  const weights = [1, 2, 3, 4];
  const roc = periods.map(p => closes.map((v, i) => i >= p ? (v / closes[i - p] - 1) * 100 : NaN));
  const kst = closes.map((_, i) => {
    let value = 0;
    for (let j = 0; j < 4; j++) {
      const m = rollingMean(roc[j], i, smooth[j]);
      if (!Number.isFinite(m)) return NaN;
      value += weights[j] * m;
    }
    return value;
  });
  const signal = closes.map((_, i) => rollingMean(kst, i, 9));
  return { ema, kst, signal };
}

function isPivotLow(c, p) {
  return p >= PIVOT_LEFT && p + PIVOT_RIGHT < c.length &&
    c[p].low < c[p - 1].low && c[p].low <= c[p - 2].low &&
    c[p].low < c[p + 1].low && c[p].low <= c[p + 2].low;
}
function isPivotHigh(c, p) {
  return p >= PIVOT_LEFT && p + PIVOT_RIGHT < c.length &&
    c[p].high > c[p - 1].high && c[p].high >= c[p - 2].high &&
    c[p].high > c[p + 1].high && c[p].high >= c[p + 2].high;
}

function lastConfirmedSwing(candles, signalIndex, side) {
  // A pivot needs two completed candles to its right. At signal close i,
  // the newest usable pivot is therefore at most i-2 (no look-ahead).
  for (let p = signalIndex - PIVOT_RIGHT; p >= PIVOT_LEFT; p--) {
    if (side === "LONG" ? isPivotLow(candles, p) : isPivotHigh(candles, p)) {
      return side === "LONG" ? candles[p].low : candles[p].high;
    }
  }
  return null;
}

function outcome(candles, signalIndex, side, entry, stop, target) {
  for (let i = signalIndex + 1; i < candles.length; i++) {
    const c = candles[i];
    const stopHit = side === "LONG" ? c.low <= stop : c.high >= stop;
    const targetHit = side === "LONG" ? c.high >= target : c.low <= target;
    // Conservative treatment when both levels fall inside the same 1h bar.
    if (stopHit) return "LOSS";
    if (targetHit) return "WIN";
  }
  return "UNRESOLVED";
}

function analyzeSymbol(symbol, candles) {
  if (candles.length < 220) return { symbol, candles: candles.length, signals: [], skipped: "fewer than 220 closed candles" };
  const { ema, kst, signal } = indicators(candles);
  const signals = [];
  for (let i = 200; i < candles.length; i++) {
    const prev = i - 1;
    if (![ema[i], kst[prev], kst[i], signal[prev], signal[i]].every(Number.isFinite)) continue;
    const longCross = kst[prev] <= signal[prev] && kst[i] > signal[i] && candles[i].close > ema[i];
    const shortCross = kst[prev] >= signal[prev] && kst[i] < signal[i] && candles[i].close < ema[i];
    if (!longCross && !shortCross) continue;
    const side = longCross ? "LONG" : "SHORT";
    const entry = candles[i].close;
    const stop = lastConfirmedSwing(candles, i, side);
    const risk = side === "LONG" ? entry - stop : stop - entry;
    if (!Number.isFinite(stop) || !(risk > 0)) continue;
    const row = {
      symbol, side, candleTime: new Date(candles[i].time).toISOString(),
      entry, stop, risk, ema200: ema[i], kst: kst[i], kstSignal: signal[i]
    };
    for (const multiple of TARGETS) {
      const target = side === "LONG" ? entry + risk * multiple : entry - risk * multiple;
      row[`target_${String(multiple).replace(".", "_")}R`] = target;
      row[`result_${String(multiple).replace(".", "_")}R`] = outcome(candles, i, side, entry, stop, target);
    }
    signals.push(row);
  }
  return { symbol, candles: candles.length, signals };
}

function csvEscape(value) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function buildReport(results, startedAt, endedAt, universeCount) {
  const all = results.flatMap(r => r.signals || []);
  const lines = [
    "# KST + EMA200 (1H) — Swing Stop Backtest",
    "",
    `- Started: ${startedAt}`,
    `- Finished: ${endedAt}`,
    `- Universe: ${universeCount} currently listed Kraken perpetual contracts meeting the live bot's $2.5m 24h quote-volume floor`,
    `- Symbols fetched: ${results.filter(r => !r.error).length}; failed: ${results.filter(r => r.error).length}`,
    `- Pivot rule: strict 2-left / 2-right confirmed swing; newest usable pivot at signal close is at most two candles old`,
    `- Signal rule: exact production KST settings + EMA200 direction filter, closed 1H candles only`,
    `- Evaluation: first touch of stop or target on subsequent candles; if both touch in one candle, count LOSS; unresolved signals excluded from WR denominator and shown separately`,
    `- Candle history: up to ${MAX_CANDLES} most recent closed 1H candles per symbol (Kraken endpoint limit)`,
    "",
    "| Side | Target | Signals | Wins | Losses | Unresolved | Win Rate |",
    "|---|---:|---:|---:|---:|---:|---:|"
  ];
  for (const side of ["LONG", "SHORT", "ALL"]) {
    for (const multiple of TARGETS) {
      const key = String(multiple).replace(".", "_");
      const rows = all.filter(r => side === "ALL" || r.side === side);
      const wins = rows.filter(r => r[`result_${key}R`] === "WIN").length;
      const losses = rows.filter(r => r[`result_${key}R`] === "LOSS").length;
      const unresolved = rows.filter(r => r[`result_${key}R`] === "UNRESOLVED").length;
      const resolved = wins + losses;
      const wr = resolved ? (wins / resolved * 100).toFixed(2) + "%" : "N/A";
      lines.push(`| ${side} | ${multiple}R | ${rows.length} | ${wins} | ${losses} | ${unresolved} | ${wr} |`);
    }
  }
  lines.push("", "## Data coverage", "");
  lines.push("| Symbol | Closed 1H candles | Signals | Status |");
  lines.push("|---|---:|---:|---|");
  for (const r of results) lines.push(`| ${r.symbol} | ${r.candles ?? 0} | ${r.signals?.length ?? 0} | ${r.error ? csvEscape(r.error) : r.skipped || "OK"} |`);
  lines.push("", "## Caveats", "",
    "- This is a research-only run. It does not modify or deploy the production bot.",
    "- The live bot's current 24h-volume universe is used as the symbol filter; this creates survivorship/universe-selection bias for historical results.",
    "- Kraken's chart endpoint supplies the historical window; signals near the end of the window may remain unresolved.",
    "- Win Rate is wins divided by resolved wins + losses. Unresolved outcomes are not silently counted as wins or losses.",
    "");
  return lines.join("\n");
}

async function main() {
  const startedAt = new Date().toISOString();
  const outDir = process.argv[2] || "artifacts";
  await fs.mkdir(outDir, { recursive: true });

  const tickerData = await getJson(`${API}/derivatives/api/v3/tickers`, "Kraken Futures tickers");
  if (!Array.isArray(tickerData?.tickers)) throw new Error("Kraken returned invalid tickers response.");
  const universe = tickerData.tickers.filter(isEligibleTicker).sort((a, b) => Number(b.volumeQuote) - Number(a.volumeQuote));
  if (!universe.length) throw new Error("No Kraken perpetuals met the current bot's live volume filter.");

  const results = new Array(universe.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= universe.length) return;
      const ticker = universe[index];
      const symbol = String(ticker.symbol).toUpperCase();
      try {
        const candles = await fetchCandles(symbol);
        results[index] = analyzeSymbol(symbol, candles);
      } catch (error) {
        results[index] = { symbol, candles: 0, signals: [], error: String(error?.message || error) };
      }
      await sleep(200);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, universe.length) }, worker));

  const endedAt = new Date().toISOString();
  const allSignals = results.flatMap(r => r.signals || []);
  const headers = allSignals.length ? Object.keys(allSignals[0]) : [
    "symbol", "side", "candleTime", "entry", "stop", "risk", "ema200", "kst", "kstSignal",
    "target_1R", "result_1R", "target_1_5R", "result_1_5R", "target_2R", "result_2R"
  ];
  const csv = [headers.join(","), ...allSignals.map(row => headers.map(h => csvEscape(row[h])).join(","))].join("\n");
  await fs.writeFile(path.join(outDir, "signals.csv"), csv + "\n");
  await fs.writeFile(path.join(outDir, "report.md"), buildReport(results, startedAt, endedAt, universe.length));
  await fs.writeFile(path.join(outDir, "summary.json"), JSON.stringify({
    startedAt, endedAt, universeCount: universe.length,
    symbolsFetched: results.filter(r => !r.error).length,
    symbolsFailed: results.filter(r => r.error).length,
    signalCount: allSignals.length,
    results
  }, null, 2));
  console.log(buildReport(results, startedAt, endedAt, universe.length));
  if (results.every(r => r.error)) throw new Error("All Kraken candle requests failed; no backtest result produced.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
