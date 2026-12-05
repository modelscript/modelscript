// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { buildEnvForMode, parseArgs, resolveStages, VALID_STAGES } from "./run-ci.mjs";

// 1. parseArgs defaults and flags
assert.deepStrictEqual(parseArgs([]), {
  mode: "pr",
  stage: "all",
  base: "",
  clean: false,
  skipE2e: false,
  dryRun: false,
  help: false,
});

assert.deepStrictEqual(
  parseArgs(["--mode=main", "--stage=hygiene,lint", "--base=origin/main", "--clean", "--skip-e2e", "--dry-run"]),
  {
    mode: "main",
    stage: "hygiene,lint",
    base: "origin/main",
    clean: true,
    skipE2e: true,
    dryRun: true,
    help: false,
  },
);

assert.throws(() => parseArgs(["--mode=bogus"]), /Invalid --mode/);
assert.throws(() => parseArgs(["--unknown-flag"]), /Unknown option/);

// 2. resolveStages
assert.deepStrictEqual(resolveStages("all"), VALID_STAGES);
assert.deepStrictEqual(resolveStages("hygiene,lint,hygiene"), ["hygiene", "lint"]);
assert.throws(() => resolveStages("hygiene,nope"), /Invalid stage/);

// 3. buildEnvForMode parity with .github/workflows/ci.yml
const prEnv = buildEnvForMode("pr", {});
assert.strictEqual(prEnv.CI, "true");
assert.strictEqual(prEnv.NODE_ENV, "test");
assert.strictEqual(prEnv.TEST_COVERAGE, "false");
assert.strictEqual(prEnv.CI_SKIP_NIGHTLY_TESTS, "true");
assert.strictEqual(prEnv.MS_WASM_OPT, "fast");

const mainEnv = buildEnvForMode("main", {});
assert.strictEqual(mainEnv.TEST_COVERAGE, "false");
assert.strictEqual(mainEnv.CI_SKIP_NIGHTLY_TESTS, "false");
assert.strictEqual(mainEnv.MS_WASM_OPT, "full");

const fullEnv = buildEnvForMode("full", {});
assert.strictEqual(fullEnv.TEST_COVERAGE, "true");
assert.strictEqual(fullEnv.CI_SKIP_NIGHTLY_TESTS, "false");
assert.strictEqual(fullEnv.MS_WASM_OPT, "full");

console.log("All run-ci unit tests passed!");
