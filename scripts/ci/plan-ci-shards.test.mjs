// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildShardCount, computeTestShardCount, makeShardMatrix } from "./plan-ci-shards.mjs";
import { computeEffectiveProjectWeight } from "./test-coordinator.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// 1. computeBuildShardCount
assert.strictEqual(computeBuildShardCount(0), 0);
assert.strictEqual(computeBuildShardCount(-1), 0);
assert.strictEqual(computeBuildShardCount(1), 1);
assert.strictEqual(computeBuildShardCount(8), 1);
assert.strictEqual(computeBuildShardCount(9), 2);
assert.strictEqual(computeBuildShardCount(24), 2);
assert.strictEqual(computeBuildShardCount(25), 3);
assert.strictEqual(computeBuildShardCount(60), 3);
assert.strictEqual(computeBuildShardCount(61), 4);
assert.strictEqual(computeBuildShardCount(200, 4), 4);

// 2. computeTestShardCount
assert.strictEqual(
  computeTestShardCount({ projectCount: 0, totalWeight: 0, runWebgpuSlm: false, runMlTrainer: false }),
  0,
);
assert.strictEqual(
  computeTestShardCount({ projectCount: 0, totalWeight: 0, runWebgpuSlm: true, runMlTrainer: false }),
  1,
);
assert.strictEqual(
  computeTestShardCount({ projectCount: 0, totalWeight: 0, runWebgpuSlm: false, runMlTrainer: true }),
  1,
);
// Small PR: 2 light projects -> 1 shard
assert.strictEqual(computeTestShardCount({ projectCount: 2, totalWeight: 15 }), 1);
// Single heavy package (~180s) -> 2 shards
assert.strictEqual(computeTestShardCount({ projectCount: 1, totalWeight: 180 }), 2);
// Many light packages -> scales by count
assert.strictEqual(computeTestShardCount({ projectCount: 30, totalWeight: 120 }), 3);
// Full suite -> capped at maxShards=12
assert.strictEqual(computeTestShardCount({ projectCount: 200, totalWeight: 2000, maxShards: 12 }), 12);

// 3. makeShardMatrix always returns a non-empty JSON-safe array
assert.deepStrictEqual(makeShardMatrix(0), [1]);
assert.deepStrictEqual(makeShardMatrix(1), [1]);
assert.deepStrictEqual(makeShardMatrix(4), [1, 2, 3, 4]);

// 4. computeEffectiveProjectWeight discounts weights when skipNightly=true
const apiDir = path.join(repoRoot, "apps/api");
const lspDir = path.join(repoRoot, "packages/lsp");
assert.strictEqual(computeEffectiveProjectWeight("@modelscript/api", 600, apiDir, { skipNightly: false }), 600);
assert.ok(computeEffectiveProjectWeight("@modelscript/api", 600, apiDir, { skipNightly: true }) < 600);
assert.ok(computeEffectiveProjectWeight("@modelscript/lsp", 450, lspDir, { skipNightly: true }) < 450);

console.log("All plan-ci-shards unit tests passed!");
