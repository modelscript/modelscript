// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Pure, Express/SQLite-independent RLVR Verifiers & Sanitizers.
 *
 * Provides deterministic server-side gate execution (`createServerRlvrGateExecutor`),
 * Buck converter closed-loop STL simulation (`simulateBuckStl`), config-driven anti-hack
 * checks (`checkConfigAntiHackRules`), manifest normalization, and defense-in-depth
 * public payload/diagnostic/error redaction helpers.
 */

import {
  createDefaultRlvrGateExecutor,
  type RlvrDiagnostic,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
} from "@modelscript/ml";
import {
  MANIFEST_FILENAME,
  StlMonitor,
  type ModelScriptManifest,
  type RlvrEpisodeSpec,
  type RlvrGateSpec,
  type RlvrManifestSection,
  type RlvrModality,
  type RlvrProceduralParamSpec,
  type RlvrProceduralSpec,
  type RlvrRubricSpec,
  type RlvrSandboxSpec,
  type RlvrWorkspaceLayout,
} from "@modelscript/runtime";
import { parseSpaceAnchorManifest, runMujocoRollout, type MujocoDomainRandomization } from "@modelscript/simulate";

const FORBIDDEN_PUBLIC_KEYS = new Set(["rubric", "checks", "hiddenParams", "hiddenFiles", "hidden"]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/**
 * Defense-in-depth recursive sanitizer for public RLVR payloads.
 * Strips forbidden keys (`rubric`, `checks`, `hiddenParams`, `hiddenFiles`, `hidden`)
 * and removes any `harness/` references.
 */
export function sanitizePublicValue<T>(value: T): T {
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

export function sanitizeDiagnosticsForPublic(diags: RlvrDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    ...(d.file && !/(?:^|\/)harness\//i.test(d.file) ? { file: d.file } : {}),
    ...(d.line !== undefined ? { line: d.line } : {}),
    message: d.message.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>"),
  }));
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\bharness\/[^\s'"`)]+/gi, "<sealed-harness>");
}

// ── Manifest normalization & deterministic gate execution ──

export function normalizeProceduralSpec(rawProc: unknown): RlvrProceduralSpec | undefined {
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

export function normalizeRubricSpec(rawRubric: unknown): RlvrRubricSpec | undefined {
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

export function normalizeRlvrManifestForEval(parsed: ModelScriptManifest): ModelScriptManifest {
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

export function stripComments(source: string): string {
  return source.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

export function extractEquationSection(source: string): string {
  const cleaned = stripComments(source);
  const match = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(cleaned);
  return match?.[1] ?? "";
}

export function checkConfigAntiHackRules(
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

export function extractNumericParam(source: string, name: string, fallback: number): number {
  const re = new RegExp(`\\bparameter\\s+Real\\s+${name}\\s*=\\s*([+-]?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)`, "i");
  const m = re.exec(stripComments(source));
  if (!m?.[1]) return fallback;
  const val = Number(m[1]);
  return Number.isFinite(val) ? val : fallback;
}

export interface BuckStlSpec {
  maxOvershootFrac: number;
  maxUndershootFrac: number;
  settlingWindowSec: number;
  settlingBandFrac: number;
  dutyMin: number;
  dutyMax: number;
}

export function parseBuckStlSpec(raw: unknown): BuckStlSpec | null {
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

export function simulateBuckStl(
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

export interface ModelicaOdeMetrics {
  finalValues: Record<string, number>;
  peakValues: Record<string, number>;
  steps: number;
  stopTime: number;
  dt: number;
  solver: "rk4-ode-verifier";
}

export interface ModelicaOdeSimResult {
  passed: boolean;
  score: number;
  metrics: ModelicaOdeMetrics;
  time: number[];
  signals: Record<string, number[]>;
  diagnostics: RlvrDiagnostic[];
  stlRobustness?: number | undefined;
}

type OdeEnv = Record<string, number>;
type OdeEvalFn = (env: OdeEnv) => number;

interface OdeTok {
  kind: "num" | "id" | "op" | "paren" | "comma";
  val: string;
}

function tokenizeOdeExpr(input: string): OdeTok[] | null {
  const toks: OdeTok[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      toks.push({ kind: "paren", val: ch });
      i++;
      continue;
    }
    if (ch === ",") {
      toks.push({ kind: "comma", val: "," });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(input[i + 1]!))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!m) return null;
      toks.push({ kind: "num", val: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_]\w*/.exec(input.slice(i));
      if (!m) return null;
      toks.push({ kind: "id", val: m[0] });
      i += m[0].length;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === ">=" || two === "<=" || two === "==" || two === "<>" || two === "!=") {
      toks.push({ kind: "op", val: two });
      i += 2;
      continue;
    }
    if ("+-*/^><".includes(ch)) {
      toks.push({ kind: "op", val: ch });
      i++;
      continue;
    }
    return null;
  }
  return toks;
}

const ODE_BUILTINS: Record<string, (...args: number[]) => number> = {
  sin: (x = 0) => Math.sin(x),
  cos: (x = 0) => Math.cos(x),
  tan: (x = 0) => Math.tan(x),
  exp: (x = 0) => Math.exp(x),
  log: (x = 0) => Math.log(x),
  sqrt: (x = 0) => Math.sqrt(x),
  abs: (x = 0) => Math.abs(x),
  tanh: (x = 0) => Math.tanh(x),
  min: (a = 0, b = 0) => Math.min(a, b),
  max: (a = 0, b = 0) => Math.max(a, b),
};

function compileOdeExpression(rawExpr: string): OdeEvalFn | null {
  const normalized = rawExpr.replace(/\bder\s*\(\s*([A-Za-z_]\w*)\s*\)/g, "__der__$1").trim();
  if (!normalized) return null;
  const toks = tokenizeOdeExpr(normalized);
  if (!toks || toks.length === 0) return null;

  let pos = 0;
  const peek = (): OdeTok | undefined => toks[pos];
  const consume = (): OdeTok | undefined => toks[pos++];

  const parseIfOrOr = (): OdeEvalFn | null => {
    const t = peek();
    if (t?.kind === "id" && t.val === "if") {
      consume();
      const cond = parseOr();
      const thenTok = consume();
      if (!cond || thenTok?.kind !== "id" || thenTok.val !== "then") return null;
      const tBranch = parseIfOrOr();
      const elseTok = consume();
      if (!tBranch || elseTok?.kind !== "id" || elseTok.val !== "else") return null;
      const fBranch = parseIfOrOr();
      if (!fBranch) return null;
      return (env) => (cond(env) !== 0 ? tBranch(env) : fBranch(env));
    }
    return parseOr();
  };

  const parseOr = (): OdeEvalFn | null => {
    let left: OdeEvalFn | null = parseAnd();
    if (!left) return null;
    while (peek()?.kind === "id" && peek()!.val === "or") {
      consume();
      const right = parseAnd();
      if (!right) return null;
      const l: OdeEvalFn = left;
      left = (env: OdeEnv): number => (l(env) !== 0 || right(env) !== 0 ? 1 : 0);
    }
    return left;
  };

  const parseAnd = (): OdeEvalFn | null => {
    let left: OdeEvalFn | null = parseNot();
    if (!left) return null;
    while (peek()?.kind === "id" && peek()!.val === "and") {
      consume();
      const right = parseNot();
      if (!right) return null;
      const l: OdeEvalFn = left;
      left = (env: OdeEnv): number => (l(env) !== 0 && right(env) !== 0 ? 1 : 0);
    }
    return left;
  };

  const parseNot = (): OdeEvalFn | null => {
    if (peek()?.kind === "id" && peek()!.val === "not") {
      consume();
      const inner = parseNot();
      if (!inner) return null;
      return (env) => (inner(env) === 0 ? 1 : 0);
    }
    return parseCmp();
  };

  const parseCmp = (): OdeEvalFn | null => {
    const left = parseAdd();
    if (!left) return null;
    const t = peek();
    if (
      t?.kind === "op" &&
      (t.val === ">=" ||
        t.val === "<=" ||
        t.val === ">" ||
        t.val === "<" ||
        t.val === "==" ||
        t.val === "<>" ||
        t.val === "!=")
    ) {
      consume();
      const right = parseAdd();
      if (!right) return null;
      const op = t.val;
      return (env) => {
        const a = left(env);
        const b = right(env);
        if (op === ">=") return a >= b ? 1 : 0;
        if (op === "<=") return a <= b ? 1 : 0;
        if (op === ">") return a > b ? 1 : 0;
        if (op === "<") return a < b ? 1 : 0;
        if (op === "==") return a === b ? 1 : 0;
        return a !== b ? 1 : 0;
      };
    }
    return left;
  };

  const parseAdd = (): OdeEvalFn | null => {
    let left: OdeEvalFn | null = parseMul();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()!.val === "+" || peek()!.val === "-")) {
      const op = consume()!.val;
      const right = parseMul();
      if (!right) return null;
      const l: OdeEvalFn = left;
      left = op === "+" ? (env: OdeEnv): number => l(env) + right(env) : (env: OdeEnv): number => l(env) - right(env);
    }
    return left;
  };

  const parseMul = (): OdeEvalFn | null => {
    let left: OdeEvalFn | null = parsePow();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()!.val === "*" || peek()!.val === "/")) {
      const op = consume()!.val;
      const right = parsePow();
      if (!right) return null;
      const l: OdeEvalFn = left;
      left = op === "*" ? (env: OdeEnv): number => l(env) * right(env) : (env: OdeEnv): number => l(env) / right(env);
    }
    return left;
  };

  const parsePow = (): OdeEvalFn | null => {
    const base = parseUnary();
    if (!base) return null;
    if (peek()?.kind === "op" && peek()!.val === "^") {
      consume();
      const exp = parsePow();
      if (!exp) return null;
      return (env) => Math.pow(base(env), exp(env));
    }
    return base;
  };

  const parseUnary = (): OdeEvalFn | null => {
    if (peek()?.kind === "op" && (peek()!.val === "+" || peek()!.val === "-")) {
      const op = consume()!.val;
      const inner = parseUnary();
      if (!inner) return null;
      return op === "-" ? (env) => -inner(env) : inner;
    }
    return parsePrimary();
  };

  const parsePrimary = (): OdeEvalFn | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "num") {
      consume();
      const n = Number(t.val);
      return () => n;
    }
    if (t.kind === "paren" && t.val === "(") {
      consume();
      const inner = parseIfOrOr();
      const close = consume();
      if (!inner || close?.kind !== "paren" || close.val !== ")") return null;
      return inner;
    }
    if (t.kind === "id") {
      consume();
      const name = t.val;
      if (peek()?.kind === "paren" && peek()!.val === "(") {
        consume();
        const args: OdeEvalFn[] = [];
        if (!(peek()?.kind === "paren" && peek()!.val === ")")) {
          while (true) {
            const arg = parseIfOrOr();
            if (!arg) return null;
            args.push(arg);
            if (peek()?.kind === "comma") {
              consume();
              continue;
            }
            break;
          }
        }
        const close = consume();
        if (close?.kind !== "paren" || close.val !== ")") return null;
        const fn = ODE_BUILTINS[name];
        if (!fn) return null;
        return (env) => fn(...args.map((a) => a(env)));
      }
      if (name === "pi") return () => Math.PI;
      if (name === "e") return (env) => (Object.prototype.hasOwnProperty.call(env, "e") ? env["e"]! : Math.E);
      if (name === "true") return () => 1;
      if (name === "false") return () => 0;
      return (env) => (Object.prototype.hasOwnProperty.call(env, name) ? env[name]! : Number.NaN);
    }
    return null;
  };

  const root = parseIfOrOr();
  if (!root || pos !== toks.length) return null;
  return root;
}

function stripAnnotationsAndStrings(source: string): string {
  const noComments = stripComments(source);
  let out = "";
  let i = 0;
  const n = noComments.length;
  while (i < n) {
    const ch = noComments[i]!;
    if (ch === '"') {
      i++;
      while (i < n) {
        if (noComments[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (noComments[i - 1] === '"') break;
      }
      out += " ";
      continue;
    }
    if (
      (i === 0 || !/[A-Za-z0-9_]/.test(noComments[i - 1]!)) &&
      noComments.startsWith("annotation", i) &&
      (i + 10 >= n || !/[A-Za-z0-9_]/.test(noComments[i + 10]!))
    ) {
      let j = i + 10;
      while (j < n && /\s/.test(noComments[j]!)) j++;
      if (j < n && noComments[j] === "(") {
        let depth = 1;
        j++;
        while (j < n && depth > 0) {
          if (noComments[j] === "(") depth++;
          else if (noComments[j] === ")") depth--;
          j++;
        }
        out += " ";
        i = j;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

interface ParsedModelicaOdeSystem {
  params: Record<string, number>;
  stateVars: string[];
  initialStates: Record<string, number>;
  algEqs: Array<{ name: string; evalRhs: OdeEvalFn }>;
  odeEqs: Array<{ stateVar: string; evalLhs: OdeEvalFn; evalRhs: OdeEvalFn }>;
  parseError?: string | undefined;
}

function extractModelicaOdeSystem(
  source: string,
  baseParams: Record<string, number | string | boolean>,
  explicitOverrides?: Record<string, number>,
): ParsedModelicaOdeSystem | null {
  const clean = stripAnnotationsAndStrings(source);

  // Quick pre-check: must have `equation` section and at least one `der(...)`
  if (!/\bequation\b/i.test(clean) || !/\bder\s*\(/i.test(clean)) {
    return null;
  }

  const sectionRe = /\b(initial\s+equation|initial\s+algorithm|equation|algorithm)\b/gi;
  const markers: Array<{ kind: string; index: number; end: number }> = [];
  let sm: RegExpExecArray | null;
  while ((sm = sectionRe.exec(clean)) !== null) {
    markers.push({
      kind: sm[1]!.toLowerCase().replace(/\s+/g, " "),
      index: sm.index,
      end: sm.index + sm[0].length,
    });
  }
  if (markers.length === 0) return null;

  const declText = clean.slice(0, markers[0]!.index);
  const eqBodies: string[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    if (cur.kind !== "equation") continue;
    const bodyEnd = i + 1 < markers.length ? markers[i + 1]!.index : clean.length;
    eqBodies.push(clean.slice(cur.end, bodyEnd));
  }
  if (eqBodies.length === 0) return null;

  const params: Record<string, number> = {};
  for (const [k, v] of Object.entries(baseParams)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      params[k] = v;
    }
  }

  const declaredVars = new Map<string, { start: number; binding?: OdeEvalFn | undefined }>();

  for (const rawStmt of declText.split(";")) {
    const stmt = rawStmt
      .trim()
      .replace(/^(?:partial\s+)?(?:model|block|class|connector|package|record|function|type)\s+[A-Za-z_]\w*\s+/i, "")
      .replace(/^(?:public|protected)\s+/i, "")
      .trim();
    if (!stmt) continue;

    const paramMatch =
      /^(?:final\s+)?(?:parameter|constant)\s+Real\s+([A-Za-z_]\w*)(?:\s*\([^)]*\))?\s*=\s*([\s\S]+)$/.exec(stmt);
    if (paramMatch?.[1] && paramMatch[2]) {
      const pName = paramMatch[1];
      const pEval = compileOdeExpression(paramMatch[2]);
      if (pEval) {
        const val = pEval(params);
        if (Number.isFinite(val)) {
          params[pName] = val;
        }
      }
      continue;
    }

    const varMatch =
      /^(?:(?:flow|stream|discrete|output|input)\s+)*Real\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?(?:\s*=\s*([\s\S]+))?$/.exec(
        stmt,
      );
    if (varMatch?.[1]) {
      const vName = varMatch[1];
      const mods = varMatch[2] ?? "";
      let startVal = 0.0;
      const startMatch = /\bstart\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(mods);
      if (startMatch?.[1]) {
        const parsedStart = Number(startMatch[1]);
        if (Number.isFinite(parsedStart)) startVal = parsedStart;
      }
      const binding = varMatch[3] ? (compileOdeExpression(varMatch[3]) ?? undefined) : undefined;
      if (binding && startMatch === null) {
        const initVal = binding(params);
        if (Number.isFinite(initVal)) startVal = initVal;
      }
      declaredVars.set(vName, { start: startVal, binding });
    }
  }

  if (explicitOverrides) {
    for (const [k, v] of Object.entries(explicitOverrides)) {
      if (Number.isFinite(v)) params[k] = v;
    }
  }

  const stateSet = new Set<string>();
  const odeEqs: Array<{ stateVar: string; evalLhs: OdeEvalFn; evalRhs: OdeEvalFn }> = [];
  const algEqs: Array<{ name: string; evalRhs: OdeEvalFn }> = [];
  const algDefinedNames = new Set<string>();

  for (const eqBody of eqBodies) {
    for (const rawEq of eqBody.split(";")) {
      const eq = rawEq.trim();
      if (!eq || /^end\s+[A-Za-z_]\w*$/i.test(eq)) continue;
      if (/^(?:connect|assert|terminate|reinit)\s*\(/i.test(eq)) continue;
      const eqIdx = eq.indexOf("=");
      if (eqIdx <= 0) continue;
      const lhs = eq.slice(0, eqIdx).trim();
      const rhs = eq.slice(eqIdx + 1).trim();

      const derMatches = Array.from(eq.matchAll(/\bder\s*\(\s*([A-Za-z_]\w*)\s*\)/g)).map((m) => m[1]!);
      const uniqueDers = Array.from(new Set(derMatches));

      if (uniqueDers.length === 1) {
        const stateVar = uniqueDers[0]!;
        const evalLhs = compileOdeExpression(lhs);
        const evalRhs = compileOdeExpression(rhs);
        if (!evalLhs || !evalRhs) {
          return {
            params,
            stateVars: [],
            initialStates: {},
            algEqs: [],
            odeEqs: [],
            parseError: `Unable to compile ODE equation '${eq}'.`,
          };
        }
        stateSet.add(stateVar);
        odeEqs.push({ stateVar, evalLhs, evalRhs });
      } else if (uniqueDers.length === 0 && /^[A-Za-z_]\w*$/.test(lhs)) {
        const evalRhs = compileOdeExpression(rhs);
        if (evalRhs) {
          algEqs.push({ name: lhs, evalRhs });
          algDefinedNames.add(lhs);
        }
      }
    }
  }

  if (odeEqs.length === 0) return null;

  // Include declaration-level bindings for variables not defined in the equation section
  for (const [vName, info] of declaredVars.entries()) {
    if (!stateSet.has(vName) && !algDefinedNames.has(vName) && info.binding) {
      algEqs.push({ name: vName, evalRhs: info.binding });
      algDefinedNames.add(vName);
    }
  }

  const stateVars = Array.from(stateSet);
  const initialStates: Record<string, number> = {};
  for (const s of stateVars) {
    initialStates[s] = declaredVars.get(s)?.start ?? 0.0;
  }

  return { params, stateVars, initialStates, algEqs, odeEqs };
}

function evaluateOdeChecks(
  gate: RlvrGateSpec,
  ctx: RlvrGateExecutionContext,
  time: number[],
  signals: Record<string, number[]>,
  finalValues: Record<string, number>,
  peakValues: Record<string, number>,
  targetFile: string,
): { passed: boolean; score: number; diagnostics: RlvrDiagnostic[]; stlRobustness?: number | undefined } {
  const diagnostics: RlvrDiagnostic[] = [];
  let minMargin = Infinity;
  let checkedAny = false;
  let stlRobustness: number | undefined;

  if (gate.stlFormula) {
    checkedAny = true;
    const floatSignals: Record<string, Float64Array> = {};
    for (const [k, arr] of Object.entries(signals)) {
      floatSignals[k] = Float64Array.from(arr);
    }
    const stl = StlMonitor.evaluate(gate.stlFormula, {
      time: Float64Array.from(time),
      signals: floatSignals,
    });
    stlRobustness = stl.robustness;
    minMargin = Math.min(minMargin, stl.robustness);
    if (!stl.isSatisfied) {
      diagnostics.push({
        code: "RLVR_STL_VIOLATION",
        severity: "error",
        file: targetFile,
        message: stl.diagnosticExplanation ?? `STL specification violated (robustness=${stl.robustness.toFixed(5)}).`,
      });
    }
  }

  const cfg = gate.config ?? {};
  const rlvrRecord = ctx.manifest.rlvr as unknown as Record<string, unknown> | undefined;
  const checksObj = isRecord(rlvrRecord?.["checks"]) ? (rlvrRecord["checks"] as Record<string, unknown>) : undefined;

  // Target check on single signal (`signal`, `target`, `steadyStateTol` / `tol`)
  const singleSignal = typeof cfg["signal"] === "string" ? cfg["signal"] : undefined;
  const singleTarget = typeof cfg["target"] === "number" ? cfg["target"] : undefined;
  if (singleSignal && singleTarget !== undefined) {
    checkedAny = true;
    const tol =
      typeof cfg["steadyStateTol"] === "number"
        ? cfg["steadyStateTol"]
        : typeof cfg["tol"] === "number"
          ? cfg["tol"]
          : Math.max(0.05 * Math.abs(singleTarget), 0.1);
    const actual = finalValues[singleSignal];
    if (actual === undefined || !Number.isFinite(actual)) {
      minMargin = -1;
      diagnostics.push({
        code: "RLVR_ODE_TARGET_MISMATCH",
        severity: "error",
        file: targetFile,
        message: `Signal '${singleSignal}' missing or non-finite in simulation output.`,
      });
    } else {
      const err = Math.abs(actual - singleTarget);
      minMargin = Math.min(minMargin, tol - err);
      if (err > tol) {
        diagnostics.push({
          code: "RLVR_ODE_TARGET_MISMATCH",
          severity: "error",
          file: targetFile,
          message: `Final value of '${singleSignal}' (${actual.toFixed(4)}) deviates from target ${singleTarget} by ${err.toFixed(4)} > tol=${tol}.`,
        });
      }
    }
  }

  // Multi-signal targets in `gate.config.targets` or `manifest.rlvr.checks.targets`
  const rawTargets = isRecord(cfg["targets"])
    ? cfg["targets"]
    : isRecord(cfg["targetValues"])
      ? cfg["targetValues"]
      : isRecord(checksObj?.["targets"])
        ? (checksObj["targets"] as Record<string, unknown>)
        : undefined;

  if (rawTargets) {
    for (const [sigName, spec] of Object.entries(rawTargets)) {
      checkedAny = true;
      const actual = finalValues[sigName];
      if (actual === undefined || !Number.isFinite(actual)) {
        minMargin = -1;
        diagnostics.push({
          code: "RLVR_ODE_TARGET_MISMATCH",
          severity: "error",
          file: targetFile,
          message: `Target signal '${sigName}' missing or non-finite.`,
        });
        continue;
      }
      if (typeof spec === "number") {
        const tol = Math.max(0.05 * Math.abs(spec), 0.1);
        const err = Math.abs(actual - spec);
        minMargin = Math.min(minMargin, tol - err);
        if (err > tol) {
          diagnostics.push({
            code: "RLVR_ODE_TARGET_MISMATCH",
            severity: "error",
            file: targetFile,
            message: `Final '${sigName}'=${actual.toFixed(4)} outside target ${spec} ± ${tol}.`,
          });
        }
      } else if (isRecord(spec)) {
        if (typeof spec["target"] === "number") {
          const tol = typeof spec["tol"] === "number" ? spec["tol"] : Math.max(0.05 * Math.abs(spec["target"]), 0.1);
          const err = Math.abs(actual - spec["target"]);
          minMargin = Math.min(minMargin, tol - err);
          if (err > tol) {
            diagnostics.push({
              code: "RLVR_ODE_TARGET_MISMATCH",
              severity: "error",
              file: targetFile,
              message: `Final '${sigName}'=${actual.toFixed(4)} outside target ${spec["target"]} ± ${tol}.`,
            });
          }
        }
        if (typeof spec["min"] === "number" && actual < spec["min"]) {
          minMargin = Math.min(minMargin, actual - spec["min"]);
          diagnostics.push({
            code: "RLVR_ODE_BOUND_VIOLATION",
            severity: "error",
            file: targetFile,
            message: `Final '${sigName}'=${actual.toFixed(4)} < min=${spec["min"]}.`,
          });
        }
        if (typeof spec["max"] === "number" && actual > spec["max"]) {
          minMargin = Math.min(minMargin, spec["max"] - actual);
          diagnostics.push({
            code: "RLVR_ODE_BOUND_VIOLATION",
            severity: "error",
            file: targetFile,
            message: `Final '${sigName}'=${actual.toFixed(4)} > max=${spec["max"]}.`,
          });
        }
      }
    }
  }

  // Trajectory-wide bounds in `gate.config.bounds` or `checks.targetBounds`
  const rawBounds = isRecord(cfg["bounds"])
    ? cfg["bounds"]
    : isRecord(checksObj?.["targetBounds"])
      ? (checksObj["targetBounds"] as Record<string, unknown>)
      : undefined;
  if (rawBounds) {
    for (const [sigName, bSpec] of Object.entries(rawBounds)) {
      if (!isRecord(bSpec)) continue;
      checkedAny = true;
      const arr = signals[sigName];
      if (!arr || arr.length === 0) {
        minMargin = -1;
        diagnostics.push({
          code: "RLVR_ODE_BOUND_VIOLATION",
          severity: "error",
          file: targetFile,
          message: `Bounded signal '${sigName}' missing from simulation trace.`,
        });
        continue;
      }
      let sigMin = Infinity;
      let sigMax = -Infinity;
      for (const v of arr) {
        if (v < sigMin) sigMin = v;
        if (v > sigMax) sigMax = v;
      }
      if (typeof bSpec["min"] === "number" && sigMin < bSpec["min"]) {
        minMargin = Math.min(minMargin, sigMin - bSpec["min"]);
        diagnostics.push({
          code: "RLVR_ODE_BOUND_VIOLATION",
          severity: "error",
          file: targetFile,
          message: `Signal '${sigName}' dipped to ${sigMin.toFixed(4)} < min=${bSpec["min"]}.`,
        });
      }
      if (typeof bSpec["max"] === "number" && sigMax > bSpec["max"]) {
        minMargin = Math.min(minMargin, bSpec["max"] - sigMax);
        diagnostics.push({
          code: "RLVR_ODE_BOUND_VIOLATION",
          severity: "error",
          file: targetFile,
          message: `Signal '${sigName}' peaked at ${sigMax.toFixed(4)} > max=${bSpec["max"]}.`,
        });
      }
    }
  }

  // Optional steady-state convergence check
  if (cfg["requireSteadyState"] === true || checksObj?.["requireSteadyState"] === true) {
    checkedAny = true;
    const ssTol = typeof cfg["steadyStateTol"] === "number" ? cfg["steadyStateTol"] : 0.05;
    for (const [sigName, arr] of Object.entries(signals)) {
      if (arr.length < 10) continue;
      const tailStart = Math.floor(arr.length * 0.9);
      let tMin = Infinity;
      let tMax = -Infinity;
      for (let i = tailStart; i < arr.length; i++) {
        const v = arr[i]!;
        if (v < tMin) tMin = v;
        if (v > tMax) tMax = v;
      }
      const drift = tMax - tMin;
      const peakScale = Math.max(1.0, Math.abs(peakValues[sigName] ?? 1.0));
      if (drift > ssTol * peakScale) {
        minMargin = Math.min(minMargin, ssTol * peakScale - drift);
        diagnostics.push({
          code: "RLVR_ODE_NOT_SETTLED",
          severity: "error",
          file: targetFile,
          message: `Signal '${sigName}' did not reach steady state (tail drift=${drift.toFixed(4)}).`,
        });
      }
    }
  }

  const passed = diagnostics.filter((d) => d.severity === "error").length === 0;
  const score = passed
    ? 1.0
    : checkedAny && Number.isFinite(minMargin) && minMargin < 0
      ? Number(Math.max(0, 1 / (1 + Math.abs(minMargin))).toFixed(6))
      : 0.0;

  return {
    passed,
    score,
    diagnostics,
    ...(stlRobustness !== undefined ? { stlRobustness } : {}),
  };
}

export function simulateModelicaOdeSystem(
  source: string,
  gate: RlvrGateSpec,
  ctx: RlvrGateExecutionContext,
  targetFile: string,
  explicitOverrides?: Record<string, number>,
): ModelicaOdeSimResult | null {
  const sys = extractModelicaOdeSystem(source, ctx.params.all, explicitOverrides);
  if (!sys) return null;

  const cfg = gate.config ?? {};
  const rlvrAny = ctx.manifest.rlvr as unknown as Record<string, unknown> | undefined;
  const simMeta = isRecord(rlvrAny?.["simulation"]) ? (rlvrAny["simulation"] as Record<string, unknown>) : undefined;

  const rawStop =
    typeof cfg["stopTime"] === "number"
      ? cfg["stopTime"]
      : typeof cfg["horizonSec"] === "number"
        ? cfg["horizonSec"]
        : typeof simMeta?.["stopTime"] === "number"
          ? simMeta["stopTime"]
          : 5.0;
  const stopTime = Math.min(1000, Math.max(0.01, rawStop));

  const rawDt =
    typeof cfg["dt"] === "number" ? cfg["dt"] : typeof simMeta?.["step"] === "number" ? simMeta["step"] : 0.01;
  const steps = Math.min(50_000, Math.max(10, Math.round(stopTime / Math.max(rawDt, 1e-6))));
  const h = stopTime / steps;
  const maxMag = typeof cfg["maxMagnitude"] === "number" ? cfg["maxMagnitude"] : 1e9;

  if (sys.parseError) {
    return {
      passed: false,
      score: 0.0,
      metrics: {
        finalValues: {},
        peakValues: {},
        steps: 0,
        stopTime,
        dt: h,
        solver: "rk4-ode-verifier",
      },
      time: [],
      signals: {},
      diagnostics: [
        {
          code: "RLVR_ODE_PARSE_ERROR",
          severity: "error",
          file: targetFile,
          message: sys.parseError,
        },
      ],
    };
  }

  const states: Record<string, number> = { ...sys.initialStates };
  const timeArr: number[] = [];
  const signals: Record<string, number[]> = {};
  const peakValues: Record<string, number> = {};
  const finalValues: Record<string, number> = {};

  for (const s of sys.stateVars) {
    signals[s] = [];
    peakValues[s] = -Infinity;
  }
  for (const a of sys.algEqs) {
    if (!signals[a.name]) {
      signals[a.name] = [];
      peakValues[a.name] = -Infinity;
    }
  }

  const evalStage = (
    t: number,
    y: Record<string, number>,
  ): { ok: boolean; env: OdeEnv; derivs: Record<string, number>; reason?: string } => {
    const env: OdeEnv = { ...sys.params, time: t, ...y };
    // Resolve algebraic variables iteratively (up to algEqs.length passes for dependency chains)
    const maxPasses = Math.max(1, sys.algEqs.length);
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const a of sys.algEqs) {
        const val = a.evalRhs(env);
        if (env[a.name] !== val) {
          env[a.name] = val;
          changed = true;
        }
      }
      if (!changed) break;
    }

    for (const s of sys.stateVars) {
      const val = env[s];
      if (val === undefined || !Number.isFinite(val) || Math.abs(val) > maxMag) {
        return {
          ok: false,
          env,
          derivs: {},
          reason: `State '${s}' became non-finite or unbounded (${String(val)}) at t=${t.toFixed(4)}s.`,
        };
      }
    }
    for (const a of sys.algEqs) {
      const val = env[a.name];
      if (val === undefined || !Number.isFinite(val) || Math.abs(val) > maxMag) {
        return {
          ok: false,
          env,
          derivs: {},
          reason: `Algebraic variable '${a.name}' became non-finite or unbounded (${String(val)}) at t=${t.toFixed(4)}s.`,
        };
      }
    }

    const derivs: Record<string, number> = {};
    for (const ode of sys.odeEqs) {
      const derKey = `__der__${ode.stateVar}`;
      env[derKey] = 0.0;
      const f0 = ode.evalLhs(env) - ode.evalRhs(env);
      env[derKey] = 1.0;
      const f1 = ode.evalLhs(env) - ode.evalRhs(env);
      Reflect.deleteProperty(env, derKey);

      const coeff = f1 - f0;
      if (!Number.isFinite(f0) || !Number.isFinite(coeff) || Math.abs(coeff) < 1e-18) {
        return {
          ok: false,
          env,
          derivs: {},
          reason: `Singular or non-finite derivative for '${ode.stateVar}' at t=${t.toFixed(4)}s.`,
        };
      }
      const dxdt = -f0 / coeff;
      if (!Number.isFinite(dxdt)) {
        return {
          ok: false,
          env,
          derivs: {},
          reason: `Non-finite derivative d(${ode.stateVar})/dt=${String(dxdt)} at t=${t.toFixed(4)}s.`,
        };
      }
      derivs[ode.stateVar] = dxdt;
    }

    return { ok: true, env, derivs };
  };

  for (let i = 0; i <= steps; i++) {
    const t = i * h;
    const stage1 = evalStage(t, states);
    if (!stage1.ok) {
      return {
        passed: false,
        score: 0.0,
        metrics: {
          finalValues,
          peakValues,
          steps: i,
          stopTime,
          dt: h,
          solver: "rk4-ode-verifier",
        },
        time: timeArr,
        signals,
        diagnostics: [
          {
            code: "RLVR_ODE_DIVERGENCE",
            severity: "error",
            file: targetFile,
            message: stage1.reason ?? `ODE integration diverged at step ${i}.`,
          },
        ],
      };
    }

    timeArr.push(Number(t.toFixed(6)));
    for (const k of Object.keys(signals)) {
      const v = stage1.env[k]!;
      signals[k]!.push(v);
      if (v > peakValues[k]!) peakValues[k] = v;
      finalValues[k] = Number(v.toFixed(6));
    }

    if (i === steps) break;

    const k1 = stage1.derivs;
    const y2: Record<string, number> = {};
    for (const s of sys.stateVars) y2[s] = states[s]! + 0.5 * h * k1[s]!;
    const stage2 = evalStage(t + 0.5 * h, y2);
    if (!stage2.ok) {
      return {
        passed: false,
        score: 0.0,
        metrics: { finalValues, peakValues, steps: i, stopTime, dt: h, solver: "rk4-ode-verifier" },
        time: timeArr,
        signals,
        diagnostics: [
          {
            code: "RLVR_ODE_DIVERGENCE",
            severity: "error",
            file: targetFile,
            message: stage2.reason ?? "ODE diverged at RK4 stage 2.",
          },
        ],
      };
    }

    const k2 = stage2.derivs;
    const y3: Record<string, number> = {};
    for (const s of sys.stateVars) y3[s] = states[s]! + 0.5 * h * k2[s]!;
    const stage3 = evalStage(t + 0.5 * h, y3);
    if (!stage3.ok) {
      return {
        passed: false,
        score: 0.0,
        metrics: { finalValues, peakValues, steps: i, stopTime, dt: h, solver: "rk4-ode-verifier" },
        time: timeArr,
        signals,
        diagnostics: [
          {
            code: "RLVR_ODE_DIVERGENCE",
            severity: "error",
            file: targetFile,
            message: stage3.reason ?? "ODE diverged at RK4 stage 3.",
          },
        ],
      };
    }

    const k3 = stage3.derivs;
    const y4: Record<string, number> = {};
    for (const s of sys.stateVars) y4[s] = states[s]! + h * k3[s]!;
    const stage4 = evalStage(t + h, y4);
    if (!stage4.ok) {
      return {
        passed: false,
        score: 0.0,
        metrics: { finalValues, peakValues, steps: i, stopTime, dt: h, solver: "rk4-ode-verifier" },
        time: timeArr,
        signals,
        diagnostics: [
          {
            code: "RLVR_ODE_DIVERGENCE",
            severity: "error",
            file: targetFile,
            message: stage4.reason ?? "ODE diverged at RK4 stage 4.",
          },
        ],
      };
    }

    const k4 = stage4.derivs;
    for (const s of sys.stateVars) {
      states[s] = states[s]! + (h / 6.0) * (k1[s]! + 2.0 * k2[s]! + 2.0 * k3[s]! + k4[s]!);
    }
  }

  for (const k of Object.keys(peakValues)) {
    peakValues[k] = Number(peakValues[k]!.toFixed(6));
  }

  const checkRes = evaluateOdeChecks(gate, ctx, timeArr, signals, finalValues, peakValues, targetFile);
  return {
    passed: checkRes.passed,
    score: checkRes.score,
    metrics: {
      finalValues,
      peakValues,
      steps,
      stopTime,
      dt: Number(h.toFixed(6)),
      solver: "rk4-ode-verifier",
    },
    time: timeArr,
    signals,
    diagnostics: checkRes.diagnostics,
    ...(checkRes.stlRobustness !== undefined ? { stlRobustness: checkRes.stlRobustness } : {}),
  };
}

async function executeServerMujocoGate(
  gate: RlvrGateSpec,
  ctx: RlvrGateExecutionContext,
  source: string,
  targetFile: string,
  t0: number,
): Promise<RlvrGateResult> {
  const cfg = (gate.config ?? {}) as Record<string, unknown>;
  const anchorRaw =
    (typeof cfg["spaceAnchorFile"] === "string" ? ctx.workspaceFiles[cfg["spaceAnchorFile"]] : undefined) ??
    ctx.workspaceFiles["harness/space.anchor.json"] ??
    ctx.workspaceFiles["space.anchor.json"];
  const spaceAnchor = anchorRaw ? parseSpaceAnchorManifest(anchorRaw) : undefined;

  const kpMatch = /\bkp\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(source);
  const kdMatch = /\b(?:kv|kd)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(source);
  const parsedKp = kpMatch ? Number.parseFloat(kpMatch[1] ?? kpMatch[2] ?? "") : Number.NaN;
  const parsedKd = kdMatch ? Number.parseFloat(kdMatch[1] ?? kdMatch[2] ?? "") : Number.NaN;

  const kp = typeof cfg["kp"] === "number" ? cfg["kp"] : Number.isFinite(parsedKp) ? parsedKp : 20;
  const kd = typeof cfg["kd"] === "number" ? cfg["kd"] : Number.isFinite(parsedKd) ? parsedKd : 2.0;
  const durationSec = typeof cfg["durationSec"] === "number" ? cfg["durationSec"] : 1.0;
  const dt = typeof cfg["dt"] === "number" ? cfg["dt"] : 0.005;

  const p = ctx.params?.all ?? {};
  const randomization: MujocoDomainRandomization = {
    ...(typeof p["massScale"] === "number" ? { massScale: p["massScale"] } : {}),
    ...(typeof p["frictionScale"] === "number" ? { frictionScale: p["frictionScale"] } : {}),
    ...(typeof p["dampingScale"] === "number" ? { dampingScale: p["dampingScale"] } : {}),
    ...(typeof p["gravityZ"] === "number" ? { gravityZ: p["gravityZ"] } : {}),
    ...(typeof p["pushForceX"] === "number" || typeof p["pushForceY"] === "number"
      ? {
          pushBody: "trunk",
          pushForce: [
            typeof p["pushForceX"] === "number" ? p["pushForceX"] : 0,
            typeof p["pushForceY"] === "number" ? p["pushForceY"] : 0,
            0,
          ],
        }
      : {}),
  };

  const sim = await runMujocoRollout({
    mjcfXml: source,
    spaceAnchor,
    durationSec,
    dt,
    randomization,
    controller: {
      kp,
      kd,
      torqueLimitNm: typeof cfg["torqueLimitNm"] === "number" ? cfg["torqueLimitNm"] : 40,
    },
  });

  const zIdx = sim.states.indexOf("base.z");
  const minZ =
    zIdx >= 0 && sim.y.length > 0
      ? Math.min(...sim.y.map((row) => row[zIdx] ?? sim.finalBasePos[2]))
      : sim.finalBasePos[2];

  const diagnostics: RlvrDiagnostic[] = [];
  const minBaseHeightM = typeof cfg["minBaseHeightM"] === "number" ? cfg["minBaseHeightM"] : undefined;
  const minKeepOutClearanceM =
    typeof cfg["minKeepOutClearanceM"] === "number" ? cfg["minKeepOutClearanceM"] : undefined;
  const maxContactForceN = typeof cfg["maxContactForceN"] === "number" ? cfg["maxContactForceN"] : undefined;
  const maxPeakTorqueNm = typeof cfg["maxPeakTorqueNm"] === "number" ? cfg["maxPeakTorqueNm"] : undefined;

  if (minBaseHeightM !== undefined && minZ < minBaseHeightM) {
    diagnostics.push({
      code: "RLVR_MUJOCO_HEIGHT",
      severity: "error",
      file: targetFile,
      message: `Minimum base.z ${minZ.toFixed(4)}m < required ${minBaseHeightM}m.`,
    });
  }
  if (minKeepOutClearanceM !== undefined && sim.minKeepOutDistanceM < minKeepOutClearanceM) {
    diagnostics.push({
      code: "RLVR_MUJOCO_KEEPOUT",
      severity: "error",
      file: targetFile,
      message: `Minimum keep-out clearance ${sim.minKeepOutDistanceM.toFixed(4)}m < required ${minKeepOutClearanceM}m.`,
    });
  }
  if (maxContactForceN !== undefined && sim.peakContactForceN > maxContactForceN) {
    diagnostics.push({
      code: "RLVR_MUJOCO_CONTACT_FORCE",
      severity: "error",
      file: targetFile,
      message: `Peak contact force ${sim.peakContactForceN.toFixed(1)} N > limit ${maxContactForceN} N.`,
    });
  }
  if (maxPeakTorqueNm !== undefined && sim.peakTorqueNm > maxPeakTorqueNm) {
    diagnostics.push({
      code: "RLVR_MUJOCO_TORQUE",
      severity: "error",
      file: targetFile,
      message: `Peak torque ${sim.peakTorqueNm.toFixed(2)} Nm > limit ${maxPeakTorqueNm} Nm.`,
    });
  }

  const passed = diagnostics.length === 0;
  return {
    gateId: gate.id,
    gate: gate.gate,
    kind: gate.kind,
    passed,
    score: passed ? 1.0 : 0.25,
    weight: gate.weight,
    elapsedMs: Date.now() - t0,
    diagnostics,
    details: {
      backendUsed: sim.backendUsed,
      steps: sim.t.length,
      minBaseHeightM: Number(minZ.toFixed(4)),
      finalBaseZ: Number(sim.finalBasePos[2].toFixed(4)),
      minKeepOutDistanceM: Number(Math.min(999, sim.minKeepOutDistanceM).toFixed(4)),
      peakContactForceN: Number(sim.peakContactForceN.toFixed(4)),
      peakTorqueNm: Number(sim.peakTorqueNm.toFixed(4)),
    },
  };
}

export function createServerRlvrGateExecutor(): RlvrGateExecutor {
  const baseExecutor = createDefaultRlvrGateExecutor();

  return {
    async executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): Promise<RlvrGateResult> {
      const t0 = Date.now();
      const targetFile = gate.targetFile ?? ctx.primaryFile;
      const source = ctx.workspaceFiles[targetFile] ?? ctx.primarySource;
      const effDialect = (gate.dialect ?? ctx.dialect ?? "").toLowerCase();

      if (
        gate.kind === "mujoco_rollout" ||
        gate.kind === "mujoco-rollout" ||
        ((gate.kind === "simulation-stl" || gate.gate === 3) &&
          (effDialect === "mjcf" || effDialect === "mujoco" || targetFile.toLowerCase().endsWith(".mjcf")))
      ) {
        return executeServerMujocoGate(gate, ctx, source, targetFile, t0);
      }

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

      if (gate.kind === "simulation-stl" || gate.gate === 3) {
        const buckStl = gate.config ? parseBuckStlSpec(gate.config["stl"]) : null;
        if (buckStl && gate.config) {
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

        // General-purpose Modelica/ODE RK4 verifier for non-buck Modelica tasks
        const isModelicaTask =
          (gate.dialect ?? ctx.dialect ?? "").toLowerCase() === "modelica" || targetFile.toLowerCase().endsWith(".mo");
        if (isModelicaTask) {
          const odeSim = simulateModelicaOdeSystem(source, gate, ctx, targetFile);
          if (odeSim) {
            return {
              gateId: gate.id,
              gate: gate.gate,
              kind: gate.kind,
              passed: odeSim.passed,
              score: odeSim.score,
              weight: gate.weight,
              elapsedMs: Date.now() - t0,
              diagnostics: odeSim.diagnostics,
              details: {
                ...odeSim.metrics,
                metrics: odeSim.metrics,
                ...(odeSim.stlRobustness !== undefined
                  ? { stlRobustness: odeSim.stlRobustness, rho: odeSim.stlRobustness }
                  : {}),
              },
            };
          }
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

          // Perturbation corner verification for general Modelica ODE tasks
          const isModelicaTask =
            (gate.dialect ?? ctx.dialect ?? "").toLowerCase() === "modelica" ||
            targetFile.toLowerCase().endsWith(".mo");
          const paramNames = asStringArray(gate.config["parameters"]).slice(0, 4);
          if (isModelicaTask && simGate && paramNames.length > 0) {
            const baseParsed = extractModelicaOdeSystem(source, ctx.params.all);
            if (baseParsed) {
              let corners: Array<Record<string, number>> = [{}];
              for (const pName of paramNames) {
                const nominal = baseParsed.params[pName];
                if (typeof nominal !== "number" || !Number.isFinite(nominal)) continue;
                const nextCorners: Array<Record<string, number>> = [];
                for (const c of corners) {
                  nextCorners.push({ ...c, [pName]: nominal * (1 - perturb) });
                  nextCorners.push({ ...c, [pName]: nominal * (1 + perturb) });
                }
                corners = nextCorners;
              }
              if (corners.length > 1) {
                let passedCount = 0;
                for (const cornerOverrides of corners) {
                  const res = simulateModelicaOdeSystem(source, simGate, ctx, targetFile, cornerOverrides);
                  if (res?.passed) passedCount++;
                }
                const passed = passedCount === corners.length;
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
                          message: `ODE corner robustness failed (${passedCount}/${corners.length} corners passed).`,
                        },
                      ],
                  details: {
                    passedCorners: passedCount,
                    totalCorners: corners.length,
                    solver: "rk4-ode-verifier",
                  },
                };
              }
            }
          }
        }
      }

      return baseExecutor.executeGate(gate, ctx);
    },
    ...(baseExecutor.checkDiagnostics ? { checkDiagnostics: baseExecutor.checkDiagnostics } : {}),
    async runPublicSim(ctx, options) {
      const targetFile = options?.path ?? ctx.primaryFile;
      const source = ctx.agentFiles[targetFile] ?? ctx.primarySource;
      if (targetFile.toLowerCase().endsWith(".mo") || ctx.dialect.toLowerCase() === "modelica") {
        const simGate: RlvrGateSpec = {
          id: "public-sim",
          gate: 3,
          kind: "simulation-stl",
          weight: 1,
          config: options?.stopTime !== undefined ? { stopTime: options.stopTime } : undefined,
        };
        const res = simulateModelicaOdeSystem(source, simGate, ctx, targetFile);
        if (res) {
          return {
            ok: res.passed,
            summary: res.passed
              ? `RK4 ODE simulation completed (${res.metrics.steps} steps, t=0..${res.metrics.stopTime}s).`
              : `RK4 ODE simulation failed: ${res.diagnostics.map((d) => d.message).join("; ")}`,
            time: res.time,
            signals: res.signals,
            diagnostics: res.diagnostics,
          };
        }
      }
      if (baseExecutor.runPublicSim) {
        return baseExecutor.runPublicSim(ctx, options);
      }
      return {
        ok: true,
        summary: "Public simulation completed.",
        diagnostics: [],
      };
    },
  };
}

export function extractSubmissionFiles(submission: unknown, primaryFile: string): Record<string, string> | null {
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

export function isSafeSubmissionPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return false;
  if (normalized === MANIFEST_FILENAME) return false;
  if (/(?:^|\/)(?:harness|checks|\.modelscript)(?:\/|$)/i.test(normalized)) return false;
  return true;
}

export function extractStlMargin(gateResults: RlvrGateResult[]): number | null {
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

// ── Shared pure verification helpers (PRNG, syntax/token checks, BLT, scalar expressions) ──

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/"(?:\\.|[^"\\])*"/g, "");
}

export function checkBalancedDelimitersDiagnostic(
  source: string,
): { code: string; severity: "error"; message: string } | null {
  const stack: Array<{ ch: string; idx: number }> = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let inString: string | null = null;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < source.length) {
        i++;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, idx: i });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        return {
          code: "RLVR_SYNTAX_UNBALANCED",
          severity: "error",
          message: `Unbalanced delimiter '${ch}' at offset ${i}.`,
        };
      }
    }
  }
  if (stack.length > 0) {
    const last = stack[stack.length - 1]!;
    return {
      code: "RLVR_SYNTAX_UNBALANCED",
      severity: "error",
      message: `Unclosed delimiter '${last.ch}' at offset ${last.idx}.`,
    };
  }
  return null;
}

export function countCodeTokens(cleanedSource: string): number {
  const matches = cleanedSource.match(/[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]+)?|[{}()[\];,=+\-*/<>?:]/g);
  return matches ? matches.length : 0;
}

export function analyzeBltAlgebraicDependencies(
  algebraicEqs: ReadonlyMap<string, { deps: ReadonlySet<string> }>,
  differentialVars: ReadonlySet<string>,
): { topoOrder: string[]; cycleNodes: string[] } {
  const algVars = new Set(algebraicEqs.keys());
  const color = new Map<string, 0 | 1 | 2>();
  const topoOrder: string[] = [];
  const cycleNodes: string[] = [];

  const dfs = (u: string, stack: string[]): boolean => {
    color.set(u, 1);
    stack.push(u);
    const eq = algebraicEqs.get(u);
    if (eq) {
      for (const v of eq.deps) {
        if (!algVars.has(v) || differentialVars.has(v)) continue;
        const c = color.get(v) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(v);
          cycleNodes.push(...stack.slice(idx), v);
          return true;
        }
        if (c === 0 && dfs(v, stack)) {
          return true;
        }
      }
    }
    stack.pop();
    color.set(u, 2);
    topoOrder.push(u);
    return false;
  };

  for (const v of algVars) {
    if ((color.get(v) ?? 0) === 0) {
      if (dfs(v, [])) break;
    }
  }

  return { topoOrder, cycleNodes };
}

export type ScalarExprNode =
  | { kind: "num"; value: number }
  | { kind: "var"; name: string }
  | { kind: "unary"; op: "-" | "+"; arg: ScalarExprNode }
  | {
      kind: "bin";
      op: "+" | "-" | "*" | "/" | "^" | "<" | "<=" | ">" | ">=" | "==" | "!=";
      left: ScalarExprNode;
      right: ScalarExprNode;
    }
  | { kind: "call"; fn: string; args: ScalarExprNode[] }
  | { kind: "if"; cond: ScalarExprNode; thenBranch: ScalarExprNode; elseBranch: ScalarExprNode };

export interface ScalarExprToken {
  type: "num" | "id" | "op" | "punct" | "eof";
  text: string;
}

export interface TokenizeScalarExprOptions {
  allowSpiceUnits?: boolean | undefined;
}

export interface EvalScalarExprOptions {
  caseInsensitiveBuiltins?: boolean | undefined;
  allowPiConstant?: boolean | undefined;
}

const SPICE_UNIT_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  meg: 1e6,
  g: 1e9,
  t: 1e12,
};

export function parseSpiceNumberLiteral(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[fpnumkgt])?/.exec(s);
  if (!m) return Number.NaN;
  const base = Number(m[1]);
  const mult = m[2] ? (SPICE_UNIT_SUFFIX[m[2]] ?? 1) : 1;
  return base * mult;
}

export function tokenizeScalarExpr(src: string, options?: TokenizeScalarExprOptions): ScalarExprToken[] {
  const allowSpiceUnits = options?.allowSpiceUnits === true;
  const tokens: ScalarExprToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]!))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      if (j < src.length && (src[j] === "e" || src[j] === "E")) {
        j++;
        if (j < src.length && (src[j] === "+" || src[j] === "-")) j++;
        while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      }
      if (allowSpiceUnits && j < src.length) {
        const rest = src.slice(j);
        if (/^meg(?![A-Za-z0-9_])/i.test(rest)) {
          j += 3;
        } else if (/^[fpnumkgt](?![A-Za-z0-9_])/i.test(rest)) {
          j += 1;
        }
      }
      tokens.push({ type: "num", text: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_.]/.test(src[j]!)) j++;
      tokens.push({ type: "id", text: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "<>" || two === "!=") {
      tokens.push({ type: "op", text: two === "<>" ? "!=" : two });
      i += 2;
      continue;
    }
    if ("+-*/^<>".includes(ch)) {
      tokens.push({ type: "op", text: ch });
      i++;
      continue;
    }
    if ("(),".includes(ch)) {
      tokens.push({ type: "punct", text: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' in expression '${src.trim()}'`);
  }
  tokens.push({ type: "eof", text: "" });
  return tokens;
}

class ScalarExprParser {
  private pos = 0;
  constructor(
    private readonly tokens: ScalarExprToken[],
    private readonly allowSpiceUnits: boolean,
  ) {}

  private peek(): ScalarExprToken {
    return this.tokens[this.pos] ?? { type: "eof", text: "" };
  }

  private consume(expected?: string): ScalarExprToken {
    const tok = this.peek();
    if (expected && tok.text !== expected) {
      throw new Error(`Expected '${expected}' but found '${tok.text || "EOF"}'`);
    }
    this.pos++;
    return tok;
  }

  parse(): ScalarExprNode {
    const node = this.parseIf();
    if (this.peek().type !== "eof") {
      throw new Error(`Unexpected trailing token '${this.peek().text}'`);
    }
    return node;
  }

  private parseIf(): ScalarExprNode {
    if (this.peek().type === "id" && this.peek().text === "if") {
      this.consume("if");
      const cond = this.parseComparison();
      this.consume("then");
      const thenBranch = this.parseIf();
      this.consume("else");
      const elseBranch = this.parseIf();
      return { kind: "if", cond, thenBranch, elseBranch };
    }
    return this.parseComparison();
  }

  private parseComparison(): ScalarExprNode {
    let left = this.parseAddSub();
    while (
      this.peek().type === "op" &&
      (this.peek().text === "<" ||
        this.peek().text === "<=" ||
        this.peek().text === ">" ||
        this.peek().text === ">=" ||
        this.peek().text === "==" ||
        this.peek().text === "!=")
    ) {
      const op = this.consume().text as "<" | "<=" | ">" | ">=" | "==" | "!=";
      const right = this.parseAddSub();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseAddSub(): ScalarExprNode {
    let left = this.parseMulDiv();
    while (this.peek().type === "op" && (this.peek().text === "+" || this.peek().text === "-")) {
      const op = this.consume().text as "+" | "-";
      const right = this.parseMulDiv();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseMulDiv(): ScalarExprNode {
    let left = this.parsePower();
    while (this.peek().type === "op" && (this.peek().text === "*" || this.peek().text === "/")) {
      const op = this.consume().text as "*" | "/";
      const right = this.parsePower();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parsePower(): ScalarExprNode {
    let base = this.parseUnary();
    if (this.peek().type === "op" && this.peek().text === "^") {
      this.consume("^");
      const exp = this.parsePower();
      base = { kind: "bin", op: "^", left: base, right: exp };
    }
    return base;
  }

  private parseUnary(): ScalarExprNode {
    if (this.peek().type === "op" && (this.peek().text === "-" || this.peek().text === "+")) {
      const op = this.consume().text as "-" | "+";
      return { kind: "unary", op, arg: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ScalarExprNode {
    const tok = this.peek();
    if (tok.type === "num") {
      this.consume();
      const val = this.allowSpiceUnits ? parseSpiceNumberLiteral(tok.text) : Number(tok.text);
      if (!Number.isFinite(val)) throw new Error(`Invalid numeric literal '${tok.text}'`);
      return { kind: "num", value: val };
    }
    if (tok.type === "id") {
      this.consume();
      if (this.peek().type === "punct" && this.peek().text === "(") {
        this.consume("(");
        const args: ScalarExprNode[] = [];
        if (this.peek().text !== ")") {
          args.push(this.parseIf());
          while (this.peek().text === ",") {
            this.consume(",");
            args.push(this.parseIf());
          }
        }
        this.consume(")");
        return { kind: "call", fn: tok.text, args };
      }
      return { kind: "var", name: tok.text };
    }
    if (tok.type === "punct" && tok.text === "(") {
      this.consume("(");
      const inner = this.parseIf();
      this.consume(")");
      return inner;
    }
    throw new Error(`Unexpected token '${tok.text || "EOF"}'`);
  }
}

export function parseScalarExpr(src: string, options?: TokenizeScalarExprOptions): ScalarExprNode {
  return new ScalarExprParser(tokenizeScalarExpr(src, options), options?.allowSpiceUnits === true).parse();
}

export function collectScalarExprVars(node: ScalarExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "num":
      return;
    case "var":
      out.add(node.name);
      return;
    case "unary":
      collectScalarExprVars(node.arg, out);
      return;
    case "bin":
      collectScalarExprVars(node.left, out);
      collectScalarExprVars(node.right, out);
      return;
    case "call":
      for (const arg of node.args) collectScalarExprVars(arg, out);
      return;
    case "if":
      collectScalarExprVars(node.cond, out);
      collectScalarExprVars(node.thenBranch, out);
      collectScalarExprVars(node.elseBranch, out);
      return;
  }
}

export function evalScalarExpr(
  node: ScalarExprNode,
  env: Record<string, number>,
  options?: EvalScalarExprOptions,
): number {
  switch (node.kind) {
    case "num":
      return node.value;
    case "var": {
      if (Object.prototype.hasOwnProperty.call(env, node.name)) {
        return env[node.name]!;
      }
      if (options?.allowPiConstant && node.name.toLowerCase() === "pi") {
        return Math.PI;
      }
      return Number.NaN;
    }
    case "unary": {
      const a = evalScalarExpr(node.arg, env, options);
      return node.op === "-" ? -a : a;
    }
    case "bin": {
      const l = evalScalarExpr(node.left, env, options);
      const r = evalScalarExpr(node.right, env, options);
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? Number.NaN : l / r;
        case "^":
          return Math.pow(l, r);
        case "<":
          return l < r ? 1 : 0;
        case "<=":
          return l <= r ? 1 : 0;
        case ">":
          return l > r ? 1 : 0;
        case ">=":
          return l >= r ? 1 : 0;
        case "==":
          return l === r ? 1 : 0;
        case "!=":
          return l !== r ? 1 : 0;
        default:
          return Number.NaN;
      }
    }
    case "if": {
      const c = evalScalarExpr(node.cond, env, options);
      return c !== 0 ? evalScalarExpr(node.thenBranch, env, options) : evalScalarExpr(node.elseBranch, env, options);
    }
    case "call": {
      const args = node.args.map((a) => evalScalarExpr(a, env, options));
      const fnName = options?.caseInsensitiveBuiltins ? node.fn.toLowerCase() : node.fn;
      switch (fnName) {
        case "min":
          return args.length === 0 ? Number.NaN : Math.min(...args);
        case "max":
          return args.length === 0 ? Number.NaN : Math.max(...args);
        case "abs":
          return Math.abs(args[0] ?? Number.NaN);
        case "clamp": {
          const x = args[0] ?? Number.NaN;
          const lo = args[1] ?? Number.NaN;
          const hi = args[2] ?? Number.NaN;
          return Math.min(hi, Math.max(lo, x));
        }
        case "pow":
          return Math.pow(args[0] ?? Number.NaN, args[1] ?? 1);
        case "tanh":
          return Math.tanh(args[0] ?? Number.NaN);
        case "sin":
          return Math.sin(args[0] ?? Number.NaN);
        case "cos":
          return Math.cos(args[0] ?? Number.NaN);
        case "exp":
          return Math.exp(args[0] ?? Number.NaN);
        case "sqrt":
          return Math.sqrt(args[0] ?? Number.NaN);
        case "sign":
          return Math.sign(args[0] ?? Number.NaN);
        default:
          return Number.NaN;
      }
    }
  }
}
