#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Local & CI Pipeline Runner for ModelScript.
 *
 * Mirrors `.github/workflows/ci.yml` environment variables, path filters, and
 * execution stages so running `pnpm ci:pr` or `pnpm ci:main` locally produces
 * the same verification behavior as GitHub Actions.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

export const VALID_MODES = ["pr", "main", "full"];
export const VALID_STAGES = ["hygiene", "lint", "build", "test", "modelica", "e2e", "rlvr"];

const DOCS_RE = /(^apps\/docs\/|^apps\/cli\/|^packages\/mcp\/|^package\.json$|^languages\/modelica\/src\/errors\.ts)/;
const IDE_RE = /^(apps\/ide\/|packages\/ide\/|packages\/lsp\/|packages\/ide-packager\/)/;
const MODELICA_COMPILER_RE =
  /(^languages\/modelica\/|^packages\/dsl\/|^packages\/runtime\/|^packages\/simulate\/|\.mo$)/;
const E2E_RE =
  /^(apps\/cli\/|apps\/api\/|apps\/web\/|packages\/canvas\/|packages\/dsl\/|packages\/editor\/|packages\/embed\/|packages\/runtime\/|packages\/exchange\/|package\.json$|pnpm-lock\.yaml$)/;
const RLVR_RE =
  /^(packages\/rlvr-core\/|packages\/runtime\/src\/ml\/rlvr-|python\/rlvr-py\/|packages\/examples\/rlvr-|packages\/editor\/src\/workbench\/panels\/ModelScriptRlvrSandboxPanel\.tsx$|apps\/cli\/src\/commands\/rlvr|apps\/api\/src\/routes\/rlvr\.ts$|apps\/api\/src\/services\/rlvr-publish-ci\.ts$|apps\/web\/src\/pages\/RlvrEnvsHubPage\.tsx$)/;

const MODELICA_PR_SMOKE_SUITES = [
  "OpenModelica/flattening/modelica/types",
  "OpenModelica/flattening/modelica/packages",
  "OpenModelica/flattening/modelica/extends",
  "OpenModelica/flattening/modelica/equations",
  "OpenModelica/flattening/modelica/connectors",
];

const RLVR_FLAGSHIP_ENVS = [
  "packages/examples/rlvr-buck-controller",
  "packages/examples/rlvr-sensor-bracket",
  "packages/examples/rlvr-active-filter",
  "packages/examples/rlvr-grid-redispatch",
  "packages/examples/rlvr-acsl-migration",
];

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    mode: "pr",
    stage: "all",
    base: "",
    clean: false,
    skipE2e: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg.startsWith("--mode=")) {
      opts.mode = arg.slice("--mode=".length);
    } else if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg.startsWith("--stage=")) {
      opts.stage = arg.slice("--stage=".length);
    } else if (arg === "--stage" && argv[i + 1]) {
      opts.stage = argv[++i];
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length);
    } else if (arg === "--base" && argv[i + 1]) {
      opts.base = argv[++i];
    } else if (arg === "--clean") {
      opts.clean = true;
    } else if (arg === "--skip-e2e") {
      opts.skipE2e = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!VALID_MODES.includes(opts.mode)) {
    throw new Error(`Invalid --mode '${opts.mode}'. Expected one of: ${VALID_MODES.join(", ")}`);
  }
  return opts;
}

export function resolveStages(stageArg = "all") {
  if (!stageArg || stageArg === "all") {
    return [...VALID_STAGES];
  }
  const requested = stageArg
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of requested) {
    if (!VALID_STAGES.includes(s)) {
      throw new Error(`Invalid stage '${s}'. Expected one of: all, ${VALID_STAGES.join(", ")}`);
    }
  }
  return Array.from(new Set(requested));
}

export function buildEnvForMode(mode = "pr", baseEnv = process.env) {
  const isPR = mode === "pr";
  const isFull = mode === "full";
  return {
    ...baseEnv,
    CI: "true",
    NODE_ENV: "test",
    NX_TUI: "false",
    TEST_COVERAGE: isFull ? "true" : "false",
    CI_SKIP_NIGHTLY_TESTS: isPR ? "true" : "false",
    MS_WASM_OPT: isPR ? "fast" : "full",
  };
}

export function detectDefaultBaseRef(cwd = repoRoot) {
  const branchRes = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
  });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : "HEAD";
  if (branch !== "main" && branch !== "master") {
    for (const candidate of ["origin/main", "main"]) {
      const check = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd, encoding: "utf8" });
      if (check.status === 0) return candidate;
    }
  }
  return "HEAD~1";
}

function getChangedFiles(baseRef, cwd = repoRoot) {
  const diff = spawnSync("git", ["diff", "--name-only", baseRef], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
  });
  if (diff.status !== 0 || !diff.stdout) return [];
  return diff.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function runStep(label, cmd, args, { env, cwd = repoRoot, dryRun = false }) {
  const rendered = [cmd, ...args].join(" ");
  if (dryRun) {
    console.log(`[dry-run] (${label}) ${rendered}`);
    return;
  }
  console.log(`\n==> [${label}] ${rendered}`);
  const res = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`Step '${label}' failed with exit code ${res.status ?? 1}`);
  }
}

function printHelp() {
  console.log(`Usage: node scripts/ci/run-ci.mjs [options]

Options:
  --mode=pr|main|full   CI parity mode (default: pr)
  --stage=<csv>         Comma-separated stages: all or ${VALID_STAGES.join(",")}
  --base=<ref>          Git base ref for affected checks (default: origin/main or HEAD~1)
  --clean               Pass --skip-nx-cache to Nx commands (catches stale local dist bugs)
  --skip-e2e            Skip Playwright/Chromium E2E smoke tests
  --dry-run             Print resolved env and commands without running them
  -h, --help            Show this help message`);
}

export function runCi(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const stages = resolveStages(opts.stage);
  const baseRef = opts.base || detectDefaultBaseRef(repoRoot);
  const env = buildEnvForMode(opts.mode);
  const nxMode = opts.mode === "full" ? "run-many" : "affected";
  const skipCacheArgs = opts.clean ? ["--skip-nx-cache"] : [];
  const baseArgs = nxMode === "affected" ? [`--base=${baseRef}`] : [];
  const changedFiles = getChangedFiles(baseRef, repoRoot);

  const skipNightlyFlag = env.CI_SKIP_NIGHTLY_TESTS === "1" ? "1" : "0";
  const testCoverageFlag = env.TEST_COVERAGE === "1" ? "1" : "0";
  const wasmOptFlag = env.MS_WASM_OPT === "1" ? "1" : "0";
  console.log(
    `[run-ci] mode=${opts.mode} stages=${stages.join(",")} base=${baseRef} clean=${opts.clean} ` +
      `CI_SKIP_NIGHTLY_TESTS=${skipNightlyFlag} TEST_COVERAGE=${testCoverageFlag} MS_WASM_OPT=${wasmOptFlag}`,
  );

  for (const stage of stages) {
    if (stage === "hygiene") {
      runStep("hygiene:repo-doctor", "pnpm", ["run", "lint:repo"], { env, dryRun: opts.dryRun });
      runStep("hygiene:zero-egress", "npx", ["tsx", "scripts/ops/verify-airgap-zero-egress.ts", "--json"], {
        env,
        dryRun: opts.dryRun,
      });
      runStep("hygiene:dsl-templates", "pnpm", ["--filter", "@modelscript/dsl", "run", "build:templates"], {
        env,
        dryRun: opts.dryRun,
      });
      runStep("hygiene:root-tsc", "npx", ["tsc", "--noEmit"], {
        env: { ...env, NODE_OPTIONS: env.NODE_OPTIONS || "--max-old-space-size=12288" },
        dryRun: opts.dryRun,
      });
      runStep("hygiene:lint-scripts", "pnpm", ["run", "lint:scripts"], { env, dryRun: opts.dryRun });
      runStep("hygiene:std-layers", "pnpm", ["run", "lint:std-layers"], { env, dryRun: opts.dryRun });
    } else if (stage === "lint") {
      const lintEnv = { ...env, NODE_OPTIONS: env.NODE_OPTIONS || "--max-old-space-size=12288" };
      runStep(
        "lint:nx",
        "node",
        ["scripts/ci/nx-coordinator.js", nxMode, "-t", "lint", ...baseArgs, ...skipCacheArgs],
        {
          env: lintEnv,
          dryRun: opts.dryRun,
        },
      );
      runStep(
        "typecheck:nx",
        "node",
        ["scripts/ci/nx-coordinator.js", nxMode, "-t", "typecheck", ...baseArgs, ...skipCacheArgs],
        { env: lintEnv, dryRun: opts.dryRun },
      );
    } else if (stage === "build") {
      runStep(
        "build:nx",
        "node",
        ["scripts/ci/nx-coordinator.js", nxMode, "-t", "build", ...baseArgs, ...skipCacheArgs],
        { env, dryRun: opts.dryRun },
      );
      runStep("build:verify-dist", "pnpm", ["run", "verify:dist"], { env, dryRun: opts.dryRun });
      runStep("build:verify-pack", "pnpm", ["run", "verify:pack"], { env, dryRun: opts.dryRun });
      runStep("build:export-compliance", "pnpm", ["run", "audit:export-compliance"], { env, dryRun: opts.dryRun });
      runStep("build:pqc-compliance", "pnpm", ["run", "audit:pqc-compliance"], { env, dryRun: opts.dryRun });
      runStep("build:api-types", "pnpm", ["run", "check:api-types"], { env, dryRun: opts.dryRun });
      const webIndexPath = path.join(repoRoot, "apps/web/dist/index.html");
      if (opts.dryRun || fs.existsSync(webIndexPath)) {
        runStep("build:web-budget", "node", ["scripts/ci/check-web-bundle-budget.mjs"], { env, dryRun: opts.dryRun });
      }
      if (opts.mode !== "pr" || changedFiles.some((f) => DOCS_RE.test(f))) {
        runStep("build:docs-check", "pnpm", ["--filter", "@modelscript/docs", "run", "check"], {
          env,
          dryRun: opts.dryRun,
        });
        runStep("build:docs-bundle", "pnpm", ["--filter", "@modelscript/docs", "run", "build"], {
          env: { ...env, DOCS_SKIP_BUILD_END: "1", NODE_OPTIONS: "--max-old-space-size=8192" },
          dryRun: opts.dryRun,
        });
      }
      if (opts.mode !== "pr" || changedFiles.some((f) => IDE_RE.test(f))) {
        runStep("build:ide-packager", "pnpm", ["--filter", "@modelscript/ide-packager", "run", "build"], {
          env,
          dryRun: opts.dryRun,
        });
        runStep(
          "build:ide-extension",
          "npx",
          ["tsx", "apps/ide/scripts/build-extension.ts", "--outdir", "apps/ide/dist/extension"],
          { env, dryRun: opts.dryRun },
        );
        const vsixOutDir = path.join(repoRoot, "apps/ide/dist/extension");
        runStep("build:vsix", "npx", ["--yes", "@vscode/vsce@3.3.2", "package", "--no-dependencies"], {
          env,
          cwd: vsixOutDir,
          dryRun: opts.dryRun,
        });
        if (!opts.dryRun) {
          const vsixFile = fs.readdirSync(vsixOutDir).find((f) => f.endsWith(".vsix"));
          if (!vsixFile) {
            throw new Error("Slim VSIX packaging failed: no .vsix file produced in apps/ide/dist/extension");
          }
          const vsixBytes = fs.statSync(path.join(vsixOutDir, vsixFile)).size;
          if (vsixBytes > 41943040) {
            throw new Error(`Slim VSIX (${vsixFile}) exceeds 40 MB CI size cap (${vsixBytes} bytes)`);
          }
          console.log(`[run-ci] ✓ Slim VSIX (${vsixFile}): ${vsixBytes} bytes (<= 40 MB)`);
        }
      }
    } else if (stage === "test") {
      runStep("test:unit", "node", ["scripts/ci/test-coordinator.js", nxMode, ...baseArgs, ...skipCacheArgs], {
        env,
        dryRun: opts.dryRun,
      });
      if (opts.mode === "full") {
        runStep(
          "test:coverage-gate",
          "node",
          [
            "--experimental-strip-types",
            "scripts/ci/consolidate-coverage.ts",
            "--dir=.",
            "--output-lcov=coverage/lcov-consolidated.info",
            "--output-json=coverage/coverage-summary.json",
            "--threshold=55",
          ],
          { env, dryRun: opts.dryRun },
        );
      }
    } else if (stage === "modelica") {
      const runModelica = opts.mode === "full" || changedFiles.some((f) => MODELICA_COMPILER_RE.test(f));
      if (!runModelica) {
        console.log("[run-ci] Skipping modelica (no compiler/testsuite changes detected).");
        continue;
      }
      if (opts.mode === "pr") {
        runStep("modelica:pr-smoke", "npm", ["run", "test:modelica:js", "--", ...MODELICA_PR_SMOKE_SUITES], {
          env,
          dryRun: opts.dryRun,
        });
      } else {
        runStep("modelica:full-js", "npm", ["run", "test:modelica:js"], { env, dryRun: opts.dryRun });
      }
    } else if (stage === "e2e") {
      if (opts.skipE2e) {
        console.log("[run-ci] Skipping e2e (--skip-e2e).");
        continue;
      }
      const runE2e = opts.mode === "full" || changedFiles.some((f) => E2E_RE.test(f));
      if (!runE2e) {
        console.log("[run-ci] Skipping e2e (no E2E-relevant changes detected).");
        continue;
      }
      runStep(
        "e2e:cli-roundtrip",
        "npx",
        ["tsx", "--test", "apps/cli/tests/polyglot-publish-install-roundtrip.test.ts"],
        {
          env,
          dryRun: opts.dryRun,
        },
      );
      runStep("e2e:canvas", "npx", ["tsx", "--test", "packages/canvas/tests/chromium-canvas-e2e.test.ts"], {
        env,
        dryRun: opts.dryRun,
      });
      runStep("e2e:editor-launch", "npx", ["tsx", "--test", "apps/web/tests/editor-launch-smoke.e2e.test.ts"], {
        env,
        dryRun: opts.dryRun,
      });
    } else if (stage === "rlvr") {
      const runRlvr = opts.mode === "full" || changedFiles.some((f) => RLVR_RE.test(f));
      if (!runRlvr) {
        console.log("[run-ci] Skipping rlvr (no RLVR-relevant changes detected).");
        continue;
      }
      runStep("rlvr:runtime-tests", "node", ["../../scripts/ci/test-runner.js", "tests/rlvr-*.test.ts"], {
        env,
        cwd: path.join(repoRoot, "packages/runtime"),
        dryRun: opts.dryRun,
      });
      runStep(
        "rlvr:editor-tests",
        "node",
        ["../../scripts/ci/test-runner.js", "--tsconfig", "tsconfig.json", "tests/rlvr-*.test.ts"],
        {
          env,
          cwd: path.join(repoRoot, "packages/editor"),
          dryRun: opts.dryRun,
        },
      );
      runStep(
        "rlvr:cli-tests",
        "node",
        ["../../scripts/ci/test-runner.js", "--timeout=120000", "tests/rlvr-*.test.ts"],
        {
          env,
          cwd: path.join(repoRoot, "apps/cli"),
          dryRun: opts.dryRun,
        },
      );
      runStep("rlvr:api-tests", "node", ["../../scripts/ci/test-runner.js", "tests/rlvr-*.test.ts"], {
        env,
        cwd: path.join(repoRoot, "apps/api"),
        dryRun: opts.dryRun,
      });
      for (const envDir of RLVR_FLAGSHIP_ENVS) {
        runStep(`rlvr:ci:${path.basename(envDir)}`, "node", ["apps/cli/dist/main.js", "rlvr", "ci", envDir], {
          env,
          dryRun: opts.dryRun,
        });
      }
      runStep("rlvr:python-sdk", "python3", ["-m", "unittest", "python/rlvr-py/tests/test_rlvr_sdk.py", "-v"], {
        env: { ...env, PYTHONPATH: "python/rlvr-py" },
        dryRun: opts.dryRun,
      });
      runStep("rlvr:daemon-dry-run", "node", ["python/rlvr-py/scripts/build_daemon_binary.mjs", "--dry-run"], {
        env,
        dryRun: opts.dryRun,
      });
      runStep(
        "rlvr:grpo-smoke",
        "python3",
        ["python/rlvr-py/examples/grpo_smoke_train.py", "--steps", "3", "--group-size", "4"],
        { env, dryRun: opts.dryRun },
      );
    }
  }

  console.log("\n[run-ci] ✓ All selected CI stages completed.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  try {
    runCi();
  } catch (err) {
    console.error(`\n[run-ci] ✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
