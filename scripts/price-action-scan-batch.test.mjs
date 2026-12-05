import test from "node:test";
import assert from "node:assert/strict";
import { selectPriceActionBatch } from "../src/price-action-scan-batch.js";

const universe = Array.from({ length: 30 }, (_, i) => ({ symbol: `COIN${i}USDT` }));
const cadence = 5 * 60 * 1000;

test("rotates through three ten-symbol batches on successive five-minute runs", () => {
  const batches = [0, 1, 2].map(slot =>
    selectPriceActionBatch(universe, slot * cadence, { batchSize: 10, cadenceMs: cadence })
  );
  assert.deepEqual(batches.map(x => x.batchIndex), [0, 1, 2]);
  assert.deepEqual(batches.map(x => x.selected.length), [10, 10, 10]);
  const all = batches.flatMap(x => x.selected.map(t => t.symbol));
  assert.equal(new Set(all).size, 30);
  assert.equal(all[0], "COIN0USDT");
  assert.equal(all[29], "COIN29USDT");
});

test("repeats the first batch after one full fifteen-minute rotation", () => {
  const first = selectPriceActionBatch(universe, 0, { batchSize: 10, cadenceMs: cadence });
  const nextCycle = selectPriceActionBatch(universe, 3 * cadence, { batchSize: 10, cadenceMs: cadence });
  assert.deepEqual(nextCycle.selected, first.selected);
});

test("handles a partial final batch without losing or duplicating candidates", () => {
  const items = universe.slice(0, 23);
  const batches = [0, 1, 2].map(slot =>
    selectPriceActionBatch(items, slot * cadence, { batchSize: 10, cadenceMs: cadence })
  );
  assert.deepEqual(batches.map(x => x.selected.length), [10, 10, 3]);
  assert.equal(new Set(batches.flatMap(x => x.selected)).size, 23);
});

test("returns an empty batch for an empty universe", () => {
  const result = selectPriceActionBatch([], 0, { batchSize: 10, cadenceMs: cadence });
  assert.deepEqual(result.selected, []);
  assert.equal(result.batchCount, 1);
});
