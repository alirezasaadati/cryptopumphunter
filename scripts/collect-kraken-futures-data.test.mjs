import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectCycle } from "./collect-kraken-futures-data.mjs";

const execution = (uid, ms, direction = "Buy", usdValue = "200") => ({
  uid: `outer-${uid}`, timestamp: ms,
  event: { Execution: { execution: {
    uid, timestamp: ms, price: "100", quantity: "2", usdValue,
    takerOrder: { direction }
  } } }
});

test("initial collection persists public execution events and checkpoint", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-execution-"));
  try {
    const api = {
      getDynamicPerpetualUniverse: async () => [{ symbol: "PF_XBTUSD", quoteVolume24h: 123 }],
      getPublicExecutionEvents: async args => {
        assert.equal(args.tradeable, "PF_XBTUSD");
        assert.equal(args.sort, "asc");
        return { elements: [execution("u2", 2000, "Sell"), execution("u1", 1000)], continuationToken: null };
      },
      normalizePublicExecutionEvents: events => events.map(e => ({
        executionUid: e.event.Execution.execution.uid,
        timestamp: e.timestamp,
        price: Number(e.event.Execution.execution.price),
        quoteVolume: Number(e.event.Execution.execution.usdValue),
        aggressorSide: e.event.Execution.execution.takerOrder.direction.toLowerCase()
      }))
    };
    const result = await collectCycle({ api, dataDir: dir, limit: 1, initialSinceMs: 0, requestDelayMs: 0 });
    assert.equal(result.appended, 2);
    const raw = await readFile(path.join(dir, "raw-executions", "PF_XBTUSD.ndjson"), "utf8");
    assert.deepEqual(raw.trim().split("\n").map(line => JSON.parse(line).executionUid), ["u1", "u2"]);
    const checkpoint = JSON.parse(await readFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), "utf8"));
    assert.equal(checkpoint.lastTimestamp, 2000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("incremental collection overlaps checkpoint and deduplicates execution UIDs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-execution-"));
  try {
    await mkdir(path.join(dir, "checkpoints"), { recursive: true });
    await writeFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), JSON.stringify({
      lastTimestamp: 2000, recentUids: ["u2"]
    }));
    const api = {
      getDynamicPerpetualUniverse: async () => [{ symbol: "PF_XBTUSD" }],
      getPublicExecutionEvents: async args => {
        assert.equal(args.since, 1000);
        return { elements: [execution("u2", 2000), execution("u3", 3000, "Sell")], continuationToken: null };
      },
      normalizePublicExecutionEvents: events => events.map(e => ({
        executionUid: e.event.Execution.execution.uid,
        timestamp: e.timestamp,
        price: 100,
        quoteVolume: 200,
        aggressorSide: e.event.Execution.execution.takerOrder.direction.toLowerCase()
      }))
    };
    const result = await collectCycle({ api, dataDir: dir, limit: 1, initialSinceMs: 0 });
    assert.equal(result.appended, 1);
    const raw = await readFile(path.join(dir, "raw-executions", "PF_XBTUSD.ndjson"), "utf8");
    assert.equal(raw.trim().split("\n").length, 1);
    assert.equal(JSON.parse(raw).executionUid, "u3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resumes a paginated backfill from its persisted continuation token", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-execution-"));
  try {
    const makeApi = (pageFn) => ({
      getDynamicPerpetualUniverse: async () => [{ symbol: "PF_XBTUSD" }],
      getPublicExecutionEvents: pageFn,
      normalizePublicExecutionEvents: events => events.map(e => ({
        executionUid: e.event.Execution.execution.uid,
        timestamp: e.timestamp,
        price: 100,
        quoteVolume: 200,
        aggressorSide: e.event.Execution.execution.takerOrder.direction.toLowerCase()
      }))
    });
    const first = makeApi(async ({ continuationToken, since }) => {
      assert.equal(continuationToken, undefined);
      assert.equal(since, 0);
      return { elements: [execution("page-1", 1000)], continuationToken: "cursor-2" };
    });
    const firstResult = await collectCycle({
      api: first, dataDir: dir, limit: 1, initialSinceMs: 0,
      maxPagesPerSymbol: 1, requestDelayMs: 0
    });
    assert.equal(firstResult.continuationsPending, 1);
    const checkpoint = JSON.parse(await readFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), "utf8"));
    assert.equal(checkpoint.continuationToken, "cursor-2");
    assert.equal(checkpoint.continuationSince, 0);

    const second = makeApi(async ({ continuationToken, since }) => {
      assert.equal(continuationToken, "cursor-2");
      assert.equal(since, 0);
      return { elements: [execution("page-2", 2000, "Sell")], continuationToken: null };
    });
    const secondResult = await collectCycle({
      api: second, dataDir: dir, limit: 1, initialSinceMs: 0,
      maxPagesPerSymbol: 1, requestDelayMs: 0
    });
    assert.equal(secondResult.appended, 1);
    const raw = await readFile(path.join(dir, "raw-executions", "PF_XBTUSD.ndjson"), "utf8");
    assert.deepEqual(raw.trim().split("\n").map(line => JSON.parse(line).executionUid), ["page-1", "page-2"]);
    const completed = JSON.parse(await readFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), "utf8"));
    assert.equal("continuationToken" in completed, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("explicit symbol collection validates and collects a requested perpetual outside the volume-ranked universe", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-explicit-symbol-"));
  try {
    let collected = "";
    const api = {
      getTickers: async () => [
        { symbol: "PF_RIVERUSD", tag: "perpetual", suspended: false, volumeQuote: 1234, last: 0.76 },
        { symbol: "PF_XBTUSD", tag: "perpetual", suspended: false, volumeQuote: 999999 }
      ],
      getPublicExecutionEvents: async args => {
        collected = args.tradeable;
        return { elements: [execution("river-1", 1000, "Buy", "300")], continuationToken: null };
      },
      normalizePublicExecutionEvents: events => events.map(e => ({
        executionUid: e.event.Execution.execution.uid,
        timestamp: e.timestamp,
        price: Number(e.event.Execution.execution.price),
        quoteVolume: Number(e.event.Execution.execution.usdValue),
        aggressorSide: e.event.Execution.execution.takerOrder.direction.toLowerCase()
      }))
    };
    const result = await collectCycle({
      api, dataDir: dir, symbols: ["PF_RIVERUSD"], initialSinceMs: 0,
      requestDelayMs: 0, maxPagesPerSymbol: 1
    });
    assert.equal(collected, "PF_RIVERUSD");
    assert.equal(result.symbols, 1);
    assert.equal(result.appended, 1);
    const raw = await readFile(path.join(dir, "raw-executions", "PF_RIVERUSD.ndjson"), "utf8");
    assert.equal(JSON.parse(raw).executionUid, "river-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit symbol collection rejects non-perpetual or unknown contracts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-invalid-symbol-"));
  try {
    const api = { getTickers: async () => [{ symbol: "PF_RIVERUSD", tag: "futures", suspended: false }] };
    await assert.rejects(
      collectCycle({ api, dataDir: dir, symbols: ["PF_RIVERUSD"], initialSinceMs: 0 }),
      /not active Kraken perpetuals/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
