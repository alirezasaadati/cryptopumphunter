#!/usr/bin/env node
/**
 * Kraken Futures public fill collector.
 *
 * Run:
 *   node scripts/collect-kraken-futures-data.mjs --once
 *   node scripts/collect-kraken-futures-data.mjs --limit 25 --interval-ms 15000
 *
 * Stores raw fills only. It deliberately does not guess contract multipliers.
 * A gap is reported if the public 100-fill history window cannot bridge the
 * last saved trade_id checkpoint.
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
const MIN_QUOTE_VOLUME = Number(arg("min-quote-volume", "0"));
if (!Number.isFinite(MIN_QUOTE_VOLUME) || MIN_QUOTE_VOLUME < 0) throw new Error("--min-quote-volume must be >= 0");
const ONCE = process.argv.includes("--once");
const adapter = new KrakenFuturesPublicAdapter();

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
function tradeId(fill) {
  return fill.trade_id === undefined || fill.trade_id === null ? null : String(fill.trade_id);
}

export async function collectCycle({ api = adapter, dataDir = DATA_DIR, limit = LIMIT, minQuoteVolume = MIN_QUOTE_VOLUME } = {}) {
  const rawDir = path.join(dataDir, "raw-fills");
  await mkdir(rawDir, { recursive: true });
  const universe = await api.getDynamicPerpetualUniverse({ limit, minQuoteVolume });
  const universeFile = path.join(dataDir, "universe-snapshots.ndjson");
  await appendFile(universeFile, JSON.stringify({ capturedAt: new Date().toISOString(), symbols: universe }) + "\n");

  const summary = { symbols: universe.length, received: 0, appended: 0, gaps: [], errors: [] };
  for (const instrument of universe) {
    const symbol = instrument.symbol;
    const stateFile = path.join(dataDir, "checkpoints", `${safeSymbol(symbol)}.json`);
    const outputFile = path.join(rawDir, `${safeSymbol(symbol)}.ndjson`);
    await mkdir(path.dirname(stateFile), { recursive: true });
    const state = await readState(stateFile);
    try {
      let cursor;
      let pages = 0;
      const collected = new Map();
      let reachedCheckpoint = false;
      let oldestTime = null;
      let newestTradeId = state.lastTradeId ?? null;
      let newestTime = state.lastTime ?? null;
      while (pages < 20 && !reachedCheckpoint) {
        const page = await api.getTradeHistory({ symbol, lastTime: cursor });
        pages += 1;
        if (!page.length) break;
        summary.received += page.length;
        for (const fill of page) {
          const id = tradeId(fill);
          if (id && id === String(state.lastTradeId)) reachedCheckpoint = true;
          if (id && (!state.lastTradeId || BigInt(id) > BigInt(state.lastTradeId))) {
            collected.set(id, fill);
            if (newestTradeId === null || BigInt(id) > BigInt(newestTradeId)) {
              newestTradeId = id;
              newestTime = fill.time;
            }
          }
        }
        if (!state.lastTradeId) { reachedCheckpoint = true; break; }\n        const times = page.map(x => Date.parse(x.time)).filter(Number.isFinite);
        if (!times.length) break;
        const pageOldest = Math.min(...times);
        if (oldestTime !== null && pageOldest >= oldestTime) break;
        oldestTime = pageOldest;
        cursor = new Date(pageOldest - 1).toISOString();
        // The page is descending. Once it is older than the checkpoint time,
        // the checkpoint should have appeared unless the endpoint has a gap.
        if (state.lastTime && pageOldest < Date.parse(state.lastTime)) break;
      }
      if (state.lastTradeId && !reachedCheckpoint && collected.size >= 100) {
        summary.gaps.push({ symbol, reason: "checkpoint_not_found_within_public_history_pages", lastTradeId: state.lastTradeId });
      }
      const rows = [...collected.entries()]
        .sort((a, b) => BigInt(a[0]) < BigInt(b[0]) ? -1 : 1)
        .map(([, fill]) => JSON.stringify({ symbol, source: "kraken_futures_public_history", capturedAt: new Date().toISOString(), fill }));
      if (rows.length) {
        await appendFile(outputFile, rows.join("\n") + "\n");
        summary.appended += rows.length;
      }
      if (newestTradeId !== null) {
        await atomicJson(stateFile, { lastTradeId: newestTradeId, lastTime: newestTime, updatedAt: new Date().toISOString() });
      }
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
      const result = await collectCycle({});
      console.log(JSON.stringify({ at: new Date().toISOString(), ...result }));
    } catch (error) {
      console.error(JSON.stringify({ at: new Date().toISOString(), fatal: String(error?.message || error) }));
      if (ONCE) process.exitCode = 1;
    }
    if (!ONCE) await new Promise(resolve => setTimeout(resolve, Math.max(0, INTERVAL_MS - (Date.now() - started))));
  } while (!ONCE);
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
