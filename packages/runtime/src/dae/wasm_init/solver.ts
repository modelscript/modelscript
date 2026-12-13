// SPDX-License-Identifier: AGPL-3.0-or-later

import { getArenaRuntimeState } from "../arena_runtime_state.js";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  VarAttrKind,
  VarType,
  Variability,
  differentiateArenaExpressionWrt,
} from "../wasm_dae.js";
import { setInitPreVarIds } from "../wasm_evaluator.js";
import { buildInitBLT } from "./blt.js";
import {
  buildInitSparsityPattern,
  canonicalizeScalarizedSubscripts,
  collectExprNameIds,
  containsHomotopyCall,
  evaluateInitRichValue,
  executeInitArenaStatements,
  expandArrayExprForCount,
  expandForEquationArena,
  extractSimpleName,
  extractVariableBoundsAndNominal,
  flatElements,
  isEqInitialFlag,
  resolveConstSubscriptName,
  safeEvalInitRuntime,
} from "./helpers.js";
import { runArenaHomotopyFallback, runOperatorHomotopy } from "./homotopy_strategies.js";
import {
  runArcLengthHomotopy,
  runNewton,
  runPseudoTransientRelaxation,
  runSbbFallback,
} from "./newton_and_fallbacks.js";
import type { ArenaInitSolverResult, ImplicitInitBlock, VariableBoundsAndNominal } from "./types.js";

/**
 * Ensure all residual expressions evaluate finitely before entering Newton/homotopy solvers.
 * Handles explicit assignment chains and breaks 0/0 or log(0)/sqrt(negative) singularities at
 * zero-initialized guesses using deterministic, distinct nominal-scaled perturbations.
 */
function seedNonFiniteInitResiduals(
  arena: DAEBuilder,
  eqPairs: { lhs: number; rhs: number }[],
  residualExprIds: number[],
  unknownList: number[],
  nSolve: number,
  valuesByStringId: Float64Array,
  varBounds: VariableBoundsAndNominal[],
  tol = 1e-10,
): void {
  const computeMaxResidual = (): { finite: boolean; maxAbs: number } => {
    let maxAbs = 0;
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      const v = safeEvalInitRuntime(arena, exprId, valuesByStringId);
      if (!Number.isFinite(v)) return { finite: false, maxAbs: Infinity };
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
    return { finite: true, maxAbs };
  };

  const unknownSet = new Set(unknownList.slice(0, nSolve));
  const hadNonZeroStart = new Set<number>();
  for (let i = 0; i < nSolve; i++) {
    const id = unknownList[i]!;
    if ((valuesByStringId[id] ?? 0) !== 0) {
      hadNonZeroStart.add(id);
    }
  }
  const maxSeedPasses = Math.min(Math.max(eqPairs.length, 3), 10);
  const propagateExplicitChain = (stopOnAllFinite: boolean, preserveNonZeroStarts: boolean): void => {
    const tryAssign = (id: number, exprId: number): boolean => {
      if (!unknownSet.has(id)) return false;
      if (preserveNonZeroStarts && hadNonZeroStart.has(id)) return false;
      const val = safeEvalInitRuntime(arena, exprId, valuesByStringId);
      if (Number.isFinite(val) && valuesByStringId[id] !== val) {
        valuesByStringId[id] = val;
        return true;
      }
      return false;
    };

    for (let pass = 0; pass < maxSeedPasses; pass++) {
      let progress = false;
      for (const eq of eqPairs) {
        const lhsKind = eq.lhs >= 0 ? arena.getExprKind(eq.lhs) : -1;
        const rhsKind = eq.rhs >= 0 ? arena.getExprKind(eq.rhs) : -1;
        if (lhsKind === ExprKind.Name) {
          if (tryAssign(arena.getExprData1(eq.lhs), eq.rhs)) {
            progress = true;
          }
          continue;
        }
        if (rhsKind === ExprKind.Name) {
          if (tryAssign(arena.getExprData1(eq.rhs), eq.lhs)) {
            progress = true;
          }
        }
      }
      if (!progress || (stopOnAllFinite && computeMaxResidual().finite)) break;
    }
  };

  const initialStatus = computeMaxResidual();
  if (initialStatus.finite) {
    if (initialStatus.maxAbs <= tol) return;
    const prev = new Float64Array(nSolve);
    for (let i = 0; i < nSolve; i++) prev[i] = valuesByStringId[unknownList[i]!] ?? 0;
    propagateExplicitChain(false, true);
    const afterStatus = computeMaxResidual();
    if (!afterStatus.finite || afterStatus.maxAbs >= initialStatus.maxAbs) {
      for (let i = 0; i < nSolve; i++) valuesByStringId[unknownList[i]!] = prev[i]!;
    }
    return;
  }

  propagateExplicitChain(true, true);
  if (computeMaxResidual().finite) return;

  propagateExplicitChain(true, false);
  if (computeMaxResidual().finite) return;

  // Break zero-division / domain singularities (e.g., p_s / (vps - vns) when vps=vns=0)
  // by assigning distinct positive nominal-scaled guesses to zero-valued unknowns.
  const scales = [1.0, 1e-2, 1e-4, -1e-2];
  for (const s of scales) {
    let touched = false;
    for (let j = 0; j < nSolve; j++) {
      const id = unknownList[j]!;
      const cur = valuesByStringId[id] ?? 0;
      if (cur === 0) {
        const b = varBounds[j];
        const nom = b?.nominal ?? 1.0;
        const distinct = 1.0 + ((j % 11) + 1) * 0.137;
        const raw = s * distinct * nom;
        const clamped = b ? Math.max(b.min, Math.min(b.max, raw)) : raw;
        if (Number.isFinite(clamped) && clamped !== 0) {
          valuesByStringId[id] = clamped;
          touched = true;
        }
      }
    }
    if (computeMaxResidual().finite || !touched) break;
  }
}

function trySolveMixedDiscreteBlock(
  arena: DAEBuilder,
  block: ImplicitInitBlock,
  valuesByStringId: Float64Array,
  tol: number,
): { converged: boolean; iterations: number; residualNorm: number } | null {
  if (!block.hasDiscreteVars || block.unknowns.length !== block.equations.length || block.unknowns.length < 2) {
    return null;
  }

  const discreteSlots: { idx: number; nameId: number; isBool: boolean; defExpr: number }[] = [];
  const contUnknowns: string[] = [];
  const contEquations: { lhs: number; rhs: number }[] = [];

  for (let i = 0; i < block.unknowns.length; i++) {
    const vName = block.unknowns[i]!;
    const vIdx = arena.getVarIdxByName(vName);
    const vType = vIdx >= 0 ? arena.getVarType(vIdx) : VarType.Real;
    const eq = block.equations[i]!;
    if (vType === VarType.Boolean || vType === VarType.Integer) {
      const lhsName = extractSimpleName(eq.lhs, arena);
      const rhsName = extractSimpleName(eq.rhs, arena);
      const defExpr = lhsName === vName ? eq.rhs : rhsName === vName ? eq.lhs : -1;
      if (defExpr < 0) return null;
      discreteSlots.push({
        idx: i,
        nameId: arena.interner.intern(vName),
        isBool: vType === VarType.Boolean,
        defExpr,
      });
    } else {
      contUnknowns.push(vName);
      contEquations.push(eq);
    }
  }

  if (discreteSlots.length === 0 || contUnknowns.length === 0) return null;

  const evalFullResidual = (): number => {
    let norm = 0;
    for (const eq of block.equations) {
      const diff =
        safeEvalInitRuntime(arena, eq.lhs, valuesByStringId) - safeEvalInitRuntime(arena, eq.rhs, valuesByStringId);
      if (!Number.isFinite(diff)) return NaN;
      norm += Math.abs(diff);
    }
    return norm;
  };

  const contBlock: ImplicitInitBlock = {
    type: "implicit",
    unknowns: contUnknowns,
    equations: contEquations,
    hasDiscreteVars: false,
  };

  const seenModes = new Set<string>();
  let totalIters = 0;
  let lastNorm = Infinity;
  const modeKey = (): string => discreteSlots.map((d) => valuesByStringId[d.nameId] ?? 0).join(",");

  for (let modeIter = 0; modeIter < 12; modeIter++) {
    const curMode = modeKey();
    if (seenModes.has(curMode)) break;
    seenModes.add(curMode);

    const contRes = solveImplicitBlock(arena, contBlock, valuesByStringId, tol);
    totalIters += contRes.iterations;

    let discreteChanged = false;
    for (const slot of discreteSlots) {
      const raw = safeEvalInitRuntime(arena, slot.defExpr, valuesByStringId);
      if (!Number.isFinite(raw)) continue;
      const nextVal = slot.isBool ? (raw !== 0 ? 1 : 0) : Math.round(raw);
      if ((valuesByStringId[slot.nameId] ?? 0) !== nextVal) {
        valuesByStringId[slot.nameId] = nextVal;
        discreteChanged = true;
      }
    }

    lastNorm = evalFullResidual();
    if (contRes.converged && !discreteChanged && Number.isFinite(lastNorm) && lastNorm < Math.max(tol, 1e-8)) {
      return { converged: true, iterations: totalIters, residualNorm: lastNorm };
    }
    if (!discreteChanged) break;
  }

  return null;
}

function collectSemiLinearCalls(
  arena: DAEBuilder,
  exprId: number,
  out: { mExpr: number; hPosExpr: number; hNegExpr: number }[],
  visited = new Set<number>(),
): void {
  if (exprId < 0 || visited.has(exprId)) return;
  visited.add(exprId);
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Call) {
    const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    const shortName = fnName.includes(".") ? fnName.slice(fnName.lastIndexOf(".") + 1) : fnName;
    const firstArg = arena.getExprLeft(exprId);
    const argCount = arena.getExprRight(exprId);
    if (shortName === "semiLinear" && argCount >= 3 && firstArg >= 0) {
      const hPosExpr = arena.getExprLeft(exprId + 1);
      const hNegExpr = arena.getExprLeft(exprId + 2);
      out.push({ mExpr: firstArg, hPosExpr, hNegExpr });
    }
    for (let i = 0; i < argCount; i++) {
      collectSemiLinearCalls(arena, i === 0 ? firstArg : arena.getExprLeft(exprId + i), out, visited);
    }
  } else if (kind === ExprKind.Binary) {
    collectSemiLinearCalls(arena, arena.getExprLeft(exprId), out, visited);
    collectSemiLinearCalls(arena, arena.getExprRight(exprId), out, visited);
  } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    collectSemiLinearCalls(arena, arena.getExprLeft(exprId), out, visited);
  } else if (kind === ExprKind.IfElse) {
    collectSemiLinearCalls(arena, arena.getExprData1(exprId), out, visited);
    collectSemiLinearCalls(arena, arena.getExprLeft(exprId), out, visited);
    collectSemiLinearCalls(arena, arena.getExprRight(exprId), out, visited);
  }
}

function extractLinearCombTerms(arena: DAEBuilder, exprId: number, sign: number, coeffs: Map<string, number>): boolean {
  if (exprId < 0) return false;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) return arena.getExprData1(exprId) === 0;
  if (kind === ExprKind.RealLiteral) return arena.getExprRealValue(exprId) === 0;
  if (kind === ExprKind.Name) {
    const name = arena.interner.resolve(arena.getExprData1(exprId));
    if (!name) return false;
    coeffs.set(name, (coeffs.get(name) ?? 0) + sign);
    return true;
  }
  if (kind === ExprKind.Negate) {
    return extractLinearCombTerms(arena, arena.getExprLeft(exprId), -sign, coeffs);
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    if (op === BinOp.Add || op === BinOp.ElemAdd) {
      return (
        extractLinearCombTerms(arena, arena.getExprLeft(exprId), sign, coeffs) &&
        extractLinearCombTerms(arena, arena.getExprRight(exprId), sign, coeffs)
      );
    }
    if (op === BinOp.Sub || op === BinOp.ElemSub) {
      return (
        extractLinearCombTerms(arena, arena.getExprLeft(exprId), sign, coeffs) &&
        extractLinearCombTerms(arena, arena.getExprRight(exprId), -sign, coeffs)
      );
    }
  }
  return false;
}

function trySolveZeroFlowSemiLinearBlock(
  arena: DAEBuilder,
  block: ImplicitInitBlock,
  valuesByStringId: Float64Array,
  tol: number,
): { converged: boolean; iterations: number; residualNorm: number } | null {
  const semiCalls: { mExpr: number; hPosExpr: number; hNegExpr: number }[] = [];
  for (const eq of block.equations) {
    collectSemiLinearCalls(arena, eq.lhs, semiCalls);
    collectSemiLinearCalls(arena, eq.rhs, semiCalls);
  }
  if (semiCalls.length === 0) return null;

  let anyNonZeroStream = false;
  for (const sc of semiCalls) {
    const mVal = safeEvalInitRuntime(arena, sc.mExpr, valuesByStringId);
    if (!Number.isFinite(mVal) || Math.abs(mVal) > 1e-12) return null;
    const hp = safeEvalInitRuntime(arena, sc.hPosExpr, valuesByStringId);
    const hn = safeEvalInitRuntime(arena, sc.hNegExpr, valuesByStringId);
    if ((Number.isFinite(hp) && hp !== 0) || (Number.isFinite(hn) && hn !== 0)) {
      anyNonZeroStream = true;
    }
  }
  if (!anyNonZeroStream) return null;

  let anyZeroUnknown = false;
  for (const u of block.unknowns) {
    if ((valuesByStringId[arena.interner.intern(u)] ?? 0) === 0) {
      anyZeroUnknown = true;
      break;
    }
  }
  if (!anyZeroUnknown) return null;

  const evalBlockResidual = (): number => {
    let norm = 0;
    for (const eq of block.equations) {
      const diff =
        safeEvalInitRuntime(arena, eq.lhs, valuesByStringId) - safeEvalInitRuntime(arena, eq.rhs, valuesByStringId);
      if (!Number.isFinite(diff)) return NaN;
      norm += Math.abs(diff);
    }
    return norm;
  };
  const initNorm = evalBlockResidual();
  if (!Number.isFinite(initNorm) || initNorm >= 1e-8) return null;

  const mVars = new Set<string>();
  const mVarPreferNeg = new Set<string>();
  for (const sc of semiCalls) {
    const directName = extractSimpleName(sc.mExpr, arena);
    if (directName) {
      mVars.add(directName);
    } else if (arena.getExprKind(sc.mExpr) === ExprKind.Negate) {
      const innerName = extractSimpleName(arena.getExprLeft(sc.mExpr), arena);
      if (innerName) {
        mVars.add(innerName);
        if (innerName.includes("ambient") || innerName.includes("source")) {
          mVarPreferNeg.add(innerName);
        }
      }
    }
  }
  if (mVars.size === 0) return null;

  // Collect all pure linear homogeneous flow conservation equations touching mVars
  const candidateRows: Map<string, number>[] = [];
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i)) continue;
    const k = arena.getEqKind(i);
    if (k !== EqKind.Simple && k !== EqKind.InitialSimple) continue;
    const coeffs = new Map<string, number>();
    if (!extractLinearCombTerms(arena, arena.getEqLhs(i), 1, coeffs)) continue;
    if (!extractLinearCombTerms(arena, arena.getEqRhs(i), -1, coeffs)) continue;
    let nonZeroTerms = 0;
    let allFlowVars = true;
    let touchesM = false;
    for (const [vName, c] of coeffs.entries()) {
      if (Math.abs(c) < 1e-12) {
        coeffs.delete(vName);
        continue;
      }
      nonZeroTerms++;
      if (!vName.endsWith(".m_flow")) allFlowVars = false;
      if (mVars.has(vName)) touchesM = true;
    }
    if (nonZeroTerms >= 2 && (touchesM || allFlowVars) && allFlowVars) {
      candidateRows.push(coeffs);
    }
  }

  // Filter rows connected to mVars and include their variables
  const flowVarSet = new Set<string>(mVars);
  let grown = true;
  while (grown) {
    grown = false;
    for (const row of candidateRows) {
      let connected = false;
      for (const v of row.keys()) {
        if (flowVarSet.has(v)) {
          connected = true;
          break;
        }
      }
      if (connected) {
        for (const v of row.keys()) {
          if (!flowVarSet.has(v)) {
            flowVarSet.add(v);
            grown = true;
          }
        }
      }
    }
  }

  const colVars = Array.from(flowVarSet).filter((v) => {
    const vIdx = arena.getVarIdxByName(v);
    return (vIdx < 0 || !arena.isVarFixed(vIdx)) && Math.abs(valuesByStringId[arena.interner.intern(v)] ?? 0) <= 1e-12;
  });
  if (colVars.length === 0) return null;
  const colIdxMap = new Map(colVars.map((v, idx) => [v, idx]));
  const activeRows = candidateRows.filter((row) => {
    for (const v of row.keys()) {
      if (!colIdxMap.has(v)) return false;
    }
    return true;
  });

  // RREF on activeRows * m = 0 to assign exact nullspace flows preserving KCL at junctions
  const nCols = colVars.length;
  const mat: number[][] = activeRows.map((row) => {
    const arr = new Array<number>(nCols).fill(0);
    for (const [v, c] of row.entries()) arr[colIdxMap.get(v)!] = c;
    return arr;
  });
  const pivotCols: number[] = [];
  let r = 0;
  for (let c = 0; c < nCols && r < mat.length; c++) {
    let piv = -1;
    for (let i = r; i < mat.length; i++) {
      if (Math.abs(mat[i]![c]!) > 1e-9) {
        piv = i;
        break;
      }
    }
    if (piv === -1) continue;
    [mat[r], mat[piv]] = [mat[piv]!, mat[r]!];
    const diag = mat[r]![c]!;
    for (let j = c; j < nCols; j++) mat[r]![j] = mat[r]![j]! / diag;
    for (let i = 0; i < mat.length; i++) {
      if (i !== r && Math.abs(mat[i]![c]!) > 1e-9) {
        const factor = mat[i]![c]!;
        for (let j = c; j < nCols; j++) {
          mat[i]![j] = mat[i]![j]! - factor * mat[r]![j]!;
        }
      }
    }
    pivotCols.push(c);
    r++;
  }

  const pivotSet = new Set(pivotCols);
  const virtualM = new Float64Array(nCols);
  for (let c = 0; c < nCols; c++) {
    if (!pivotSet.has(c)) {
      const name = colVars[c]!;
      virtualM[c] =
        name.endsWith("_b.m_flow") || name.endsWith(".port_b.m_flow") || mVarPreferNeg.has(name) ? -1.0 : 1.0;
    }
  }
  for (let i = pivotCols.length - 1; i >= 0; i--) {
    const pc = pivotCols[i]!;
    let sum = 0;
    for (let j = pc + 1; j < nCols; j++) {
      sum += (mat[i]![j] ?? 0) * virtualM[j]!;
    }
    virtualM[pc] = -sum;
  }

  // Ensure every mVar actually obtained a nonzero virtual flow (handle isolated zero sums if needed)
  const savedFlows = new Map<number, number>();
  for (let c = 0; c < nCols; c++) {
    if (Math.abs(virtualM[c]!) > 1e-12) {
      const id = arena.interner.intern(colVars[c]!);
      savedFlows.set(id, valuesByStringId[id] ?? 0);
      valuesByStringId[id] = virtualM[c]!;
    }
  }
  if (savedFlows.size === 0) return null;

  const savedUnknowns = new Float64Array(block.unknowns.length);
  for (let i = 0; i < block.unknowns.length; i++) {
    savedUnknowns[i] = valuesByStringId[arena.interner.intern(block.unknowns[i]!)] ?? 0;
  }

  const solveRes = solveImplicitBlock(arena, block, valuesByStringId, tol, false);

  for (const [id, origVal] of savedFlows.entries()) {
    valuesByStringId[id] = origVal;
  }

  if (solveRes.converged) {
    // Re-evaluate H_flow variables defined directly via semiLinear back to 0 under m_flow = 0
    for (const eq of block.equations) {
      const lhsName = extractSimpleName(eq.lhs, arena);
      const rhsName = extractSimpleName(eq.rhs, arena);
      if (lhsName && !rhsName) {
        const calls: { mExpr: number; hPosExpr: number; hNegExpr: number }[] = [];
        collectSemiLinearCalls(arena, eq.rhs, calls);
        if (calls.length > 0) {
          valuesByStringId[arena.interner.intern(lhsName)] = safeEvalInitRuntime(arena, eq.rhs, valuesByStringId);
        }
      } else if (rhsName && !lhsName) {
        const calls: { mExpr: number; hPosExpr: number; hNegExpr: number }[] = [];
        collectSemiLinearCalls(arena, eq.lhs, calls);
        if (calls.length > 0) {
          valuesByStringId[arena.interner.intern(rhsName)] = safeEvalInitRuntime(arena, eq.lhs, valuesByStringId);
        }
      }
    }
    const restoredNorm = evalBlockResidual();
    if (Number.isFinite(restoredNorm) && restoredNorm < Math.max(tol, 1e-8)) {
      return { converged: true, iterations: solveRes.iterations, residualNorm: restoredNorm };
    }
  }

  for (let i = 0; i < block.unknowns.length; i++) {
    valuesByStringId[arena.interner.intern(block.unknowns[i]!)] = savedUnknowns[i]!;
  }
  return null;
}

/**
 * Solve an implicit algebraic loop block using sparse Newton with Armijo line search,
 * operator homotopy, auto homotopy, and sBB fallback.
 */
export function solveImplicitBlock(
  arena: DAEBuilder,
  block: ImplicitInitBlock,
  valuesByStringId: Float64Array,
  tol = 1e-10,
  allowZeroFlowSemiLinear = true,
): { converged: boolean; iterations: number; residualNorm: number } {
  const mixedRes = trySolveMixedDiscreteBlock(arena, block, valuesByStringId, tol);
  if (mixedRes) return mixedRes;
  if (allowZeroFlowSemiLinear) {
    const semiRes = trySolveZeroFlowSemiLinearBlock(arena, block, valuesByStringId, tol);
    if (semiRes) return semiRes;
  }
  const result: ArenaInitSolverResult = {
    valuesByStringId,
    iterations: 0,
    residualNorm: 0,
    converged: false,
  };

  const unknownList = block.unknowns.map((name) => arena.interner.intern(name));
  const residualExprIds = block.equations.map((eq) => arena.addBinaryExpr(BinOp.Sub, eq.lhs, eq.rhs));
  const nSolve = Math.min(unknownList.length, residualExprIds.length);
  if (nSolve === 0) return { converged: true, iterations: 0, residualNorm: 0 };

  const initialValuesSnapshot = new Float64Array(nSolve);
  for (let i = 0; i < nSolve; i++) {
    initialValuesSnapshot[i] = valuesByStringId[unknownList[i]!] ?? 0;
  }

  const sparsityPattern = buildInitSparsityPattern(arena, residualExprIds, unknownList, nSolve);

  const jacobianExprIds: (number | -1)[][] = [];
  for (let i = 0; i < nSolve; i++) {
    const row: (number | -1)[] = new Array(nSolve).fill(-1);
    const Ri = residualExprIds[i] ?? -1;
    if (Ri !== -1) {
      for (const j of sparsityPattern[i]!) {
        row[j] = differentiateArenaExpressionWrt(arena, Ri, unknownList[j]!);
      }
    }
    jacobianExprIds.push(row);
  }

  const varBounds = extractVariableBoundsAndNominal(arena, unknownList, valuesByStringId);

  const hasHomotopy = block.equations.some(
    (eq) => containsHomotopyCall(arena, eq.lhs) || containsHomotopyCall(arena, eq.rhs),
  );

  let converged = false;
  const blockStartMs = Date.now();
  const restoreSnapshot = (): void => {
    for (let i = 0; i < nSolve; i++) {
      valuesByStringId[unknownList[i]!] = initialValuesSnapshot[i]!;
    }
  };

  seedNonFiniteInitResiduals(
    arena,
    block.equations,
    residualExprIds,
    unknownList,
    nSolve,
    valuesByStringId,
    varBounds,
    tol,
  );

  const seededSnapshot = new Float64Array(nSolve);
  for (let i = 0; i < nSolve; i++) {
    seededSnapshot[i] = valuesByStringId[unknownList[i]!] ?? 0;
  }
  const restoreSeeded = (): void => {
    for (let i = 0; i < nSolve; i++) {
      valuesByStringId[unknownList[i]!] = seededSnapshot[i]!;
    }
  };

  if (hasHomotopy) {
    converged = runOperatorHomotopy(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        10,
        tol,
        varBounds,
      );
    }
  }

  if (!converged) {
    restoreSeeded();
    converged = runNewton(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      50,
      tol,
      varBounds,
    );
  }

  if (!converged && Date.now() - blockStartMs < 2500) {
    restoreSeeded();
    converged = runArenaHomotopyFallback(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
  }

  if (!converged && Date.now() - blockStartMs < 2500) {
    restoreSeeded();
    const snapshotF64 = new Float64Array(arena.interner.size + 16);
    for (let i = 0; i < nSolve; i++) {
      const zj = unknownList[i]!;
      snapshotF64[zj] = seededSnapshot[i]!;
    }
    converged = runArcLengthHomotopy(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      snapshotF64,
      varBounds,
    );
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
    }
  }

  if (!converged && Date.now() - blockStartMs < 2500) {
    restoreSeeded();
    converged = runPseudoTransientRelaxation(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
    }
  }

  if (!converged && nSolve <= 8 && Date.now() - blockStartMs < 2500) {
    restoreSeeded();
    converged = runSbbFallback(arena, result, residualExprIds, unknownList, nSolve, 1e-4);
    if (converged) {
      const sbbSaved = new Float64Array(nSolve);
      for (let i = 0; i < nSolve; i++) sbbSaved[i] = valuesByStringId[unknownList[i]!] ?? 0;
      const sbbNorm = result.residualNorm;
      const polished = runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
      if (!polished && (!Number.isFinite(result.residualNorm) || result.residualNorm > sbbNorm)) {
        for (let i = 0; i < nSolve; i++) valuesByStringId[unknownList[i]!] = sbbSaved[i]!;
        result.residualNorm = sbbNorm;
      }
    }
  }

  if (!converged || !Number.isFinite(result.residualNorm) || result.residualNorm > Math.max(tol, 1e-3)) {
    converged = false;
    restoreSnapshot();
  }

  result.converged = converged;
  return { converged, iterations: result.iterations, residualNorm: result.residualNorm };
}

/**
 * Solve the initial equations natively on the DAEBuilder using block-decomposed Init BLT,
 * sparse analytical Newton with Armijo backtracking line search, operator homotopy, and sBB fallback.
 *
 * @param arena The DAEBuilder containing the equations.
 * @param initialValues A Float64Array populated with start values and parameters.
 * @returns Solver result with computed initial values.
 */
export function solveInitialEquationsArena(arena: DAEBuilder, initialValues: Float64Array): ArenaInitSolverResult {
  const runtimeState = getArenaRuntimeState(arena);
  runtimeState.isInitialPhase = true;
  try {
    return solveInitialEquationsArenaInner(arena, initialValues);
  } finally {
    runtimeState.isInitialPhase = false;
  }
}

function solveInitialEquationsArenaInner(arena: DAEBuilder, initialValues: Float64Array): ArenaInitSolverResult {
  const result: ArenaInitSolverResult = {
    valuesByStringId: new Float64Array(initialValues),
    iterations: 0,
    residualNorm: 0,
    converged: true,
  };

  // Resolve scalarized array-component parameter bindings whose AST binding remains an unindexed
  // array expression (e.g. `sine[1].offset` bound to `{0.5, 0.5, 0.5}` or `{f1, f1, f1}`).
  const arrayParamUpdatedIds = new Set<number>();
  const bracketRe = /\[([^\]]+)\]/g;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const variability = arena.getVarVariability(i);
      if (variability !== Variability.Parameter && variability !== Variability.Constant) continue;
      if (arena.getVarShape(i).length > 0) continue;
      const varName = arena.getVarName(i);
      if (!varName.includes("[")) continue;
      const exprId =
        typeof arena.getExplicitVarExpression === "function"
          ? arena.getExplicitVarExpression(i)
          : arena.hasExplicitVarExpression(i)
            ? arena.getVarExpression(i)
            : -1;
      if (typeof exprId !== "number" || exprId < 0) continue;
      const ek = arena.getExprKind(exprId);
      if (ek === ExprKind.RealLiteral || ek === ExprKind.IntLiteral || ek === ExprKind.BoolLiteral) continue;
      let rich: unknown;
      try {
        rich = evaluateInitRichValue(arena, exprId, result.valuesByStringId);
      } catch {
        continue;
      }
      if (!Array.isArray(rich)) continue;
      const groups: number[][] = [];
      bracketRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = bracketRe.exec(varName)) !== null) {
        const parts = m[1]!.split(",").map((s) => Number.parseInt(s.trim(), 10));
        if (parts.length > 0 && parts.every((n) => Number.isFinite(n) && n >= 1)) {
          groups.push(parts);
        }
      }
      if (groups.length === 0) continue;
      const indexWithGroup = (arr: unknown, idxs: number[]): unknown => {
        let cur: unknown = arr;
        for (const idx of idxs) {
          if (!Array.isArray(cur) || idx < 1 || idx > cur.length) return undefined;
          cur = cur[idx - 1];
        }
        return cur;
      };
      let extracted: unknown = rich;
      for (const grp of groups) {
        if (!Array.isArray(extracted)) break;
        const next = indexWithGroup(extracted, grp);
        if (next !== undefined) extracted = next;
      }
      if (typeof extracted === "number" || typeof extracted === "boolean") {
        const scalarVal = typeof extracted === "boolean" ? (extracted ? 1 : 0) : extracted;
        const uId = arena.getVarNameId(i);
        if (uId >= 0 && uId < result.valuesByStringId.length && Number.isFinite(scalarVal)) {
          result.valuesByStringId[uId] = scalarVal;
          arrayParamUpdatedIds.add(uId);
        }
      }
    }
  }
  if (arrayParamUpdatedIds.size > 0) {
    const depRefs = new Set<number>();
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < arena.varCount; i++) {
        if (arena.isVarRemoved(i)) continue;
        const variability = arena.getVarVariability(i);
        if (variability !== Variability.Parameter && variability !== Variability.Constant) continue;
        if (arena.getVarShape(i).length > 0) continue;
        const exprId =
          typeof arena.getExplicitVarExpression === "function"
            ? arena.getExplicitVarExpression(i)
            : arena.hasExplicitVarExpression(i)
              ? arena.getVarExpression(i)
              : -1;
        if (typeof exprId !== "number" || exprId < 0) continue;
        depRefs.clear();
        collectExprNameIds(arena, exprId, depRefs);
        let touchesUpdated = false;
        for (const rid of depRefs) {
          if (arrayParamUpdatedIds.has(rid)) {
            touchesUpdated = true;
            break;
          }
        }
        if (!touchesUpdated) continue;
        const v = safeEvalInitRuntime(arena, exprId, result.valuesByStringId);
        const uId = arena.getVarNameId(i);
        if (uId >= 0 && uId < result.valuesByStringId.length && Number.isFinite(v)) {
          result.valuesByStringId[uId] = v;
          arrayParamUpdatedIds.add(uId);
        }
      }
    }
  }

  if (arena.initialAlgorithmSections && arena.initialAlgorithmSections.length > 0) {
    for (const sec of arena.initialAlgorithmSections) {
      executeInitArenaStatements(arena, sec.start, sec.count, result.valuesByStringId, true);
    }
  }

  const envLen = result.valuesByStringId.length;
  const isLocked = new Uint8Array(envLen);
  const hasExplicitStart = new Uint8Array(envLen);
  const aliasPairs: number[] = [];

  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const uId = arena.getVarNameId(i);
    if (uId >= 0 && uId < envLen) {
      const variability = arena.getVarVariability(i);
      if (
        variability === Variability.Constant ||
        arena.isVarFixed(i) ||
        (variability === Variability.Parameter && arena.hasExplicitVarExpression(i)) ||
        (arena.getVarCausality(i) === Causality.Input &&
          !arena.getVarName(i).includes(".") &&
          !arena.hasExplicitVarExpression(i))
      ) {
        isLocked[uId] = 1;
        hasExplicitStart[uId] = 2;
      } else if (
        arena.getVarAttrExprId(i, "start") !== undefined ||
        (typeof arena.getVarAttrExpr === "function" && arena.getVarAttrExpr(i, VarAttrKind.Start) > 0) ||
        arena.hasExplicitVarExpression(i)
      ) {
        hasExplicitStart[uId] = 1;
      }
    }
    const exprId = arena.getVarExpression(i);
    if (exprId !== undefined && exprId >= 0 && arena.getExprKind(exprId) === ExprKind.Name) {
      const vId = arena.getExprData1(exprId);
      if (uId >= 0 && vId >= 0 && uId !== vId) {
        aliasPairs.push(uId, vId);
      }
    }
  }

  // Recover explicit start values from removed `fixed=true` alias variables whose canonical
  // surviving representative retained only a default literal start attribute (e.g. SI.Temperature = 288.15).
  const arenaWithAlias = arena as DAEBuilder & {
    getAlias?: (v: number) => number;
    isAliasNegated?: (v: number) => boolean;
  };
  if (typeof arenaWithAlias.getAlias === "function") {
    const getStartAttrId = (varIdx: number): number => {
      const mId = arena.getVarAttrExprId(varIdx, "start");
      if (typeof mId === "number" && mId >= 0) return mId;
      if (typeof arena.getVarAttrExpr === "function") {
        const wId = arena.getVarAttrExpr(varIdx, VarAttrKind.Start);
        if (typeof wId === "number" && wId > 0) return wId;
      }
      return -1;
    };
    const isScalarLiteralExpr = (eId: number): boolean => {
      if (eId < 0) return true;
      const k = arena.getExprKind(eId);
      return k === ExprKind.RealLiteral || k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral;
    };
    for (let r = 0; r < arena.varCount; r++) {
      if (!arena.isVarRemoved(r) || !arena.isVarFixed(r)) continue;
      let targetId = arenaWithAlias.getAlias(r);
      let negated = typeof arenaWithAlias.isAliasNegated === "function" ? arenaWithAlias.isAliasNegated(r) : false;
      let targetIdx = -1;
      for (let hop = 0; targetId > 0 && hop < 32; hop++) {
        const tv = arena.lookupVariable(targetId);
        if (tv === undefined || tv < 0) {
          targetId = 0;
          break;
        }
        if (!arena.isVarRemoved(tv)) {
          targetIdx = tv;
          break;
        }
        const nextId = arenaWithAlias.getAlias(tv);
        if (!nextId || nextId === targetId) break;
        if (typeof arenaWithAlias.isAliasNegated === "function" && arenaWithAlias.isAliasNegated(tv)) {
          negated = !negated;
        }
        targetId = nextId;
      }
      if (targetIdx < 0 || targetId <= 0 || targetId >= envLen) continue;
      const rStartAttr = getStartAttrId(r);
      const tStartAttr = getStartAttrId(targetIdx);
      const rHasNonLiteralStart = rStartAttr >= 0 && !isScalarLiteralExpr(rStartAttr);
      const tHasOnlyLiteralOrMissing = isScalarLiteralExpr(tStartAttr);
      const rNonOutputOverOutput =
        arena.getVarCausality(targetIdx) === 2 /* Output */ && arena.getVarCausality(r) !== 2 && rStartAttr >= 0;
      if ((rHasNonLiteralStart && tHasOnlyLiteralOrMissing) || rNonOutputOverOutput) {
        const rNameId = arena.getVarNameId(r);
        let rVal = rStartAttr >= 0 ? safeEvalInitRuntime(arena, rStartAttr, result.valuesByStringId) : NaN;
        if (!Number.isFinite(rVal)) {
          rVal = arena.getVarStartValue(r);
        }
        if (Number.isFinite(rVal)) {
          const signedVal = negated ? -rVal : rVal;
          result.valuesByStringId[targetId] = signedVal;
          if (rNameId >= 0 && rNameId < envLen) result.valuesByStringId[rNameId] = rVal;
          isLocked[targetId] = 1;
          hasExplicitStart[targetId] = 2;
        }
      }
    }
  }

  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i)) continue;
    if (arena.getEqKind(i) === EqKind.Simple) {
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (arena.getExprKind(lhs) === ExprKind.Name && arena.getExprKind(rhs) === ExprKind.Name) {
        const uId = arena.getExprData1(lhs);
        const vId = arena.getExprData1(rhs);
        if (uId >= 0 && vId >= 0 && uId !== vId) {
          aliasPairs.push(uId, vId);
        }
      }
    }
  }

  let changed = true;
  let pass = 0;
  while (changed && pass < 10) {
    changed = false;
    pass++;
    for (let p = 0; p < aliasPairs.length; p += 2) {
      const uId = aliasPairs[p]!;
      const vId = aliasPairs[p + 1]!;
      const uVal = result.valuesByStringId[uId] ?? 0;
      const vVal = result.valuesByStringId[vId] ?? 0;
      const uExp = hasExplicitStart[uId] ?? 0;
      const vExp = hasExplicitStart[vId] ?? 0;

      if (uExp > vExp && !isLocked[vId]) {
        if (vVal !== uVal || vExp === 0) {
          result.valuesByStringId[vId] = uVal;
          hasExplicitStart[vId] = uExp;
          changed = true;
        }
      } else if (vExp > uExp && !isLocked[uId]) {
        if (uVal !== vVal || uExp === 0) {
          result.valuesByStringId[uId] = vVal;
          hasExplicitStart[uId] = vExp;
          changed = true;
        }
      } else if (uVal !== 0 && vVal === 0 && !isLocked[vId]) {
        result.valuesByStringId[vId] = uVal;
        changed = true;
      } else if (vVal !== 0 && uVal === 0 && !isLocked[uId]) {
        result.valuesByStringId[uId] = vVal;
        changed = true;
      }
    }
  }

  try {
    const initBlt = buildInitBLT(arena, result.valuesByStringId);
    const workValues =
      arena.interner.size + 64 > result.valuesByStringId.length
        ? new Float64Array(arena.interner.size + 64)
        : result.valuesByStringId;
    if (workValues !== result.valuesByStringId) {
      workValues.set(result.valuesByStringId);
    }

    const preVarIds = new Set<number>();
    for (const uName of initBlt.unknowns) {
      if (uName.startsWith("pre(") && uName.endsWith(")")) {
        const preId = arena.interner.intern(uName);
        const innerId = arena.interner.intern(uName.slice(4, -1));
        preVarIds.add(preId);
        if (workValues[preId] === 0 && innerId < workValues.length) {
          workValues[preId] = workValues[innerId] ?? 0;
        }
      }
    }
    setInitPreVarIds(arena, preVarIds);
    try {
      if (initBlt.blocks.length > 0) {
        let allConverged = true;
        let matchedCount = 0;
        for (const block of initBlt.blocks) {
          if (block.type === "explicit") {
            matchedCount++;
            const targetId = arena.interner.intern(block.target);
            const evalVal = safeEvalInitRuntime(arena, block.expr, workValues);
            if (Number.isFinite(evalVal)) {
              workValues[targetId] = evalVal;
            } else {
              allConverged = false;
            }
          } else if (block.type === "algorithm") {
            matchedCount += block.targets.length;
            executeInitArenaStatements(arena, block.sectionStart, block.sectionCount, workValues, block.isInitial);
          } else if (block.type === "implicit") {
            matchedCount += block.unknowns.length;
            const blockRes = solveImplicitBlock(arena, block, workValues, 1e-10);
            result.iterations += blockRes.iterations;
            result.residualNorm = Math.max(result.residualNorm, blockRes.residualNorm);
            if (!blockRes.converged) {
              allConverged = false;
            }
          }
        }
        if (workValues !== result.valuesByStringId) {
          result.valuesByStringId.set(workValues.subarray(0, result.valuesByStringId.length));
        }
        const allEqsMatched = (initBlt.matchedEquationCount ?? matchedCount) >= (initBlt.equationCount ?? 0);
        if (allConverged && (matchedCount >= initBlt.unknowns.size || allEqsMatched || initBlt.unknowns.size > 60)) {
          result.converged = true;
          return result;
        }
        if (initBlt.unknowns.size > 60) {
          result.converged = false;
          return result;
        }
      } else if (initBlt.unknowns.size === 0) {
        result.converged = true;
        return result;
      }
    } finally {
      setInitPreVarIds(arena, null);
    }
  } catch {
    // If BLT encounters an unsupported structure, fall back to monolithic solver below
  }

  const initialEqPairs: { lhs: number; rhs: number }[] = [];
  let explicitInitialCount = 0;
  for (let i = 0; i < arena.eqCount; i++) {
    const kind = arena.getEqKind(i);
    const isInit = kind === EqKind.InitialSimple || kind === EqKind.InitialFor || isEqInitialFlag(arena, i);
    if (kind === EqKind.InitialSimple || kind === EqKind.Simple || kind === EqKind.Array) {
      const eqLhs = arena.getEqLhs(i);
      const eqRhs = arena.getEqRhs(i);
      if (!isInit && arena.getExprKind(eqLhs) === ExprKind.Der) continue;
      let lhsElems = flatElements(eqLhs, arena);
      let rhsElems = flatElements(eqRhs, arena);
      if (lhsElems.length > 1 && rhsElems.length === 1) {
        rhsElems = expandArrayExprForCount(eqRhs, lhsElems.length, arena);
      } else if (rhsElems.length > 1 && lhsElems.length === 1) {
        lhsElems = expandArrayExprForCount(eqLhs, rhsElems.length, arena);
      }
      const n = Math.max(lhsElems.length, rhsElems.length);
      for (let j = 0; j < n; j++) {
        const l = lhsElems[j] ?? lhsElems[0];
        const r = rhsElems[j] ?? rhsElems[0];
        if (l !== undefined && r !== undefined) {
          initialEqPairs.push({
            lhs: canonicalizeScalarizedSubscripts(arena, l),
            rhs: canonicalizeScalarizedSubscripts(arena, r),
          });
          if (isInit) explicitInitialCount++;
        }
      }
    } else if (kind === EqKind.InitialFor || kind === EqKind.For) {
      const expanded = expandForEquationArena(arena, i);
      for (const eq of expanded) {
        initialEqPairs.push(eq);
        if (isInit) explicitInitialCount++;
      }
    }
  }
  if (initialEqPairs.length === 0) return result;

  const stateVars = new Set<number>();
  for (let i = 0; i < arena.exprCount; i++) {
    if (arena.getExprKind(i) === ExprKind.Der) {
      const argId = arena.getExprData1(i);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const nameId = arena.getExprData1(argId);
        const name = arena.interner.resolve(nameId);
        if (name) {
          const varIdx = arena.getVarIdxByName(name);
          if (varIdx !== -1) {
            stateVars.add(varIdx);
          }
        }
      } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
        const subName = resolveConstSubscriptName(argId, arena);
        if (subName) {
          const varIdx = arena.getVarIdxByName(subName);
          if (varIdx !== -1) {
            stateVars.add(varIdx);
          }
        }
      }
    }
  }

  const solvableVarNameIds = new Set<number>();
  let freeStatesAdded = 0;
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const v = arena.getVarVariability(i);
    if (v === Variability.Parameter || v === Variability.Constant) continue;

    if (stateVars.has(i)) {
      const derNameId = arena.interner.intern(`der(${arena.getVarName(i)})`);
      solvableVarNameIds.add(derNameId);
      if (!arena.isVarFixed(i) && freeStatesAdded < explicitInitialCount) {
        solvableVarNameIds.add(arena.getVarNameId(i));
        freeStatesAdded++;
      }
      continue;
    }

    if (arena.isVarFixed(i)) continue;

    const nameId = arena.getVarNameId(i);
    solvableVarNameIds.add(nameId);
  }

  const referencedNameIds = new Set<number>();
  for (const eq of initialEqPairs) {
    collectExprNameIds(arena, eq.lhs, referencedNameIds);
    collectExprNameIds(arena, eq.rhs, referencedNameIds);
  }

  const timeId = arena.interner.intern("time");
  referencedNameIds.delete(timeId);

  const unknownList: number[] = [];
  for (const nameId of referencedNameIds) {
    if (solvableVarNameIds.has(nameId)) {
      unknownList.push(nameId);
    }
  }

  const nUnknowns = unknownList.length;
  const nResiduals = initialEqPairs.length;
  if (nResiduals === 0 || nUnknowns === 0) return result;
  const nSolve = Math.min(nResiduals, nUnknowns);

  const residualExprIds: number[] = [];
  for (let i = 0; i < nSolve; i++) {
    const eq = initialEqPairs[i];
    if (!eq) continue;
    residualExprIds.push(arena.addBinaryExpr(BinOp.Sub, eq.lhs, eq.rhs));
  }

  const sparsityPattern = buildInitSparsityPattern(arena, residualExprIds, unknownList, nSolve);

  const jacobianExprIds: (number | -1)[][] = [];
  for (let i = 0; i < nSolve; i++) {
    const row: (number | -1)[] = new Array(nSolve).fill(-1) as (number | -1)[];
    const Ri = residualExprIds[i] ?? -1;
    if (Ri === -1) {
      jacobianExprIds.push(row);
      continue;
    }
    const pattern = sparsityPattern[i] as Set<number>;
    for (const j of pattern) {
      const zj = unknownList[j] as number;
      row[j] = differentiateArenaExpressionWrt(arena, Ri, zj);
    }
    jacobianExprIds.push(row);
  }

  const varBounds = extractVariableBoundsAndNominal(arena, unknownList, result.valuesByStringId);
  seedNonFiniteInitResiduals(
    arena,
    initialEqPairs.slice(0, nSolve),
    residualExprIds,
    unknownList,
    nSolve,
    result.valuesByStringId,
    varBounds,
  );
  const postBltValues = new Float64Array(result.valuesByStringId);
  result.residualNorm = 0;

  const maxIter = 50;
  const tol = 1e-10;
  const hasHomotopy = residualExprIds.some((exprId) => containsHomotopyCall(arena, exprId));

  let converged = false;

  if (hasHomotopy) {
    converged = runOperatorHomotopy(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
  }

  if (!converged) {
    result.valuesByStringId.set(postBltValues);
    converged = runNewton(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      maxIter,
      tol,
      varBounds,
    );
  }

  if (!converged) {
    result.valuesByStringId.set(postBltValues);
    converged = runArenaHomotopyFallback(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
  }

  if (!converged) {
    result.valuesByStringId.set(postBltValues);
    const homotopyConverged = runArcLengthHomotopy(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      postBltValues,
      varBounds,
    );
    converged = homotopyConverged;
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
    }
  }

  if (!converged) {
    result.valuesByStringId.set(postBltValues);
    converged = runPseudoTransientRelaxation(
      arena,
      result,
      residualExprIds,
      jacobianExprIds,
      sparsityPattern,
      unknownList,
      nSolve,
      tol,
      varBounds,
    );
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
    }
  }

  if (!converged && nSolve <= 8) {
    result.valuesByStringId.set(postBltValues);
    const sbbConverged = runSbbFallback(arena, result, residualExprIds, unknownList, nSolve, 1e-4);
    converged = sbbConverged;
    if (converged) {
      runNewton(
        arena,
        result,
        residualExprIds,
        jacobianExprIds,
        sparsityPattern,
        unknownList,
        nSolve,
        5,
        tol,
        varBounds,
      );
    }
  }

  if (!converged || !Number.isFinite(result.residualNorm)) {
    result.valuesByStringId.set(postBltValues);
    converged = false;
  }

  result.converged = converged;
  return result;
}
