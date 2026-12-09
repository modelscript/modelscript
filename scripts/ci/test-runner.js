// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeOptimalAllocation } from "./test-coordinator.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NIGHTLY_TEST_FILE_RE = /(?:^|[-.])(nightly|benchmark|benchmarks|scalability|stress|fuzz|soak|e2e)\.test\.ts$/;

function getDefaultConcurrency() {
  if (process.env.TEST_CONCURRENCY) return process.env.TEST_CONCURRENCY;
  if (process.env.CONCURRENCY) return process.env.CONCURRENCY;
  const alloc = computeOptimalAllocation({ targetCount: 1 });
  return String(alloc.workers);
}

/**
 * Universal ModelScript Test Runner wrapper.
 * Replaces duplicated 350-character npm test scripts across package manifests.
 *
 * Standard flags applied automatically:
 *  - mkdir -p coverage
 *  - --experimental-test-coverage
 *  - standard coverage excludes (dist, node_modules, tests, validation, as-gen, src-gen)
 *  - spec & lcov reporters
 *  - CTRF reporter
 *  - auto-detection of ./tests/test-setup.ts
 *  - auto-detection of tests/**\/*.test.ts or validation/**\/*.test.ts
 *
 * Usage:
 *  - node ../../scripts/ci/test-runner.js
 *  - node ../../scripts/ci/test-runner.js --timeout=120000 --concurrency=1
 *  - node ../../scripts/ci/test-runner.js tests/specific-file.test.ts
 */
export function runTests(argv = process.argv.slice(2)) {
  const cwd = process.cwd();
  const repoRoot = path.resolve(__dirname, "../..");
  const ctrfReporter = path.resolve(repoRoot, "scripts", "ci", "node-test-ctrf-reporter.cjs");

  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = "test";
  }

  // 1. Detect coverage requirements (opt-in locally, default in CI unless explicitly disabled)
  const explicitDisableCoverage = process.env.TEST_COVERAGE === "false" || process.env.COVERAGE === "false";
  let enableCoverage =
    !explicitDisableCoverage &&
    (Boolean(process.env.CI) || process.env.COVERAGE === "true" || process.env.TEST_COVERAGE === "true");

  // 2. Parse custom flags or supply standardized defaults
  const customArgs = [];
  const testFiles = [];
  let timeout = "60000";
  let concurrency = getDefaultConcurrency();
  let testShard = process.env.TEST_FILE_SHARD || null;
  const relCwd = path.relative(repoRoot, cwd).replace(/\\/g, "/");
  let isolation =
    process.env.TEST_ISOLATION === "none" || process.env.TEST_ISOLATION === "process"
      ? process.env.TEST_ISOLATION
      : relCwd.startsWith("languages/")
        ? "none"
        : "process";
  let hasImport = false;
  let hasTsConfig = false;
  let lcovDest = "coverage/lcov.info";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--coverage" || arg === "--experimental-test-coverage") {
      enableCoverage = true;
    } else if (arg === "--no-coverage") {
      enableCoverage = false;
    } else if (arg.startsWith("--test-isolation=") || arg.startsWith("--isolation=")) {
      const val = arg.split("=")[1];
      if (val === "none" || val === "process") isolation = val;
    } else if (arg === "--test-isolation" || arg === "--isolation") {
      const val = argv[++i];
      if (val === "none" || val === "process") isolation = val;
    } else if (arg.startsWith("--test-shard=")) {
      testShard = arg.split("=")[1] || null;
    } else if (arg === "--test-shard") {
      testShard = argv[++i] || null;
    } else if (arg.startsWith("--test-timeout=") || arg.startsWith("--timeout=")) {
      timeout = arg.split("=")[1];
    } else if (arg === "--timeout" || arg === "--test-timeout") {
      timeout = argv[++i];
    } else if (arg.startsWith("--test-concurrency=") || arg.startsWith("--concurrency=")) {
      // If coordinator explicitly assigned TEST_CONCURRENCY, keep coordinator's allocation
      if (!process.env.TEST_CONCURRENCY) {
        concurrency = arg.split("=")[1];
      }
    } else if (arg === "--concurrency" || arg === "--test-concurrency") {
      const val = argv[++i];
      if (!process.env.TEST_CONCURRENCY) {
        concurrency = val;
      }
    } else if (arg.startsWith("--shard=")) {
      // Nx pass-through flag for sharding projects across CI jobs: absorb so Node does not reject it
    } else if (arg === "--shard") {
      // Nx pass-through flag for sharding projects across CI jobs: absorb so Node does not reject it
      i++;
    } else if (
      arg.startsWith("--parallel=") ||
      arg.startsWith("--projects=") ||
      arg.startsWith("--output-style=") ||
      arg.startsWith("--base=") ||
      arg.startsWith("--head=") ||
      arg.startsWith("--exclude=") ||
      arg.startsWith("--configuration=") ||
      arg.startsWith("--runner=")
    ) {
      // Nx pass-through orchestration flags: absorb
    } else if (
      arg === "--parallel" ||
      arg === "--projects" ||
      arg === "--output-style" ||
      arg === "--base" ||
      arg === "--head" ||
      arg === "--exclude" ||
      arg === "--configuration" ||
      arg === "--runner"
    ) {
      // Nx pass-through orchestration flags: absorb
      i++;
    } else if (arg === "--skip-nx-cache" || arg === "--verbose" || arg === "--nxBail" || arg === "--no-cloud") {
      // Nx pass-through boolean flags: absorb
    } else if (arg.startsWith("--import=")) {
      customArgs.push(arg);
      hasImport = true;
    } else if (arg === "--import") {
      customArgs.push("--import", argv[++i]);
      hasImport = true;
    } else if (arg.startsWith("--tsconfig=")) {
      process.env.TSX_TSCONFIG_PATH = path.resolve(cwd, arg.split("=")[1]);
      hasTsConfig = true;
    } else if (arg === "--tsconfig") {
      process.env.TSX_TSCONFIG_PATH = path.resolve(cwd, argv[++i]);
      hasTsConfig = true;
    } else if (arg.startsWith("--lcov=")) {
      lcovDest = arg.split("=")[1];
    } else if (arg === "--lcov") {
      lcovDest = argv[++i];
    } else if (arg.startsWith("-")) {
      customArgs.push(arg);
    } else {
      testFiles.push(arg);
    }
  }

  if (enableCoverage) {
    fs.mkdirSync(path.join(cwd, "coverage"), { recursive: true });
  }

  process.env.TEST_TIMEOUT = timeout;

  // 3. Transparent AssemblyScript compiler caching across all tests
  const ascCachePath = path.resolve(repoRoot, "scripts", "build", "asc-cache.js");
  if (fs.existsSync(ascCachePath)) {
    customArgs.push("--import", ascCachePath);
  }

  // 4. Auto-detect test setup file and tsconfig if not explicitly passed
  if (!hasImport && fs.existsSync(path.join(cwd, "tests", "test-setup.ts"))) {
    customArgs.push("--import", "./tests/test-setup.ts");
  }
  if (!hasTsConfig && fs.existsSync(path.join(cwd, "tests", "tsconfig.json"))) {
    process.env.TSX_TSCONFIG_PATH = path.join(cwd, "tests", "tsconfig.json");
  } else if (!hasTsConfig && fs.existsSync(path.join(cwd, "validation", "tsconfig.json"))) {
    process.env.TSX_TSCONFIG_PATH = path.join(cwd, "validation", "tsconfig.json");
  }

  // 5. Default test discovery pattern if no files specified
  const skipNightly = process.env.CI_SKIP_NIGHTLY_TESTS === "true";
  const walkDirTests = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith("scratch")) out.push(...walkDirTests(full));
      } else if (
        entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".e2e.test.ts") &&
        !entry.name.endsWith("-browser.test.ts") &&
        !(skipNightly && NIGHTLY_TEST_FILE_RE.test(entry.name))
      ) {
        out.push(path.relative(cwd, full).replace(/\\/g, "/"));
      }
    }
    return out;
  };

  if (testFiles.length === 0) {
    if (fs.existsSync(path.join(cwd, "tests"))) {
      if (process.env.RUN_E2E === "true") {
        testFiles.push("tests/**/*.test.ts");
      } else {
        // Discover tests excluding *.e2e.test.ts (which require Playwright/Chromium and run in e2e_smoke)
        testFiles.push(...walkDirTests(path.join(cwd, "tests")));
      }
    } else if (fs.existsSync(path.join(cwd, "validation"))) {
      if (skipNightly) {
        testFiles.push(...walkDirTests(path.join(cwd, "validation")));
      } else {
        testFiles.push("validation/**/*.test.ts");
      }
    }
    if (testFiles.length === 0) {
      console.log("No matching tests to run (filtered by CI_SKIP_NIGHTLY_TESTS).");
      return;
    }
  }

  const coverageArgs = enableCoverage
    ? [
        "--experimental-test-coverage",
        "--test-coverage-exclude=**/dist/**",
        "--test-coverage-exclude=**/node_modules/**",
        "--test-coverage-exclude=**/tests/**",
        "--test-coverage-exclude=**/validation/**",
        "--test-coverage-exclude=**/as-gen/**",
        "--test-coverage-exclude=**/src-gen/**",
        "--test-coverage-exclude=**/build/**",
        "--test-reporter=lcov",
        `--test-reporter-destination=${lcovDest}`,
      ]
    : [];

  const tsxPath = path.resolve(repoRoot, "node_modules", ".bin", "tsx");
  const execArgs = [
    "--test",
    "--test-force-exit",
    `--test-isolation=${isolation}`,
    ...(testShard ? [`--test-shard=${testShard}`] : []),
    `--test-concurrency=${concurrency}`,
    `--test-timeout=${timeout}`,
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${ctrfReporter}`,
    "--test-reporter-destination=stdout",
    ...coverageArgs,
    ...customArgs,
    ...testFiles,
  ];

  let exitCode = 0;
  try {
    execFileSync(tsxPath, execArgs, { stdio: "inherit", cwd });
  } catch (err) {
    exitCode = err.status ?? 1;
  } finally {
    if (enableCoverage) {
      try {
        const lcovAbsPath = path.resolve(cwd, lcovDest);
        if (fs.existsSync(lcovAbsPath)) {
          const rawLcov = fs.readFileSync(lcovAbsPath, "utf8");
          const normalizedLcov = rawLcov
            .split(/\r?\n/)
            .map((line) => {
              if (line.startsWith("SF:")) {
                const origSf = line.slice(3).trim();
                const absSf = path.isAbsolute(origSf) ? origSf : path.resolve(cwd, origSf);
                const relToRoot = path.relative(repoRoot, absSf).replace(/\\/g, "/");
                if (!relToRoot.startsWith("..")) {
                  return `SF:${relToRoot}`;
                }
              }
              return line;
            })
            .join("\n");
          fs.writeFileSync(lcovAbsPath, normalizedLcov, "utf8");

          const pkgJsonPath = path.join(cwd, "package.json");
          if (fs.existsSync(pkgJsonPath)) {
            const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
            if (pkg.name) {
              const pkgSafeName = pkg.name.replace(/[@/]/g, "-").replace(/^-+/, "");
              const namedLcovPath = path.join(path.dirname(lcovAbsPath), `lcov-${pkgSafeName}.info`);
              if (namedLcovPath !== lcovAbsPath) {
                fs.writeFileSync(namedLcovPath, normalizedLcov, "utf8");
              }
            }
          }
        }
      } catch {}
    }
  }
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runTests();
}
