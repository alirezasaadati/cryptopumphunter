#!/usr/bin/env node
/**
 * Persistent, read-only Kraken Futures public execution collector.
 *
 * One pass:
 *   node scripts/collect-kraken-futures-data.mjs --once --limit 25 --since 2026-11-23T00:00:00Z
 * Continuous:
 *   node scripts/collect-kraken-futures-data.mjs --limit 25 --interval-ms 15000
 *
 * Uses public execution events (taker direction + USD notional), not the
 * legacy history[].side field. No orders, authentication, KV, or Telegram.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { KrakenFuturesPublicAdapter } from "../src/kraken-futures-public-adapter.js";

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
function positiveInt(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${label} must be a positive integer`);
  return n;
}
const DATA_DIR = path.resolve(arg("data-dir", "data/order-flow"));
const LIMIT = positiveInt(arg("limit", "25"), "limit");
const INTERVAL_MS = positiveInt(arg("interval-ms", "15000"), "interval-ms");
const COUNT = Math.min(1000, positiveInt(arg("page-size", "1000"), "page-size"));
const MAX_PAGES_PER_SYMBOL = positiveInt(arg("max-pages-per-symbol", "1000"), "max-pages-per-symbol");
const MIN_QUOTE_VOLUME = Number(arg("min-quote-volume", "0"));
const SELECTED_SYMBOLS = [...new Set(arg("symbols", "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean))];
const INITIAL_SINCE = arg("since", new Date(Date.now() - 7 * 86400000).toISOString());
const INITIAL_SINCE_MS = Date.parse(INITIAL_SINCE);
if (!Number.isFinite(MIN_QUOTE_VOLUME) || MIN_QUOTE_VOLUME < 0) throw new Error("--min-quote-volume must be >= 0");
if (!Number.isFinite(INITIAL_SINCE_MS)) throw new Error("--since must be a valid ISO date");
const ONCE = process.argv.includes("--once");
const MAX_RETRIES = Number(arg("retries", "4"));
const REQUEST_DELAY_MS = Number(arg("request-delay-ms", "250"));
if (!Number.isInteger(MAX_RETRIES) || MAX_RETRIES < 0) throw new Error("--retries must be a non-negative integer");
if (!Number.isFinite(REQUEST_DELAY_MS) || REQUEST_DELAY_MS < 0) throw new Error("--request-delay-ms must be >= 0");
const adapter = new KrakenFuturesPublicAdapter();

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}
async function getExecutionPageWithRetry(api, args, maxRetries = MAX_RETRIES) {
  let attempt = 0;
  while (true) {
    try {
      return await api.getPublicExecutionEvents(args);
    } catch (error) {
      const message = String(error?.message || error);
      const retryable = /HTTP error: (429|5\d\d)|fetch failed|network|timeout/i.test(message);
      if (!retryable || attempt >= maxRetries) throw error;
      await sleep(500 * (2 ** attempt));
      attempt += 1;
    }
  }
}
async function readState(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}
async function atomicJson(file, value) {
  const temp = `${file}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n");
  await rename(temp, file);
}
function safeSymbol(symbol) {
  return String(symbol).replace(/[^A-Za-z0-9_.-]/g, "_");
}

export async function collectCycle({ api = adapter, dataDir = DATA_DIR, limit = LIMIT, minQuoteVolume = MIN_QUOTE_VOLUME, initialSinceMs = INITIAL_SINCE_MS, pageSize = COUNT, requestDelayMs = REQUEST_DELAY_MS, maxPagesPerSymbol = MAX_PAGES_PER_SYMBOL, symbols = SELECTED_SYMBOLS } = {}) {
  const rawDir = path.join(dataDir, "raw-executions");
  await mkdir(rawDir, { recursive: true });
  let universe;
  if (symbols?.length) {
    if (typeof api.getTickers !== "function") throw new Error("Explicit --symbols selection requires getTickers() for contract validation");
    const requested = [...new Set(symbols.map(symbol => String(symbol).trim().toUpperCase()).filter(Boolean))];
    const tickers = await api.getTickers();
    const bySymbol = new Map(tickers.map(ticker => [String(ticker.symbol || "").toUpperCase(), ticker]));
    const missing = requested.filter(symbol => {
      const ticker = bySymbol.get(symbol);
      return !ticker || String(ticker.tag || "").toLowerCase() !== "perpetual" || ticker.suspended === true;
    });
    if (missing.length) throw new Error(`Requested symbols are not active Kraken perpetuals: ${missing.join(", ")}`);
    universe = requested.map(symbol => {
      const ticker = bySymbol.get(symbol);
      return { symbol, quoteVolume24h: Number(ticker.volumeQuote || 0), last: Number(ticker.last || 0) || null };
    });
  } else {
    universe = await api.getDynamicPerpetualUniverse({ limit, minQuoteVolume });
  }
  await appendFile(path.join(dataDir, "universe-snapshots.ndjson"),
    JSON.stringify({ capturedAt: new Date().toISOString(), symbols: universe }) + "\n");

  const summary = { symbols: universe.length, received: 0, appended: 0, pages: 0, continuationsPending: 0, errors: [] };
  for (const instrument of universe) {
    const symbol = instrument.symbol;
    const stateFile = path.join(dataDir, "checkpoints", `${safeSymbol(symbol)}.json`);
    const outputFile = path.join(rawDir, `${safeSymbol(symbol)}.ndjson`);
    await mkdir(path.dirname(stateFile), { recursive: true });
    const state = await readState(stateFile);
    const recentUids = new Set((state.recentUids || []).map(String));
    let maxTimestamp = Number(state.lastTimestamp || 0);
    let pages = 0;
    const since = state.continuationToken && Number.isFinite(Number(state.continuationSince))
      ? Number(state.continuationSince)
      : state.lastTimestamp ? Math.max(0, Number(state.lastTimestamp) - 1000) : initialSinceMs;
    let continuationToken = state.continuationToken || undefined;

    try {
      do {
        const page = await getExecutionPageWithRetry(api, {
          tradeable: symbol, since, sort: "asc", count: pageSize, continuationToken
        });
        pages += 1;
        summary.pages += 1;
        summary.received += page.elements.length;
        const normalized = api.normalizePublicExecutionEvents(page.elements);
        const pageRows = new Map();
        for (const execution of normalized) {
          if (!recentUids.has(execution.executionUid)) {
            pageRows.set(execution.executionUid, {
              symbol, source: "kraken_public_execution_events",
              capturedAt: new Date().toISOString(), ...execution
            });
          }
          if (execution.timestamp > maxTimestamp) maxTimestamp = execution.timestamp;
        }
        const rows = [...pageRows.values()].sort((a, b) => a.timestamp - b.timestamp || a.executionUid.localeCompare(b.executionUid));
        if (rows.length) {
          await appendFile(outputFile, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
          summary.appended += rows.length;
          for (const row of rows) recentUids.add(row.executionUid);
        }
        while (recentUids.size > 5000) recentUids.delete(recentUids.values().next().value);

        continuationToken = page.continuationToken || undefined;
        const nextState = {
          lastTimestamp: maxTimestamp || state.lastTimestamp || null,
          recentUids: [...recentUids],
          updatedAt: new Date().toISOString()
        };
        if (continuationToken) {
          nextState.continuationSince = since;
          nextState.continuationToken = continuationToken;
        }
        await atomicJson(stateFile, nextState);

        if (requestDelayMs > 0) await sleep(requestDelayMs);
        if (continuationToken && pages >= maxPagesPerSymbol) {
          summary.continuationsPending += 1;
          break;
        }
      } while (continuationToken);
    } catch (error) {
      summary.errors.push({ symbol, error: String(error?.message || error) });
    }
  }
  return summary;
}

async function main() {
  do {
    const started = Date.now();
    try {
      const summary = await collectCycle({ symbols: SELECTED_SYMBOLS });
      console.log(JSON.stringify({ at: new Date().toISOString(), ...summary }));
      if (ONCE && (summary.errors.length || summary.continuationsPending > 0)) process.exitCode = 1;
    }
    catch (error) {
      console.error(JSON.stringify({ at: new Date().toISOString(), fatal: String(error?.message || error) }));
      if (ONCE) process.exitCode = 1;
    }
    if (!ONCE) await new Promise(resolve => setTimeout(resolve, Math.max(0, INTERVAL_MS - (Date.now() - started))));
  } while (!ONCE);
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
