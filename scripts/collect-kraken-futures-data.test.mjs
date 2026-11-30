import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { collectCycle } from "./collect-kraken-futures-data.mjs";

const fill = (id, seconds, price = 100) => ({
  trade_id: id, type: "fill", time: new Date(seconds * 1000).toISOString(),
  price, size: "2", side: "buy"
});

test("first collector cycle persists the latest public fills and universe snapshot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-collector-"));
  try {
    const api = {
      getDynamicPerpetualUniverse: async () => [{ symbol: "PF_XBTUSD", quoteVolume24h: 123 }],
      getTradeHistory: async ({ symbol, lastTime }) => {
        assert.equal(symbol, "PF_XBTUSD");
        assert.equal(lastTime, undefined);
        return [fill("12", 12), fill("11", 11)];
      }
    };
    const result = await collectCycle({ api, dataDir: dir, limit: 1 });
    assert.equal(result.appended, 2);
    const raw = await readFile(path.join(dir, "raw-fills", "PF_XBTUSD.ndjson"), "utf8");
    assert.equal(raw.trim().split("\n").length, 2);
    const checkpoint = JSON.parse(await readFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), "utf8"));
    assert.equal(checkpoint.lastTradeId, "12");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collector pages backward to the saved checkpoint without duplicating it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kraken-collector-"));
  try {
    await mkdir(path.join(dir, "checkpoints"), { recursive: true });
    await writeFile(path.join(dir, "checkpoints", "PF_XBTUSD.json"), JSON.stringify({
      lastTradeId: "10", lastTime: new Date(10_000).toISOString()
    }));
    const calls = [];
    const api = {
      getDynamicPerpetualUniverse: async () => [{ symbol: "PF_XBTUSD" }],
      getTradeHistory: async ({ lastTime }) => {
        calls.push(lastTime);
        return lastTime
          ? [fill("10", 10), fill("9", 9)]
          : [fill("12", 12), fill("11", 11)];
      }
    };
    const result = await collectCycle({ api, dataDir: dir, limit: 1 });
    assert.equal(calls.length, 2);
    assert.equal(result.appended, 2);
    const raw = await readFile(path.join(dir, "raw-fills", "PF_XBTUSD.ndjson"), "utf8");
    const ids = raw.trim().split("\n").map(line => JSON.parse(line).fill.trade_id);
    assert.deepEqual(ids, ["11", "12"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
