// Snapshot test: captures the full analyzePriceAction output for fixed scenarios.
//
// Usage:
//   UPDATE_SNAPSHOTS=1 npm test  # generate/refresh snapshots from current engine
//   npm test                     # verify snapshots match current engine

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzePriceAction } from "../src/price-action-engine.js";
import { SNAPSHOT_SCENARIOS } from "./fixtures/snapshot-scenarios.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_DIR = join(__dirname, "fixtures", "snapshots");
const UPDATE = process.env.UPDATE_SNAPSHOTS === "1";

// JSON round-trip removes undefined-valued properties consistently.
const normalize = value => JSON.parse(JSON.stringify(value));

for (const [name, fixture] of Object.entries(SNAPSHOT_SCENARIOS)) {
  test(`snapshot: ${name}`, () => {
    const actual = normalize(analyzePriceAction(fixture));
    const snapshotPath = join(SNAPSHOT_DIR, `${name}.json`);

    if (UPDATE) {
      mkdirSync(SNAPSHOT_DIR, { recursive: true });
      writeFileSync(snapshotPath, JSON.stringify(actual, null, 2) + "\n");
      return;
    }

    if (!existsSync(snapshotPath)) {
      assert.fail(
        `Snapshot missing for scenario "${name}" at ${snapshotPath}.\n` +
        "Run: UPDATE_SNAPSHOTS=1 npm test"
      );
    }

    const expected = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.deepEqual(actual, expected);
  });
}
