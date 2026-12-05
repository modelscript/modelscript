// SPDX-License-Identifier: AGPL-3.0-or-later

import { getArenaRuntimeState } from "../arena_runtime_state.js";
import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  VarAttrKind,
  Variability,
  differentiateArenaExpressionWrt,
} from "../wasm_dae.js";
import { executeArenaStatements } from "../wasm_statement_executor.js";
import { buildInitBLT } from "./blt.js";
import {
  canonicalizeScalarizedSubscripts,
  collectExprNameIds,
  containsHomotopyCall,
  expandArrayExprForCount,
  expandForEquationArena,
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
): void {
  const areAllFinite = (): boolean => {
    for (let i = 0; i < nSolve; i++) {
      const exprId = residualExprIds[i] ?? -1;
      if (!Number.isFinite(safeEvalInitRuntime(arena, exprId, valuesByStringId))) {
        return false;
      }
    }
    return true;
  };
  if (areAllFinite()) return;

  const unknownSet = new Set(unknownList.slice(0, nSolve));
  const maxSeedPasses = Math.min(Math.max(eqPairs.length, 3), 10);
  for (let pass = 0; pass < maxSeedPasses; pass++) {
    let progress = false;
    for (const eq of eqPairs) {
      const lhsKind = eq.lhs >= 0 ? arena.getExprKind(eq.lhs) : -1;
      const rhsKind = eq.rhs >= 0 ? arena.getExprKind(eq.rhs) : -1;
      if (lhsKind === ExprKind.Name) {
        const id = arena.getExprData1(eq.lhs);
        if (unknownSet.has(id)) {
          const val = safeEvalInitRuntime(arena, eq.rhs, valuesByStringId);
          if (Number.isFinite(val) && valuesByStringId[id] !== val) {
            valuesByStringId[id] = val;
            progress = true;
          }
          continue;
        }
      }
      if (rhsKind === ExprKind.Name) {
        const id = arena.getExprData1(eq.rhs);
        if (unknownSet.has(id)) {
          const val = safeEvalInitRuntime(arena, eq.lhs, valuesByStringId);
          if (Number.isFinite(val) && valuesByStringId[id] !== val) {
            valuesByStringId[id] = val;
            progress = true;
          }
        }
      }
    }
    if (areAllFinite() || !progress) break;
  }
  if (areAllFinite()) return;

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
    if (areAllFinite() || !touched) break;
  }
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
): { converged: boolean; iterations: number; residualNorm: number } {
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

  const sparsityPattern: Set<number>[] = [];
  for (let i = 0; i < nSolve; i++) {
    const exprId = residualExprIds[i] ?? -1;
    const deps = new Set<number>();
    collectExprNameIds(arena, exprId, deps);
    const nonzeroCols = new Set<number>();
    for (let j = 0; j < nSolve; j++) {
      if (deps.has(unknownList[j]!)) nonzeroCols.add(j);
    }
    sparsityPattern.push(nonzeroCols);
  }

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
  const restoreSnapshot = (): void => {
    for (let i = 0; i < nSolve; i++) {
      valuesByStringId[unknownList[i]!] = initialValuesSnapshot[i]!;
    }
  };

  seedNonFiniteInitResiduals(arena, block.equations, residualExprIds, unknownList, nSolve, valuesByStringId, varBounds);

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

  if (!converged) {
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

  if (!converged) {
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

  if (!converged) {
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

  if (!converged && nSolve <= 8) {
    restoreSeeded();
    converged = runSbbFallback(arena, result, residualExprIds, unknownList, nSolve, 1e-4);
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

  if (arena.initialAlgorithmSections && arena.initialAlgorithmSections.length > 0) {
    for (const sec of arena.initialAlgorithmSections) {
      executeArenaStatements(arena, sec.start, sec.count, result.valuesByStringId);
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
        (variability === Variability.Parameter && arena.hasExplicitVarExpression(i))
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
    const initBlt = buildInitBLT(arena);
    if (initBlt.blocks.length > 0) {
      let allConverged = true;
      let matchedCount = 0;
      for (const block of initBlt.blocks) {
        if (block.type === "explicit") {
          matchedCount++;
          const targetId = arena.interner.intern(block.target);
          const evalVal = safeEvalInitRuntime(arena, block.expr, result.valuesByStringId);
          if (Number.isFinite(evalVal)) {
            result.valuesByStringId[targetId] = evalVal;
          } else {
            allConverged = false;
          }
        } else if (block.type === "algorithm") {
          matchedCount += block.targets.length;
          executeArenaStatements(arena, block.sectionStart, block.sectionCount, result.valuesByStringId);
        } else if (block.type === "implicit") {
          matchedCount += block.unknowns.length;
          const blockRes = solveImplicitBlock(arena, block, result.valuesByStringId, 1e-10);
          result.iterations += blockRes.iterations;
          result.residualNorm = Math.max(result.residualNorm, blockRes.residualNorm);
          if (!blockRes.converged) {
            allConverged = false;
          }
        }
      }
      const allEqsMatched = (initBlt.matchedEquationCount ?? matchedCount) >= (initBlt.equationCount ?? 0);
      if (allConverged && (matchedCount >= initBlt.unknowns.size || allEqsMatched)) {
        result.converged = true;
        return result;
      }
    } else if (initBlt.unknowns.size === 0) {
      result.converged = true;
      return result;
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

  const sparsityPattern: Set<number>[] = [];
  for (let i = 0; i < nSolve; i++) {
    const exprId = residualExprIds[i] ?? -1;
    const deps = new Set<number>();
    collectExprNameIds(arena, exprId, deps);

    const nonzeroColumns = new Set<number>();
    for (let j = 0; j < nSolve; j++) {
      const zj = unknownList[j] as number;
      if (deps.has(zj)) {
        nonzeroColumns.add(j);
      }
    }
    sparsityPattern.push(nonzeroColumns);
  }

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
