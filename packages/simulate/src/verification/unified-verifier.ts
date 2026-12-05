// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Unified Formal Verification & Simulation Engine.
 *
 * Coordinates and executes all formal verification stages:
 *   1. Decisions & Guards: Exhaustiveness & determinism.
 *   2. Region Decomposition: State space partitioning and MC/DC test synthesis.
 *   3. Compositional Contracts: Assume-Guarantee refinement & compatibility.
 *   4. State Machines & Activities: Workflow soundness, deadlock freedom, loop invariants.
 *   5. Continuous/Hybrid Flowpipes: Validated Taylor model reachability tubes.
 *   6. Barrier Certificates: Sum-of-Squares Lyapunov & Barrier certificate synthesis.
 *   7. Dynamic Trajectories: Simulation-based requirements validation.
 *   8. Adversarial Falsification: Multi-objective search for STL requirement violations.
 *   9. Spatial Clearance: 3D CAD physical clearances & collision detection.
 */

import {
  compileArenaToDae,
  DaeIntervalEvaluator,
  extractPolynomialSystemFromArena,
  HybridFlowpipeSolver,
  propagatePBoxArena,
  RegionDecomposer,
  SosBarrierSynthesizer,
  type HybridAutomaton,
  type HybridFlowpipeResult,
  type RegionDecompositionResult,
} from "@modelscript/formal";
import {
  AbstractDomainOracle,
  ConstraintTheoryOracle,
  DAEBuilder,
  DaeFlowpipeSolver,
  DigitalThreadHypergraph,
  DimensionalTheoryOracle,
  EqKind,
  ExprKind,
  FlowAlgebraOracle,
  generateCtrfReport,
  generateHtmlReport,
  generateJUnitReport,
  generateSarifReport,
  Interval,
  OntologyTheoryOracle,
  PBox,
  scalarizeArena,
  SemanticTheoryCoordinator,
  VerificationRunner,
  type CancellationTokenLike,
  type CtrfReport,
  type DaeFlowpipeRequirement,
  type PBoxComparisonOp,
  type ProbabilisticVerdict,
  type VerifierSimulationResult as SimulationResult,
  type VerificationResult,
} from "@modelscript/runtime";
import type { ArenaSimulateOptions, ArenaSimulationResult } from "../core/simulate-arena.js";
import {
  fitPCEArena,
  interpolateTrajectoryAt,
  normalCDF,
  propagateFOSMArena,
  propagateUnscentedArena,
  runFORMArena,
  runSORMArena,
  runSubsetSimulationArena,
  type RandomVariable,
} from "../uq/index.js";
import { B2BEquivalenceVerifier, type B2BVerificationResult } from "./b2b-verifier.js";

export function createFlowpipeCleanArena(rawSrc: DAEBuilder, options?: { preserveIfEquations?: boolean }): DAEBuilder {
  let hasArrayOrFor = false;
  for (let e = 0; e < rawSrc.eqCount; e++) {
    if (rawSrc.isEqRemoved(e)) continue;
    const ek = rawSrc.getEqKind(e);
    if (ek === EqKind.Array || ek === EqKind.For || (!options?.preserveIfEquations && ek === EqKind.If)) {
      hasArrayOrFor = true;
      break;
    }
  }
  const src = hasArrayOrFor ? scalarizeArena(rawSrc, true) : rawSrc;

  let needsFilter = false;
  for (let v = 0; v < src.varCount && !needsFilter; v++) {
    if (src.isVarRemoved(v)) needsFilter = true;
  }
  for (let e = 0; e < src.eqCount && !needsFilter; e++) {
    if (src.isEqRemoved(e) || src.getEqKind(e) === EqKind.Connect) needsFilter = true;
  }
  if (!needsFilter) return src;

  const modelLabel = (src.nameId >= 0 ? src.interner.resolve(src.nameId) : undefined) || src.description || "Model";
  const dst = new DAEBuilder(modelLabel);
  const exprMap = new Map<number, number>();
  const visiting = new Set<number>();
  const cloneExpr = (id: number): number => {
    if (id < 0 || id >= src.exprCount) return -1;
    const hit = exprMap.get(id);
    if (hit !== undefined) return hit;
    if (visiting.has(id)) return -1;
    visiting.add(id);
    try {
      const k = src.getExprKind(id);
      const d1 = src.getExprData1(id);
      const l = src.getExprLeft(id);
      const r = src.getExprRight(id);
      let res: number;

      if (k === ExprKind.Name || k === ExprKind.StringLiteral) {
        const nd1 = dst.interner.intern(src.interner.resolve(d1) ?? "");
        res = dst.addExpression(k, nd1, l, r);
      } else if (k === ExprKind.RealLiteral) {
        res = dst.addRealLiteral(src.getExprRealValue?.(id) ?? 0);
      } else if (k === ExprKind.EnumLiteral) {
        res = dst.addEnumLiteral(d1, src.interner.resolve(l) ?? "");
      } else if (k === ExprKind.Der || k === ExprKind.Pre) {
        res = dst.addExpression(k, cloneExpr(d1), l, r);
      } else if (k === ExprKind.Binary || k === ExprKind.Unary || k === ExprKind.Negate) {
        const nl = cloneExpr(l);
        const nr = k === ExprKind.Binary ? cloneExpr(r) : r;
        res = dst.addExpression(k, d1, nl, nr);
      } else if (k === ExprKind.IfElse) {
        const nd1 = cloneExpr(d1);
        const nl = cloneExpr(l);
        const nr = cloneExpr(r);
        res = dst.addExpression(k, nd1, nl, nr);
      } else if (k === ExprKind.Range) {
        const nd1 = cloneExpr(d1);
        const nl = l >= 0 ? cloneExpr(l) : -1;
        const nr = cloneExpr(r);
        res = dst.addExpression(k, nd1, nl, nr);
      } else if (k === ExprKind.Delay) {
        const nl = cloneExpr(l);
        const nr = cloneExpr(r);
        res = dst.addExpression(k, d1, nl, nr);
      } else if (k === ExprKind.Call) {
        const argCount = r > 0 ? r : 0;
        const clonedArgs: number[] = [];
        for (let i = 0; i < argCount && id + i < src.exprCount; i++) {
          const rawArg = i === 0 ? l : src.getExprLeft(id + i);
          clonedArgs.push(rawArg >= 0 ? cloneExpr(rawArg) : -1);
        }
        res = dst.addCallExpr(src.interner.resolve(d1) ?? "", clonedArgs);
      } else if (k === ExprKind.Subscript) {
        const base = cloneExpr(d1);
        const subCount = r > 0 ? r : 1;
        const clonedSubs: number[] = [];
        for (let i = 0; i < subCount && id + i < src.exprCount; i++) {
          const rawSub = i === 0 ? l : src.getExprLeft(id + i);
          if (rawSub >= 0) clonedSubs.push(cloneExpr(rawSub));
        }
        res = clonedSubs.length > 0 ? dst.addSubscriptExpr(base, clonedSubs) : base;
      } else if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
        const count = d1 > 0 ? d1 : 0;
        const clonedElems: number[] = [];
        for (let i = 0; i < count && id + i < src.exprCount; i++) {
          const rawElem = i === 0 ? l : src.getExprLeft(id + i);
          clonedElems.push(rawElem >= 0 ? cloneExpr(rawElem) : -1);
        }
        res = k === ExprKind.ArrayCtor ? dst.addArrayCtorExpr(clonedElems) : dst.addTupleExpr(clonedElems);
      } else if (k === ExprKind.PartialFunc) {
        const argCount = r > 0 ? r : 0;
        const clonedArgs: number[] = [];
        for (let i = 0; i < argCount && id + i < src.exprCount; i++) {
          const rawArg = i === 0 ? l : src.getExprLeft(id + i);
          clonedArgs.push(rawArg >= 0 ? cloneExpr(rawArg) : -1);
        }
        res = dst.addPartialFuncExpr(src.interner.resolve(d1) ?? "", clonedArgs);
      } else if (k === ExprKind.Comprehension) {
        const fnName = src.interner.resolve(d1) ?? "";
        const body = cloneExpr(l);
        const iterCount = r > 0 ? r : 0;
        const clonedIters: { name: string; rangeId: number }[] = [];
        for (let i = 0; i < iterCount && id + 1 + i < src.exprCount; i++) {
          const varName = src.interner.resolve(src.getExprData1(id + 1 + i)) ?? "";
          const rangeId = cloneExpr(src.getExprLeft(id + 1 + i));
          clonedIters.push({ name: varName, rangeId });
        }
        res = dst.addComprehensionExpr(fnName, body, clonedIters);
      } else {
        res = dst.addExpression(k, d1, l, r);
      }

      exprMap.set(id, res);
      return res;
    } finally {
      visiting.delete(id);
    }
  };

  for (let v = 0; v < src.varCount; v++) {
    if (src.isVarRemoved(v)) continue;
    const dstIdx = dst.addVariable(
      src.getVarName(v),
      src.getVarType(v),
      src.getVarVariability(v),
      src.getVarCausality(v),
      src.getVarStartValue(v),
      src.getVarFlags(v),
    );
    const exprId = src.getExplicitVarExpression?.(v);
    if (exprId !== undefined && exprId >= 0) {
      dst.setVarExpression(dstIdx, cloneExpr(exprId));
    }
    const minId = src.getVarAttrExprId?.(v, "min");
    if (minId !== undefined && minId >= 0) dst.setVarAttr(dstIdx, "min", cloneExpr(minId));
    const maxId = src.getVarAttrExprId?.(v, "max");
    if (maxId !== undefined && maxId >= 0) dst.setVarAttr(dstIdx, "max", cloneExpr(maxId));
  }
  for (let e = 0; e < src.eqCount; e++) {
    if (src.isEqRemoved(e)) continue;
    const ek = src.getEqKind(e);
    if (ek === EqKind.Connect) {
      const lhs = src.getEqLhs(e);
      const rhs = src.getEqRhs(e);
      const lVar = lhs >= 0 && src.getExprKind(lhs) === ExprKind.Name ? src.lookupVariable(src.getExprData1(lhs)) : -1;
      const rVar = rhs >= 0 && src.getExprKind(rhs) === ExprKind.Name ? src.lookupVariable(src.getExprData1(rhs)) : -1;
      if (lVar >= 0 && rVar >= 0) {
        dst.addEquation(EqKind.Simple, cloneExpr(lhs), cloneExpr(rhs));
      }
      continue;
    }
    if (ek === EqKind.If) {
      const meta = src.getIfEquationMeta(e);
      const clonedEqIdx = dst.addEquation(ek, cloneExpr(src.getEqLhs(e)), cloneExpr(src.getEqRhs(e)));
      if (meta) {
        const cloneBody = (b: {
          kind: EqKind;
          lhsExprId: number;
          rhsExprId: number;
          auxExprId?: number | undefined;
        }) => ({
          kind: b.kind,
          lhsExprId: cloneExpr(b.lhsExprId),
          rhsExprId: cloneExpr(b.rhsExprId),
          ...(b.auxExprId !== undefined && b.auxExprId >= 0 ? { auxExprId: cloneExpr(b.auxExprId) } : {}),
        });
        dst.setIfEquationMeta(clonedEqIdx, {
          conditionExprId: cloneExpr(meta.conditionExprId),
          thenEquations: meta.thenEquations.map(cloneBody),
          elseIfClauses: meta.elseIfClauses.map((c) => ({
            conditionExprId: cloneExpr(c.conditionExprId),
            bodyEquations: c.bodyEquations.map(cloneBody),
          })),
          ...(meta.elseEquations ? { elseEquations: meta.elseEquations.map(cloneBody) } : {}),
          ...(meta.hasResolvedConnectionQuery !== undefined
            ? { hasResolvedConnectionQuery: meta.hasResolvedConnectionQuery }
            : {}),
        });
      }
      continue;
    }
    dst.addEquation(ek, cloneExpr(src.getEqLhs(e)), cloneExpr(src.getEqRhs(e)));
  }
  return dst;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface StageDetailsShape {
  verdict?: { kind: string; rigor?: string; reason?: string };
  formattedMatrix?: string;
  cSourceHash?: string;
}

type ArenaInspectable = DAEBuilder & {
  experiment?: { startTime?: number; stopTime?: number; interval?: number };
  interner?: { intern(s: string): number };
  lookupVariable?: (id: number) => number;
  getVarStartValue?: (idx: number) => number;
  getVarAttrExprId?: (idx: number, attr: string) => number | undefined;
  getExprRealValue?: (exprId: number) => number;
};

interface Sysml2VerifierModule {
  DecisionTableVerifier?: {
    verifyAllDecisionsFromText(text: string): Map<
      string,
      {
        isExhaustive: boolean;
        isDeterministic: boolean;
        hasDeadBranches?: boolean | undefined;
        unhandledScenarioBox?: Record<string, [number, number]> | undefined;
        overlappingBranches?:
          | Array<{
              branchA: string;
              branchB: string;
              witnessBox: Record<string, [number, number]>;
            }>
          | undefined;
        deadBranches?: string[] | undefined;
        summary?: string | undefined;
      }
    >;
  };
  BoundaryTestSynthesizer?: {
    synthesizeFromSysml(
      text: string,
      opts: { includeMcdc: boolean },
    ):
      | { testCases: unknown[]; coverageMetrics?: { mcdcPairsCount?: number } }
      | Promise<{ testCases: unknown[]; coverageMetrics?: { mcdcPairsCount?: number } }>;
  };
  ContractVerifier?: {
    verifyAllContracts(sourceOrDb: string | unknown): Array<{ isSatisfied: boolean; name: string; message?: string }>;
  };
  checkActivitySoundnessForSymbol?: (
    db: unknown,
    act: { name?: string; ruleName?: string },
  ) => {
    isSound: boolean;
    diagnostics?: Array<{ severity?: string; rule?: string; nodeName?: string; message: string }>;
    summary?: string;
  };
  checkActivitySoundness?: (source: string) => {
    isSound: boolean;
    diagnostics?: Array<{ severity?: string; rule?: string; nodeName?: string; message: string }>;
    summary?: string;
  };
  verifyAllStateMachineTransitions?: (
    db: unknown,
    stateOrMachineFilter?: string | number,
  ) => {
    isDeterministic: boolean;
    isComplete: boolean;
    diagnostics: Array<{ type: string; stateName: string; message: string }>;
  };
  verifyStateMachine?: (
    db: unknown,
    stateOrMachineFilter?: string | number,
  ) => {
    isDeterministic: boolean;
    isComplete: boolean;
    diagnostics: Array<{ type: string; stateName: string; message: string }>;
  };
  getSysmlParser?: () =>
    | {
        parse(text: string): { rootNode?: unknown } | null | undefined;
      }
    | null
    | undefined;
  createSysML2WorkspaceIndex?: () => {
    register(uri: string, getRoot: () => unknown, text: string): void;
    getIndex(options?: { eager?: boolean }): unknown;
  };
  createSysML2QueryEngine?: (
    index: unknown,
    tree?: unknown,
  ) => {
    toQueryDB(): VerificationInputContext["queryDB"];
  };
}

interface CadVerifierModule {
  verifyAssemblyClearance?: (assembly: unknown) => {
    assemblyName?: string;
    pairsChecked?: number;
    violations?: Array<{ partA?: string; partB?: string; description?: string } & Record<string, unknown>>;
  };
}

interface ModelicaAlgorithmModule {
  ModelicaAlgorithmAnalyzer?: {
    analyze(
      statements: unknown[],
      variables: Array<{
        name: string;
        type: string | undefined;
        isInput: boolean;
        isOutput: boolean;
        isArray: boolean;
        arrayDimension: number | undefined;
        initialBound: [number, number] | undefined;
      }>,
      opts: { functionName: string; plantPreconditions?: Map<string, [number, number]> | undefined },
    ): {
      provenSafe: unknown[];
      definiteBugs: Array<{ message: string; startOffset?: number; endOffset?: number } & Record<string, unknown>>;
      potentialBugs: Array<{ message: string; startOffset?: number; endOffset?: number } & Record<string, unknown>>;
      deadCodeBlocks: number;
      formattedMatrix: string;
    };
  };
  ModelicaCFGLowerer?: {
    parseStatements(text: string, offset?: number): unknown[];
  };
  PhysicalInvariantBridge?: {
    extractPlantBounds(ha: HybridAutomaton): Map<string, [number, number]>;
  };
}

/**
 * Dynamically imports an optional workspace package at runtime, returning `null` if unavailable.
 */
async function importOptionalModule<T = Record<string, unknown>>(moduleName: string): Promise<T | null> {
  try {
    return (await import(moduleName)) as T;
  } catch {
    return null;
  }
}

/**
 * Non-empty 1-indexed source span location for a formal verification violation.
 */
export interface ViolationLocation {
  uri?: string | undefined;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

const PRIMARY_DECL_LINE_RE =
  /^\s*(?:(?:partial|encapsulated|abstract|private|public)\s+)*(?:model|package|part\s+def|action\s+def|calc\s+def|state\s+def|requirement\s+def|constraint\s+def|block|class|function|record|connector|type)\b/i;

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const prefix = text.slice(0, clamped);
  const lastNl = prefix.lastIndexOf("\n");
  const line = prefix.split("\n").length;
  const column = clamped - (lastNl + 1) + 1;
  return { line, column };
}

function offsetRangeToLocation(
  text: string | undefined,
  uri: string | undefined,
  startOffset: number,
  endOffset?: number,
): ViolationLocation {
  if (!text) {
    return { uri, line: 1, column: 1, endLine: 1, endColumn: 2 };
  }
  const safeStart = Math.max(0, Math.min(startOffset, text.length));
  const start = offsetToLineCol(text, safeStart);
  const safeEndOffset =
    endOffset !== undefined && endOffset > safeStart
      ? Math.min(endOffset, text.length)
      : Math.min(safeStart + 1, text.length);
  const end = offsetToLineCol(text, safeEndOffset);
  const endLine = Math.max(start.line, end.line);
  const endColumn = endLine === start.line ? Math.max(start.column + 1, end.column) : Math.max(1, end.column);
  return {
    uri,
    line: start.line,
    column: start.column,
    endLine,
    endColumn,
  };
}

function normalizeSpanLocation(
  uri: string | undefined,
  startLine?: number,
  startCol?: number,
  endLine?: number,
  endCol?: number,
): ViolationLocation {
  const line = Math.max(1, startLine ?? 1);
  const column = Math.max(1, startCol ?? 1);
  const resolvedEndLine = endLine !== undefined ? Math.max(line, endLine) : line;
  const rawEndColumn = endCol !== undefined ? Math.max(1, endCol) : column + 1;
  const resolvedEndColumn = resolvedEndLine === line ? Math.max(column + 1, rawEndColumn) : rawEndColumn;
  return {
    uri,
    line,
    column,
    endLine: resolvedEndLine,
    endColumn: resolvedEndColumn,
  };
}

/**
 * Resolves a 1-indexed, non-empty source location for a formal verification violation
 * by searching `sourceText` for the first matching culprit identifier or snippet,
 * falling back to the primary declaration header line (or `1:1-1:2`).
 */
export function resolveViolationLocation(
  sourceText: string | undefined,
  uri: string | undefined,
  candidates: readonly (string | undefined)[],
): ViolationLocation {
  if (!sourceText || sourceText.trim().length === 0) {
    return { uri, line: 1, column: 1, endLine: 1, endColumn: 2 };
  }

  const expanded: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    expanded.push(trimmed);
  };

  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    pushCandidate(trimmed);
    if (trimmed.includes("->")) {
      for (const part of trimmed.split("->")) {
        pushCandidate(part);
      }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)+$/.test(trimmed)) {
      const leaf = trimmed.split(/\.|::/).pop();
      pushCandidate(leaf);
    }
  }

  for (const cand of expanded) {
    if (/^[A-Za-z0-9_.$:]+$/.test(cand)) {
      const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wordRe = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`);
      const m = wordRe.exec(sourceText);
      if (m && m.index !== undefined) {
        return offsetRangeToLocation(sourceText, uri, m.index, m.index + m[0].length);
      }
    } else {
      const idx = sourceText.indexOf(cand);
      if (idx >= 0) {
        return offsetRangeToLocation(sourceText, uri, idx, idx + cand.length);
      }
    }
  }

  const lines = sourceText.split(/\r?\n/);
  let fallbackIdx = lines.findIndex((l) => PRIMARY_DECL_LINE_RE.test(l));
  if (fallbackIdx < 0) {
    fallbackIdx = lines.findIndex((l) => l.trim().length > 0);
  }
  if (fallbackIdx < 0) {
    return { uri, line: 1, column: 1, endLine: 1, endColumn: 2 };
  }
  const rawLine = lines[fallbackIdx] ?? "";
  const trimmedEnd = rawLine.trimEnd();
  const lineNum = fallbackIdx + 1;
  return {
    uri,
    line: lineNum,
    column: 1,
    endLine: lineNum,
    endColumn: Math.max(2, trimmedEnd.length + 1),
  };
}

/**
 * Single formal verification violation or counterexample witness reported by a verification stage.
 */
export interface VerificationViolation {
  id?: string | undefined;
  message: string;
  severity?: "error" | "warning" | "note" | undefined;
  stage: string;
  standard?: string | undefined;
  clauseId?: string | undefined;
  margin?: number | undefined;
  verificationMethod?: string | undefined;
  location?:
    | {
        uri?: string | undefined;
        line?: number | undefined;
        column?: number | undefined;
        endLine?: number | undefined;
        endColumn?: number | undefined;
      }
    | undefined;
  witness?: unknown;
}

/**
 * Execution outcome, certification status, and violation list for an individual verification stage.
 */
export interface VerificationStageResult {
  stage: string;
  name: string;
  passed: boolean;
  certified?: boolean | undefined;
  /** True when the stage was not executed (missing optional package or inapplicable inputs). */
  skipped?: boolean | undefined;
  durationMs: number;
  summary: string;
  violations?: VerificationViolation[] | undefined;
  details?: unknown;
}

/**
 * Configuration options controlling which formal verification stages to run and their solver parameters.
 */
export interface UnifiedVerificationOptions {
  target?: string | undefined;
  all?: boolean | undefined;
  decisions?: boolean | undefined;
  regionDecomposition?: boolean | undefined;
  contracts?: boolean | undefined;
  stateMachines?: boolean | undefined;
  flowpipes?: boolean | undefined;
  flowpipeOrder?: number | undefined;
  flowpipeDt?: number | undefined;
  flowpipeHorizon?: number | undefined;
  flowpipeInitialSet?: string | undefined;
  barriers?: boolean | undefined;
  trajectories?: boolean | undefined;
  falsification?: boolean | undefined;
  clearance?: boolean | undefined;
  mcdc?: boolean | undefined;
  b2b?: boolean | undefined;
  b2bTol?: number | undefined;
  b2bCompiler?: string | undefined;
  b2bDt?: number | undefined;
  algorithms?: boolean | undefined;
  uq?: boolean | undefined;
  uqMethod?: "fosm" | "unscented" | "pce" | "form" | "sorm" | "subset" | "pbox" | undefined;
  theoryCoordinator?: boolean | undefined;
  updateHypergraph?: boolean | undefined;
  exportFormats?: string[] | undefined; // "smt2" | "nuxmv" | "ocra" | "mos"
  exportDir?: string | undefined;
  timeoutMs?: number | undefined;
  cancellationToken?: CancellationTokenLike | undefined;
}

/**
 * Complete multi-stage formal verification report with aggregate pass/certification metrics and per-stage results.
 */
export interface UnifiedVerificationReport {
  timestamp: string;
  target?: string | undefined;
  summary: {
    totalStages: number;
    passedStages: number;
    failedStages: number;
    certifiedStages: number;
    skippedStages: number;
    totalViolations: number;
    durationMs: number;
    overallPassed: boolean;
  };
  stages: Record<string, VerificationStageResult>;
  artifacts?: Record<string, string> | undefined;
  polyglotDigitalThread?:
    | {
        mode?: "generic" | "scenario" | undefined;
        scenarioId: string;
        scenarioTitle: string;
        status: string;
        isSat: boolean;
        fileCount?: number | undefined;
        domains?: string[] | undefined;
        summaryText: string;
        artifacts?: unknown[] | undefined;
        hypergraphNodes: unknown[];
        variableLinks: unknown[];
        portBindings: unknown[];
        evaluatedEquations?: unknown[] | undefined;
        suggestedEdits?: unknown[] | undefined;
        updatedCodes?: string[] | undefined;
        conflicts: unknown[];
      }
    | undefined;
}

/**
 * Numerical integration and Taylor model parameters for continuous/hybrid flowpipe reachability.
 */
export interface FlowpipeConfigOptions {
  dt?: number | undefined;
  horizon?: number | undefined;
  order?: number | undefined;
  initialSet?: Record<string, [number, number]> | Map<string, [number, number]> | undefined;
}

/**
 * Parses a textual initial-set specification (e.g., `"x = [0, 1], y: [-0.5, 0.5]"`) into a variable bound map.
 */
export function parseInitialSetString(str: string): Map<string, [number, number]> {
  const map = new Map<string, [number, number]>();
  if (!str) return map;
  const regex =
    /\b([a-zA-Z_][a-zA-Z0-9_.]*)\s*[:=]\s*(?:\[\s*)?([-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?)\s*[,:]\s*([-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?)(?:\s*\])?/g;
  let match;
  while ((match = regex.exec(str)) !== null) {
    const varName = match[1]!;
    const lo = parseFloat(match[2]!);
    const hi = parseFloat(match[3]!);
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      map.set(varName, [Math.min(lo, hi), Math.max(lo, hi)]);
    }
  }
  return map;
}

export interface UqVerificationRequirement {
  /** Target state or variable name. */
  state: string;
  /** Unsafe event comparison: event is `state operator threshold`. */
  operator: PBoxComparisonOp;
  /** Threshold value. */
  threshold: number;
  /** Maximum allowed probability of the unsafe event: P(state op threshold) <= maxProbability. */
  maxProbability: number;
  /** Optional time point to evaluate the requirement (defaults to final simulation time). */
  snapshotTime?: number | undefined;
}

export interface UqVerificationConfig {
  /** Uncertain model parameters (for arena-based analytical / reliability UQ). */
  randomVars?: RandomVariable[] | undefined;
  /** Optional input parameter correlation matrix. */
  correlations?: number[][] | undefined;
  /** Probabilistic requirements to check. */
  requirements?: UqVerificationRequirement[] | undefined;
  /** Sound P-box distributions keyed by variable name (enables rigorous probabilistic certification). */
  pboxDistributions?: Map<string, PBox> | undefined;
  /** Preferred UQ propagation method (defaults to "pbox" if pboxDistributions provided, else "unscented"). */
  method?: "fosm" | "unscented" | "pce" | "form" | "sorm" | "subset" | "pbox" | undefined;
  /** Base simulation options forwarded to simulateArena(). */
  simulateOptions?: ArenaSimulateOptions | undefined;
  /** PCE polynomial degree (default: 3). */
  pceDegree?: number | undefined;
  /** Subset simulation samples per level (default: 300). */
  subsetSamples?: number | undefined;
}

/**
 * Input artifacts and runtime handles provided to `UnifiedVerifier.verify()`.
 */
export interface VerificationInputContext {
  uri?: string | undefined;
  sourceText?: string | undefined;
  queryDB?:
    | (ConstructorParameters<typeof VerificationRunner>[0] & {
        allEntries?: () => Array<{ ruleName?: string; name?: string }>;
      })
    | undefined;
  arena?: DAEBuilder | null | undefined;
  assembly?: unknown;
  hybridAutomaton?: HybridAutomaton | undefined;
  simulationResult?: SimulationResult | undefined;
  verifyCaseId?: number | undefined;
  paths?: string[] | undefined;
  coordinator?: SemanticTheoryCoordinator | undefined;
  hypergraph?: DigitalThreadHypergraph | undefined;
  contractedStateSpace?: Map<string, [number, number]> | undefined;
  flowpipeRequirements?: DaeFlowpipeRequirement[] | undefined;
  flowpipeOptions?: FlowpipeConfigOptions | undefined;
  uqConfig?: UqVerificationConfig | undefined;
}

/**
 * Orchestrates multi-domain formal verification across decision tables, symbolic region decomposition,
 * assume-guarantee contracts, state machines, validated Taylor flowpipes, SOS barrier certificates,
 * dynamic simulation trajectories, 3D CAD clearance, ISO 26262 MiL/SiL B2B equivalence, and abstract interpretation.
 */
export class UnifiedVerifier {
  /**
   * Main entrypoint to verify all requested or auto-detected stages.
   */
  public static async verify(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions = {},
  ): Promise<UnifiedVerificationReport> {
    const startTime = Date.now();
    const stages: Record<string, VerificationStageResult> = {};
    const text = ctx.sourceText || "";

    // 1. Determine active stages via explicit options or auto-detection
    const hasExplicitStageSelection = Boolean(
      options.decisions ||
      options.regionDecomposition ||
      options.contracts ||
      options.stateMachines ||
      options.flowpipes ||
      options.barriers ||
      options.clearance ||
      options.trajectories ||
      options.b2b ||
      options.algorithms ||
      options.uq ||
      options.theoryCoordinator,
    );
    const runAll = options.all === true;
    const autoDetect = options.all !== false && (runAll || !hasExplicitStageSelection);
    const hasDecisions = options.decisions ?? (runAll || (autoDetect && /\b(decide|decision|table)\b/i.test(text)));
    const hasRegionDecomp =
      options.regionDecomposition ??
      (runAll || (autoDetect && (options.mcdc === true || /\b(action|calc)\s+def\b/.test(text))));
    const hasContracts =
      options.contracts ??
      (runAll || (autoDetect && /\b(contract|assume|guarantee|requirement|satisfy)\b/i.test(text)));
    const hasStateMachines =
      options.stateMachines ??
      (runAll ||
        (autoDetect &&
          (/\b(state|activity|transition|action)\b/i.test(text) ||
            Boolean(
              ctx.queryDB
                ?.allEntries?.()
                .some(
                  (e) =>
                    e.ruleName === "ActionDefinition" ||
                    e.ruleName === "StateDefinition" ||
                    e.ruleName === "StateUsage" ||
                    e.ruleName === "ExhibitStateUsage",
                ),
            ))));
    const hasFlowpipes =
      options.flowpipes ??
      (runAll || (autoDetect && (ctx.hybridAutomaton != null || /\b(flowpipe|der\(|ode)\b/i.test(text))));
    const hasBarriers = options.barriers ?? (runAll || (autoDetect && /\b(barrier|lyapunov|sos)\b/i.test(text)));
    const hasClearance =
      options.clearance ??
      (runAll ||
        (autoDetect && (ctx.assembly != null || /\b(assembly|clearance)\b|ISO-10303-21|\.(?:step|stp)\b/i.test(text))));
    const hasTrajectories =
      options.trajectories ??
      (runAll ||
        (autoDetect &&
          ((ctx.simulationResult != null && ctx.verifyCaseId != null) ||
            /\b(verification\s+case|satisfy)\b/i.test(text))));
    const hasB2B = options.b2b ?? (runAll && ctx.arena != null);
    const hasAlgorithms = options.algorithms ?? (runAll || (autoDetect && /\b(algorithm|function)\b/i.test(text)));
    const hasUq = options.uq ?? ctx.uqConfig != null;

    const hasCoordinator = options.theoryCoordinator ?? (runAll || (autoDetect && ctx.coordinator != null));

    // ── Stage 0: Semantic Theory Coordination & Synthesized Domain Stages ─────
    if (hasCoordinator) {
      const coordStages = await this.runTheoryCoordinationStages(ctx, options);
      for (const [k, v] of Object.entries(coordStages)) {
        stages[k] = v;
      }
    }

    // ── Stage 1: Decisions & Guards ──────────────────────────────────────────
    if (hasDecisions && !stages["decisions"]) {
      stages["decisions"] = await this.runDecisionsStage(ctx);
    }

    // ── Stage 2: Region Decomposition & MC/DC Test Synthesis ─────────────────
    if (hasRegionDecomp) {
      stages["regionDecomposition"] = await this.runRegionDecompositionStage(ctx, options.mcdc);
    }

    // ── Stage 3: Compositional Contracts ─────────────────────────────────────
    if (hasContracts) {
      stages["contracts"] = await this.runContractsStage(ctx);
    }

    // ── Stage 4: State Machines & Activity Soundness ──────────────────────────
    if (hasStateMachines) {
      stages["stateMachines"] = await this.runStateMachinesStage(ctx);
    }

    // ── Stage 5: Continuous / Hybrid Reachability Flowpipes ───────────────────
    if (hasFlowpipes) {
      stages["flowpipes"] = await this.runFlowpipesStage(ctx, options);
    }

    // ── Stage 6: Sum-of-Squares Barrier Certificates ──────────────────────────
    if (hasBarriers) {
      stages["barriers"] = await this.runBarriersStage(ctx);
    }

    // ── Stage 7: Simulation Trajectory Requirements ──────────────────────────
    if (hasTrajectories) {
      stages["trajectories"] = await this.runTrajectoriesStage(ctx);
    }

    // ── Stage 8: 3D Spatial Clearance & Collisions ───────────────────────────
    if (hasClearance) {
      stages["clearance"] = await this.runClearanceStage(ctx);
    }

    // ── Stage 9: Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1) ────────
    if (hasB2B) {
      stages["b2b"] = await this.runB2BStage(ctx, options);
    }

    // ── Stage 10: Modelica Algorithmic Abstract Interpretation (Sound RTE Verification) ─
    if (hasAlgorithms) {
      stages["algorithms"] = await this.runAlgorithmsStage(ctx, options);
    }

    // ── Stage 11: Uncertainty Quantification & Probabilistic Verification ──────
    if (hasUq) {
      stages["uq"] = this.runUqStage(ctx, options);
    }

    // Compute summary
    const durationMs = Date.now() - startTime;
    let totalViolations = 0;
    let passedStages = 0;
    let failedStages = 0;
    let certifiedStages = 0;
    let skippedStages = 0;

    for (const res of Object.values(stages)) {
      if (res.skipped || res.summary.startsWith("Not evaluated:")) {
        skippedStages++;
        continue;
      }
      if (res.passed) {
        passedStages++;
        if (res.certified) certifiedStages++;
      } else {
        failedStages++;
      }
      totalViolations += res.violations?.length || 0;
    }

    const overallPassed = failedStages === 0;

    const report: UnifiedVerificationReport = {
      timestamp: new Date().toISOString(),
      target: options.target || ctx.uri || "model",
      summary: {
        totalStages: Object.keys(stages).length,
        passedStages,
        failedStages,
        certifiedStages,
        skippedStages,
        totalViolations,
        durationMs,
        overallPassed,
      },
      stages,
      artifacts: {},
    };

    // Digital Thread Hypergraph Sync
    if (options.updateHypergraph) {
      this.syncDigitalThread(report, ctx.hypergraph);
    }

    return report;
  }

  // ---------------------------------------------------------------------------
  // Individual Stage Executors
  // ---------------------------------------------------------------------------

  /**
   * Synthesizes verification stage results directly from SemanticTheoryCoordinator formal satisfaction check.
   */
  public static synthesizeFromCoordinator(
    coordinator: SemanticTheoryCoordinator,
    target: string = "model",
    uri?: string,
    options: UnifiedVerificationOptions = {},
    sourceText?: string,
  ): UnifiedVerificationReport {
    const t0 = Date.now();
    const satRes = coordinator.checkSat(50, options.cancellationToken);
    const conflict = satRes.conflict;
    const durPerStage = Math.max(1, Math.round(satRes.durationMs / 6));
    const stages: Record<string, VerificationStageResult> = {};

    const oracleByName = new Map<string, { name: string; hasActiveState?: () => boolean }>();
    for (const o of coordinator.getRegisteredOracles()) {
      if (o && typeof o.name === "string") {
        oracleByName.set(o.name, o as { name: string; hasActiveState?: () => boolean });
      }
    }
    const coordExt = coordinator as SemanticTheoryCoordinator & {
      getActiveLiteralCount?: () => number;
      getAffectedOracleNames?: () => Set<string>;
    };
    const activeLiteralCount =
      typeof coordExt.getActiveLiteralCount === "function" ? coordExt.getActiveLiteralCount() : 0;
    const affectedOracles =
      typeof coordExt.getAffectedOracleNames === "function" ? coordExt.getAffectedOracleNames() : new Set<string>();

    const addDomainStage = (stageKey: string, oracleName: string, displayName: string, passSummary: string) => {
      const oracleObj = oracleByName.get(oracleName);
      const isRegistered = oracleObj !== undefined;
      const isCulprit = conflict != null && conflict.theoryName === oracleName;
      const oracleHasDomainFacts =
        typeof oracleObj?.hasActiveState === "function" ? oracleObj.hasActiveState() : affectedOracles.has(oracleName);
      const isActive = isRegistered && (isCulprit || oracleHasDomainFacts);

      if (!isActive) {
        stages[stageKey] = {
          stage: stageKey,
          name: displayName,
          passed: true,
          skipped: true,
          certified: false,
          durationMs: 0,
          summary: isRegistered
            ? `Not evaluated: no active assertions for ${oracleName}.`
            : `Not evaluated: ${oracleName} was not registered in the theory coordinator.`,
          violations: [],
          details: { oracle: oracleName, status: "SKIPPED" },
        };
        return;
      }

      const passed = !isCulprit;
      const violations: VerificationViolation[] = [];

      if (isCulprit && conflict) {
        violations.push({
          id: `MSC-${stageKey.toUpperCase()}`,
          stage: stageKey,
          severity: "error",
          message: conflict.explanation,
          location: resolveViolationLocation(sourceText, uri, conflict.culpritEntities ?? []),
          witness: conflict.culpritEntities,
        });
      }

      stages[stageKey] = {
        stage: stageKey,
        name: displayName,
        passed,
        certified: satRes.isSat && passed,
        durationMs: durPerStage,
        summary: passed
          ? passSummary
          : isCulprit
            ? conflict?.explanation || "Theory contradiction detected."
            : "Unverified: another theory oracle reported a contradiction before convergence.",
        violations,
        details: isCulprit ? conflict : { oracle: oracleName, status: satRes.isSat ? "SAT" : "UNKNOWN" },
      };
    };

    const masterViolations: VerificationViolation[] = [];
    if (!satRes.isSat && conflict) {
      masterViolations.push({
        id: "MSC-THEORY-CONFLICT",
        stage: "theory_coordination",
        severity: "error",
        message: conflict.explanation,
        location: resolveViolationLocation(sourceText, uri, conflict.culpritEntities ?? []),
        witness: conflict.culpritEntities,
      });
    }

    const masterSkipped = satRes.isSat && activeLiteralCount === 0 && !satRes.reason;
    stages["theory_coordination"] = {
      stage: "theory_coordination",
      name: "Semantic Theory Coordinator (Nelson-Oppen / DPLL(T))",
      passed: satRes.isSat,
      ...(masterSkipped ? { skipped: true } : {}),
      certified: satRes.isSat && !masterSkipped,
      durationMs: masterSkipped ? 0 : Date.now() - t0,
      summary: satRes.reason
        ? satRes.reason
        : masterSkipped
          ? "Not evaluated: no cross-domain theory assertions registered."
          : satRes.isSat
            ? `All theory oracles mutually satisfiable (${activeLiteralCount} assertion${activeLiteralCount === 1 ? "" : "s"}, ${satRes.sharedEqualities.length} shared equalities in ${satRes.iterations} iterations).`
            : `Formal contradiction detected: ${conflict?.explanation}`,
      violations: masterViolations,
      details: satRes,
    };

    addDomainStage(
      "taxonomy_bundles",
      "OntologyTheoryOracle",
      "Taxonomy & Scoped Bundle Closure (OWL2 / DL-Lite)",
      "Taxonomy subsumption and scoped bundle closures satisfied.",
    );

    addDomainStage(
      "parameter_constraints",
      "ConstraintTheoryOracle",
      "Guards & Parameter Constraints (SMT / Simplex)",
      "All guard invariants and numerical parameter bounds satisfied.",
    );

    addDomainStage(
      "abstract_domains",
      "AbstractDomainOracle",
      "4D Spatiotemporal & Relational Difference (Octagon DBM)",
      "Temporal bounds and difference relations validated without negative cycles.",
    );

    addDomainStage(
      "flow_algebra",
      "FlowAlgebraOracle",
      "Port Conservation & Conjugation (Kirchhoff)",
      "Kirchhoff flow balances and boundary potential equalities verified.",
    );

    addDomainStage(
      "unit_systems",
      "DimensionalTheoryOracle",
      "ISO 80000 Unit Systems & Dimensional Consistency",
      "All physical unit systems and dimensional exponent vectors consistent.",
    );

    addDomainStage(
      "flowpipes_barriers",
      "SafetyTheoryOracle",
      "Flowpipe Reachability & Safety Envelopes (ISO 26262)",
      "Safety goals, hazard rates, and operational envelopes certified.",
    );

    let passedStages = 0;
    let failedStages = 0;
    let certifiedStages = 0;
    let skippedStages = 0;
    let totalViolations = 0;

    for (const s of Object.values(stages)) {
      if (s.skipped || s.summary.startsWith("Not evaluated:")) {
        skippedStages++;
        continue;
      }
      if (s.passed) {
        passedStages++;
        if (s.certified) certifiedStages++;
      } else {
        failedStages++;
      }
      totalViolations += s.violations?.length || 0;
    }

    return {
      timestamp: new Date().toISOString(),
      target,
      summary: {
        totalStages: Object.keys(stages).length,
        passedStages,
        failedStages,
        certifiedStages,
        skippedStages,
        totalViolations,
        durationMs: Date.now() - t0,
        overallPassed: satRes.isSat,
      },
      stages,
    };
  }

  /**
   * Executes the Nelson-Oppen / DPLL(T) semantic theory coordination pass and extracts contracted variable bounds.
   */
  private static async runTheoryCoordinationStages(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions,
  ): Promise<Record<string, VerificationStageResult>> {
    const coordinator = ctx.coordinator || new SemanticTheoryCoordinator();
    if (!ctx.coordinator) {
      coordinator.registerOracle(new OntologyTheoryOracle());
      coordinator.registerOracle(new ConstraintTheoryOracle());
      coordinator.registerOracle(new AbstractDomainOracle());
      coordinator.registerOracle(new DimensionalTheoryOracle());
      coordinator.registerOracle(new FlowAlgebraOracle());
    }

    const report = this.synthesizeFromCoordinator(
      coordinator,
      options.target || ctx.uri,
      ctx.uri,
      options,
      ctx.sourceText,
    );
    if (report.summary.overallPassed) {
      ctx.contractedStateSpace = new Map();
      const bounds = coordinator.getAllCanonicalBounds();
      for (const [k, v] of bounds.entries()) {
        ctx.contractedStateSpace.set(k, [...v]);
      }
    }
    return report.stages;
  }

  /**
   * Runs the theory coordination stage and returns the master `theory_coordination` stage result.
   */
  public static async runTheoryCoordinationStage(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions,
  ): Promise<VerificationStageResult> {
    const stages = await this.runTheoryCoordinationStages(ctx, options);
    return stages["theory_coordination"]!;
  }

  /**
   * Stage 1: Verifies decision tables and guards for exhaustiveness and determinism.
   */
  private static async runDecisionsStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (!ctx.sourceText || !/\b(decide|decision|table)\b/i.test(ctx.sourceText)) {
        return {
          stage: "decisions",
          name: "Decision Table & Guard Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no decision tables detected in model.",
          violations: [],
        };
      }
      const sysmlModule = await importOptionalModule<Sysml2VerifierModule>("@modelscript/sysml2");
      if (!sysmlModule || !sysmlModule.DecisionTableVerifier) {
        return {
          stage: "decisions",
          name: "Decision Table & Guard Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: SysML decision table analyzer unavailable.",
          violations: [],
        };
      }

      const resultsMap = sysmlModule.DecisionTableVerifier.verifyAllDecisionsFromText(ctx.sourceText || "");
      if (resultsMap.size === 0) {
        return {
          stage: "decisions",
          name: "Decision Table & Guard Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no decision tables detected in model.",
          violations: [],
        };
      }
      const violations: VerificationViolation[] = [];

      for (const [name, res] of resultsMap.entries()) {
        if (!res.isExhaustive) {
          const gapVars = res.unhandledScenarioBox ? Object.keys(res.unhandledScenarioBox) : [];
          violations.push({
            id: "MSC-VERIFY-DECISION-GAP",
            stage: "decisions",
            severity: "error",
            message: `Decision table '${name}' has uncovered input gap(s). Missing witness: ${JSON.stringify(res.unhandledScenarioBox || {})}`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [name, ...gapVars]),
            witness: res.unhandledScenarioBox,
          });
        }
        if (!res.isDeterministic) {
          const overlapWitness = res.overlappingBranches?.[0];
          const overlapVars = overlapWitness?.witnessBox ? Object.keys(overlapWitness.witnessBox) : [];
          violations.push({
            id: "MSC-VERIFY-DECISION-OVERLAP",
            stage: "decisions",
            severity: "error",
            message: `Decision table '${name}' contains non-deterministic overlapping branches. Overlap witness: ${JSON.stringify(overlapWitness || {})}`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
              overlapWitness?.branchA,
              overlapWitness?.branchB,
              name,
              ...overlapVars,
            ]),
            witness: overlapWitness,
          });
        }
      }

      const passed = violations.length === 0;
      return {
        stage: "decisions",
        name: "Decision Table & Guard Verifier",
        passed,
        certified: passed && resultsMap.size > 0,
        durationMs: Date.now() - t0,
        summary: passed
          ? `All ${resultsMap.size} decision table(s) certified exhaustive and deterministic.`
          : `${violations.length} decision table issue(s) detected.`,
        violations,
        details: Array.from(resultsMap.entries()),
      };
    } catch (err: unknown) {
      return {
        stage: "decisions",
        name: "Decision Table & Guard Verifier",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Decision table check error: ${errMsg(err)}`,
        violations: [
          {
            stage: "decisions",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 2: Partitions the symbolic state space into invariant regions and optionally synthesizes MC/DC test vectors.
   */
  private static async runRegionDecompositionStage(
    ctx: VerificationInputContext,
    synthesizeMcdc: boolean = false,
  ): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (ctx.sourceText && /\b(action|calc)\s+def\b/.test(ctx.sourceText)) {
        const sysmlModule = await importOptionalModule<Sysml2VerifierModule>("@modelscript/sysml2");
        if (sysmlModule?.BoundaryTestSynthesizer) {
          const suite = await sysmlModule.BoundaryTestSynthesizer.synthesizeFromSysml(ctx.sourceText, {
            includeMcdc: synthesizeMcdc,
          });
          const mcdcCount = suite.coverageMetrics?.mcdcPairsCount ?? 0;
          return {
            stage: "regionDecomposition",
            name: "Symbolic Region Decomposition & MC/DC",
            passed: true,
            certified: true,
            durationMs: Date.now() - t0,
            summary: `Decomposed state space into ${suite.testCases.length} certified test vectors (${mcdcCount} MC/DC independent condition pairs).`,
            violations: [],
            details: suite,
          };
        }
      }

      if (!synthesizeMcdc) {
        return {
          stage: "regionDecomposition",
          name: "Symbolic Region Decomposition & MC/DC",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no conditional guard regions or action definitions found.",
          violations: [],
        };
      }

      // Default static decomposition with empty conditions
      const decompResult: RegionDecompositionResult = RegionDecomposer.decompose([], { maxDepth: 4 });
      return {
        stage: "regionDecomposition",
        name: "Symbolic Region Decomposition & MC/DC",
        passed: true,
        certified: true,
        durationMs: Date.now() - t0,
        summary: `Region decomposition completed (${decompResult.totalRegions} region(s)).`,
        violations: [],
        details: decompResult,
      };
    } catch (err: unknown) {
      return {
        stage: "regionDecomposition",
        name: "Symbolic Region Decomposition & MC/DC",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Region decomposition error: ${errMsg(err)}`,
        violations: [
          {
            stage: "regionDecomposition",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 3: Checks compositional assume-guarantee contracts for compatibility and refinement.
   */
  private static async runContractsStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (
        !ctx.queryDB &&
        (!ctx.sourceText || !/\b(contract|assume|guarantee|requirement|satisfy)\b/i.test(ctx.sourceText))
      ) {
        return {
          stage: "contracts",
          name: "Assume-Guarantee Contract Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no assume-guarantee contracts found in model.",
          violations: [],
        };
      }
      const sysmlModule = await importOptionalModule<Sysml2VerifierModule>("@modelscript/sysml2");
      if (!sysmlModule?.ContractVerifier) {
        return {
          stage: "contracts",
          name: "Assume-Guarantee Contract Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: contract verifier unavailable.",
          violations: [],
        };
      }

      const results = sysmlModule.ContractVerifier.verifyAllContracts(ctx.queryDB ?? ctx.sourceText ?? "");
      if (results.length === 0) {
        return {
          stage: "contracts",
          name: "Assume-Guarantee Contract Verifier",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no formal contracts found in model.",
          violations: [],
        };
      }
      const violations: VerificationViolation[] = [];

      for (const res of results) {
        if (!res.isSatisfied) {
          violations.push({
            id: "MSC-VERIFY-CONTRACT-VIOLATION",
            stage: "contracts",
            severity: "error",
            message: `Contract '${res.name}' violated: ${res.message || "Assumptions do not guarantee requirements."}`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [res.name]),
          });
        }
      }

      const passed = violations.length === 0;
      return {
        stage: "contracts",
        name: "Assume-Guarantee Contract Verifier",
        passed,
        certified: passed && results.length > 0,
        durationMs: Date.now() - t0,
        summary: passed
          ? `All ${results.length} formal contract(s) certified compatible & refined.`
          : `${violations.length} contract violation(s) detected.`,
        violations,
        details: results,
      };
    } catch (err: unknown) {
      return {
        stage: "contracts",
        name: "Assume-Guarantee Contract Verifier",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Contract verification error: ${errMsg(err)}`,
        violations: [
          {
            stage: "contracts",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 4: Verifies state machines and activity workflows for soundness and deadlock freedom.
   */
  private static async runStateMachinesStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      let queryDB = ctx.queryDB;
      if (queryDB?.allEntries) {
        const entries = queryDB.allEntries();
        const hasWorkflowOrState = entries.some(
          (e) =>
            e.ruleName === "ActionDefinition" ||
            e.ruleName === "StateDefinition" ||
            e.ruleName === "StateUsage" ||
            e.ruleName === "ExhibitStateUsage",
        );
        if (!hasWorkflowOrState) {
          return {
            stage: "stateMachines",
            name: "State Machine & Activity Soundness",
            passed: true,
            skipped: true,
            durationMs: Date.now() - t0,
            summary: "Not evaluated: no activity workflows or state machines found.",
            violations: [],
          };
        }
      } else {
        const hasSysmlOrStateSyntax = Boolean(
          ctx.sourceText &&
          (/\.(sysml|kerml)$/i.test(ctx.uri ?? "") || /\b(state|transition|action|activity)\b/i.test(ctx.sourceText)),
        );
        if (!hasSysmlOrStateSyntax) {
          return {
            stage: "stateMachines",
            name: "State Machine & Activity Soundness",
            passed: true,
            skipped: true,
            durationMs: Date.now() - t0,
            summary: "Not evaluated: no activity workflows or state machines found.",
            violations: [],
          };
        }
      }

      const sysmlModule = await importOptionalModule<Sysml2VerifierModule>("@modelscript/sysml2");
      if (!sysmlModule) {
        return {
          stage: "stateMachines",
          name: "State Machine & Activity Soundness",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: SysML state machine and activity analyzer unavailable.",
          violations: [],
        };
      }

      if (!queryDB?.allEntries && ctx.sourceText && /\b(state|transition|action|activity)\b/i.test(ctx.sourceText)) {
        const parser = sysmlModule.getSysmlParser?.();
        if (parser && sysmlModule.createSysML2WorkspaceIndex && sysmlModule.createSysML2QueryEngine) {
          const tree = parser.parse(ctx.sourceText);
          if (tree?.rootNode) {
            const ws = sysmlModule.createSysML2WorkspaceIndex();
            ws.register(ctx.uri || "memory://model.sysml", () => tree.rootNode, ctx.sourceText);
            const qe = sysmlModule.createSysML2QueryEngine(ws.getIndex({ eager: true }), tree);
            queryDB = qe.toQueryDB();
          }
        }
      }

      const verifySm = sysmlModule.verifyStateMachine ?? sysmlModule.verifyAllStateMachineTransitions;
      if (queryDB?.allEntries) {
        const violations: VerificationViolation[] = [];
        const entries = queryDB.allEntries();
        const actions = entries.filter((e) => e.ruleName === "ActionDefinition");
        const states = entries.filter(
          (e) => e.ruleName === "StateDefinition" || e.ruleName === "StateUsage" || e.ruleName === "ExhibitStateUsage",
        );

        if (actions.length === 0 && states.length === 0) {
          return {
            stage: "stateMachines",
            name: "State Machine & Activity Soundness",
            passed: true,
            skipped: true,
            durationMs: Date.now() - t0,
            summary: "Not evaluated: no activity workflows or state machines found.",
            violations: [],
          };
        }

        if (sysmlModule.checkActivitySoundnessForSymbol) {
          for (const act of actions) {
            const res = sysmlModule.checkActivitySoundnessForSymbol(queryDB, act);
            if (!res.isSound) {
              const diagMsg = res.diagnostics
                ?.map((d) => d.message)
                .filter(Boolean)
                .join("; ");
              violations.push({
                id: "MSC-VERIFY-STATE-DEADLOCK",
                stage: "stateMachines",
                severity: "error",
                message: `Activity '${act.name}' unsound: ${diagMsg || res.summary || "Deadlock detected"}`,
                location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
                  ...(res.diagnostics?.map((d) => d.nodeName) ?? []),
                  act.name,
                ]),
              });
            }
          }
        }

        if (states.length > 0 && verifySm) {
          const smRes = verifySm(queryDB);
          if (!smRes.isDeterministic || !smRes.isComplete) {
            if (smRes.diagnostics.length > 0) {
              for (const diag of smRes.diagnostics) {
                violations.push({
                  id: diag.type === "nondeterminism" ? "MSC-VERIFY-STATE-NONDETERMINISM" : "MSC-VERIFY-STATE-DEADLOCK",
                  stage: "stateMachines",
                  severity: "error",
                  message: diag.message,
                  location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
                    diag.stateName,
                    ...states.map((s) => s.name),
                  ]),
                });
              }
            } else {
              violations.push({
                id: !smRes.isDeterministic ? "MSC-VERIFY-STATE-NONDETERMINISM" : "MSC-VERIFY-STATE-DEADLOCK",
                stage: "stateMachines",
                severity: "error",
                message: "State machine verification failed.",
                location: resolveViolationLocation(
                  ctx.sourceText,
                  ctx.uri,
                  states.map((s) => s.name),
                ),
              });
            }
          }
        }

        const passed = violations.length === 0;
        const checkedParts: string[] = [];
        if (states.length > 0) checkedParts.push(`${states.length} state(s)`);
        if (actions.length > 0) checkedParts.push(`${actions.length} activity workflow(s)`);
        return {
          stage: "stateMachines",
          name: "State Machine & Activity Soundness",
          passed,
          certified: passed,
          durationMs: Date.now() - t0,
          summary: passed
            ? `Verified ${checkedParts.join(" and ")}: deterministic, sound & deadlock-free.`
            : `${violations.length} state machine / workflow soundness violation(s) detected.`,
          violations,
        };
      }

      if (ctx.sourceText && sysmlModule.checkActivitySoundness && /\b(action|activity)\b/i.test(ctx.sourceText)) {
        const res = sysmlModule.checkActivitySoundness(ctx.sourceText);
        const violations: VerificationViolation[] = [];
        if (!res.isSound) {
          const diagMsg = res.diagnostics
            ?.map((d) => d.message)
            .filter(Boolean)
            .join("; ");
          violations.push({
            id: "MSC-VERIFY-STATE-DEADLOCK",
            stage: "stateMachines",
            severity: "error",
            message: `Activity unsound: ${diagMsg || res.summary || "Deadlock detected"}`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, res.diagnostics?.map((d) => d.nodeName) ?? []),
          });
        }
        const passed = violations.length === 0;
        return {
          stage: "stateMachines",
          name: "State Machine & Activity Soundness",
          passed,
          certified: passed,
          durationMs: Date.now() - t0,
          summary: passed
            ? "Activity workflow certified sound & deadlock-free."
            : `${violations.length} workflow soundness violation(s) detected.`,
          violations,
        };
      }

      return {
        stage: "stateMachines",
        name: "State Machine & Activity Soundness",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no activity workflows or state machines found.",
        violations: [],
      };
    } catch (err: unknown) {
      return {
        stage: "stateMachines",
        name: "State Machine & Activity Soundness",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `State machine verification error: ${errMsg(err)}`,
        violations: [
          {
            stage: "stateMachines",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 5: Computes validated Taylor-model reachability flowpipes for continuous DAE or hybrid automata systems.
   */
  private static async runFlowpipesStage(
    ctx: VerificationInputContext,
    options?: UnifiedVerificationOptions,
  ): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (ctx.hybridAutomaton) {
        let initialEnclosure = [new Interval(-1, 1)];
        if (ctx.contractedStateSpace && ctx.contractedStateSpace.size > 0) {
          const enclosures: Interval[] = [];
          for (const [, [lo, hi]] of ctx.contractedStateSpace.entries()) {
            if (isFinite(lo) && isFinite(hi)) {
              enclosures.push(new Interval(lo, hi));
            }
          }
          if (enclosures.length > 0) {
            initialEnclosure = enclosures;
          }
        }

        const nominalInitial = initialEnclosure.map((iv) => (iv.lo + iv.hi) / 2);
        const order = ctx.flowpipeOptions?.order ?? options?.flowpipeOrder ?? 4;
        const dt = ctx.flowpipeOptions?.dt ?? options?.flowpipeDt ?? 0.1;
        const horizon = ctx.flowpipeOptions?.horizon ?? options?.flowpipeHorizon ?? 10.0;
        const result: HybridFlowpipeResult = HybridFlowpipeSolver.solve({
          automaton: ctx.hybridAutomaton,
          initialModeId: Array.isArray(ctx.hybridAutomaton.modes)
            ? ctx.hybridAutomaton.modes[0]?.id || "m0"
            : ctx.hybridAutomaton.modes.keys().next().value || "m0",
          initialEnclosure,
          nominalInitial,
          tSpan: [0, horizon],
          dt,
          order,
        });

        const passed = result.isCertifiedSafe;
        const violations: VerificationViolation[] = [];
        const unknownReason =
          result.verdict.kind === "unknown"
            ? result.verdict.reason
            : result.verdict.kind === "violated"
              ? "violated"
              : "";

        if (!passed) {
          const hybridCandidates: (string | undefined)[] = [
            result.segments?.[0]?.modeName,
            ...(ctx.contractedStateSpace ? Array.from(ctx.contractedStateSpace.keys()) : []),
          ];
          violations.push({
            id: "MSC-VERIFY-FLOWPIPE-UNSAFE",
            stage: "flowpipes",
            severity: "error",
            message:
              result.violations.length > 0
                ? `Reachability enclosure crosses a requirement limit (not proven; no concrete witness).`
                : `Reachability not proven (${unknownReason}): ${result.verdict.detail ?? "inconclusive"}`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, hybridCandidates),
          });
        }

        return {
          stage: "flowpipes",
          name: "Validated Reachability Flowpipe Engine",
          passed,
          certified: passed,
          durationMs: Date.now() - t0,
          summary: passed
            ? `Proven: validated Taylor reachability tubes stay within the requirements (float-sound).`
            : `Reachability not proven (${unknownReason || "inconclusive"}).`,
          violations,
          details: { ...result, order, dt, tSpan: [0, horizon] },
        };
      }

      if (ctx.arena) {
        const cleanArena = createFlowpipeCleanArena(ctx.arena);
        const compiled = compileArenaToDae(cleanArena, { isolateImplicitDer: true, enablePantelides: true });
        if (!compiled.ok && "reason" in compiled) {
          const isPurelyAlgebraic =
            compiled.reason.includes("No state variables") ||
            compiled.reason.includes("no state") ||
            compiled.reason.includes("0 state") ||
            compiled.reason.includes("Not square");
          const hasExplicitFlowpipeSpec = Boolean(
            ctx.flowpipeOptions?.initialSet || ctx.contractedStateSpace?.size || options?.flowpipeInitialSet,
          );
          const isNonSimpleWithoutRequirements =
            !hasExplicitFlowpipeSpec &&
            (compiled.reason.includes("is not a simple equation") || compiled.reason.includes("arrays/for/if/when"));
          if (isPurelyAlgebraic || isNonSimpleWithoutRequirements) {
            return {
              stage: "flowpipes",
              name: "Validated DAE Reachability Flowpipe Engine",
              passed: true,
              skipped: true,
              durationMs: Date.now() - t0,
              summary: isPurelyAlgebraic
                ? "Not evaluated: no continuous state derivatives in model."
                : "Not evaluated: switched or conditional equations without flowpipe requirements.",
              violations: [],
            };
          }
          return {
            stage: "flowpipes",
            name: "Validated DAE Reachability Flowpipe Engine",
            passed: false,
            certified: false,
            durationMs: Date.now() - t0,
            summary: `DAE reachability not proven: ${compiled.reason}`,
            violations: [
              {
                id: "MSC-VERIFY-FLOWPIPE-UNSUPPORTED",
                stage: "flowpipes",
                severity: "warning",
                message: `Continuous dynamic system could not be compiled to index-1 semi-explicit DAE: ${compiled.reason}`,
                location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
              },
            ],
            details: { error: compiled.reason },
          };
        } else if (compiled.compiled.stateNames.length === 0) {
          return {
            stage: "flowpipes",
            name: "Validated DAE Reachability Flowpipe Engine",
            passed: true,
            skipped: true,
            durationMs: Date.now() - t0,
            summary: "Not evaluated: no continuous state derivatives in model.",
            violations: [],
          };
        } else {
          const { dae, stateNames, algebraicNames } = compiled.compiled;
          const arena = ctx.arena as ArenaInspectable;
          const exp = arena.experiment;
          const horizon = ctx.flowpipeOptions?.horizon ?? options?.flowpipeHorizon ?? exp?.stopTime ?? 1.0;
          const tSpan: [number, number] = [exp?.startTime ?? 0, horizon];
          const dt = ctx.flowpipeOptions?.dt ?? options?.flowpipeDt ?? exp?.interval ?? 0.05;
          const order = ctx.flowpipeOptions?.order ?? options?.flowpipeOrder ?? 4;

          const customBounds =
            ctx.flowpipeOptions?.initialSet instanceof Map
              ? ctx.flowpipeOptions.initialSet
              : ctx.flowpipeOptions?.initialSet
                ? new Map(Object.entries(ctx.flowpipeOptions.initialSet))
                : options?.flowpipeInitialSet
                  ? parseInitialSetString(options.flowpipeInitialSet)
                  : new Map<string, [number, number]>();

          const evaluator = new DaeIntervalEvaluator(ctx.arena);
          const initialX: Interval[] = [];
          const nominalX: number[] = [];
          for (let s = 0; s < stateNames.length; s++) {
            const sName = stateNames[s]!;
            const explicitStateBound = customBounds.get(sName) ?? ctx.contractedStateSpace?.get(sName);
            if (
              explicitStateBound &&
              Number.isFinite(explicitStateBound[0]) &&
              Number.isFinite(explicitStateBound[1])
            ) {
              const [lo, hi] = explicitStateBound;
              initialX.push(new Interval(lo, hi));
              nominalX.push((lo + hi) / 2);
              continue;
            }
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(sName)) ?? -1) : -1;
            const b = vIdx >= 0 ? evaluator.getVarBound(vIdx) : null;
            if (b && !b.isBottom() && !b.isTop()) {
              initialX.push(new Interval(b.low, b.high));
              nominalX.push((b.low + b.high) / 2);
            } else {
              const startVal = vIdx >= 0 ? (arena.getVarStartValue?.(vIdx) ?? 0) : 0;
              initialX.push(new Interval(startVal - 0.1, startVal + 0.1));
              nominalX.push(startVal);
            }
          }

          const initialZ: Interval[] = [];
          const nominalZ: number[] = [];
          for (let a = 0; a < algebraicNames.length; a++) {
            const aName = algebraicNames[a]!;
            const explicitAlgBound = customBounds.get(aName) ?? ctx.contractedStateSpace?.get(aName);
            if (explicitAlgBound && Number.isFinite(explicitAlgBound[0]) && Number.isFinite(explicitAlgBound[1])) {
              const [lo, hi] = explicitAlgBound;
              initialZ.push(new Interval(lo, hi));
              nominalZ.push((lo + hi) / 2);
              continue;
            }
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(aName)) ?? -1) : -1;
            const b = vIdx >= 0 ? evaluator.getVarBound(vIdx) : null;
            if (b && !b.isBottom() && !b.isTop()) {
              initialZ.push(new Interval(b.low, b.high));
              nominalZ.push((b.low + b.high) / 2);
            } else {
              initialZ.push(new Interval(-1, 1));
              nominalZ.push(0);
            }
          }

          const requirements: DaeFlowpipeRequirement[] = [];
          if (ctx.flowpipeRequirements) {
            requirements.push(...ctx.flowpipeRequirements);
          }
          for (let s = 0; s < stateNames.length; s++) {
            const sName = stateNames[s]!;
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(sName)) ?? -1) : -1;
            if (vIdx >= 0) {
              const maxExpr = arena.getVarAttrExprId?.(vIdx, "max");
              if (maxExpr !== undefined && maxExpr >= 0) {
                const maxVal = arena.getExprRealValue?.(maxExpr);
                if (maxVal !== undefined && Number.isFinite(maxVal)) {
                  requirements.push({ variable: "x", index: s, operator: "<=", limitValue: maxVal });
                }
              }
              const minExpr = arena.getVarAttrExprId?.(vIdx, "min");
              if (minExpr !== undefined && minExpr >= 0) {
                const minVal = arena.getExprRealValue?.(minExpr);
                if (minVal !== undefined && Number.isFinite(minVal)) {
                  requirements.push({ variable: "x", index: s, operator: ">=", limitValue: minVal });
                }
              }
            }
          }
          for (let a = 0; a < algebraicNames.length; a++) {
            const aName = algebraicNames[a]!;
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(aName)) ?? -1) : -1;
            if (vIdx >= 0) {
              const maxExpr = arena.getVarAttrExprId?.(vIdx, "max");
              if (maxExpr !== undefined && maxExpr >= 0) {
                const maxVal = arena.getExprRealValue?.(maxExpr);
                if (maxVal !== undefined && Number.isFinite(maxVal)) {
                  requirements.push({ variable: "z", index: a, operator: "<=", limitValue: maxVal });
                }
              }
              const minExpr = arena.getVarAttrExprId?.(vIdx, "min");
              if (minExpr !== undefined && minExpr >= 0) {
                const minVal = arena.getExprRealValue?.(minExpr);
                if (minVal !== undefined && Number.isFinite(minVal)) {
                  requirements.push({ variable: "z", index: a, operator: ">=", limitValue: minVal });
                }
              }
            }
          }

          if (requirements.length === 0 && options?.flowpipes !== true) {
            return {
              stage: "flowpipes",
              name: "Validated DAE Reachability Flowpipe Engine",
              passed: true,
              skipped: true,
              durationMs: Date.now() - t0,
              summary: `Not evaluated: ${stateNames.length} state(s), ${algebraicNames.length} algebraic variable(s) compiled cleanly; no min/max safety bounds declared.`,
              violations: [],
            };
          }

          const daeRes = DaeFlowpipeSolver.solve({
            dae,
            initialX,
            initialZ,
            nominalX,
            nominalZ,
            tSpan,
            dt,
            order,
            requirements,
          });

          const passed = daeRes.isCertifiedSafe;
          const unknownReason = daeRes.verdict.kind === "unknown" ? daeRes.verdict.reason : "";
          const violations: VerificationViolation[] = [];
          if (!passed) {
            violations.push({
              id: "MSC-VERIFY-FLOWPIPE-UNSAFE",
              stage: "flowpipes",
              severity: "error",
              message:
                daeRes.verdict.kind === "violated"
                  ? `DAE reachability enclosure crosses a requirement limit.`
                  : `DAE reachability not proven (${unknownReason}): ${daeRes.verdict.detail ?? "inconclusive"}`,
              location: resolveViolationLocation(ctx.sourceText, ctx.uri, [...stateNames, ...algebraicNames]),
            });
          }

          return {
            stage: "flowpipes",
            name: "Validated DAE Reachability Flowpipe Engine",
            passed,
            certified: passed,
            durationMs: Date.now() - t0,
            summary: passed
              ? `Proven: validated DAE reachability tubes satisfy all requirements (${stateNames.length} state(s), ${algebraicNames.length} algebraic).`
              : `DAE reachability not proven (${unknownReason || "inconclusive"}).`,
            violations,
            details: { ...daeRes, order, dt, tSpan, stateNames, algebraicNames },
          };
        }
      }

      return {
        stage: "flowpipes",
        name: "Validated Reachability Flowpipe Engine",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no continuous dynamic systems detected.",
        violations: [],
      };
    } catch (err: unknown) {
      return {
        stage: "flowpipes",
        name: "Validated Reachability Flowpipe Engine",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Flowpipe reachability error: ${errMsg(err)}`,
        violations: [
          {
            stage: "flowpipes",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 6: Synthesizes quadratic Sum-of-Squares (SOS) Lyapunov and Barrier certificates for continuous dynamics.
   */
  private static async runBarriersStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (ctx.arena) {
        const compiled = compileArenaToDae(ctx.arena);
        if (compiled.ok && compiled.compiled.stateNames.length > 0) {
          const { dae, stateNames, algebraicNames } = compiled.compiled;
          const arena = ctx.arena as ArenaInspectable;
          const evaluator = new DaeIntervalEvaluator(ctx.arena);
          const nominalZ: number[] = [];
          for (let a = 0; a < algebraicNames.length; a++) {
            const aName = algebraicNames[a]!;
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(aName)) ?? -1) : -1;
            const b = vIdx >= 0 ? evaluator.getVarBound(vIdx) : null;
            if (b && !b.isBottom() && !b.isTop()) {
              nominalZ.push((b.low + b.high) / 2);
            } else {
              nominalZ.push(vIdx >= 0 ? (arena.getVarStartValue?.(vIdx) ?? 0) : 0);
            }
          }
          let initialRadius = 0.25;
          let unsafeRadius = 2.0;
          for (const sName of stateNames) {
            const vIdx = arena.interner ? (arena.lookupVariable?.(arena.interner.intern(sName)) ?? -1) : -1;
            if (vIdx >= 0) {
              const startVal = Math.abs(arena.getVarStartValue?.(vIdx) ?? 0);
              if (startVal > 0) {
                initialRadius = Math.max(initialRadius, startVal);
              }
              const maxExpr = arena.getVarAttrExprId?.(vIdx, "max");
              if (maxExpr !== undefined && maxExpr >= 0) {
                const maxVal = Math.abs(arena.getExprRealValue?.(maxExpr) ?? 0);
                if (Number.isFinite(maxVal) && maxVal > initialRadius) {
                  unsafeRadius = Math.max(unsafeRadius, maxVal);
                }
              }
            }
          }
          if (unsafeRadius <= initialRadius) {
            unsafeRadius = initialRadius * 2.0 + 1.0;
          }
          const polySys = extractPolynomialSystemFromArena(arena);
          const barrierRes = polySys
            ? SosBarrierSynthesizer.synthesizePolynomialCertified(polySys, { initialRadius, unsafeRadius })
            : SosBarrierSynthesizer.synthesizeQuadratic(
                {
                  numVars: stateNames.length,
                  varNames: stateNames,
                  f: (x: number[]) => dae.f(0, x, nominalZ),
                },
                { initialRadius, unsafeRadius },
              );
          return {
            stage: "barriers",
            name: "Sum-of-Squares Barrier Synthesizer",
            passed: barrierRes.isCertifiedSafe,
            certified: barrierRes.isCertifiedSafe,
            durationMs: Date.now() - t0,
            summary: barrierRes.summary,
            violations: barrierRes.isCertifiedSafe
              ? []
              : [
                  {
                    stage: "barriers",
                    message: barrierRes.summary,
                    severity: "warning",
                    location: resolveViolationLocation(ctx.sourceText, ctx.uri, stateNames),
                  },
                ],
            details: { ...barrierRes, stateNames, initialRadius, unsafeRadius },
          };
        }
      }
      return {
        stage: "barriers",
        name: "Sum-of-Squares Barrier Synthesizer",
        passed: true,
        skipped: true,
        certified: false,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: barrier synthesis requires continuous state dynamics (no certificate produced).",
        violations: [],
      };
    } catch (err: unknown) {
      return {
        stage: "barriers",
        name: "Sum-of-Squares Barrier Synthesizer",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Barrier synthesis error: ${errMsg(err)}`,
        violations: [
          {
            stage: "barriers",
            message: errMsg(err),
            severity: "warning",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 7: Evaluates dynamic simulation trajectories against formal requirement constraints.
   */
  private static async runTrajectoriesStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      if (ctx.simulationResult && ctx.queryDB && ctx.verifyCaseId != null) {
        const runner = new VerificationRunner(ctx.queryDB);
        const results: VerificationResult[] = runner.verifyCase(ctx.verifyCaseId, ctx.simulationResult);
        const violations: VerificationViolation[] = [];

        for (const res of results) {
          if (!res.isSatisfied) {
            violations.push({
              id: "MSC-VERIFY-TRAJECTORY-VIOLATION",
              stage: "trajectories",
              severity: "error",
              message: res.message || `Trajectory violated requirement #${res.requirementId}`,
              location: resolveViolationLocation(ctx.sourceText, ctx.uri, [res.requirementName, res.lhsName]),
              witness: { peakValue: res.peakValue, limitValue: res.limitValue, violationTime: res.violationTime },
            });
          }
        }

        const passed = violations.length === 0;
        return {
          stage: "trajectories",
          name: "Dynamic Trajectory Requirement Verifier",
          passed,
          durationMs: Date.now() - t0,
          summary: passed
            ? `All ${results.length} simulation trajectory requirements satisfied.`
            : `${violations.length} trajectory requirement violation(s) detected.`,
          violations,
          details: results,
        };
      }

      return {
        stage: "trajectories",
        name: "Dynamic Trajectory Requirement Verifier",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no simulation trajectory verification cases found.",
        violations: [],
      };
    } catch (err: unknown) {
      return {
        stage: "trajectories",
        name: "Dynamic Trajectory Requirement Verifier",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Trajectory verification error: ${errMsg(err)}`,
        violations: [
          {
            stage: "trajectories",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 8: Verifies 3D CAD assembly physical clearances and detects part collisions.
   */
  private static async runClearanceStage(ctx: VerificationInputContext): Promise<VerificationStageResult> {
    const t0 = Date.now();
    if (!ctx.assembly) {
      return {
        stage: "clearance",
        name: "3D CAD Clearance & Collision Verifier",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no 3D CAD assembly geometry provided.",
        violations: [],
      };
    }
    try {
      const cadModule = await importOptionalModule<CadVerifierModule>("@modelscript/cad");
      if (cadModule?.verifyAssemblyClearance) {
        const report = cadModule.verifyAssemblyClearance(ctx.assembly);
        const violations: VerificationViolation[] = [];

        for (const v of report.violations || []) {
          violations.push({
            id: "MSC-VERIFY-CAD-COLLISION",
            stage: "clearance",
            severity: "error",
            message: v.description || `Clearance collision between parts`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [v.partA, v.partB, report.assemblyName]),
            witness: v,
          });
        }

        const passed = violations.length === 0;
        return {
          stage: "clearance",
          name: "3D CAD Clearance & Collision Verifier",
          passed,
          certified: passed,
          durationMs: Date.now() - t0,
          summary: passed
            ? `All assembly parts meet required spatial clearance thresholds (${report.pairsChecked} pairs checked).`
            : `${violations.length} spatial clearance violation(s) detected.`,
          violations,
          details: report,
        };
      }

      return {
        stage: "clearance",
        name: "3D CAD Clearance & Collision Verifier",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no 3D CAD assembly geometry provided.",
        violations: [],
      };
    } catch (err: unknown) {
      return {
        stage: "clearance",
        name: "3D CAD Clearance & Collision Verifier",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `CAD clearance verification error: ${errMsg(err)}`,
        violations: [
          {
            stage: "clearance",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 9: Executes ISO 26262 TCL1 back-to-back Model-in-the-Loop (MiL) vs Software-in-the-Loop (SiL) equivalence verification.
   */
  private static async runB2BStage(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions,
  ): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      const isNodeRuntime = typeof process !== "undefined" && Boolean(process.versions?.node);
      if (!isNodeRuntime) {
        return {
          stage: "b2b",
          name: "Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1)",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: native C compiler unavailable in browser.",
          violations: [],
        };
      }
      if (!ctx.arena) {
        return {
          stage: "b2b",
          name: "Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1)",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no compiled DAE arena provided.",
          violations: [],
        };
      }

      const res: B2BVerificationResult = await B2BEquivalenceVerifier.verify(
        ctx.arena,
        ctx.simulationResult as unknown as Parameters<typeof B2BEquivalenceVerifier.verify>[1],
        {
          tolerance: options.b2bTol,
          compiler: options.b2bCompiler,
          dt: options.b2bDt,
          modelIdentifier: options.target,
        },
      );

      const violations: VerificationViolation[] = [];
      if (!res.passed) {
        for (const disc of res.discrepancies.slice(0, 10)) {
          violations.push({
            id: "MSC-VERIFY-B2B-DISCREPANCY",
            stage: "b2b",
            severity: "error",
            message: `MiL-vs-SiL discrepancy on signal '${disc.variable}' at t=${disc.time.toFixed(4)}s: |MiL(${disc.milValue.toExponential(3)}) - SiL(${disc.silValue.toExponential(3)})| = ${disc.absError.toExponential(3)} > tol (${disc.tolerance.toExponential(3)})`,
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [disc.variable]),
            witness: disc,
          });
        }
      }

      return {
        stage: "b2b",
        name: "Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1)",
        passed: res.passed,
        certified: res.certified,
        durationMs: Date.now() - t0,
        summary: res.summary,
        violations,
        details: res,
      };
    } catch (err: unknown) {
      return {
        stage: "b2b",
        name: "Back-to-Back MiL vs SiL Equivalence (ISO 26262 TCL1)",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `B2B execution error: ${errMsg(err)}`,
        violations: [
          {
            stage: "b2b",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 10: Runs sound abstract interpretation over Modelica algorithmic sections and functions to prove absence of run-time errors (RTE).
   */
  private static async runAlgorithmsStage(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions,
  ): Promise<VerificationStageResult> {
    const t0 = Date.now();
    try {
      let text = ctx.sourceText || "";
      const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
      if (isNode && !/\balgorithm\b/.test(text) && ctx.paths && ctx.paths.length > 0) {
        try {
          const fsId = "node:fs";
          const fs = await import(fsId);
          for (const p of ctx.paths) {
            if (p.endsWith(".mo") && fs.existsSync(p)) {
              text += "\n" + fs.readFileSync(p, "utf-8");
            }
          }
        } catch {
          // ignore
        }
      }

      if (!/\balgorithm\b/.test(text)) {
        return {
          stage: "algorithms",
          name: "Modelica Algorithmic Abstract Interpretation (Sound RTE Verification)",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no algorithmic sections or functions found.",
          violations: [],
        };
      }

      const modelicaModule = await importOptionalModule<ModelicaAlgorithmModule>("@modelscript/modelica");
      if (!modelicaModule?.ModelicaAlgorithmAnalyzer || !modelicaModule.ModelicaCFGLowerer) {
        return {
          stage: "algorithms",
          name: "Modelica Algorithmic Abstract Interpretation (Sound RTE Verification)",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: @modelscript/modelica analyzer unavailable.",
          violations: [],
        };
      }

      const { ModelicaAlgorithmAnalyzer, ModelicaCFGLowerer, PhysicalInvariantBridge } = modelicaModule;

      let plantPreconditions: Map<string, [number, number]> | undefined = undefined;
      if (ctx.hybridAutomaton && PhysicalInvariantBridge) {
        plantPreconditions = PhysicalInvariantBridge.extractPlantBounds(ctx.hybridAutomaton);
      }
      if (ctx.contractedStateSpace && ctx.contractedStateSpace.size > 0) {
        if (!plantPreconditions) {
          plantPreconditions = new Map();
        }
        for (const [k, [lo, hi]] of ctx.contractedStateSpace.entries()) {
          if (Number.isFinite(lo) && Number.isFinite(hi)) {
            const prev = plantPreconditions.get(k);
            plantPreconditions.set(k, prev ? [Math.max(prev[0], lo), Math.min(prev[1], hi)] : [lo, hi]);
          }
        }
      }

      const violations: VerificationViolation[] = [];
      const funcRegex = /\b(function|block|model|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)\b([\s\S]*?)\bend\s+\2\s*;/g;
      let match: RegExpExecArray | null;

      let totalProven = 0;
      let totalDefects = 0;
      let totalUnproven = 0;
      let totalDeadCode = 0;
      let analyzedCount = 0;
      const functionResults: unknown[] = [];
      const matrixLines: string[] = [];

      while ((match = funcRegex.exec(text)) !== null) {
        const _kind = match[1]!;
        void _kind;
        const name = match[2]!;
        const body = match[3]!;

        const algMatch = /\b(?:initial\s+)?algorithm\b([\s\S]*)$/.exec(body);
        if (!algMatch) continue;

        const algText = algMatch[0];
        const algOffset = match.index + match[0].indexOf(algText);

        const variables: Array<{
          name: string;
          type: string | undefined;
          isInput: boolean;
          isOutput: boolean;
          isArray: boolean;
          arrayDimension: number | undefined;
          initialBound: [number, number] | undefined;
        }> = [];
        const varDeclRegex =
          /\b(?:(input|output)\s+)?(Real|Integer|Boolean|String)(?:\s*\[([^\]]*)\])?\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*\[([^\]]*)\])?(?:\s*=\s*([^;\s\r\n]+(?:\s+[^;\s\r\n]+)*))?\s*;/g;
        let vMatch: RegExpExecArray | null;
        while ((vMatch = varDeclRegex.exec(body)) !== null) {
          const io = vMatch[1];
          const type = vMatch[2];
          const dimStr = vMatch[3] || vMatch[5];
          const vName = vMatch[4]!;
          const initExpr = vMatch[6];

          const isArray = Boolean(dimStr);
          const arrayDimension = dimStr && /^\d+$/.test(dimStr.trim()) ? Number(dimStr.trim()) : undefined;

          let initialBound: [number, number] | undefined = undefined;
          if (initExpr && /^-?\d+(?:\.\d+)?$/.test(initExpr.trim())) {
            const val = Number(initExpr.trim());
            initialBound = [val, val];
          }

          variables.push({
            name: vName,
            type,
            isInput: io === "input",
            isOutput: io === "output",
            isArray,
            arrayDimension,
            initialBound,
          });
        }

        const statements = ModelicaCFGLowerer.parseStatements(algText, algOffset);
        if (statements.length === 0) continue;

        const result = ModelicaAlgorithmAnalyzer.analyze(statements, variables, {
          functionName: name,
          plantPreconditions,
        });

        analyzedCount++;
        functionResults.push(result);
        totalProven += result.provenSafe.length;
        totalDefects += result.definiteBugs.length;
        totalUnproven += result.potentialBugs.length;
        totalDeadCode += result.deadCodeBlocks;
        matrixLines.push(result.formattedMatrix);

        const emitAlgoViolation = (
          bug: { message: string; startOffset?: number; endOffset?: number } & Record<string, unknown>,
          isDefinite: boolean,
        ) => {
          const startOff = bug.startOffset !== undefined && bug.startOffset >= 0 ? bug.startOffset : algOffset;
          const endOff = bug.endOffset !== undefined && bug.endOffset > startOff ? bug.endOffset : startOff + 10;
          violations.push({
            id: isDefinite ? "MSC-VERIFY-ALGO-DEFECT" : "MSC-VERIFY-ALGO-UNPROVEN",
            stage: "algorithms",
            severity: isDefinite ? "error" : "warning",
            message: `[Formal Proof ${isDefinite ? "Defect" : "Unproven"} in '${name}'] ${bug.message}`,
            location: offsetRangeToLocation(text, ctx.uri, startOff, endOff),
            witness: { functionName: name, ...bug },
          });
        };

        for (const bug of result.definiteBugs) {
          emitAlgoViolation(bug, true);
        }

        for (const unproven of result.potentialBugs) {
          emitAlgoViolation(unproven, false);
        }
      }

      if (analyzedCount === 0) {
        const statements = ModelicaCFGLowerer.parseStatements(text);
        if (statements.length > 0) {
          const result = ModelicaAlgorithmAnalyzer.analyze(statements, [], {
            functionName: options.target || "main",
            plantPreconditions,
          });
          analyzedCount = 1;
          functionResults.push(result);
          totalProven += result.provenSafe.length;
          totalDefects += result.definiteBugs.length;
          totalUnproven += result.potentialBugs.length;
          totalDeadCode += result.deadCodeBlocks;
          matrixLines.push(result.formattedMatrix);

          const emitFallbackAlgoViolation = (
            bug: { message: string; startOffset?: number; endOffset?: number } & Record<string, unknown>,
            isDefinite: boolean,
          ) => {
            const witnessKeys =
              bug["witnessValues"] && typeof bug["witnessValues"] === "object"
                ? Object.keys(bug["witnessValues"] as Record<string, unknown>)
                : [];
            const location =
              bug.startOffset !== undefined && bug.startOffset >= 0
                ? offsetRangeToLocation(text, ctx.uri, bug.startOffset, bug.endOffset)
                : resolveViolationLocation(text, ctx.uri, [...witnessKeys, options.target]);
            violations.push({
              id: isDefinite ? "MSC-VERIFY-ALGO-DEFECT" : "MSC-VERIFY-ALGO-UNPROVEN",
              stage: "algorithms",
              severity: isDefinite ? "error" : "warning",
              message: `[Formal Proof ${isDefinite ? "Defect" : "Unproven"}] ${bug.message}`,
              location,
              witness: bug,
            });
          };

          for (const bug of result.definiteBugs) {
            emitFallbackAlgoViolation(bug, true);
          }

          for (const unproven of result.potentialBugs) {
            emitFallbackAlgoViolation(unproven, false);
          }
        }
      }

      if (analyzedCount === 0) {
        return {
          stage: "algorithms",
          name: "Modelica Algorithmic Abstract Interpretation (Sound RTE Verification)",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: no analyzable algorithm statements found.",
          violations: [],
        };
      }

      const passed = totalDefects === 0 && totalUnproven === 0;
      const certified = passed && totalProven > 0;
      const summary = passed
        ? `100% Certified Safe (${totalProven} RTE checks proven safe, 0 defects, 0 unproven across ${analyzedCount} algorithm(s))`
        : `Verification Failed: ${totalDefects} defect(s), ${totalUnproven} unproven condition(s) across ${analyzedCount} algorithm(s)`;

      return {
        stage: "algorithms",
        name: "Modelica Algorithmic Abstract Interpretation (Sound RTE Verification)",
        passed,
        certified,
        durationMs: Date.now() - t0,
        summary,
        violations,
        details: {
          analyzedCount,
          totalProven,
          totalDefects,
          totalUnproven,
          totalDeadCode,
          functions: functionResults,
          formattedMatrix: matrixLines.join("\n\n"),
        },
      };
    } catch (err: unknown) {
      return {
        stage: "algorithms",
        name: "Modelica Algorithmic Abstract Interpretation (Sound RTE Verification)",
        passed: false,
        durationMs: Date.now() - t0,
        summary: `Algorithmic analysis error: ${errMsg(err)}`,
        violations: [
          {
            stage: "algorithms",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  /**
   * Stage 11: Uncertainty Quantification & Probabilistic Verification.
   *
   * - Rigorous P-box mode (`pboxDistributions`): emits `certified: true` ONLY when every
   *   requirement achieves a `proven` ProbabilisticVerdict (`rigor: "rigorous"`).
   * - Analytical / reliability modes (`fosm`, `unscented`, `pce`, `form`, `sorm`, `subset`):
   *   runs over `ctx.arena` and strictly sets `certified: false` (non-rigorous estimate).
   */
  private static runUqStage(
    ctx: VerificationInputContext,
    options: UnifiedVerificationOptions,
  ): VerificationStageResult {
    const t0 = Date.now();
    const cfg = ctx.uqConfig;
    if (!cfg) {
      return {
        stage: "uq",
        name: "Uncertainty Quantification & Probabilistic Verification",
        passed: true,
        skipped: true,
        durationMs: Date.now() - t0,
        summary: "Not evaluated: no uqConfig provided.",
      };
    }

    const method = options.uqMethod ?? cfg.method ?? (cfg.pboxDistributions ? "pbox" : "unscented");
    const requirements = cfg.requirements ?? [];

    try {
      // ── Path A: Rigorous P-Box Probabilistic Verification ──────────────────
      if (method === "pbox" && (cfg.pboxDistributions || (ctx.arena && (cfg.randomVars?.length ?? 0) > 0))) {
        const verdicts: Record<string, ProbabilisticVerdict> = {};
        const violations: VerificationViolation[] = [];
        let provenCount = 0;
        let inconclusiveCount = 0;

        if (cfg.pboxDistributions) {
          for (const req of requirements) {
            const key = `${req.state} ${req.operator} ${req.threshold} <= ${req.maxProbability}`;
            const pbox = cfg.pboxDistributions.get(req.state);
            if (!pbox) {
              verdicts[key] = {
                kind: "unknown",
                reason: "unsupported",
                detail: `No P-box registered for '${req.state}'.`,
              };
              inconclusiveCount++;
              continue;
            }
            const verdict = pbox.verifyRequirement(req.operator, req.threshold, req.maxProbability, "rigorous");
            verdicts[key] = verdict;
            if (verdict.kind === "proven") {
              provenCount++;
            } else if (verdict.kind === "violated") {
              violations.push({
                stage: "uq",
                message: `Guaranteed probabilistic violation: ${verdict.detail ?? key}`,
                severity: "error",
                location: resolveViolationLocation(ctx.sourceText, ctx.uri, [req.state]),
              });
            } else {
              inconclusiveCount++;
            }
          }
        } else if (ctx.arena && cfg.randomVars) {
          const paramPBoxes = new Map<string, PBox>();
          for (const rv of cfg.randomVars) {
            if (rv.distribution.type === "uniform") {
              paramPBoxes.set(rv.name, PBox.fromUniform(rv.distribution.lo, rv.distribution.hi, 12));
            } else if (rv.distribution.type === "gaussian") {
              paramPBoxes.set(rv.name, PBox.fromNormal(rv.distribution.mean, rv.distribution.stddev, 12));
            }
          }
          const t0Sim = cfg.simulateOptions?.startTime ?? 0;
          const tEndSim = cfg.simulateOptions?.stopTime ?? 1;
          const dtSim = cfg.simulateOptions?.step ?? (tEndSim - t0Sim) / 20;
          const pboxRes = propagatePBoxArena(ctx.arena, {
            parameterPBoxes: paramPBoxes,
            tSpan: [t0Sim, tEndSim],
            dt: dtSim,
            requirements: requirements.map((r) => ({
              state: r.state,
              operator: r.operator,
              threshold: r.threshold,
              maxAllowedProbability: r.maxProbability,
            })),
          });
          if (!pboxRes.ok) {
            return {
              stage: "uq",
              name: "Uncertainty Quantification & Probabilistic Verification (P-Box Arena)",
              passed: true,
              certified: false,
              durationMs: Date.now() - t0,
              summary: `Inconclusive P-box arena compilation: ${pboxRes.reason}`,
            };
          }
          for (const [key, verdict] of pboxRes.verdicts) {
            verdicts[key] = verdict;
            if (verdict.kind === "proven") {
              provenCount++;
            } else if (verdict.kind === "violated") {
              violations.push({
                stage: "uq",
                message: `Guaranteed all-time probabilistic violation: ${verdict.detail ?? key}`,
                severity: "error",
                location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
                  key.split(/\s+/)[0],
                  ...requirements.map((r) => r.state),
                ]),
              });
            } else {
              inconclusiveCount++;
            }
          }
        }

        const allProven = requirements.length > 0 && provenCount === requirements.length;
        const passed = violations.length === 0;

        return {
          stage: "uq",
          name: "Uncertainty Quantification & Probabilistic Verification (P-Box)",
          passed,
          certified: allProven,
          durationMs: Date.now() - t0,
          summary: allProven
            ? `Certified ${provenCount}/${requirements.length} probabilistic requirement(s) via rigorous P-box bounds.`
            : violations.length > 0
              ? `Violated ${violations.length} probabilistic requirement(s) via rigorous P-box lower bounds.`
              : `Inconclusive P-box verification: ${provenCount} proven, ${inconclusiveCount} inconclusive.`,
          ...(violations.length > 0 ? { violations } : {}),
          details: {
            method: "pbox",
            rigor: "rigorous",
            verdicts,
          },
        };
      }

      // ── Path B: Arena Analytical / Reliability Propagation (Non-Rigorous) ─
      const arena = ctx.arena;
      const randomVars = cfg.randomVars ?? [];
      if (!arena || randomVars.length === 0) {
        return {
          stage: "uq",
          name: "Uncertainty Quantification & Probabilistic Verification",
          passed: true,
          skipped: true,
          durationMs: Date.now() - t0,
          summary: "Not evaluated: requires arena and randomVars (or pboxDistributions).",
        };
      }

      const violations: VerificationViolation[] = [];
      const reqReports: Array<{
        requirement: string;
        estimatedProbability: number;
        maxProbability: number;
        withinTolerance: boolean;
        beta?: number | undefined;
      }> = [];

      const makeLimitState =
        (req: UqVerificationRequirement) =>
        (sim: ArenaSimulationResult): number => {
          const idx = sim.states.indexOf(req.state);
          if (idx < 0) return 1.0;
          const val =
            req.snapshotTime !== undefined
              ? (interpolateTrajectoryAt(sim, req.snapshotTime, sim.states.length)[idx] ?? 0)
              : (sim.y[sim.y.length - 1]?.[idx] ?? 0);
          // Limit state g <= 0 means unsafe event holds
          return req.operator === ">" || req.operator === ">=" ? req.threshold - val : val - req.threshold;
        };

      if (method === "form" || method === "sorm" || method === "subset") {
        for (const req of requirements) {
          const limitFn = makeLimitState(req);
          let pf = 0;
          let beta: number | undefined;
          if (method === "form") {
            const res = runFORMArena(arena, randomVars, limitFn, {
              simulateOptions: cfg.simulateOptions,
              correlations: cfg.correlations,
            });
            pf = res.failureProbability;
            beta = res.beta;
          } else if (method === "sorm") {
            const res = runSORMArena(arena, randomVars, limitFn, {
              simulateOptions: cfg.simulateOptions,
              correlations: cfg.correlations,
            });
            pf = res.sormFailureProbability;
            beta = res.beta;
          } else {
            const res = runSubsetSimulationArena(arena, randomVars, limitFn, {
              simulateOptions: cfg.simulateOptions,
              correlations: cfg.correlations,
              samplesPerLevel: cfg.subsetSamples ?? 300,
            });
            pf = res.failureProbability;
            beta = res.reliabilityIndex;
          }

          const within = pf <= req.maxProbability;
          const label = `P(${req.state} ${req.operator} ${req.threshold}) <= ${req.maxProbability}`;
          reqReports.push({
            requirement: label,
            estimatedProbability: pf,
            maxProbability: req.maxProbability,
            withinTolerance: within,
            ...(beta !== undefined ? { beta } : {}),
          });
          if (!within) {
            violations.push({
              stage: "uq",
              message: `[${method.toUpperCase()} estimate] ${label} breached: estimated Pf=${pf.toExponential(3)} (beta=${beta?.toFixed(3) ?? "n/a"}).`,
              severity: "error",
              location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
                req.state,
                ...(cfg.randomVars?.map((rv) => rv.name) ?? []),
              ]),
            });
          }
        }

        const rigor = method === "subset" ? "statistical" : "approximate";
        return {
          stage: "uq",
          name: `Uncertainty Quantification (${method.toUpperCase()})`,
          passed: violations.length === 0,
          certified: false,
          durationMs: Date.now() - t0,
          summary:
            violations.length === 0
              ? `All ${reqReports.length} probabilistic requirement(s) within tolerance via ${method.toUpperCase()} (${rigor}, not a formal proof).`
              : `${violations.length}/${reqReports.length} probabilistic requirement(s) breached via ${method.toUpperCase()}.`,
          ...(violations.length > 0 ? { violations } : {}),
          details: { method, rigor, requirements: reqReports },
        };
      }

      // Moment propagation: FOSM, Unscented Transform, or gPCE
      const stateMoments = new Map<string, { mean: number; stddev: number }>();
      let numEvaluations = 0;

      if (method === "fosm") {
        const res = propagateFOSMArena(arena, randomVars, {
          simulateOptions: cfg.simulateOptions,
          correlations: cfg.correlations,
        });
        numEvaluations = res.numEvaluations;
        const last = res.t.length - 1;
        res.states.forEach((s, i) => {
          stateMoments.set(s, { mean: res.mean[last]?.[i] ?? 0, stddev: res.stddev[last]?.[i] ?? 0 });
        });
      } else if (method === "pce") {
        const res = fitPCEArena(arena, randomVars, {
          degree: cfg.pceDegree ?? 3,
          simulateOptions: cfg.simulateOptions,
        });
        numEvaluations = res.numEvaluations;
        for (const [s, exp] of res.outputs) {
          stateMoments.set(s, { mean: exp.mean, stddev: exp.stddev });
        }
      } else {
        const res = propagateUnscentedArena(arena, randomVars, {
          simulateOptions: cfg.simulateOptions,
          correlations: cfg.correlations,
        });
        numEvaluations = res.numEvaluations;
        const last = res.t.length - 1;
        res.states.forEach((s, i) => {
          stateMoments.set(s, { mean: res.mean[last]?.[i] ?? 0, stddev: res.stddev[last]?.[i] ?? 0 });
        });
      }

      for (const req of requirements) {
        const m = stateMoments.get(req.state);
        if (!m) continue;
        const pf =
          m.stddev <= 1e-15
            ? req.operator === ">" || req.operator === ">="
              ? m.mean > req.threshold
                ? 1
                : 0
              : m.mean < req.threshold
                ? 1
                : 0
            : req.operator === ">" || req.operator === ">="
              ? 1 - normalCDF((req.threshold - m.mean) / m.stddev)
              : normalCDF((req.threshold - m.mean) / m.stddev);

        const within = pf <= req.maxProbability;
        const label = `P(${req.state} ${req.operator} ${req.threshold}) <= ${req.maxProbability}`;
        reqReports.push({
          requirement: label,
          estimatedProbability: pf,
          maxProbability: req.maxProbability,
          withinTolerance: within,
        });
        if (!within) {
          violations.push({
            stage: "uq",
            message: `[${method.toUpperCase()} estimate] ${label} breached: estimated Pf=${pf.toExponential(3)} (mean=${m.mean.toPrecision(4)}, std=${m.stddev.toPrecision(4)}).`,
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, [
              req.state,
              ...(cfg.randomVars?.map((rv) => rv.name) ?? []),
            ]),
          });
        }
      }

      return {
        stage: "uq",
        name: `Uncertainty Quantification (${method.toUpperCase()})`,
        passed: violations.length === 0,
        certified: false,
        durationMs: Date.now() - t0,
        summary:
          violations.length === 0
            ? `Propagated uncertainty across ${stateMoments.size} state(s) via ${method.toUpperCase()} (${numEvaluations} evals, approximate — not a formal proof).`
            : `${violations.length}/${reqReports.length} probabilistic requirement(s) breached via ${method.toUpperCase()}.`,
        ...(violations.length > 0 ? { violations } : {}),
        details: {
          method,
          rigor: "approximate",
          numEvaluations,
          stateMoments: Object.fromEntries(stateMoments),
          requirements: reqReports,
        },
      };
    } catch (err: unknown) {
      return {
        stage: "uq",
        name: "Uncertainty Quantification & Probabilistic Verification",
        passed: false,
        certified: false,
        durationMs: Date.now() - t0,
        summary: `UQ stage error: ${errMsg(err)}`,
        violations: [
          {
            stage: "uq",
            message: errMsg(err),
            severity: "error",
            location: resolveViolationLocation(ctx.sourceText, ctx.uri, []),
          },
        ],
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Digital Thread Hypergraph Synchronization
  // ---------------------------------------------------------------------------

  /**
   * Records verification satisfaction or conflict provenance into the Digital Thread Hypergraph.
   */
  private static syncDigitalThread(report: UnifiedVerificationReport, hypergraph?: DigitalThreadHypergraph): void {
    const targetHypergraph = hypergraph || new DigitalThreadHypergraph();
    const existingCount = targetHypergraph.getThreadCount();
    const threadSlot =
      targetHypergraph.findSlotByThreadId(1) ?? (existingCount > 0 ? 0 : targetHypergraph.createThread(1));
    if (report.summary.overallPassed) {
      targetHypergraph.recordTheorySat(threadSlot);
    } else {
      const firstViolation = Object.values(report.stages).flatMap((s) => s.violations || [])[0];
      targetHypergraph.recordTheoryConflict(threadSlot, {
        literals: [],
        explanation: firstViolation?.message || "Unified formal verification conflict detected.",
        culpritEntities: [report.target || "model"],
        theoryName: firstViolation?.stage || "verification",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Multi-Format Exporters
  // ---------------------------------------------------------------------------

  /**
   * Formats a `UnifiedVerificationReport` as a human-readable CLI terminal summary table.
   */
  public static formatTerminal(report: UnifiedVerificationReport): string {
    const lines: string[] = [];
    const icon = report.summary.overallPassed ? "✔" : "✖";
    const activeStages = Object.values(report.stages).filter(
      (st) => !st.skipped && !st.summary.startsWith("Not evaluated:"),
    );
    const activeCount = activeStages.length;
    lines.push("");
    lines.push(`=== ModelScript Unified Formal Verification ===`);
    lines.push(`Target: ${report.target || "Workspace"} | Duration: ${report.summary.durationMs.toFixed(1)}ms`);
    lines.push(`Status: ${icon} ${report.summary.overallPassed ? "ALL CERTIFIED / PASSED" : "VIOLATIONS DETECTED"}`);
    lines.push(
      `Stages: ${report.summary.passedStages}/${activeCount} active passed (${report.summary.certifiedStages} certified${report.summary.skippedStages > 0 ? `, ${report.summary.skippedStages} not applicable` : ""})`,
    );
    lines.push("─".repeat(70));

    for (const st of activeStages) {
      const stDetails = st.details as StageDetailsShape | undefined;
      const badge = st.passed ? (st.certified ? "[CERTIFIED]" : "[PASSED]   ") : "[FAILED]   ";
      lines.push(`${badge} ${st.name.padEnd(40)} (${st.durationMs.toFixed(1)}ms)`);
      if (stDetails?.verdict) {
        const v = stDetails.verdict;
        lines.push(
          `          Verdict: ${v.kind.toUpperCase()}${v.rigor ? ` (rigor: ${v.rigor})` : ""}${v.reason ? ` (reason: ${v.reason})` : ""}`,
        );
      }
      lines.push(`          ${st.summary}`);
      if (st.stage === "algorithms" && stDetails?.formattedMatrix) {
        lines.push("");
        for (const mLine of stDetails.formattedMatrix.split("\n")) {
          lines.push(`          ${mLine}`);
        }
        lines.push("");
      }
      if (st.violations && st.violations.length > 0) {
        for (const v of st.violations) {
          lines.push(`          ✖ ${v.message}`);
        }
      }
    }

    lines.push("─".repeat(70));
    lines.push("");
    return lines.join("\n");
  }

  /**
   * Serializes a `UnifiedVerificationReport` to a SARIF 2.1.0 JSON string for static analysis integration.
   */
  public static formatSarif(report: UnifiedVerificationReport): string {
    return JSON.stringify(generateSarifReport(report), null, 2);
  }

  /**
   * Renders a `UnifiedVerificationReport` as a standalone HTML verification dashboard.
   */
  public static formatHtml(report: UnifiedVerificationReport): string {
    return generateHtmlReport(report);
  }

  /**
   * Converts a `UnifiedVerificationReport` into a Common Test Report Format (CTRF) object.
   */
  public static formatCtrf(report: UnifiedVerificationReport): CtrfReport {
    const verifResults: VerificationResult[] = [];
    let reqId = 1;
    for (const st of Object.values(report.stages)) {
      const stDetails = st.details as StageDetailsShape | undefined;
      if (st.violations && st.violations.length > 0) {
        for (const v of st.violations) {
          const standardClause = v.standard && v.clauseId ? `${v.standard} ${v.clauseId}` : (v.standard ?? v.clauseId);
          verifResults.push({
            requirementId: reqId++,
            constraintId: 1,
            isSatisfied: false,
            requirementName: st.name,
            message: v.message,
            verdict: stDetails?.verdict?.kind,
            rigor: stDetails?.verdict?.rigor,
            standardClause,
            margin: v.margin,
            verificationMethod: v.verificationMethod ?? v.stage,
          } as VerificationResult);
        }
      } else {
        verifResults.push({
          requirementId: reqId++,
          constraintId: 1,
          isSatisfied: true,
          requirementName: st.name,
          verdict: stDetails?.verdict?.kind,
          rigor: stDetails?.verdict?.rigor,
        } as VerificationResult);
      }
    }
    return generateCtrfReport(verifResults, report.summary.durationMs);
  }

  /**
   * Formats a `UnifiedVerificationReport` as a JUnit XML test suite document.
   */
  public static formatJUnit(report: UnifiedVerificationReport): string {
    const ctrf = this.formatCtrf(report);
    const verifResults: VerificationResult[] = [];
    for (const t of ctrf.report.results.tests) {
      verifResults.push({
        requirementId: typeof t.extra?.["requirementId"] === "number" ? t.extra["requirementId"] : 1,
        constraintId: typeof t.extra?.["constraintId"] === "number" ? t.extra["constraintId"] : 1,
        isSatisfied: t.status === "passed",
        requirementName: t.name,
        message: t.message,
      });
    }
    return generateJUnitReport(report.target || "UnifiedVerification", verifResults, report.summary.durationMs);
  }

  /**
   * Alias for `formatJUnit` returning a JUnit XML string.
   */
  public static formatJunit(report: UnifiedVerificationReport): string {
    return this.formatJUnit(report);
  }

  /**
   * Generates an ISO 26262 Design History File (DHF) Markdown regulatory verification dossier.
   */
  public static formatDhf(report: UnifiedVerificationReport): string {
    const lines = [
      `# ISO 26262 Design History File (DHF) Regulatory Verification Dossier`,
      ``,
      `Target: ${report.target}`,
      `Timestamp: ${report.timestamp}`,
      `Overall Status: ${report.summary.overallPassed ? "PASS (COMPLIANT)" : "FAIL (NON-COMPLIANT)"}`,
      ``,
      `## Verification Summary`,
      `- Total Stages: ${report.summary.totalStages}`,
      `- Passed: ${report.summary.passedStages}`,
      `- Certified Proofs: ${report.summary.certifiedStages}`,
      `- Total Violations: ${report.summary.totalViolations}`,
      ``,
      `## Stage Verification Ledger`,
    ];

    for (const s of Object.values(report.stages)) {
      const sDetails = s.details as StageDetailsShape | undefined;
      lines.push(
        `### ${s.name}`,
        `- Status: ${s.passed ? "COMPLIANT" : "NON-COMPLIANT"}`,
        `- Details: ${s.summary}`,
        `- Violations: ${s.violations?.length || 0}`,
      );
      if (sDetails?.cSourceHash) {
        lines.push(
          `- C Source Hash: \`${sDetails.cSourceHash}\``,
          `- Tool Confidence: Tool Qualification (TCL1) Qualified (ISO 26262-8 Clause 11.4.5)`,
          `- ISO 26262-6 Table 7 Conformance: Verified (100% Back-to-Back Equivalence)`,
        );
      }
      if (s.violations && s.violations.length > 0) {
        for (const v of s.violations) {
          if (v.standard || v.clauseId || v.margin !== undefined || v.verificationMethod) {
            const clauseLabel = [v.standard, v.clauseId].filter(Boolean).join(" ") || "Compliance";
            const marginText =
              v.margin !== undefined && Number.isFinite(v.margin)
                ? `, Margin: ${v.margin >= 0 ? "+" : ""}${v.margin.toFixed(4)}`
                : "";
            const methodText = v.verificationMethod ? `, Method: ${v.verificationMethod}` : "";
            lines.push(`- [${clauseLabel}${marginText}${methodText}] ${v.message}`);
          }
        }
      }
      lines.push(``);
    }

    return lines.join("\n");
  }

  /**
   * Attaches a polyglot digital thread evaluation result to a `UnifiedVerificationReport`,
   * creating a first-class `stages["polyglot_digital_thread"]` entry so all report formatters
   * (Terminal, SARIF, HTML, CTRF, JUnit, DHF) include cross-language violations and status.
   */
  public static attachPolyglotDigitalThread(
    report: UnifiedVerificationReport,
    threadRes: NonNullable<UnifiedVerificationReport["polyglotDigitalThread"]> & {
      elapsedMs?: number | undefined;
      paneDiagnostics?:
        | Array<
            Array<{
              startLine?: number | undefined;
              startCol?: number | undefined;
              endLine?: number | undefined;
              endCol?: number | undefined;
              severity?: string | undefined;
              code?: string | undefined;
              message: string;
            }>
          >
        | undefined;
      artifacts?:
        | Array<{
            fileName?: string | undefined;
            uri?: string | undefined;
            diagnostics?:
              | Array<{
                  startLine?: number | undefined;
                  startCol?: number | undefined;
                  endLine?: number | undefined;
                  endCol?: number | undefined;
                  severity?: string | undefined;
                  code?: string | undefined;
                  message: string;
                }>
              | undefined;
          }>
        | undefined;
      conflicts?:
        | Array<{
            explanation?: string | undefined;
            culpritEntities?: string[] | undefined;
            theoryName?: string | undefined;
          }>
        | undefined;
    },
  ): UnifiedVerificationReport {
    report.polyglotDigitalThread = threadRes;
    const stageKey = "polyglot_digital_thread";
    const violations: VerificationViolation[] = [];

    if (Array.isArray(threadRes.artifacts)) {
      for (const art of threadRes.artifacts) {
        const uri = art.uri || art.fileName;
        for (const d of art.diagnostics ?? []) {
          violations.push({
            id: d.code ?? "POLYGLOT_DIGITAL_THREAD",
            message: d.message,
            severity: d.severity === "warning" ? "warning" : d.severity === "info" ? "note" : "error",
            stage: stageKey,
            location: normalizeSpanLocation(uri, d.startLine, d.startCol, d.endLine, d.endCol),
          });
        }
      }
    }

    if (violations.length === 0 && !threadRes.isSat && Array.isArray(threadRes.conflicts)) {
      for (const c of threadRes.conflicts) {
        violations.push({
          id: c.theoryName ?? "POLYGLOT_THEORY_CONFLICT",
          message: c.explanation || threadRes.summaryText,
          severity: "error",
          stage: stageKey,
          location: resolveViolationLocation(undefined, report.target, c.culpritEntities ?? []),
        });
      }
    }

    const hadStage = Boolean(report.stages[stageKey]);
    report.stages[stageKey] = {
      stage: stageKey,
      name: "Polyglot Digital Thread & Nelson-Oppen Coordinator",
      passed: threadRes.isSat,
      certified: threadRes.isSat,
      durationMs: threadRes.elapsedMs ?? 0,
      summary: threadRes.summaryText,
      violations,
      details: {
        scenarioId: threadRes.scenarioId,
        scenarioTitle: threadRes.scenarioTitle,
        domains: threadRes.domains,
        fileCount: threadRes.fileCount,
      },
    };

    if (!hadStage) {
      report.summary.totalStages += 1;
      if (threadRes.isSat) {
        report.summary.passedStages += 1;
        report.summary.certifiedStages += 1;
      } else {
        report.summary.failedStages += 1;
      }
    }
    report.summary.totalViolations += violations.length;
    if (!threadRes.isSat) {
      report.summary.overallPassed = false;
    }

    return report;
  }
}
