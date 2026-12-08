#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dynamic CI Shard Planner for ModelScript Monorepo.
 *
 * Computes affected projects, dynamic shard counts, and job-gating flags once
 * inside `build_prereqs` so downstream `build_shards`, `test`, `build`, and
 * `docker_build` jobs only spin up the runners they actually need.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWorkspaceTestProjectMap,
  computeEffectiveProjectWeight,
  loadProjectDurations,
} from "./test-coordinator.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");
const nxBin = fs.existsSync(path.resolve(repoRoot, "node_modules", "nx", "bin", "nx.js"))
  ? path.resolve(repoRoot, "node_modules", "nx", "bin", "nx.js")
  : path.resolve(repoRoot, "node_modules", "nx", "dist", "bin", "nx.js");

const DOCS_CHANGED_RE =
  /(^apps\/docs\/|^apps\/cli\/|^packages\/mcp\/|^package\.json$|^languages\/modelica\/src\/errors\.ts)/;
const INFRA_CHANGED_RE =
  /^(?:\.github\/workflows\/|scripts\/(?:(?:ci|build)\/)?(?:test-coordinator|test-runner|asc-cache|node-test-ctrf))/;
const WEBGPU_SLM_RE = /^(packages\/webgpu-slm\/|package\.json$|pnpm-lock\.yaml$)/;
const ML_TRAINER_RE = /^(python\/ml-trainer\/|package\.json$|pnpm-lock\.yaml$)/;

export function computeBuildShardCount(projectCount, maxShards = 4) {
  if (!Number.isFinite(projectCount) || projectCount <= 0) return 0;
  const cap = Math.max(1, maxShards);
  if (projectCount <= 8) return 1;
  if (projectCount <= 24) return Math.min(cap, 2);
  if (projectCount <= 60) return Math.min(cap, 3);
  return Math.min(cap, 4);
}

export function computeTestShardCount({
  projectCount,
  totalWeight = 0,
  runWebgpuSlm = false,
  runMlTrainer = false,
  maxShards = 12,
} = {}) {
  const cap = Math.max(1, maxShards);
  if (!Number.isFinite(projectCount) || projectCount <= 0) {
    return runWebgpuSlm || runMlTrainer ? 1 : 0;
  }
  const byWeight = Math.ceil(Math.max(0, totalWeight) / 90);
  const byCount = Math.ceil(projectCount / 12);
  return Math.max(1, Math.min(cap, Math.max(byWeight, byCount)));
}

export function makeShardMatrix(count) {
  if (!Number.isFinite(count) || count <= 0) return [1];
  return Array.from({ length: Math.floor(count) }, (_, i) => i + 1);
}

function parseArgs(argv) {
  const opts = {
    event: process.env.GITHUB_EVENT_NAME || "pull_request",
    base: process.env.NX_BASE || "",
    prereqs: "",
    topLevelApps: "@modelscript/cli,@modelscript/api,@modelscript/ide,@modelscript/web,@modelscript/docs",
    maxBuildShards: 4,
    maxTestShards: 12,
    githubOutput: process.env.GITHUB_OUTPUT || "",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--event=")) opts.event = arg.slice("--event=".length);
    else if (arg === "--event" && argv[i + 1]) opts.event = argv[++i];
    else if (arg.startsWith("--base=")) opts.base = arg.slice("--base=".length);
    else if (arg === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (arg.startsWith("--prereqs=")) opts.prereqs = arg.slice("--prereqs=".length);
    else if (arg === "--prereqs" && argv[i + 1]) opts.prereqs = argv[++i];
    else if (arg.startsWith("--top-level-apps=")) opts.topLevelApps = arg.slice("--top-level-apps=".length);
    else if (arg === "--top-level-apps" && argv[i + 1]) opts.topLevelApps = argv[++i];
    else if (arg.startsWith("--max-build-shards="))
      opts.maxBuildShards = parseInt(arg.slice("--max-build-shards=".length), 10) || 4;
    else if (arg.startsWith("--max-test-shards="))
      opts.maxTestShards = parseInt(arg.slice("--max-test-shards=".length), 10) || 12;
    else if (arg.startsWith("--github-output=")) opts.githubOutput = arg.slice("--github-output=".length);
    else if (arg === "--github-output" && argv[i + 1]) opts.githubOutput = argv[++i];
  }
  return opts;
}

function resolveBaseRef(candidate) {
  if (candidate) {
    const check = spawnSync("git", ["rev-parse", "--verify", candidate], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 10000,
    });
    if (check.status === 0) return candidate;
  }
  return "HEAD~1";
}

function getChangedFiles(baseRef) {
  try {
    const diff = spawnSync("git", ["diff", "--name-only", baseRef, "HEAD"], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 15000,
    });
    if (diff.status === 0 && diff.stdout) {
      return diff.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  } catch {}
  return [];
}

function parseProjectList(stdout) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map((s) => String(s).trim()).filter(Boolean) : [];
  }
  return trimmed
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function nxShowProjects({ affected, baseRef, target, exclude }) {
  const args = [nxBin, "show", "projects"];
  if (affected) {
    args.push("--affected", `--base=${baseRef}`, "--head=HEAD");
  }
  if (target) {
    args.push(`--with-target=${target}`);
  }
  if (exclude) {
    args.push(`--exclude=${exclude}`);
  }
  const res = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout: 45000,
  });
  if (res.status !== 0 || res.stdout === null) return null;
  try {
    return parseProjectList(res.stdout);
  } catch {
    return null;
  }
}

export function planCiShards(opts) {
  const isPRLike = opts.event === "pull_request" || opts.event === "merge_group";
  const isFullSweep = opts.event === "schedule" || opts.event === "workflow_dispatch";
  const baseRef = resolveBaseRef(opts.base);
  const changedFiles = getChangedFiles(baseRef);

  const docsChanged = changedFiles.some((f) => DOCS_CHANGED_RE.test(f));
  const infraChanged = changedFiles.some((f) => INFRA_CHANGED_RE.test(f));

  const prereqList = opts.prereqs
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const topLevelList = opts.topLevelApps
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const topLevelSet = new Set(topLevelList);

  const testMode = isFullSweep || (isPRLike && infraChanged) ? "run-many" : "affected";
  const testProjects = nxShowProjects({
    affected: testMode === "affected",
    baseRef,
    target: "test",
    exclude: "",
  });

  // Top-level apps (web, api, cli, ide, docs) depend on non-prereq workspace packages
  // (e.g. @modelscript/editor, @modelscript/cad-viewer, @modelscript/rotunda, @modelscript/mcp).
  // `nx show projects --affected` only lists changed + downstream projects, never upstream
  // dependencies — so on push/main runs (which always lint/build all apps) or when a PR
  // affects any top-level app, build_shards must run in `run-many` mode so all upstream
  // dist/ outputs are packaged into built-shard-*.tar for downstream lint/test/build jobs.
  const needsAllNonPrereqBuilds =
    !isPRLike ||
    (testProjects ?? []).some((p) => topLevelSet.has(p)) ||
    changedFiles.some((f) => /^(?:apps\/|ee\/)/.test(f));

  const buildMode = isFullSweep || infraChanged || needsAllNonPrereqBuilds ? "run-many" : "affected";

  // Always exclude prereqs + web/docs/cli from build_shards; in run-many mode also
  // exclude the remaining top-level apps so `build` builds them once after merging shards.
  const alwaysExcludeFromShards = new Set([...prereqList, "@modelscript/web", "@modelscript/docs", "@modelscript/cli"]);
  if (buildMode === "run-many") {
    for (const app of topLevelList) {
      alwaysExcludeFromShards.add(app);
    }
  }
  const buildExcludes = Array.from(alwaysExcludeFromShards).join(",");

  const buildProjects = nxShowProjects({
    affected: buildMode === "affected",
    baseRef,
    target: "build",
    exclude: buildExcludes,
  });
  const buildShardsCount =
    buildProjects === null ? opts.maxBuildShards : computeBuildShardCount(buildProjects.length, opts.maxBuildShards);

  const durations = loadProjectDurations();
  const projectDirMap = buildWorkspaceTestProjectMap();
  const totalWeight = (testProjects ?? []).reduce((sum, name) => {
    const base = typeof durations[name] === "number" && durations[name] > 0 ? durations[name] : 4;
    const effective = computeEffectiveProjectWeight(name, base, projectDirMap.get(name), { skipNightly: isPRLike });
    return sum + effective;
  }, 0);

  const runWebgpuSlm = isFullSweep || changedFiles.some((f) => WEBGPU_SLM_RE.test(f));
  const runMlTrainer = isFullSweep || changedFiles.some((f) => ML_TRAINER_RE.test(f));

  const testShardsCount =
    testProjects === null
      ? opts.maxTestShards
      : computeTestShardCount({
          projectCount: testProjects.length,
          totalWeight,
          runWebgpuSlm,
          runMlTrainer,
          maxShards: opts.maxTestShards,
        });

  let webAffected = !isPRLike;
  let cliAffected = !isPRLike;
  let ideAffected = !isPRLike;
  if (isPRLike) {
    const affectedBuildProjects = nxShowProjects({
      affected: true,
      baseRef,
      target: "build",
      exclude: "",
    });
    if (affectedBuildProjects === null) {
      webAffected = true;
      cliAffected = true;
      ideAffected = true;
    } else {
      const affectedSet = new Set(affectedBuildProjects);
      webAffected = affectedSet.has("@modelscript/web");
      cliAffected = affectedSet.has("@modelscript/cli");
      ideAffected =
        affectedSet.has("@modelscript/ide") ||
        affectedSet.has("@modelscript/ide-client") ||
        affectedSet.has("@modelscript/ide-packager") ||
        affectedSet.has("@modelscript/lsp");
    }
  }

  return {
    nx_base: baseRef,
    build_mode: buildMode,
    build_excludes: buildExcludes,
    build_projects_count: buildProjects ? buildProjects.length : -1,
    build_shards_count: String(buildShardsCount),
    build_shards_matrix: JSON.stringify(makeShardMatrix(buildShardsCount)),
    test_mode: testMode,
    test_projects_count: testProjects ? testProjects.length : -1,
    test_total_weight: Math.round(totalWeight),
    test_shards_count: String(testShardsCount),
    test_shards_matrix: JSON.stringify(makeShardMatrix(testShardsCount)),
    run_docs: String(!isPRLike || docsChanged),
    web_affected: String(webAffected),
    cli_affected: String(cliAffected),
    ide_affected: String(ideAffected),
    run_webgpu_slm: String(runWebgpuSlm),
    run_ml_trainer: String(runMlTrainer),
  };
}

function writeGithubOutput(filePath, plan) {
  const keys = [
    "nx_base",
    "build_mode",
    "build_excludes",
    "build_shards_count",
    "build_shards_matrix",
    "test_mode",
    "test_shards_count",
    "test_shards_matrix",
    "run_docs",
    "web_affected",
    "cli_affected",
    "ide_affected",
    "run_webgpu_slm",
    "run_ml_trainer",
  ];
  const lines = keys.map((k) => `${k}=${plan[k]}`).join("\n") + "\n";
  fs.appendFileSync(filePath, lines, "utf-8");
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const plan = planCiShards(opts);
  if (opts.githubOutput) {
    writeGithubOutput(opts.githubOutput, plan);
  }
  console.log(JSON.stringify(plan, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
