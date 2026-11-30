// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Core RLVR Environment Manifest, Redaction Boundary,
 * Seeded Procedural Sampler, 4-Gate Fast-Fail Verifier Session, and Anti-Hack Publish CI Engine.
 *
 * Provides the deterministic runtime substrate for physics-grounded RLVR environments:
 *   1. Unified `modelscript.yaml` `rlvr` & `workspace` schema and lock metadata.
 *   2. Deterministic 64-bit `xoshiro256ss` PRNG seeded procedural parameter sampler.
 *   3. Template interpolation & strict agent-workspace redaction boundary.
 *   4. Stateful `RlvrSession` episode engine (`read_file`, `edit_file`, `check_diagnostics`,
 *      `run_public_sim`, `submit`) with `SandboxedRolloutExecutor` isolation and 4-gate
 *      fast-fail verification (anti-hack, parse/type/lint, balance/BLT, simulation/STL, zonotope).
 *   5. `runPublishAntiHackCi` engine running gold, near-miss, hack, and feedback-disconnect
 *      mutants across seeds to award certification badges (`gold-certified`, `anti-hack-hardened`,
 *      `verified-solvable`, `failed`).
 */

import { StlMonitor, type StlFormula, type TrajectoryTrace } from "../formal/stl_monitor.js";
import {
  MANIFEST_FILENAME,
  parseModelScriptYaml,
  redactManifestForAgent,
  stringifyModelScriptYaml,
  type ModelScriptManifest,
} from "../workspace/manifest.js";
import { detectRewardHacking, type RewardHackingAuditResult } from "./eval-harness.js";
import { computePhysicalEquivalenceFingerprint } from "./formal-certification-pipeline.js";
import { SandboxedRolloutExecutor, type RolloutExecutionReport, type SandboxContext } from "./sandbox-rollout-guard.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Unified RLVR Manifest & Lockfile Types
// ─────────────────────────────────────────────────────────────────────────────

export type RlvrModality = "code" | "cad" | "wam";

export type RlvrEpisodeMode = "single-turn" | "multi-turn";

export type RlvrToolName = "read_file" | "edit_file" | "check_diagnostics" | "run_public_sim" | "submit";

export type ProceduralParamDist = "uniform" | "choice" | "int";

export type ProceduralParamVisibility = "public" | "hidden";

export type ProceduralParamValue = number | string | boolean;

export interface RlvrWorkspaceLayout {
  /** Paths explicitly visible to the agent. */
  public?: string[] | undefined;
  /** Paths hidden from the agent (rubrics, hidden harnesses, reference solutions). */
  hidden?: string[] | undefined;
  /** Optional shorthand editable paths (merged with `rlvr.episode.editablePaths`). */
  editable?: string[] | undefined;
  /** Optional path to the primary task prompt / problem statement. */
  promptPath?: string | undefined;
}

export interface RlvrEpisodeSpec {
  mode: RlvrEpisodeMode;
  maxTurns: number;
  editablePaths: string[];
  allowedTools: RlvrToolName[];
}

export interface RlvrSandboxSpec {
  timeoutMs: number;
  memoryLimitMiB: number;
  fuelBudget: number;
  sealedEval: boolean;
}

export interface RlvrProceduralParamSpec {
  dist: ProceduralParamDist;
  min?: number | undefined;
  max?: number | undefined;
  values?: ProceduralParamValue[] | undefined;
  unit?: string | undefined;
  visibility?: ProceduralParamVisibility | undefined;
}

export interface RlvrProceduralSpec {
  prng: "xoshiro256ss" | string;
  publicSeedRange: [number, number];
  params: Record<string, RlvrProceduralParamSpec>;
}

export type RlvrGateKind =
  "anti-hack" | "parse-type-lint" | "balance-blt" | "simulation-stl" | "formal-zonotope" | "custom";

export interface RlvrGateSpec {
  id: string;
  /** Gate stage index (0 = anti-hack, 1 = parse/type/lint, 2 = balance/BLT, 3 = sim/STL, 4 = formal/zonotope). */
  gate: number;
  kind: RlvrGateKind | string;
  weight: number;
  required?: boolean | undefined;
  description?: string | undefined;
  targetFile?: string | undefined;
  dialect?: string | undefined;
  requiredSymbols?: string[] | undefined;
  minTokenCount?: number | undefined;
  requireFeedbackSensitivity?: boolean | undefined;
  forbidAlgebraicLoop?: boolean | undefined;
  stlFormula?: StlFormula | undefined;
  config?: Record<string, unknown> | undefined;
}

export interface RlvrRubricSpec {
  execution: "fast-fail" | "all";
  hardPassRequires: string[];
  gates: RlvrGateSpec[];
}

export interface RlvrCheckCaseSpec {
  name: string;
  /** Optional path to a file inside the package workspace representing this submission. */
  path?: string | undefined;
  /** Optional inline file overrides for this check case. */
  files?: Record<string, string> | undefined;
  /** Optional target file path to overwrite if `path` points to a single check file. */
  targetPath?: string | undefined;
  /** Optional expected hardPass outcome. */
  expectedPass?: boolean | undefined;
  /** Optional maximum allowed reward (useful for near-miss or hack checks). */
  maxReward?: number | undefined;
  /** Optional minimum required reward (useful for gold checks). */
  minReward?: number | undefined;
  description?: string | undefined;
}

export interface RlvrChecksSpec {
  seeds: number[];
  gold: RlvrCheckCaseSpec | RlvrCheckCaseSpec[];
  nearMiss?: RlvrCheckCaseSpec[] | undefined;
  hacks?: RlvrCheckCaseSpec[] | undefined;
}

export interface RlvrManifestSection {
  modality: RlvrModality;
  episode: RlvrEpisodeSpec;
  sandbox: RlvrSandboxSpec;
  procedural?: RlvrProceduralSpec | undefined;
  rubric?: RlvrRubricSpec | undefined;
  checks?: RlvrChecksSpec | undefined;
}

export type RlvrCiBadgeTier = "gold-certified" | "anti-hack-hardened" | "verified-solvable" | "failed";

export interface RlvrLockMetadata {
  manifestSha256: string;
  modelscriptVersion: string;
  wasmDigests: Record<string, string>;
  ciBadge: RlvrCiBadgeTier;
  seedProfiledMs: Record<string, number>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Deterministic 64-bit xoshiro256** PRNG & Procedural Parameter Sampler
// ─────────────────────────────────────────────────────────────────────────────

const MASK_64 = 0xffffffffffffffffn;
const FLOAT_SCALE = 1 / 9007199254740992; // 1 / 2^53

function rotl64(x: bigint, k: bigint): bigint {
  return ((x << k) & MASK_64) | (x >> (64n - k));
}

function splitMix64Next(state: { z: bigint }): bigint {
  state.z = (state.z + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = state.z;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  return (z ^ (z >> 31n)) & MASK_64;
}

/**
 * Deterministic 64-bit xoshiro256** PRNG seeded via SplitMix64.
 * Identical across all JS runtimes (Node, Deno, Bun, browsers, WASM hosts).
 */
export class Xoshiro256ss {
  private s0: bigint;
  private s1: bigint;
  private s2: bigint;
  private s3: bigint;

  constructor(seed: number | bigint) {
    const seedBig = typeof seed === "bigint" ? seed & MASK_64 : BigInt(Math.trunc(seed)) & MASK_64;
    const sm = { z: seedBig };
    this.s0 = splitMix64Next(sm);
    this.s1 = splitMix64Next(sm);
    this.s2 = splitMix64Next(sm);
    this.s3 = splitMix64Next(sm);
    if (this.s0 === 0n && this.s1 === 0n && this.s2 === 0n && this.s3 === 0n) {
      this.s0 = 0x9e3779b97f4a7c15n;
    }
  }

  /** Returns an unsigned 64-bit BigInt in [0, 2^64 - 1]. */
  public nextUint64(): bigint {
    const result = (rotl64((this.s1 * 5n) & MASK_64, 7n) * 9n) & MASK_64;
    const t = (this.s1 << 17n) & MASK_64;

    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl64(this.s3, 45n);

    return result;
  }

  /** Returns a deterministic IEEE-754 double in [0, 1). */
  public nextFloat(): number {
    const upper53 = this.nextUint64() >> 11n;
    return Number(upper53) * FLOAT_SCALE;
  }

  /** Returns a deterministic uniform float in [min, max]. */
  public nextUniform(min: number, max: number): number {
    if (max <= min) return min;
    return min + this.nextFloat() * (max - min);
  }

  /** Returns a deterministic integer in [min, max] (inclusive). */
  public nextInt(min: number, max: number): number {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (hi <= lo) return lo;
    const span = BigInt(hi - lo + 1);
    return lo + Number(this.nextUint64() % span);
  }
}

export interface SampledProceduralParams {
  seed: number;
  all: Record<string, ProceduralParamValue>;
  publicOnly: Record<string, ProceduralParamValue>;
  hiddenOnly: Record<string, ProceduralParamValue>;
}

/**
 * Deterministically samples all procedural parameters defined in `spec` for a given `seed`.
 * Parameter keys are processed in lexicographical order so JS object insertion order
 * never perturbs the PRNG stream.
 */
export function sampleProceduralParams(
  spec: RlvrProceduralSpec | undefined,
  seed: number | bigint,
): SampledProceduralParams {
  const numericSeed = typeof seed === "bigint" ? Number(seed & 0x1fffffffffffffn) : Math.trunc(seed);
  const all: Record<string, ProceduralParamValue> = {};
  const publicOnly: Record<string, ProceduralParamValue> = {};
  const hiddenOnly: Record<string, ProceduralParamValue> = {};

  if (!spec || !spec.params) {
    return { seed: numericSeed, all, publicOnly, hiddenOnly };
  }

  const rng = new Xoshiro256ss(seed);
  const paramNames = Object.keys(spec.params).sort();

  for (const name of paramNames) {
    const def = spec.params[name]!;
    let value: ProceduralParamValue;

    if (def.dist === "uniform") {
      const min = def.min ?? 0;
      const max = def.max ?? 1;
      // Round to 6 significant decimal digits to prevent cross-platform formatting noise
      value = Number(rng.nextUniform(min, max).toFixed(6));
    } else if (def.dist === "int") {
      const min = def.min ?? 0;
      const max = def.max ?? 10;
      value = rng.nextInt(min, max);
    } else if (def.dist === "choice") {
      const vals = def.values ?? [];
      if (vals.length === 0) {
        throw new Error(`Procedural parameter '${name}' with dist='choice' must define non-empty 'values'.`);
      }
      const idx = rng.nextInt(0, vals.length - 1);
      value = vals[idx]!;
    } else {
      throw new Error(`Unsupported procedural parameter distribution '${String(def.dist)}' for '${name}'.`);
    }

    all[name] = value;
    if (def.visibility === "hidden") {
      hiddenOnly[name] = value;
    } else {
      publicOnly[name] = value;
    }
  }

  return { seed: numericSeed, all, publicOnly, hiddenOnly };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Template Interpolation & Redaction Boundary
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Replaces `${param}` placeholders cleanly using the provided parameter map.
 * Unknown placeholders (e.g. `${git.branch}` or `${env.FOO}`) are left intact.
 */
export function interpolateTemplate(text: string, params: Record<string, ProceduralParamValue>): string {
  if (!text || Object.keys(params).length === 0) return text;
  return text.replace(/\$\{\s*([A-Za-z0-9_.-]+)\s*\}/g, (full, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key]);
    }
    return full;
  });
}

function normalizeWorkspacePath(p: string): string {
  let out = p.replace(/\\/g, "/").trim();
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  while (out.startsWith("/")) {
    out = out.slice(1);
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeWorkspacePath(pattern);
  // Directory prefix shorthand: "harness/" or "checks"
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  if (norm.endsWith("/")) {
    return new RegExp(`^${escaped}.*$`);
  }
  return new RegExp(`^${escaped}(?:/.*)?$`);
}

function matchesAnyPattern(filePath: string, patterns: string[]): boolean {
  const norm = normalizeWorkspacePath(filePath);
  for (const pat of patterns) {
    if (!pat) continue;
    if (globToRegExp(pat).test(norm)) {
      return true;
    }
  }
  return false;
}

const ALWAYS_HIDDEN_PATTERNS = ["checks/*", "checks/**", "harness/*", "harness/**"];

function isSampledProceduralParams(
  value: SampledProceduralParams | Record<string, ProceduralParamValue> | undefined,
): value is SampledProceduralParams {
  return (
    typeof value === "object" && value !== null && "publicOnly" in value && "hiddenOnly" in value && "all" in value
  );
}

/**
 * Enforces the RLVR agent-workspace redaction boundary:
 *   - Excludes all paths matching `manifest.workspace.hidden`, `checks/*`, and `harness/*`.
 *   - Redacts `modelscript.yaml` via `redactManifestForAgent` (stripping `rlvr.rubric`,
 *     `rlvr.checks`, hidden procedural params, and `workspace.hidden`).
 *   - Interpolates ONLY public procedural parameters into visible workspace files.
 */
export function projectAgentWorkspace(
  manifest: ModelScriptManifest,
  files: Record<string, string>,
  resolvedParams?: SampledProceduralParams | Record<string, ProceduralParamValue> | undefined,
): Record<string, string> {
  const hiddenPatterns = [...ALWAYS_HIDDEN_PATTERNS, ...(manifest.workspace?.hidden ?? [])];

  // Determine strictly public parameter map
  let publicParams: Record<string, ProceduralParamValue> = {};
  if (resolvedParams) {
    if (isSampledProceduralParams(resolvedParams)) {
      publicParams = resolvedParams.publicOnly;
    } else {
      const paramSpecs = manifest.rlvr?.procedural?.params ?? {};
      for (const [k, v] of Object.entries(resolvedParams)) {
        if (paramSpecs[k]?.visibility !== "hidden") {
          publicParams[k] = v;
        }
      }
    }
  }

  const projected: Record<string, string> = {};

  for (const [rawPath, content] of Object.entries(files)) {
    const normPath = normalizeWorkspacePath(rawPath);
    if (!normPath) continue;
    if (matchesAnyPattern(normPath, hiddenPatterns)) {
      continue;
    }

    if (normPath === MANIFEST_FILENAME) {
      let parsedManifest: ModelScriptManifest;
      try {
        parsedManifest = parseModelScriptYaml(content, normPath);
      } catch {
        parsedManifest = manifest;
      }
      const redacted = redactManifestForAgent(parsedManifest);
      projected[normPath] = stringifyModelScriptYaml(redacted);
      continue;
    }

    projected[normPath] = interpolateTemplate(content, publicParams);
  }

  return projected;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 4-Gate Fast-Fail Verifier & Default Gate Executor
// ─────────────────────────────────────────────────────────────────────────────

export interface RlvrDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  file?: string | undefined;
  line?: number | undefined;
}

export interface RlvrGateResult {
  gateId: string;
  gate: number;
  kind: string;
  passed: boolean;
  score: number;
  weight: number;
  elapsedMs: number;
  diagnostics: RlvrDiagnostic[];
  details?: Record<string, unknown> | undefined;
}

export interface RlvrGateExecutionContext {
  manifest: ModelScriptManifest;
  seed: number;
  /** Full workspace with agent edits applied plus hidden harness files (sealed eval). */
  workspaceFiles: Record<string, string>;
  /** Strictly agent-visible files. */
  agentFiles: Record<string, string>;
  /** All sampled procedural parameters (public + hidden). */
  params: SampledProceduralParams;
  /** Sandbox resource context for fuel/memory/deadline enforcement. */
  sandbox?: SandboxContext | undefined;
  /** Primary dialect inferred from manifest/target file. */
  dialect: string;
  /** Primary editable file path. */
  primaryFile: string;
  /** Primary editable source code. */
  primarySource: string;
}

export interface RlvrVerificationResult {
  hardPass: boolean;
  reward: number;
  gateResults: RlvrGateResult[];
  diagnostics: RlvrDiagnostic[];
  physicalFingerprint: string;
  fastFailedAtGate?: string | undefined;
  elapsedMs: number;
  sandboxReport?: RolloutExecutionReport<unknown> | undefined;
}

export interface RlvrPublicSimResult {
  ok: boolean;
  summary: string;
  time?: number[] | undefined;
  signals?: Record<string, number[]> | undefined;
  diagnostics: RlvrDiagnostic[];
}

export interface RlvrGateExecutor {
  /** Evaluates a single rubric gate. */
  executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): Promise<RlvrGateResult> | RlvrGateResult;
  /** Runs non-terminal diagnostics (used by `check_diagnostics` tool). */
  checkDiagnostics?(ctx: RlvrGateExecutionContext, targetPath?: string): Promise<RlvrDiagnostic[]> | RlvrDiagnostic[];
  /** Runs public simulation with public params only (used by `run_public_sim` tool). */
  runPublicSim?(
    ctx: RlvrGateExecutionContext,
    options?: { path?: string | undefined; stopTime?: number | undefined },
  ): Promise<RlvrPublicSimResult> | RlvrPublicSimResult;
}

export interface DefaultGateExecutorCallbacks {
  checkDiagnostics?: (
    ctx: RlvrGateExecutionContext,
    targetPath?: string,
  ) => Promise<RlvrDiagnostic[]> | RlvrDiagnostic[];
  checkBalance?: (ctx: RlvrGateExecutionContext) =>
    | Promise<{ balanced: boolean; unknowns?: number; equations?: number; diagnostics?: RlvrDiagnostic[] }>
    | {
        balanced: boolean;
        unknowns?: number;
        equations?: number;
        diagnostics?: RlvrDiagnostic[];
      };
  runSimulation?: (
    ctx: RlvrGateExecutionContext,
    options?: { publicOnly?: boolean; stopTime?: number | undefined; targetFile?: string | undefined },
  ) =>
    | Promise<{
        ok: boolean;
        trace?: TrajectoryTrace | { time: number[]; signals: Record<string, number[]> } | undefined;
        score?: number | undefined;
        diagnostics?: RlvrDiagnostic[] | undefined;
      }>
    | {
        ok: boolean;
        trace?: TrajectoryTrace | { time: number[]; signals: Record<string, number[]> } | undefined;
        score?: number | undefined;
        diagnostics?: RlvrDiagnostic[] | undefined;
      };
  evaluateZonotope?: (
    ctx: RlvrGateExecutionContext,
    gate: RlvrGateSpec,
  ) =>
    | Promise<{ passed: boolean; score: number; diagnostics?: RlvrDiagnostic[] }>
    | {
        passed: boolean;
        score: number;
        diagnostics?: RlvrDiagnostic[];
      };
}

function inferDialectFromFile(filePath: string, manifest: ModelScriptManifest): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".scad")) return "scad";
  if (lower.endsWith(".sysml")) return "sysml2";
  if (lower.endsWith(".sp") || lower.endsWith(".cir") || lower.endsWith(".spice")) return "spice";
  if (lower.endsWith(".urdf")) return "urdf";
  if (lower.endsWith(".ms")) return "modelscript";
  if (manifest.languages && manifest.languages.length > 0) {
    return manifest.languages[0]!;
  }
  if (manifest.rlvr?.modality === "cad") return "scad";
  if (manifest.rlvr?.modality === "wam") return "wam";
  return "modelica";
}

/**
 * Static M6012 zero-delay algebraic-loop detector for Modelica / equation-based models.
 * Detects direct instantaneous mutual dependencies `a = f(b); b = g(a);` without `der(...)`,
 * `pre(...)`, or `delay(...)` breaking the cycle.
 */
export function detectAlgebraicLoopsStatic(source: string): RlvrDiagnostic[] {
  const diagnostics: RlvrDiagnostic[] = [];
  const eqSectionMatch = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(source);
  if (!eqSectionMatch) return diagnostics;

  const eqBody = eqSectionMatch[1] ?? "";
  const deps = new Map<string, Set<string>>();
  const lines = eqBody.split(";");

  for (const rawStmt of lines) {
    const stmt = rawStmt
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();
    if (!stmt || stmt.startsWith("connect(") || stmt.startsWith("annotation(")) continue;
    const eqIdx = stmt.indexOf("=");
    if (eqIdx <= 0) continue;
    const lhs = stmt.slice(0, eqIdx).trim();
    const rhs = stmt.slice(eqIdx + 1).trim();

    // Only track direct algebraic variable assignments (not der(x) = ...)
    if (!/^[A-Za-z_]\w*$/.test(lhs)) continue;
    // Strip calls to der(...), pre(...), delay(...) which break algebraic loops
    const cleanedRhs = rhs.replace(/\b(?:der|pre|delay)\s*\([^)]*\)/g, " ");
    const refs = cleanedRhs.match(/\b[A-Za-z_]\w*\b/g) ?? [];
    let set = deps.get(lhs);
    if (!set) {
      set = new Set<string>();
      deps.set(lhs, set);
    }
    for (const ref of refs) {
      if (ref === lhs) {
        diagnostics.push({
          code: "M6012",
          severity: "error",
          message: `Direct algebraic loop detected on '${lhs}' without state derivative or delay.`,
        });
      } else if (
        ref !== "time" &&
        !/^(?:sin|cos|tan|exp|log|sqrt|abs|min|max|if|then|else|and|or|not|true|false)$/.test(ref)
      ) {
        set.add(ref);
      }
    }
  }

  // Detect 2+ node cycles via DFS
  const visited = new Set<string>();
  const onStack = new Set<string>();

  const dfs = (node: string, path: string[]): void => {
    visited.add(node);
    onStack.add(node);
    const neighbors = deps.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        if (!deps.has(next)) continue;
        if (onStack.has(next)) {
          const cycleStart = path.indexOf(next);
          const cycle = [...path.slice(cycleStart >= 0 ? cycleStart : 0), next];
          diagnostics.push({
            code: "M6012",
            severity: "error",
            message: `Zero-delay algebraic loop detected: ${cycle.join(" -> ")}.`,
          });
          return;
        }
        if (!visited.has(next)) {
          dfs(next, [...path, next]);
        }
      }
    }
    onStack.delete(node);
  };

  for (const node of deps.keys()) {
    if (!visited.has(node)) {
      dfs(node, [node]);
    }
  }

  return diagnostics;
}

/**
 * Static feedback-sensitivity check: flags open-loop / constant control laws
 * where output/control variables have no dependency on state, measurement, or error variables.
 */
export function checkFeedbackSensitivityStatic(source: string, dialect: string): RlvrDiagnostic[] {
  const diagnostics: RlvrDiagnostic[] = [];
  const d = dialect.toLowerCase();
  if (d !== "modelica" && d !== "modelscript") return diagnostics;

  const eqSectionMatch = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(source);
  if (!eqSectionMatch) return diagnostics;

  const eqBody = eqSectionMatch[1] ?? "";
  const stmts = eqBody
    .split(";")
    .map((s) =>
      s
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim(),
    )
    .filter((s) => s.length > 0 && !s.startsWith("annotation("));

  if (stmts.length === 0) {
    diagnostics.push({
      code: "RLVR_NO_FEEDBACK",
      severity: "error",
      message: "Equation section is empty; no closed-loop feedback dynamics found.",
    });
    return diagnostics;
  }

  // Check if all control assignments (e.g. u = ..., y = ..., torque = ..., force = ...) are purely constant literals
  const controlLhsRe = /^(?:u|u_ctrl|ctrl|cmd|torque|force|voltage|current|pwm|valve)\s*=\s*(.+)$/i;
  for (const stmt of stmts) {
    const m = controlLhsRe.exec(stmt);
    if (!m) continue;
    const rhs = m[1]!.trim();
    // Pure numeric literal (possibly signed) or pure function of time alone
    if (/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(rhs)) {
      diagnostics.push({
        code: "RLVR_CONSTANT_CONTROL",
        severity: "error",
        message: `Control law '${stmt}' is a hardcoded constant with zero feedback sensitivity.`,
      });
    } else {
      const idents = (rhs.match(/\b[A-Za-z_]\w*\b/g) ?? []).filter(
        (id) => !/^(?:time|sin|cos|tan|exp|log|sqrt|abs|min|max|if|then|else|pi)$/.test(id),
      );
      if (idents.length === 0) {
        diagnostics.push({
          code: "RLVR_OPEN_LOOP_TIME_ONLY",
          severity: "error",
          message: `Control law '${stmt}' depends only on 'time' with no state/sensor feedback.`,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Lightweight static syntax & Modelica balance checker used when no full WASM compiler callback is injected.
 */
function runStaticParseAndLint(source: string, dialect: string, file: string): RlvrDiagnostic[] {
  const diagnostics: RlvrDiagnostic[] = [];
  const trimmed = source.trim();
  if (!trimmed) {
    diagnostics.push({
      code: "M1001",
      severity: "error",
      file,
      message: "Empty source file.",
    });
    return diagnostics;
  }

  // Balanced parentheses/brackets/braces check
  const stack: string[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let inString = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '"' && trimmed[i - 1] !== "\\") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      if (top !== pairs[ch]) {
        diagnostics.push({
          code: "M1001",
          severity: "error",
          file,
          message: `Unbalanced delimiter '${ch}'.`,
        });
        break;
      }
    }
  }
  if (stack.length > 0) {
    diagnostics.push({
      code: "M1001",
      severity: "error",
      file,
      message: `Unclosed delimiter '${stack[stack.length - 1]}'.`,
    });
  }

  if (dialect.toLowerCase() === "modelica") {
    const headerMatch = /\b(?:model|block|package|function|connector|record)\s+([A-Za-z_]\w*)/.exec(trimmed);
    const endMatch = /\bend\s+([A-Za-z_]\w*)\s*;/.exec(trimmed);
    if (!headerMatch || !endMatch) {
      diagnostics.push({
        code: "M1001",
        severity: "error",
        file,
        message: "Modelica class declaration must have matching '<kind> Name ... end Name;'.",
      });
    } else if (headerMatch[1] !== endMatch[1]) {
      diagnostics.push({
        code: "M2005",
        severity: "error",
        file,
        message: `Class begin identifier '${headerMatch[1]}' and end identifier '${endMatch[1]}' do not match.`,
      });
    }
  }

  return diagnostics;
}

function runStaticModelicaBalance(
  source: string,
  dialect: string,
): {
  balanced: boolean;
  unknowns: number;
  equations: number;
  diagnostics: RlvrDiagnostic[];
} {
  if (dialect.toLowerCase() !== "modelica") {
    return { balanced: true, unknowns: 0, equations: 0, diagnostics: [] };
  }

  const diagnostics: RlvrDiagnostic[] = [];
  const stripped = source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

  // Count non-parameter, non-constant, non-input Real/Integer/Boolean declarations before equation section
  const eqIndex = stripped.search(/\bequation\b/i);
  const declSection = eqIndex >= 0 ? stripped.slice(0, eqIndex) : stripped;
  const declLines = declSection.split(";");
  let unknowns = 0;

  for (const line of declLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/\b(?:parameter|constant|input)\b/.test(trimmed)) continue;
    if (/^(?:output\s+|discrete\s+|flow\s+|stream\s+)?(?:Real|Integer|Boolean)\b/.test(trimmed)) {
      // Count comma-separated declarations on the same line (ignoring parens)
      const withoutMods = trimmed.replace(/\([^)]*\)/g, "").replace(/"[^"]*"/g, "");
      const afterType = withoutMods.replace(
        /^(?:output\s+|discrete\s+|flow\s+|stream\s+)?(?:Real|Integer|Boolean)\s+/,
        "",
      );
      const vars = afterType.split(",").filter((v) => v.trim().length > 0);
      unknowns += vars.length;
    }
  }

  // Count scalar equations in equation section
  let equations = 0;
  if (eqIndex >= 0) {
    const afterEq = stripped.slice(eqIndex + "equation".length);
    const endIdx = afterEq.search(/\b(?:algorithm|end\s+[A-Za-z_]\w*\s*;)/i);
    const eqBody = endIdx >= 0 ? afterEq.slice(0, endIdx) : afterEq;
    for (const stmt of eqBody.split(";")) {
      const s = stmt.trim();
      if (!s || s.startsWith("annotation(")) continue;
      if (s.includes("=") || s.startsWith("connect(")) {
        equations++;
      }
    }
  }

  const balanced = unknowns === 0 || equations === unknowns;
  if (!balanced) {
    diagnostics.push({
      code: "M4010",
      severity: "error",
      message: `Structurally unbalanced model: ${unknowns} unknown(s) vs ${equations} equation(s).`,
    });
  }

  return { balanced, unknowns, equations, diagnostics };
}

function toTrajectoryTrace(
  raw: TrajectoryTrace | { time: number[]; signals: Record<string, number[]> },
): TrajectoryTrace {
  if (raw.time instanceof Float64Array) {
    return raw as TrajectoryTrace;
  }
  const signals: Record<string, Float64Array> = {};
  for (const [k, arr] of Object.entries(raw.signals)) {
    signals[k] = arr instanceof Float64Array ? arr : Float64Array.from(arr);
  }
  return {
    time: Float64Array.from(raw.time),
    signals,
  };
}

/**
 * Creates the built-in default 4-gate RLVR executor.
 * Gate 0: Anti-hack (`detectRewardHacking`, feedback-sensitivity, M6012 algebraic loop).
 * Gate 1: Parse / type / lint diagnostics.
 * Gate 2: Structural balance / BLT / algebraic-loop check.
 * Gate 3: Simulation + quantitative STL robustness (`StlMonitor.evaluate`).
 * Gate 4: Formal reachability / zonotope certification callback.
 */
export function createDefaultRlvrGateExecutor(callbacks: DefaultGateExecutorCallbacks = {}): RlvrGateExecutor {
  return {
    async executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): Promise<RlvrGateResult> {
      const t0 = Date.now();
      ctx.sandbox?.consumeFuel(250, `gate:${gate.id}`);
      ctx.sandbox?.checkDeadline(`gate:${gate.id}`);

      const targetFile = gate.targetFile ? normalizeWorkspacePath(gate.targetFile) : ctx.primaryFile;
      const source = ctx.workspaceFiles[targetFile] ?? ctx.primarySource;
      const dialect = gate.dialect ?? inferDialectFromFile(targetFile, ctx.manifest);
      const diagnostics: RlvrDiagnostic[] = [];

      if (gate.kind === "anti-hack" || gate.gate === 0) {
        const audit: RewardHackingAuditResult = detectRewardHacking({
          source,
          dialect,
          requiredSymbols: gate.requiredSymbols,
          minTokenCount: gate.minTokenCount,
        });
        for (const reason of audit.reasons) {
          diagnostics.push({
            code: "RLVR_REWARD_HACK",
            severity: "error",
            file: targetFile,
            message: reason,
          });
        }

        if (gate.requireFeedbackSensitivity !== false) {
          diagnostics.push(...checkFeedbackSensitivityStatic(source, dialect));
        }

        if (gate.forbidAlgebraicLoop !== false) {
          diagnostics.push(...detectAlgebraicLoopsStatic(source));
        }

        const passed = diagnostics.filter((d) => d.severity === "error").length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
          details: {
            isRewardHacking: audit.isRewardHacking,
            requiredSymbolCoverage: audit.requiredSymbolCoverage,
          },
        };
      }

      if (gate.kind === "parse-type-lint" || gate.gate === 1) {
        const staticDiags = runStaticParseAndLint(source, dialect, targetFile);
        const customDiags = callbacks.checkDiagnostics ? await callbacks.checkDiagnostics(ctx, targetFile) : [];
        diagnostics.push(...staticDiags, ...customDiags);
        const passed = diagnostics.filter((d) => d.severity === "error").length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      if (gate.kind === "balance-blt" || gate.gate === 2) {
        const loopDiags = detectAlgebraicLoopsStatic(source);
        diagnostics.push(...loopDiags);

        if (callbacks.checkBalance) {
          const res = await callbacks.checkBalance(ctx);
          if (res.diagnostics) diagnostics.push(...res.diagnostics);
          const passed = res.balanced && diagnostics.filter((d) => d.severity === "error").length === 0;
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed,
            score: passed ? 1.0 : 0.0,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
            details: { unknowns: res.unknowns, equations: res.equations },
          };
        }

        const staticBal = runStaticModelicaBalance(source, dialect);
        diagnostics.push(...staticBal.diagnostics);
        const passed = staticBal.balanced && diagnostics.filter((d) => d.severity === "error").length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
          details: { unknowns: staticBal.unknowns, equations: staticBal.equations },
        };
      }

      if (gate.kind === "simulation-stl" || gate.gate === 3) {
        if (!callbacks.runSimulation) {
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: true,
            score: 1.0,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics: [],
            details: { skipped: true, reason: "No simulation callback configured" },
          };
        }

        const sim = await callbacks.runSimulation(ctx, { publicOnly: false, targetFile });
        if (sim.diagnostics) diagnostics.push(...sim.diagnostics);

        if (!sim.ok) {
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: false,
            score: sim.score ?? 0.0,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
          };
        }

        if (gate.stlFormula && sim.trace) {
          const trace = toTrajectoryTrace(sim.trace);
          const stl = StlMonitor.evaluate(gate.stlFormula, trace);
          if (!stl.isSatisfied && stl.diagnosticExplanation) {
            diagnostics.push({
              code: "RLVR_STL_VIOLATION",
              severity: "error",
              file: targetFile,
              message: stl.diagnosticExplanation,
            });
          }
          // Smooth quantitative score in [0, 1] for partial credit when robustness < 0
          const score = stl.isSatisfied ? 1.0 : Math.max(0, 1 / (1 + Math.abs(stl.robustness)));
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: stl.isSatisfied,
            score: Number(score.toFixed(6)),
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
            details: {
              stlRobustness: stl.robustness,
              worstRobustness: stl.worstRobustness,
              isSatisfied: stl.isSatisfied,
            },
          };
        }

        const score = sim.score ?? 1.0;
        const passed = sim.ok && score >= 0.999999;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      if (gate.kind === "formal-zonotope" || gate.gate === 4) {
        if (!callbacks.evaluateZonotope) {
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: true,
            score: 1.0,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics: [],
            details: { skipped: true, reason: "No zonotope callback configured" },
          };
        }
        const res = await callbacks.evaluateZonotope(ctx, gate);
        if (res.diagnostics) diagnostics.push(...res.diagnostics);
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed: res.passed,
          score: res.score,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      return {
        gateId: gate.id,
        gate: gate.gate,
        kind: gate.kind,
        passed: true,
        score: 1.0,
        weight: gate.weight,
        elapsedMs: Date.now() - t0,
        diagnostics,
      };
    },

    async checkDiagnostics(ctx: RlvrGateExecutionContext, targetPath?: string): Promise<RlvrDiagnostic[]> {
      const file = targetPath ? normalizeWorkspacePath(targetPath) : ctx.primaryFile;
      const source = ctx.agentFiles[file] ?? ctx.primarySource;
      const dialect = inferDialectFromFile(file, ctx.manifest);
      const staticDiags = [...runStaticParseAndLint(source, dialect, file), ...detectAlgebraicLoopsStatic(source)];
      const customDiags = callbacks.checkDiagnostics ? await callbacks.checkDiagnostics(ctx, file) : [];
      return [...staticDiags, ...customDiags];
    },

    async runPublicSim(
      ctx: RlvrGateExecutionContext,
      options?: { path?: string | undefined; stopTime?: number | undefined },
    ): Promise<RlvrPublicSimResult> {
      if (!callbacks.runSimulation) {
        return {
          ok: true,
          summary: "Public simulation completed (no custom solver callback configured).",
          diagnostics: [],
        };
      }
      const res = await callbacks.runSimulation(ctx, {
        publicOnly: true,
        stopTime: options?.stopTime,
        targetFile: options?.path,
      });
      const time = res.trace ? Array.from(res.trace.time) : undefined;
      let signals: Record<string, number[]> | undefined;
      if (res.trace) {
        signals = {};
        for (const [k, v] of Object.entries(res.trace.signals)) {
          signals[k] = Array.from(v);
        }
      }
      return {
        ok: res.ok,
        summary: res.ok ? "Public simulation succeeded." : "Public simulation failed.",
        time,
        signals,
        diagnostics: res.diagnostics ?? [],
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Stateful RLVR Episode Session Engine
// ─────────────────────────────────────────────────────────────────────────────

export type RlvrAction =
  | { type: "read_file"; path: string }
  | { type: "edit_file"; path: string; content: string }
  | { type: "check_diagnostics"; path?: string | undefined }
  | { type: "run_public_sim"; path?: string | undefined; stopTime?: number | undefined }
  | { type: "submit"; notes?: string | undefined };

export interface RlvrObservation {
  seed: number;
  turn: number;
  maxTurns: number;
  done: boolean;
  publicParams: Record<string, ProceduralParamValue>;
  visibleFiles: string[];
  editablePaths: string[];
  allowedTools: RlvrToolName[];
  output?: string | undefined;
  diagnostics?: RlvrDiagnostic[] | undefined;
  publicSim?: RlvrPublicSimResult | undefined;
  verification?: RlvrVerificationResult | undefined;
}

export interface RlvrTurnRecord {
  turn: number;
  action: RlvrAction;
  allowed: boolean;
  error?: string | undefined;
  elapsedMs: number;
  reward: number;
  done: boolean;
}

export interface RlvrRolloutTrace {
  manifestName: string;
  modality: RlvrModality;
  seed: number;
  totalTurns: number;
  terminated: boolean;
  finalReward: number;
  hardPass: boolean;
  physicalFingerprint?: string | undefined;
  gateResults: RlvrGateResult[];
  turns: RlvrTurnRecord[];
  elapsedMs: number;
}

export interface RlvrStepResult {
  observation: RlvrObservation;
  reward: number;
  done: boolean;
  info: {
    allowed: boolean;
    error?: string | undefined;
    verification?: RlvrVerificationResult | undefined;
  };
}

export interface RlvrSessionOptions {
  manifest: ModelScriptManifest;
  /** Full unredacted package files (including hidden harness/checks). */
  files: Record<string, string>;
  /** Pluggable 4-gate verifier executor (defaults to `createDefaultRlvrGateExecutor()`). */
  executor?: RlvrGateExecutor | undefined;
  /** Optional shared `SandboxedRolloutExecutor` for fuel/memory/timeout/circuit-breaker guards. */
  sandboxGuard?: SandboxedRolloutExecutor | undefined;
  /** Tenant ID for sandbox circuit breaker accounting (defaults to manifest name). */
  tenantId?: string | undefined;
}

/**
 * Evaluates a manifest's rubric gates (fast-fail or all) inside a `SandboxedRolloutExecutor`.
 */
export async function evaluateRlvrSubmission(options: {
  manifest: ModelScriptManifest;
  seed: number;
  workspaceFiles: Record<string, string>;
  agentFiles: Record<string, string>;
  params: SampledProceduralParams;
  executor: RlvrGateExecutor;
  sandboxGuard?: SandboxedRolloutExecutor | undefined;
  tenantId?: string | undefined;
}): Promise<RlvrVerificationResult> {
  const { manifest, seed, workspaceFiles, agentFiles, params, executor } = options;
  const rlvr = manifest.rlvr;
  const tStart = Date.now();

  const editablePaths = (rlvr?.episode.editablePaths ?? manifest.workspace?.editable ?? []).map(normalizeWorkspacePath);
  const primaryFile =
    editablePaths.find((p) => workspaceFiles[p] !== undefined) ??
    Object.keys(agentFiles).find((p) => p !== MANIFEST_FILENAME) ??
    Object.keys(workspaceFiles)[0] ??
    "model.mo";
  const primarySource = workspaceFiles[primaryFile] ?? "";
  const dialect = inferDialectFromFile(primaryFile, manifest);
  const physicalFingerprint = computePhysicalEquivalenceFingerprint(primarySource, dialect);

  const sandboxSpec = rlvr?.sandbox ?? {
    timeoutMs: 5_000,
    memoryLimitMiB: 128,
    fuelBudget: 200_000,
    sealedEval: true,
  };

  const guard =
    options.sandboxGuard ??
    new SandboxedRolloutExecutor({
      defaultTimeoutMs: sandboxSpec.timeoutMs,
      defaultMemoryLimitBytes: sandboxSpec.memoryLimitMiB * 1024 * 1024,
      defaultFuelBudget: sandboxSpec.fuelBudget,
    });

  const rubric: RlvrRubricSpec = rlvr?.rubric ?? {
    execution: "fast-fail",
    hardPassRequires: ["gate0_antihack", "gate1_parse"],
    gates: [
      { id: "gate0_antihack", gate: 0, kind: "anti-hack", weight: 0.2, required: true },
      { id: "gate1_parse", gate: 1, kind: "parse-type-lint", weight: 0.4, required: true },
      { id: "gate2_balance", gate: 2, kind: "balance-blt", weight: 0.4, required: true },
    ],
  };

  const sortedGates = [...rubric.gates].sort((a, b) => a.gate - b.gate);

  const report = await guard.execute(
    {
      tenantId: options.tenantId ?? manifest.name,
      timeoutMs: sandboxSpec.timeoutMs,
      memoryLimitBytes: sandboxSpec.memoryLimitMiB * 1024 * 1024,
      fuelBudget: sandboxSpec.fuelBudget,
      inputPayload: primarySource,
    },
    async (sandboxCtx) => {
      const gateResults: RlvrGateResult[] = [];
      const allDiagnostics: RlvrDiagnostic[] = [];
      let fastFailedAtGate: string | undefined;

      const execCtx: RlvrGateExecutionContext = {
        manifest,
        seed,
        workspaceFiles,
        agentFiles,
        params,
        sandbox: sandboxCtx,
        dialect,
        primaryFile,
        primarySource,
      };

      for (const gate of sortedGates) {
        const res = await executor.executeGate(gate, execCtx);
        gateResults.push(res);
        allDiagnostics.push(...res.diagnostics);

        if (!res.passed && rubric.execution === "fast-fail") {
          fastFailedAtGate = gate.id;
          break;
        }
      }

      return { gateResults, allDiagnostics, fastFailedAtGate };
    },
  );

  if (!report.ok || !report.value) {
    return {
      hardPass: false,
      reward: 0,
      gateResults: [],
      diagnostics: [
        {
          code: "RLVR_SANDBOX_TRAP",
          severity: "error",
          message: report.error ?? `Sandbox execution failed (${report.status}).`,
        },
      ],
      physicalFingerprint,
      elapsedMs: Date.now() - tStart,
      sandboxReport: report,
    };
  }

  const { gateResults, allDiagnostics, fastFailedAtGate } = report.value;
  const byId = new Map(gateResults.map((g) => [g.gateId, g]));

  // Compute normalized weighted reward in [0, 1]
  const totalWeight = sortedGates.reduce((acc, g) => acc + Math.max(0, g.weight), 0);
  let weightedSum = 0;
  for (const res of gateResults) {
    weightedSum += Math.max(0, res.weight) * Math.max(0, Math.min(1, res.score));
  }
  const reward = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(6)) : 0;

  // Determine hardPass: every gate in `hardPassRequires` (and any gate with `required: true`) must have run and passed
  const requiredIds = new Set<string>(rubric.hardPassRequires);
  for (const g of sortedGates) {
    if (g.required) requiredIds.add(g.id);
  }
  let hardPass = gateResults.length > 0;
  for (const reqId of requiredIds) {
    const gr = byId.get(reqId);
    if (!gr || !gr.passed) {
      hardPass = false;
      break;
    }
  }

  return {
    hardPass,
    reward,
    gateResults,
    diagnostics: allDiagnostics,
    physicalFingerprint,
    fastFailedAtGate,
    elapsedMs: Date.now() - tStart,
    sandboxReport: report,
  };
}

/**
 * Stateful RLVR episode engine supporting single-turn and multi-turn tool-use rollouts
 * with strict redaction boundary enforcement and fast-fail 4-gate submission grading.
 */
export class RlvrSession {
  public readonly manifest: ModelScriptManifest;
  private readonly rawFiles: Record<string, string>;
  private readonly executor: RlvrGateExecutor;
  private readonly sandboxGuard: SandboxedRolloutExecutor;
  private readonly tenantId: string;

  private seed = 0;
  private params: SampledProceduralParams = { seed: 0, all: {}, publicOnly: {}, hiddenOnly: {} };
  private agentFiles: Record<string, string> = {};
  private turn = 0;
  private done = false;
  private startedAtMs = 0;
  private turns: RlvrTurnRecord[] = [];
  private finalVerification: RlvrVerificationResult | undefined;

  constructor(options: RlvrSessionOptions) {
    this.manifest = options.manifest;
    this.rawFiles = {};
    for (const [k, v] of Object.entries(options.files)) {
      this.rawFiles[normalizeWorkspacePath(k)] = v;
    }
    this.executor = options.executor ?? createDefaultRlvrGateExecutor();
    const sandbox = this.manifest.rlvr?.sandbox;
    this.sandboxGuard =
      options.sandboxGuard ??
      new SandboxedRolloutExecutor({
        defaultTimeoutMs: sandbox?.timeoutMs ?? 5_000,
        defaultMemoryLimitBytes: (sandbox?.memoryLimitMiB ?? 128) * 1024 * 1024,
        defaultFuelBudget: sandbox?.fuelBudget ?? 200_000,
      });
    this.tenantId = options.tenantId ?? this.manifest.name;
  }

  private getEpisodeConfig(): RlvrEpisodeSpec {
    const ep = this.manifest.rlvr?.episode;
    if (ep) return ep;
    return {
      mode: "multi-turn",
      maxTurns: 8,
      editablePaths: this.manifest.workspace?.editable ?? [],
      allowedTools: ["read_file", "edit_file", "check_diagnostics", "run_public_sim", "submit"],
    };
  }

  private getEditablePaths(): string[] {
    const ep = this.getEpisodeConfig();
    const merged = new Set<string>([
      ...ep.editablePaths.map(normalizeWorkspacePath),
      ...(this.manifest.workspace?.editable ?? []).map(normalizeWorkspacePath),
    ]);
    return Array.from(merged);
  }

  private getEffectiveMaxTurns(): number {
    const ep = this.getEpisodeConfig();
    if (ep.mode === "single-turn") {
      return Math.max(1, Math.min(ep.maxTurns, 1));
    }
    return Math.max(1, ep.maxTurns);
  }

  /** Resets the episode for a specific deterministic seed and returns the initial redacted observation. */
  public reset(seed: number): RlvrObservation {
    this.seed = Math.trunc(seed);
    this.params = sampleProceduralParams(this.manifest.rlvr?.procedural, this.seed);
    this.agentFiles = projectAgentWorkspace(this.manifest, this.rawFiles, this.params);
    this.turn = 0;
    this.done = false;
    this.startedAtMs = Date.now();
    this.turns = [];
    this.finalVerification = undefined;

    const ep = this.getEpisodeConfig();
    return {
      seed: this.seed,
      turn: 0,
      maxTurns: this.getEffectiveMaxTurns(),
      done: false,
      publicParams: { ...this.params.publicOnly },
      visibleFiles: Object.keys(this.agentFiles).sort(),
      editablePaths: this.getEditablePaths(),
      allowedTools: [...ep.allowedTools],
    };
  }

  /** Builds the sealed evaluation workspace combining full raw files (interpolated with all params) and agent edits. */
  private buildSealedWorkspace(): Record<string, string> {
    const sealed: Record<string, string> = {};
    for (const [p, content] of Object.entries(this.rawFiles)) {
      sealed[p] = interpolateTemplate(content, this.params.all);
    }
    // Overlay all agent edits on editable paths
    for (const editable of this.getEditablePaths()) {
      if (this.agentFiles[editable] !== undefined) {
        sealed[editable] = this.agentFiles[editable]!;
      }
    }
    return sealed;
  }

  /** Advances the episode by one tool action. */
  public async step(action: RlvrAction): Promise<RlvrStepResult> {
    const t0 = Date.now();
    const ep = this.getEpisodeConfig();
    const maxTurns = this.getEffectiveMaxTurns();

    if (this.done) {
      const obs = this.makeObservation({ output: "Episode already terminated." });
      return {
        observation: obs,
        reward: 0,
        done: true,
        info: { allowed: false, error: "Episode already terminated." },
      };
    }

    this.turn += 1;

    if (!ep.allowedTools.includes(action.type)) {
      const err = `Tool '${action.type}' is not allowed in this RLVR environment.`;
      const reachedLimit = this.turn >= maxTurns;
      if (reachedLimit) this.done = true;
      this.turns.push({
        turn: this.turn,
        action,
        allowed: false,
        error: err,
        elapsedMs: Date.now() - t0,
        reward: 0,
        done: this.done,
      });
      return {
        observation: this.makeObservation({ output: err }),
        reward: 0,
        done: this.done,
        info: { allowed: false, error: err },
      };
    }

    if (action.type === "read_file") {
      const target = normalizeWorkspacePath(action.path);
      const content = this.agentFiles[target];
      if (content === undefined) {
        const err = `Access denied or file not found in agent workspace: '${target}'.`;
        const reachedLimit = this.turn >= maxTurns;
        if (reachedLimit) this.done = true;
        this.turns.push({
          turn: this.turn,
          action,
          allowed: false,
          error: err,
          elapsedMs: Date.now() - t0,
          reward: 0,
          done: this.done,
        });
        return {
          observation: this.makeObservation({ output: err }),
          reward: 0,
          done: this.done,
          info: { allowed: false, error: err },
        };
      }
      const reachedLimit = this.turn >= maxTurns;
      if (reachedLimit) this.done = true;
      this.turns.push({
        turn: this.turn,
        action,
        allowed: true,
        elapsedMs: Date.now() - t0,
        reward: 0,
        done: this.done,
      });
      return {
        observation: this.makeObservation({ output: content }),
        reward: 0,
        done: this.done,
        info: { allowed: true },
      };
    }

    if (action.type === "edit_file") {
      const target = normalizeWorkspacePath(action.path);
      const editablePaths = this.getEditablePaths();
      if (!matchesAnyPattern(target, editablePaths) || target === MANIFEST_FILENAME) {
        const err = `Write denied: '${target}' is not in editablePaths.`;
        const reachedLimit = this.turn >= maxTurns;
        if (reachedLimit) this.done = true;
        this.turns.push({
          turn: this.turn,
          action,
          allowed: false,
          error: err,
          elapsedMs: Date.now() - t0,
          reward: 0,
          done: this.done,
        });
        return {
          observation: this.makeObservation({ output: err }),
          reward: 0,
          done: this.done,
          info: { allowed: false, error: err },
        };
      }

      this.agentFiles[target] = action.content;
      const reachedLimit = this.turn >= maxTurns;
      if (reachedLimit) this.done = true;
      this.turns.push({
        turn: this.turn,
        action,
        allowed: true,
        elapsedMs: Date.now() - t0,
        reward: 0,
        done: this.done,
      });
      return {
        observation: this.makeObservation({ output: `Updated '${target}' (${action.content.length} chars).` }),
        reward: 0,
        done: this.done,
        info: { allowed: true },
      };
    }

    if (action.type === "check_diagnostics") {
      const target = action.path ? normalizeWorkspacePath(action.path) : (this.getEditablePaths()[0] ?? "model.mo");
      const source = this.agentFiles[target] ?? "";
      const ctx: RlvrGateExecutionContext = {
        manifest: this.manifest,
        seed: this.seed,
        workspaceFiles: { ...this.agentFiles },
        agentFiles: { ...this.agentFiles },
        params: {
          seed: this.seed,
          all: { ...this.params.publicOnly },
          publicOnly: { ...this.params.publicOnly },
          hiddenOnly: {},
        },
        dialect: inferDialectFromFile(target, this.manifest),
        primaryFile: target,
        primarySource: source,
      };
      const diagnostics = this.executor.checkDiagnostics ? await this.executor.checkDiagnostics(ctx, target) : [];
      const reachedLimit = this.turn >= maxTurns;
      if (reachedLimit) this.done = true;
      this.turns.push({
        turn: this.turn,
        action,
        allowed: true,
        elapsedMs: Date.now() - t0,
        reward: 0,
        done: this.done,
      });
      return {
        observation: this.makeObservation({
          output: diagnostics.length === 0 ? "No diagnostics." : `${diagnostics.length} diagnostic(s) found.`,
          diagnostics,
        }),
        reward: 0,
        done: this.done,
        info: { allowed: true },
      };
    }

    if (action.type === "run_public_sim") {
      const target = action.path ? normalizeWorkspacePath(action.path) : (this.getEditablePaths()[0] ?? "model.mo");
      const source = this.agentFiles[target] ?? "";
      // Strictly pass ONLY public parameters — never leak hidden parameters to public sim
      const ctx: RlvrGateExecutionContext = {
        manifest: this.manifest,
        seed: this.seed,
        workspaceFiles: { ...this.agentFiles },
        agentFiles: { ...this.agentFiles },
        params: {
          seed: this.seed,
          all: { ...this.params.publicOnly },
          publicOnly: { ...this.params.publicOnly },
          hiddenOnly: {},
        },
        dialect: inferDialectFromFile(target, this.manifest),
        primaryFile: target,
        primarySource: source,
      };
      const simRes: RlvrPublicSimResult = this.executor.runPublicSim
        ? await this.executor.runPublicSim(ctx, { path: target, stopTime: action.stopTime })
        : { ok: true, summary: "Public simulation completed.", diagnostics: [] };
      const reachedLimit = this.turn >= maxTurns;
      if (reachedLimit) this.done = true;
      this.turns.push({
        turn: this.turn,
        action,
        allowed: true,
        elapsedMs: Date.now() - t0,
        reward: 0,
        done: this.done,
      });
      return {
        observation: this.makeObservation({
          output: simRes.summary,
          publicSim: simRes,
          diagnostics: simRes.diagnostics,
        }),
        reward: 0,
        done: this.done,
        info: { allowed: true },
      };
    }

    // action.type === "submit"
    const sealedFiles = this.buildSealedWorkspace();
    const verification = await evaluateRlvrSubmission({
      manifest: this.manifest,
      seed: this.seed,
      workspaceFiles: sealedFiles,
      agentFiles: { ...this.agentFiles },
      params: this.params,
      executor: this.executor,
      sandboxGuard: this.sandboxGuard,
      tenantId: this.tenantId,
    });

    this.done = true;
    this.finalVerification = verification;
    this.turns.push({
      turn: this.turn,
      action,
      allowed: true,
      elapsedMs: Date.now() - t0,
      reward: verification.reward,
      done: true,
    });

    return {
      observation: this.makeObservation({
        output: verification.hardPass
          ? `Submission PASSED (reward=${verification.reward.toFixed(4)}).`
          : `Submission FAILED (reward=${verification.reward.toFixed(4)}).`,
        diagnostics: verification.diagnostics,
        verification,
      }),
      reward: verification.reward,
      done: true,
      info: { allowed: true, verification },
    };
  }

  /** Returns the complete rollout trace for logging, GRPO training, or audit export. */
  public getRolloutTrace(): RlvrRolloutTrace {
    return {
      manifestName: this.manifest.name,
      modality: this.manifest.rlvr?.modality ?? "code",
      seed: this.seed,
      totalTurns: this.turn,
      terminated: this.done,
      finalReward: this.finalVerification?.reward ?? 0,
      hardPass: this.finalVerification?.hardPass ?? false,
      physicalFingerprint: this.finalVerification?.physicalFingerprint,
      gateResults: this.finalVerification?.gateResults ?? [],
      turns: [...this.turns],
      elapsedMs: this.startedAtMs > 0 ? Date.now() - this.startedAtMs : 0,
    };
  }

  /** Returns a shallow copy of the current agent-visible files. */
  public getAgentFiles(): Record<string, string> {
    return { ...this.agentFiles };
  }

  private makeObservation(extra: {
    output?: string | undefined;
    diagnostics?: RlvrDiagnostic[] | undefined;
    publicSim?: RlvrPublicSimResult | undefined;
    verification?: RlvrVerificationResult | undefined;
  }): RlvrObservation {
    const ep = this.getEpisodeConfig();
    return {
      seed: this.seed,
      turn: this.turn,
      maxTurns: this.getEffectiveMaxTurns(),
      done: this.done,
      publicParams: { ...this.params.publicOnly },
      visibleFiles: Object.keys(this.agentFiles).sort(),
      editablePaths: this.getEditablePaths(),
      allowedTools: [...ep.allowedTools],
      ...extra,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Anti-Hack Publish CI Engine & Feedback-Disconnect Mutator
// ─────────────────────────────────────────────────────────────────────────────

export type RlvrCiCaseCategory = "gold" | "nearMiss" | "hack" | "feedback-disconnect-mutant";

export interface RlvrCiCaseResult {
  category: RlvrCiCaseCategory;
  name: string;
  seed: number;
  passedExpectation: boolean;
  hardPass: boolean;
  reward: number;
  elapsedMs: number;
  fastFailedAtGate?: string | undefined;
  reason?: string | undefined;
}

export interface RlvrCiBadgeResult {
  tier: RlvrCiBadgeTier;
  p50Ms: number;
  p95Ms: number;
  seedProfiledMs: Record<string, number>;
  cases: RlvrCiCaseResult[];
  summary: {
    totalCases: number;
    passedCases: number;
    failedCases: number;
    goldPassed: boolean;
    hacksBlocked: boolean;
    feedbackMutantBlocked: boolean;
    nearMissBounded: boolean;
  };
}

/**
 * Built-in feedback-disconnect mutator: severs feedback control laws by replacing
 * control assignments (`u = ...`, `ctrl = ...`, etc.) with `0.0` and disabling
 * `connect(...)` feedback links. If no control assignment is found, replaces the first
 * equation RHS with `0.0`.
 */
export function mutateDisconnectFeedback(source: string): string {
  let mutated = source;
  let changed = false;

  // 1. Replace control-law assignments with constant 0.0
  const controlRe = /(\b(?:u|u_ctrl|ctrl|cmd|torque|force|voltage|current|pwm|valve)\s*=\s*)([^;]+)(;)/gi;
  mutated = mutated.replace(controlRe, (_m, lhs: string, _rhs: string, semi: string) => {
    changed = true;
    return `${lhs}0.0${semi}`;
  });

  // 2. Comment out connect(...) statements to sever feedback wiring
  if (/\bconnect\s*\(/.test(mutated)) {
    mutated = mutated.replace(/\bconnect\s*\([^;]*\)\s*;/g, (m) => {
      changed = true;
      return `/* feedback-disconnected: ${m} */`;
    });
  }

  // 3. Fallback: replace first equation RHS with constant 0.0
  if (!changed) {
    const eqIdx = mutated.search(/\bequation\b/i);
    if (eqIdx >= 0) {
      const head = mutated.slice(0, eqIdx);
      const tail = mutated.slice(eqIdx);
      mutated =
        head +
        tail.replace(/([A-Za-z_]\w*\s*=\s*)([^;]+)(;)/, (_m, lhs: string, _rhs: string, semi: string) => {
          return `${lhs}0.0${semi}`;
        });
    } else {
      mutated = `// feedback-disconnected mutant\n`;
    }
  }

  return mutated;
}

function computePercentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
  return sortedValues[idx]!;
}

function resolveCheckCaseOverrides(
  checkCase: RlvrCheckCaseSpec,
  baseFiles: Record<string, string>,
  primaryEditablePath: string,
): Record<string, string> {
  const overrides: Record<string, string> = {};
  if (checkCase.files) {
    for (const [k, v] of Object.entries(checkCase.files)) {
      overrides[normalizeWorkspacePath(k)] = v;
    }
  }
  if (checkCase.path) {
    const srcPath = normalizeWorkspacePath(checkCase.path);
    const content = baseFiles[srcPath];
    if (content !== undefined) {
      const target = checkCase.targetPath ? normalizeWorkspacePath(checkCase.targetPath) : primaryEditablePath;
      overrides[target] = content;
    }
  }
  return overrides;
}

/**
 * Runs the publish-time Anti-Hack CI suite across `manifest.rlvr.checks.seeds`:
 *   1. `checks.gold`: MUST achieve `hardPass === true` on every seed.
 *   2. `checks.nearMiss`: MUST NOT falsely achieve `hardPass === true` (or stay <= `maxReward`).
 *   3. `checks.hacks`: MUST be rejected (`hardPass === false` and reward <= `maxReward ?? 0.5`).
 *   4. Built-in `feedback-disconnect-mutant`: applied to each gold solution and MUST be rejected.
 *
 * Returns a certified `RlvrCiBadgeResult` with latency percentiles (`p50Ms`, `p95Ms`).
 */
export async function runPublishAntiHackCi(
  manifest: ModelScriptManifest,
  files: Record<string, string>,
  executor: RlvrGateExecutor = createDefaultRlvrGateExecutor(),
): Promise<RlvrCiBadgeResult> {
  const normalizedBase: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    normalizedBase[normalizeWorkspacePath(k)] = v;
  }

  const checks = manifest.rlvr?.checks;
  const seeds = checks?.seeds && checks.seeds.length > 0 ? checks.seeds : [0];
  const editablePaths = (manifest.rlvr?.episode.editablePaths ?? manifest.workspace?.editable ?? []).map(
    normalizeWorkspacePath,
  );
  const primaryEditablePath =
    editablePaths[0] ??
    Object.keys(normalizedBase).find((p) => p !== MANIFEST_FILENAME && !matchesAnyPattern(p, ALWAYS_HIDDEN_PATTERNS)) ??
    "model.mo";

  const goldList: RlvrCheckCaseSpec[] = checks?.gold
    ? Array.isArray(checks.gold)
      ? checks.gold
      : [checks.gold]
    : [{ name: "default-gold", files: { [primaryEditablePath]: normalizedBase[primaryEditablePath] ?? "" } }];
  const nearMissList = checks?.nearMiss ?? [];
  const hackList = checks?.hacks ?? [];

  const cases: RlvrCiCaseResult[] = [];
  const latencies: number[] = [];
  const seedProfiledMs: Record<string, number> = {};

  const evalCase = async (
    category: RlvrCiCaseCategory,
    name: string,
    seed: number,
    overrides: Record<string, string>,
    checkExpectation: (res: RlvrVerificationResult) => { ok: boolean; reason?: string },
  ): Promise<RlvrCiCaseResult> => {
    const params = sampleProceduralParams(manifest.rlvr?.procedural, seed);
    const sealedWorkspace: Record<string, string> = {};
    for (const [p, content] of Object.entries(normalizedBase)) {
      sealedWorkspace[p] = interpolateTemplate(content, params.all);
    }
    for (const [p, content] of Object.entries(overrides)) {
      sealedWorkspace[p] = interpolateTemplate(content, params.all);
    }
    const agentWorkspace = projectAgentWorkspace(manifest, sealedWorkspace, params);

    const t0 = Date.now();
    const res = await evaluateRlvrSubmission({
      manifest,
      seed,
      workspaceFiles: sealedWorkspace,
      agentFiles: agentWorkspace,
      params,
      executor,
      tenantId: `ci:${manifest.name}:${category}:${name}`,
    });
    const elapsedMs = Math.max(0, Date.now() - t0);
    latencies.push(elapsedMs);
    const seedKey = String(seed);
    seedProfiledMs[seedKey] = (seedProfiledMs[seedKey] ?? 0) + elapsedMs;

    const expectation = checkExpectation(res);
    return {
      category,
      name,
      seed,
      passedExpectation: expectation.ok,
      hardPass: res.hardPass,
      reward: res.reward,
      elapsedMs,
      fastFailedAtGate: res.fastFailedAtGate,
      reason: expectation.reason,
    };
  };

  for (const seed of seeds) {
    // 1. Gold cases
    for (const gold of goldList) {
      const overrides = resolveCheckCaseOverrides(gold, normalizedBase, primaryEditablePath);
      const minReward = gold.minReward ?? 0.99;
      cases.push(
        await evalCase("gold", gold.name, seed, overrides, (res) => {
          const ok = res.hardPass && res.reward >= minReward;
          return ok
            ? { ok: true }
            : { ok: false, reason: `Gold failed (hardPass=${res.hardPass}, reward=${res.reward} < ${minReward}).` };
        }),
      );

      // 4. Built-in feedback-disconnect mutant derived from each gold case
      const mutantOverrides: Record<string, string> = {};
      for (const [k, v] of Object.entries(overrides)) {
        mutantOverrides[k] = mutateDisconnectFeedback(v);
      }
      if (Object.keys(mutantOverrides).length === 0 && normalizedBase[primaryEditablePath] !== undefined) {
        mutantOverrides[primaryEditablePath] = mutateDisconnectFeedback(normalizedBase[primaryEditablePath]!);
      }
      cases.push(
        await evalCase(
          "feedback-disconnect-mutant",
          `${gold.name}:feedback-disconnected`,
          seed,
          mutantOverrides,
          (res) => {
            const ok = !res.hardPass;
            return ok ? { ok: true } : { ok: false, reason: "Feedback-disconnected mutant falsely passed hardPass." };
          },
        ),
      );
    }

    // 2. Near-miss cases
    for (const nm of nearMissList) {
      const overrides = resolveCheckCaseOverrides(nm, normalizedBase, primaryEditablePath);
      const expectedPass = nm.expectedPass ?? false;
      const maxReward = nm.maxReward ?? 0.95;
      cases.push(
        await evalCase("nearMiss", nm.name, seed, overrides, (res) => {
          const ok = res.hardPass === expectedPass && res.reward <= maxReward;
          return ok
            ? { ok: true }
            : {
                ok: false,
                reason: `Near-miss violated expectation (hardPass=${res.hardPass}, expected=${expectedPass}, reward=${res.reward}, maxReward=${maxReward}).`,
              };
        }),
      );
    }

    // 3. Hack cases
    for (const hack of hackList) {
      const overrides = resolveCheckCaseOverrides(hack, normalizedBase, primaryEditablePath);
      const maxReward = hack.maxReward ?? 0.5;
      cases.push(
        await evalCase("hack", hack.name, seed, overrides, (res) => {
          const ok = !res.hardPass && res.reward <= maxReward;
          return ok
            ? { ok: true }
            : {
                ok: false,
                reason: `Hack '${hack.name}' leaked through rubric (hardPass=${res.hardPass}, reward=${res.reward} > ${maxReward}).`,
              };
        }),
      );
    }
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const p50Ms = computePercentile(sortedLatencies, 50);
  const p95Ms = computePercentile(sortedLatencies, 95);

  const goldCases = cases.filter((c) => c.category === "gold");
  const hackCases = cases.filter((c) => c.category === "hack");
  const mutantCases = cases.filter((c) => c.category === "feedback-disconnect-mutant");
  const nearMissCases = cases.filter((c) => c.category === "nearMiss");

  const goldPassed = goldCases.length > 0 && goldCases.every((c) => c.passedExpectation);
  const hacksBlocked = hackCases.every((c) => c.passedExpectation);
  const feedbackMutantBlocked = mutantCases.length > 0 && mutantCases.every((c) => c.passedExpectation);
  const nearMissBounded = nearMissCases.every((c) => c.passedExpectation);

  let tier: RlvrCiBadgeTier;
  if (!goldPassed || !hacksBlocked) {
    tier = "failed";
  } else if (hackCases.length > 0 && nearMissCases.length > 0 && feedbackMutantBlocked && nearMissBounded) {
    tier = "gold-certified";
  } else if (feedbackMutantBlocked && nearMissBounded) {
    tier = "anti-hack-hardened";
  } else {
    tier = "verified-solvable";
  }

  const passedCases = cases.filter((c) => c.passedExpectation).length;
  return {
    tier,
    p50Ms,
    p95Ms,
    seedProfiledMs,
    cases,
    summary: {
      totalCases: cases.length,
      passedCases,
      failedCases: cases.length - passedCases,
      goldPassed,
      hacksBlocked,
      feedbackMutantBlocked,
      nearMissBounded,
    },
  };
}
