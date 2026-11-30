// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hub RLVR REST API & Certified Leaderboard routes (`/api/v1/rlvr`).
 *
 * Auto-discovers local RLVR environments (`packages/examples/rlvr-*` and published
 * `.modelscript/rlvr-card.json` artifacts) using `evaluatePublishedRlvrEnvironment`,
 * caches discovery in memory, enforces strict public redaction (never exposing `rubric`,
 * `checks`, `hiddenParams`, or `harness/`), and provides deterministic server-side
 * trace certification and sealed evaluation.
 */

import * as rlvrCore from "@modelscript/rlvr-core";
import {
  BENCHMARK_FAMILIES,
  listBenchmarkTasks,
  type RlvrBenchmarkFilter,
  type RlvrBenchmarkSplit,
  type RlvrBenchmarkTaskMeta,
  type RlvrDifficultyTier,
} from "@modelscript/rlvr-core";
import {
  MANIFEST_FILENAME,
  createDefaultRlvrGateExecutor,
  evaluateRlvrSubmission,
  parseModelScriptYaml,
  projectAgentWorkspace,
  redactManifestForAgent,
  sampleProceduralParams,
  type ModelScriptManifest,
  type RlvrCiBadgeTier,
  type RlvrDiagnostic,
  type RlvrEpisodeMode,
  type RlvrEpisodeSpec,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
  type RlvrGateSpec,
  type RlvrManifestSection,
  type RlvrModality,
  type RlvrProceduralParamSpec,
  type RlvrProceduralSpec,
  type RlvrRubricSpec,
  type RlvrSandboxSpec,
  type RlvrWorkspaceLayout,
} from "@modelscript/runtime";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePublishedRlvrEnvironment, type RlvrPublishCiReport } from "../services/rlvr-publish-ci.js";
import {
  RlvrCertificateSigner,
  RlvrHubStore,
  canonicalizeCertificatePayload,
  type RlvrCertificatePayloadData,
  type RlvrEvalJob,
  type RlvrEvalJobResult,
  type RlvrEvalJobStatus,
  type RlvrLeaderboardEntry,
  type RlvrSqliteDatabaseLike,
  type RlvrStoredCertificate,
  type RlvrVerificationCertificate,
} from "../services/rlvr-store.js";

export { canonicalizeCertificatePayload };
export type {
  RlvrCertificatePayloadData,
  RlvrEvalJob,
  RlvrEvalJobResult,
  RlvrEvalJobStatus,
  RlvrLeaderboardEntry,
  RlvrStoredCertificate,
  RlvrVerificationCertificate,
};

export interface RlvrSignedCertificate extends RlvrVerificationCertificate, RlvrCertificatePayloadData {
  /** Base64-encoded Ed25519 signature over the canonical JSON certificate payload. */
  signature: string;
  /** SPKI PEM-encoded Ed25519 public key for independent offline verification. */
  publicKeyPem: string;
}

export interface RlvrSigningKeyPair {
  publicKey: crypto.KeyObject | string;
  privateKey: crypto.KeyObject | string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const DEFAULT_EXAMPLES_ROOT = path.join(DEFAULT_REPO_ROOT, "packages", "examples");
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".modelscript", ".cache"]);
const FORBIDDEN_PUBLIC_KEYS = new Set(["rubric", "checks", "hiddenParams", "hiddenFiles", "hidden"]);

export interface RlvrEnvironmentCard {
  envId: string;
  org: string;
  slug: string;
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  languages: string[];
  modality: RlvrModality;
  episodeMode: RlvrEpisodeMode;
  procedural: boolean;
  sealedEval: boolean;
  ciBadge: RlvrCiBadgeTier;
  passed: boolean;
  p50Ms: number;
  p95Ms: number;
  manifestSha256: string;
  episode?: RlvrEpisodeSpec | undefined;
  sandbox?: RlvrSandboxSpec | undefined;
  publicParams?: Record<string, RlvrProceduralParamSpec> | undefined;
  publicFiles: string[];
  editableFiles: string[];
  redactedManifest: ModelScriptManifest;
  leaderboardCount: number;
}

export interface RlvrRouterOptions {
  /** Override root directory scanned for `rlvr-*` example environments. */
  examplesRoot?: string | undefined;
  /** Optional storage/artifacts root scanned for published `.modelscript/rlvr-card.json` artifacts. */
  storageDataDir?: string | undefined;
  /** Additional explicit environment directories to include. */
  extraEnvDirs?: string[] | undefined;
  /** Optional Ed25519 signing keypair override (otherwise loaded from env/storage or generated). */
  signingKeyPair?: RlvrSigningKeyPair | undefined;
  /** Optional SQLite database handle (e.g. `LibraryDatabase.db`) for durable RLVR persistence. */
  database?: RlvrSqliteDatabaseLike | undefined;
}

interface DiscoveredRlvrEnv {
  envId: string;
  org: string;
  slug: string;
  dirName: string;
  libraryPath: string | null;
  report: RlvrPublishCiReport;
  cardBase: Omit<RlvrEnvironmentCard, "leaderboardCount">;
  normalizedManifest: ModelScriptManifest | null;
  workspaceFiles: Record<string, string> | null;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function sortJsonKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeysDeep);
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) {
        sorted[key] = sortJsonKeysDeep(v);
      }
    }
    return sorted;
  }
  return value;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function parseOrgAndSlug(rawName: string): { org: string; slug: string; envId: string } {
  const cleaned = rawName.trim().replace(/^@/, "");
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx > 0 && slashIdx < cleaned.length - 1) {
    const org = cleaned.slice(0, slashIdx);
    const slug = cleaned.slice(slashIdx + 1);
    return { org, slug, envId: `${org}/${slug}` };
  }
  return { org: "modelscript", slug: cleaned, envId: `modelscript/${cleaned}` };
}

/**
 * Defense-in-depth recursive sanitizer for public RLVR payloads.
 * Strips forbidden keys (`rubric`, `checks`, `hiddenParams`, `hiddenFiles`, `hidden`)
 * and removes any `harness/` references.
 */
function sanitizePublicValue<T>(value: T): T {
  if (Array.isArray(value)) {
    const filtered = value
      .filter((item) => !(typeof item === "string" && /(?:^|\/)harness\//i.test(item)))
      .map((item) => sanitizePublicValue(item));
    return filtered as unknown as T;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (FORBIDDEN_PUBLIC_KEYS.has(key)) continue;
      if (val === undefined) continue;
      out[key] = sanitizePublicValue(val);
    }
    return out as unknown as T;
  }
  return value;
}

function sanitizeDiagnosticsForPublic(diags: RlvrDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    ...(d.file && !/(?:^|\/)harness\//i.test(d.file) ? { file: d.file } : {}),
    ...(d.line !== undefined ? { line: d.line } : {}),
    message: d.message.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>"),
  }));
}

function loadWorkspaceFiles(libraryPath: string): Record<string, string> {
  const files: Record<string, string> = {};

  const walk = (currentDir: string, relPrefix: string): void => {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 2 * 1024 * 1024) continue;
          files[relPath] = fs.readFileSync(fullPath, "utf-8");
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  walk(libraryPath, "");
  return files;
}

// ── Server-side manifest normalization & deterministic gate execution ──

function normalizeProceduralSpec(rawProc: unknown): RlvrProceduralSpec | undefined {
  if (!isRecord(rawProc)) return undefined;

  if (isRecord(rawProc["params"])) {
    const prng = typeof rawProc["prng"] === "string" ? rawProc["prng"] : "xoshiro256ss";
    const range =
      Array.isArray(rawProc["publicSeedRange"]) && rawProc["publicSeedRange"].length === 2
        ? ([Number(rawProc["publicSeedRange"][0]), Number(rawProc["publicSeedRange"][1])] as [number, number])
        : ([0, 100_000] as [number, number]);
    return {
      prng,
      publicSeedRange: range,
      params: rawProc["params"] as Record<string, RlvrProceduralParamSpec>,
    };
  }

  const params: Record<string, RlvrProceduralParamSpec> = {};
  const addGroup = (group: unknown, visibility: "public" | "hidden"): void => {
    if (!isRecord(group)) return;
    for (const [key, spec] of Object.entries(group)) {
      if (!isRecord(spec)) continue;
      params[key] = {
        dist:
          spec["dist"] === "choice" || spec["dist"] === "int" || spec["dist"] === "uniform" ? spec["dist"] : "uniform",
        ...(typeof spec["min"] === "number" ? { min: spec["min"] } : {}),
        ...(typeof spec["max"] === "number" ? { max: spec["max"] } : {}),
        ...(Array.isArray(spec["values"]) ? { values: spec["values"] as (number | string | boolean)[] } : {}),
        ...(typeof spec["unit"] === "string" ? { unit: spec["unit"] } : {}),
        visibility,
      };
    }
  };

  addGroup(rawProc["publicParams"], "public");
  addGroup(rawProc["hiddenParams"], "hidden");

  if (Object.keys(params).length === 0) return undefined;

  return {
    prng: typeof rawProc["prng"] === "string" ? rawProc["prng"] : "xoshiro256ss",
    publicSeedRange: [0, 100_000],
    params,
  };
}

function normalizeRubricSpec(rawRubric: unknown): RlvrRubricSpec | undefined {
  if (!isRecord(rawRubric)) return undefined;

  if (Array.isArray(rawRubric["gates"])) {
    const gates = rawRubric["gates"] as RlvrGateSpec[];
    const execution = rawRubric["execution"] === "all" ? "all" : "fast-fail";
    const hardPassRequires = Array.isArray(rawRubric["hardPassRequires"])
      ? asStringArray(rawRubric["hardPassRequires"])
      : gates.filter((g) => g.required !== false).map((g) => g.id);
    return { execution, hardPassRequires, gates };
  }

  if (isRecord(rawRubric["gates"])) {
    const gates: RlvrGateSpec[] = [];
    let idx = 0;
    for (const [gateId, gateRaw] of Object.entries(rawRubric["gates"])) {
      if (!isRecord(gateRaw)) continue;
      const lower = gateId.toLowerCase();
      let gateNum = idx;
      let kind: RlvrGateSpec["kind"] = "custom";
      if (lower.includes("antihack") || lower.includes("anti_hack") || lower.startsWith("gate0")) {
        gateNum = 0;
        kind = "anti-hack";
      } else if (lower.includes("blt") || lower.includes("balance") || lower.includes("structural")) {
        gateNum = 2;
        kind = "balance-blt";
      } else if (lower.includes("parse") || lower.includes("lint") || lower.startsWith("gate1")) {
        gateNum = 1;
        kind = "parse-type-lint";
      } else if (lower.includes("sim") || lower.includes("stl") || lower.startsWith("gate2")) {
        gateNum = 3;
        kind = "simulation-stl";
      } else if (lower.includes("zonotope") || lower.includes("formal") || lower.startsWith("gate3")) {
        gateNum = 4;
        kind = "formal-zonotope";
      }

      const reqInputs = asStringArray(gateRaw["requiredInputs"]);
      const reqOutputs = asStringArray(gateRaw["requiredOutputs"]);
      const requiredSymbols = [...reqInputs, ...reqOutputs];
      const isRequired = typeof rawRubric["passThreshold"] === "number" ? kind !== "formal-zonotope" : true;

      gates.push({
        id: gateId,
        gate: gateNum,
        kind,
        weight: typeof gateRaw["weight"] === "number" ? gateRaw["weight"] : 1,
        required: isRequired,
        ...(requiredSymbols.length > 0 ? { requiredSymbols } : {}),
        ...(typeof gateRaw["forbidAlgebraicLoops"] === "boolean"
          ? { forbidAlgebraicLoop: gateRaw["forbidAlgebraicLoops"] }
          : {}),
        config: { ...gateRaw },
      });
      idx++;
    }

    return {
      execution: rawRubric["execution"] === "all" ? "all" : "fast-fail",
      hardPassRequires: gates.filter((g) => g.required !== false).map((g) => g.id),
      gates,
    };
  }

  return undefined;
}

function normalizeRlvrManifestForEval(parsed: ModelScriptManifest): ModelScriptManifest {
  const rawRlvr = (parsed.rlvr ?? {}) as unknown as Record<string, unknown>;
  const rawWs = (parsed.workspace ?? {}) as unknown as Record<string, unknown>;
  const rawSandbox = isRecord(rawRlvr["sandbox"]) ? rawRlvr["sandbox"] : {};
  const rawEpisode = isRecord(rawRlvr["episode"]) ? rawRlvr["episode"] : {};

  const modality: RlvrModality =
    rawRlvr["modality"] === "cad" || rawRlvr["modality"] === "wam" || rawRlvr["modality"] === "code"
      ? rawRlvr["modality"]
      : "code";

  const editablePaths = Array.from(
    new Set([
      ...asStringArray(rawEpisode["editablePaths"]),
      ...asStringArray(rawRlvr["editableFiles"]),
      ...asStringArray(rawWs["editable"]),
    ]),
  );

  const publicPaths = Array.from(
    new Set([...asStringArray(rawWs["public"]), ...asStringArray(rawRlvr["publicFiles"])]),
  );

  const hiddenPaths = Array.from(
    new Set([...asStringArray(rawWs["hidden"]), ...asStringArray(rawRlvr["hiddenFiles"])]),
  );

  const promptPath =
    typeof rawWs["promptPath"] === "string"
      ? rawWs["promptPath"]
      : typeof rawRlvr["promptFile"] === "string"
        ? rawRlvr["promptFile"]
        : undefined;

  const episode: RlvrEpisodeSpec = {
    mode: rawEpisode["mode"] === "single-turn" ? "single-turn" : "multi-turn",
    maxTurns:
      typeof rawEpisode["maxTurns"] === "number"
        ? rawEpisode["maxTurns"]
        : typeof rawSandbox["maxSteps"] === "number"
          ? rawSandbox["maxSteps"]
          : 16,
    editablePaths,
    allowedTools:
      Array.isArray(rawEpisode["allowedTools"]) && rawEpisode["allowedTools"].length > 0
        ? (rawEpisode["allowedTools"] as RlvrEpisodeSpec["allowedTools"])
        : ["read_file", "edit_file", "check_diagnostics", "run_public_sim", "submit"],
  };

  const sandbox: RlvrSandboxSpec = {
    timeoutMs: typeof rawSandbox["timeoutMs"] === "number" ? rawSandbox["timeoutMs"] : 5_000,
    memoryLimitMiB: typeof rawSandbox["memoryLimitMiB"] === "number" ? rawSandbox["memoryLimitMiB"] : 128,
    fuelBudget: typeof rawSandbox["fuelBudget"] === "number" ? rawSandbox["fuelBudget"] : 200_000,
    sealedEval: typeof rawSandbox["sealedEval"] === "boolean" ? rawSandbox["sealedEval"] : true,
  };

  const procedural = normalizeProceduralSpec(rawRlvr["procedural"]);
  const rubric = normalizeRubricSpec(rawRlvr["rubric"]);

  const normalizedRlvr: RlvrManifestSection = {
    modality,
    episode,
    sandbox,
    ...(procedural !== undefined ? { procedural } : {}),
    ...(rubric !== undefined ? { rubric } : {}),
  };

  const normalizedWorkspace: RlvrWorkspaceLayout | undefined =
    publicPaths.length > 0 || hiddenPaths.length > 0 || editablePaths.length > 0 || promptPath
      ? {
          ...(publicPaths.length > 0 ? { public: publicPaths } : {}),
          ...(hiddenPaths.length > 0 ? { hidden: hiddenPaths } : {}),
          ...(editablePaths.length > 0 ? { editable: editablePaths } : {}),
          ...(promptPath !== undefined ? { promptPath } : {}),
        }
      : undefined;

  return {
    name: parsed.name,
    version: parsed.version,
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.license !== undefined ? { license: parsed.license } : {}),
    ...(parsed.main !== undefined ? { main: parsed.main } : {}),
    ...(parsed.languages !== undefined ? { languages: parsed.languages } : {}),
    ...(parsed.modelicaVersion !== undefined ? { modelicaVersion: parsed.modelicaVersion } : {}),
    rlvr: normalizedRlvr,
    ...(normalizedWorkspace !== undefined ? { workspace: normalizedWorkspace } : {}),
  };
}

function stripComments(source: string): string {
  return source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractEquationSection(source: string): string {
  const cleaned = stripComments(source);
  const match = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(cleaned);
  return match?.[1] ?? "";
}

function checkConfigAntiHackRules(
  source: string,
  config: Record<string, unknown>,
  targetFile: string,
): RlvrDiagnostic[] {
  const diags: RlvrDiagnostic[] = [];
  const cleaned = stripComments(source);
  const eqBody = extractEquationSection(source);

  const requiredInputs = asStringArray(config["requiredInputs"]);
  for (const inp of requiredInputs) {
    const re = new RegExp(`\\binput\\b[^;]*\\b${inp}\\b`);
    if (!re.test(cleaned)) {
      diags.push({
        code: "RLVR_MISSING_INPUT",
        severity: "error",
        file: targetFile,
        message: `Required input '${inp}' is not declared.`,
      });
    }
  }

  const requiredOutputs = asStringArray(config["requiredOutputs"]);
  for (const out of requiredOutputs) {
    const re = new RegExp(`\\boutput\\b[^;]*\\b${out}\\b`);
    if (!re.test(cleaned)) {
      diags.push({
        code: "RLVR_MISSING_OUTPUT",
        severity: "error",
        file: targetFile,
        message: `Required output '${out}' is not declared.`,
      });
    }
  }

  const forbidUnusedInputs = asStringArray(config["forbidUnusedInputs"]);
  for (const inp of forbidUnusedInputs) {
    const re = new RegExp(`\\b${inp}\\b`);
    if (!re.test(eqBody)) {
      diags.push({
        code: "RLVR_UNUSED_INPUT",
        severity: "error",
        file: targetFile,
        message: `Required feedback input '${inp}' is unused in equation section.`,
      });
    }
  }

  if (config["forbidConstantOutput"] === true) {
    const outputNames = new Set<string>(requiredOutputs);
    const outDeclRe = /\boutput\s+(?:Real|Integer|Boolean)\s+([A-Za-z_]\w*)/g;
    let m: RegExpExecArray | null;
    while ((m = outDeclRe.exec(cleaned)) !== null) {
      if (m[1]) outputNames.add(m[1]);
    }
    for (const stmt of eqBody.split(";")) {
      const s = stmt.trim();
      if (!s) continue;
      const eqMatch = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(s);
      if (!eqMatch) continue;
      const lhs = eqMatch[1]!;
      const rhs = eqMatch[2]!.trim();
      if (outputNames.has(lhs) && /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(rhs)) {
        diags.push({
          code: "RLVR_CONSTANT_OUTPUT",
          severity: "error",
          file: targetFile,
          message: `Output '${lhs}' is hardcoded to constant '${rhs}'.`,
        });
      }
    }
  }

  return diags;
}

function extractNumericParam(source: string, name: string, fallback: number): number {
  const re = new RegExp(`\\bparameter\\s+Real\\s+${name}\\s*=\\s*([+-]?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)`, "i");
  const m = re.exec(stripComments(source));
  if (!m?.[1]) return fallback;
  const val = Number(m[1]);
  return Number.isFinite(val) ? val : fallback;
}

interface BuckStlSpec {
  maxOvershootFrac: number;
  maxUndershootFrac: number;
  settlingWindowSec: number;
  settlingBandFrac: number;
  dutyMin: number;
  dutyMax: number;
}

function parseBuckStlSpec(raw: unknown): BuckStlSpec | null {
  if (!isRecord(raw)) return null;
  if (typeof raw["maxOvershootFrac"] !== "number" || typeof raw["settlingBandFrac"] !== "number") {
    return null;
  }
  return {
    maxOvershootFrac: raw["maxOvershootFrac"],
    maxUndershootFrac:
      typeof raw["maxUndershootFrac"] === "number" ? raw["maxUndershootFrac"] : raw["maxOvershootFrac"],
    settlingWindowSec: typeof raw["settlingWindowSec"] === "number" ? raw["settlingWindowSec"] : 0.008,
    settlingBandFrac: raw["settlingBandFrac"],
    dutyMin: typeof raw["dutyMin"] === "number" ? raw["dutyMin"] : 0.0,
    dutyMax: typeof raw["dutyMax"] === "number" ? raw["dutyMax"] : 0.95,
  };
}

function simulateBuckStl(
  controllerSource: string,
  params: Record<string, number | string | boolean>,
  stopTime: number,
  dt: number,
  stl: BuckStlSpec,
  overrides: { LScale?: number; CScale?: number } = {},
): { passed: boolean; rho: number; score: number } {
  const num = (k: string, def: number): number => {
    const v = params[k];
    return typeof v === "number" && Number.isFinite(v) ? v : def;
  };

  const Vin = num("Vin", 48.0);
  const Vref = num("Vref", 12.0);
  const L = num("L", 0.00022) * (overrides.LScale ?? 1.0);
  const C = num("C", 0.001) * (overrides.CScale ?? 1.0);
  const R_L = num("R_L", 0.35);
  const R_load = num("R_load", 4.0);
  const tStep = num("tStep", 0.005);
  const iLoadStep = num("iLoadStep", 3.0);
  const vInRipple = num("vInRipple", 0.3);

  const kp = extractNumericParam(controllerSource, "Kp", 0.0);
  const ki = extractNumericParam(controllerSource, "Ki", 0.0);
  const eqBody = extractEquationSection(controllerSource);
  const hasIntegral = /\bder\s*\(\s*xInt\s*\)/.test(eqBody);
  const hasFf = /\bvRef\s*\/\s*Vin\b/.test(eqBody);

  let vOut = Vref;
  let iL = Vref / R_load;
  let xInt = 0.0;

  let maxOvershoot = 0.0;
  let maxUndershoot = 0.0;
  let maxSettleErr = 0.0;
  let maxDutyViol = 0.0;

  const steps = Math.min(50_000, Math.max(100, Math.round(stopTime / Math.max(dt, 1e-6))));
  const h = stopTime / steps;

  const evalDuty = (vMeas: number, xi: number): number => {
    const err = Vref - vMeas;
    const uFf = hasFf ? Vref / Vin : 0.0;
    const uRaw = uFf + kp * err + (hasIntegral ? ki * xi : 0.0);
    return Math.min(0.95, Math.max(0.0, uRaw));
  };

  for (let i = 0; i <= steps; i++) {
    const t = i * h;
    const duty = evalDuty(vOut, xInt);
    const relErr = (vOut - Vref) / Vref;

    if (relErr > maxOvershoot) maxOvershoot = relErr;
    if (-relErr > maxUndershoot) maxUndershoot = -relErr;
    if (t >= tStep + stl.settlingWindowSec) {
      const absErr = Math.abs(relErr);
      if (absErr > maxSettleErr) maxSettleErr = absErr;
    }
    if (duty < stl.dutyMin) maxDutyViol = Math.max(maxDutyViol, stl.dutyMin - duty);
    if (duty > stl.dutyMax) maxDutyViol = Math.max(maxDutyViol, duty - stl.dutyMax);

    if (i === steps) break;

    const derivs = (timeSec: number, curIL: number, curVOut: number, curXInt: number) => {
      const d = evalDuty(curVOut, curXInt);
      const iDist = timeSec >= tStep ? iLoadStep : 0.0;
      const vRip = vInRipple * Math.sin(2.0 * Math.PI * 1000.0 * timeSec);
      const iLoad = curVOut / R_load + iDist;
      return {
        diL: (d * (Vin + vRip) - curIL * R_L - curVOut) / L,
        dvOut: (curIL - iLoad) / C,
        dxInt: hasIntegral ? Vref - curVOut : 0.0,
      };
    };

    const k1 = derivs(t, iL, vOut, xInt);
    const k2 = derivs(t + 0.5 * h, iL + 0.5 * h * k1.diL, vOut + 0.5 * h * k1.dvOut, xInt + 0.5 * h * k1.dxInt);
    iL += h * k2.diL;
    vOut += h * k2.dvOut;
    xInt += h * k2.dxInt;

    if (!Number.isFinite(vOut) || !Number.isFinite(iL) || Math.abs(vOut) > 1e4) {
      return { passed: false, rho: -1.0, score: 0.0 };
    }
  }

  const rhoOvershoot = stl.maxOvershootFrac - maxOvershoot;
  const rhoUndershoot = stl.maxUndershootFrac - maxUndershoot;
  const rhoSettle = stl.settlingBandFrac - maxSettleErr;
  const rhoDuty = -maxDutyViol;
  const rho = Math.min(rhoOvershoot, rhoUndershoot, rhoSettle, rhoDuty);
  const passed = rho >= 0;
  const score = passed ? 1.0 : Number(Math.max(0, 1 / (1 + Math.abs(rho) * 20)).toFixed(6));
  return { passed, rho: Number(rho.toFixed(6)), score };
}

function createServerRlvrGateExecutor(): RlvrGateExecutor {
  const baseExecutor = createDefaultRlvrGateExecutor();

  return {
    async executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): Promise<RlvrGateResult> {
      const t0 = Date.now();
      const targetFile = gate.targetFile ?? ctx.primaryFile;
      const source = ctx.workspaceFiles[targetFile] ?? ctx.primarySource;

      if (gate.kind === "anti-hack" || gate.gate === 0) {
        const baseRes = await baseExecutor.executeGate(gate, ctx);
        const extraDiags = gate.config ? checkConfigAntiHackRules(source, gate.config, targetFile) : [];
        if (extraDiags.length === 0) return baseRes;
        const allDiags = [...baseRes.diagnostics, ...extraDiags];
        const passed = allDiags.filter((d) => d.severity === "error").length === 0;
        return {
          ...baseRes,
          passed,
          score: passed ? 1.0 : 0.0,
          diagnostics: allDiags,
          elapsedMs: Date.now() - t0,
        };
      }

      if ((gate.kind === "simulation-stl" || gate.gate === 3) && gate.config) {
        const buckStl = parseBuckStlSpec(gate.config["stl"]);
        if (buckStl) {
          const stopTime = typeof gate.config["stopTime"] === "number" ? gate.config["stopTime"] : 0.025;
          const dt = typeof gate.config["dt"] === "number" ? gate.config["dt"] : 0.00001;
          const sim = simulateBuckStl(source, ctx.params.all, stopTime, dt, buckStl);
          const diagnostics: RlvrDiagnostic[] = sim.passed
            ? []
            : [
                {
                  code: "RLVR_STL_VIOLATION",
                  severity: "error",
                  file: targetFile,
                  message: `Closed-loop STL specification violated (rho=${sim.rho.toFixed(5)}).`,
                },
              ];
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: sim.passed,
            score: sim.score,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
            details: { rho: sim.rho },
          };
        }
      }

      if ((gate.kind === "formal-zonotope" || gate.gate === 4) && gate.config) {
        const perturb = gate.config["perturbationFrac"];
        if (typeof perturb === "number" && perturb > 0) {
          const simGate = ctx.manifest.rlvr?.rubric?.gates.find((g) => g.kind === "simulation-stl" || g.gate === 3);
          const buckStl = simGate?.config ? parseBuckStlSpec(simGate.config["stl"]) : null;
          if (buckStl) {
            const stopTime = typeof simGate?.config?.["stopTime"] === "number" ? simGate.config["stopTime"] : 0.025;
            const dt = typeof simGate?.config?.["dt"] === "number" ? simGate.config["dt"] : 0.00001;
            const corners = [
              { LScale: 1 - perturb, CScale: 1 - perturb },
              { LScale: 1 - perturb, CScale: 1 + perturb },
              { LScale: 1 + perturb, CScale: 1 - perturb },
              { LScale: 1 + perturb, CScale: 1 + perturb },
            ];
            let minRho = Infinity;
            let passedCount = 0;
            for (const c of corners) {
              const res = simulateBuckStl(source, ctx.params.all, stopTime, dt, buckStl, c);
              if (res.rho < minRho) minRho = res.rho;
              if (res.passed) passedCount++;
            }
            const passed = passedCount === corners.length && minRho >= 0;
            return {
              gateId: gate.id,
              gate: gate.gate,
              kind: gate.kind,
              passed,
              score: Number((passedCount / corners.length).toFixed(6)),
              weight: gate.weight,
              elapsedMs: Date.now() - t0,
              diagnostics: passed
                ? []
                : [
                    {
                      code: "RLVR_ZONOTOPE_VIOLATION",
                      severity: "error",
                      file: targetFile,
                      message: `Zonotope corner robustness failed (${passedCount}/${corners.length} corners passed, minRho=${minRho.toFixed(5)}).`,
                    },
                  ],
              details: {
                minCornerRho: Number(minRho.toFixed(6)),
                passedCorners: passedCount,
                totalCorners: corners.length,
              },
            };
          }
        }
      }

      return baseExecutor.executeGate(gate, ctx);
    },
    ...(baseExecutor.checkDiagnostics ? { checkDiagnostics: baseExecutor.checkDiagnostics } : {}),
    ...(baseExecutor.runPublicSim ? { runPublicSim: baseExecutor.runPublicSim } : {}),
  };
}

function buildPublicCardBase(report: RlvrPublishCiReport): Omit<RlvrEnvironmentCard, "leaderboardCount"> {
  const { org, slug, envId } = parseOrgAndSlug(report.name);
  const safeManifest = sanitizePublicValue(redactManifestForAgent(report.redactedManifest));
  const publicFiles = sanitizePublicValue(safeManifest.workspace?.public ?? []);
  const editableFiles = sanitizePublicValue(
    safeManifest.rlvr?.episode?.editablePaths ?? safeManifest.workspace?.editable ?? [],
  );
  const publicParams = safeManifest.rlvr?.procedural?.params
    ? sanitizePublicValue(safeManifest.rlvr.procedural.params)
    : undefined;

  return sanitizePublicValue({
    envId,
    org,
    slug,
    name: report.name,
    version: report.version,
    ...(safeManifest.description !== undefined ? { description: safeManifest.description } : {}),
    ...(safeManifest.license !== undefined ? { license: safeManifest.license } : {}),
    languages: safeManifest.languages ?? [],
    modality: report.modality,
    episodeMode: report.episodeMode,
    procedural: report.procedural,
    sealedEval: report.sealedEval,
    ciBadge: report.ciBadge,
    passed: report.passed,
    p50Ms: report.p50Ms,
    p95Ms: report.p95Ms,
    manifestSha256: report.manifestSha256,
    ...(safeManifest.rlvr?.episode !== undefined ? { episode: safeManifest.rlvr.episode } : {}),
    ...(safeManifest.rlvr?.sandbox !== undefined ? { sandbox: safeManifest.rlvr.sandbox } : {}),
    ...(publicParams !== undefined && Object.keys(publicParams).length > 0 ? { publicParams } : {}),
    publicFiles,
    editableFiles,
    redactedManifest: safeManifest,
  });
}

function findRlvrCardArtifacts(rootDir: string, maxDepth = 4): string[] {
  const found: string[] = [];
  if (!fs.existsSync(rootDir)) return found;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".modelscript") {
        const cardPath = path.join(dir, ".modelscript", "rlvr-card.json");
        if (fs.existsSync(cardPath)) {
          found.push(cardPath);
        }
        continue;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(rootDir, 0);
  return found;
}

function extractSubmissionFiles(submission: unknown, primaryFile: string): Record<string, string> | null {
  if (typeof submission === "string") {
    if (submission.trim().length === 0) return null;
    return { [primaryFile]: submission };
  }
  if (!isRecord(submission)) return null;

  if (isRecord(submission["files"])) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(submission["files"])) {
      if (typeof v === "string") out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  for (const key of ["code", "source", "content"]) {
    if (typeof submission[key] === "string" && (submission[key] as string).trim().length > 0) {
      return { [primaryFile]: submission[key] as string };
    }
  }

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(submission)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function isSafeSubmissionPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return false;
  if (normalized === MANIFEST_FILENAME) return false;
  if (/(?:^|\/)(?:harness|checks|\.modelscript)(?:\/|$)/i.test(normalized)) return false;
  return true;
}

function extractStlMargin(gateResults: RlvrGateResult[]): number | null {
  for (const g of gateResults) {
    if (g.details && typeof g.details["rho"] === "number" && Number.isFinite(g.details["rho"])) {
      return g.details["rho"];
    }
    if (g.details && typeof g.details["stlRobustness"] === "number" && Number.isFinite(g.details["stlRobustness"])) {
      return g.details["stlRobustness"];
    }
    if (g.details && typeof g.details["minCornerRho"] === "number" && Number.isFinite(g.details["minCornerRho"])) {
      return g.details["minCornerRho"];
    }
  }
  return null;
}

function buildSignedCertificate(
  signer: RlvrCertificateSigner,
  params: {
    envId: string;
    modelId: string;
    seed: number;
    manifestSha256: string;
    submissionFiles: Record<string, string>;
    hardPass: boolean;
    reward: number;
    gateResults: RlvrGateResult[];
  },
): RlvrStoredCertificate {
  const submissionSha256 = sha256Hex(JSON.stringify(sortJsonKeysDeep(params.submissionFiles)));
  const verdictCanonical = JSON.stringify(
    sortJsonKeysDeep({
      envId: params.envId,
      modelId: params.modelId,
      seed: params.seed,
      manifestSha256: params.manifestSha256,
      submissionSha256,
      hardPass: params.hardPass,
      reward: params.reward,
      gates: params.gateResults.map((g) => ({
        gateId: g.gateId,
        passed: g.passed,
        score: g.score,
      })),
    }),
  );
  const verdictSha256 = sha256Hex(verdictCanonical);
  const timestampMs = Date.now();
  const certificateId = `cert_${sha256Hex(`${verdictSha256}:${timestampMs}`).slice(0, 24)}`;

  const payload: RlvrCertificatePayloadData = {
    certificateId,
    verdictSha256,
    manifestSha256: params.manifestSha256,
    envId: params.envId,
    modelId: params.modelId,
    seed: params.seed,
    reward: params.reward,
    hardPass: params.hardPass,
    timestampMs,
  };
  const sig = signer.signCertificate(payload);
  const certificate: RlvrSignedCertificate = {
    certificateId,
    verdictSha256,
    manifestSha256: params.manifestSha256,
    envId: params.envId,
    modelId: params.modelId,
    seed: params.seed,
    reward: params.reward,
    hardPass: params.hardPass,
    timestampMs,
    keyId: sig.keyId,
    algorithm: sig.algorithm,
    signatureBase64: sig.signatureBase64,
    signature: sig.signatureBase64,
    publicKeyPem: sig.publicKeyPem,
  };

  return {
    certificate,
    payload,
    publicKeyPem: sig.publicKeyPem,
  };
}

/**
 * Independently verifies an RLVR verification certificate's Ed25519 signature
 * against its canonical JSON payload and SPKI PEM public key.
 */
export function verifyRlvrCertificateSignature(cert: unknown, publicKeyPemOverride?: string): boolean {
  if (!isRecord(cert)) return false;

  const algorithm = typeof cert["algorithm"] === "string" ? cert["algorithm"].trim().toLowerCase() : "";
  if (algorithm !== "ed25519") return false;

  const signature =
    typeof cert["signature"] === "string" && cert["signature"].trim().length > 0
      ? cert["signature"].trim()
      : typeof cert["signatureBase64"] === "string" && cert["signatureBase64"].trim().length > 0
        ? cert["signatureBase64"].trim()
        : "";
  if (!signature) return false;

  const publicKeyPem =
    typeof publicKeyPemOverride === "string" && publicKeyPemOverride.trim().length > 0
      ? publicKeyPemOverride.trim()
      : typeof cert["publicKeyPem"] === "string" && cert["publicKeyPem"].trim().length > 0
        ? cert["publicKeyPem"].trim()
        : "";
  if (!publicKeyPem) return false;

  const payload = parseCertificatePayload(cert);
  if (!payload) return false;

  try {
    const canonicalPayload = canonicalizeCertificatePayload(payload);
    const sigBytes = Buffer.from(signature, "base64");
    if (sigBytes.length !== 64) return false;
    return crypto.verify(null, canonicalPayload, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}

function resolveHubStorageDir(storageDataDir: string | undefined): string | undefined {
  if (!storageDataDir) return undefined;
  const isTestEnv = process.env["NODE_ENV"] === "test";
  const hasExplicitStorageEnv = Boolean(process.env["STORAGE_DIR"]) || Boolean(process.env["DATA_DIR"]);
  if (isTestEnv && !hasExplicitStorageEnv) {
    const resolved = path.resolve(storageDataDir);
    const defaultRepoLibDir = path.resolve(DEFAULT_REPO_ROOT, "data", "libraries");
    const defaultApiLibDir = path.resolve(DEFAULT_REPO_ROOT, "apps", "api", "data", "libraries");
    if (resolved === defaultRepoLibDir || resolved === defaultApiLibDir) {
      return undefined;
    }
  }
  return storageDataDir;
}

function isValidLeaderboardEntry(val: unknown): val is RlvrLeaderboardEntry {
  if (!isRecord(val)) return false;
  if (typeof val["envId"] !== "string" || val["envId"].trim().length === 0) return false;
  if (typeof val["modelId"] !== "string" || val["modelId"].trim().length === 0) return false;
  if (typeof val["seed"] !== "number" || !Number.isFinite(val["seed"])) return false;
  if (typeof val["turns"] !== "number" || !Number.isFinite(val["turns"])) return false;
  if (typeof val["reward"] !== "number" || !Number.isFinite(val["reward"])) return false;
  if (typeof val["hardPass"] !== "boolean") return false;
  if (typeof val["certified"] !== "boolean") return false;
  if (typeof val["timestampMs"] !== "number" || !Number.isFinite(val["timestampMs"])) return false;
  const cert = val["certificate"];
  if (!isRecord(cert)) return false;
  if (typeof cert["certificateId"] !== "string" || cert["certificateId"].trim().length === 0) return false;
  if (typeof cert["verdictSha256"] !== "string") return false;
  if (typeof cert["manifestSha256"] !== "string") return false;
  if (typeof cert["timestampMs"] !== "number" || !Number.isFinite(cert["timestampMs"])) return false;
  return true;
}

function loadLeaderboardJsonl(filePath: string): RlvrLeaderboardEntry[] {
  if (!fs.existsSync(filePath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }
  const entries: RlvrLeaderboardEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidLeaderboardEntry(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Safely skip malformed NDJSON lines
    }
  }
  return entries;
}

function appendLeaderboardJsonl(filePath: string, entry: RlvrLeaderboardEntry): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf-8");
  } catch {
    // Do not fail HTTP response on append-log write error
  }
}

function sortLeaderboardEntries(entries: RlvrLeaderboardEntry[]): RlvrLeaderboardEntry[] {
  return [...entries].sort((a, b) => {
    if (a.hardPass !== b.hardPass) return a.hardPass ? -1 : 1;
    if (b.reward !== a.reward) return b.reward - a.reward;
    if (a.turns !== b.turns) return a.turns - b.turns;
    return a.timestampMs - b.timestampMs;
  });
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>");
}

function parseCertificatePayload(
  raw: Record<string, unknown>,
  fallback?: RlvrCertificatePayloadData,
): RlvrCertificatePayloadData | null {
  const certificateId = typeof raw["certificateId"] === "string" ? raw["certificateId"] : fallback?.certificateId;
  const verdictSha256 = typeof raw["verdictSha256"] === "string" ? raw["verdictSha256"] : fallback?.verdictSha256;
  const manifestSha256 = typeof raw["manifestSha256"] === "string" ? raw["manifestSha256"] : fallback?.manifestSha256;
  const envId = typeof raw["envId"] === "string" ? raw["envId"] : fallback?.envId;
  const modelId = typeof raw["modelId"] === "string" ? raw["modelId"] : fallback?.modelId;
  const seed = typeof raw["seed"] === "number" && Number.isFinite(raw["seed"]) ? raw["seed"] : fallback?.seed;
  const reward = typeof raw["reward"] === "number" && Number.isFinite(raw["reward"]) ? raw["reward"] : fallback?.reward;
  const hardPass = typeof raw["hardPass"] === "boolean" ? raw["hardPass"] : fallback?.hardPass;
  const timestampMs =
    typeof raw["timestampMs"] === "number" && Number.isFinite(raw["timestampMs"])
      ? raw["timestampMs"]
      : fallback?.timestampMs;

  if (
    certificateId === undefined ||
    verdictSha256 === undefined ||
    manifestSha256 === undefined ||
    envId === undefined ||
    modelId === undefined ||
    seed === undefined ||
    reward === undefined ||
    hardPass === undefined ||
    timestampMs === undefined
  ) {
    return null;
  }

  return {
    certificateId,
    verdictSha256,
    manifestSha256,
    envId,
    modelId,
    seed,
    reward,
    hardPass,
    timestampMs,
  };
}

function buildRedactedExportData(env: DiscoveredRlvrEnv): {
  prompt: string;
  publicFiles: Record<string, string>;
  editableFiles: string[];
  publicParams: Record<string, RlvrProceduralParamSpec>;
  modality: RlvrModality;
  episode: RlvrEpisodeSpec | undefined;
  sandbox: RlvrSandboxSpec | undefined;
} {
  const promptPath = env.normalizedManifest?.workspace?.promptPath ?? "prompt.md";
  const rawPrompt =
    (env.workspaceFiles && typeof env.workspaceFiles[promptPath] === "string"
      ? env.workspaceFiles[promptPath]
      : undefined) ??
    env.cardBase.description ??
    env.envId;
  const prompt = rawPrompt.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>");

  const publicFilePaths = env.cardBase.publicFiles.filter((p) => isSafeSubmissionPath(p));
  const publicFiles: Record<string, string> = {};
  if (env.workspaceFiles) {
    for (const relPath of publicFilePaths) {
      const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const content = env.workspaceFiles[normalized];
      if (typeof content === "string") {
        publicFiles[normalized] = content;
      }
    }
  }

  const editableFiles = env.cardBase.editableFiles.filter((p) => isSafeSubmissionPath(p));
  const publicParams = sanitizePublicValue(env.cardBase.publicParams ?? {});

  return sanitizePublicValue({
    prompt,
    publicFiles,
    editableFiles,
    publicParams,
    modality: env.cardBase.modality,
    episode: env.cardBase.episode,
    sandbox: env.cardBase.sandbox,
  });
}

/**
 * Creates the Express router for Hub RLVR environments, certified trace submission,
 * leaderboard queries, signed verification certificates, async eval jobs, task export,
 * and sealed server-side evaluation.
 */
export function rlvrRouter(options: RlvrRouterOptions = {}): express.Router {
  const router = express.Router();
  const examplesRoot = options.examplesRoot ?? DEFAULT_EXAMPLES_ROOT;
  const hubStorageDir = resolveHubStorageDir(options.storageDataDir);
  const hubStore = new RlvrHubStore({
    storageDir: hubStorageDir,
    database: options.database,
  });
  let signingKeyPem: string | undefined;
  if (options.signingKeyPair?.privateKey) {
    signingKeyPem =
      typeof options.signingKeyPair.privateKey === "string"
        ? options.signingKeyPair.privateKey
        : options.signingKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }
  const signer = new RlvrCertificateSigner({
    storageDir: hubStorageDir,
    ...(signingKeyPem !== undefined ? { signingKeyPem } : {}),
  });
  const gateExecutor = createServerRlvrGateExecutor();
  const leaderboardJsonlPath = hubStorageDir ? path.join(path.resolve(hubStorageDir), "rlvr-leaderboard.jsonl") : null;
  const globalLeaderboard: RlvrLeaderboardEntry[] = [];

  if (leaderboardJsonlPath) {
    const hydrated = loadLeaderboardJsonl(leaderboardJsonlPath);
    const preloadedHubCertKeys = new Set<string>();
    for (const entry of hydrated) {
      for (const existing of hubStore.getLeaderboard(entry.envId)) {
        preloadedHubCertKeys.add(`${existing.envId}:${existing.certificate.certificateId}:${existing.timestampMs}`);
      }
    }
    for (const entry of hydrated) {
      globalLeaderboard.push(entry);
      const key = `${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`;
      if (!preloadedHubCertKeys.has(key)) {
        hubStore.recordLeaderboardEntry(entry);
      }
    }
  }

  function recordCertifiedLeaderboardEntry(entry: RlvrLeaderboardEntry, certRecord?: RlvrStoredCertificate): void {
    hubStore.recordLeaderboardEntry(entry, certRecord);
    globalLeaderboard.push(entry);
    if (leaderboardJsonlPath) {
      appendLeaderboardJsonl(leaderboardJsonlPath, entry);
    }
  }

  let discoveryCache: Promise<DiscoveredRlvrEnv[]> | null = null;
  let evalJobQueue: Promise<void> = Promise.resolve();

  async function discoverEnvironments(): Promise<DiscoveredRlvrEnv[]> {
    const discovered: DiscoveredRlvrEnv[] = [];
    const seenDirs = new Set<string>();
    const seenEnvIds = new Set<string>();

    const registerFromDir = async (dirPath: string): Promise<void> => {
      const resolved = path.resolve(dirPath);
      if (seenDirs.has(resolved)) return;
      seenDirs.add(resolved);

      const report = await evaluatePublishedRlvrEnvironment(resolved);
      if (!report) return;

      const cardBase = buildPublicCardBase(report);
      if (seenEnvIds.has(cardBase.envId)) return;
      seenEnvIds.add(cardBase.envId);

      const manifestPath = path.join(resolved, MANIFEST_FILENAME);
      const rawYaml = fs.readFileSync(manifestPath, "utf-8");
      const parsed = parseModelScriptYaml(rawYaml, manifestPath);
      const normalizedManifest = normalizeRlvrManifestForEval(parsed);
      const workspaceFiles = loadWorkspaceFiles(resolved);

      discovered.push({
        envId: cardBase.envId,
        org: cardBase.org,
        slug: cardBase.slug,
        dirName: path.basename(resolved),
        libraryPath: resolved,
        report,
        cardBase,
        normalizedManifest,
        workspaceFiles,
      });
    };

    // 1. Scan packages/examples/rlvr-*
    if (fs.existsSync(examplesRoot)) {
      const entries = fs.readdirSync(examplesRoot, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith("rlvr-")) {
          await registerFromDir(path.join(examplesRoot, entry.name));
        }
      }
    }

    // 2. Scan any extra explicitly configured directories
    for (const extraDir of options.extraEnvDirs ?? []) {
      await registerFromDir(extraDir);
    }

    // 3. Scan published `.modelscript/rlvr-card.json` artifacts
    const artifactRoots = [examplesRoot, options.storageDataDir].filter(
      (r): r is string => typeof r === "string" && r.length > 0 && fs.existsSync(r),
    );
    for (const root of artifactRoots) {
      const cardPaths = findRlvrCardArtifacts(root);
      for (const cardPath of cardPaths) {
        const parentDir = path.resolve(path.dirname(cardPath), "..");
        if (seenDirs.has(parentDir)) continue;
        if (fs.existsSync(path.join(parentDir, MANIFEST_FILENAME))) {
          await registerFromDir(parentDir);
          continue;
        }
        try {
          const parsedCard = JSON.parse(fs.readFileSync(cardPath, "utf-8")) as RlvrPublishCiReport;
          if (!parsedCard || parsedCard.isRlvrEnvironment !== true || typeof parsedCard.name !== "string") {
            continue;
          }
          const cardBase = buildPublicCardBase(parsedCard);
          if (seenEnvIds.has(cardBase.envId)) continue;
          seenEnvIds.add(cardBase.envId);
          seenDirs.add(parentDir);
          discovered.push({
            envId: cardBase.envId,
            org: cardBase.org,
            slug: cardBase.slug,
            dirName: path.basename(parentDir),
            libraryPath: null,
            report: parsedCard,
            cardBase,
            normalizedManifest: null,
            workspaceFiles: null,
          });
        } catch {
          // Ignore malformed card artifacts
        }
      }
    }

    discovered.sort((a, b) => a.envId.localeCompare(b.envId));
    return discovered;
  }

  function getEnvironments(): Promise<DiscoveredRlvrEnv[]> {
    if (!discoveryCache) {
      discoveryCache = discoverEnvironments().catch((err) => {
        discoveryCache = null;
        throw err;
      });
    }
    return discoveryCache;
  }

  function toPublicCard(env: DiscoveredRlvrEnv): RlvrEnvironmentCard {
    return {
      ...env.cardBase,
      leaderboardCount: hubStore.getLeaderboardCount(env.envId),
    };
  }

  function findEnvByOrgAndName(envs: DiscoveredRlvrEnv[], org: string, name: string): DiscoveredRlvrEnv | undefined {
    const full = `${org}/${name}`;
    return (
      envs.find((e) => e.envId === full) ??
      envs.find((e) => e.org === org && (e.slug === name || e.dirName === name)) ??
      envs.find((e) => e.report.name === full)
    );
  }

  function findEnvById(envs: DiscoveredRlvrEnv[], envId: string): DiscoveredRlvrEnv | undefined {
    const cleaned = envId.trim().replace(/^@/, "");
    return (
      envs.find((e) => e.envId === cleaned) ??
      envs.find((e) => e.report.name === cleaned) ??
      envs.find((e) => e.slug === cleaned) ??
      envs.find((e) => e.dirName === cleaned)
    );
  }

  async function evaluateAgainstEnv(
    env: DiscoveredRlvrEnv,
    seed: number,
    submission: unknown,
  ): Promise<{
    submissionFiles: Record<string, string>;
    verification: Awaited<ReturnType<typeof evaluateRlvrSubmission>>;
  }> {
    if (!env.normalizedManifest || !env.workspaceFiles) {
      throw new Error(`Environment '${env.envId}' is card-only and cannot execute server-side evaluation.`);
    }

    const editablePaths = env.normalizedManifest.rlvr?.episode.editablePaths ?? [];
    const primaryFile =
      editablePaths[0] ??
      env.normalizedManifest.main ??
      Object.keys(env.workspaceFiles).find((f) => f !== MANIFEST_FILENAME) ??
      "Controller.mo";

    const submissionFiles = extractSubmissionFiles(submission, primaryFile);
    if (!submissionFiles) {
      throw Object.assign(new Error("Invalid or empty submission payload."), { status: 400 });
    }

    const mergedWorkspace: Record<string, string> = { ...env.workspaceFiles };
    for (const [relPath, content] of Object.entries(submissionFiles)) {
      if (!isSafeSubmissionPath(relPath)) {
        throw Object.assign(new Error(`Submission path '${relPath}' is not editable.`), { status: 400 });
      }
      const normPath = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      mergedWorkspace[normPath] = content;
    }

    const params = sampleProceduralParams(env.normalizedManifest.rlvr?.procedural, seed);
    const agentFiles = projectAgentWorkspace(env.normalizedManifest, mergedWorkspace, params);

    const verification = await evaluateRlvrSubmission({
      manifest: env.normalizedManifest,
      seed,
      workspaceFiles: mergedWorkspace,
      agentFiles,
      params,
      executor: gateExecutor,
      tenantId: env.envId,
    });

    return { submissionFiles, verification };
  }

  // 1. GET /api/v1/rlvr/envs
  router.get("/envs", async (req, res) => {
    try {
      const envs = await getEnvironments();
      const modalityFilter =
        typeof req.query["modality"] === "string" ? req.query["modality"].trim().toLowerCase() : "";
      const queryFilter = typeof req.query["q"] === "string" ? req.query["q"].trim().toLowerCase() : "";

      let cards = envs.map(toPublicCard);

      if (modalityFilter) {
        cards = cards.filter((c) => c.modality.toLowerCase() === modalityFilter);
      }

      if (queryFilter) {
        cards = cards.filter((c) => {
          const haystack = [c.envId, c.org, c.slug, c.name, c.description ?? "", c.modality, c.ciBadge, ...c.languages]
            .join(" ")
            .toLowerCase();
          return haystack.includes(queryFilter);
        });
      }

      res.json({
        environments: cards,
        total: cards.length,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  // 2. GET /api/v1/rlvr/envs/:org/:name
  router.get("/envs/:org/:name", async (req, res) => {
    try {
      const org = String(req.params["org"] ?? "").trim();
      const name = String(req.params["name"] ?? "").trim();
      const envs = await getEnvironments();
      const env = findEnvByOrgAndName(envs, org, name);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${org}/${name}` });
        return;
      }

      res.json({
        environment: toPublicCard(env),
        leaderboard: hubStore.getLeaderboard(env.envId),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  // 2a. GET /api/v1/rlvr/leaderboard
  router.get("/leaderboard", (req, res) => {
    try {
      const envIdRaw = typeof req.query["envId"] === "string" ? req.query["envId"].trim() : "";
      const envIdFilter = envIdRaw.replace(/^@/, "");
      const certifiedOnlyRaw =
        typeof req.query["certifiedOnly"] === "string" ? req.query["certifiedOnly"].trim().toLowerCase() : "";
      const certifiedOnly = certifiedOnlyRaw === "true" || certifiedOnlyRaw === "1";
      const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
      const limit =
        limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined;

      const byKey = new Map<string, RlvrLeaderboardEntry>();
      for (const entry of hubStore.listAllLeaderboardEntries()) {
        byKey.set(`${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`, entry);
      }
      for (const entry of globalLeaderboard) {
        byKey.set(`${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`, entry);
      }
      let entries = sortLeaderboardEntries(Array.from(byKey.values()));

      if (envIdFilter) {
        entries = entries.filter((e) => e.envId === envIdFilter || e.envId.endsWith(`/${envIdFilter}`));
      }
      if (certifiedOnly) {
        entries = entries.filter((e) => e.certified === true);
      }
      if (limit !== undefined) {
        entries = entries.slice(0, limit);
      }

      res.json({
        leaderboard: sanitizePublicValue(entries),
        total: entries.length,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  // 2b. GET /api/v1/rlvr/envs/:org/:name/export
  router.get("/envs/:org/:name/export", async (req, res) => {
    try {
      const org = String(req.params["org"] ?? "").trim();
      const name = String(req.params["name"] ?? "").trim();
      const formatRaw =
        typeof req.query["format"] === "string" && req.query["format"].trim().length > 0
          ? req.query["format"].trim().toLowerCase()
          : "inspect_ai";

      if (formatRaw !== "inspect_ai" && formatRaw !== "harbor" && formatRaw !== "hf_dataset") {
        res.status(400).json({
          error: `Unsupported export format '${formatRaw}'. Supported formats: inspect_ai, harbor, hf_dataset.`,
        });
        return;
      }

      const envs = await getEnvironments();
      const env = findEnvByOrgAndName(envs, org, name);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${org}/${name}` });
        return;
      }

      const exported = buildRedactedExportData(env);

      if (formatRaw === "inspect_ai") {
        res.json(
          sanitizePublicValue({
            format: "inspect_ai",
            schemaVersion: "1.0",
            envId: env.envId,
            name: env.cardBase.name,
            version: env.cardBase.version,
            modality: exported.modality,
            manifestSha256: env.cardBase.manifestSha256,
            prompt: exported.prompt,
            publicFiles: exported.publicFiles,
            editableFiles: exported.editableFiles,
            publicParams: exported.publicParams,
            ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
            ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
            task: {
              name: env.envId,
              dataset: [
                {
                  id: `${env.envId}@${env.cardBase.version}`,
                  input: exported.prompt,
                  files: exported.publicFiles,
                  metadata: {
                    envId: env.envId,
                    modality: exported.modality,
                    editableFiles: exported.editableFiles,
                    publicParams: exported.publicParams,
                    ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
                    ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
                    manifestSha256: env.cardBase.manifestSha256,
                  },
                },
              ],
              solver: ["generate"],
              scorer: {
                type: "modelscript_sealed_eval",
                endpoint: "/api/v1/rlvr/sealed-submit",
                envId: env.envId,
              },
              sandbox: {
                type: "modelscript-wasm",
                ...(exported.sandbox ?? {}),
              },
            },
          }),
        );
        return;
      }

      if (formatRaw === "harbor") {
        res.json(
          sanitizePublicValue({
            format: "harbor",
            schemaVersion: "1.0",
            taskId: env.envId,
            envId: env.envId,
            name: env.cardBase.name,
            version: env.cardBase.version,
            modality: exported.modality,
            manifestSha256: env.cardBase.manifestSha256,
            instruction: exported.prompt,
            prompt: exported.prompt,
            publicFiles: exported.publicFiles,
            editableFiles: exported.editableFiles,
            publicParams: exported.publicParams,
            ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
            ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
            verifier: {
              mode: "sealed_remote",
              endpoint: "/api/v1/rlvr/sealed-submit",
              evalJobsEndpoint: "/api/v1/rlvr/eval-jobs",
              envId: env.envId,
            },
          }),
        );
        return;
      }

      // formatRaw === "hf_dataset"
      res.json(
        sanitizePublicValue({
          format: "hf_dataset",
          schemaVersion: "1.0",
          datasetName: env.envId,
          split: "test",
          envId: env.envId,
          version: env.cardBase.version,
          modality: exported.modality,
          manifestSha256: env.cardBase.manifestSha256,
          prompt: exported.prompt,
          publicFiles: exported.publicFiles,
          editableFiles: exported.editableFiles,
          publicParams: exported.publicParams,
          ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
          ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
          features: [
            "env_id",
            "version",
            "modality",
            "prompt",
            "public_files",
            "editable_files",
            "public_params",
            "episode",
            "sandbox",
            "manifest_sha256",
          ],
          rows: [
            {
              env_id: env.envId,
              version: env.cardBase.version,
              modality: exported.modality,
              prompt: exported.prompt,
              public_files: exported.publicFiles,
              editable_files: exported.editableFiles,
              public_params: exported.publicParams,
              ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
              ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
              manifest_sha256: env.cardBase.manifestSha256,
            },
          ],
        }),
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  // 3. POST /api/v1/rlvr/submit-trace
  router.post("/submit-trace", async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId = typeof body["modelId"] === "string" ? body["modelId"].trim() : "";
      const seedRaw = body["seed"];
      const turnsRaw = body["turns"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (!modelId) {
        res.status(400).json({ error: "Missing required field 'modelId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }
      if (turnsRaw !== undefined && (typeof turnsRaw !== "number" || !Number.isFinite(turnsRaw) || turnsRaw < 0)) {
        res.status(400).json({ error: "Field 'turns' must be a non-negative number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;
      const turns = turnsRaw !== undefined ? Math.trunc(turnsRaw) : 1;

      const envs = await getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      const { submissionFiles, verification } = await evaluateAgainstEnv(env, seed, submission);
      const certRecord = buildSignedCertificate(signer, {
        envId: env.envId,
        modelId,
        seed,
        manifestSha256: env.report.manifestSha256,
        submissionFiles,
        hardPass: verification.hardPass,
        reward: verification.reward,
        gateResults: verification.gateResults,
      });

      const entry: RlvrLeaderboardEntry = {
        envId: env.envId,
        modelId,
        seed,
        turns,
        reward: verification.reward,
        hardPass: verification.hardPass,
        certified: true,
        certificate: certRecord.certificate,
        timestampMs: certRecord.certificate.timestampMs,
      };
      recordCertifiedLeaderboardEntry(entry, certRecord);

      const sanitizedGates = verification.gateResults.map((g) => ({
        gateId: g.gateId,
        gate: g.gate,
        kind: g.kind,
        passed: g.passed,
        score: g.score,
        weight: g.weight,
        elapsedMs: g.elapsedMs,
        diagnostics: sanitizeDiagnosticsForPublic(g.diagnostics),
      }));

      res.json({
        certified: true,
        reward: verification.reward,
        hardPass: verification.hardPass,
        gates: sanitizedGates,
        certificate: certRecord.certificate,
      });
    } catch (err: unknown) {
      const status =
        typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
      const message = err instanceof Error ? err.message : String(err);
      res.status(status).json({ error: message });
    }
  });

  // 4. POST /api/v1/rlvr/sealed-submit
  router.post("/sealed-submit", async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId =
        typeof body["modelId"] === "string" && body["modelId"].trim() ? body["modelId"].trim() : "sealed-anonymous";
      const seedRaw = body["seed"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;

      const envs = await getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      if (!env.report.sealedEval) {
        res.status(400).json({ error: `Environment '${env.envId}' does not have sealedEval enabled.` });
        return;
      }

      const { submissionFiles, verification } = await evaluateAgainstEnv(env, seed, submission);
      const certRecord = buildSignedCertificate(signer, {
        envId: env.envId,
        modelId,
        seed,
        manifestSha256: env.report.manifestSha256,
        submissionFiles,
        hardPass: verification.hardPass,
        reward: verification.reward,
        gateResults: verification.gateResults,
      });
      hubStore.recordCertificate(certRecord);

      const failedGate =
        verification.fastFailedAtGate ?? verification.gateResults.find((g) => !g.passed)?.gateId ?? null;
      const stlMargin = extractStlMargin(verification.gateResults);

      // Strictly return ONLY the sealed verdict fields (never expose harness/ or rubric)
      res.json({
        passed: verification.hardPass,
        reward: verification.reward,
        hardPass: verification.hardPass,
        failedGate,
        stlMargin,
        certificate: certRecord.certificate,
      });
    } catch (err: unknown) {
      const status =
        typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
      const message = err instanceof Error ? err.message : String(err);
      res.status(status).json({ error: message });
    }
  });

  // 5. GET /api/v1/rlvr/public-key
  router.get("/public-key", (_req, res) => {
    res.json({
      keyId: signer.keyId,
      algorithm: "Ed25519",
      publicKeyPem: signer.publicKeyPem,
    });
  });

  // 6. POST /api/v1/rlvr/verify-certificate
  router.post("/verify-certificate", (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const certificateIdParam = typeof body["certificateId"] === "string" ? body["certificateId"].trim() : "";
      const certParam = isRecord(body["certificate"])
        ? (body["certificate"] as Partial<RlvrVerificationCertificate>)
        : undefined;
      const payloadParam = isRecord(body["payload"]) ? body["payload"] : undefined;
      const publicKeyPemParam = typeof body["publicKeyPem"] === "string" ? body["publicKeyPem"] : undefined;

      if (!certificateIdParam && !certParam) {
        res.status(400).json({ valid: false, error: "Missing 'certificateId' or 'certificate'." });
        return;
      }

      const lookupId =
        typeof certParam?.certificateId === "string" && certParam.certificateId.trim().length > 0
          ? certParam.certificateId.trim()
          : certificateIdParam;
      const stored = lookupId ? hubStore.getCertificate(lookupId) : undefined;

      let effectiveCert: Partial<RlvrVerificationCertificate>;
      if (certParam) {
        effectiveCert = certParam;
      } else {
        if (!stored) {
          res.status(404).json({
            valid: false,
            certificateId: certificateIdParam,
            reason: `Certificate not found: ${certificateIdParam}`,
          });
          return;
        }
        effectiveCert = stored.certificate;
      }

      let effectivePayload: RlvrCertificatePayloadData | null = null;
      if (payloadParam) {
        effectivePayload = parseCertificatePayload(payloadParam, stored?.payload);
        if (!effectivePayload) {
          res.status(400).json({
            valid: false,
            error: "Incomplete 'payload' for certificate verification.",
          });
          return;
        }
      } else if (stored) {
        effectivePayload = stored.payload;
      } else {
        res.status(400).json({
          valid: false,
          error: "Missing 'payload' for certificate verification.",
        });
        return;
      }

      const effectivePublicKeyPem = publicKeyPemParam ?? stored?.publicKeyPem;
      const verifyResult = signer.verifyCertificateSignature(effectiveCert, effectivePayload, effectivePublicKeyPem);

      res.json({
        valid: verifyResult.valid,
        ...(verifyResult.reason !== undefined ? { reason: verifyResult.reason } : {}),
        certificateId: effectiveCert.certificateId ?? effectivePayload.certificateId,
        keyId: effectiveCert.keyId ?? signer.keyId,
        algorithm: "Ed25519",
        payload: effectivePayload,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ valid: false, error: message });
    }
  });

  // 7. POST /api/v1/rlvr/eval-jobs
  router.post("/eval-jobs", async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId =
        typeof body["modelId"] === "string" && body["modelId"].trim().length > 0
          ? body["modelId"].trim()
          : "sealed-eval-anonymous";
      const seedRaw = body["seed"];
      const turnsRaw = body["turns"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }
      if (turnsRaw !== undefined && (typeof turnsRaw !== "number" || !Number.isFinite(turnsRaw) || turnsRaw < 0)) {
        res.status(400).json({ error: "Field 'turns' must be a non-negative number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;
      const turns = turnsRaw !== undefined ? Math.trunc(turnsRaw) : 1;

      const envs = await getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      if (!env.normalizedManifest || !env.workspaceFiles) {
        res
          .status(400)
          .json({ error: `Environment '${env.envId}' is card-only and cannot execute server-side evaluation.` });
        return;
      }

      const editablePaths = env.normalizedManifest.rlvr?.episode.editablePaths ?? [];
      const primaryFile =
        editablePaths[0] ??
        env.normalizedManifest.main ??
        Object.keys(env.workspaceFiles).find((f) => f !== MANIFEST_FILENAME) ??
        "Controller.mo";

      const preflightFiles = extractSubmissionFiles(submission, primaryFile);
      if (!preflightFiles) {
        res.status(400).json({ error: "Invalid or empty submission payload." });
        return;
      }
      for (const relPath of Object.keys(preflightFiles)) {
        if (!isSafeSubmissionPath(relPath)) {
          res.status(400).json({ error: `Submission path '${relPath}' is not editable.` });
          return;
        }
      }

      const now = Date.now();
      const jobId = `job_${crypto.randomBytes(12).toString("hex")}`;
      const job: RlvrEvalJob = {
        jobId,
        envId: env.envId,
        modelId,
        seed,
        turns,
        status: "queued",
        createdAtMs: now,
        updatedAtMs: now,
      };
      hubStore.enqueueEvalJob(job);

      const runAsyncJob = async (): Promise<void> => {
        hubStore.updateEvalJob(jobId, { status: "running", startedAtMs: Date.now() });
        try {
          const { submissionFiles, verification } = await evaluateAgainstEnv(env, seed, submission);
          const certRecord = buildSignedCertificate(signer, {
            envId: env.envId,
            modelId,
            seed,
            manifestSha256: env.report.manifestSha256,
            submissionFiles,
            hardPass: verification.hardPass,
            reward: verification.reward,
            gateResults: verification.gateResults,
          });

          const entry: RlvrLeaderboardEntry = {
            envId: env.envId,
            modelId,
            seed,
            turns,
            reward: verification.reward,
            hardPass: verification.hardPass,
            certified: true,
            certificate: certRecord.certificate,
            timestampMs: certRecord.certificate.timestampMs,
          };
          recordCertifiedLeaderboardEntry(entry, certRecord);

          const failedGate =
            verification.fastFailedAtGate ?? verification.gateResults.find((g) => !g.passed)?.gateId ?? null;
          const stlMargin = extractStlMargin(verification.gateResults);
          const sanitizedGates = verification.gateResults.map((g) => ({
            gateId: g.gateId,
            gate: g.gate,
            kind: g.kind,
            passed: g.passed,
            score: g.score,
            weight: g.weight,
            elapsedMs: g.elapsedMs,
            diagnostics: sanitizeDiagnosticsForPublic(g.diagnostics),
          }));

          const result: RlvrEvalJobResult = sanitizePublicValue({
            passed: verification.hardPass,
            hardPass: verification.hardPass,
            reward: verification.reward,
            failedGate,
            stlMargin,
            gates: sanitizedGates,
            certificate: certRecord.certificate,
          });

          hubStore.updateEvalJob(jobId, {
            status: "completed",
            completedAtMs: Date.now(),
            result,
          });
        } catch (err: unknown) {
          hubStore.updateEvalJob(jobId, {
            status: "failed",
            completedAtMs: Date.now(),
            error: sanitizeErrorMessage(err),
          });
        }
      };

      setImmediate(() => {
        evalJobQueue = evalJobQueue.then(() => runAsyncJob()).catch(() => undefined);
      });

      res.status(202).json(job);
    } catch (err: unknown) {
      const status =
        typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
      const message = err instanceof Error ? err.message : String(err);
      res.status(status).json({ error: message });
    }
  });

  // 8. GET /api/v1/rlvr/eval-jobs/:jobId
  router.get("/eval-jobs/:jobId", (req, res) => {
    const jobId = String(req.params["jobId"] ?? "").trim();
    const job = hubStore.getEvalJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Evaluation job not found: ${jobId}` });
      return;
    }
    res.json(sanitizePublicValue(job));
  });

  // 9. GET /api/v1/rlvr/eval-jobs
  router.get("/eval-jobs", (req, res) => {
    const envIdFilter = typeof req.query["envId"] === "string" ? req.query["envId"].trim() : undefined;
    const statusRaw = typeof req.query["status"] === "string" ? req.query["status"].trim() : undefined;
    const statusFilter: RlvrEvalJobStatus | undefined =
      statusRaw === "queued" || statusRaw === "running" || statusRaw === "completed" || statusRaw === "failed"
        ? statusRaw
        : undefined;
    const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
    const limit =
      limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined;

    const jobs = hubStore.listEvalJobs({
      ...(envIdFilter ? { envId: envIdFilter } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    res.json({
      jobs: sanitizePublicValue(jobs),
      total: jobs.length,
    });
  });

  // 10. GET /api/v1/rlvr/benchmarks
  router.get("/benchmarks", (req, res) => {
    try {
      const splitParam = typeof req.query["split"] === "string" ? req.query["split"].trim() : "";
      const difficultyParam = typeof req.query["difficulty"] === "string" ? req.query["difficulty"].trim() : "";
      const dialectParam = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim() : "";
      const familyParam = typeof req.query["family"] === "string" ? req.query["family"].trim() : "";
      const envIdParam =
        typeof req.query["envId"] === "string"
          ? req.query["envId"].trim()
          : typeof req.query["env_id"] === "string"
            ? req.query["env_id"].trim()
            : "";
      const includePolyglotRaw =
        typeof req.query["includePolyglot"] === "string" ? req.query["includePolyglot"].trim().toLowerCase() : "";
      const suiteRaw = typeof req.query["suite"] === "string" ? req.query["suite"].trim().toLowerCase() : "";
      const includeAll = includePolyglotRaw === "true" || includePolyglotRaw === "1" || suiteRaw === "all";

      const filter: RlvrBenchmarkFilter = {};
      if (splitParam) filter.split = splitParam as RlvrBenchmarkSplit;
      if (difficultyParam) filter.difficulty = difficultyParam as RlvrDifficultyTier;
      if (dialectParam) filter.dialect = dialectParam;
      if (familyParam) filter.family = familyParam;
      if (envIdParam) filter.envId = envIdParam;

      const rlvrCoreAny = rlvrCore as unknown as Record<string, unknown>;
      const listTasksFn =
        includeAll && typeof rlvrCoreAny["listAllBenchmarkTasks"] === "function"
          ? (rlvrCoreAny["listAllBenchmarkTasks"] as (f?: RlvrBenchmarkFilter) => RlvrBenchmarkTaskMeta[])
          : listBenchmarkTasks;
      const polyglotFamilies =
        includeAll && Array.isArray(rlvrCoreAny["POLYGLOT_BENCHMARK_FAMILIES"])
          ? (rlvrCoreAny["POLYGLOT_BENCHMARK_FAMILIES"] as typeof BENCHMARK_FAMILIES)
          : [];
      const families = includeAll ? [...BENCHMARK_FAMILIES, ...polyglotFamilies] : [...BENCHMARK_FAMILIES];

      const allFiltered = listTasksFn(filter);

      const offsetRaw = typeof req.query["offset"] === "string" ? Number(req.query["offset"]) : undefined;
      const offset =
        offsetRaw !== undefined && Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : 0;

      const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
      const limit =
        limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0
          ? Math.trunc(limitRaw)
          : allFiltered.length;

      const paged = allFiltered.slice(offset, offset + limit);

      res.json({
        suite: includeAll ? "all" : "v1",
        total: allFiltered.length,
        count: paged.length,
        offset,
        limit,
        families: sanitizePublicValue(families),
        tasks: sanitizePublicValue(paged),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  return router;
}
