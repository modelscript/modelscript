// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Contract & Relational Summary Exporter for C Routines.
 *
 * Exports verified `ExternalRoutineContract` and `RelationalFunctionSummary` objects
 * from analyzed C routines (`verifyCRoutine` / `verifyCRoutineCFG` or direct
 * `CStmt[]` + `ReducedProductState` + `FloatErrorEnv`), bundling input intervals,
 * output intervals, outward-rounded `maxFloatError`, Octagon/TVPI relational bounds,
 * and a deterministic SHA-256 `proofDigest`.
 */

import {
  FloatErrorEnv,
  FloatErrorValue,
  ReducedProductState,
  synthesizeRelationalSummaryFromState,
  type ExternalRoutineContract,
  type ExternalRoutineInputBound,
  type ExternalRoutineOutputBound,
  type ExternalRoutineRelationalBound,
  type FloatPrecision,
  type FloatTransferBound,
  type LinearRelationalConstraint,
  type ParamContract,
  type RelationalFunctionSummary,
  type VerificationSummary,
} from "@modelscript/formal";
import { NumericalInterval, ProofManifestGenerator } from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";
import { preprocessCSegment } from "../preprocessor.js";
import { CtoCFGLowerer } from "./c-cfg-lowerer.js";
import { verifyCRoutine, verifyCRoutineCFG, type CVerificationOptions, type CVerificationResult } from "./verifier.js";

export interface CExportSummaryOptions extends CVerificationOptions {
  /** Routine name override (defaults to the target function name or `"c_routine"`). */
  routineName?: string | undefined;
  /** Output/return variable name used in exported contracts (defaults to `"__return__"`). */
  returnVar?: string | undefined;
  /** Pre-computed `CVerificationResult` (when exporting from existing analysis results). */
  verificationResult?: CVerificationResult | undefined;
  /** Pre-computed `VerificationSummary` from `FixpointSolver`. */
  cfgSummary?: VerificationSummary | undefined;
  /** Pre-computed converged `ReducedProductState` at routine exit. */
  finalState?: ReducedProductState | undefined;
  /** Pre-computed `FloatErrorEnv` (overrides `finalState.floatErrors` when supplied). */
  floatErrors?: FloatErrorEnv | undefined;
  /** Optional physical units by input/output variable name (e.g. `{ err: "rad/s" }`). */
  units?: Record<string, string> | undefined;
  /** Additional output variable names to include in `ExternalRoutineContract.outputs`. */
  outputVars?: string[] | undefined;
}

export interface CStateSummaryInput {
  /** Routine name for the exported contract and relational summary. */
  routineName?: string | undefined;
  /** Parsed C routine statements (`CStmt[]`). */
  stmts: CStmt[];
  /** Converged `ReducedProductState` (Intervals + Octagon + TVPI + Congruence + FloatError). */
  state: ReducedProductState;
  /** Optional `FloatErrorEnv` override (defaults to `state.floatErrors`). */
  floatErrors?: FloatErrorEnv | undefined;
  /** Optional pre-computed `CVerificationResult` (runs `verifyCRoutine(stmts)` if omitted). */
  verificationResult?: CVerificationResult | undefined;
  /** Optional pre-computed `VerificationSummary`. */
  cfgSummary?: VerificationSummary | undefined;
  /** Optional verification options (e.g. `inputIntervals`, `floatPrecision`, `floatErrorTolerance`). */
  options?: CExportSummaryOptions | undefined;
}

export interface CRoutineSummaryExport {
  readonly routineName: string;
  readonly contract: ExternalRoutineContract;
  readonly relationalSummary: RelationalFunctionSummary;
  readonly proofDigest: string;
  readonly maxFloatError: number;
  readonly verificationResult: CVerificationResult;
  readonly cfgSummary?: VerificationSummary | undefined;
  readonly finalState: ReducedProductState;
  readonly floatErrors: FloatErrorEnv;
}

function collectPortAccessesFromExpr(expr: CExpr | undefined, reads: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "port":
      reads.add(expr.portName);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectPortAccessesFromExpr(expr.expr, reads);
      break;
    case "binary":
      collectPortAccessesFromExpr(expr.left, reads);
      collectPortAccessesFromExpr(expr.right, reads);
      break;
    case "subscript":
      collectPortAccessesFromExpr(expr.indexExpr, reads);
      break;
    case "ternary":
      collectPortAccessesFromExpr(expr.cond, reads);
      collectPortAccessesFromExpr(expr.thenExpr, reads);
      collectPortAccessesFromExpr(expr.elseExpr, reads);
      break;
    case "math":
    case "call":
      for (const a of expr.args) collectPortAccessesFromExpr(a, reads);
      break;
    default:
      break;
  }
}

function collectPortAccesses(stmts: readonly CStmt[], reads: Set<string>, writes: Set<string>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "decl":
        collectPortAccessesFromExpr(s.init, reads);
        if (s.initElements) {
          for (const el of s.initElements) collectPortAccessesFromExpr(el, reads);
        }
        break;
      case "assign":
        if (s.target.type === "port") {
          writes.add(s.target.portName);
        } else if (s.target.type === "subscript") {
          collectPortAccessesFromExpr(s.target.indexExpr, reads);
        }
        collectPortAccessesFromExpr(s.expr, reads);
        break;
      case "return":
        collectPortAccessesFromExpr(s.expr, reads);
        break;
      case "call":
        for (const a of s.args) collectPortAccessesFromExpr(a, reads);
        break;
      case "if":
        collectPortAccessesFromExpr(s.condition, reads);
        collectPortAccesses(s.thenBody, reads, writes);
        if (s.elseBody) collectPortAccesses(s.elseBody, reads, writes);
        break;
      case "while":
      case "doWhile":
        collectPortAccessesFromExpr(s.condition, reads);
        collectPortAccesses(s.body, reads, writes);
        break;
      case "for":
        if (s.init) collectPortAccesses([s.init], reads, writes);
        collectPortAccessesFromExpr(s.condition, reads);
        if (s.step) collectPortAccesses([s.step], reads, writes);
        collectPortAccesses(s.body, reads, writes);
        break;
      case "switch":
        collectPortAccessesFromExpr(s.expr, reads);
        for (const c of s.cases) collectPortAccesses(c.body, reads, writes);
        break;
      case "block":
      case "func":
        collectPortAccesses(s.body, reads, writes);
        break;
      default:
        break;
    }
  }
}

function isFloatCType(varType: string): boolean {
  return /\b(float|double|real_t)\b/i.test(varType);
}

function resolveFloatPrecisionKind(prec: FloatPrecision): "float64" | "float32" | "fixed" {
  if (prec === "float32") return "float32";
  if (prec === "float64") return "float64";
  return "fixed";
}

function formatLinearExpr(coeffs: Readonly<Record<string, number>>): string {
  const entries = Object.entries(coeffs)
    .filter(([, c]) => Math.abs(c) > 1e-12)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "0";
  return entries
    .map(([name, coeff], idx) => {
      const absCoeff = Math.abs(coeff);
      const term = absCoeff === 1 ? name : `${Number(absCoeff.toPrecision(12))}*${name}`;
      if (idx === 0) {
        return coeff < 0 ? `-${term}` : term;
      }
      return coeff < 0 ? ` - ${term}` : ` + ${term}`;
    })
    .join("");
}

function formatRelationalBound(b: ExternalRoutineRelationalBound): string {
  return `${b.expr} ${b.relation} ${b.rhs}`;
}

function extractExitStateFromSummary(
  cfgSummary: VerificationSummary,
  stmts: readonly CStmt[],
  routineName: string,
): ReducedProductState | undefined {
  // Prefer `func_exit_<name>` if present, otherwise exit block(s)
  const lowerer = new CtoCFGLowerer();
  const cfg = lowerer.lower([...stmts]);
  for (const [bId, block] of cfg.blocks.entries()) {
    if (block.label === `func_exit_${routineName}`) {
      const st = cfgSummary.blockExitStates.get(bId) ?? cfgSummary.blockEntryStates.get(bId);
      if (st && !st.isBottom()) return st;
    }
  }
  for (const exitId of cfg.exitBlockIds) {
    const st = cfgSummary.blockExitStates.get(exitId) ?? cfgSummary.blockEntryStates.get(exitId);
    if (st && !st.isBottom()) return st;
  }
  let lastNonBottom: ReducedProductState | undefined;
  for (const st of cfgSummary.blockExitStates.values()) {
    if (!st.isBottom()) lastNonBottom = st;
  }
  return lastNonBottom;
}

function computeProofDigest(payload: Record<string, unknown>): string {
  const canonicalJson = JSON.stringify(payload, (_key, val: unknown) => {
    if (val === Infinity) return "Infinity";
    if (val === -Infinity) return "-Infinity";
    if (typeof val === "number" && Number.isNaN(val)) return "NaN";
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = (val as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return val;
  });
  return ProofManifestGenerator.hashContent(canonicalJson);
}

function parseCInput(
  sourceOrAst: string | CStmt[],
  options: CExportSummaryOptions,
): { stmts: CStmt[]; optionsWithSource: CExportSummaryOptions } {
  if (typeof sourceOrAst !== "string") {
    return { stmts: sourceOrAst, optionsWithSource: options };
  }
  const prep = preprocessCSegment(sourceOrAst);
  const preservedLines = sourceOrAst
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  const stmts = parseCScript(preservedLines);
  return {
    stmts,
    optionsWithSource: {
      ...options,
      source: options.source ?? sourceOrAst,
      ...(options.numRealStates === undefined && prep.numRealStates > 0 ? { numRealStates: prep.numRealStates } : {}),
      ...(options.numIntStates === undefined && prep.numIntStates > 0 ? { numIntStates: prep.numIntStates } : {}),
    },
  };
}

function buildSummaryExportCore(
  stmts: CStmt[],
  state: ReducedProductState,
  floatErrors: FloatErrorEnv,
  verificationResult: CVerificationResult,
  cfgSummary: VerificationSummary | undefined,
  options: CExportSummaryOptions,
): CRoutineSummaryExport {
  const targetFunc =
    stmts.find(
      (s): s is Extract<CStmt, { kind: "func" }> =>
        s.kind === "func" && (options.routineName === undefined || s.name === options.routineName),
    ) ?? stmts.find((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");

  const routineName = options.routineName ?? targetFunc?.name ?? "c_routine";
  const portReads = new Set<string>();
  const portWrites = new Set<string>();
  collectPortAccesses(targetFunc ? targetFunc.body : stmts, portReads, portWrites);

  const paramNames = new Set<string>();
  const paramContracts: ParamContract[] = [];
  const inputs: ExternalRoutineInputBound[] = [];

  if (targetFunc) {
    targetFunc.params.forEach((p, idx) => {
      paramNames.add(p.name);
      const optIv = options.inputIntervals?.[p.name];
      const stateIv = state.intervals.get(p.name);
      const resIv = verificationResult.intervals.get(p.name);
      const low =
        optIv?.min ?? (stateIv && !stateIv.isTop() && !stateIv.isBottom() ? stateIv.low : (resIv?.min ?? -Infinity));
      const high =
        optIv?.max ?? (stateIv && !stateIv.isTop() && !stateIv.isBottom() ? stateIv.high : (resIv?.max ?? Infinity));
      const unit = options.units?.[p.name];

      const intervalObj = new NumericalInterval(low, high);
      paramContracts.push({
        name: p.name,
        index: idx,
        ...(p.isPointer ? { requiresNonNull: true } : {}),
        ...(!intervalObj.isTop() && !intervalObj.isBottom() ? { requiredInterval: intervalObj } : {}),
      });
      inputs.push({
        name: p.name,
        low,
        high,
        ...(unit ? { unit } : {}),
      });
    });
  }

  // Include $Port reads and explicit inputIntervals not already listed as parameters
  for (const pName of portReads) {
    if (paramNames.has(pName)) continue;
    paramNames.add(pName);
    const optIv = options.inputIntervals?.[pName];
    const stateIv = state.intervals.get(pName);
    const low = optIv?.min ?? (!stateIv.isTop() && !stateIv.isBottom() ? stateIv.low : -Infinity);
    const high = optIv?.max ?? (!stateIv.isTop() && !stateIv.isBottom() ? stateIv.high : Infinity);
    const unit = options.units?.[pName];
    const intervalObj = new NumericalInterval(low, high);
    paramContracts.push({
      name: pName,
      index: paramContracts.length,
      ...(!intervalObj.isTop() && !intervalObj.isBottom() ? { requiredInterval: intervalObj } : {}),
    });
    inputs.push({ name: pName, low, high, ...(unit ? { unit } : {}) });
  }

  if (options.inputIntervals) {
    for (const [k, iv] of Object.entries(options.inputIntervals)) {
      if (paramNames.has(k)) continue;
      paramNames.add(k);
      const unit = options.units?.[k];
      paramContracts.push({
        name: k,
        index: paramContracts.length,
        requiredInterval: new NumericalInterval(iv.min, iv.max),
      });
      inputs.push({ name: k, low: iv.min, high: iv.max, ...(unit ? { unit } : {}) });
    }
  }

  // Determine return/output variable(s)
  const internalReturnKey =
    state.intervals.get("__return__").isTop() && options.returnVar ? options.returnVar : "__return__";
  const outputReturnName =
    options.returnVar ??
    (portWrites.size > 0 && state.intervals.get("__return__").isTop() ? Array.from(portWrites)[0]! : "__return__");

  const syncedState =
    floatErrors !== state.floatErrors
      ? new ReducedProductState(
          state.intervals,
          state.octagon,
          state.varIndices,
          state.arraySegments,
          state.isBottomState,
          state.tvpi,
          state.memory,
          state.knownBits,
          state.typestate,
          floatErrors,
          state.congruence,
        )
      : state;

  const lookupFloatError = (varKey: string): FloatErrorValue => {
    if (floatErrors.has(varKey)) return floatErrors.get(varKey);
    if (verificationResult.floatErrors?.has(varKey)) return verificationResult.floatErrors.get(varKey);
    return FloatErrorValue.top(options.floatPrecision ?? floatErrors.defaultPrecision);
  };

  const outputs: ExternalRoutineOutputBound[] = [];
  let maxFloatError = 0;
  let anyOutputNaNOrInf = false;

  const addOutputVar = (stateKey: string, publicName: string, isFloatHint: boolean): void => {
    const stateIv = syncedState.intervals.get(stateKey);
    const resIv = verificationResult.intervals.get(stateKey);
    const low = !stateIv.isTop() && !stateIv.isBottom() ? stateIv.low : (resIv?.min ?? -Infinity);
    const high = !stateIv.isTop() && !stateIv.isBottom() ? stateIv.high : (resIv?.max ?? Infinity);
    const fe = lookupFloatError(stateKey);

    let errBound = 0;
    if (!fe.isTop()) {
      if (fe.canBeNaN || fe.canBeInf) {
        anyOutputNaNOrInf = true;
      }
      if (fe.hasFiniteRealRange()) {
        errBound = fe.maxAbsError;
      } else if (fe.canBeNaN || fe.canBeInf) {
        errBound = Infinity;
      }
    } else if (isFloatHint && Number.isFinite(low) && Number.isFinite(high)) {
      const prec = options.floatPrecision ?? "float64";
      const approx = FloatErrorValue.interval(low, high, prec);
      errBound = approx.maxAbsError;
    }

    if (errBound > maxFloatError) {
      maxFloatError = errBound;
    }

    const unit = options.units?.[publicName] ?? options.units?.[stateKey];
    outputs.push({
      name: publicName,
      low,
      high,
      maxFloatError: errBound,
      ...(unit ? { unit } : {}),
    });
  };

  const hasReturnVal =
    !syncedState.intervals.get(internalReturnKey).isTop() ||
    verificationResult.intervals.has(internalReturnKey) ||
    Boolean(targetFunc && targetFunc.returnType.trim().toLowerCase() !== "void");

  if (hasReturnVal) {
    const isFloatRet = targetFunc ? isFloatCType(targetFunc.returnType) : false;
    addOutputVar(internalReturnKey, outputReturnName, isFloatRet);
  }

  for (const pOut of portWrites) {
    const key = syncedState.intervals.get(`$${pOut}`).isTop() ? pOut : `$${pOut}`;
    if (outputReturnName === pOut && hasReturnVal) continue;
    addOutputVar(key, pOut, true);
  }

  if (options.outputVars) {
    for (const v of options.outputVars) {
      if (outputs.some((o) => o.name === v)) continue;
      addOutputVar(v, v, true);
    }
  }

  // Synthesize base relational summary first so we can derive linear sensitivities for floatTransfers
  const rawSummary = synthesizeRelationalSummaryFromState({
    name: routineName,
    state: syncedState,
    params: paramContracts,
    returnVar: internalReturnKey,
    language: "c",
    indexBase: 0,
  });

  // Compute FloatTransferBound entries from relational constraints & output float error
  const floatTransfers: FloatTransferBound[] = [];
  const primaryOutFe = lookupFloatError(internalReturnKey);
  const outPrecision = resolveFloatPrecisionKind(
    !primaryOutFe.isTop() ? primaryOutFe.precision : (options.floatPrecision ?? floatErrors.defaultPrecision),
  );
  const outErr = outputs[0]?.maxFloatError ?? maxFloatError;

  for (const p of paramContracts) {
    let scale = 1;
    const retCoeffConstraint = rawSummary.relationalConstraints.find(
      (c) =>
        c.kind === "==" &&
        Math.abs(c.coeffs[internalReturnKey] ?? 0) > 1e-12 &&
        Math.abs(c.coeffs[p.name] ?? 0) > 1e-12,
    );
    if (retCoeffConstraint) {
      const retC = retCoeffConstraint.coeffs[internalReturnKey]!;
      const paramC = retCoeffConstraint.coeffs[p.name]!;
      scale = Math.abs(paramC / retC);
    }
    floatTransfers.push({
      paramName: p.name,
      maxInputErrorScale: scale,
      additiveRoundingError: Number.isFinite(outErr) ? outErr : 0,
      precision: outPrecision,
    });
  }

  // Remap internal "__return__" -> outputReturnName if caller requested custom returnVar
  const remapVarName = (name: string): string => (name === internalReturnKey ? outputReturnName : name);

  const remappedConstraints: LinearRelationalConstraint[] = rawSummary.relationalConstraints.map((c) => {
    const coeffs: Record<string, number> = {};
    for (const [k, v] of Object.entries(c.coeffs)) {
      coeffs[remapVarName(k)] = v;
    }
    return { coeffs, rhs: c.rhs, kind: c.kind };
  });

  const relationalSummary: RelationalFunctionSummary = {
    ...rawSummary,
    returnVar: outputReturnName,
    relationalConstraints: remappedConstraints,
    ...(floatTransfers.length > 0 ? { floatTransfers } : {}),
  };

  const relationalBounds: ExternalRoutineRelationalBound[] = remappedConstraints.map((c) => ({
    expr: formatLinearExpr(c.coeffs),
    relation: c.kind,
    rhs: c.rhs,
  }));

  const assumptions: string[] = [];
  for (const inp of inputs) {
    if (Number.isFinite(inp.low) && Number.isFinite(inp.high)) {
      assumptions.push(`${inp.low} <= ${inp.name} && ${inp.name} <= ${inp.high}`);
    } else if (Number.isFinite(inp.low)) {
      assumptions.push(`${inp.name} >= ${inp.low}`);
    } else if (Number.isFinite(inp.high)) {
      assumptions.push(`${inp.name} <= ${inp.high}`);
    }
    const matchingParam = targetFunc?.params.find((p) => p.name === inp.name);
    if (matchingParam && isFloatCType(matchingParam.type)) {
      assumptions.push(`isfinite(${inp.name})`);
    }
    if (matchingParam?.isPointer) {
      assumptions.push(`${matchingParam.name} != NULL`);
    }
  }

  const guarantees: string[] = [];
  for (const out of outputs) {
    if (Number.isFinite(out.low) && Number.isFinite(out.high)) {
      guarantees.push(`${out.low} <= ${out.name} && ${out.name} <= ${out.high}`);
    }
    if (out.maxFloatError !== undefined && Number.isFinite(out.maxFloatError)) {
      guarantees.push(`maxFloatError(${out.name}) <= ${out.maxFloatError}`);
    }
  }
  for (const rb of relationalBounds) {
    guarantees.push(formatRelationalBound(rb));
  }

  const hasCfgBugs = cfgSummary !== undefined && (cfgSummary.definiteBugCount > 0 || cfgSummary.potentialBugCount > 0);
  const isCertifiedSafe = verificationResult.verified && !hasCfgBugs && !anyOutputNaNOrInf;

  const digestPayload = {
    routineName,
    sourceLanguage: "c",
    inputs,
    outputs,
    relationalBounds,
    assumptions,
    guarantees,
    isCertifiedSafe,
  };
  const proofDigest = computeProofDigest(digestPayload);

  const contract: ExternalRoutineContract = {
    routineName,
    sourceLanguage: "c",
    inputs,
    outputs,
    relationalBounds,
    assumptions,
    guarantees,
    isCertifiedSafe,
    proofDigest,
  };

  return {
    routineName,
    contract,
    relationalSummary,
    proofDigest,
    maxFloatError,
    verificationResult,
    ...(cfgSummary ? { cfgSummary } : {}),
    finalState: syncedState,
    floatErrors,
  };
}

/**
 * Exports a verified `ExternalRoutineContract`, `RelationalFunctionSummary`, and SHA-256
 * `proofDigest` directly from pre-analyzed C routine artifacts (`CStmt[]` + `ReducedProductState` + `FloatErrorEnv`).
 */
export function exportCRoutineFromState(input: CStateSummaryInput): CRoutineSummaryExport {
  const options: CExportSummaryOptions = {
    ...input.options,
    ...(input.routineName ? { routineName: input.routineName } : {}),
  };
  const verificationResult = input.verificationResult ?? verifyCRoutine(input.stmts, options);
  const floatErrors = input.floatErrors ?? input.state.floatErrors;
  return buildSummaryExportCore(input.stmts, input.state, floatErrors, verificationResult, input.cfgSummary, options);
}

/**
 * Analyzes a C source string or `CStmt[]` AST via `verifyCRoutineCFG` and exports both an
 * `ExternalRoutineContract` and a `RelationalFunctionSummary` with `maxFloatError` and SHA-256 `proofDigest`.
 */
export function exportCRoutineSummary(
  sourceOrAst: string | CStmt[],
  options: CExportSummaryOptions = {},
): CRoutineSummaryExport {
  const { stmts, optionsWithSource } = parseCInput(sourceOrAst, options);

  if (optionsWithSource.finalState && optionsWithSource.verificationResult) {
    return buildSummaryExportCore(
      stmts,
      optionsWithSource.finalState,
      optionsWithSource.floatErrors ?? optionsWithSource.finalState.floatErrors,
      optionsWithSource.verificationResult,
      optionsWithSource.cfgSummary,
      optionsWithSource,
    );
  }

  const cfgOut = verifyCRoutineCFG(stmts, optionsWithSource);
  const targetFunc =
    stmts.find(
      (s): s is Extract<CStmt, { kind: "func" }> =>
        s.kind === "func" && (optionsWithSource.routineName === undefined || s.name === optionsWithSource.routineName),
    ) ?? stmts.find((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");
  const resolvedName = optionsWithSource.routineName ?? targetFunc?.name ?? "c_routine";

  const finalState =
    optionsWithSource.finalState ??
    extractExitStateFromSummary(cfgOut.summary, stmts, resolvedName) ??
    ReducedProductState.top(32);

  const floatErrors =
    optionsWithSource.floatErrors ??
    (finalState.floatErrors && !isFloatEnvTop(finalState.floatErrors)
      ? finalState.floatErrors
      : (cfgOut.routineResult.floatErrors ?? finalState.floatErrors));

  return buildSummaryExportCore(
    stmts,
    finalState,
    floatErrors,
    optionsWithSource.verificationResult ?? cfgOut.routineResult,
    optionsWithSource.cfgSummary ?? cfgOut.summary,
    optionsWithSource,
  );
}

function isFloatEnvTop(env: FloatErrorEnv): boolean {
  for (const [, v] of env.entries()) {
    if (!v.isTop()) return false;
  }
  return true;
}

/**
 * Convenience wrapper returning only the exported `ExternalRoutineContract` for a C routine.
 */
export function exportCRoutineContract(
  sourceOrAst: string | CStmt[],
  options: CExportSummaryOptions = {},
): ExternalRoutineContract {
  return exportCRoutineSummary(sourceOrAst, options).contract;
}

/**
 * Convenience wrapper returning only the synthesized `RelationalFunctionSummary` for a C routine.
 */
export function exportCRoutineRelationalSummary(
  sourceOrAst: string | CStmt[],
  options: CExportSummaryOptions = {},
): RelationalFunctionSummary {
  return exportCRoutineSummary(sourceOrAst, options).relationalSummary;
}
