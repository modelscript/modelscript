#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dynamic Task Resource Coordinator for ModelScript Monorepo.
 *
 * Dynamically computes optimal Nx parallelism based on:
 *   - Available CPU cores (os.availableParallelism)
 *   - Live Available RAM (/proc/meminfo MemAvailable on Linux, os.freemem elsewhere)
 *   - Target-specific memory footprint (build, typecheck, lint)
 *   - Safety reserve for OS and running applications
 *
 * Prevents Linux Out-Of-Memory (OOM) crashes on constrained systems
 * while maximizing CPU throughput on multi-core workstations and CI runners.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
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

export function computeOptimalParallelism(args = []) {
  // If user explicitly passed --parallel, respect it
  for (const arg of args) {
    if (arg.startsWith("--parallel=")) {
      const val = parseInt(arg.split("=")[1], 10);
      if (!isNaN(val) && val > 0) return { optimal: val, explicit: true };
    }
  }
  if (process.env.NX_PARALLEL) {
    const val = parseInt(process.env.NX_PARALLEL, 10);
    if (!isNaN(val) && val > 0) return { optimal: val, explicit: true };
  }

  const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus()?.length || 2;
  const availMem = getAvailableMemory();

  // Detect targets from args
  const argStr = args.join(" ");
  const hasLint = argStr.includes("lint");
  const hasBuild = argStr.includes("build");
  const hasTypecheck = argStr.includes("typecheck");

  // Typical memory footprint per worker:
  // - lint: ~400 MB (ESLint with TypeScript AST)
  // - build: ~300 MB (tsc)
  // - typecheck: ~250 MB (tsc --noEmit)
  let perWorkerBytes = 300 * 1024 * 1024;
  if (hasLint) {
    perWorkerBytes = Math.max(perWorkerBytes, 400 * 1024 * 1024);
  }
  if (hasTypecheck && !hasLint && !hasBuild) {
    perWorkerBytes = 250 * 1024 * 1024;
  }

  // Safety buffer: keep at least 20% of available memory (clamped between 1.5 GB and 3.0 GB)
  // free for the OS, desktop applications, and kernel buffers.
  const safetyReserve = Math.min(3e9, Math.max(1.5e9, availMem * 0.2));
  const effectiveMem = Math.max(0, availMem - safetyReserve);

  const memWorkers = Math.max(1, Math.floor(effectiveMem / perWorkerBytes));
  const optimal = Math.max(1, Math.min(cpus, memWorkers));

  return {
    cpus,
    availMemMB: Math.round(availMem / (1024 * 1024)),
    effectiveMemMB: Math.round(effectiveMem / (1024 * 1024)),
    perWorkerMB: Math.round(perWorkerBytes / (1024 * 1024)),
    optimal,
    explicit: false,
  };
}

export function partitionBuildProjects(projects, totalShards, projectDirMap = null) {
  const shards = Array.from({ length: totalShards }, () => []);
  if (!projectDirMap) {
    const sorted = [...projects].sort((a, b) => a.localeCompare(b));
    for (let i = 0; i < sorted.length; i++) {
      shards[i % totalShards].push(sorted[i]);
    }
    return shards;
  }

  const nonBatch = [];
  const batchLangs = [];
  for (const name of projects) {
    const relDir = projectDirMap.get(name);
    if (relDir && isBatchableLanguageDir(relDir)) {
      batchLangs.push(name);
    } else {
      nonBatch.push(name);
    }
  }
  nonBatch.sort((a, b) => a.localeCompare(b));
  batchLangs.sort((a, b) => a.localeCompare(b));

  // Distribute heavier non-batch packages round-robin first, then continue round-robin with languages
  const ordered = [...nonBatch, ...batchLangs];
  for (let i = 0; i < ordered.length; i++) {
    shards[i % totalShards].push(ordered[i]);
  }
  return shards;
}

function buildWorkspaceProjectDirMap() {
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
      if (parsed.length > 0) patterns = parsed;
    }
  } catch {}

  const checkPkgDir = (pkgDir) => {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg.name) {
        map.set(pkg.name, path.relative(repoRoot, pkgDir).replace(/\\/g, "/"));
      }
    } catch {}
  };

  for (const pattern of patterns) {
    if (pattern.endsWith("/*")) {
      const groupDir = path.join(repoRoot, pattern.slice(0, -2));
      if (!fs.existsSync(groupDir)) continue;
      for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
        if (entry.isDirectory()) checkPkgDir(path.join(groupDir, entry.name));
      }
    } else {
      checkPkgDir(path.join(repoRoot, pattern));
    }
  }
  return map;
}

const STANDARD_BATCH_BUILD_SCRIPTS = new Set([
  "node ../../scripts/build/build-language-parser.js && tsc",
  "node ../../scripts/build/build-language-parser.js && node scripts/build-stdlib.js && tsc",
  "node scripts/build-stdlib.js && node ../../scripts/build/build-language-parser.js && tsc",
  "node ../../scripts/build/build-language-parser.js && node ../../scripts/build/build-cleanroom-stdlib.js && tsc",
  "node ../../scripts/build/build-cleanroom-stdlib.js && node ../../scripts/build/build-language-parser.js && tsc",
]);

export function isBatchableLanguageDir(relDir) {
  if (!relDir || !relDir.startsWith("languages/")) return false;
  const pkgJsonPath = path.join(repoRoot, relDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    const buildScript = String(pkg.scripts?.build || "").trim();
    return STANDARD_BATCH_BUILD_SCRIPTS.has(buildScript);
  } catch {
    return false;
  }
}

function parseNxShardOptions(rawArgs) {
  let mode = null;
  let target = null;
  let shardSpec = null;
  let dryRun = false;
  let batchLanguages = false;
  let writeDirs = null;
  const passThroughArgs = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if ((arg === "affected" || arg === "run-many") && !mode) {
      mode = arg;
      passThroughArgs.push(arg);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--batch-languages") {
      batchLanguages = true;
    } else if (arg.startsWith("--shard=")) {
      shardSpec = arg.split("=")[1];
    } else if (arg === "--shard" && rawArgs[i + 1]) {
      shardSpec = rawArgs[++i];
    } else if (arg.startsWith("--write-dirs=")) {
      writeDirs = arg.split("=")[1];
    } else if (arg === "--write-dirs" && rawArgs[i + 1]) {
      writeDirs = rawArgs[++i];
    } else {
      if (arg.startsWith("--target=")) target = arg.split("=")[1];
      else if (arg.startsWith("-t=")) target = arg.split("=")[1];
      else if ((arg === "--target" || arg === "-t") && rawArgs[i + 1]) target = rawArgs[i + 1];
      passThroughArgs.push(arg);
    }
  }

  return { mode, target, shardSpec, dryRun, batchLanguages, writeDirs, passThroughArgs };
}

export function runCoordinator() {
  const rawArgs = process.argv.slice(2);
  const { mode, target, shardSpec, dryRun, batchLanguages, writeDirs, passThroughArgs } = parseNxShardOptions(rawArgs);
  const alloc = computeOptimalParallelism(passThroughArgs);

  let shardIndex = null;
  let totalShards = null;
  let finalizeShardDirs = null;
  if (shardSpec) {
    const parts = shardSpec.split("/");
    const k = parseInt(parts[0], 10);
    const n = parseInt(parts[1], 10);
    if (Number.isFinite(k) && Number.isFinite(n) && k >= 1 && n >= 1 && k <= n) {
      shardIndex = k;
      totalShards = n;
    } else {
      console.error(`[nx-coordinator] Invalid --shard specification: ${shardSpec} (expected K/N with 1 <= K <= N)`);
      process.exit(1);
    }
  }

  let filteredArgs = passThroughArgs.filter((a) => !a.startsWith("--parallel="));
  filteredArgs.push(`--parallel=${alloc.optimal}`);

  if (shardIndex !== null && totalShards !== null) {
    const effectiveMode = mode || "affected";
    const effectiveTarget = target || "build";
    const excludeArgs = passThroughArgs.filter((a) => a.startsWith("--exclude="));
    const affectedArgs = passThroughArgs.filter((a) => a.startsWith("--base=") || a.startsWith("--head="));
    if (!affectedArgs.some((a) => a.startsWith("--base=")) && process.env.NX_BASE) {
      affectedArgs.push(`--base=${process.env.NX_BASE}`);
    }
    if (!affectedArgs.some((a) => a.startsWith("--head=")) && (process.env.NX_HEAD || process.env.CI === "true")) {
      affectedArgs.push(`--head=${process.env.NX_HEAD || "HEAD"}`);
    }

    const showProjects = (useAffected) => {
      const showArgs = [
        nxBin,
        "show",
        "projects",
        ...(useAffected ? ["--affected", ...affectedArgs] : []),
        `--with-target=${effectiveTarget}`,
        ...excludeArgs,
      ];
      const res = spawnSync(process.execPath, showArgs, { cwd: repoRoot, encoding: "utf-8", timeout: 30000 });
      if (res.status !== 0 || res.stdout === null) return null;
      const trimmed = res.stdout.trim();
      if (!trimmed) return [];
      if (trimmed.startsWith("[")) {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed.map((s) => String(s).trim()).filter(Boolean) : [];
      }
      return trimmed
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    };

    const projectDirMap = buildWorkspaceProjectDirMap();
    let candidateProjects = null;
    const explicitProjectsArg = passThroughArgs.find((a) => a.startsWith("--projects=") || a.startsWith("-p="));
    if (explicitProjectsArg) {
      candidateProjects = explicitProjectsArg.split("=")[1].split(",").filter(Boolean);
    } else {
      candidateProjects = showProjects(effectiveMode === "affected");

      // Safeguard: If CI workflows or core test infra changed on affected runs, build all projects with the target
      const baseSha = process.env.NX_BASE || affectedArgs.find((a) => a.startsWith("--base="))?.split("=")[1];
      if (effectiveMode === "affected" && baseSha) {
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
                `[nx-coordinator] ⚡ CI workflow or test infrastructure changed: targeting all '${effectiveTarget}' projects.`,
              );
              candidateProjects = showProjects(false) ?? candidateProjects;
            }
          }
        } catch {}
      }
      if (candidateProjects === null && effectiveMode === "run-many") {
        const excluded = new Set(
          excludeArgs.flatMap((a) =>
            a
              .slice("--exclude=".length)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        );
        candidateProjects = Array.from(projectDirMap.keys()).filter((name) => !excluded.has(name));
      }
    }

    const shards = partitionBuildProjects(candidateProjects ?? [], totalShards, projectDirMap);
    const chosenProjects = shards[shardIndex - 1] || [];
    const chosenDirs = chosenProjects.map((name) => projectDirMap.get(name)).filter(Boolean);

    const writeBuiltDirs = (extraDirs = []) => {
      if (!writeDirs) return;
      const outPath = path.resolve(repoRoot, writeDirs);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const merged = Array.from(new Set([...chosenDirs, ...extraDirs])).sort((a, b) => a.localeCompare(b));
      fs.writeFileSync(outPath, merged.join("\n") + (merged.length ? "\n" : ""), "utf-8");
    };

    const preExistingDistDirs = new Set();
    if (writeDirs && !dryRun && chosenProjects.length > 0) {
      for (const relDir of projectDirMap.values()) {
        if (fs.existsSync(path.join(repoRoot, relDir, "dist"))) {
          preExistingDistDirs.add(relDir);
        }
      }
    }

    finalizeShardDirs = () => {
      if (!writeDirs) return;
      const newlyBuilt = [];
      for (const relDir of projectDirMap.values()) {
        if (!preExistingDistDirs.has(relDir) && fs.existsSync(path.join(repoRoot, relDir, "dist"))) {
          newlyBuilt.push(relDir);
        }
      }
      writeBuiltDirs(newlyBuilt);
    };

    if (writeDirs) {
      writeBuiltDirs();
    }

    console.log(
      `[nx-coordinator] 🧩 Shard ${shardIndex}/${totalShards}: assigned ${chosenProjects.length}/${(candidateProjects ?? []).length} '${effectiveTarget}' project(s): ${chosenProjects.join(", ") || "(none)"}`,
    );

    const batchLangDirs = [];
    const nxProjects = [];
    if (batchLanguages && effectiveTarget === "build") {
      for (const name of chosenProjects) {
        const relDir = projectDirMap.get(name);
        if (relDir && isBatchableLanguageDir(relDir)) {
          batchLangDirs.push(relDir);
        } else {
          nxProjects.push(name);
        }
      }
    } else {
      nxProjects.push(...chosenProjects);
    }

    if (dryRun) {
      console.log(
        JSON.stringify(
          {
            shardIndex,
            totalShards,
            target: effectiveTarget,
            projects: chosenProjects,
            dirs: chosenDirs,
            ...(batchLanguages ? { nxProjects, batchLangDirs } : {}),
            parallel: alloc.optimal,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (chosenProjects.length === 0) {
      console.log(
        `[nx-coordinator] No '${effectiveTarget}' projects in shard ${shardIndex}/${totalShards}. Exiting cleanly.`,
      );
      return;
    }

    const extraPass = passThroughArgs.filter(
      (a) =>
        a !== "affected" &&
        a !== "run-many" &&
        !a.startsWith("--parallel=") &&
        !a.startsWith("--base=") &&
        !a.startsWith("--head=") &&
        !a.startsWith("--exclude=") &&
        !a.startsWith("--projects=") &&
        !a.startsWith("-p="),
    );

    if (batchLanguages && effectiveTarget === "build") {
      const isCI =
        Boolean(process.env.CI && process.env.CI !== "false") ||
        Boolean(process.env.CONTINUOUS_INTEGRATION) ||
        Boolean(process.env.GITHUB_ACTIONS) ||
        process.env.NX_TUI === "false" ||
        !process.stdout.isTTY;
      const env = { ...process.env };
      if (isCI) env.NX_TUI = "false";

      if (nxProjects.length > 0) {
        const nxRunArgs = [
          "run-many",
          ...extraPass,
          ...(target ? [] : [`--target=${effectiveTarget}`]),
          `--projects=${nxProjects.join(",")}`,
          `--parallel=${alloc.optimal}`,
          ...(isCI && !extraPass.some((a) => a.startsWith("--output-style") || a.startsWith("--outputStyle"))
            ? ["--output-style=stream"]
            : []),
        ];
        console.log(
          `[nx-coordinator] 📦 Building ${nxProjects.length} non-batch project(s) via Nx (--parallel=${alloc.optimal})...`,
        );
        const nxRes = spawnSync(process.execPath, [nxBin, ...nxRunArgs], {
          cwd: repoRoot,
          stdio: "inherit",
          env,
        });
        if (nxRes.status !== 0) {
          process.exit(nxRes.status ?? 1);
        }
        finalizeShardDirs();
      }

      if (batchLangDirs.length > 0) {
        const tsxBin = path.resolve(repoRoot, "node_modules/.bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
        const batchScript = path.resolve(repoRoot, "scripts/build/build-languages-batch.ts");
        console.log(
          `[nx-coordinator] ⚡ Batch-building ${batchLangDirs.length} language(s) in-process + tsc -b (--parallel=${alloc.optimal})...`,
        );
        const child = spawn(tsxBin, [batchScript, `--parallel=${alloc.optimal}`, ...batchLangDirs], {
          cwd: repoRoot,
          stdio: "inherit",
          shell: process.platform === "win32",
          env,
        });
        child.on("exit", (code, signal) => {
          if (!signal && (code ?? 0) === 0) {
            finalizeShardDirs();
          }
          if (signal) process.kill(process.pid, signal);
          else process.exit(code ?? 0);
        });
        return;
      }
      return;
    }

    filteredArgs = [
      "run-many",
      ...extraPass,
      ...(target ? [] : [`--target=${effectiveTarget}`]),
      `--projects=${chosenProjects.join(",")}`,
      `--parallel=${alloc.optimal}`,
    ];
  } else if (dryRun) {
    console.log(JSON.stringify({ ...alloc, args: filteredArgs }, null, 2));
    return;
  }

  if (!alloc.explicit) {
    console.log(
      `[nx-coordinator] 🚀 Dynamic resource allocation: ${alloc.cpus} CPUs, ` +
        `${(alloc.availMemMB / 1024).toFixed(1)} GB available RAM -> ` +
        `running with --parallel=${alloc.optimal} (RAM budget: ~${alloc.optimal * alloc.perWorkerMB} MB)`,
    );
  }

  const isCI =
    Boolean(process.env.CI && process.env.CI !== "false") ||
    Boolean(process.env.CONTINUOUS_INTEGRATION) ||
    Boolean(process.env.GITHUB_ACTIONS) ||
    process.env.NX_TUI === "false" ||
    !process.stdout.isTTY;

  const env = { ...process.env };
  if (isCI) {
    env.NX_TUI = "false";
    if (!filteredArgs.some((a) => a.startsWith("--output-style") || a.startsWith("--outputStyle"))) {
      filteredArgs.push("--output-style=stream");
    }
  }

  const child = spawn(process.execPath, [nxBin, ...filteredArgs], {
    cwd: repoRoot,
    stdio: "inherit",
    env,
  });

  child.on("exit", (code, signal) => {
    if (!signal && (code ?? 0) === 0 && finalizeShardDirs) {
      finalizeShardDirs();
    }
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
  runCoordinator();
}
