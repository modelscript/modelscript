#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dynamic Test Resource Coordinator for ModelScript Monorepo.
 *
 * Dynamically computes the optimal two-tier parallelism:
 *   1. Task parallelism (P): How many package test targets Nx executes concurrently.
 *   2. Worker concurrency (W): How many test files each package executes concurrently via node:test.
 *
 * Constraints:
 *   - Total instantaneous workers (P * W) <= available CPU cores.
 *   - Total worker memory footprint <= (free memory - OS/system reserve).
 *   - Prevents memory thrashing / OOM on constrained machines and eliminates core underutilization on large machines.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const NIGHTLY_TEST_FILE_RE =
  /(?:^|[-.])(nightly|benchmark|benchmarks|scalability|stress|fuzz|soak|e2e)\.test\.ts$/;
const repoRoot = path.resolve(__dirname, "../..");
const nxBin = fs.existsSync(path.resolve(repoRoot, "node_modules", "nx", "bin", "nx.js"))
  ? path.resolve(repoRoot, "node_modules", "nx", "bin", "nx.js")
  : path.resolve(repoRoot, "node_modules", "nx", "dist", "bin", "nx.js");

export function getAvailableMemory() {
  if (process.platform === "linux") {
    try {
      const data = fs.readFileSync("/proc/meminfo", "utf8");
      const match = data.match(/MemAvailable:\s+(\d+)\s+kB/);
      if (match) {
        return parseInt(match[1], 10) * 1024;
      }
    } catch {}
  }
  return typeof os.freemem === "function" ? os.freemem() : 4e9;
}

export function computeOptimalAllocation(options = {}) {
  const cpus =
    options.cpus ??
    (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus()?.length || 2);
  const freeMem = options.freeMem ?? getAvailableMemory();
  const totalMem = options.totalMem ?? (typeof os.totalmem === "function" ? os.totalmem() : 8e9);
  const targetCount = options.targetCount ?? null;

  // Typical memory footprint of a tsx + V8 + WASM test worker: ~750 MB working set.
  const workerMemBytes = options.workerMemBytes ?? 750 * 1024 * 1024;

  // Reserve RAM for OS, disk buffers, and the Nx coordinator (15% of free RAM, clamped [500MB, 2GB]).
  const reserveMem = Math.min(2e9, Math.max(500e6, freeMem * 0.15));
  const effectiveAvailMem = Math.max(0, freeMem - reserveMem);
  const memWorkers = Math.max(1, Math.floor(effectiveAvailMem / workerMemBytes));

  // Global worker ceiling that will not overcommit CPU or exhaust RAM
  const totalBudget = Math.max(1, Math.min(cpus, memWorkers));

  let tasks;
  let workers;

  if (options.userTasks && options.userWorkers) {
    tasks = options.userTasks;
    workers = options.userWorkers;
  } else if (options.userTasks) {
    tasks = options.userTasks;
    workers = Math.max(1, Math.floor(totalBudget / tasks));
  } else if (options.userWorkers) {
    workers = options.userWorkers;
    tasks = Math.max(1, Math.floor(totalBudget / workers));
  } else if (targetCount === 1) {
    // Single package targeted: give all concurrency to intra-task workers (capped at 12 to avoid fs contention)
    tasks = 1;
    workers = options.isolationNoneOnly ? 1 : Math.min(totalBudget, 12);
  } else if (options.isolationNoneOnly) {
    // All targeted packages run in-process (--test-isolation=none): maximize parallel package tasks
    tasks = Math.max(1, Math.min(targetCount || totalBudget, totalBudget));
    workers = 1;
  } else {
    // Multi-package run: balanced factorization
    // P = clamp(floor(sqrt(totalBudget)), 2, totalBudget)
    const idealTasks = Math.floor(Math.sqrt(totalBudget));
    const taskCeiling = targetCount ? Math.min(targetCount, totalBudget) : totalBudget;
    tasks = Math.max(1, Math.min(taskCeiling, Math.max(totalBudget >= 4 ? 2 : 1, idealTasks)));
    workers = Math.max(1, Math.floor(totalBudget / tasks));
  }

  return {
    cpus,
    freeMemMB: Math.round(freeMem / 1024 / 1024),
    totalMemMB: Math.round(totalMem / 1024 / 1024),
    totalBudget,
    tasks,
    workers,
    totalConcurrency: tasks * workers,
  };
}

export function buildWorkspaceTestProjectMap() {
  const map = new Map();
  const pnpmWorkspacePath = path.join(repoRoot, "pnpm-workspace.yaml");
  let patterns = ["apps/*", "apps/ide/github-fs", "ee", "packages/*", "packages/examples/*", "languages/*"];
  try {
    if (fs.existsSync(pnpmWorkspacePath)) {
      const yaml = fs.readFileSync(pnpmWorkspacePath, "utf8");
      const parsed = [];
      let inPackages = false;
      for (const rawLine of yaml.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === "packages:") {
          inPackages = true;
          continue;
        }
        if (inPackages) {
          if (line.startsWith("-")) {
            const entry = line
              .replace(/^-\s*/, "")
              .replace(/^["']|["']$/g, "")
              .trim();
            if (entry) parsed.push(entry);
          } else if (line && !line.startsWith("#")) {
            break;
          }
        }
      }
      if (parsed.length > 0) {
        patterns = parsed;
      }
    }
  } catch {}

  const checkPkgDir = (pkgDir) => {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg.name && pkg.scripts && pkg.scripts.test) {
        map.set(pkg.name, pkgDir);
      }
    } catch {}
  };

  for (const pattern of patterns) {
    if (pattern.endsWith("/*")) {
      const groupDir = path.join(repoRoot, pattern.slice(0, -2));
      if (!fs.existsSync(groupDir)) continue;
      for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          checkPkgDir(path.join(groupDir, entry.name));
        }
      }
    } else {
      checkPkgDir(path.join(repoRoot, pattern));
    }
  }
  return map;
}

function countTestFiles(dir, { skipNightly = false } = {}) {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "build" || entry.name === ".cache") {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        count += countTestFiles(fullPath, { skipNightly });
      } else if (entry.isFile() && (entry.name.endsWith(".test.ts") || entry.name.startsWith("test-"))) {
        if (
          skipNightly &&
          (NIGHTLY_TEST_FILE_RE.test(entry.name) ||
            entry.name.endsWith(".e2e.test.ts") ||
            entry.name.endsWith("-browser.test.ts"))
        ) {
          continue;
        }
        count++;
      }
    }
  } catch {}
  return count;
}

export function computeEffectiveProjectWeight(name, baseWeight, pkgDir, { skipNightly = false } = {}) {
  if (!skipNightly || !pkgDir) return baseWeight;
  const testsDir = path.join(pkgDir, "tests");
  const valDir = path.join(pkgDir, "validation");
  const total = countTestFiles(testsDir) + countTestFiles(valDir);
  const active = countTestFiles(testsDir, { skipNightly: true }) + countTestFiles(valDir, { skipNightly: true });
  if (total > 0 && active < total) {
    return Math.max(1, Math.round(baseWeight * Math.max(0.25, (active / total) * 0.75)));
  }
  return baseWeight;
}

let cachedDurations = null;
export function loadProjectDurations() {
  if (cachedDurations) return cachedDurations;
  const durationsPath = path.resolve(__dirname, "test-durations.json");
  try {
    if (fs.existsSync(durationsPath)) {
      cachedDurations = JSON.parse(fs.readFileSync(durationsPath, "utf8"));
      return cachedDurations;
    }
  } catch {}
  return {};
}

export function partitionProjectsIntoShards(
  projects,
  totalShards,
  projectDirMap = buildWorkspaceTestProjectMap(),
  durationsMap = loadProjectDurations(),
  options = {},
) {
  const splitHeavy = Boolean(options.splitHeavy) && totalShards > 1;
  const skipNightly = options.skipNightly ?? process.env.CI_SKIP_NIGHTLY_TESTS === "true";
  const weighted = projects.map((name) => {
    let weight = durationsMap ? durationsMap[name] : undefined;
    const pkgDir = projectDirMap.get(name);
    if (typeof weight !== "number" || weight <= 0) {
      if (pkgDir) {
        const testsCount =
          countTestFiles(path.join(pkgDir, "tests"), { skipNightly }) +
          countTestFiles(path.join(pkgDir, "validation"), { skipNightly });
        // Fallback: in-process language suites average ~0.5s/file; isolated suites ~4s/file
        const perFileSec = isPackageIsolationNone(pkgDir) ? 0.5 : 4;
        weight = Math.max(1, Math.round(testsCount * perFileSec));
      } else {
        weight = 1;
      }
    } else {
      weight = computeEffectiveProjectWeight(name, weight, pkgDir, { skipNightly });
    }
    return { name, weight: Math.round(weight), pkgDir };
  });

  const totalWeight = weighted.reduce((sum, w) => sum + w.weight, 0);
  const avgShardWeight = totalShards > 0 ? totalWeight / totalShards : totalWeight;
  const heavyThreshold = Math.max(60, avgShardWeight * 1.15);

  const items = [];
  for (const entry of weighted) {
    if (splitHeavy && entry.weight > heavyThreshold && entry.pkgDir) {
      const testsCount =
        countTestFiles(path.join(entry.pkgDir, "tests"), { skipNightly }) +
        countTestFiles(path.join(entry.pkgDir, "validation"), { skipNightly });
      if (testsCount >= 4) {
        const chunkCount = Math.min(
          totalShards,
          testsCount,
          Math.max(2, Math.ceil(entry.weight / Math.max(45, avgShardWeight))),
        );
        const chunkWeight = Math.max(1, Math.round(entry.weight / chunkCount));
        for (let i = 1; i <= chunkCount; i++) {
          items.push({ name: entry.name, weight: chunkWeight, fileShard: `${i}/${chunkCount}` });
        }
        continue;
      }
    }
    items.push({ name: entry.name, weight: entry.weight, fileShard: null });
  }

  // Sort deterministically: largest test chunks first, tie-break alphabetically
  items.sort(
    (a, b) =>
      b.weight - a.weight || a.name.localeCompare(b.name) || (a.fileShard || "").localeCompare(b.fileShard || ""),
  );

  const shards = Array.from({ length: totalShards }, () => ({ weight: 0, projects: [], items: [] }));
  for (const item of items) {
    let bestIdx = 0;
    for (let i = 1; i < totalShards; i++) {
      if (
        shards[i].weight < shards[bestIdx].weight ||
        (shards[i].weight === shards[bestIdx].weight && shards[i].items.length < shards[bestIdx].items.length)
      ) {
        bestIdx = i;
      }
    }
    shards[bestIdx].items.push(item);
    if (!shards[bestIdx].projects.includes(item.name)) {
      shards[bestIdx].projects.push(item.name);
    }
    shards[bestIdx].weight += item.weight;
  }

  return shards;
}

function isPackageIsolationNone(pkgDir) {
  if (!pkgDir) return false;
  const rel = path.relative(repoRoot, pkgDir).replace(/\\/g, "/");
  if (!rel.startsWith("languages/")) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    return !String(pkg.scripts?.test || "").includes("--test-isolation=process");
  } catch {
    return true;
  }
}

function runCommandAsync(cmd, args, options, timeoutMs = Number(process.env.TEST_TASK_TIMEOUT_MS) || 25 * 60 * 1000) {
  return new Promise((resolve) => {
    const isDetached = process.platform !== "win32";
    const child = spawn(cmd, args, { ...options, detached: isDetached, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let settled = false;

    const append = (chunk) => {
      output += chunk.toString();
      if (output.length > 512 * 1024) {
        output = output.slice(-512 * 1024);
      }
    };

    const killChildTree = () => {
      if (isDetached && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      try {
        child.kill("SIGKILL");
      } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const onParentSignal = (sig) => {
      killChildTree();
      process.off("SIGINT", onParentSignal);
      process.off("SIGTERM", onParentSignal);
      process.kill(process.pid, sig);
    };
    process.on("SIGINT", onParentSignal);
    process.on("SIGTERM", onParentSignal);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off("SIGINT", onParentSignal);
      process.off("SIGTERM", onParentSignal);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            killChildTree();
            finish({
              status: 124,
              output: `${output}\n[test-coordinator] Timed out after ${Math.round(timeoutMs / 1000)}s`,
            });
          }, timeoutMs)
        : null;
    timer?.unref();

    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      finish({ status: 1, output: `${output}\n${err.message}` });
    });
    child.on("exit", (code, signal) => {
      finish({ status: code ?? (signal ? 1 : 0), output });
    });
  });
}

async function runItemsDirectPool(items, projectDirMap, concurrency, baseEnv) {
  let nextIdx = 0;
  const failures = [];
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const depBuildPromises = new Map();

  const ensureWorkspaceDepBuilt = (depName, visiting = new Set()) => {
    if (depBuildPromises.has(depName)) return depBuildPromises.get(depName);
    if (visiting.has(depName)) return Promise.resolve({ status: 0, output: "" });
    const p = (async () => {
      const depDir = projectDirMap.get(depName);
      if (!depDir) return { status: 0, output: "" };
      const hasOutput =
        depName === "@modelscript/mcp"
          ? fs.existsSync(path.join(depDir, "dist", "index.js"))
          : fs.existsSync(path.join(depDir, "dist")) || fs.existsSync(path.join(depDir, "build"));
      if (hasOutput) return { status: 0, output: "" };

      let depPkg = {};
      try {
        depPkg = JSON.parse(fs.readFileSync(path.join(depDir, "package.json"), "utf8"));
      } catch {}
      if (!depPkg.scripts?.build) return { status: 0, output: "" };

      const nextVisiting = new Set(visiting);
      nextVisiting.add(depName);
      const workspaceDeps = new Set([
        ...Object.keys(depPkg.dependencies ?? {}),
        ...Object.keys(depPkg.devDependencies ?? {}),
        ...Object.keys(depPkg.optionalDependencies ?? {}),
      ]);
      for (const subDep of workspaceDeps) {
        if (!subDep.startsWith("@modelscript/") || !projectDirMap.has(subDep)) continue;
        const subRes = await ensureWorkspaceDepBuilt(subDep, nextVisiting);
        if (subRes.status !== 0) return subRes;
      }

      console.log(
        `[test-coordinator] 🔨 Missing ${depName} build output required by test shard, running pnpm run build...`,
      );
      return runCommandAsync("pnpm", ["run", "build"], {
        cwd: depDir,
        env: baseEnv,
        shell: process.platform === "win32",
      });
    })();
    depBuildPromises.set(depName, p);
    return p;
  };

  const runOne = async (item) => {
    const label = item.fileShard ? `${item.name} [shard ${item.fileShard}]` : item.name;
    const pkgDir = projectDirMap.get(item.name);
    if (!pkgDir) {
      failures.push({ label, status: 1, output: `Package directory not found for ${item.name}` });
      console.error(`[test-coordinator] ✖ ${label} (package directory not found)`);
      return;
    }

    const pkgJsonPath = path.join(pkgDir, "package.json");
    let pkg = {};
    try {
      pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    } catch {}

    const itemEnv = {
      ...baseEnv,
      ...(item.fileShard ? { TEST_FILE_SHARD: item.fileShard } : {}),
    };

    const usesMcp =
      item.name === "@modelscript/api" ||
      item.name === "@modelscript/cli" ||
      Boolean(pkg.dependencies?.["@modelscript/mcp"] || pkg.devDependencies?.["@modelscript/mcp"]);
    if (usesMcp) {
      const mcpBuildRes = await ensureWorkspaceDepBuilt("@modelscript/mcp");
      if (mcpBuildRes.status !== 0) {
        failures.push({
          label: `${label} (@modelscript/mcp build)`,
          status: mcpBuildRes.status,
          output: mcpBuildRes.output,
        });
        console.error(
          `[test-coordinator] ✖ ${label} dependency @modelscript/mcp build failed (exit ${mcpBuildRes.status})`,
        );
        if (mcpBuildRes.output) process.stderr.write(mcpBuildRes.output + "\n");
        return;
      }
    }

    // Safety fallback: build package if it declares a build script and has no dist/ or build/ outputs yet
    if (
      pkg.scripts?.build &&
      !fs.existsSync(path.join(pkgDir, "dist")) &&
      !fs.existsSync(path.join(pkgDir, "build")) &&
      !fs.existsSync(path.join(pkgDir, "docs", ".vitepress", "dist"))
    ) {
      console.log(`[test-coordinator] 🔨 ${label}: missing build output, running pnpm run build...`);
      const buildRes = await runCommandAsync("pnpm", ["run", "build"], {
        cwd: pkgDir,
        env: itemEnv,
        shell: process.platform === "win32",
      });
      if (buildRes.status !== 0) {
        failures.push({ label: `${label} (build)`, status: buildRes.status, output: buildRes.output });
        console.error(`[test-coordinator] ✖ ${label} pre-test build failed (exit ${buildRes.status})`);
        if (buildRes.output) process.stderr.write(buildRes.output + "\n");
        return;
      }
    }

    const start = Date.now();
    const testScript = String(pkg.scripts?.test || "").trim();
    const directMatch = testScript.match(/^node\s+((?:\.\.\/)+scripts\/ci\/test-runner\.js)(?:\s+(.*))?$/);
    const hasShellChars = Boolean(directMatch?.[2] && /[;&|'"$`*?()[\]{}<>]/.test(directMatch[2]));

    let res;
    if (directMatch && !hasShellChars) {
      const runnerPath = path.resolve(pkgDir, directMatch[1]);
      const extraArgs = directMatch[2] ? directMatch[2].trim().split(/\s+/).filter(Boolean) : [];
      res = await runCommandAsync(process.execPath, [runnerPath, ...extraArgs], {
        cwd: pkgDir,
        env: itemEnv,
      });
    } else {
      res = await runCommandAsync("pnpm", ["run", "test"], {
        cwd: pkgDir,
        env: itemEnv,
        shell: process.platform === "win32",
      });
    }

    const elapsedSec = ((Date.now() - start) / 1000).toFixed(1);
    if (res.status === 0) {
      console.log(`[test-coordinator] ✔ ${label} (${elapsedSec}s)`);
    } else {
      failures.push({ label, status: res.status, output: res.output });
      console.error(`[test-coordinator] ✖ ${label} (exit ${res.status}, ${elapsedSec}s)`);
      if (res.output) {
        process.stderr.write(`\n--- Output from ${label} ---\n${res.output}\n--- End ${label} ---\n`);
      }
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) break;
        await runOne(items[idx]);
      }
    }),
  );

  if (failures.length > 0) {
    console.error(`[test-coordinator] ❌ ${failures.length}/${items.length} test task(s) failed:`);
    for (const f of failures) {
      console.error(`  - ${f.label} (exit ${f.status})`);
    }
    process.exit(1);
  }
  console.log(`[test-coordinator] ✅ All ${items.length} test task(s) passed.`);
}

export async function runCoordinator(argv = process.argv.slice(2)) {
  let mode = "affected"; // "affected" or "run-many"
  let dryRun = false;
  let noBuild = process.env.TEST_SKIP_BUILD === "1";
  let splitHeavy = false;
  let userTasks = null;
  let userWorkers = null;
  let shardSpec = null;
  const passThroughArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "affected" || arg === "run-many") {
      mode = arg;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-build") {
      noBuild = true;
    } else if (arg === "--split-heavy") {
      splitHeavy = true;
    } else if (arg.startsWith("--shard=")) {
      shardSpec = arg.split("=")[1];
    } else if (arg === "--shard" && argv[i + 1]) {
      shardSpec = argv[++i];
    } else if (arg.startsWith("--parallel=")) {
      const parsed = parseInt(arg.split("=")[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) userTasks = parsed;
    } else if (arg === "--parallel" && argv[i + 1]) {
      const parsed = parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) userTasks = parsed;
    } else if (arg.startsWith("--test-concurrency=") || arg.startsWith("--concurrency=")) {
      const parsed = parseInt(arg.split("=")[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) userWorkers = parsed;
    } else if ((arg === "--concurrency" || arg === "--test-concurrency") && argv[i + 1]) {
      const parsed = parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) userWorkers = parsed;
    } else {
      passThroughArgs.push(arg);
    }
  }

  if (process.env.TEST_PARALLEL_TASKS) {
    const parsed = parseInt(process.env.TEST_PARALLEL_TASKS, 10);
    if (Number.isFinite(parsed) && parsed > 0) userTasks = userTasks ?? parsed;
  }
  if (process.env.TEST_CONCURRENCY) {
    const parsed = parseInt(process.env.TEST_CONCURRENCY, 10);
    if (Number.isFinite(parsed) && parsed > 0) userWorkers = userWorkers ?? parsed;
  }

  // Parse --shard=K/N if provided
  let shardIndex = null;
  let totalShards = null;
  if (shardSpec) {
    const parts = shardSpec.split("/");
    const k = parseInt(parts[0], 10);
    const n = parseInt(parts[1], 10);
    if (Number.isFinite(k) && Number.isFinite(n) && k >= 1 && n >= 1 && k <= n) {
      shardIndex = k;
      totalShards = n;
    } else {
      console.error(`[test-coordinator] Invalid --shard specification: ${shardSpec} (expected K/N with 1 <= K <= N)`);
      process.exit(1);
    }
  }

  // Discover target projects
  const projectDirMap = buildWorkspaceTestProjectMap();
  let discoveredProjects = null;
  try {
    const targetProjectsArg = passThroughArgs.find((a) => a.startsWith("--projects=") || a.startsWith("-p="));
    if (targetProjectsArg) {
      discoveredProjects = targetProjectsArg.split("=")[1].split(",").filter(Boolean);
    } else {
      const excludeArgs = passThroughArgs.filter((a) => a.startsWith("--exclude="));
      const affectedArgs = passThroughArgs.filter((a) => a.startsWith("--base=") || a.startsWith("--head="));
      if (!affectedArgs.some((a) => a.startsWith("--base=")) && process.env.NX_BASE) {
        affectedArgs.push(`--base=${process.env.NX_BASE}`);
      }
      if (!affectedArgs.some((a) => a.startsWith("--head=")) && (process.env.NX_HEAD || process.env.CI === "true")) {
        affectedArgs.push(`--head=${process.env.NX_HEAD || "HEAD"}`);
      }
      const showArgs = [
        nxBin,
        "show",
        "projects",
        ...(mode === "affected" ? ["--affected", ...affectedArgs] : []),
        "--with-target=test",
        ...excludeArgs,
      ];
      const showCmd = spawnSync(process.execPath, showArgs, {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: 30000,
      });
      if (showCmd.status === 0 && showCmd.stdout !== null) {
        const trimmed = showCmd.stdout.trim();
        if (!trimmed) {
          discoveredProjects = [];
        } else if (trimmed.startsWith("[")) {
          const parsed = JSON.parse(trimmed);
          discoveredProjects = Array.isArray(parsed) ? parsed.map((s) => String(s).trim()).filter(Boolean) : [];
        } else {
          discoveredProjects = trimmed
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
        }
      } else if (mode === "run-many") {
        discoveredProjects = Array.from(projectDirMap.keys());
      }

      // Safeguard: If CI workflows, test coordinator, or core test scripts changed,
      // ensure all test projects are executed across shards.
      const baseSha = process.env.NX_BASE || affectedArgs.find((a) => a.startsWith("--base="))?.split("=")[1];
      if (mode === "affected" && baseSha) {
        try {
          const diffCheck = spawnSync("git", ["diff", "--name-only", baseSha, "HEAD"], {
            cwd: repoRoot,
            encoding: "utf-8",
            timeout: 10000,
          });
          if (diffCheck.status === 0 && diffCheck.stdout) {
            const files = diffCheck.stdout
              .split("\n")
              .map((f) => f.trim())
              .filter(Boolean);
            const infraChanged = files.some((f) =>
              /^(?:\.github\/workflows\/|scripts\/(?:(?:ci|build)\/)?(?:test-coordinator|test-runner|asc-cache|node-test-ctrf))/.test(
                f,
              ),
            );
            if (infraChanged) {
              console.log(
                "[test-coordinator] ⚡ CI workflow or test infrastructure changed: targeting all test projects.",
              );
              discoveredProjects = Array.from(projectDirMap.keys());
            }
          }
        } catch {}
      }
    }
  } catch {
    if (mode === "run-many") {
      discoveredProjects = Array.from(projectDirMap.keys());
    }
  }

  let effectivePassThroughArgs = [...passThroughArgs];
  let effectiveMode = mode;
  let shardItems = null;

  if (shardIndex !== null && totalShards !== null) {
    const candidateProjects = discoveredProjects ?? Array.from(projectDirMap.keys());
    const shards = partitionProjectsIntoShards(candidateProjects, totalShards, projectDirMap, undefined, {
      splitHeavy,
    });
    const chosenShard = shards[shardIndex - 1] || { weight: 0, projects: [], items: [] };
    shardItems = chosenShard.items;
    const itemDesc = chosenShard.items.map((it) => (it.fileShard ? `${it.name}(${it.fileShard})` : it.name));
    console.log(
      `[test-coordinator] 🧩 Shard ${shardIndex}/${totalShards}: assigned ${chosenShard.items.length} task(s) / ${chosenShard.projects.length} project(s) of ${candidateProjects.length} ` +
        `(~${chosenShard.weight}s / ${(chosenShard.weight / 60).toFixed(1)}m est. execution time): ${itemDesc.join(", ") || "(none)"}`,
    );
    if (chosenShard.items.length === 0) {
      if (dryRun) {
        console.log(JSON.stringify({ shardIndex, totalShards, projects: [], items: [], weight: 0 }, null, 2));
      }
      return;
    }
    discoveredProjects = chosenShard.projects;
    effectiveMode = "run-many";
    effectivePassThroughArgs = passThroughArgs.filter(
      (a) =>
        !a.startsWith("--base=") && !a.startsWith("--head=") && !a.startsWith("--projects=") && !a.startsWith("-p="),
    );
    effectivePassThroughArgs.push(`--projects=${chosenShard.projects.join(",")}`);
  }

  const targetCount = shardItems ? shardItems.length : discoveredProjects ? discoveredProjects.length : null;
  if (discoveredProjects && discoveredProjects.length === 0) {
    if (dryRun) {
      console.log(JSON.stringify({ projects: [], items: [] }, null, 2));
    } else {
      console.log("[test-coordinator] No target projects with 'test' found. Exiting cleanly.");
    }
    return;
  }

  const targetItems =
    shardItems ?? (discoveredProjects ? discoveredProjects.map((name) => ({ name, weight: 1, fileShard: null })) : []);
  const isolationNoneOnly =
    targetItems.length > 0 && targetItems.every((item) => isPackageIsolationNone(projectDirMap.get(item.name)));

  const alloc = computeOptimalAllocation({
    userTasks,
    userWorkers,
    targetCount,
    isolationNoneOnly,
  });

  const banner =
    `[test-coordinator] 🚀 Dynamic resource allocation: ` +
    `${alloc.cpus} CPUs, ${(alloc.freeMemMB / 1024).toFixed(1)} GB free RAM -> ` +
    `Budget: ${alloc.totalBudget} workers -> ` +
    `${alloc.tasks} parallel tasks × ${alloc.workers} workers/task ` +
    `(${alloc.totalConcurrency} total concurrent workers${targetCount ? `, ${targetCount} tasks targeted` : ""}${isolationNoneOnly ? ", isolation=none mode" : ""})`;

  console.log(banner);

  if (dryRun) {
    console.log(JSON.stringify({ ...alloc, projects: discoveredProjects, items: targetItems }, null, 2));
    return;
  }

  // Set environment for child test-runner processes
  const env = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || "test",
    NX_TUI: "false",
    TEST_CONCURRENCY: String(alloc.workers),
    SHARD_HANDLED_BY_COORDINATOR: "1",
    NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=2048",
  };

  if (noBuild) {
    const itemsToRun =
      targetItems.length > 0
        ? targetItems
        : Array.from(projectDirMap.keys()).map((name) => ({ name, weight: 1, fileShard: null }));
    await runItemsDirectPool(itemsToRun, projectDirMap, alloc.tasks, env);
    return;
  }

  if (!effectivePassThroughArgs.some((a) => a.startsWith("--output-style"))) {
    effectivePassThroughArgs.push("--output-style=stream");
  }

  const nxArgs = [effectiveMode, "--target=test", `--parallel=${alloc.tasks}`, ...effectivePassThroughArgs];

  const child = spawn(process.execPath, [nxBin, ...nxArgs], {
    cwd: repoRoot,
    stdio: "inherit",
    env,
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  const onSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {}
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runCoordinator().catch((err) => {
    console.error("[test-coordinator] Fatal error:", err);
    process.exit(1);
  });
}
