// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/external-contract-bridge
 *
 * Cross-language formal verification bridge for Modelica:
 *   1. Resolves `external "C"` / `external "FORTRAN 77"` functions to
 *      `ExternalRoutineContract` & `RelationalFunctionSummary` (from `@modelscript/runtime`)
 *      so external FFI calls propagate sound interval/relational bounds rather than `⊤`.
 *   2. Exports `PlantReachabilityEnvelope` snapshots from flattened Modelica `DAEBuilder` arenas.
 *   3. Checks `redeclare` behavioral substitutability via `RelationalVerifier`.
 */

import type { Range } from "@modelscript/dsl/utils";
import {
  DaeBltReachabilityEngine,
  DaeIntervalEvaluator,
  DpllTSolver,
  type ExternalRoutineContract,
  type ExternalRoutineInputBound,
  type ExternalRoutineOutputBound,
  type ExternalRoutineRelationalBound,
  type LinearRelationalConstraint,
  type PlantReachabilityEnvelope,
  type RelationalFunctionSummary,
  RelationalSummaryRegistry,
  RelationalVerifier,
} from "@modelscript/formal";
import {
  type ArenaBltResult,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  type ExprNode,
  initBltWasm,
  type NonlinearConstraint,
  NumericalInterval,
  performBltTransformationArena,
  ProofManifestGenerator,
  VarType,
} from "@modelscript/runtime";
import type { Context } from "../context.js";
import { ModelicaErrorCode } from "../errors.js";
import type { CstNodeLike } from "../flattener/expressions/cst-utils.js";
import type { ModelicaFormalDiagnostic } from "./formal-verifier.js";
import { arenaExprToHc4Node } from "./initialization-verifier.js";
import { findCstNodesByType, ModelicaCFGLowerer } from "./modelica-cfg-lowerer.js";

/** Parsed metadata from a Modelica `external "..."` clause. */
export interface ParsedExternalClause {
  language: "c" | "fortran";
  rawLanguage: string;
  routineName: string;
  lhsOutput?: string | undefined;
  argNames: string[];
}

/** Result of applying external routine contracts to a `DAEBuilder` arena. */
export interface ExternalContractApplicationResult {
  resolvedContracts: ExternalRoutineContract[];
  resolvedSummaries: RelationalFunctionSummary[];
  propagatedCallOutputs: Map<string, NumericalInterval>;
  diagnostics: ModelicaFormalDiagnostic[];
}

/** Specification of a component/function behavioral envelope for `redeclare` substitutability checking. */
export interface BehavioralTransferSpec {
  name: string;
  inputVar: string;
  outputVar: string;
  constraints: NonlinearConstraint[];
  inputRange: { min: number; max: number };
  maxDeviation?: number | undefined;
  maxLipschitzConstant?: number | undefined;
}

/** Result of `redeclare` behavioral substitutability verification. */
export interface RedeclareSubstitutabilityResult {
  substitutable: boolean;
  baseName: string;
  redeclaredName: string;
  diagnostics: ModelicaFormalDiagnostic[];
  summary: string;
}

function makeExtDiag(
  def: (typeof ModelicaErrorCode)[keyof typeof ModelicaErrorCode],
  className: string,
  category: ModelicaFormalDiagnostic["category"],
  range: Range | null,
  args: string[],
): ModelicaFormalDiagnostic {
  return {
    code: def.code,
    rule: def.rule,
    severity: def.severity,
    message: (def.message as (...a: string[]) => string)(...args),
    range,
    className,
    category,
  };
}

/**
 * Parses a Modelica external declaration string (e.g. `external "C" y = foo(x);` or
 * `external "FORTRAN 77" dgemm_(...);`) into structured metadata.
 */
export function parseExternalDeclaration(
  externalDecl: string,
  fallbackRoutineName: string,
): ParsedExternalClause | null {
  const cleaned = externalDecl.trim();
  if (!cleaned) return null;

  const langMatch = /\bexternal\s+"([^"]+)"(?:\s+([\s\S]*))?/i.exec(cleaned);
  if (!langMatch) return null;

  const rawLanguage = langMatch[1]!.trim();
  const lowerLang = rawLanguage.toLowerCase();
  let language: "c" | "fortran" | null = null;
  if (lowerLang === "c") language = "c";
  else if (lowerLang.startsWith("fortran")) language = "fortran";
  if (!language) return null;

  const rest = (langMatch[2] ?? "").replace(/;\s*$/, "").trim();
  let routineName = fallbackRoutineName;
  let lhsOutput: string | undefined;
  let argNames: string[] = [];

  const callMatch = /^(?:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/.exec(rest);
  if (callMatch) {
    lhsOutput = callMatch[1];
    routineName = callMatch[2]!;
    argNames = callMatch[3]!
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);
  }

  return { language, rawLanguage, routineName, lhsOutput, argNames };
}

function parseSimpleLinearRelation(exprText: string): Record<string, number> | null {
  const coeffs: Record<string, number> = {};
  const normalized = exprText.replace(/\s+/g, "").replace(/-/g, "+-");
  const parts = normalized.split("+").filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    const m = /^([+-]?(?:[0-9]+(?:\.[0-9]+)?)?)?\*?([A-Za-z_][A-Za-z0-9_]*)$/.exec(part);
    if (!m) return null;
    const rawCoeff = m[1];
    const coeff =
      rawCoeff === undefined || rawCoeff === "" || rawCoeff === "+" ? 1 : rawCoeff === "-" ? -1 : Number(rawCoeff);
    if (!Number.isFinite(coeff)) return null;
    const v = m[2]!;
    coeffs[v] = (coeffs[v] ?? 0) + coeff;
  }
  return coeffs;
}

/** Built-in certified envelopes for standard C / Fortran math kernels. */
const BUILTIN_EXTERNAL_DEFAULTS: Record<
  string,
  { outLow: number; outHigh: number; maxFloatError: number; guarantees: string[] }
> = {
  sin: { outLow: -1, outHigh: 1, maxFloatError: 1e-15, guarantees: ["output in [-1, 1]"] },
  cos: { outLow: -1, outHigh: 1, maxFloatError: 1e-15, guarantees: ["output in [-1, 1]"] },
  tanh: { outLow: -1, outHigh: 1, maxFloatError: 1e-15, guarantees: ["output in [-1, 1]"] },
  sqrt: { outLow: 0, outHigh: 1e12, maxFloatError: 1e-15, guarantees: ["output >= 0"] },
  fabs: { outLow: 0, outHigh: 1e12, maxFloatError: 0, guarantees: ["output >= 0"] },
  abs: { outLow: 0, outHigh: 1e12, maxFloatError: 0, guarantees: ["output >= 0"] },
  exp: { outLow: 0, outHigh: 1e12, maxFloatError: 1e-14, guarantees: ["output > 0"] },
};

/**
 * Resolves a Modelica external function `DAEBuilder` (or CST declaration) to a
 * standardized {@link ExternalRoutineContract}.
 */
export function resolveExternalRoutineContract(
  fnDae: DAEBuilder,
  fnName: string,
  classCst?: CstNodeLike | null,
  overrideContract?: ExternalRoutineContract,
): ExternalRoutineContract | null {
  if (overrideContract) return overrideContract;
  const extDecl = fnDae.externalDecl;
  const parsed = extDecl ? parseExternalDeclaration(extDecl, fnName) : null;
  if (!parsed) return null;

  const evaluator = new DaeIntervalEvaluator(fnDae, { checkAttributes: true });
  const inputs: ExternalRoutineInputBound[] = [];
  const outputs: ExternalRoutineOutputBound[] = [];
  const assumptions: string[] = [];
  const guarantees: string[] = [];
  const relationalBounds: ExternalRoutineRelationalBound[] = [];

  for (let v = 0; v < fnDae.varCount; v++) {
    if (fnDae.isVarRemoved(v) || fnDae.isVarVirtual(v)) continue;
    const vName = fnDae.getVarName(v);
    const caus = fnDae.getVarCausality(v);
    const minE = fnDae.getVarAttr(v, "min");
    const maxE = fnDae.getVarAttr(v, "max");
    const unitE = fnDae.getVarAttr(v, "unit");
    const lo = minE !== undefined ? evaluator.evaluateExpr(minE).interval.low : -1e6;
    const hi = maxE !== undefined ? evaluator.evaluateExpr(maxE).interval.high : 1e6;
    const unit =
      unitE !== undefined && fnDae.getExprKind(unitE) === ExprKind.StringLiteral
        ? (fnDae.interner.resolve(fnDae.getExprData1(unitE)) ?? undefined)
        : undefined;

    if (caus === Causality.Input) {
      const safeLo = Number.isFinite(lo) ? lo : -1e6;
      const safeHi = Number.isFinite(hi) ? hi : 1e6;
      inputs.push({ name: vName, low: safeLo, high: safeHi, ...(unit ? { unit } : {}) });
      if (minE !== undefined || maxE !== undefined) {
        assumptions.push(`${vName} in [${safeLo}, ${safeHi}]`);
      }
    } else if (caus === Causality.Output) {
      const builtin = BUILTIN_EXTERNAL_DEFAULTS[parsed.routineName.toLowerCase()];
      const safeLo = Number.isFinite(lo) ? lo : (builtin?.outLow ?? -1e6);
      const safeHi = Number.isFinite(hi) ? hi : (builtin?.outHigh ?? 1e6);
      outputs.push({
        name: vName,
        low: safeLo,
        high: safeHi,
        maxFloatError: builtin?.maxFloatError ?? 1e-12,
        ...(unit ? { unit } : {}),
      });
      if (minE !== undefined || maxE !== undefined) {
        guarantees.push(`${vName} in [${safeLo}, ${safeHi}]`);
      } else if (builtin) {
        guarantees.push(...builtin.guarantees);
      }
    }
  }

  // Parse optional `__ModelScript_contract` / `__ModelScript_relational` annotations from CST
  if (classCst) {
    for (const mod of findCstNodesByType(classCst, "element_modification")) {
      const nm = (
        mod.childForFieldName?.("name") ?? mod.children?.find((c: CstNodeLike) => c.type === "name")
      )?.text?.trim();
      if (nm === "__ModelScript_contract" || nm === "__ModelScript_relational") {
        const modNode =
          mod.childForFieldName?.("modification") ?? mod.children?.find((c: CstNodeLike) => c.type === "modification");
        const raw = modNode?.text?.trim() ?? "";
        const eqPos = raw.indexOf("=");
        let txt = eqPos >= 0 ? raw.slice(eqPos + 1).trim() : raw;
        if (txt.startsWith('"') && txt.endsWith('"') && txt.length >= 2) txt = txt.slice(1, -1);
        for (const clause of txt
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)) {
          const rm = /^(.+?)\s*(<=|>=|==)\s*(-?[0-9]+(?:\.[0-9]+)?)$/.exec(clause);
          if (rm) {
            relationalBounds.push({
              expr: rm[1]!.trim(),
              relation: rm[2]! as "<=" | ">=" | "==",
              rhs: Number(rm[3]!),
            });
            guarantees.push(clause);
          }
        }
      }
    }
  }

  const allValidBounds =
    inputs.every((i) => Number.isFinite(i.low) && Number.isFinite(i.high) && i.low <= i.high) &&
    outputs.every((o) => Number.isFinite(o.low) && Number.isFinite(o.high) && o.low <= o.high);

  const hasExplicitOutputSpec = outputs.some((o) => o.low > -1e6 || o.high < 1e6) || relationalBounds.length > 0;

  const contractBase = {
    routineName: parsed.routineName,
    sourceLanguage: parsed.language,
    inputs,
    outputs,
    relationalBounds,
    assumptions,
    guarantees,
    isCertifiedSafe:
      allValidBounds && (hasExplicitOutputSpec || parsed.routineName.toLowerCase() in BUILTIN_EXTERNAL_DEFAULTS),
  };

  return {
    ...contractBase,
    proofDigest: ProofManifestGenerator.hashContent(JSON.stringify(contractBase)),
  };
}

/**
 * Converts an {@link ExternalRoutineContract} into a `@modelscript/runtime`
 * {@link RelationalFunctionSummary} suitable for {@link RelationalSummaryRegistry}.
 */
export function externalContractToRelationalSummary(
  contract: ExternalRoutineContract,
  modelicaFnName?: string,
): RelationalFunctionSummary {
  const firstOut = contract.outputs[0];
  const returnVar = firstOut?.name ?? "return";
  const returnInterval = firstOut ? new NumericalInterval(firstOut.low, firstOut.high) : NumericalInterval.TOP;

  const relationalConstraints: LinearRelationalConstraint[] = [];
  for (const rb of contract.relationalBounds) {
    const coeffs = parseSimpleLinearRelation(rb.expr);
    if (!coeffs) continue;
    if (rb.relation === "<=" || rb.relation === "==") {
      relationalConstraints.push({ coeffs, rhs: rb.rhs, kind: rb.relation });
    } else if (rb.relation === ">=") {
      const negCoeffs: Record<string, number> = {};
      for (const [k, v] of Object.entries(coeffs)) negCoeffs[k] = -v;
      relationalConstraints.push({ coeffs: negCoeffs, rhs: -rb.rhs, kind: "<=" });
    }
  }

  const floatTransfers =
    firstOut?.maxFloatError !== undefined
      ? contract.inputs.map((inp) => ({
          paramName: inp.name,
          maxInputErrorScale: 1,
          additiveRoundingError: firstOut.maxFloatError!,
          precision: "float64" as const,
        }))
      : undefined;

  return {
    name: modelicaFnName ?? contract.routineName,
    language: contract.sourceLanguage,
    params: contract.inputs.map((inp, index) => ({
      name: inp.name,
      index,
      requiredInterval: new NumericalInterval(inp.low, inp.high),
    })),
    returnInterval,
    returnVar,
    indexBase: contract.sourceLanguage === "fortran" ? 1 : 0,
    relationalConstraints,
    ...(floatTransfers && floatTransfers.length > 0 ? { floatTransfers } : {}),
  };
}

/**
 * Registry bridging Modelica `external "C"` / `external "FORTRAN 77"` declarations
 * with `@modelscript/runtime` {@link ExternalRoutineContract} and {@link RelationalSummaryRegistry}.
 */
export class ExternalContractRegistry {
  public readonly summaries = new RelationalSummaryRegistry();
  private readonly contracts = new Map<string, ExternalRoutineContract>();

  registerContract(contract: ExternalRoutineContract, modelicaAlias?: string): void {
    this.contracts.set(contract.routineName, contract);
    if (modelicaAlias) {
      this.contracts.set(modelicaAlias, contract);
    }
    const summary = externalContractToRelationalSummary(contract, modelicaAlias ?? contract.routineName);
    this.summaries.registerRelational(summary);
    if (modelicaAlias && modelicaAlias !== contract.routineName) {
      this.summaries.registerRelational(externalContractToRelationalSummary(contract, contract.routineName));
    }
  }

  getContract(name: string): ExternalRoutineContract | undefined {
    return this.contracts.get(name);
  }

  getRelationalSummary(name: string): RelationalFunctionSummary | undefined {
    return this.summaries.getRelational(name);
  }
}

/**
 * Resolves external `"C"` and `"FORTRAN 77"` routines in `arena` (and optional `classCst`),
 * applies their {@link RelationalFunctionSummary} bounds to call sites instead of falling back
 * to `⊤`, and reports input contract violations.
 */
export function applyExternalContractsToArena(
  arena: DAEBuilder,
  className: string,
  classRange: Range | null = null,
  classCst: CstNodeLike | null = null,
  registry: ExternalContractRegistry = new ExternalContractRegistry(),
): ExternalContractApplicationResult {
  const resolvedContracts: ExternalRoutineContract[] = [];
  const resolvedSummaries: RelationalFunctionSummary[] = [];
  const propagatedCallOutputs = new Map<string, NumericalInterval>();
  const diagnostics: ModelicaFormalDiagnostic[] = [];
  const seenFunctions = new Set<string>();

  for (const [key, fnDae] of arena.functions.entries()) {
    const fnName = typeof key === "string" ? key : (arena.interner.resolve(key) ?? "");
    if (!fnName || seenFunctions.has(fnName)) continue;
    if (!fnDae.externalDecl) continue;
    seenFunctions.add(fnName);

    const existing = registry.getContract(fnName);
    const contract = resolveExternalRoutineContract(fnDae, fnName, classCst, existing);
    if (!contract) continue;

    registry.registerContract(contract, fnName);
    resolvedContracts.push(contract);
    const summary = registry.getRelationalSummary(fnName);
    if (summary) resolvedSummaries.push(summary);
  }

  // Also scan CST for external function definitions not present in arena.functions
  if (classCst) {
    for (const extNode of findCstNodesByType(classCst, "external_clause")) {
      const extText = String(extNode.text ?? "");
      const parsed = parseExternalDeclaration(extText, className);
      if (!parsed) continue;
      if (!registry.getContract(parsed.routineName) && !registry.getContract(className)) {
        const contract = resolveExternalRoutineContract(arena, className, classCst);
        if (contract) {
          registry.registerContract(contract, className);
          resolvedContracts.push(contract);
          const summary = registry.getRelationalSummary(className);
          if (summary) resolvedSummaries.push(summary);
        }
      }
    }
  }

  if (resolvedContracts.length === 0) {
    return { resolvedContracts, resolvedSummaries, propagatedCallOutputs, diagnostics };
  }

  const evaluator = new DaeIntervalEvaluator(arena, { checkAttributes: true });
  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq)) continue;
    const ek = arena.getEqKind(eq);
    if (ek !== EqKind.Simple && ek !== EqKind.InitialSimple) continue;
    const lhs = arena.getEqLhs(eq);
    const rhs = arena.getEqRhs(eq);
    if (lhs < 0 || rhs < 0 || arena.getExprKind(rhs) !== ExprKind.Call) continue;

    const callee = arena.interner.resolve(arena.getExprData1(rhs)) ?? "";
    const summary =
      registry.getRelationalSummary(callee) ?? registry.getRelationalSummary(callee.split(".").pop() ?? "");
    if (!summary) continue;

    const argc = arena.getExprRight(rhs);
    const callerIntervals = new Map<string, NumericalInterval>();
    const argMapping: Record<string, string> = {};

    for (let i = 0; i < argc; i++) {
      const argExprId = i === 0 ? arena.getExprLeft(rhs) : arena.getExprLeft(rhs + i);
      const paramName = summary.params[i]?.name ?? `arg${i}`;
      const callerArgName = `__call_arg_${i}_${paramName}`;
      argMapping[paramName] = callerArgName;
      callerIntervals.set(callerArgName, evaluator.evaluateExpr(argExprId).interval);
    }

    const lhsVarIdx = arena.getExprKind(lhs) === ExprKind.Name ? arena.lookupVariable(arena.getExprData1(lhs)) : -1;
    const lhsName = lhsVarIdx >= 0 ? arena.getVarName(lhsVarIdx) : `eq#${eq}`;
    const appRes = registry.summaries.applyRelationalSummary(summary.name, callerIntervals, undefined, undefined, {
      argMapping,
      returnVar: lhsName,
    });

    if (appRes.found) {
      if (!appRes.returnInterval.isTop() && !appRes.returnInterval.isBottom()) {
        propagatedCallOutputs.set(lhsName, appRes.returnInterval);
        if (lhsVarIdx >= 0) {
          evaluator.setVarBound(lhsVarIdx, appRes.returnInterval);
        }
      }
      if (!appRes.satisfiedPreconditions) {
        diagnostics.push(
          makeExtDiag(
            ModelicaErrorCode.FORMAL_FUNCTION_POSTCONDITION_VIOLATION,
            className,
            "abstract-interpretation",
            classRange,
            [
              callee,
              `external precondition on '${appRes.violatedParams.join(", ")}'`,
              `caller argument interval violates declared contract bounds of external routine '${callee}'`,
            ],
          ),
        );
      }
    }
  }

  return { resolvedContracts, resolvedSummaries, propagatedCallOutputs, diagnostics };
}

/**
 * Exports a standardized `@modelscript/runtime` {@link PlantReachabilityEnvelope}
 * from a flattened Modelica `DAEBuilder` arena using `DaeIntervalEvaluator` and
 * `DaeBltReachabilityEngine`.
 */
export async function exportPlantReachabilityEnvelope(
  arena: DAEBuilder,
  className: string,
  options?: {
    timeHorizon?: number | undefined;
    budgetMs?: number | undefined;
    cctLowerBoundSec?: number | undefined;
    passivityMargin?: number | undefined;
  },
): Promise<PlantReachabilityEnvelope> {
  const evaluator = new DaeIntervalEvaluator(arena, { checkAttributes: true });
  const stateBounds: Record<string, { low: number; high: number }> = {};
  const safetyMargins: Record<string, number> = {};
  let isCertifiedSafe = true;

  const stateVars = new Set<number>();
  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq)) continue;
    const scan = (eid: number): void => {
      if (eid < 0) return;
      const k = arena.getExprKind(eid);
      if (k === ExprKind.Der) {
        const inner = arena.getExprData1(eid);
        if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
          const vIdx = arena.lookupVariable(arena.getExprData1(inner));
          if (vIdx >= 0) stateVars.add(vIdx);
        }
      } else if (k === ExprKind.Binary) {
        scan(arena.getExprLeft(eid));
        scan(arena.getExprRight(eid));
      } else if (k === ExprKind.Negate || k === ExprKind.Unary) {
        scan(arena.getExprLeft(eid));
      }
    };
    scan(arena.getEqLhs(eq));
    scan(arena.getEqRhs(eq));
  }

  const initialBounds = new Map<number, NumericalInterval>();
  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq)) continue;
    if (arena.getEqKind(eq) === EqKind.InitialSimple || arena.isEqInitial?.(eq)) {
      const lhs = arena.getEqLhs(eq);
      const rhs = arena.getEqRhs(eq);
      if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name && rhs >= 0) {
        const vIdx = arena.lookupVariable(arena.getExprData1(lhs));
        if (vIdx >= 0) {
          const iv = evaluator.evaluateExpr(rhs).interval;
          if (!iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
            initialBounds.set(vIdx, iv);
          }
        }
      }
    }
  }
  for (const sv of stateVars) {
    if (!initialBounds.has(sv)) {
      const st = arena.getVarStartValue(sv);
      if (Number.isFinite(st)) {
        initialBounds.set(sv, new NumericalInterval(st, st));
      }
    }
  }

  let solvedBounds = new Map<number, NumericalInterval>();
  if (arena.eqCount > 0 && arena.varCount > 0 && stateVars.size > 0) {
    try {
      await initBltWasm();
      const blt: ArenaBltResult = performBltTransformationArena(arena, stateVars);
      const reach = new DaeBltReachabilityEngine(arena, {
        initialBounds,
        timeHorizon: options?.timeHorizon ?? 1.0,
        budgetMs: options?.budgetMs ?? 2000,
        evaluatorOptions: { checkAttributes: true },
      }).verify(blt);
      solvedBounds = reach.variableBounds;
      if (reach.continuousReachResult?.verdict.kind === "violated") {
        isCertifiedSafe = false;
      }
      if (reach.issues.some((i) => i.kind === "min_bound_violation" || i.kind === "max_bound_violation")) {
        isCertifiedSafe = false;
      }
    } catch {
      // Fallback to direct evaluator bounds below
    }
  }

  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v) || arena.isVarVirtual(v)) continue;
    if (arena.getVarType(v) !== VarType.Real) continue;
    const vName = arena.getVarName(v);
    if (!vName || vName.startsWith("$") || vName.includes(".der(")) continue;

    let iv = solvedBounds.get(v);
    if (!iv || iv.isBottom() || iv.isTop()) {
      const bindExpr = arena.getVarBindingExpr(v) ?? arena.getVarExpression(v);
      if (bindExpr !== undefined && bindExpr >= 0) {
        iv = evaluator.evaluateExpr(bindExpr).interval;
      } else {
        iv = evaluator.getVarBound(v);
      }
    }

    if (iv && !iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
      stateBounds[vName] = { low: iv.low, high: iv.high };
      const minE = arena.getVarAttr(v, "min");
      const maxE = arena.getVarAttr(v, "max");
      const minLo = minE !== undefined ? evaluator.evaluateExpr(minE).interval.low : -Infinity;
      const maxHi = maxE !== undefined ? evaluator.evaluateExpr(maxE).interval.high : Infinity;
      const margins: number[] = [];
      if (Number.isFinite(minLo)) margins.push(iv.low - minLo);
      if (Number.isFinite(maxHi)) margins.push(maxHi - iv.high);
      if (margins.length > 0) {
        const m = Math.min(...margins);
        safetyMargins[vName] = m;
        if (m < -1e-9) isCertifiedSafe = false;
      }
    }
  }

  const payload = {
    sourceLanguage: "modelica" as const,
    systemName: className,
    stateBounds,
    safetyMargins,
    ...(options?.cctLowerBoundSec !== undefined ? { cctLowerBoundSec: options.cctLowerBoundSec } : {}),
    ...(options?.passivityMargin !== undefined ? { passivityMargin: options.passivityMargin } : {}),
    isCertifiedSafe,
  };

  return {
    ...payload,
    proofDigest: ProofManifestGenerator.hashContent(JSON.stringify(payload)),
  };
}

function tagExprNode(expr: ExprNode, suffix: string): ExprNode {
  switch (expr.kind) {
    case "var":
      return { kind: "var", name: `${expr.name}${suffix}` };
    case "const":
      return expr;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return { kind: expr.kind, child: tagExprNode(expr.child, suffix) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return { kind: expr.kind, left: tagExprNode(expr.left, suffix), right: tagExprNode(expr.right, suffix) };
    case "call":
      return { kind: "call", fn: expr.fn, args: expr.args.map((a) => tagExprNode(a, suffix)) };
  }
}

/**
 * Verifies behavioral substitutability between a `replaceable` / `constrainedby` base
 * specification and a `redeclare` replacement using `RelationalVerifier` and `DpllTSolver`.
 */
export function verifyRedeclareBehavioralSubstitutability(
  baseSpec: BehavioralTransferSpec,
  redeclSpec: BehavioralTransferSpec,
  ownerClassName: string,
  range: Range | null = null,
): RedeclareSubstitutabilityResult {
  const diagnostics: ModelicaFormalDiagnostic[] = [];
  const verifier = new RelationalVerifier();

  // 1. Observational determinism on replacement
  const detRes = verifier.verifyObservationalDeterminism(
    [redeclSpec.inputVar],
    [redeclSpec.outputVar],
    redeclSpec.constraints,
  );
  if (detRes.status === "VIOLATED") {
    diagnostics.push(
      makeExtDiag(
        ModelicaErrorCode.FORMAL_FUNCTION_RELATIONAL_VIOLATION,
        ownerClassName,
        "abstract-interpretation",
        range,
        [redeclSpec.name, `redeclare-determinism(${baseSpec.name} -> ${redeclSpec.name})`, detRes.summary],
      ),
    );
  }

  // 2. Lipschitz envelope check when requested
  if (redeclSpec.maxLipschitzConstant !== undefined || baseSpec.maxLipschitzConstant !== undefined) {
    const targetL = redeclSpec.maxLipschitzConstant ?? baseSpec.maxLipschitzConstant!;
    const lipRes = verifier.verifyLipschitz(
      redeclSpec.inputVar,
      redeclSpec.outputVar,
      redeclSpec.constraints,
      targetL,
      baseSpec.inputRange,
    );
    if (lipRes.status === "VIOLATED") {
      diagnostics.push(
        makeExtDiag(
          ModelicaErrorCode.FORMAL_FUNCTION_RELATIONAL_VIOLATION,
          ownerClassName,
          "abstract-interpretation",
          range,
          [
            redeclSpec.name,
            `redeclare-lipschitz(${baseSpec.name} -> ${redeclSpec.name} <= ${targetL})`,
            lipRes.summary,
          ],
        ),
      );
    }
  }

  // 3. Relational input-output refinement: on shared input (x_base == x_redecl), |y_base - y_redecl| <= maxDeviation
  const maxDev = redeclSpec.maxDeviation ?? baseSpec.maxDeviation ?? 1e-3;
  const baseTagged = baseSpec.constraints.map((c): NonlinearConstraint => ({
    expr: tagExprNode(c.expr, "_base"),
    rel: c.rel,
    rhs: c.rhs,
  }));
  const redeclTagged = redeclSpec.constraints.map((c): NonlinearConstraint => ({
    expr: tagExprNode(c.expr, "_redecl"),
    rel: c.rel,
    rhs: c.rhs,
  }));

  const sharedInputBounds: NonlinearConstraint[] = [
    { expr: { kind: "var", name: `${baseSpec.inputVar}_base` }, rel: ">=", rhs: baseSpec.inputRange.min },
    { expr: { kind: "var", name: `${baseSpec.inputVar}_base` }, rel: "<=", rhs: baseSpec.inputRange.max },
    {
      expr: {
        kind: "sub",
        left: { kind: "var", name: `${baseSpec.inputVar}_base` },
        right: { kind: "var", name: `${redeclSpec.inputVar}_redecl` },
      },
      rel: "==",
      rhs: 0,
    },
  ];

  const checkDeviationExceeds = (sign: 1 | -1): boolean => {
    const diffExpr: ExprNode =
      sign === 1
        ? {
            kind: "sub",
            left: { kind: "var", name: `${redeclSpec.outputVar}_redecl` },
            right: { kind: "var", name: `${baseSpec.outputVar}_base` },
          }
        : {
            kind: "sub",
            left: { kind: "var", name: `${baseSpec.outputVar}_base` },
            right: { kind: "var", name: `${redeclSpec.outputVar}_redecl` },
          };
    const allCons: NonlinearConstraint[] = [
      ...baseTagged,
      ...redeclTagged,
      ...sharedInputBounds,
      { expr: diffExpr, rel: ">=", rhs: maxDev + 1e-3 },
    ];
    const theoryLits = new Map<number, NonlinearConstraint>();
    const clauses: number[][] = [];
    allCons.forEach((c, idx) => {
      theoryLits.set(idx + 1, c);
      clauses.push([idx + 1]);
    });
    const res = new DpllTSolver({ clauses, theoryLiterals: theoryLits, useNlsat: true, delta: 1e-5 }).solve();
    return res.status === "DELTA_SAT";
  };

  if (checkDeviationExceeds(1) || checkDeviationExceeds(-1)) {
    diagnostics.push(
      makeExtDiag(
        ModelicaErrorCode.FORMAL_FUNCTION_RELATIONAL_VIOLATION,
        ownerClassName,
        "abstract-interpretation",
        range,
        [
          redeclSpec.name,
          `redeclare-substitutability(${baseSpec.name} -> ${redeclSpec.name})`,
          `redeclared output '${redeclSpec.outputVar}' deviates from base '${baseSpec.name}.${baseSpec.outputVar}' beyond tolerance ${maxDev}`,
        ],
      ),
    );
  }

  return {
    substitutable: diagnostics.length === 0,
    baseName: baseSpec.name,
    redeclaredName: redeclSpec.name,
    diagnostics,
    summary:
      diagnostics.length === 0
        ? `VERIFIED: '${redeclSpec.name}' is behaviorally substitutable for '${baseSpec.name}'.`
        : `VIOLATED: '${redeclSpec.name}' violates behavioral substitutability for '${baseSpec.name}'.`,
  };
}

function extractArenaTransferSpec(
  arena: DAEBuilder,
  className: string,
  classCst?: CstNodeLike | null,
): BehavioralTransferSpec | null {
  const evaluator = new DaeIntervalEvaluator(arena, { checkAttributes: true });
  let inputVar: string | null = null;
  let outputVar: string | null = null;
  let minLo = -10;
  let maxHi = 10;

  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const caus = arena.getVarCausality(v);
    const vn = arena.getVarName(v);
    if (caus === Causality.Input && !inputVar) {
      inputVar = vn;
      const minE = arena.getVarAttr(v, "min");
      const maxE = arena.getVarAttr(v, "max");
      if (minE !== undefined) {
        const iv = evaluator.evaluateExpr(minE).interval;
        if (!iv.isBottom() && Number.isFinite(iv.low)) minLo = iv.low;
      }
      if (maxE !== undefined) {
        const iv = evaluator.evaluateExpr(maxE).interval;
        if (!iv.isBottom() && Number.isFinite(iv.high)) maxHi = iv.high;
      }
    } else if (caus === Causality.Output && !outputVar) {
      outputVar = vn;
    }
  }
  if (!inputVar || !outputVar) return null;

  const constraints: NonlinearConstraint[] = [];
  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq) || arena.getEqKind(eq) !== EqKind.Simple) continue;
    const lNode = arenaExprToHc4Node(arena, arena.getEqLhs(eq));
    const rNode = arenaExprToHc4Node(arena, arena.getEqRhs(eq));
    if (lNode && rNode) {
      constraints.push({ expr: { kind: "sub", left: lNode, right: rNode }, rel: "==", rhs: 0 });
    }
  }

  // Fallback to algorithm assignments when a function/block uses an algorithm section
  if (constraints.length === 0 && classCst) {
    const algSections = findCstNodesByType(classCst, "algorithm_section");
    if (algSections.length > 0) {
      const stmts = ModelicaCFGLowerer.extractStatementsFromCst(algSections[0]!, algSections[0]!.startIndex ?? 0);
      for (const st of stmts) {
        if (st.kind === "assignment" && st.targetVar && st.valExpr) {
          const parsed = parseSimplePolyExpr(st.valExpr);
          if (parsed) {
            constraints.push({
              expr: { kind: "sub", left: { kind: "var", name: st.targetVar.trim() }, right: parsed },
              rel: "==",
              rhs: 0,
            });
          }
        }
      }
    }
  }

  if (constraints.length === 0) return null;
  return { name: className, inputVar, outputVar, constraints, inputRange: { min: minLo, max: maxHi } };
}

function parseSimplePolyExpr(txt: string): ExprNode | null {
  const s = txt.trim();
  if (/^-?[0-9]+(?:\.[0-9]+)?$/.test(s)) return { kind: "const", value: Number(s) };
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return { kind: "var", name: s };
  const addSub = /^(.+?)\s*([+-])\s*([^+-]+)$/.exec(s);
  if (addSub) {
    const l = parseSimplePolyExpr(addSub[1]!);
    const r = parseSimplePolyExpr(addSub[3]!);
    if (l && r) return { kind: addSub[2] === "+" ? "add" : "sub", left: l, right: r };
  }
  const mulDiv = /^(.+?)\s*([*/])\s*([^*/]+)$/.exec(s);
  if (mulDiv) {
    const l = parseSimplePolyExpr(mulDiv[1]!);
    const r = parseSimplePolyExpr(mulDiv[3]!);
    if (l && r) return { kind: mulDiv[2] === "*" ? "mul" : "div", left: l, right: r };
  }
  return null;
}

/**
 * Scans `classCst` inside `context` for `redeclare` clauses whose base/constraining
 * and replacement classes can both be flattened, verifying behavioral substitutability via
 * {@link verifyRedeclareBehavioralSubstitutability}.
 */
export function checkClassRedeclareSubstitutability(
  context: Context,
  ownerClassName: string,
  classCst: CstNodeLike | null | undefined,
  classRange: Range | null,
): ModelicaFormalDiagnostic[] {
  if (!classCst) return [];
  const diagnostics: ModelicaFormalDiagnostic[] = [];
  const rawText = typeof classCst.text === "string" ? classCst.text : "";
  if (!rawText.includes("redeclare")) return [];

  const db = context.queryEngine.toQueryDB();
  const redeclareMatches = rawText.matchAll(
    /\bredeclare\s+(?:model|block|function|record)?\s*([A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  );
  const replaceableMatches = [
    ...rawText.matchAll(
      /\breplaceable\s+(?:model|block|function|record)?\s*([A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+constrainedby\s+([A-Za-z_][A-Za-z0-9_.]*))?/g,
    ),
  ];

  for (const rm of redeclareMatches) {
    const newType = rm[1]!;
    const compName = rm[2]!;
    // Find base type from replaceable/constrainedby declaration or inherited class
    let baseType: string | null = null;
    for (const pm of replaceableMatches) {
      if (pm[2] === compName) {
        baseType = pm[3] ?? pm[1]!;
        break;
      }
    }
    if (!baseType) continue;

    const baseSym = context.queryEngine.index.byName.get(baseType.split(".").pop() ?? baseType)?.[0];
    const newSym = context.queryEngine.index.byName.get(newType.split(".").pop() ?? newType)?.[0];
    if (baseSym === undefined || newSym === undefined) continue;

    const baseEntry = context.queryEngine.index.symbols.get(baseSym);
    const newEntry = context.queryEngine.index.symbols.get(newSym);
    if (!baseEntry || !newEntry) continue;

    const baseArena = context.flattenArena(baseType, baseEntry.id, baseEntry.resourceId, { omcCompatibility: false });
    const newArena = context.flattenArena(newType, newEntry.id, newEntry.resourceId, { omcCompatibility: false });
    if (!baseArena || !newArena) continue;

    const baseCst = db.cstNode(baseEntry.id) as CstNodeLike | null;
    const newCst = db.cstNode(newEntry.id) as CstNodeLike | null;
    const baseSpec = extractArenaTransferSpec(baseArena, baseType, baseCst);
    const newSpec = extractArenaTransferSpec(newArena, newType, newCst);
    if (!baseSpec || !newSpec) continue;

    const res = verifyRedeclareBehavioralSubstitutability(baseSpec, newSpec, ownerClassName, classRange);
    diagnostics.push(...res.diagnostics);
  }

  return diagnostics;
}
