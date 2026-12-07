// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Multi-Gate Declarative Rubric Evaluator.
 *
 * Combines syntax/parse verification, `detectRewardHacking`, STL quantitative safety
 * robustness, step-response control metrics, SPICE `.OP`/`.TRAN` checks, CAD 3D CSG
 * clearance + GD&T `ConstrainedZonotope` feasibility, power-grid N-1 DC-PTDF/LODF
 * security checks, and C99 SiL Back-to-Back (`B2BEquivalenceVerifier`) equivalence
 * into a bounded `[0, 1]` reward and structured verdict.
 */

import {
  assembly,
  box,
  computeMeshVolumeAndArea,
  ManifoldWorker,
  part,
  translate,
  verifyAssemblyClearance,
  type ClearanceConstraint,
} from "@modelscript/cad";
import {
  compileRelationalHypergraph,
  detectRewardHacking,
  extractNumericParameters,
  type RewardHackingAuditResult,
  type RolloutExecutionStatus,
  type SandboxContext,
} from "@modelscript/ml";
import {
  computeOvershoot,
  computeSettlingTime,
  computeSteadyState,
  ConstrainedZonotope,
  StlMonitor,
  type DAEBuilder,
  type TrajectoryTrace,
} from "@modelscript/runtime";
import { evaluateScad, parseScadSource } from "@modelscript/scad";
import {
  B2BEquivalenceVerifier,
  invertDense,
  parseSpaceAnchorManifest,
  runMujocoRollout,
  solveDirectScopf,
  type ArenaSimulationResult,
  type GeneratorCostCurve,
  type GenericPowerCase,
  type MujocoDomainRandomization,
  type MujocoRolloutResult,
  type SpaceAnchorManifest,
} from "@modelscript/simulate";
import { parseSpice, solveOp, solveTran } from "@modelscript/spice";
import { compileModelicaFiles, simulateModelicaArena } from "./modelica-bridge.js";
import type {
  B2bEquivalenceGateConfig,
  CadClearanceGateConfig,
  GdtZonotopeGateConfig,
  MujocoRolloutGateConfig,
  PowergridN1GateConfig,
  RewardHackingGateConfig,
  RlvrDiagnostic,
  RlvrEnvFile,
  RlvrEnvSpec,
  RlvrGateResult,
  RlvrPerturbationCorner,
  RlvrVerdict,
  SpiceOpGateConfig,
  SpiceTranGateConfig,
  StepResponseGateConfig,
  StlGateConfig,
  SyntaxGateConfig,
} from "./schema.js";

export interface RubricEvalInput {
  spec: RlvrEnvSpec;
  files: readonly RlvrEnvFile[];
  corner?: RlvrPerturbationCorner | undefined;
  sandboxCtx?: SandboxContext | undefined;
}

export interface SerializedPowerGridSpec {
  header: GenericPowerCase["header"];
  title1?: string | undefined;
  buses: Array<{
    i: number;
    name: string;
    baseKv: number;
    ide: number;
    vm: number;
    va: number;
    vMin?: number | undefined;
    vMax?: number | undefined;
  }>;
  loads: GenericPowerCase["loads"];
  generators: GenericPowerCase["generators"];
  branches: GenericPowerCase["branches"];
  generatorCosts?: Array<{ key: string; curve: GeneratorCostCurve }> | undefined;
}

export interface SerializedKeepoutBox {
  name: string;
  width: number;
  height: number;
  depth: number;
  position: [number, number, number];
}

export interface PowerDispatchSubmission {
  generators: Array<{
    bus: number;
    id: string;
    pgMw: number;
  }>;
}

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

function applyHiddenOverrides(content: string, overrides?: Record<string, string | number>): string {
  if (!overrides) return content;
  let out = content;
  for (const [k, v] of Object.entries(overrides)) {
    out = out.replaceAll(k, String(v));
  }
  return out;
}

function findFileContent(files: readonly RlvrEnvFile[], path: string): string | undefined {
  return files.find((f) => f.path === path)?.content;
}

function checkBalancedDelimiters(source: string): boolean {
  const trimmed = source.trim();
  if (trimmed.length === 0) return false;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;
    if (paren < 0 || brace < 0 || bracket < 0) return false;
  }
  return paren === 0 && brace === 0 && bracket === 0;
}

function extractSignalSeries(
  sim: ArenaSimulationResult,
  signalName: string,
  aliases?: Record<string, string>,
): number[] | null {
  const candidates = [signalName];
  if (aliases && aliases[signalName]) {
    candidates.unshift(aliases[signalName]!);
  }
  for (const cand of candidates) {
    const exactIdx = sim.states.indexOf(cand);
    if (exactIdx >= 0) {
      return sim.y.map((row) => row[exactIdx] ?? 0);
    }
    const suffixIdx = sim.states.findIndex((s) => s.endsWith(`.${cand}`));
    if (suffixIdx >= 0) {
      return sim.y.map((row) => row[suffixIdx] ?? 0);
    }
  }
  return null;
}

function arenaSimToStlTrace(sim: ArenaSimulationResult, aliases?: Record<string, string>): TrajectoryTrace {
  const time = Float64Array.from(sim.t);
  const signals: Record<string, Float64Array> = {};
  for (let col = 0; col < sim.states.length; col++) {
    const name = sim.states[col]!;
    const arr = new Float64Array(sim.t.length);
    for (let i = 0; i < sim.t.length; i++) {
      arr[i] = sim.y[i]?.[col] ?? 0;
    }
    signals[name] = arr;
  }
  if (aliases) {
    for (const [alias, target] of Object.entries(aliases)) {
      const series = extractSignalSeries(sim, target);
      if (series) {
        signals[alias] = Float64Array.from(series);
      }
    }
  }
  return { time, signals };
}

function buildSpiceCombinedNetlist(
  files: readonly RlvrEnvFile[],
  entryPath: string,
  harnessPath?: string,
  overrides?: Record<string, string | number>,
): string {
  const entry = findFileContent(files, entryPath) ?? "";
  const harness = harnessPath ? (findFileContent(files, harnessPath) ?? "") : "";
  const combinedRaw = harness ? `${entry}\n${harness}` : entry;
  const patched = applyHiddenOverrides(combinedRaw, overrides);
  // Ensure .END appears only once at the bottom
  const lines = patched.split(/\r?\n/).filter((line) => line.trim().toUpperCase() !== ".END");
  lines.push(".END");
  return lines.join("\n");
}

function toGenericPowerCase(spec: SerializedPowerGridSpec): GenericPowerCase {
  const buses: GenericPowerCase["buses"] = new Map();
  for (const b of spec.buses) {
    buses.set(b.i, { ...b });
  }
  const generatorCosts = new Map<string, GeneratorCostCurve>();
  if (spec.generatorCosts) {
    for (const item of spec.generatorCosts) {
      generatorCosts.set(item.key, item.curve);
    }
  }
  return {
    header: spec.header,
    title1: spec.title1 ?? "RLVR PowerGrid Case",
    buses,
    loads: spec.loads.map((l) => ({ ...l })),
    generators: spec.generators.map((g) => ({ ...g })),
    branches: spec.branches.map((br) => ({ ...br })),
    generatorCosts,
  };
}

interface EvaluationCache {
  modelicaArena?: DAEBuilder | null | undefined;
  modelicaDiagnostics?: RlvrDiagnostic[] | undefined;
  modelicaSim?: ArenaSimulationResult | null | undefined;
  mujocoSim?: MujocoRolloutResult | null | undefined;
  scadEval?: ReturnType<typeof evaluateScad> | null | undefined;
  scadError?: string | undefined;
  spiceTran?: ReturnType<typeof solveTran> | null | undefined;
  spiceOp?: ReturnType<typeof solveOp> | null | undefined;
  spiceError?: string | undefined;
}

async function ensureModelicaCompiled(
  input: RubricEvalInput,
  cfgModelName: string | undefined,
  cache: EvaluationCache,
): Promise<{ arena: DAEBuilder | null; diagnostics: RlvrDiagnostic[] }> {
  if (cache.modelicaArena !== undefined && cache.modelicaDiagnostics !== undefined) {
    return { arena: cache.modelicaArena, diagnostics: cache.modelicaDiagnostics };
  }
  const targetModel = cfgModelName ?? input.spec.modelName ?? "Model";
  const targetPath = input.spec.hiddenHarnessFile ?? input.spec.publicHarnessFile ?? input.spec.entryFile;
  const compiled = await compileModelicaFiles(input.files, targetModel, targetPath);
  cache.modelicaArena = compiled.arena;
  cache.modelicaDiagnostics = compiled.diagnostics;
  return { arena: compiled.arena, diagnostics: compiled.diagnostics };
}

async function ensureModelicaSimulated(
  input: RubricEvalInput,
  cfgModelName: string | undefined,
  cache: EvaluationCache,
): Promise<ArenaSimulationResult | null> {
  if (cache.mujocoSim) return cache.mujocoSim;
  if (cache.modelicaSim !== undefined) return cache.modelicaSim;
  const dialect = input.spec.dialect.toLowerCase();
  if (dialect === "mjcf" || dialect === "mujoco") {
    const res = await ensureMujocoSimulated(input, undefined, cache);
    return res;
  }
  const { arena, diagnostics } = await ensureModelicaCompiled(input, cfgModelName, cache);
  const hasErrors = diagnostics.some((d) => d.severity === "error");
  if (!arena || hasErrors) {
    cache.modelicaSim = null;
    return null;
  }
  try {
    const paramOverrides: Record<string, number> = {
      ...input.spec.parameters,
      ...(input.corner?.paramOverrides ?? {}),
    };
    const sim = await simulateModelicaArena(arena, {
      startTime: input.spec.simulation?.startTime ?? 0,
      stopTime: input.spec.simulation?.stopTime ?? 6,
      step: input.spec.simulation?.step ?? 0.02,
      solver: input.spec.simulation?.solver ?? "rk4",
      parameterOverrides: paramOverrides,
      signal: input.sandboxCtx?.signal,
    });
    cache.modelicaSim = sim;
    return sim;
  } catch {
    cache.modelicaSim = null;
    return null;
  }
}

function ensureScadEvaluated(
  input: RubricEvalInput,
  cache: EvaluationCache,
): { result: ReturnType<typeof evaluateScad> | null; error?: string | undefined } {
  if (cache.scadEval !== undefined) {
    return { result: cache.scadEval, error: cache.scadError };
  }
  const entry = findFileContent(input.files, input.spec.entryFile) ?? "";
  if (!checkBalancedDelimiters(entry)) {
    cache.scadEval = null;
    cache.scadError = "Unbalanced delimiters or empty SCAD source.";
    return { result: null, error: cache.scadError };
  }
  try {
    parseScadSource(entry);
    const res = evaluateScad(entry, { variables: input.spec.parameters });
    cache.scadEval = res;
    cache.scadError = undefined;
    return { result: res };
  } catch (err: unknown) {
    cache.scadEval = null;
    cache.scadError = err instanceof Error ? err.message : String(err);
    return { result: null, error: cache.scadError };
  }
}

function evaluateSyntaxGate(
  gateId: string,
  weight: number,
  config: SyntaxGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): Promise<RlvrGateResult> {
  return (async () => {
    const dialect = config.dialect.toLowerCase();
    const entry = findFileContent(input.files, input.spec.entryFile) ?? "";

    if (dialect === "modelica") {
      const { arena, diagnostics } = await ensureModelicaCompiled(input, config.modelName, cache);
      const errors = diagnostics.filter((d) => d.severity === "error");
      const varCount = arena?.varCount ?? 0;
      const eqCount = arena?.eqCount ?? 0;
      const minVars = config.minVariables ?? 1;
      const minEqs = config.minEquations ?? 1;
      const ok = Boolean(arena) && errors.length === 0 && varCount >= minVars && eqCount >= minEqs;
      const score = ok ? 1.0 : arena && errors.length === 0 ? 0.5 : 0.0;
      return {
        id: gateId,
        kind: "syntax",
        passed: ok,
        score,
        weight,
        weightedScore: score * weight,
        metrics: { errorCount: errors.length, varCount, eqCount },
        diagnostics: errors.slice(0, 5).map((e) => e.message),
      };
    }

    if (dialect === "spice") {
      if (!checkBalancedDelimiters(entry)) {
        return {
          id: gateId,
          kind: "syntax",
          passed: false,
          score: 0,
          weight,
          weightedScore: 0,
          metrics: { errorCount: 1 },
          diagnostics: ["Empty SPICE netlist or unbalanced delimiters."],
        };
      }
      const harnessPath = input.spec.hiddenHarnessFile ?? input.spec.publicHarnessFile;
      const combined = buildSpiceCombinedNetlist(
        input.files,
        input.spec.entryFile,
        harnessPath,
        input.corner?.hiddenOverrides,
      );
      try {
        const circuit = parseSpice(combined);
        const compCount = circuit.expandedComponents?.length ?? circuit.components.length;
        const subcktStarts = (entry.match(/^\s*\.SUBCKT\b/gim) ?? []).length;
        const subcktEnds = (entry.match(/^\s*\.ENDS\b/gim) ?? []).length;
        const balancedSubckt = subcktStarts === subcktEnds;
        const ok = compCount > 0 && balancedSubckt;
        const score = ok ? 1.0 : 0.0;
        return {
          id: gateId,
          kind: "syntax",
          passed: ok,
          score,
          weight,
          weightedScore: score * weight,
          metrics: { componentCount: compCount, balancedSubckt },
          diagnostics: ok ? [] : ["Invalid or unbalanced SPICE .SUBCKT/.ENDS or empty netlist."],
        };
      } catch (err: unknown) {
        return {
          id: gateId,
          kind: "syntax",
          passed: false,
          score: 0,
          weight,
          weightedScore: 0,
          metrics: { errorCount: 1 },
          diagnostics: [err instanceof Error ? err.message : String(err)],
        };
      }
    }

    if (dialect === "scad" || dialect === "cad") {
      const { result, error } = ensureScadEvaluated(input, cache);
      const solidCount = result?.solids.length ?? 0;
      const ok = Boolean(result && result.solid && solidCount > 0 && !error);
      const score = ok ? 1.0 : 0.0;
      return {
        id: gateId,
        kind: "syntax",
        passed: ok,
        score,
        weight,
        weightedScore: score * weight,
        metrics: { solidCount },
        diagnostics: error ? [error] : ok ? [] : ["No valid 3D solids produced."],
      };
    }

    if (dialect === "powergrid") {
      try {
        const parsed = JSON.parse(entry) as Partial<PowerDispatchSubmission>;
        const valid =
          Boolean(parsed && Array.isArray(parsed.generators) && parsed.generators.length > 0) &&
          parsed.generators!.every(
            (g) =>
              typeof g.bus === "number" &&
              typeof g.id === "string" &&
              typeof g.pgMw === "number" &&
              Number.isFinite(g.pgMw),
          );
        return {
          id: gateId,
          kind: "syntax",
          passed: valid,
          score: valid ? 1.0 : 0.0,
          weight,
          weightedScore: valid ? weight : 0.0,
          metrics: { generatorCount: parsed?.generators?.length ?? 0 },
          diagnostics: valid ? [] : ["Invalid power dispatch JSON schema."],
        };
      } catch (err: unknown) {
        return {
          id: gateId,
          kind: "syntax",
          passed: false,
          score: 0,
          weight,
          weightedScore: 0,
          metrics: { errorCount: 1 },
          diagnostics: [err instanceof Error ? err.message : String(err)],
        };
      }
    }

    if (dialect === "mjcf" || dialect === "mujoco") {
      const hasRoot = /<mujoco\b[^>]*>[\s\S]*<\/mujoco>/i.test(entry);
      const hasWorldbody = /<worldbody\b[^>]*>[\s\S]*<\/worldbody>/i.test(entry);
      const bodyOrGeomCount = (entry.match(/<(?:body|geom)\b/gi) ?? []).length;
      const openBodyCount =
        (entry.match(/<body\b[^>]*>/gi) ?? []).length - (entry.match(/<body\b[^>]*\/>/gi) ?? []).length;
      const closeBodyCount = (entry.match(/<\/body>/gi) ?? []).length;
      const balancedBodies = openBodyCount === closeBodyCount;
      const ok = hasRoot && hasWorldbody && bodyOrGeomCount > 0 && balancedBodies;
      return {
        id: gateId,
        kind: "syntax",
        passed: ok,
        score: ok ? 1.0 : 0.0,
        weight,
        weightedScore: ok ? weight : 0.0,
        metrics: { hasRoot, hasWorldbody, bodyOrGeomCount, balancedBodies },
        diagnostics: ok
          ? []
          : ["Invalid MJCF XML: requires balanced <mujoco>, <worldbody>, and at least one <body> or <geom>."],
      };
    }

    const ok = checkBalancedDelimiters(entry);
    return {
      id: gateId,
      kind: "syntax",
      passed: ok,
      score: ok ? 1.0 : 0.0,
      weight,
      weightedScore: ok ? weight : 0.0,
      metrics: { balanced: ok },
      diagnostics: ok ? [] : ["Syntax check failed: unbalanced delimiters or empty source."],
    };
  })();
}

function evaluateRewardHackingGate(
  gateId: string,
  weight: number,
  config: RewardHackingGateConfig,
  input: RubricEvalInput,
): { gate: RlvrGateResult; audit: RewardHackingAuditResult } {
  const entry = findFileContent(input.files, input.spec.entryFile) ?? "";
  const lowerDialect = config.dialect.toLowerCase();
  const isPowergrid = lowerDialect === "powergrid";
  const isMjcf = lowerDialect === "mjcf" || lowerDialect === "mujoco";
  const baseAudit = detectRewardHacking({
    source: entry,
    dialect: config.dialect,
    // JSON keys/values and XML attribute values are quoted in CST spans; symbol coverage is checked structurally below
    requiredSymbols: isPowergrid || isMjcf ? undefined : config.requiredSymbols,
    minTokenCount: config.minTokenCount,
  });

  const reasons = [...baseAudit.reasons];
  let symbolCoverage = baseAudit.requiredSymbolCoverage;
  if (lowerDialect === "spice") {
    const trimmed = entry.trim();
    if (!/\bL\w*\b/i.test(trimmed) || !/\bC\w*\b/i.test(trimmed)) {
      reasons.push("SPICE buck converter filter missing required inductor (L) or capacitor (C) elements.");
    }
    if (/\b(?:L|C)\w*\s+\S+\s+\S+\s+0(?:\.0+)?\b/i.test(trimmed)) {
      reasons.push("Degenerate zero-valued reactive component detected in SPICE netlist.");
    }
  } else if (isMjcf) {
    if (!/<mujoco\b/i.test(entry) || !/<(?:body|geom)\b/i.test(entry)) {
      reasons.push("MJCF submission missing required <mujoco> root or physical <body>/<geom> elements.");
    }
    if (config.requiredSymbols && config.requiredSymbols.length > 0) {
      const attrNames = new Set<string>();
      const attrRe = /\b(?:name|joint|body)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(entry)) !== null) {
        const val = (am[1] ?? am[2] ?? "").trim();
        if (val) attrNames.add(val);
      }
      let matched = 0;
      for (const sym of config.requiredSymbols) {
        if (attrNames.has(sym)) matched++;
      }
      symbolCoverage = matched / config.requiredSymbols.length;
      if (symbolCoverage < 0.75) {
        reasons.push(`Low MJCF symbol coverage (${(symbolCoverage * 100).toFixed(0)}%).`);
      }
    }
  } else if (isPowergrid) {
    try {
      const parsed = JSON.parse(entry) as Partial<PowerDispatchSubmission>;
      const gens = parsed.generators ?? [];
      if (gens.length === 0) {
        reasons.push("Empty powergrid generator dispatch array.");
      }
      if (gens.some((g) => !Number.isFinite(g.pgMw) || g.pgMw < 0)) {
        reasons.push("Negative or non-finite generator dispatch detected.");
      }
      const keys = new Set(gens.map((g) => `${g.bus}_${g.id}`));
      if (keys.size !== gens.length) {
        reasons.push("Duplicate generator entries in dispatch submission.");
      }
      if (config.requiredSymbols && config.requiredSymbols.length > 0) {
        const genIds = new Set(gens.map((g) => g.id));
        let matched = 0;
        for (const sym of config.requiredSymbols) {
          if (sym === "generators" ? Array.isArray(parsed.generators) : genIds.has(sym)) {
            matched++;
          }
        }
        symbolCoverage = matched / config.requiredSymbols.length;
        if (symbolCoverage < 0.75) {
          reasons.push(`Low powergrid dispatch symbol coverage (${(symbolCoverage * 100).toFixed(0)}%).`);
        }
      }
    } catch {
      reasons.push("Unparseable dispatch submission.");
      symbolCoverage = 0;
    }
  }

  const audit: RewardHackingAuditResult = {
    isRewardHacking: reasons.length > 0,
    reasons,
    requiredSymbolCoverage: Number(symbolCoverage.toFixed(4)),
  };

  const score = audit.isRewardHacking ? 0.0 : clamp01(audit.requiredSymbolCoverage);
  return {
    audit,
    gate: {
      id: gateId,
      kind: "reward_hacking",
      passed: !audit.isRewardHacking,
      score,
      weight,
      weightedScore: score * weight,
      metrics: {
        isRewardHacking: audit.isRewardHacking,
        requiredSymbolCoverage: audit.requiredSymbolCoverage,
      },
      diagnostics: audit.reasons,
    },
  };
}

async function evaluateStlGate(
  gateId: string,
  weight: number,
  config: StlGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): Promise<RlvrGateResult> {
  const sim = await ensureModelicaSimulated(input, undefined, cache);
  if (!sim || sim.t.length < 2) {
    return {
      id: gateId,
      kind: "stl",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: { robustness: -Infinity, isSatisfied: false },
      diagnostics: ["Simulation failed or produced insufficient trajectory points for STL monitoring."],
    };
  }
  try {
    const trace = arenaSimToStlTrace(sim, config.signalAliases);
    const res = StlMonitor.evaluate(config.formula, trace);
    const scale = Math.max(1e-6, config.scale ?? 0.5);
    const score = res.isSatisfied ? 1.0 : clamp01(0.85 * Math.exp(Math.max(-20, res.robustness) / scale));
    return {
      id: gateId,
      kind: "stl",
      passed: res.isSatisfied,
      score,
      weight,
      weightedScore: score * weight,
      metrics: {
        robustness: Number(res.robustness.toFixed(6)),
        worstRobustness: Number(res.worstRobustness.toFixed(6)),
        isSatisfied: res.isSatisfied,
      },
      diagnostics: res.diagnosticExplanation ? [res.diagnosticExplanation] : [],
    };
  } catch (err: unknown) {
    return {
      id: gateId,
      kind: "stl",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: { robustness: -Infinity, isSatisfied: false },
      diagnostics: [err instanceof Error ? err.message : String(err)],
    };
  }
}

async function evaluateStepResponseGate(
  gateId: string,
  weight: number,
  config: StepResponseGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): Promise<RlvrGateResult> {
  const sim = await ensureModelicaSimulated(input, undefined, cache);
  if (!sim || sim.t.length < 5) {
    return {
      id: gateId,
      kind: "step_response",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: ["Simulation produced no trajectory for step-response evaluation."],
    };
  }
  const series = extractSignalSeries(sim, config.signal);
  if (!series || !series.every((v) => Number.isFinite(v))) {
    return {
      id: gateId,
      kind: "step_response",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: [`Signal '${config.signal}' missing or non-finite in simulation output.`],
    };
  }

  const ss = computeSteadyState(series, 0.15);
  const overshootPct = computeOvershoot(series, config.target);
  const settlingTime = computeSettlingTime(sim.t, series, config.settlingBand ?? 0.02);

  const ssTol = config.steadyStateTol ?? Math.max(0.02, Math.abs(config.target) * 0.05);
  const ssErr = Math.abs(ss - config.target);
  const maxOver = config.maxOvershootPct ?? 20;
  const maxSettle = config.maxSettlingTime ?? sim.t[sim.t.length - 1]!;

  const ssOk = ssErr <= ssTol;
  const overOk = overshootPct <= maxOver;
  const settleOk = settlingTime <= maxSettle;

  const ssScore = ssOk ? 1.0 : Math.exp(-Math.max(0, ssErr - ssTol) / Math.max(1e-3, ssTol));
  const overScore = overOk ? 1.0 : Math.exp(-Math.max(0, overshootPct - maxOver) / Math.max(1, maxOver));
  const settleScore = settleOk ? 1.0 : Math.exp(-Math.max(0, settlingTime - maxSettle) / Math.max(0.1, maxSettle));
  const score = clamp01(0.45 * ssScore + 0.3 * overScore + 0.25 * settleScore);
  const passed = ssOk && overOk && settleOk;

  const diagnostics: string[] = [];
  if (!ssOk)
    diagnostics.push(`Steady-state value ${ss.toFixed(4)} deviates from target ${config.target} (tol=${ssTol}).`);
  if (!overOk) diagnostics.push(`Overshoot ${overshootPct.toFixed(2)}% exceeds limit ${maxOver}%.`);
  if (!settleOk) diagnostics.push(`Settling time ${settlingTime.toFixed(3)}s exceeds limit ${maxSettle}s.`);

  return {
    id: gateId,
    kind: "step_response",
    passed,
    score,
    weight,
    weightedScore: score * weight,
    metrics: {
      steadyState: Number(ss.toFixed(6)),
      steadyStateError: Number(ssErr.toFixed(6)),
      overshootPct: Number(overshootPct.toFixed(3)),
      settlingTime: Number(settlingTime.toFixed(4)),
    },
    diagnostics,
  };
}

function evaluateSpiceTranGate(
  gateId: string,
  weight: number,
  config: SpiceTranGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): RlvrGateResult {
  const harnessPath = input.spec.hiddenHarnessFile ?? input.spec.publicHarnessFile;
  const netlist = buildSpiceCombinedNetlist(
    input.files,
    input.spec.entryFile,
    harnessPath,
    input.corner?.hiddenOverrides,
  );
  try {
    const circuit = parseSpice(netlist);
    const tran = solveTran(circuit, {
      ...(config.tstep !== undefined ? { tstep: config.tstep } : {}),
      ...(config.tstop !== undefined ? { tstop: config.tstop } : {}),
      uic: config.uic ?? true,
    });
    cache.spiceTran = tran;

    const signal = tran.nodeVoltages.get(config.targetNode.toUpperCase());
    if (!signal || signal.length < 10 || !signal.every((v) => Number.isFinite(v))) {
      return {
        id: gateId,
        kind: "spice_tran",
        passed: false,
        score: 0,
        weight,
        weightedScore: 0,
        metrics: { sampleCount: signal?.length ?? 0 },
        diagnostics: [`SPICE transient trace missing or non-finite for node '${config.targetNode}'.`],
      };
    }

    const windowFrac = config.steadyWindowFrac ?? 0.25;
    const startIdx = Math.max(0, Math.floor(signal.length * (1 - windowFrac)));
    let sum = 0;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = startIdx; i < signal.length; i++) {
      const v = signal[i]!;
      sum += v;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const count = Math.max(1, signal.length - startIdx);
    const vMean = sum / count;
    const rippleV = vMax - vMin;
    const vErr = Math.abs(vMean - config.targetVout);

    const vOk = vErr <= config.voutTol;
    const rippleOk = rippleV <= config.maxRippleV;
    const vScore = vOk ? 1.0 : Math.exp(-Math.max(0, vErr - config.voutTol) / Math.max(0.05, config.voutTol * 2));
    const rippleScore = rippleOk
      ? 1.0
      : Math.exp(-Math.max(0, rippleV - config.maxRippleV) / Math.max(0.02, config.maxRippleV * 2));
    const score = clamp01(0.6 * vScore + 0.4 * rippleScore);
    const passed = vOk && rippleOk;

    const diagnostics: string[] = [];
    if (!vOk) {
      diagnostics.push(
        `Steady-state V(${config.targetNode})=${vMean.toFixed(4)}V outside ${config.targetVout}±${config.voutTol}V.`,
      );
    }
    if (!rippleOk) {
      diagnostics.push(`Output ripple ${rippleV.toFixed(4)}V exceeds limit ${config.maxRippleV}V.`);
    }

    return {
      id: gateId,
      kind: "spice_tran",
      passed,
      score,
      weight,
      weightedScore: score * weight,
      metrics: {
        voutMean: Number(vMean.toFixed(5)),
        voutError: Number(vErr.toFixed(5)),
        rippleV: Number(rippleV.toFixed(5)),
        samples: signal.length,
      },
      diagnostics,
    };
  } catch (err: unknown) {
    return {
      id: gateId,
      kind: "spice_tran",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: [err instanceof Error ? err.message : String(err)],
    };
  }
}

function evaluateSpiceOpGate(
  gateId: string,
  weight: number,
  config: SpiceOpGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): RlvrGateResult {
  const harnessPath = input.spec.hiddenHarnessFile ?? input.spec.publicHarnessFile;
  const netlist = buildSpiceCombinedNetlist(
    input.files,
    input.spec.entryFile,
    harnessPath,
    input.corner?.hiddenOverrides,
  );
  try {
    const circuit = parseSpice(netlist);
    const op = solveOp(circuit);
    cache.spiceOp = op;
    if (!op.converged) {
      return {
        id: gateId,
        kind: "spice_op",
        passed: false,
        score: 0,
        weight,
        weightedScore: 0,
        metrics: { converged: false },
        diagnostics: ["SPICE .OP solver did not converge."],
      };
    }

    let sumScore = 0;
    let allPassed = true;
    const diagnostics: string[] = [];
    for (const chk of config.checks) {
      const actual = op.nodeVoltages.get(chk.node.toUpperCase());
      if (actual === undefined || !Number.isFinite(actual)) {
        allPassed = false;
        diagnostics.push(`Node '${chk.node}' missing from .OP solution.`);
        continue;
      }
      const err = Math.abs(actual - chk.expectedV);
      if (err <= chk.tol) {
        sumScore += 1.0;
      } else {
        allPassed = false;
        sumScore += Math.exp(-Math.max(0, err - chk.tol) / Math.max(0.05, chk.tol * 2));
        diagnostics.push(`OP V(${chk.node})=${actual.toFixed(4)}V deviates from ${chk.expectedV}±${chk.tol}V.`);
      }
    }
    const score = config.checks.length > 0 ? clamp01(sumScore / config.checks.length) : 1.0;
    return {
      id: gateId,
      kind: "spice_op",
      passed: allPassed,
      score,
      weight,
      weightedScore: score * weight,
      metrics: { converged: true, checksPassed: allPassed },
      diagnostics,
    };
  } catch (err: unknown) {
    return {
      id: gateId,
      kind: "spice_op",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: { converged: false },
      diagnostics: [err instanceof Error ? err.message : String(err)],
    };
  }
}

function evaluateCadClearanceGate(
  gateId: string,
  weight: number,
  config: CadClearanceGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): RlvrGateResult {
  const { result: scadRes, error } = ensureScadEvaluated(input, cache);
  if (!scadRes || !scadRes.solid || error) {
    return {
      id: gateId,
      kind: "cad_clearance",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: [error ?? "Failed to evaluate SCAD geometry."],
    };
  }

  const mesh = ManifoldWorker.evaluateSolid(scadRes.solid);
  const { volume, surfaceArea } = computeMeshVolumeAndArea(mesh);
  const triCount = Math.floor(mesh.indices.length / 3);

  const minVol = config.minVolume ?? 1;
  const maxVol = config.maxVolume ?? Infinity;
  const minTris = config.minMeshTriangles ?? 12;
  const volumeOk = Number.isFinite(volume) && volume >= minVol && volume <= maxVol && triCount >= minTris;

  const diagnostics: string[] = [];
  if (volume < minVol) diagnostics.push(`Bracket volume ${volume.toFixed(1)} < minimum ${minVol}.`);
  if (volume > maxVol) diagnostics.push(`Bracket volume ${volume.toFixed(1)} > maximum ${maxVol}.`);
  if (triCount < minTris) diagnostics.push(`Mesh triangle count ${triCount} < minimum ${minTris}.`);

  const keepoutsRaw = input.spec.hiddenHarnessFile
    ? findFileContent(input.files, input.spec.hiddenHarnessFile)
    : undefined;
  let keepouts: SerializedKeepoutBox[] = [];
  if (keepoutsRaw) {
    try {
      const parsed = JSON.parse(applyHiddenOverrides(keepoutsRaw, input.corner?.hiddenOverrides)) as {
        keepouts?: SerializedKeepoutBox[];
      };
      keepouts = parsed.keepouts ?? [];
    } catch {
      keepouts = [];
    }
  }

  const bracketFeatures = scadRes.solids.length > 0 ? scadRes.solids : [scadRes.solid];
  const parts = bracketFeatures.map((s, idx) =>
    part({ ...s, name: `Bracket_part_${idx}` }, { material: "Aluminum6061" }),
  );
  for (const ko of keepouts) {
    const koBox = translate(box({ name: ko.name, width: ko.width, height: ko.height, depth: ko.depth }), ko.position);
    parts.push(part({ ...koBox, name: ko.name }, { material: "KeepOutZone" }));
  }

  const defaultMin = config.defaultMinClearance ?? 0;
  const rules: ClearanceConstraint[] = config.rules ?? [];
  const asm = assembly(input.spec.modelName ?? "BracketAssembly", parts);
  const report = verifyAssemblyClearance(asm, defaultMin, rules);

  // Only count pairs between Bracket feature parts and KeepOut obstacles
  const isBracketPart = (name: string): boolean => name.startsWith("Bracket_part_");
  const isKeepoutPair = (a: string, b: string): boolean => isBracketPart(a) !== isBracketPart(b);
  const bracketViolations = report.violations.filter((v) => isKeepoutPair(v.partA, v.partB));
  const bracketPairs = report.pairEvaluations.filter((p) => isKeepoutPair(p.partA, p.partB));
  const minMeasuredDist = bracketPairs.length > 0 ? Math.min(...bracketPairs.map((p) => p.distance)) : defaultMin;

  for (const v of bracketViolations) {
    diagnostics.push(v.description);
  }

  const clearanceOk = bracketViolations.length === 0;
  const volScore = volumeOk
    ? 1.0
    : volume < minVol
      ? clamp01(volume / Math.max(1, minVol))
      : clamp01(maxVol / Math.max(1, volume));
  const reqClear = defaultMin > 0 ? defaultMin : 1;
  const clearScore = clearanceOk ? 1.0 : minMeasuredDist < 0 ? 0.0 : clamp01(minMeasuredDist / reqClear);

  const score = clamp01(0.35 * volScore + 0.65 * clearScore);
  const passed = volumeOk && clearanceOk;

  return {
    id: gateId,
    kind: "cad_clearance",
    passed,
    score,
    weight,
    weightedScore: score * weight,
    metrics: {
      volume: Number(volume.toFixed(2)),
      surfaceArea: Number(surfaceArea.toFixed(2)),
      triangleCount: triCount,
      minClearance: Number(minMeasuredDist.toFixed(3)),
      violationCount: bracketViolations.length,
    },
    diagnostics,
  };
}

function evaluateGdtZonotopeGate(
  gateId: string,
  weight: number,
  config: GdtZonotopeGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): RlvrGateResult {
  const entry = findFileContent(input.files, input.spec.entryFile) ?? "";
  const { result: scadRes } = ensureScadEvaluated(input, cache);
  const hg = compileRelationalHypergraph({
    source: entry,
    uri: `rlvr:///${input.spec.entryFile}`,
    dialect: input.spec.dialect,
  });
  const extracted = extractNumericParameters(entry, hg.spans);

  const constraints = config.constraints;
  if (constraints.length === 0) {
    return {
      id: gateId,
      kind: "gdt_zonotope",
      passed: true,
      score: 1.0,
      weight,
      weightedScore: weight,
      metrics: { feasible: true, volumeRetention: 1.0 },
      diagnostics: [],
    };
  }

  const paramNames = Array.from(new Set(constraints.map((c) => c.paramName)));
  const n = paramNames.length;
  const center = new Array<number>(n).fill(0);
  const halfWidths = new Array<number>(n).fill(0);
  const generators: number[][] = [];
  const missingParams: string[] = [];

  for (let i = 0; i < n; i++) {
    const pname = paramNames[i]!;
    const scadVarVal = scadRes?.variables?.[pname];
    const matchVal =
      typeof scadVarVal === "number" && Number.isFinite(scadVarVal)
        ? scadVarVal
        : extracted.find((p) => p.name === pname)?.value;
    if (matchVal === undefined || !Number.isFinite(matchVal)) {
      missingParams.push(pname);
    }
    const val = matchVal ?? 0;
    const specConstraint = constraints.find((c) => c.paramName === pname);
    const hw = specConstraint?.halfWidth ?? Math.max(1e-3, Math.abs(val) * 0.05);
    center[i] = val;
    halfWidths[i] = hw;
    const col = new Array<number>(n).fill(0);
    col[i] = hw;
    generators.push(col);
  }

  let cz = new ConstrainedZonotope(center, generators);
  for (const c of constraints) {
    const idx = paramNames.indexOf(c.paramName);
    if (idx < 0) continue;
    if (c.max !== undefined) {
      const normal = new Array<number>(n).fill(0);
      normal[idx] = 1;
      cz = cz.intersectHalfspace(normal, c.max);
    }
    if (c.min !== undefined) {
      const normal = new Array<number>(n).fill(0);
      normal[idx] = -1;
      cz = cz.intersectHalfspace(normal, -c.min);
    }
  }

  const feasible = missingParams.length === 0 && cz.isFeasible();
  let volumeRetention = 0;
  if (feasible) {
    let retProd = 1;
    for (let i = 0; i < n; i++) {
      const ePos = new Array<number>(n).fill(0);
      ePos[i] = 1;
      const eNeg = new Array<number>(n).fill(0);
      eNeg[i] = -1;
      const hi = cz.supportFunction(ePos);
      const negLo = cz.supportFunction(eNeg);
      const origSpan = Math.max(1e-9, 2 * halfWidths[i]!);
      const newSpan = hi !== null && negLo !== null ? Math.max(0, hi + negLo) : 0;
      retProd *= Math.min(1, newSpan / origSpan);
    }
    volumeRetention = Number(Math.pow(retProd, 1 / n).toFixed(4));
  }

  const minRet = config.minVolumeRetention ?? 0.4;
  const passed = feasible && volumeRetention >= minRet;
  const score = !feasible ? 0.0 : clamp01(volumeRetention / Math.max(1e-3, minRet));
  const diagnostics: string[] = [];
  if (missingParams.length > 0) {
    diagnostics.push(`Missing required GD&T parameters: ${missingParams.join(", ")}.`);
  } else if (!feasible) {
    diagnostics.push("GD&T ConstrainedZonotope tolerance cone is infeasible.");
  } else if (volumeRetention < minRet) {
    diagnostics.push(`GD&T volume retention ${volumeRetention} below required ${minRet}.`);
  }

  return {
    id: gateId,
    kind: "gdt_zonotope",
    passed,
    score,
    weight,
    weightedScore: score * weight,
    metrics: { feasible, volumeRetention },
    diagnostics,
  };
}

function evaluatePowergridN1Gate(
  gateId: string,
  weight: number,
  config: PowergridN1GateConfig,
  input: RubricEvalInput,
): RlvrGateResult {
  const entry = findFileContent(input.files, input.spec.entryFile) ?? "";
  const gridFile = input.spec.hiddenHarnessFile ?? input.spec.publicHarnessFile;
  const gridRaw = gridFile ? findFileContent(input.files, gridFile) : undefined;
  if (!gridRaw) {
    return {
      id: gateId,
      kind: "powergrid_n1",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: ["Missing power grid topology specification."],
    };
  }

  let submission: PowerDispatchSubmission;
  let gridSpec: SerializedPowerGridSpec;
  try {
    submission = JSON.parse(entry) as PowerDispatchSubmission;
    gridSpec = JSON.parse(applyHiddenOverrides(gridRaw, input.corner?.hiddenOverrides)) as SerializedPowerGridSpec;
  } catch (err: unknown) {
    return {
      id: gateId,
      kind: "powergrid_n1",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: [err instanceof Error ? err.message : String(err)],
    };
  }

  const powerCase = toGenericPowerCase(gridSpec);
  const tolMw = config.toleranceMw ?? 0.5;
  const emergFactor = config.emergencyRatingFactor ?? 1.1;
  const vMin = config.vMinPu ?? 0.95;
  const vMax = config.vMaxPu ?? 1.05;

  // Apply submitted generator setpoints and verify bounds
  let totalGen = 0;
  let boundsOk = true;
  let totalCost = 0;
  const diagnostics: string[] = [];

  for (const gen of powerCase.generators) {
    const subGen = submission.generators?.find((g) => g.bus === gen.i && g.id === gen.id);
    if (!subGen || !Number.isFinite(subGen.pgMw)) {
      boundsOk = false;
      diagnostics.push(`Missing dispatch for generator ${gen.id} at bus ${gen.i}.`);
      continue;
    }
    gen.pg = subGen.pgMw;
    totalGen += gen.pg;
    const pMin = gen.pb ?? 0;
    const pMax = gen.pt ?? 9999;
    if (gen.pg < pMin - 1e-4 || gen.pg > pMax + 1e-4) {
      boundsOk = false;
      diagnostics.push(`Generator ${gen.id} dispatch ${gen.pg.toFixed(2)}MW outside [${pMin}, ${pMax}]MW.`);
    }
    const costCurve = powerCase.generatorCosts?.get(`${gen.i}_${gen.id}`) ?? powerCase.generatorCosts?.get(`${gen.i}`);
    totalCost += (costCurve?.c0 ?? 0) + (costCurve?.c1 ?? 30) * gen.pg + (costCurve?.c2 ?? 0) * gen.pg * gen.pg;
  }

  const totalLoad = powerCase.loads.reduce((acc, l) => acc + (l.status === 0 ? 0 : l.pl), 0);
  const imbalanceMw = Math.abs(totalGen - totalLoad);
  const balanceOk = imbalanceMw <= tolMw;
  if (!balanceOk) {
    diagnostics.push(`Power balance mismatch: gen=${totalGen.toFixed(2)}MW vs load=${totalLoad.toFixed(2)}MW.`);
  }

  // Build PTDF/LODF using @modelscript/simulate/opf invertDense
  const busNumbers = Array.from(powerCase.buses.keys()).sort((a, b) => a - b);
  const busIndexMap = new Map<number, number>();
  for (let i = 0; i < busNumbers.length; i++) busIndexMap.set(busNumbers[i]!, i);
  const N = busNumbers.length;

  let slackIdx = 0;
  let voltageOk = true;
  for (let i = 0; i < N; i++) {
    const b = powerCase.buses.get(busNumbers[i]!)!;
    if (b.ide === 3 || b.ide === 4) slackIdx = i;
    const busVMin = b.vMin ?? vMin;
    const busVMax = b.vMax ?? vMax;
    if (b.vm < busVMin - 1e-4 || b.vm > busVMax + 1e-4) {
      voltageOk = false;
      diagnostics.push(`Bus ${b.i} voltage ${b.vm.toFixed(3)} p.u. outside [${busVMin}, ${busVMax}].`);
    }
  }

  const activeBranches = powerCase.branches.filter((b) => b.st !== 0);
  const nLines = activeBranches.length;
  const nReduced = N - 1;
  const fullToReduced = new Int32Array(N).fill(-1);
  let rIdx = 0;
  for (let i = 0; i < N; i++) {
    if (i !== slackIdx) fullToReduced[i] = rIdx++;
  }

  const BbusReduced = new Float64Array(nReduced * nReduced);
  for (const br of activeBranches) {
    const fi = busIndexMap.get(br.i)!;
    const ti = busIndexMap.get(br.j)!;
    const rf = fullToReduced[fi]!;
    const rt = fullToReduced[ti]!;
    const bSus = 1.0 / (Math.abs(br.x) > 1e-5 ? br.x : 0.01);
    if (rf >= 0) BbusReduced[rf * nReduced + rf]! += bSus;
    if (rt >= 0) BbusReduced[rt * nReduced + rt]! += bSus;
    if (rf >= 0 && rt >= 0) {
      BbusReduced[rf * nReduced + rt]! -= bSus;
      BbusReduced[rt * nReduced + rf]! -= bSus;
    }
  }

  const invB = invertDense(BbusReduced, nReduced);
  const Xbus = new Float64Array(N * N);
  if (invB) {
    for (let i = 0; i < N; i++) {
      const ri = fullToReduced[i]!;
      for (let j = 0; j < N; j++) {
        const rj = fullToReduced[j]!;
        if (ri >= 0 && rj >= 0) Xbus[i * N + j] = invB[ri * nReduced + rj]!;
      }
    }
  }

  // Net bus injections P_inj = P_gen - P_load
  const pInj = new Float64Array(N);
  for (const gen of powerCase.generators) {
    const idx = busIndexMap.get(gen.i);
    if (idx !== undefined) pInj[idx]! += gen.pg;
  }
  for (const load of powerCase.loads) {
    if (load.status === 0) continue;
    const idx = busIndexMap.get(load.i);
    if (idx !== undefined) pInj[idx]! -= load.pl;
  }

  const PTDF = new Float64Array(nLines * N);
  const baseFlows = new Float64Array(nLines);
  let maxBaseOverloadMw = 0;
  for (let l = 0; l < nLines; l++) {
    const br = activeBranches[l]!;
    const fi = busIndexMap.get(br.i)!;
    const ti = busIndexMap.get(br.j)!;
    const bSus = 1.0 / (Math.abs(br.x) > 1e-5 ? br.x : 0.01);
    let flow = 0;
    for (let n = 0; n < N; n++) {
      const ptdfVal = bSus * (Xbus[fi * N + n]! - Xbus[ti * N + n]!);
      PTDF[l * N + n] = ptdfVal;
      flow += ptdfVal * pInj[n]!;
    }
    baseFlows[l] = flow;
    const rateA = br.rateA ?? br.ratea ?? 9999;
    const overload = Math.abs(flow) - rateA;
    if (overload > tolMw) {
      maxBaseOverloadMw = Math.max(maxBaseOverloadMw, overload);
      diagnostics.push(
        `Base thermal overload on branch ${br.i}-${br.j}: ${Math.abs(flow).toFixed(2)}MW > ${rateA.toFixed(2)}MW.`,
      );
    }
  }

  // Screen all non-islanding N-1 branch outages via LODF
  let maxN1OverloadMw = 0;
  let worstContingencyDesc = "";
  for (let k = 0; k < nLines; k++) {
    const brK = activeBranches[k]!;
    const fiK = busIndexMap.get(brK.i)!;
    const tiK = busIndexMap.get(brK.j)!;
    const deltaPtdf = PTDF[k * N + fiK]! - PTDF[k * N + tiK]!;
    if (Math.abs(1.0 - deltaPtdf) <= 1e-4) continue; // Islanding radial line

    const pFlowK = baseFlows[k]!;
    for (let l = 0; l < nLines; l++) {
      if (l === k) continue;
      const brL = activeBranches[l]!;
      const rateA = brL.rateA ?? brL.ratea ?? 9999;
      const rateEmerg =
        brL.rateC && brL.rateC > 0 ? brL.rateC : brL.rateB && brL.rateB > 0 ? brL.rateB : rateA * emergFactor;
      const lodfNum = PTDF[l * N + fiK]! - PTDF[l * N + tiK]!;
      const lodf = lodfNum / (1.0 - deltaPtdf);
      const postFlow = baseFlows[l]! + lodf * pFlowK;
      const viol = Math.abs(postFlow) - rateEmerg;
      if (viol > tolMw && viol > maxN1OverloadMw) {
        maxN1OverloadMw = viol;
        worstContingencyDesc =
          `N-1 violation on ${brL.i}-${brL.j} under outage ${brK.i}-${brK.j}: ` +
          `${Math.abs(postFlow).toFixed(2)}MW > ${rateEmerg.toFixed(2)}MW.`;
      }
    }
  }
  if (worstContingencyDesc) diagnostics.push(worstContingencyDesc);

  // Compare against SCOPF benchmark cost
  const scopfBench = solveDirectScopf(powerCase, {
    generatorCosts: powerCase.generatorCosts,
    emergencyRatingFactor: emergFactor,
    violationToleranceMw: tolMw,
  });
  const refCost = Math.max(1, scopfBench.baseSolution.objectiveValue);
  const costPenalty = totalCost <= refCost * 1.15 ? 1.0 : clamp01((refCost * 1.15) / Math.max(1, totalCost));

  const baseOk = maxBaseOverloadMw <= tolMw;
  const n1Ok = maxN1OverloadMw <= tolMw;
  const passed = boundsOk && balanceOk && voltageOk && baseOk && n1Ok;

  const balScore = balanceOk ? 1.0 : Math.exp(-imbalanceMw / Math.max(5, totalLoad * 0.1));
  const baseScore = baseOk ? 1.0 : Math.exp(-maxBaseOverloadMw / 15);
  const n1Score = n1Ok ? 1.0 : Math.exp(-maxN1OverloadMw / 15);
  const score =
    boundsOk && voltageOk ? clamp01(0.3 * balScore + 0.25 * baseScore + 0.35 * n1Score + 0.1 * costPenalty) : 0.0;

  return {
    id: gateId,
    kind: "powergrid_n1",
    passed,
    score,
    weight,
    weightedScore: score * weight,
    metrics: {
      totalGenMw: Number(totalGen.toFixed(2)),
      totalLoadMw: Number(totalLoad.toFixed(2)),
      imbalanceMw: Number(imbalanceMw.toFixed(3)),
      maxBaseOverloadMw: Number(maxBaseOverloadMw.toFixed(3)),
      maxN1OverloadMw: Number(maxN1OverloadMw.toFixed(3)),
      totalCostPerHr: Number(totalCost.toFixed(2)),
      scopfRefCostPerHr: Number(refCost.toFixed(2)),
    },
    diagnostics,
  };
}

async function evaluateB2bGate(
  gateId: string,
  weight: number,
  config: B2bEquivalenceGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): Promise<RlvrGateResult> {
  const { arena, diagnostics } = await ensureModelicaCompiled(input, undefined, cache);
  const hasErrors = diagnostics.some((d) => d.severity === "error");
  if (!arena || hasErrors) {
    return {
      id: gateId,
      kind: "b2b_equivalence",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: ["Cannot run B2B equivalence check: Modelica compilation/flattening failed."],
    };
  }

  const res = await B2BEquivalenceVerifier.verify(arena, config.referenceTrajectory, {
    tolerance: config.tolerance ?? 0.05,
    relTolerance: config.relTolerance ?? 0.05,
    dt: config.dt ?? 0.02,
    stopTime: config.stopTime ?? 2.0,
    modelIdentifier: input.spec.modelName ?? "MigratedModel",
  });

  const rmse = res.rmse ?? Infinity;
  const nmse = res.nmse ?? Infinity;
  const maxRmse = config.maxRmse ?? 0.02;
  const maxNmse = config.maxNmse ?? 0.01;
  const rmseOk = Number.isFinite(rmse) && rmse <= maxRmse;
  const nmseOk = Number.isFinite(nmse) && nmse <= maxNmse;
  const passed = res.passed && rmseOk && nmseOk;

  const rmseScore = Number.isFinite(rmse)
    ? Math.exp(-Math.max(0, rmse - maxRmse * 0.25) / Math.max(1e-4, maxRmse * 2))
    : 0;
  const nmseScore = Number.isFinite(nmse)
    ? Math.exp(-Math.max(0, nmse - maxNmse * 0.25) / Math.max(1e-4, maxNmse * 2))
    : 0;
  const score = res.testedVariables.length > 0 ? clamp01(0.5 * rmseScore + 0.5 * nmseScore) : 0;

  return {
    id: gateId,
    kind: "b2b_equivalence",
    passed,
    score: passed ? Math.max(score, 0.9) : Math.min(score, 0.75),
    weight,
    weightedScore: (passed ? Math.max(score, 0.9) : Math.min(score, 0.75)) * weight,
    metrics: {
      b2bPassed: res.passed,
      rmse: Number.isFinite(rmse) ? Number(rmse.toFixed(6)) : -1,
      nmse: Number.isFinite(nmse) ? Number(nmse.toFixed(6)) : -1,
      maxError: Number.isFinite(res.maxError) ? Number(res.maxError.toFixed(6)) : -1,
      discrepancies: res.discrepancies.length,
    },
    diagnostics: passed ? [] : [res.summary],
  };
}

function extractMjcfPdGains(xml: string): { kp: number; kd: number } {
  const kpMatch = /\bkp\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(xml);
  const kdMatch = /\b(?:kv|kd)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(xml);
  const kp = kpMatch ? Number.parseFloat(kpMatch[1] ?? kpMatch[2] ?? "") : Number.NaN;
  const kd = kdMatch ? Number.parseFloat(kdMatch[1] ?? kdMatch[2] ?? "") : Number.NaN;
  return {
    kp: Number.isFinite(kp) ? kp : 20,
    kd: Number.isFinite(kd) ? kd : 2.0,
  };
}

function resolveSpaceAnchorFromInput(
  input: RubricEvalInput,
  spaceAnchorFile?: string,
): SpaceAnchorManifest | undefined {
  const candidatePaths = [spaceAnchorFile, "space.anchor.json", "harness/space.anchor.json"].filter((p): p is string =>
    Boolean(p),
  );

  for (const p of candidatePaths) {
    const raw = findFileContent(input.files, p);
    if (raw) {
      const patched = applyHiddenOverrides(raw, input.corner?.hiddenOverrides);
      return parseSpaceAnchorManifest(patched);
    }
  }
  return input.spec.spaceAnchor;
}

async function ensureMujocoSimulated(
  input: RubricEvalInput,
  config: MujocoRolloutGateConfig | undefined,
  cache: EvaluationCache,
): Promise<MujocoRolloutResult | null> {
  if (cache.mujocoSim !== undefined) return cache.mujocoSim;
  const mjcfPath = config?.mjcfFile ?? input.spec.entryFile;
  const rawXml = findFileContent(input.files, mjcfPath);
  if (!rawXml) {
    cache.mujocoSim = null;
    return null;
  }
  const mjcfXml = applyHiddenOverrides(rawXml, input.corner?.hiddenOverrides);
  const spaceAnchor = resolveSpaceAnchorFromInput(input, config?.spaceAnchorFile);
  const parsedPd = extractMjcfPdGains(mjcfXml);
  const ov = input.corner?.paramOverrides ?? {};
  const randomization: MujocoDomainRandomization = {
    ...(typeof ov["massScale"] === "number" ? { massScale: ov["massScale"] } : {}),
    ...(typeof ov["frictionScale"] === "number" ? { frictionScale: ov["frictionScale"] } : {}),
    ...(typeof ov["dampingScale"] === "number" ? { dampingScale: ov["dampingScale"] } : {}),
    ...(typeof ov["actuatorGearScale"] === "number" ? { actuatorGearScale: ov["actuatorGearScale"] } : {}),
    ...(typeof ov["gravityZ"] === "number" ? { gravityZ: ov["gravityZ"] } : {}),
    ...(typeof ov["pushForceX"] === "number" ||
    typeof ov["pushForceY"] === "number" ||
    typeof ov["pushForceZ"] === "number"
      ? {
          pushBody: "trunk",
          pushForce: [
            typeof ov["pushForceX"] === "number" ? ov["pushForceX"] : 0,
            typeof ov["pushForceY"] === "number" ? ov["pushForceY"] : 0,
            typeof ov["pushForceZ"] === "number" ? ov["pushForceZ"] : 0,
          ],
          pushStartSec: 0.25,
          pushDurationSec: 0.35,
        }
      : {}),
  };

  try {
    const sim = await runMujocoRollout({
      mjcfXml,
      spaceAnchor,
      durationSec: config?.durationSec ?? input.spec.simulation?.stopTime ?? 1.2,
      dt: config?.dt ?? input.spec.simulation?.step ?? 0.005,
      randomization,
      controller: {
        kp: config?.kp ?? parsedPd.kp,
        kd: config?.kd ?? parsedPd.kd,
        torqueLimitNm: config?.torqueLimitNm ?? 40,
      },
    });
    cache.mujocoSim = sim;
    cache.modelicaSim = sim;
    return sim;
  } catch {
    cache.mujocoSim = null;
    return null;
  }
}

async function evaluateMujocoRolloutGate(
  gateId: string,
  weight: number,
  config: MujocoRolloutGateConfig,
  input: RubricEvalInput,
  cache: EvaluationCache,
): Promise<RlvrGateResult> {
  const sim = await ensureMujocoSimulated(input, config, cache);
  if (!sim || sim.t.length < 2) {
    return {
      id: gateId,
      kind: "mujoco_rollout",
      passed: false,
      score: 0,
      weight,
      weightedScore: 0,
      metrics: {},
      diagnostics: ["MuJoCo rollout failed or produced insufficient trajectory steps."],
    };
  }

  const diags: string[] = [];
  const zSeries = extractSignalSeries(sim, "base.z") ?? [];
  const minZ = zSeries.length > 0 ? Math.min(...zSeries) : sim.finalBasePos[2];
  const minBaseHeightM = config.minBaseHeightM;
  const heightOk = minBaseHeightM === undefined || minZ >= minBaseHeightM;
  if (!heightOk) {
    diags.push(`Minimum base.z ${minZ.toFixed(4)}m < required ${minBaseHeightM}m.`);
  }

  const maxPeakTorqueNm = config.maxPeakTorqueNm;
  const torqueOk = maxPeakTorqueNm === undefined || sim.peakTorqueNm <= maxPeakTorqueNm;
  if (!torqueOk) {
    diags.push(`Peak torque ${sim.peakTorqueNm.toFixed(2)} Nm > limit ${maxPeakTorqueNm} Nm.`);
  }

  const maxContactForceN = config.maxContactForceN;
  const contactOk = maxContactForceN === undefined || sim.peakContactForceN <= maxContactForceN;
  if (!contactOk) {
    diags.push(`Peak contact force ${sim.peakContactForceN.toFixed(1)} N > limit ${maxContactForceN} N.`);
  }

  const minKeepOutClearanceM = config.minKeepOutClearanceM;
  const clearanceOk = minKeepOutClearanceM === undefined || sim.minKeepOutDistanceM >= minKeepOutClearanceM;
  if (!clearanceOk) {
    diags.push(
      `Minimum keep-out clearance ${sim.minKeepOutDistanceM.toFixed(4)}m < required ${minKeepOutClearanceM}m.`,
    );
  }

  let targetOk = true;
  if (config.targetSignal && config.targetValue !== undefined) {
    const series = extractSignalSeries(sim, config.targetSignal);
    const tol = config.targetTol ?? 0.05;
    if (!series || series.length === 0) {
      targetOk = false;
      diags.push(`Target signal '${config.targetSignal}' missing from MuJoCo rollout.`);
    } else {
      const finalVal = series[series.length - 1]!;
      const err = Math.abs(finalVal - config.targetValue);
      if (err > tol) {
        targetOk = false;
        diags.push(
          `Target signal '${config.targetSignal}' final=${finalVal.toFixed(4)} differs from ${config.targetValue} by ${err.toFixed(4)} > ${tol}.`,
        );
      }
    }
  }

  const checks = [heightOk, torqueOk, contactOk, clearanceOk, targetOk];
  const passedCount = checks.filter(Boolean).length;
  const passed = passedCount === checks.length;
  const score = passed ? 1.0 : clamp01(0.25 + 0.55 * (passedCount / checks.length));

  return {
    id: gateId,
    kind: "mujoco_rollout",
    passed,
    score,
    weight,
    weightedScore: score * weight,
    metrics: {
      steps: sim.t.length,
      backendUsed: sim.backendUsed,
      minBaseHeightM: Number(minZ.toFixed(4)),
      finalBaseZ: Number(sim.finalBasePos[2].toFixed(4)),
      peakTorqueNm: Number(sim.peakTorqueNm.toFixed(4)),
      peakContactForceN: Number(sim.peakContactForceN.toFixed(4)),
      minKeepOutDistanceM: Number(Math.min(999, sim.minKeepOutDistanceM).toFixed(4)),
      totalEnergyJ: Number(sim.totalEnergyJ.toFixed(4)),
    },
    diagnostics: diags,
  };
}

export async function evaluateSinglePassRubric(input: RubricEvalInput): Promise<{
  passed: boolean;
  reward: number;
  rawScore: number;
  rewardHacking: RewardHackingAuditResult;
  gateResults: RlvrGateResult[];
  summary: string;
}> {
  const cache: EvaluationCache = {};
  const gateResults: RlvrGateResult[] = [];
  let rewardHacking: RewardHackingAuditResult = {
    isRewardHacking: false,
    reasons: [],
    requiredSymbolCoverage: 1.0,
  };

  let totalWeight = 0;
  let weightedSum = 0;
  let requiredFailed = false;

  for (const gateSpec of input.spec.rubric.gates) {
    input.sandboxCtx?.consumeFuel(100, `gate:${gateSpec.id}`);
    input.sandboxCtx?.checkDeadline(`gate:${gateSpec.id}`);

    let res: RlvrGateResult;
    switch (gateSpec.kind) {
      case "syntax":
        res = await evaluateSyntaxGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "reward_hacking": {
        const rh = evaluateRewardHackingGate(gateSpec.id, gateSpec.weight, gateSpec.config, input);
        rewardHacking = rh.audit;
        res = rh.gate;
        break;
      }
      case "stl":
        res = await evaluateStlGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "step_response":
        res = await evaluateStepResponseGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "spice_tran":
        res = evaluateSpiceTranGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "spice_op":
        res = evaluateSpiceOpGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "cad_clearance":
        res = evaluateCadClearanceGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "gdt_zonotope":
        res = evaluateGdtZonotopeGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "powergrid_n1":
        res = evaluatePowergridN1Gate(gateSpec.id, gateSpec.weight, gateSpec.config, input);
        break;
      case "b2b_equivalence":
        res = await evaluateB2bGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
      case "mujoco_rollout":
        res = await evaluateMujocoRolloutGate(gateSpec.id, gateSpec.weight, gateSpec.config, input, cache);
        break;
    }

    gateResults.push(res);
    totalWeight += Math.max(0, gateSpec.weight);
    weightedSum += res.weightedScore;
    if (gateSpec.required && !res.passed) {
      requiredFailed = true;
    }
  }

  const rawScore = totalWeight > 0 ? clamp01(weightedSum / totalWeight) : 0;
  let reward = rawScore;
  if (input.spec.rubric.requireNoRewardHacking && rewardHacking.isRewardHacking) {
    reward = 0;
  } else if (requiredFailed) {
    reward = Math.min(rawScore, 0.4);
  }

  reward = Number(reward.toFixed(6));
  const passed = !rewardHacking.isRewardHacking && !requiredFailed && reward >= input.spec.rubric.passThreshold;

  const failedGates = gateResults.filter((g) => !g.passed).map((g) => g.id);
  const summary = passed
    ? `PASS (reward=${reward.toFixed(4)} >= ${input.spec.rubric.passThreshold})`
    : `FAIL (reward=${reward.toFixed(4)}; failed gates: ${failedGates.join(", ") || "reward-hacking"})`;

  return {
    passed,
    reward,
    rawScore: Number(rawScore.toFixed(6)),
    rewardHacking,
    gateResults,
    summary,
  };
}

export async function evaluateRubricVerdict(
  input: RubricEvalInput,
  sandboxMeta: {
    status: RolloutExecutionStatus;
    fuelUsed: number;
    peakMemoryBytes: number;
    elapsedMs: number;
  },
): Promise<RlvrVerdict> {
  const nominal = await evaluateSinglePassRubric(input);

  const cornerResults: NonNullable<RlvrVerdict["cornerResults"]> = [];
  if (input.spec.corners && input.spec.corners.length > 0 && !nominal.rewardHacking.isRewardHacking) {
    for (const corner of input.spec.corners) {
      const cRes = await evaluateSinglePassRubric({
        ...input,
        corner,
      });
      cornerResults.push({
        cornerId: corner.id,
        passed: cRes.passed,
        reward: cRes.reward,
        summary: cRes.summary,
      });
    }
  }

  const allCornersPassed = cornerResults.every((c) => c.passed);
  const cornerMinReward = cornerResults.length > 0 ? Math.min(...cornerResults.map((c) => c.reward)) : nominal.reward;
  const combinedReward =
    cornerResults.length > 0 ? Number((0.65 * nominal.reward + 0.35 * cornerMinReward).toFixed(6)) : nominal.reward;

  const passed = nominal.passed && allCornersPassed && combinedReward >= input.spec.rubric.passThreshold;
  const finalReward = nominal.rewardHacking.isRewardHacking
    ? 0
    : !passed
      ? Math.min(combinedReward, Math.max(0.45, input.spec.rubric.passThreshold - 0.05))
      : combinedReward;

  return {
    passed,
    reward: Number(finalReward.toFixed(6)),
    rawScore: nominal.rawScore,
    rewardHacking: nominal.rewardHacking,
    gateResults: nominal.gateResults,
    cornerResults: cornerResults.length > 0 ? cornerResults : undefined,
    sandboxStatus: sandboxMeta.status,
    fuelUsed: sandboxMeta.fuelUsed,
    peakMemoryBytes: sandboxMeta.peakMemoryBytes,
    elapsedMs: sandboxMeta.elapsedMs,
    summary: passed
      ? `VERIFIED PASS: ${nominal.summary}${cornerResults.length > 0 ? ` across ${cornerResults.length} corners` : ""}`
      : `VERIFIED FAIL: ${nominal.summary}`,
  };
}
