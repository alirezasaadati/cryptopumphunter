import { DurableObject } from "cloudflare:workers";
import { executionsToNdjson, nextExecutionCursor, normalizeExecutionEvents, selectPerpetualUniverse } from "./order-flow-collector-core.js";

const TICKERS_URL = "https://futures.kraken.com/derivatives/api/v3/tickers";
const EXECUTIONS_BASE = "https://futures.kraken.com/api/history/v3/market/";

async function fetchJson(url) {
  let attempt = 0;
  while (true) {
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (response.ok) return { body: await response.json(), response };
    if (![429, 500, 502, 503, 504].includes(response.status) || attempt >= 4) {
      throw new Error(`Kraken HTTP ${response.status}`);
    }
    await new Promise(resolve => setTimeout(resolve, 500 * (2 ** attempt++)));
  }
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
}

async function collectSymbol(symbol, env, state, stats) {
  const cursor = await state.getCursor(symbol, Date.parse(env.BACKFILL_SINCE || "2025-11-30T00:00:00Z"));
  const params = new URLSearchParams({ since: String(cursor.since), sort: "asc", count: "1000" });
  if (cursor.continuationToken) params.set("continuation_token", cursor.continuationToken);
  const url = `${EXECUTIONS_BASE}${encodeURIComponent(symbol)}/executions?${params}`;
  const { body, response } = await fetchJson(url);
  if (!Array.isArray(body?.elements)) throw new Error("Kraken executions response missing elements[]");
  let rows = normalizeExecutionEvents(body.elements, symbol);
  const unseen = new Set(await state.filterSeenUids(symbol, rows.map(row => row.executionUid)));
  rows = rows.filter(row => unseen.has(row.executionUid));
  const nextToken = response.headers.get("Next-Continuation-Token") || body.continuationToken || null;
  const next = nextExecutionCursor({ since: cursor.since, continuationToken: nextToken, rows });
  const pageIdentity = cursor.continuationToken || `initial:${cursor.since}`;
  const pageHash = await sha256Hex(`${symbol}| ${pageIdentity}`);
  const day = new Date(rows[0]?.timestamp || Date.now()).toISOString().slice(0, 10);
  const objectKey = `raw-executions/${symbol}/${day}/${pageHash}.ndjson`;

  if (rows.length) {
    await env.RAW_EXECUTIONS.put(objectKey, executionsToNdjson(rows), {
      httpMetadata: { contentType: "application/x-ndjson" },
      customMetadata: {
        symbol, count: String(rows.length),
        firstTimestamp: String(rows[0].timestamp),
        lastTimestamp: String(rows[rows.length - 1].timestamp),
        cursorHash: pageHash
      }
    });
  }
  await state.commitCursor(symbol, {
    since: next.since,
    continuationToken: next.continuationToken,
    lastTimestamp: rows.at(-1)?.timestamp || cursor.lastTimestamp || null,
    lastObjectKey: rows.length ? objectKey : cursor.lastObjectKey || null
  }, rows.map(row => row.executionUid));
  stats.pages += 1;
  stats.events += rows.length;
  if (next.continuationToken) stats.backfillPending += 1;
}

export class CollectorState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS cursors (
          symbol TEXT PRIMARY KEY,
          since_ms INTEGER NOT NULL,
          continuation_token TEXT,
          last_timestamp INTEGER,
          last_object_key TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS recent_uids (
          symbol TEXT NOT NULL,
          uid TEXT NOT NULL,
          seen_at INTEGER NOT NULL,
          PRIMARY KEY (symbol, uid)
        );
        CREATE TABLE IF NOT EXISTS run_lock (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          token TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
    });
  }

  async acquireLease(now, leaseMs) {
    const current = this.ctx.storage.sql.exec("SELECT token, expires_at FROM run_lock WHERE id = 1").toArray()[0];
    if (current && current.expires_at > now) return null;
    const token = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO run_lock (id, token, expires_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET token=excluded.token, expires_at=excluded.expires_at",
      token, now + leaseMs
    );
    return token;
  }

  async releaseLease(token) {
    this.ctx.storage.sql.exec("DELETE FROM run_lock WHERE id = 1 AND token = ?", token);
  }

  async getCursor(symbol, initialSince) {
    const row = this.ctx.storage.sql.exec("SELECT * FROM cursors WHERE symbol = ?", symbol).toArray()[0];
    if (row) return {
      since: row.since_ms, continuationToken: row.continuation_token,
      lastTimestamp: row.last_timestamp, lastObjectKey: row.last_object_key
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO cursors (symbol, since_ms, updated_at) VALUES (?, ?, ?)",
      symbol, initialSince, new Date().toISOString()
    );
    return { since: initialSince, continuationToken: null, lastTimestamp: null, lastObjectKey: null };
  }

  async filterSeenUids(symbol, uids) {
    if (!uids.length) return [];
    const placeholders = uids.map(() => "?").join(",");
    const found = this.ctx.storage.sql.exec(
      `SELECT uid FROM recent_uids WHERE symbol = ? AND uid IN (${placeholders})`,
      symbol, ...uids
    ).toArray().map(row => row.uid);
    const seen = new Set(found);
    return uids.filter(uid => !seen.has(uid));
  }

  async commitCursor(symbol, value, uids = []) {
    this.ctx.storage.sql.exec(
      `INSERT INTO cursors (symbol, since_ms, continuation_token, last_timestamp, last_object_key, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol) DO UPDATE SET since_ms=excluded.since_ms,
       continuation_token=excluded.continuation_token, last_timestamp=excluded.last_timestamp,
       last_object_key=excluded.last_object_key, updated_at=excluded.updated_at`,
      symbol, value.since, value.continuationToken, value.lastTimestamp,
      value.lastObjectKey, new Date().toISOString()
    );
    const now = Date.now();
    for (const uid of uids) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO recent_uids (symbol, uid, seen_at) VALUES (?, ?, ?)",
        symbol, uid, now
      );
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM recent_uids WHERE symbol = ? AND uid NOT IN
       (SELECT uid FROM recent_uids WHERE symbol = ? ORDER BY seen_at DESC LIMIT 5000)`,
      symbol, symbol
    );
  }

  async getStatus() {
    return this.ctx.storage.sql.exec("SELECT symbol, since_ms, continuation_token IS NOT NULL AS backfill_pending, last_timestamp, last_object_key, updated_at FROM cursors ORDER BY symbol").toArray();
  }
}

export default {
  async scheduled(controller, env, ctx) {
    const state = env.COLLECTOR_STATE.getByName("kraken-orderflow-global");
    const lease = await state.acquireLease(Date.now(), 4 * 60 * 1000);
    if (!lease) {
      console.log(JSON.stringify({ event: "collector_skip", reason: "lease_held" }));
      return;
    }
    const stats = { at: new Date().toISOString(), symbols: 0, pages: 0, events: 0, backfillPending: 0, errors: [] };
    try {
      const { body } = await fetchJson(TICKERS_URL);
      const universe = selectPerpetualUniverse(body.tickers, Number(env.UNIVERSE_LIMIT || 25));
      stats.symbols = universe.length;
      for (const instrument of universe) {
        try {
          await collectSymbol(instrument.symbol, env, state, stats);
        } catch (error) {
          stats.errors.push({ symbol: instrument.symbol, error: String(error?.message || error) });
        }
        await new Promise(resolve => setTimeout(resolve, Number(env.REQUEST_DELAY_MS || 200)));
      }
      console.log(JSON.stringify(stats));
    } finally {
      await state.releaseLease(lease);
    }
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  }
};
