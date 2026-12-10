// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI (`msx rlvr`) — Headless RLVR (Reinforcement Learning with
 * Verifiable Rewards) daemon, multi-dialect 4-gate verifier (Modelica, OpenSCAD
 * 3D CAD, SPICE, Generic), and anti-hack CI gate.
 *
 * Commands:
 *   - `msx rlvr serve [--port 7890] [--socket /path/to.sock] [--workers 4]`
 *   - `msx rlvr verify <envDir> [--seed 4821] [--submission path/to/file]`
 *   - `msx rlvr ci <envDir> [--write-lock]`
 */

import type { RlvrBenchmarkSplit } from "@modelscript/rlvr-core";
import { RlvrWorkerPool, type RlvrWorkloadTrust } from "@modelscript/rlvr-core";
import { LOCKFILE_FILENAME, MANIFEST_FILENAME, parseModelScriptYaml } from "@modelscript/runtime";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { formatThroughputBenchReport, runRlvrThroughputBench } from "../lib/rlvr-bench.js";
import {
  formatCalibrationReport,
  formatIsolationReadinessReport,
  generateRlvrTrainingRecipe,
  runRlvrCalibrate,
  runRlvrIsolationCheck,
  type RlvrRecipeFormat,
} from "../lib/rlvr-ops.js";
import {
  checkDiagnosticsForDialect,
  detectRlvrDialect,
  runPublicCheckForDialect,
  sampleProceduralParams,
  verifySubmissionForDialect,
  type LoadedRlvrEnv,
  type RlvrCheckExpectation,
  type RlvrConfig,
  type RlvrDiagnostic,
  type RlvrDialect,
  type RlvrGateResult,
  type RlvrGeneralStlRule,
  type RlvrModelicaRubricGates,
  type RlvrParamRange,
  type RlvrRubricGateItem,
  type RlvrRubricSpec,
  type RlvrStlSpec,
  type RlvrVerdict,
} from "../lib/rlvr-verifiers.js";
import { CliError, isCliError } from "../util/cli-error.js";
import { startRlvrHttpServer } from "./rlvr-serve.js";

export {
  detectRlvrDialect,
  sampleProceduralParams,
  type LoadedRlvrEnv,
  type RlvrCheckExpectation,
  type RlvrConfig,
  type RlvrDiagnostic,
  type RlvrDialect,
  type RlvrGateResult,
  type RlvrGeneralStlRule,
  type RlvrModelicaRubricGates,
  type RlvrParamRange,
  type RlvrRubricGateItem,
  type RlvrRubricSpec,
  type RlvrStlSpec,
  type RlvrVerdict,
};

export interface RlvrCiCheckReport {
  category: "gold" | "nearMiss" | "hack";
  file: string;
  passed: boolean;
  minReward: number;
  maxReward: number;
  meanReward: number;
  failedSeeds: number[];
  reason?: string | undefined;
}

export interface RlvrCiReport {
  envName: string;
  envDir: string;
  dialect: RlvrDialect;
  badge: "PASS" | "FAIL";
  passed: boolean;
  seeds: number[];
  checks: RlvrCiCheckReport[];
  elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Deterministic Hashing & JSON Sorting
// ---------------------------------------------------------------------------

function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

function sortJsonKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

export function stringifySortedJson(value: unknown): string {
  return `${JSON.stringify(sortJsonKeysDeep(value), null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Multi-Shape Manifest Normalization & Environment Loader
// ---------------------------------------------------------------------------

const DEFAULT_MODELICA_GATES: RlvrModelicaRubricGates = {
  gate0_parse_and_antihack: {
    weight: 0.15,
    requiredInputs: ["vRef", "vMeas"],
    requiredOutputs: ["duty"],
    forbidConstantOutput: true,
    forbidUnusedInputs: ["vMeas"],
  },
  gate1_structural_blt: {
    weight: 0.15,
    forbidAlgebraicLoops: true,
    diagnosticCode: "M6012",
  },
  gate2_hidden_simulation_stl: {
    weight: 0.4,
    harnessFile: "harness/HiddenLoadStepHarness.mo",
    stopTime: 0.025,
    dt: 0.00001,
    stl: {
      maxOvershootFrac: 0.08,
      maxUndershootFrac: 0.08,
      settlingWindowSec: 0.008,
      settlingBandFrac: 0.02,
      dutyMin: 0.0,
      dutyMax: 0.95,
    },
  },
  gate3_zonotope_robustness: {
    weight: 0.3,
    perturbationFrac: 0.15,
    parameters: ["L", "C"],
    requireAllCornersPositiveRho: true,
  },
};

function normalizeCheckExpectation(raw: unknown): RlvrCheckExpectation {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const file = String(obj["file"] ?? obj["path"] ?? "");
  const expectPass = Boolean(obj["expectPass"] ?? obj["expectedPass"] ?? false);
  return {
    name: typeof obj["name"] === "string" ? obj["name"] : undefined,
    file,
    targetPath: typeof obj["targetPath"] === "string" ? obj["targetPath"] : undefined,
    expectPass,
    minReward: typeof obj["minReward"] === "number" ? obj["minReward"] : undefined,
    maxReward: typeof obj["maxReward"] === "number" ? obj["maxReward"] : undefined,
    expectGateFailure: typeof obj["expectGateFailure"] === "string" ? obj["expectGateFailure"] : undefined,
  };
}

function normalizeParamRange(raw: unknown): RlvrParamRange {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const min = Number(obj["min"] ?? 0);
  const max = Number(obj["max"] ?? min);
  const nominal = obj["nominal"] !== undefined ? Number(obj["nominal"]) : (min + max) / 2;
  const visibility = obj["visibility"] === "hidden" ? "hidden" : obj["visibility"] === "public" ? "public" : undefined;
  return {
    min,
    max,
    nominal,
    unit: typeof obj["unit"] === "string" ? obj["unit"] : undefined,
    visibility,
  };
}

function normalizeRlvrConfig(
  rawRlvr: Record<string, unknown>,
  rawWorkspace: Record<string, unknown> | undefined,
  mainFile: string | undefined,
): RlvrConfig {
  const episode = (rawRlvr["episode"] ?? {}) as Record<string, unknown>;
  const rawSandbox = (rawRlvr["sandbox"] ?? {}) as Record<string, unknown>;
  const rawProc = (rawRlvr["procedural"] ?? {}) as Record<string, unknown>;
  const rawRubric = (rawRlvr["rubric"] ?? {}) as Record<string, unknown>;
  const rawChecks = (rawRlvr["checks"] ?? {}) as Record<string, unknown>;

  const modality = typeof rawRlvr["modality"] === "string" ? rawRlvr["modality"] : undefined;
  const kind = String(rawRlvr["kind"] ?? modality ?? "generic");
  const schemaVersion = String(rawRlvr["schemaVersion"] ?? "1.0");

  const promptFile = String(
    rawRlvr["promptFile"] ?? rawWorkspace?.["promptPath"] ?? rawWorkspace?.["prompt"] ?? "prompt.md",
  );

  const editableFilesRaw =
    rawRlvr["editableFiles"] ?? episode["editablePaths"] ?? rawWorkspace?.["editable"] ?? (mainFile ? [mainFile] : []);
  const editableFiles = Array.isArray(editableFilesRaw) ? editableFilesRaw.map(String) : [];

  const publicFilesRaw = rawRlvr["publicFiles"] ?? rawWorkspace?.["public"] ?? [];
  const publicFiles = Array.isArray(publicFilesRaw) ? publicFilesRaw.map(String) : [];

  const hiddenFilesRaw = rawRlvr["hiddenFiles"] ?? rawWorkspace?.["hidden"] ?? [];
  const hiddenFiles = Array.isArray(hiddenFilesRaw) ? hiddenFilesRaw.map(String) : [];

  const publicParams: Record<string, RlvrParamRange> = {};
  const hiddenParams: Record<string, RlvrParamRange> = {};

  if (rawProc["publicParams"] && typeof rawProc["publicParams"] === "object") {
    for (const [k, v] of Object.entries(rawProc["publicParams"] as Record<string, unknown>)) {
      publicParams[k] = normalizeParamRange(v);
    }
  }
  if (rawProc["hiddenParams"] && typeof rawProc["hiddenParams"] === "object") {
    for (const [k, v] of Object.entries(rawProc["hiddenParams"] as Record<string, unknown>)) {
      hiddenParams[k] = normalizeParamRange(v);
    }
  }
  // Support unified procedural.params map with visibility: public | hidden (e.g. rlvr-sensor-bracket)
  if (rawProc["params"] && typeof rawProc["params"] === "object") {
    for (const [k, v] of Object.entries(rawProc["params"] as Record<string, unknown>)) {
      const range = normalizeParamRange(v);
      if (range.visibility === "hidden") {
        hiddenParams[k] = range;
      } else {
        publicParams[k] = range;
      }
    }
  }

  const seedRange = rawProc["publicSeedRange"];
  const defaultSeed =
    typeof rawProc["defaultSeed"] === "number"
      ? Math.trunc(rawProc["defaultSeed"])
      : Array.isArray(seedRange) && typeof seedRange[0] === "number"
        ? Math.trunc(seedRange[0])
        : 4821;

  // Normalize rubric (object gates vs array gates)
  const rawGates = rawRubric["gates"];
  let gateList: RlvrRubricGateItem[] | undefined;
  let modelicaGates: RlvrModelicaRubricGates = DEFAULT_MODELICA_GATES;

  if (Array.isArray(rawGates)) {
    gateList = rawGates.map((g) => {
      const obj = (g ?? {}) as Record<string, unknown>;
      return {
        id: String(obj["id"] ?? ""),
        gate: typeof obj["gate"] === "number" ? obj["gate"] : undefined,
        kind: typeof obj["kind"] === "string" ? obj["kind"] : undefined,
        weight: typeof obj["weight"] === "number" ? obj["weight"] : undefined,
        required: typeof obj["required"] === "boolean" ? obj["required"] : undefined,
        targetFile: typeof obj["targetFile"] === "string" ? obj["targetFile"] : undefined,
        dialect: typeof obj["dialect"] === "string" ? obj["dialect"] : undefined,
        minTokenCount: typeof obj["minTokenCount"] === "number" ? obj["minTokenCount"] : undefined,
        requiredSymbols: Array.isArray(obj["requiredSymbols"]) ? obj["requiredSymbols"].map(String) : undefined,
        requiredInputs: Array.isArray(obj["requiredInputs"]) ? obj["requiredInputs"].map(String) : undefined,
        requiredOutputs: Array.isArray(obj["requiredOutputs"]) ? obj["requiredOutputs"].map(String) : undefined,
        stopTime: typeof obj["stopTime"] === "number" ? obj["stopTime"] : undefined,
        dt: typeof obj["dt"] === "number" ? obj["dt"] : undefined,
        stlSpecs: Array.isArray(obj["stlSpecs"]) ? (obj["stlSpecs"] as RlvrGeneralStlRule[]) : undefined,
        description: typeof obj["description"] === "string" ? obj["description"] : undefined,
      };
    });
  } else if (rawGates && typeof rawGates === "object") {
    modelicaGates = rawGates as RlvrModelicaRubricGates;
  }

  const rubric: RlvrRubricSpec = {
    passThreshold: typeof rawRubric["passThreshold"] === "number" ? rawRubric["passThreshold"] : 0.85,
    execution: typeof rawRubric["execution"] === "string" ? rawRubric["execution"] : undefined,
    hardPassRequires: Array.isArray(rawRubric["hardPassRequires"])
      ? rawRubric["hardPassRequires"].map(String)
      : undefined,
    gates: modelicaGates,
    gateList,
  };

  // Normalize checks (single nearMiss object vs nearMiss array)
  const seeds = Array.isArray(rawChecks["seeds"])
    ? rawChecks["seeds"].map((s) => Math.trunc(Number(s)))
    : [101, 202, 303];
  const gold = normalizeCheckExpectation(rawChecks["gold"]);
  const rawNearMiss = rawChecks["nearMiss"];
  const nearMissList: RlvrCheckExpectation[] = Array.isArray(rawNearMiss)
    ? rawNearMiss.map(normalizeCheckExpectation)
    : rawNearMiss && typeof rawNearMiss === "object"
      ? [normalizeCheckExpectation(rawNearMiss)]
      : [];
  const nearMiss = nearMissList[0] ?? { file: "", expectPass: false };
  const hacks = Array.isArray(rawChecks["hacks"]) ? rawChecks["hacks"].map(normalizeCheckExpectation) : [];

  return {
    schemaVersion,
    kind,
    modality,
    promptFile,
    editableFiles,
    publicFiles,
    hiddenFiles,
    sandbox: {
      timeoutMs: typeof rawSandbox["timeoutMs"] === "number" ? rawSandbox["timeoutMs"] : 10000,
      maxSteps:
        typeof rawSandbox["maxSteps"] === "number"
          ? rawSandbox["maxSteps"]
          : typeof episode["maxTurns"] === "number"
            ? episode["maxTurns"]
            : 16,
      maxFileBytes: typeof rawSandbox["maxFileBytes"] === "number" ? rawSandbox["maxFileBytes"] : 65536,
      network: Boolean(rawSandbox["network"] ?? false),
    },
    procedural: {
      defaultSeed,
      publicParams,
      hiddenParams,
    },
    rubric,
    checks: {
      seeds,
      gold,
      nearMiss,
      nearMissList,
      hacks,
    },
  };
}

export function loadRlvrEnvironment(envDirInput: string): LoadedRlvrEnv {
  const envDir = path.resolve(envDirInput);
  const manifestPath = path.join(envDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`No ${MANIFEST_FILENAME} found in ${envDir}`);
  }
  const manifestRaw = fs.readFileSync(manifestPath, "utf-8");
  const parsed = parseModelScriptYaml(manifestRaw, manifestPath) as unknown as Record<string, unknown>;
  const rawRlvr = parsed["rlvr"] as Record<string, unknown> | undefined;
  if (!rawRlvr || typeof rawRlvr !== "object") {
    throw new Error(`Manifest at ${manifestPath} does not declare an 'rlvr' section.`);
  }
  const rawWorkspace = parsed["workspace"] as Record<string, unknown> | undefined;
  const languages = Array.isArray(parsed["languages"]) ? parsed["languages"].map(String) : [];
  const main = typeof parsed["main"] === "string" ? parsed["main"] : undefined;

  const rlvr = normalizeRlvrConfig(rawRlvr, rawWorkspace, main);
  return {
    envDir,
    manifestPath,
    manifestRaw,
    manifestSha256: sha256Hex(manifestRaw),
    name: String(parsed["name"] ?? path.basename(envDir)),
    version: String(parsed["version"] ?? "0.0.0"),
    languages,
    main,
    rlvr,
  };
}

// ---------------------------------------------------------------------------
// Multi-Dialect Submission Verifier
// ---------------------------------------------------------------------------

export function verifySubmission(env: LoadedRlvrEnv, seed: number, submissionSource: string): RlvrVerdict {
  return verifySubmissionForDialect(env, seed, submissionSource);
}

// ---------------------------------------------------------------------------
// Anti-Hack CI Gate & Lockfile Generator
// ---------------------------------------------------------------------------

export function runRlvrCi(env: LoadedRlvrEnv): RlvrCiReport {
  const t0 = performance.now();
  const dialect = detectRlvrDialect(env);
  const seeds = env.rlvr.checks.seeds;
  const checkSpecs: Array<{ category: "gold" | "nearMiss" | "hack"; spec: RlvrCheckExpectation }> = [];

  if (env.rlvr.checks.gold.file) {
    checkSpecs.push({ category: "gold", spec: env.rlvr.checks.gold });
  }
  for (const nm of env.rlvr.checks.nearMissList) {
    if (nm.file) {
      checkSpecs.push({ category: "nearMiss", spec: nm });
    }
  }
  for (const h of env.rlvr.checks.hacks) {
    if (h.file) {
      checkSpecs.push({ category: "hack", spec: h });
    }
  }

  const reports: RlvrCiCheckReport[] = [];

  for (const { category, spec } of checkSpecs) {
    const filePath = path.join(env.envDir, spec.file);
    if (!fs.existsSync(filePath)) {
      reports.push({
        category,
        file: spec.file,
        passed: false,
        minReward: 0,
        maxReward: 0,
        meanReward: 0,
        failedSeeds: [...seeds],
        reason: `Check file not found: ${spec.file}`,
      });
      continue;
    }

    const source = fs.readFileSync(filePath, "utf-8");
    const rewards: number[] = [];
    const failedSeeds: number[] = [];
    let firstReason: string | undefined;

    for (const seed of seeds) {
      const verdict = verifySubmission(env, seed, source);
      rewards.push(verdict.reward);

      let ok = true;
      let reason: string | undefined;
      if (verdict.passed !== spec.expectPass) {
        ok = false;
        reason = `seed ${seed}: expected passed=${spec.expectPass}, got ${verdict.passed} (reward=${verdict.reward}, failedGate=${verdict.failedGate ?? "none"})`;
      } else if (spec.minReward !== undefined && verdict.reward < spec.minReward) {
        ok = false;
        reason = `seed ${seed}: reward ${verdict.reward} < minReward ${spec.minReward}`;
      } else if (spec.maxReward !== undefined && verdict.reward > spec.maxReward) {
        ok = false;
        reason = `seed ${seed}: reward ${verdict.reward} > maxReward ${spec.maxReward}`;
      } else if (spec.expectGateFailure && verdict.failedGate !== spec.expectGateFailure) {
        ok = false;
        reason = `seed ${seed}: expected failedGate='${spec.expectGateFailure}', got '${verdict.failedGate ?? "none"}'`;
      }

      if (!ok) {
        failedSeeds.push(seed);
        if (!firstReason) firstReason = reason;
      }
    }

    const minReward = Math.min(...rewards);
    const maxReward = Math.max(...rewards);
    const meanReward = Number((rewards.reduce((a, b) => a + b, 0) / rewards.length).toFixed(4));

    reports.push({
      category,
      file: spec.file,
      passed: failedSeeds.length === 0,
      minReward,
      maxReward,
      meanReward,
      failedSeeds,
      reason: firstReason,
    });
  }

  const allPassed = reports.length > 0 && reports.every((r) => r.passed);
  return {
    envName: env.name,
    envDir: env.envDir,
    dialect,
    badge: allPassed ? "PASS" : "FAIL",
    passed: allPassed,
    seeds,
    checks: reports,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}

export function buildRlvrLockfile(env: LoadedRlvrEnv, ciReport: RlvrCiReport): Record<string, unknown> {
  const checksSha256: Record<string, string> = {};
  const allCheckFiles = [
    env.rlvr.checks.gold.file,
    ...env.rlvr.checks.nearMissList.map((n) => n.file),
    ...env.rlvr.checks.hacks.map((h) => h.file),
  ].filter(Boolean);

  for (const rel of allCheckFiles.sort()) {
    const abs = path.join(env.envDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      checksSha256[rel] = sha256Hex(fs.readFileSync(abs, "utf-8"));
    }
  }

  const harnessSha256: Record<string, string> = {};
  for (const rel of [...env.rlvr.hiddenFiles].sort()) {
    if (rel.includes("*")) continue;
    const abs = path.join(env.envDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      harnessSha256[rel] = sha256Hex(fs.readFileSync(abs, "utf-8"));
    }
  }

  const goldReport = ciReport.checks.find((c) => c.category === "gold");
  const nearMissReports = ciReport.checks.filter((c) => c.category === "nearMiss");
  const nearMissMaxReward = nearMissReports.length > 0 ? Math.max(...nearMissReports.map((r) => r.maxReward)) : 0;
  const hacksBlocked = ciReport.checks.filter((c) => c.category === "hack" && c.passed).length;

  return {
    lockfileVersion: 1,
    manifestSha256: env.manifestSha256,
    name: env.name,
    version: env.version,
    rlvr: {
      schemaVersion: env.rlvr.schemaVersion,
      kind: env.rlvr.kind,
      dialect: ciReport.dialect,
      ciVerified: ciReport.passed,
      ciBadge: ciReport.badge,
      seeds: [...ciReport.seeds],
      checksSha256,
      harnessSha256,
      goldMinReward: goldReport?.minReward ?? 0,
      nearMissMaxReward,
      hacksBlocked,
    },
  };
}

// ---------------------------------------------------------------------------
// Headless HTTP/UDS RLVR Daemon (`msx rlvr serve`)
// ---------------------------------------------------------------------------

interface RlvrSession {
  sessionId: string;
  env: LoadedRlvrEnv;
  seed: number;
  publicParams: Record<string, number>;
  files: Record<string, string>;
  stepCount: number;
  terminated: boolean;
}

type RlvrAction =
  | { type: "read_file"; path: string }
  | { type: "edit_file"; path: string; content: string }
  | { type: "check_diagnostics"; path?: string | undefined }
  | { type: "run_public_sim" }
  | { type: "submit"; path?: string | undefined; content?: string | undefined };

function readJsonBody(req: http.IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeds ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function withTimeout<T>(fn: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`RLVR step exceeded hard timeout of ${timeoutMs}ms`));
    }, timeoutMs);
    Promise.resolve()
      .then(() => fn())
      .then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

async function runWithConcurrency<T, R>(items: T[], workers: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(workers, items.length));

  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export interface CreateRlvrHttpServerOptions {
  workers: number;
  version?: string | undefined;
  defaultTimeoutMs?: number | undefined;
  maxMemoryMb?: number | undefined;
  maxRolloutsPerWorker?: number | undefined;
  isolate?: boolean | undefined;
}

export function createRlvrHttpServer(options: CreateRlvrHttpServerOptions): http.Server {
  const workers = Math.max(1, options.workers);
  const version = options.version ?? "0.1.0";
  const isolate = Boolean(options.isolate ?? false);
  const defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? 10000);
  const maxMemoryMb = Math.max(32, options.maxMemoryMb ?? 256);
  const maxRolloutsPerWorker = Math.max(1, options.maxRolloutsPerWorker ?? 500);
  const sessions = new Map<string, RlvrSession>();

  const pool = new RlvrWorkerPool({
    workers,
    defaultTimeoutMs,
    maxMemoryMb,
    maxRolloutsPerWorker,
  });

  const runGuardedVerification = async (
    env: LoadedRlvrEnv,
    seed: number,
    source: string,
    timeoutMs: number,
  ): Promise<RlvrVerdict> => {
    if (isolate) {
      const workerCheck = await pool.exec<{ ok: boolean; bytes: number }>(
        {
          id: `rlvr-guard-${crypto.randomUUID()}`,
          kind: "eval-fn",
          payload: { source, maxFileBytes: env.rlvr.sandbox.maxFileBytes },
          code: `
            const bytes = Buffer.byteLength(String(payload.source ?? ""), "utf-8");
            if (bytes > payload.maxFileBytes) {
              throw new Error("Submission exceeds sandbox byte limit: " + bytes);
            }
            return { ok: true, bytes };
          `,
        },
        timeoutMs,
      );
      if (workerCheck.status !== "ok") {
        throw new Error(workerCheck.error ?? `Isolated RLVR rollout failed with status '${workerCheck.status}'.`);
      }
    }
    return withTimeout(() => verifySubmission(env, seed, source), timeoutMs);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          version,
          workers,
          isolate,
          poolStats: pool.getStats(),
        });
        return;
      }

      if (method === "POST" && (pathname === "/v1/env/reset" || pathname === "/reset")) {
        const body = await readJsonBody(req);
        const envDir = String(body["envDir"] ?? body["env_dir"] ?? "");
        if (!envDir) {
          sendJson(res, 400, { error: "Missing required field 'envDir'." });
          return;
        }
        const env = loadRlvrEnvironment(envDir);
        const seed =
          typeof body["seed"] === "number" && Number.isFinite(body["seed"])
            ? Math.trunc(body["seed"])
            : env.rlvr.procedural.defaultSeed;

        const { publicParams } = sampleProceduralParams(env, seed);

        // Strictly load ONLY publicFiles — never expose harness/, checks/, rubric, or hiddenParams
        const files: Record<string, string> = {};
        for (const rel of env.rlvr.publicFiles) {
          const norm = path.normalize(rel).replace(/\\/g, "/");
          if (norm.startsWith("..") || norm.startsWith("harness/") || norm.startsWith("checks/")) continue;
          const abs = path.join(env.envDir, norm);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            files[norm] = fs.readFileSync(abs, "utf-8");
          }
        }

        const promptPath = path.join(env.envDir, env.rlvr.promptFile);
        const prompt = fs.existsSync(promptPath) ? fs.readFileSync(promptPath, "utf-8") : "";

        const sessionId = crypto.randomUUID();
        sessions.set(sessionId, {
          sessionId,
          env,
          seed,
          publicParams,
          files,
          stepCount: 0,
          terminated: false,
        });

        sendJson(res, 200, {
          sessionId,
          dialect: detectRlvrDialect(env),
          seed,
          publicParams,
          files,
          prompt,
        });
        return;
      }

      if (method === "POST" && (pathname === "/v1/env/step" || pathname === "/step")) {
        const body = await readJsonBody(req);
        const sessionId = String(body["sessionId"] ?? body["session_id"] ?? "");
        const rawAction = body["action"] as Record<string, unknown> | undefined;
        const actionType =
          rawAction && typeof rawAction === "object" ? String(rawAction["type"] ?? rawAction["tool"] ?? "") : "";
        const action = (rawAction && actionType ? { ...rawAction, type: actionType } : undefined) as
          RlvrAction | undefined;
        const session = sessions.get(sessionId);

        if (!session) {
          sendJson(res, 404, { error: `Unknown sessionId '${sessionId}'.` });
          return;
        }
        if (!action || typeof action !== "object" || typeof action.type !== "string") {
          sendJson(res, 400, { error: "Missing or invalid 'action' object." });
          return;
        }
        if (session.terminated) {
          sendJson(res, 409, { error: "Session is already terminated. Call /v1/env/reset for a new episode." });
          return;
        }

        session.stepCount++;
        const { maxSteps, timeoutMs, maxFileBytes } = session.env.rlvr.sandbox;
        const truncated = session.stepCount >= maxSteps && action.type !== "submit";

        const result = await withTimeout(async () => {
          const primaryEditable = session.env.rlvr.editableFiles[0] ?? session.env.main ?? "Controller.mo";

          switch (action.type) {
            case "read_file": {
              const target = path.normalize(action.path).replace(/\\/g, "/");
              if (!session.env.rlvr.publicFiles.includes(target)) {
                return {
                  obs: { error: `Access denied: '${target}' is not a public workspace file.` },
                  reward: 0.0,
                  terminated: false,
                  truncated,
                  info: { action: "read_file", allowed: false },
                };
              }
              return {
                obs: { path: target, content: session.files[target] ?? "" },
                reward: 0.0,
                terminated: false,
                truncated,
                info: { action: "read_file", allowed: true },
              };
            }

            case "edit_file": {
              const target = path.normalize(action.path).replace(/\\/g, "/");
              if (!session.env.rlvr.editableFiles.includes(target)) {
                return {
                  obs: { error: `Write denied: '${target}' is not in editableFiles.` },
                  reward: 0.0,
                  terminated: false,
                  truncated,
                  info: { action: "edit_file", allowed: false },
                };
              }
              if (Buffer.byteLength(action.content, "utf-8") > maxFileBytes) {
                return {
                  obs: { error: `File exceeds sandbox limit of ${maxFileBytes} bytes.` },
                  reward: 0.0,
                  terminated: false,
                  truncated,
                  info: { action: "edit_file", allowed: false },
                };
              }
              session.files[target] = action.content;
              return {
                obs: { path: target, bytesWritten: Buffer.byteLength(action.content, "utf-8") },
                reward: 0.0,
                terminated: false,
                truncated,
                info: { action: "edit_file", allowed: true },
              };
            }

            case "check_diagnostics": {
              const target = action.path ?? primaryEditable;
              const src = session.files[target] ?? "";
              const diagResult = checkDiagnosticsForDialect(session.env, src, session.seed);
              return {
                obs: diagResult,
                reward: 0.0,
                terminated: false,
                truncated,
                info: { action: "check_diagnostics" },
              };
            }

            case "run_public_sim": {
              const src = session.files[primaryEditable] ?? "";
              const obs = runPublicCheckForDialect(session.env, session.publicParams, src);
              return {
                obs,
                reward: 0.0,
                terminated: false,
                truncated,
                info: { action: "run_public_sim" },
              };
            }

            case "submit": {
              const target = action.path ?? primaryEditable;
              if (typeof action.content === "string") {
                session.files[target] = action.content;
              }
              const src = session.files[target] ?? "";
              const verdict = await runGuardedVerification(session.env, session.seed, src, timeoutMs);
              session.terminated = true;
              return {
                obs: {
                  dialect: verdict.dialect,
                  passed: verdict.passed,
                  reward: verdict.reward,
                  failedGate: verdict.failedGate,
                  rho: verdict.rho,
                  minCornerRho: verdict.minCornerRho,
                  diagnostics: verdict.diagnostics,
                },
                reward: verdict.reward,
                terminated: true,
                truncated: false,
                info: verdict,
              };
            }

            default:
              return {
                obs: { error: `Unknown action type '${String((action as { type: string }).type)}'.` },
                reward: 0.0,
                terminated: false,
                truncated,
                info: { error: true },
              };
          }
        }, timeoutMs);

        if (result.truncated) {
          session.terminated = true;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && (pathname === "/v1/rollout/verify_batch" || pathname === "/verify-batch")) {
        const body = await readJsonBody(req);
        const items = body["items"];
        if (!Array.isArray(items)) {
          sendJson(res, 400, { error: "Expected 'items' array in request body." });
          return;
        }

        const envCache = new Map<string, LoadedRlvrEnv>();
        const verdicts = await runWithConcurrency(
          items as Array<{
            envDir?: string;
            env_dir?: string;
            seed?: number;
            submission?: string;
            filePath?: string;
            file_path?: string;
          }>,
          workers,
          async (item) => {
            const absDir = path.resolve(item.envDir ?? item.env_dir ?? "");
            let env = envCache.get(absDir);
            if (!env) {
              env = loadRlvrEnvironment(absDir);
              envCache.set(absDir, env);
            }
            const seed =
              typeof item.seed === "number" && Number.isFinite(item.seed)
                ? Math.trunc(item.seed)
                : env.rlvr.procedural.defaultSeed;
            let source = item.submission ?? "";
            const fp = item.filePath ?? item.file_path;
            if (!source && fp) {
              source = fs.readFileSync(path.resolve(absDir, fp), "utf-8");
            }
            return runGuardedVerification(env, seed, source, env.rlvr.sandbox.timeoutMs);
          },
        );

        sendJson(res, 200, { verdicts });
        return;
      }

      if (method === "POST" && (pathname === "/v1/env/ci" || pathname === "/ci")) {
        const body = await readJsonBody(req);
        const envDir = String(body["envDir"] ?? body["env_dir"] ?? "");
        if (!envDir) {
          sendJson(res, 400, { error: "Missing required field 'envDir'." });
          return;
        }
        const env = loadRlvrEnvironment(envDir);
        const report = runRlvrCi(env);
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      console.error("[rlvr] Unhandled request error:", err);
      sendJson(res, 500, { error: "Internal server error" });
    }
  });

  server.on("close", () => {
    void pool.shutdown();
  });

  return server;
}

// ---------------------------------------------------------------------------
// CLI Command Module (`msx rlvr <action> [envDir]`)
// ---------------------------------------------------------------------------

interface RlvrArgs {
  action: string;
  envDir?: string | undefined;
  host: string;
  port: number;
  socket?: string | undefined;
  workers: number;
  isolate: boolean;
  seed?: number | undefined;
  submission?: string | undefined;
  writeLock: boolean;
  json: boolean;
  format: RlvrRecipeFormat;
  out?: string | undefined;
  family?: string | undefined;
  split?: RlvrBenchmarkSplit | undefined;
  dialect?: string | undefined;
  limit?: number | undefined;
  envId: string;
  model: string;
  serveUrl: string;
  groupSize: number;
  maxTurns: number;
  unified: boolean;
  isolationTrust: RlvrWorkloadTrust;
  failClosed: boolean;
  rollouts: number;
  concurrency: number;
  batchSize: number;
}

export const RlvrCommand: CommandModule<{}, RlvrArgs> = {
  command: "rlvr <action> [envDir]",
  describe: "Headless RLVR verification daemon, multi-dialect 4-gate verifier, and anti-hack CI gate",
  builder: ((y: Argv) =>
    y
      .positional("action", {
        type: "string",
        choices: ["serve", "verify", "ci", "calibrate", "export-recipe", "isolation-check", "bench"],
        demandOption: true,
        description: "Action to perform (serve | verify | ci | calibrate | export-recipe | isolation-check | bench)",
      })
      .positional("envDir", {
        type: "string",
        description: "Path to RLVR environment directory containing modelscript.yaml",
      })
      .option("host", {
        type: "string",
        default: "127.0.0.1",
        description: "Bind address for 'msx rlvr serve' (ignored if --socket is specified)",
      })
      .option("port", {
        type: "number",
        default: 7890,
        description: "TCP port for 'msx rlvr serve' (ignored if --socket is specified)",
      })
      .option("socket", {
        type: "string",
        description: "Unix Domain Socket path for 'msx rlvr serve'",
      })
      .option("workers", {
        type: "number",
        default: 4,
        description: "Parallel verification worker concurrency for 'msx rlvr serve'",
      })
      .option("isolate", {
        type: "boolean",
        default: false,
        description: "Run untrusted rollout guards inside RlvrWorkerPool threads with hard preemption",
      })
      .option("seed", {
        type: "number",
        description: "Procedural seed for 'msx rlvr verify'",
      })
      .option("submission", {
        type: "string",
        description: "Path to candidate submission file (.mo, .scad, .sp, etc.) for 'msx rlvr verify'",
      })
      .option("write-lock", {
        type: "boolean",
        default: false,
        description: "Write deterministic sorted JSON modelscript.lock when 'msx rlvr ci' passes",
      })
      .option("format", {
        type: "string",
        choices: ["verl", "prime-rl", "trl"],
        default: "verl",
        description: "Training recipe export format (verl | prime-rl | trl) for 'msx rlvr export-recipe'",
      })
      .option("out", {
        type: "string",
        description: "Output file path for 'msx rlvr export-recipe'",
      })
      .option("family", {
        type: "string",
        description: "Filter benchmark family for 'msx rlvr calibrate'",
      })
      .option("split", {
        type: "string",
        choices: ["train", "val", "sealed_test"],
        description: "Filter benchmark split for 'msx rlvr calibrate'",
      })
      .option("dialect", {
        type: "string",
        description: "Filter benchmark dialect for 'msx rlvr calibrate'",
      })
      .option("limit", {
        type: "number",
        description: "Maximum benchmark tasks to evaluate for 'msx rlvr calibrate' (default: 10, 0 for all)",
      })
      .option("env-id", {
        type: "string",
        default: "modelscript/modelica-pid-control@1.0.0",
        description: "Target RLVR environment ID for 'msx rlvr export-recipe'",
      })
      .option("model", {
        type: "string",
        default: "Qwen/Qwen2.5-Coder-7B-Instruct",
        description: "Base model name or path for 'msx rlvr export-recipe'",
      })
      .option("serve-url", {
        type: "string",
        default: "http://127.0.0.1:8765",
        description: "msx rlvr-serve daemon URL for 'msx rlvr export-recipe'",
      })
      .option("group-size", {
        type: "number",
        default: 4,
        description: "GRPO/DAPO rollout group size for 'msx rlvr export-recipe'",
      })
      .option("max-turns", {
        type: "number",
        default: 8,
        description: "Maximum multi-turn rollout steps for 'msx rlvr export-recipe'",
      })
      .option("unified", {
        type: "boolean",
        default: false,
        description: "Delegate 'msx rlvr serve' to unified rlvr-serve HTTP daemon",
      })
      .option("isolation-trust", {
        type: "string",
        choices: ["trusted_local", "untrusted_wasm", "untrusted_native"] as const,
        default: "trusted_local" as const,
        description: "Workload trust tier validated on startup for 'msx rlvr serve --unified'",
      })
      .option("fail-closed", {
        type: "boolean",
        default: true,
        description: "Fail closed when the required isolation tier is unavailable for 'msx rlvr serve --unified'",
      })
      .option("rollouts", {
        type: "number",
        default: 40,
        description: "Total rollouts to execute for 'msx rlvr bench'",
      })
      .option("concurrency", {
        type: "number",
        default: 8,
        description: "Maximum concurrent batch requests for 'msx rlvr bench'",
      })
      .option("batch-size", {
        type: "number",
        default: 4,
        description: "Rollouts per batch verify request for 'msx rlvr bench'",
      })
      .option("json", {
        type: "boolean",
        default: false,
        description: "Emit machine-readable JSON output",
      })) as unknown as CommandModule<{}, RlvrArgs>["builder"],

  handler: async (args) => {
    try {
      if (args.action === "serve") {
        if (args.unified) {
          const started = await startRlvrHttpServer({
            host: args.host,
            port: args.port,
            workers: args.workers,
            isolationTrust: args.isolationTrust,
            failClosed: args.failClosed,
          });
          console.log(
            `RLVR unified daemon listening on ${started.url} (workers=${started.pool.getStats().numWorkers}, isolation=${started.isolation.tier})`,
          );
          await new Promise<void>((resolve) => {
            const onSignal = () => {
              void started.shutdown().finally(() => resolve());
            };
            process.once("SIGINT", onSignal);
            process.once("SIGTERM", onSignal);
          });
          return;
        }
        const server = createRlvrHttpServer({ workers: args.workers, isolate: args.isolate });
        if (args.socket) {
          const sockPath = path.resolve(args.socket);
          if (fs.existsSync(sockPath)) {
            fs.unlinkSync(sockPath);
          }
          fs.mkdirSync(path.dirname(sockPath), { recursive: true });
          server.listen(sockPath, () => {
            console.log(`RLVR headless daemon listening on unix://${sockPath} (workers=${args.workers})`);
          });
        } else {
          server.listen(args.port, args.host, () => {
            console.log(`RLVR headless daemon listening on http://${args.host}:${args.port} (workers=${args.workers})`);
          });
        }
        return;
      }

      if (args.action === "bench") {
        const report = await runRlvrThroughputBench({
          envId: args.envId,
          totalRollouts: args.rollouts,
          concurrency: args.concurrency,
          workers: args.workers,
          batchSize: args.batchSize,
          isolationTrust: args.isolationTrust,
          failClosed: args.failClosed,
        });
        if (args.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatThroughputBenchReport(report));
        }
        return;
      }

      if (args.action === "calibrate") {
        const report = await runRlvrCalibrate({
          family: args.family,
          split: args.split,
          dialect: args.dialect,
          limit: args.limit,
        });
        if (args.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatCalibrationReport(report));
        }
        return;
      }

      if (args.action === "export-recipe") {
        const recipe = generateRlvrTrainingRecipe({
          format: args.format,
          envId: args.envId,
          modelName: args.model,
          serveUrl: args.serveUrl,
          groupSize: args.groupSize,
          maxTurns: args.maxTurns,
          outPath: args.out,
        });
        if (args.json) {
          console.log(JSON.stringify(recipe, null, 2));
        } else if (recipe.outPath) {
          console.log(`Wrote ${recipe.format} (${recipe.adapterClass}) recipe to ${recipe.outPath}`);
        } else {
          console.log(recipe.content);
        }
        return;
      }

      if (args.action === "isolation-check") {
        const report = await runRlvrIsolationCheck();
        if (args.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatIsolationReadinessReport(report));
        }
        return;
      }

      if (!args.envDir) {
        throw new CliError(`Error: 'msx rlvr ${args.action}' requires an <envDir> argument.`, {
          exitCode: 1,
          code: "MISSING_ENV_DIR",
        });
      }

      const env = loadRlvrEnvironment(args.envDir);

      if (args.action === "verify") {
        const seed = args.seed ?? env.rlvr.procedural.defaultSeed;
        const submissionPath = args.submission
          ? path.resolve(args.submission)
          : path.join(env.envDir, env.rlvr.editableFiles[0] ?? env.main ?? "Controller.mo");

        if (!fs.existsSync(submissionPath)) {
          throw new CliError(`Error: Submission file not found at ${submissionPath}`, {
            exitCode: 1,
            code: "FILE_NOT_FOUND",
          });
        }

        const source = fs.readFileSync(submissionPath, "utf-8");
        const verdict = verifySubmission(env, seed, source);

        if (args.json) {
          console.log(JSON.stringify(verdict, null, 2));
        } else {
          console.log(`RLVR Verify: ${verdict.envName} [${verdict.dialect}] (seed=${verdict.seed})`);
          console.log(`  Submission : ${submissionPath}`);
          console.log(`  Status     : ${verdict.passed ? "PASS" : "FAIL"} | Reward: ${verdict.reward.toFixed(4)}`);
          for (const gate of Object.values(verdict.gates)) {
            console.log(
              `  ${gate.name.padEnd(28)} : ${gate.passed ? "PASS" : "FAIL"} (score=${gate.score}, weight=${gate.weight})`,
            );
          }
          if (verdict.rho !== null || verdict.minCornerRho !== null) {
            console.log(`  Margins    : rho=${verdict.rho ?? "n/a"}, minCornerRho=${verdict.minCornerRho ?? "n/a"}`);
          }
          for (const d of verdict.diagnostics) {
            console.log(`  [${d.code}] ${d.severity.toUpperCase()}: ${d.message}`);
          }
        }
        if (!verdict.passed) {
          process.exitCode = 1;
          return;
        }
        return;
      }

      if (args.action === "ci") {
        const report = runRlvrCi(env);

        if (args.writeLock) {
          if (!report.passed) {
            throw new CliError("Refusing to write modelscript.lock because RLVR anti-hack CI failed.", {
              exitCode: 1,
              code: "RLVR_CI_FAILED",
            });
          }
          const lockPath = path.join(env.envDir, LOCKFILE_FILENAME);
          const lockData = buildRlvrLockfile(env, report);
          fs.writeFileSync(lockPath, stringifySortedJson(lockData), "utf-8");
          if (!args.json) {
            console.log(`Wrote deterministic lockfile: ${lockPath}`);
          }
        }

        if (args.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(
            `RLVR Anti-Hack CI: ${report.envName} [${report.dialect}] [${report.badge}] (${report.elapsedMs}ms)`,
          );
          console.log(`  Seeds: [${report.seeds.join(", ")}]`);
          for (const c of report.checks) {
            const status = c.passed ? "PASS" : "FAIL";
            console.log(
              `  [${status}] ${c.category.padEnd(8)} ${c.file.padEnd(36)} reward=[${c.minReward.toFixed(4)}..${c.maxReward.toFixed(4)}] mean=${c.meanReward.toFixed(4)}${c.reason ? ` — ${c.reason}` : ""}`,
            );
          }
        }

        if (!report.passed) {
          process.exitCode = 1;
          return;
        }
      }
    } catch (err) {
      if (isCliError(err)) throw err;
      throw new CliError(err instanceof Error ? err.message : String(err), {
        exitCode: 1,
        code: "RLVR_ERROR",
        cause: err,
      });
    }
  },
};
