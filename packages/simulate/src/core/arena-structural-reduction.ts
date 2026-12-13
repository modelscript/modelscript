// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
  VarAttrKind,
  VarType,
  Variability,
  collectArenaExprDeps,
  countArenaStatementSlots,
  differentiateArenaExpression,
  evaluateArenaExpression,
  isolateSymbolicallyArena,
  performBltTransformationArena,
  simplifyArenaExpression,
  tryOptimizeLoopWithGroebner,
  type ArenaBltBlock,
  type ArenaExecutionBlock,
} from "@modelscript/runtime";
import { evaluateArenaRuntime } from "@modelscript/runtime/wasm_evaluator.js";
import { areArenaExprsEqual } from "./arena-hybrid-events.js";
import type { FrictionStateMapping, SimDAEBuilder } from "./arena-sim-types.js";

const parseStateSelectLiteral = (ssText: string): number | null => {
  if (ssText.endsWith(".never") || ssText === "never") return 1;
  if (ssText.endsWith(".avoid") || ssText === "avoid") return 2;
  if (ssText.endsWith(".default") || ssText === "default") return 3;
  if (ssText.endsWith(".prefer") || ssText === "prefer") return 4;
  if (ssText.endsWith(".always") || ssText === "always") return 5;
  return null;
};

/**
 * Scores a differential variable for dummy-derivative / kinematic-elimination priority.
 * Higher score means more eager to demote as dummy/secondary (`never` > `avoid` > `default` > `prefer` > `always`),
 * and unfixed variables score higher than fixed variables.
 */
export function getStateDummyPriorityScore(
  arena: DAEBuilder,
  varIdx: number,
  parameters?: Map<string, number>,
): number {
  let score = 0;
  const ssAttr = arena.getVarAttrExprId?.(varIdx, "stateSelect") ?? arena.getVarAttr(varIdx, "stateSelect");
  if (ssAttr !== undefined && ssAttr >= 0) {
    let ssOrd: number | null = null;
    const ssKind = arena.getExprKind(ssAttr);
    if (ssKind === ExprKind.IntLiteral || ssKind === ExprKind.EnumLiteral) {
      ssOrd = arena.getExprData1(ssAttr);
    } else if (ssKind === ExprKind.Name) {
      const ssText = arena.interner.resolve(arena.getExprData1(ssAttr)) ?? "";
      ssOrd = parseStateSelectLiteral(ssText);
      if (ssOrd === null && parameters) {
        const pVal = parameters.get(ssText);
        if (typeof pVal === "number" && Number.isFinite(pVal)) {
          ssOrd = Math.trunc(pVal);
        } else {
          const evalVal = evaluateArenaExpression(arena, ssAttr, parameters);
          if (typeof evalVal === "number" && Number.isFinite(evalVal)) {
            ssOrd = Math.trunc(evalVal);
          }
        }
      }
      if (ssOrd === null) {
        const pIdx = arena.getVarIdxByName(ssText);
        if (pIdx >= 0) {
          const pExpr = arena.getVarExpression(pIdx);
          if (pExpr !== undefined && pExpr >= 0) {
            const pk = arena.getExprKind(pExpr);
            if (pk === ExprKind.IntLiteral || pk === ExprKind.EnumLiteral) {
              ssOrd = arena.getExprData1(pExpr);
            } else if (pk === ExprKind.Name) {
              ssOrd = parseStateSelectLiteral(arena.interner.resolve(arena.getExprData1(pExpr)) ?? "");
            }
          }
          if (ssOrd === null) {
            const pStart = arena.getVarStartValue(pIdx);
            if (Number.isFinite(pStart) && pStart >= 1 && pStart <= 5) {
              ssOrd = Math.trunc(pStart);
            }
          }
        }
      }
    } else if (parameters) {
      const evalVal = evaluateArenaExpression(arena, ssAttr, parameters);
      if (typeof evalVal === "number" && Number.isFinite(evalVal)) {
        ssOrd = Math.trunc(evalVal);
      }
    }
    // 1=never, 2=avoid, 3=default, 4=prefer, 5=always (higher => more eager to demote as dummy)
    if (ssOrd === 1) score += 20000;
    else if (ssOrd === 2) score += 10000;
    else if (ssOrd === 4) score -= 10000;
    else if (ssOrd === 5) score -= 20000;
  }
  score += !arena.isVarFixed(varIdx) ? 500 : -500;
  // Prefer variables with larger |start| magnitude as dummies so pivot Jacobians (e.g. Q[4]=1 vs Q[1..3]=0) start non-singular.
  const startMag = Math.abs(arena.getVarStartValue(varIdx));
  if (Number.isFinite(startMag)) {
    score += Math.min(10, startMag) * 0.1;
  }
  return score;
}

function exprHasPowOnVar(arena: DAEBuilder, exprId: number, targetVarIdx: number): boolean {
  if (exprId < 0) return false;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId) as BinOp;
    const left = arena.getExprLeft(exprId);
    const right = arena.getExprRight(exprId);
    if (op === BinOp.Pow || op === BinOp.ElemPow) {
      const targetNameId = arena.getVarNameId(targetVarIdx);
      const containsName = (id: number): boolean => {
        if (id < 0) return false;
        const k = arena.getExprKind(id);
        if (k === ExprKind.Name) return arena.getExprData1(id) === targetNameId;
        if (k === ExprKind.Binary) return containsName(arena.getExprLeft(id)) || containsName(arena.getExprRight(id));
        if (k === ExprKind.Negate || k === ExprKind.Unary) return containsName(arena.getExprLeft(id));
        if (k === ExprKind.IfElse) {
          return (
            containsName(arena.getExprData1(id)) ||
            containsName(arena.getExprLeft(id)) ||
            containsName(arena.getExprRight(id))
          );
        }
        return false;
      };
      if (containsName(left)) return true;
    }
    return exprHasPowOnVar(arena, left, targetVarIdx) || exprHasPowOnVar(arena, right, targetVarIdx);
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return exprHasPowOnVar(arena, arena.getExprLeft(exprId), targetVarIdx);
  }
  if (kind === ExprKind.IfElse) {
    return (
      exprHasPowOnVar(arena, arena.getExprData1(exprId), targetVarIdx) ||
      exprHasPowOnVar(arena, arena.getExprLeft(exprId), targetVarIdx) ||
      exprHasPowOnVar(arena, arena.getExprRight(exprId), targetVarIdx)
    );
  }
  return false;
}

function isPreExprNode(arena: DAEBuilder, id: number): boolean {
  if (id < 0) return false;
  const k = arena.getExprKind(id);
  if (k === ExprKind.Pre) return true;
  if (k === ExprKind.Call && arena.interner.resolve(arena.getExprData1(id)) === "pre") return true;
  return false;
}

function exprHasPre(arena: DAEBuilder, id: number): boolean {
  if (id < 0) return false;
  if (isPreExprNode(arena, id)) return true;
  const k = arena.getExprKind(id);
  if (k === ExprKind.Negate || k === ExprKind.Unary || k === ExprKind.Der) {
    return exprHasPre(arena, arena.getExprLeft(id));
  }
  if (k === ExprKind.Binary) {
    return exprHasPre(arena, arena.getExprLeft(id)) || exprHasPre(arena, arena.getExprRight(id));
  }
  if (k === ExprKind.IfElse) {
    return (
      exprHasPre(arena, arena.getExprData1(id)) ||
      exprHasPre(arena, arena.getExprLeft(id)) ||
      exprHasPre(arena, arena.getExprRight(id))
    );
  }
  if (k === ExprKind.Call) {
    const argc = arena.getExprRight(id);
    const firstArg = arena.getExprLeft(id);
    for (let a = 0; a < argc; a++) {
      if (exprHasPre(arena, a === 0 ? firstArg : arena.getExprLeft(id + a))) return true;
    }
  }
  return false;
}

function exprHasNonPreName(arena: DAEBuilder, id: number, targetNameId: number): boolean {
  if (id < 0 || isPreExprNode(arena, id)) return false;
  const k = arena.getExprKind(id);
  if (k === ExprKind.Name) return arena.getExprData1(id) === targetNameId;
  if (k === ExprKind.Negate || k === ExprKind.Unary) {
    return exprHasNonPreName(arena, arena.getExprLeft(id), targetNameId);
  }
  if (k === ExprKind.Der) {
    const inner = arena.getExprLeft(id);
    if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
      const derNameId = arena.interner.intern(`der(${arena.interner.resolve(arena.getExprData1(inner))})`);
      return derNameId === targetNameId;
    }
    return false;
  }
  if (k === ExprKind.Binary) {
    return (
      exprHasNonPreName(arena, arena.getExprLeft(id), targetNameId) ||
      exprHasNonPreName(arena, arena.getExprRight(id), targetNameId)
    );
  }
  if (k === ExprKind.IfElse) {
    return (
      exprHasNonPreName(arena, arena.getExprData1(id), targetNameId) ||
      exprHasNonPreName(arena, arena.getExprLeft(id), targetNameId) ||
      exprHasNonPreName(arena, arena.getExprRight(id), targetNameId)
    );
  }
  if (k === ExprKind.Call) {
    const argc = arena.getExprRight(id);
    const firstArg = arena.getExprLeft(id);
    for (let a = 0; a < argc; a++) {
      if (exprHasNonPreName(arena, a === 0 ? firstArg : arena.getExprLeft(id + a), targetNameId)) return true;
    }
  }
  return false;
}

function tryIsolateIgnoringPre(arena: DAEBuilder, eqIdx: number, varIdx: number): number {
  if (arena.getEqKind(eqIdx) !== EqKind.Simple) return -1;
  const varNameId = arena.getVarNameId(varIdx);
  const lhs = arena.getEqLhs(eqIdx);
  const rhs = arena.getEqRhs(eqIdx);
  if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name && arena.getExprData1(lhs) === varNameId) {
    if (!exprHasNonPreName(arena, rhs, varNameId)) return rhs;
  }
  if (rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Name && arena.getExprData1(rhs) === varNameId) {
    if (!exprHasNonPreName(arena, lhs, varNameId)) return lhs;
  }
  return -1;
}

function trySplitPreCycleBlock(
  arena: DAEBuilder,
  eqIdxs: number[],
  activeVars: number[],
): Array<{ eqIdxs: number[]; vars: number[] }> | null {
  const n = eqIdxs.length;
  if (n <= 1 || activeVars.length !== n) return null;
  let anyPre = false;
  for (const eqIdx of eqIdxs) {
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) return null;
    if (!anyPre && (exprHasPre(arena, arena.getEqLhs(eqIdx)) || exprHasPre(arena, arena.getEqRhs(eqIdx)))) {
      anyPre = true;
    }
  }
  if (!anyPre) return null;

  const nameIdToLocal = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    nameIdToLocal.set(arena.getVarNameId(activeVars[i]!), i);
  }

  const collectLocalDeps = (id: number, out: Set<number>): void => {
    if (id < 0 || isPreExprNode(arena, id)) return;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      const li = nameIdToLocal.get(arena.getExprData1(id));
      if (li !== undefined) out.add(li);
      return;
    }
    if (k === ExprKind.Der) {
      const inner = arena.getExprLeft(id);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        const derNameId = arena.interner.intern(`der(${arena.interner.resolve(arena.getExprData1(inner))})`);
        const li = nameIdToLocal.get(derNameId);
        if (li !== undefined) out.add(li);
      }
      return;
    }
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      collectLocalDeps(arena.getExprLeft(id), out);
      return;
    }
    if (k === ExprKind.Binary) {
      collectLocalDeps(arena.getExprLeft(id), out);
      collectLocalDeps(arena.getExprRight(id), out);
      return;
    }
    if (k === ExprKind.IfElse) {
      collectLocalDeps(arena.getExprData1(id), out);
      collectLocalDeps(arena.getExprLeft(id), out);
      collectLocalDeps(arena.getExprRight(id), out);
      return;
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(id);
      const firstArg = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) {
        collectLocalDeps(a === 0 ? firstArg : arena.getExprLeft(id + a), out);
      }
    }
  };

  const adjEqToVars: number[][] = Array.from({ length: n }, (_, ei) => {
    const eqIdx = eqIdxs[ei]!;
    const deps = new Set<number>();
    collectLocalDeps(arena.getEqLhs(eqIdx), deps);
    collectLocalDeps(arena.getEqRhs(eqIdx), deps);
    return Array.from(deps);
  });

  // Prioritize equations where a variable appears alone on LHS/RHS so matching avoids cyclic pairings.
  for (let ei = 0; ei < n; ei++) {
    const eqIdx = eqIdxs[ei]!;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    const pref =
      lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name
        ? nameIdToLocal.get(arena.getExprData1(lhs))
        : rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Name
          ? nameIdToLocal.get(arena.getExprData1(rhs))
          : undefined;
    if (pref !== undefined) {
      adjEqToVars[ei] = [pref, ...adjEqToVars[ei]!.filter((v) => v !== pref)];
    }
  }

  const matchEqForVar = new Int32Array(n).fill(-1);
  const visited = new Uint8Array(n);
  const dfsMatch = (ei: number): boolean => {
    for (const vi of adjEqToVars[ei]!) {
      if (visited[vi]) continue;
      visited[vi] = 1;
      if (matchEqForVar[vi] === -1 || dfsMatch(matchEqForVar[vi]!)) {
        matchEqForVar[vi] = ei;
        return true;
      }
    }
    return false;
  };
  for (let ei = 0; ei < n; ei++) {
    visited.fill(0);
    if (!dfsMatch(ei)) return null;
  }

  // Tarjan SCC in topological dependency order: dependencies finish and emit before dependents.
  let nextIdx = 0;
  const indices = new Int32Array(n).fill(-1);
  const lowlink = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const sccs: number[][] = [];
  const strongConnect = (vi: number) => {
    indices[vi] = nextIdx;
    lowlink[vi] = nextIdx;
    nextIdx++;
    stack.push(vi);
    onStack[vi] = 1;
    const ei = matchEqForVar[vi]!;
    for (const depVi of adjEqToVars[ei]!) {
      if (depVi === vi) continue;
      if (indices[depVi] === -1) {
        strongConnect(depVi);
        if (lowlink[depVi]! < lowlink[vi]!) lowlink[vi] = lowlink[depVi]!;
      } else if (onStack[depVi]) {
        if (indices[depVi]! < lowlink[vi]!) lowlink[vi] = indices[depVi]!;
      }
    }
    if (lowlink[vi] === indices[vi]) {
      const scc: number[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack[w] = 0;
        scc.push(w);
        if (w === vi) break;
      }
      sccs.push(scc);
    }
  };
  for (let vi = 0; vi < n; vi++) {
    if (indices[vi] === -1) strongConnect(vi);
  }
  if (sccs.length <= 1) return null;

  return sccs.map((scc) => ({
    eqIdxs: scc.map((vi) => eqIdxs[matchEqForVar[vi]!]!),
    vars: scc.map((vi) => activeVars[vi]!),
  }));
}

/**
 * Converts BLT blocks into executable `ArenaExecutionBlock` entries by attempting symbolic
 * isolation (`isolateSymbolicallyArena`) for $1 \times 1$ blocks and Groebner-basis triangularization
 * (`tryOptimizeLoopWithGroebner`) for multi-equation algebraic loops.
 */
export function buildArenaExecutionBlocks(
  arena: DAEBuilder,
  blocks: ArenaBltBlock[],
  sortedEquations: number[],
  stateVars: Set<number>,
  derivativeVars: Set<number>,
  executionBlocks: ArenaExecutionBlock[],
  dummyDerivatives?: Set<number>,
): void {
  const isTrueState = (varIdx: number): boolean => stateVars.has(varIdx) && !(dummyDerivatives?.has(varIdx) ?? false);
  const isBranchAmbiguousDummy = (eqIdx: number, varIdx: number): boolean =>
    Boolean(dummyDerivatives?.has(varIdx)) &&
    (exprHasPowOnVar(arena, arena.getEqLhs(eqIdx), varIdx) || exprHasPowOnVar(arena, arena.getEqRhs(eqIdx), varIdx));

  // Phase 3: Batch In-WASM Symbolic Isolation for 1x1 BLT Blocks
  const singleBlocks: Array<{ eqIdx: number; varIdx: number; blockIdx: number }> = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.eqIdxs.length === 1 && block.vars.length === 1) {
      const eqIdx = block.eqIdxs[0] ?? -1;
      const varIdx = block.vars[0] ?? -1;
      if (
        eqIdx !== -1 &&
        varIdx !== -1 &&
        !isTrueState(varIdx) &&
        !derivativeVars.has(varIdx) &&
        !isBranchAmbiguousDummy(eqIdx, varIdx)
      ) {
        singleBlocks.push({ eqIdx, varIdx, blockIdx: i });
      }
    }
  }

  const isolatedMap = new Map<number, number>();
  const wasmExports = arena.exports;
  if (
    singleBlocks.length > 0 &&
    arena.ptr !== 0 &&
    wasmExports &&
    typeof wasmExports.dae_batchIsolate1x1Blocks === "function" &&
    typeof wasmExports.atomicChunkAlloc === "function"
  ) {
    if (typeof arena.syncWasmStringPool === "function") {
      arena.syncWasmStringPool();
    }
    const count = singleBlocks.length;
    const bytes = count * 4;
    const eqPtr = wasmExports.atomicChunkAlloc(bytes);
    const varPtr = wasmExports.atomicChunkAlloc(bytes);
    const outPtr = wasmExports.atomicChunkAlloc(bytes);

    if (eqPtr && varPtr && outPtr) {
      const eqView = new Int32Array(wasmExports.memory.buffer, eqPtr, count);
      const varView = new Int32Array(wasmExports.memory.buffer, varPtr, count);
      for (let i = 0; i < count; i++) {
        eqView[i] = singleBlocks[i]!.eqIdx;
        varView[i] = singleBlocks[i]!.varIdx;
      }

      wasmExports.dae_batchIsolate1x1Blocks(arena.ptr, eqPtr, varPtr, count, outPtr);
      const outView = new Int32Array(wasmExports.memory.buffer, outPtr, count);
      for (let i = 0; i < count; i++) {
        const exprId = outView[i]!;
        if (exprId !== -1 && exprId !== 0xffffffff) {
          isolatedMap.set(singleBlocks[i]!.blockIdx, exprId);
        }
      }

      if (typeof wasmExports.atomicChunkFree === "function") {
        wasmExports.atomicChunkFree(eqPtr);
        wasmExports.atomicChunkFree(varPtr);
        wasmExports.atomicChunkFree(outPtr);
      }
    }
  }

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    // Skip blocks with no equations — these are unmatched state variables
    // managed by the ODE integrator, not algebraic unknowns.
    if (block.eqIdxs.length === 0) continue;

    if (block.eqIdxs.length === 1 && block.vars.length === 1) {
      const eqIdx = block.eqIdxs[0] ?? -1;
      const varIdx = block.vars[0] ?? -1;

      if (eqIdx === -1 || varIdx === -1) continue;
      // Continuous state variables (excluding dummy derivatives) are stepped by the ODE integrator
      if (isTrueState(varIdx)) continue;

      if (isBranchAmbiguousDummy(eqIdx, varIdx)) {
        executionBlocks.push({ type: "system", eqIdxs: block.eqIdxs, vars: block.vars });
        continue;
      }

      let isolatedExprId = isolatedMap.get(i) ?? -1;
      if (isolatedExprId === -1) {
        isolatedExprId = isolateSymbolicallyArena(arena, eqIdx, varIdx);
      }
      if (isolatedExprId === -1) {
        isolatedExprId = tryIsolateIgnoringPre(arena, eqIdx, varIdx);
      }

      if (isolatedExprId !== -1) {
        executionBlocks.push({ type: "single", varIdx, exprId: isolatedExprId });
      } else {
        // Could not isolate, leave as implicit 1x1 system
        executionBlocks.push({ type: "system", eqIdxs: block.eqIdxs, vars: block.vars });
      }
    } else {
      const activeVars = block.vars.filter((v) => !isTrueState(v));
      if (activeVars.length === 0) continue;

      const hasTimeVaryingDiv = (exprId: number, seen = new Set<number>()): boolean => {
        if (exprId < 0 || seen.has(exprId)) return false;
        seen.add(exprId);
        const k = arena.getExprKind(exprId);
        if (k === ExprKind.Binary) {
          const op = arena.getExprData1(exprId) as BinOp;
          const l = arena.getExprLeft(exprId);
          const r = arena.getExprRight(exprId);
          if (op === BinOp.Div || op === BinOp.ElemDiv) {
            const deps = new Set<number>();
            collectArenaExprDeps(arena, r, deps, true);
            for (const dv of deps) {
              const vb = arena.getVarVariability(dv);
              if (vb !== Variability.Parameter && vb !== Variability.Constant) return true;
            }
          }
          return hasTimeVaryingDiv(l, seen) || hasTimeVaryingDiv(r, seen);
        }
        if (k === ExprKind.Negate || k === ExprKind.Unary) {
          return hasTimeVaryingDiv(arena.getExprLeft(exprId), seen);
        }
        if (k === ExprKind.IfElse) {
          return (
            hasTimeVaryingDiv(arena.getExprData1(exprId), seen) ||
            hasTimeVaryingDiv(arena.getExprLeft(exprId), seen) ||
            hasTimeVaryingDiv(arena.getExprRight(exprId), seen)
          );
        }
        if (k === ExprKind.Call) {
          const argc = arena.getExprRight(exprId);
          for (let a = 0; a < argc; a++) {
            if (hasTimeVaryingDiv(arena.getExprLeft(exprId + a), seen)) return true;
          }
        }
        return false;
      };

      const emitMultiBlock = (subEqs: number[], subVars: number[], tearing?: ArenaBltBlock["tearing"]) => {
        if (subEqs.length === 1 && subVars.length === 1) {
          const eqIdx = subEqs[0]!;
          const varIdx = subVars[0]!;
          if (isTrueState(varIdx)) return;
          if (isBranchAmbiguousDummy(eqIdx, varIdx)) {
            executionBlocks.push({ type: "system", eqIdxs: subEqs, vars: subVars });
            return;
          }
          let iso = isolateSymbolicallyArena(arena, eqIdx, varIdx);
          if (iso === -1) iso = tryIsolateIgnoringPre(arena, eqIdx, varIdx);
          if (iso !== -1) {
            executionBlocks.push({ type: "single", varIdx, exprId: iso });
          } else {
            executionBlocks.push({ type: "system", eqIdxs: subEqs, vars: subVars });
          }
          return;
        }
        const optimized = tryOptimizeLoopWithGroebner(arena, subEqs, subVars);
        const safeOptimized =
          optimized &&
          !optimized.some(
            (ob) => ob.type === "single" && typeof ob.exprId === "number" && hasTimeVaryingDiv(ob.exprId),
          );
        if (safeOptimized) {
          executionBlocks.push(...optimized);
        } else {
          executionBlocks.push({ type: "system", eqIdxs: subEqs, vars: subVars, tearing });
        }
      };

      const preSplit = trySplitPreCycleBlock(arena, block.eqIdxs, activeVars);
      if (preSplit) {
        for (const sub of preSplit) {
          emitMultiBlock(sub.eqIdxs, sub.vars);
        }
      } else {
        emitMultiBlock(block.eqIdxs, activeVars, block.tearing);
      }
    }
  }

  // Identify unused sorted equations (if any)
  const assignedEqs = new Set<number>();
  for (const block of blocks) {
    for (const eqIdx of block.eqIdxs) assignedEqs.add(eqIdx);
  }

  for (const eqIdx of sortedEquations) {
    if (!assignedEqs.has(eqIdx)) {
      // Equation without an assigned variable (e.g. constraints)
      executionBlocks.push({ type: "system", eqIdxs: [eqIdx], vars: [] });
    }
  }
}

export interface ResolvedArenaOutputs {
  ids: number[];
  /** Per-output sign (`1` or `-1`), or `null` when all outputs have sign `+1`. */
  signs: Int8Array | null;
}

/**
 * Maps requested output name ids to the slot that actually holds the solved value
 * together with any sign flip (`-1`) introduced by negated aliases (`a = -b`) or
 * eliminated kinematic state derivatives (`der(a) = -der(b)`).
 *
 * `eliminateArenaAliases` removes alias variables (e.g. every connector `vr` that is merely
 * `a.vr = b.vr` or `flange.tau = -tau`) and rewrites all equations to their alias root, so the
 * solver never writes the eliminated name's slot and it would be reported as constant zero.
 * Reading the root's slot with the accumulated sign parity reproduces the exact value.
 */
export function resolveArenaOutputs(arenaBuilder: DAEBuilder, ids: number[]): ResolvedArenaOutputs {
  const arena = arenaBuilder as unknown as {
    getAlias?: (v: number) => number;
    isAliasNegated?: (v: number) => boolean;
    lookupVariable: (id: number) => number | undefined;
    isVarRemoved: (v: number) => boolean;
    _eliminatedDerSimpleAliases?: Map<number, { targetId: number; negated: boolean }>;
  };

  const followAlias = (v: number): { target: number; negated: boolean } => {
    if (typeof arena.getAlias !== "function") return { target: 0, negated: false };
    let target = arena.getAlias(v);
    let negated = typeof arena.isAliasNegated === "function" ? arena.isAliasNegated(v) : false;
    for (let hop = 0; target && hop < 64; hop++) {
      const tv = arena.lookupVariable(target);
      if (tv === undefined || tv < 0) {
        target = 0;
        break;
      }
      if (!arena.isVarRemoved(tv)) break;
      const next = arena.getAlias(tv);
      if (!next || next === target) break;
      if (typeof arena.isAliasNegated === "function" && arena.isAliasNegated(tv)) {
        negated = !negated;
      }
      target = next;
    }
    return { target, negated };
  };

  let out: number[] | null = null;
  let signs: Int8Array | null = null;

  const setResolved = (k: number, targetId: number, negated: boolean) => {
    if (!out) out = ids.slice();
    out[k] = targetId;
    if (negated) {
      if (!signs) {
        signs = new Int8Array(ids.length);
        signs.fill(1);
      }
      signs[k] = -1;
    }
  };

  for (let k = 0; k < ids.length; k++) {
    const id = ids[k]!;
    const v = arena.lookupVariable(id);
    if (v !== undefined && v >= 0) {
      if (arena.isVarRemoved(v)) {
        const { target, negated } = followAlias(v);
        if (target) {
          setResolved(k, target, negated);
        }
      }
      continue;
    }

    // Handle derivative outputs `der(x)` where `x` was eliminated as an alias or
    // `der(x)` was rewritten by affine kinematic state constraint reduction.
    let currId = id;
    let negated = false;
    let changed = false;

    const name = arenaBuilder.interner.resolve(id);
    if (name && name.startsWith("der(") && name.endsWith(")")) {
      const baseName = name.slice(4, -1);
      const baseId = arenaBuilder.interner.intern(baseName);
      const bv = arena.lookupVariable(baseId);
      if (bv !== undefined && bv >= 0 && arena.isVarRemoved(bv)) {
        const res = followAlias(bv);
        if (res.target) {
          const targetName = arenaBuilder.interner.resolve(res.target);
          if (targetName) {
            currId = arenaBuilder.interner.intern(`der(${targetName})`);
            negated = res.negated;
            changed = true;
          }
        }
      }
    }

    const kinAlias = arena._eliminatedDerSimpleAliases?.get(currId);
    if (kinAlias) {
      currId = kinAlias.targetId;
      negated = negated !== kinAlias.negated;
      changed = true;
    }

    if (changed) {
      setResolved(k, currId, negated);
    }
  }

  return { ids: out ?? ids, signs };
}

/**
 * Maps requested output name ids to the slot that actually holds the solved value.
 * Prefer `resolveArenaOutputs` when negated alias signs must also be applied.
 */
export function resolveArenaOutputIds(arenaBuilder: DAEBuilder, ids: number[]): number[] {
  return resolveArenaOutputs(arenaBuilder, ids).ids;
}

function resolveBindingNameAlias(arena: DAEBuilder, nameId: number): number {
  if (typeof arena.getAlias !== "function") return nameId;
  let curr = nameId;
  for (let hop = 0; hop < 32; hop++) {
    const vIdx = arena.lookupVariable(curr);
    if (vIdx === undefined || vIdx < 0 || !arena.isVarRemoved(vIdx)) break;
    if (typeof arena.isAliasNegated === "function" && arena.isAliasNegated(vIdx)) break;
    const next = arena.getAlias(vIdx);
    if (!next || next === curr) break;
    curr = next;
  }
  return curr;
}

function areSimpleBindingExprsEqual(arena: DAEBuilder, id1: number, id2: number, depth = 0): boolean {
  if (id1 === id2) return true;
  if (id1 < 0 || id2 < 0 || depth > 64) return false;
  const k1 = arena.getExprKind(id1);
  const k2 = arena.getExprKind(id2);
  if (k1 !== k2) return false;
  switch (k1) {
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(id1) === arena.getExprRealValue(id2);
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.StringLiteral:
      return arena.getExprData1(id1) === arena.getExprData1(id2);
    case ExprKind.Name:
      return (
        resolveBindingNameAlias(arena, arena.getExprData1(id1)) ===
        resolveBindingNameAlias(arena, arena.getExprData1(id2))
      );
    case ExprKind.Der:
    case ExprKind.Pre: {
      const d1 = arena.getExprData1(id1);
      const d2 = arena.getExprData1(id2);
      if (d1 === d2) return true;
      return d1 >= 0 && d2 >= 0 ? areSimpleBindingExprsEqual(arena, d1, d2, depth + 1) : false;
    }
    case ExprKind.Unary:
      if (arena.getExprData1(id1) !== arena.getExprData1(id2)) return false;
      return areSimpleBindingExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2), depth + 1);
    case ExprKind.Negate:
      return areSimpleBindingExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2), depth + 1);
    case ExprKind.Binary:
      return (
        arena.getExprData1(id1) === arena.getExprData1(id2) &&
        areSimpleBindingExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2), depth + 1) &&
        areSimpleBindingExprsEqual(arena, arena.getExprRight(id1), arena.getExprRight(id2), depth + 1)
      );
    case ExprKind.IfElse:
      return (
        areSimpleBindingExprsEqual(arena, arena.getExprData1(id1), arena.getExprData1(id2), depth + 1) &&
        areSimpleBindingExprsEqual(arena, arena.getExprLeft(id1), arena.getExprLeft(id2), depth + 1) &&
        areSimpleBindingExprsEqual(arena, arena.getExprRight(id1), arena.getExprRight(id2), depth + 1)
      );
    case ExprKind.Call:
    case ExprKind.Subscript: {
      if (
        !areSimpleBindingExprsEqual(arena, arena.getExprData1(id1), arena.getExprData1(id2), depth + 1) &&
        arena.getExprData1(id1) !== arena.getExprData1(id2)
      ) {
        return false;
      }
      const argc1 = arena.getExprRight(id1);
      const argc2 = arena.getExprRight(id2);
      if (argc1 !== argc2) return false;
      const l1 = arena.getExprLeft(id1);
      const l2 = arena.getExprLeft(id2);
      for (let a = 0; a < argc1; a++) {
        const a1 = a === 0 ? l1 : arena.getExprLeft(id1 + a);
        const a2 = a === 0 ? l2 : arena.getExprLeft(id2 + a);
        if (!areSimpleBindingExprsEqual(arena, a1, a2, depth + 1)) return false;
      }
      return true;
    }
    default:
      return areArenaExprsEqual(arena, id1, id2);
  }
}

function ensureSimpleBindingEquation(
  arena: DAEBuilder,
  existingBindingEqs: Map<number, Set<number>> | null,
  varNameId: number,
  exprId: number,
): Map<number, Set<number>> {
  if (existingBindingEqs === null) {
    existingBindingEqs = new Map<number, Set<number>>();
    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx) || arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
      const lhs = arena.getEqLhs(eqIdx);
      const rhs = arena.getEqRhs(eqIdx);
      if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
        const nid = arena.getExprData1(lhs);
        let s = existingBindingEqs.get(nid);
        if (!s) {
          s = new Set<number>();
          existingBindingEqs.set(nid, s);
        }
        s.add(rhs);
      }
    }
  }
  const existingSet = existingBindingEqs.get(varNameId);
  let hasEq = false;
  if (existingSet) {
    if (existingSet.has(exprId)) {
      hasEq = true;
    } else {
      for (const rhs of existingSet) {
        if (areSimpleBindingExprsEqual(arena, rhs, exprId)) {
          hasEq = true;
          break;
        }
      }
    }
  }
  if (!hasEq) {
    const lhsExprId = arena.addExpression(ExprKind.Name, varNameId);
    arena.addEquation(EqKind.Simple, lhsExprId, exprId);
    let s = existingBindingEqs.get(varNameId);
    if (!s) {
      s = new Set<number>();
      existingBindingEqs.set(varNameId, s);
    }
    s.add(exprId);
  }
  return existingBindingEqs;
}

type StructuredVal =
  | { kind: "scalar"; exprId: number }
  | { kind: "array"; elems: StructuredVal[]; shape?: number[] | undefined }
  | {
      kind: "record";
      fields: Map<string, StructuredVal>;
      sourceName?: string | undefined;
      typeName?: string | undefined;
    };

function generateShapeIndices(shape: number[]): number[][] {
  if (shape.length === 0) return [[]];
  const rest = generateShapeIndices(shape.slice(1));
  const out: number[][] = [];
  const d0 = shape[0] ?? 0;
  for (let i = 1; i <= d0; i++) {
    for (const r of rest) {
      out.push([i, ...r]);
    }
  }
  return out;
}

/**
 * Expands preserved `EqKind.Array` equations, record equations, remaining shaped variables,
 * and vector/record-valued function calls (e.g. `Modelica.Mechanics.MultiBody.Frames.*`,
 * `world.gravityAcceleration`) produced by `scalarizeArena(arena, false)` into scalar
 * equations while avoiding exponential AST duplication via memoized simplification and
 * auxiliary intermediate variables for multi-use local variables.
 */
export function expandPreservedArraysAndCallsArena(arena: DAEBuilder): void {
  const arrayShapeByPrefix = new Map<string, number[]>();
  const slicedArrayFieldByPrefix = new Map<string, { base: string; field: string; dims: number[] }>();
  const recordFieldsByPrefix = new Map<string, Set<string>>();

  const registerArrayElement = (baseName: string, dims: number[]) => {
    const existing = arrayShapeByPrefix.get(baseName);
    if (!existing) {
      arrayShapeByPrefix.set(baseName, [...dims]);
    } else if (existing.length === dims.length) {
      for (let d = 0; d < dims.length; d++) {
        if (dims[d]! > existing[d]!) existing[d] = dims[d]!;
      }
    }
  };

  const registerRecordParents = (fullPath: string) => {
    let cur = fullPath;
    for (let hop = 0; hop < 8; hop++) {
      const dot = cur.lastIndexOf(".");
      if (dot <= 0) break;
      const parent = cur.slice(0, dot);
      const field = cur.slice(dot + 1);
      if (!field || field.includes("[")) break;
      let fields = recordFieldsByPrefix.get(parent);
      if (!fields) {
        fields = new Set<string>();
        recordFieldsByPrefix.set(parent, fields);
      }
      fields.add(field);
      cur = parent;
    }
  };

  const indexVarNameStructure = (vName: string, shape: number[]) => {
    if (shape.length > 0) {
      arrayShapeByPrefix.set(vName, [...shape]);
      registerRecordParents(vName);
      return;
    }
    const bracketMatch = /^(.+)\[(\d+(?:,\d+)*)\]$/.exec(vName);
    if (bracketMatch) {
      const base = bracketMatch[1]!;
      const dims = bracketMatch[2]!.split(",").map(Number);
      registerArrayElement(base, dims);
      registerRecordParents(base);
    } else {
      const midBracketMatch = /^(.+?)\[(\d+(?:,\d+)*)\]\.([^.[\]]+(?:\.[^.[\]]+)*)$/.exec(vName);
      if (midBracketMatch) {
        const base = midBracketMatch[1]!;
        const dims = midBracketMatch[2]!.split(",").map(Number);
        const field = midBracketMatch[3]!;
        const slicedName = `${base}.${field}`;
        const existing = slicedArrayFieldByPrefix.get(slicedName);
        if (!existing) {
          slicedArrayFieldByPrefix.set(slicedName, { base, field, dims: [...dims] });
        } else if (existing.dims.length === dims.length) {
          for (let d = 0; d < dims.length; d++) {
            if (dims[d]! > existing.dims[d]!) existing.dims[d] = dims[d]!;
          }
        }
      }
      registerRecordParents(vName);
    }
  };

  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    indexVarNameStructure(arena.getVarName(i), arena.getVarShape(i));
  }

  let tempVarCounter = 0;
  let activeTempKind: EqKind | null = null;
  let activeTempFlags = 0;

  const getScalarConst = (exprId: number): number | boolean | null => {
    if (exprId < 0 || exprId >= arena.exprCount) return null;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.RealLiteral) return arena.getExprRealValue(exprId);
    if (k === ExprKind.IntLiteral) return arena.getExprData1(exprId);
    if (k === ExprKind.BoolLiteral) return arena.getExprData1(exprId) !== 0;
    if (k === ExprKind.EnumLiteral) return arena.getExprData1(exprId);
    if (k === ExprKind.Negate || (k === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Negate)) {
      const inner = getScalarConst(arena.getExprLeft(exprId));
      return typeof inner === "number" ? -inner : null;
    }
    return null;
  };

  const isRealExpr = (exprId: number): boolean => {
    if (exprId < 0 || exprId >= arena.exprCount) return false;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.RealLiteral) return true;
    if (k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral) return false;
    if (k === ExprKind.Name) {
      const vi = arena.lookupVariable(arena.getExprData1(exprId));
      return vi >= 0 && arena.getVarType(vi) === VarType.Real;
    }
    return true;
  };

  const mkNum = (val: number, preferReal: boolean): number => {
    if (!Number.isFinite(val)) return arena.addRealLiteral(val);
    return preferReal || !Number.isInteger(val) ? arena.addRealLiteral(val) : arena.addIntLiteral(val);
  };

  const mkNeg = (exprId: number): number => {
    const c = getScalarConst(exprId);
    if (typeof c === "number") {
      if (c === 0) return exprId;
      return mkNum(-c, isRealExpr(exprId));
    }
    if (arena.getExprKind(exprId) === ExprKind.Negate) {
      return arena.getExprLeft(exprId);
    }
    return arena.addNegateExpr(exprId);
  };

  const mkBin = (op: BinOp, l: number, r: number): number => {
    const lc = getScalarConst(l);
    const rc = getScalarConst(r);
    const real = isRealExpr(l) || isRealExpr(r);
    if (typeof lc === "number" && typeof rc === "number") {
      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return mkNum(lc + rc, real);
        case BinOp.Sub:
        case BinOp.ElemSub:
          return mkNum(lc - rc, real);
        case BinOp.Mul:
        case BinOp.ElemMul:
          return mkNum(lc * rc, real);
        case BinOp.Div:
        case BinOp.ElemDiv:
          if (rc !== 0) return arena.addRealLiteral(lc / rc);
          break;
        case BinOp.Pow:
        case BinOp.ElemPow:
          if (lc !== 0 || rc >= 0) return mkNum(Math.pow(lc, rc), real);
          break;
        case BinOp.Lt:
          return arena.addBoolLiteral(lc < rc);
        case BinOp.Lte:
          return arena.addBoolLiteral(lc <= rc);
        case BinOp.Gt:
          return arena.addBoolLiteral(lc > rc);
        case BinOp.Gte:
          return arena.addBoolLiteral(lc >= rc);
        case BinOp.Eq:
          return arena.addBoolLiteral(lc === rc);
        case BinOp.Neq:
          return arena.addBoolLiteral(lc !== rc);
      }
    }
    if (typeof lc === "boolean" && typeof rc === "boolean") {
      if (op === BinOp.And) return arena.addBoolLiteral(lc && rc);
      if (op === BinOp.Or) return arena.addBoolLiteral(lc || rc);
      if (op === BinOp.Eq) return arena.addBoolLiteral(lc === rc);
      if (op === BinOp.Neq) return arena.addBoolLiteral(lc !== rc);
    }
    if (op === BinOp.Add || op === BinOp.ElemAdd) {
      if (lc === 0) return r;
      if (rc === 0) return l;
    } else if (op === BinOp.Sub || op === BinOp.ElemSub) {
      if (rc === 0) return l;
      if (lc === 0) return mkNeg(r);
    } else if (op === BinOp.Mul || op === BinOp.ElemMul) {
      if (lc === 0 || rc === 0) return real ? arena.addRealLiteral(0.0) : arena.addIntLiteral(0);
      if (lc === 1) return r;
      if (rc === 1) return l;
      if (lc === -1) return mkNeg(r);
      if (rc === -1) return mkNeg(l);
    } else if (op === BinOp.Div || op === BinOp.ElemDiv) {
      if (lc === 0 && rc !== 0) return arena.addRealLiteral(0.0);
      if (rc === 1) return l;
      if (rc === -1) return mkNeg(l);
    } else if (op === BinOp.Pow || op === BinOp.ElemPow) {
      if (rc === 1) return l;
      if (rc === 0) return mkNum(1, real);
    } else if (op === BinOp.And) {
      if (lc === true) return r;
      if (rc === true) return l;
      if (lc === false || rc === false) return arena.addBoolLiteral(false);
    } else if (op === BinOp.Or) {
      if (lc === false) return r;
      if (rc === false) return l;
      if (lc === true || rc === true) return arena.addBoolLiteral(true);
    }
    return arena.addBinaryExpr(op, l, r);
  };

  const mkIf = (c: number, t: number, f: number): number => {
    const cc = getScalarConst(c);
    if (cc !== null) {
      const truth = typeof cc === "boolean" ? cc : cc !== 0;
      return truth ? t : f;
    }
    if (t === f) return t;
    return arena.addIfElseExpr(c, t, f);
  };

  const countValNodes = (v: StructuredVal, limit = 64): number => {
    if (limit <= 0) return 1;
    if (v.kind === "array") {
      let s = 1;
      for (const el of v.elems) {
        s += countValNodes(el, limit - s);
        if (s > limit) return s;
      }
      return s;
    }
    if (v.kind === "record") {
      let s = 1;
      for (const fv of v.fields.values()) {
        s += countValNodes(fv, limit - s);
        if (s > limit) return s;
      }
      return s;
    }
    const eid = v.exprId;
    if (eid < 0) return 1;
    const k = arena.getExprKind(eid);
    if (
      k === ExprKind.Name ||
      k === ExprKind.RealLiteral ||
      k === ExprKind.IntLiteral ||
      k === ExprKind.BoolLiteral ||
      k === ExprKind.EnumLiteral
    ) {
      return 1;
    }
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      return 1 + countValNodes({ kind: "scalar", exprId: arena.getExprLeft(eid) }, limit - 1);
    }
    if (k === ExprKind.Der || k === ExprKind.Pre) {
      return 1 + countValNodes({ kind: "scalar", exprId: arena.getExprData1(eid) }, limit - 1);
    }
    if (k === ExprKind.Binary) {
      const l = countValNodes({ kind: "scalar", exprId: arena.getExprLeft(eid) }, limit - 1);
      if (1 + l > limit) return 1 + l;
      return 1 + l + countValNodes({ kind: "scalar", exprId: arena.getExprRight(eid) }, limit - 1 - l);
    }
    if (k === ExprKind.IfElse) {
      let s = 1 + countValNodes({ kind: "scalar", exprId: arena.getExprData1(eid) }, limit - 1);
      if (s > limit) return s;
      s += countValNodes({ kind: "scalar", exprId: arena.getExprLeft(eid) }, limit - s);
      if (s > limit) return s;
      return s + countValNodes({ kind: "scalar", exprId: arena.getExprRight(eid) }, limit - s);
    }
    if (k === ExprKind.Call) {
      const argCount = arena.getExprRight(eid);
      const firstArg = arena.getExprLeft(eid);
      let s = 2;
      for (let i = 0; i < argCount; i++) {
        const arg = i === 0 ? firstArg : arena.getExprLeft(eid + i);
        if (arg >= 0) {
          s += countValNodes({ kind: "scalar", exprId: arg }, limit - s);
          if (s > limit) return s;
        }
      }
      return s;
    }
    if (k === ExprKind.Subscript) {
      let s = 1 + countValNodes({ kind: "scalar", exprId: arena.getExprData1(eid) }, limit - 1);
      if (s > limit) return s;
      const subCount = Math.max(1, arena.getExprRight(eid));
      const firstSub = arena.getExprLeft(eid);
      for (let i = 0; i < subCount; i++) {
        const sub = i === 0 ? firstSub : arena.getExprLeft(eid + i);
        if (sub >= 0 && sub !== 0xffffffff) {
          s += countValNodes({ kind: "scalar", exprId: sub }, limit - s);
          if (s > limit) return s;
        }
      }
      return s;
    }
    return 8;
  };

  const materializeValAsTemp = (v: StructuredVal): StructuredVal => {
    // Only materialize continuous $ms_fn_* temporary variables for continuous EqKind.Simple equations.
    // Materializing continuous variables for InitialSimple equations leaves them unmatched in continuous BLT.
    if (activeTempKind !== EqKind.Simple) return v;
    if (v.kind === "array") {
      return { kind: "array", elems: v.elems.map(materializeValAsTemp) };
    }
    if (v.kind === "record") {
      const fields = new Map<string, StructuredVal>();
      for (const [fk, fv] of v.fields) {
        fields.set(fk, materializeValAsTemp(fv));
      }
      return { kind: "record", fields };
    }
    const eid = v.exprId;
    if (eid < 0) return v;
    const k = arena.getExprKind(eid);
    if (
      k === ExprKind.RealLiteral ||
      k === ExprKind.IntLiteral ||
      k === ExprKind.BoolLiteral ||
      k === ExprKind.Name ||
      k === ExprKind.EnumLiteral
    ) {
      return v;
    }
    const tmpName = `$ms_fn_${++tempVarCounter}`;
    const vType = isRealExpr(eid) ? VarType.Real : VarType.Integer;
    arena.addVariable(tmpName, vType, Variability.Continuous, Causality.Local, 0.0);
    const tmpExpr = arena.addNameExpr(tmpName);
    arena.addEquation(activeTempKind, tmpExpr, eid, activeTempFlags);
    return { kind: "scalar", exprId: tmpExpr };
  };

  const negateVal = (v: StructuredVal): StructuredVal => {
    if (v.kind === "scalar") return { kind: "scalar", exprId: mkNeg(v.exprId) };
    if (v.kind === "array") return { kind: "array", elems: v.elems.map(negateVal) };
    const fields = new Map<string, StructuredVal>();
    for (const [k, fv] of v.fields) fields.set(k, negateVal(fv));
    return { kind: "record", fields };
  };

  const mapScalarUnary = (v: StructuredVal, fn: (eid: number) => number): StructuredVal => {
    if (v.kind === "scalar") return { kind: "scalar", exprId: fn(v.exprId) };
    if (v.kind === "array") return { kind: "array", elems: v.elems.map((e) => mapScalarUnary(e, fn)) };
    const fields = new Map<string, StructuredVal>();
    for (const [k, fv] of v.fields) fields.set(k, mapScalarUnary(fv, fn));
    return { kind: "record", fields };
  };

  const combineIfElseVal = (c: number, tv: StructuredVal, fv: StructuredVal): StructuredVal => {
    const cc = getScalarConst(c);
    if (cc !== null) {
      return (typeof cc === "boolean" ? cc : cc !== 0) ? tv : fv;
    }
    if (tv.kind === "scalar" && fv.kind === "scalar") {
      return { kind: "scalar", exprId: mkIf(c, tv.exprId, fv.exprId) };
    }
    if (tv.kind === "array" && fv.kind === "array" && tv.elems.length === fv.elems.length) {
      return {
        kind: "array",
        elems: tv.elems.map((te, idx) => combineIfElseVal(c, te, fv.elems[idx]!)),
      };
    }
    if (tv.kind === "record" && fv.kind === "record") {
      const fields = new Map<string, StructuredVal>();
      for (const [k, te] of tv.fields) {
        const fe = fv.fields.get(k);
        fields.set(k, fe ? combineIfElseVal(c, te, fe) : te);
      }
      return { kind: "record", fields };
    }
    return { kind: "scalar", exprId: mkIf(c, valToExprId(tv), valToExprId(fv)) };
  };

  const valToExprId = (v: StructuredVal): number => {
    if (v.kind === "scalar") return v.exprId;
    if (v.kind === "array") return arena.addArrayCtorExpr(v.elems.map(valToExprId));
    if (v.sourceName) return arena.addNameExpr(v.sourceName);
    if (v.typeName) return arena.addCallExpr(v.typeName, Array.from(v.fields.values()).map(valToExprId));
    const first = v.fields.values().next().value;
    return first ? valToExprId(first) : arena.addRealLiteral(0.0);
  };

  const reduceBalanced = <T>(items: T[], combine: (a: T, b: T) => T): T => {
    let cur = items;
    while (cur.length > 1) {
      const next: T[] = [];
      for (let i = 0; i < cur.length; i += 2) {
        next.push(i + 1 < cur.length ? combine(cur[i]!, cur[i + 1]!) : cur[i]!);
      }
      cur = next;
    }
    return cur[0]!;
  };

  const applyBinaryVal = (op: BinOp, l: StructuredVal, r: StructuredVal): StructuredVal => {
    if (l.kind === "scalar" && r.kind === "scalar") {
      if (op === BinOp.Colon) {
        const s = getScalarConst(l.exprId);
        const e = getScalarConst(r.exprId);
        if (typeof s === "number" && typeof e === "number") {
          const real = isRealExpr(l.exprId) || isRealExpr(r.exprId);
          const elems: StructuredVal[] = [];
          for (let x = s; x <= e && elems.length < 1024; x += 1) {
            elems.push({ kind: "scalar", exprId: mkNum(x, real || !Number.isInteger(x)) });
          }
          return { kind: "array", elems };
        }
      }
      return { kind: "scalar", exprId: mkBin(op, l.exprId, r.exprId) };
    }
    if (l.kind === "array" && r.kind === "scalar") {
      return { kind: "array", elems: l.elems.map((el) => applyBinaryVal(op, el, r)) };
    }
    if (l.kind === "scalar" && r.kind === "array") {
      return { kind: "array", elems: r.elems.map((er) => applyBinaryVal(op, l, er)) };
    }
    if (l.kind === "array" && r.kind === "array") {
      if (op === BinOp.Mul) {
        const lIsMat = l.elems.length > 0 && l.elems[0]!.kind === "array";
        const rIsMat = r.elems.length > 0 && r.elems[0]!.kind === "array";
        if (!lIsMat && !rIsMat && l.elems.length === r.elems.length) {
          // Vector dot product
          if (l.elems.length === 0) return { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
          const terms = l.elems.map((el, i) => applyBinaryVal(BinOp.Mul, el, r.elems[i]!));
          return reduceBalanced(terms, (a, b) => applyBinaryVal(BinOp.Add, a, b));
        }
        if (lIsMat && !rIsMat) {
          // Matrix * Vector
          return {
            kind: "array",
            elems: l.elems.map((row) => applyBinaryVal(BinOp.Mul, row, r)),
          };
        }
        if (lIsMat && rIsMat) {
          // Matrix * Matrix
          const rows = l.elems.length;
          const cols = (r.elems[0] as { kind: "array"; elems: StructuredVal[] }).elems.length;
          const inner = r.elems.length;
          const outRows: StructuredVal[] = [];
          for (let i = 0; i < rows; i++) {
            const rowI = (l.elems[i] as { kind: "array"; elems: StructuredVal[] }).elems;
            const outCols: StructuredVal[] = [];
            for (let j = 0; j < cols; j++) {
              if (inner === 0) {
                outCols.push({ kind: "scalar", exprId: arena.addRealLiteral(0.0) });
              } else {
                const terms: StructuredVal[] = [];
                for (let k = 0; k < inner; k++) {
                  const rKJ = (r.elems[k] as { kind: "array"; elems: StructuredVal[] }).elems[j]!;
                  terms.push(applyBinaryVal(BinOp.Mul, rowI[k]!, rKJ));
                }
                outCols.push(reduceBalanced(terms, (a, b) => applyBinaryVal(BinOp.Add, a, b)));
              }
            }
            outRows.push({ kind: "array", elems: outCols });
          }
          return { kind: "array", elems: outRows };
        }
        if (!lIsMat && rIsMat) {
          // Row-vector * Matrix
          const cols = (r.elems[0] as { kind: "array"; elems: StructuredVal[] }).elems.length;
          const outCols: StructuredVal[] = [];
          for (let j = 0; j < cols; j++) {
            if (l.elems.length === 0) {
              outCols.push({ kind: "scalar", exprId: arena.addRealLiteral(0.0) });
            } else {
              const terms: StructuredVal[] = [];
              for (let k = 0; k < l.elems.length; k++) {
                const rKJ = (r.elems[k] as { kind: "array"; elems: StructuredVal[] }).elems[j]!;
                terms.push(applyBinaryVal(BinOp.Mul, l.elems[k]!, rKJ));
              }
              outCols.push(reduceBalanced(terms, (a, b) => applyBinaryVal(BinOp.Add, a, b)));
            }
          }
          return { kind: "array", elems: outCols };
        }
      }
      if (l.elems.length === r.elems.length) {
        return {
          kind: "array",
          elems: l.elems.map((el, i) => applyBinaryVal(op, el, r.elems[i]!)),
        };
      }
    }
    return { kind: "scalar", exprId: mkBin(op, valToExprId(l), valToExprId(r)) };
  };

  const resolveNameFromArena = (name: string): StructuredVal => {
    const vi = arena.getVarIdxByName(name);
    if (vi >= 0 && !arena.isVarRemoved(vi) && arena.getVarShape(vi).length === 0) {
      if (arena.getVarVariability(vi) === Variability.Constant) {
        const be = arena.getVarExpression(vi);
        if (be !== undefined && be >= 0) {
          const c = getScalarConst(be);
          if (c !== null) {
            if (typeof c === "boolean") return { kind: "scalar", exprId: arena.addBoolLiteral(c) };
            if (typeof c === "number") {
              return { kind: "scalar", exprId: mkNum(c, arena.getVarType(vi) === VarType.Real) };
            }
          }
        }
      }
      return { kind: "scalar", exprId: arena.addNameExpr(name) };
    }
    const shape = arrayShapeByPrefix.get(name);
    if (shape && shape.length > 0) {
      const buildArr = (dimIdx: number, prefixIdx: number[]): StructuredVal => {
        const dim = shape[dimIdx]!;
        const elems: StructuredVal[] = [];
        for (let i = 1; i <= dim; i++) {
          const nextIdx = [...prefixIdx, i];
          if (dimIdx === shape.length - 1) {
            elems.push(resolveNameFromArena(`${name}[${nextIdx.join(",")}]`));
          } else {
            elems.push(buildArr(dimIdx + 1, nextIdx));
          }
        }
        return { kind: "array", elems };
      };
      return buildArr(0, []);
    }
    const sliced = slicedArrayFieldByPrefix.get(name);
    if (sliced && sliced.dims.length > 0) {
      const buildSliced = (dimIdx: number, prefixIdx: number[]): StructuredVal => {
        const dim = sliced.dims[dimIdx]!;
        const elems: StructuredVal[] = [];
        for (let i = 1; i <= dim; i++) {
          const nextIdx = [...prefixIdx, i];
          if (dimIdx === sliced.dims.length - 1) {
            elems.push(resolveNameFromArena(`${sliced.base}[${nextIdx.join(",")}].${sliced.field}`));
          } else {
            elems.push(buildSliced(dimIdx + 1, nextIdx));
          }
        }
        return { kind: "array", elems };
      };
      return buildSliced(0, []);
    }
    const fields = recordFieldsByPrefix.get(name);
    if (fields && fields.size > 0) {
      const fieldMap = new Map<string, StructuredVal>();
      for (const f of fields) {
        fieldMap.set(f, resolveNameFromArena(`${name}.${f}`));
      }
      return { kind: "record", fields: fieldMap, sourceName: name };
    }
    return { kind: "scalar", exprId: arena.addNameExpr(name) };
  };

  const isKnownInArena = (name: string): boolean => {
    if (name === "time") return true;
    const vi = arena.getVarIdxByName(name);
    if (vi >= 0 && !arena.isVarRemoved(vi)) return true;
    if (arrayShapeByPrefix.has(name) || slicedArrayFieldByPrefix.has(name) || recordFieldsByPrefix.has(name)) {
      return true;
    }
    return false;
  };

  const BUILTIN_SCALAR_MATH_FNS = new Set([
    "sin",
    "cos",
    "tan",
    "asin",
    "acos",
    "atan",
    "sinh",
    "cosh",
    "tanh",
    "asinh",
    "acosh",
    "atanh",
    "sqrt",
    "abs",
    "exp",
    "log",
    "log10",
    "sign",
    "floor",
    "ceil",
    "integer",
    "atan2",
    "min",
    "max",
    "mod",
    "rem",
    "div",
  ]);
  const BUILTIN_SUFFIX_BLOCKLIST = new Set([
    ...BUILTIN_SCALAR_MATH_FNS,
    "sum",
    "product",
    "size",
    "ndims",
    "zeros",
    "ones",
    "fill",
    "identity",
    "diagonal",
    "transpose",
    "promote",
    "cat",
    "vector",
    "matrix",
    "cross",
    "skew",
    "scalar",
    "noEvent",
    "smooth",
    "delay",
    "der",
    "pre",
    "reinit",
    "initial",
    "terminal",
    "edge",
    "change",
    "sample",
  ]);

  const lookupFnEntry = (fnName: string, expectedArgCount?: number): { key: string; fn: DAEBuilder } | undefined => {
    if (arena.functions.size === 0) return undefined;
    const direct = arena.functions.get(fnName);
    if (direct) return { key: fnName, fn: direct };
    // Map Complex subtype operator calls (e.g. Modelica.Units.SI.ComplexVoltage.'*'.multiply)
    // back to the base Complex operator record functions (e.g. Complex.'*'.multiply).
    const complexOpMatch = /^(?:.*\.)?Complex[^.]*\.(.*)$/.exec(fnName);
    if (complexOpMatch) {
      const tail = complexOpMatch[1]!;
      const complexKey = `Complex.${tail}`;
      const complexFn = arena.functions.get(complexKey);
      if (complexFn) return { key: complexKey, fn: complexFn };
      const dotOpEnd = tail.indexOf("'.");
      if (tail.startsWith("'") && dotOpEnd > 0) {
        const shortOpKey = `Complex.${tail.slice(0, dotOpEnd + 1)}`;
        const shortFn = arena.functions.get(shortOpKey);
        if (shortFn) return { key: shortOpKey, fn: shortFn };
      }
    }
    if (BUILTIN_SUFFIX_BLOCKLIST.has(fnName)) return undefined;
    let firstMatch: { key: string; fn: DAEBuilder } | undefined;
    const suffix = `.${fnName}`;
    for (const [k, f] of arena.functions) {
      if (typeof k === "string" && (k === fnName || k.endsWith(suffix))) {
        const entry = { key: k, fn: f };
        if (expectedArgCount === undefined) return entry;
        if (!firstMatch) firstMatch = entry;
        let inCount = 0;
        for (let v = 0; v < f.varCount; v++) {
          if (!f.isVarRemoved(v) && f.getVarCausality(v) === Causality.Input) inCount++;
        }
        if (inCount === expectedArgCount) return entry;
      }
    }
    return firstMatch;
  };
  const lookupFnDae = (fnName: string, expectedArgCount?: number): DAEBuilder | undefined =>
    lookupFnEntry(fnName, expectedArgCount)?.fn;

  const getArenaArrayCtorElems = (dae: DAEBuilder, exprId: number): number[] => {
    const count = dae.getExprData1(exprId);
    const redirect = dae.getExprRight(exprId);
    const hasRedirect = redirect >>> 0 !== 0xffffffff && redirect >= 0;
    const base = hasRedirect ? redirect : exprId;
    const elems: number[] = [];
    for (let i = 0; i < count; i++) {
      elems.push(i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(base + i));
    }
    return elems;
  };

  const topLevelCache = new Map<number, StructuredVal>();
  const activeCalls = new Set<string>();
  class SymbolicInlineAbort extends Error {}
  let abortOnUnresolvedFnRefDepth = 0;

  const evalInDae = (
    dae: DAEBuilder,
    exprId: number,
    localEnv: Map<string, StructuredVal> | null,
    depth: number,
  ): StructuredVal => {
    if (exprId < 0 || depth > 48) {
      return { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
    }
    if (dae === arena && !localEnv && topLevelCache.has(exprId)) {
      return topLevelCache.get(exprId)!;
    }

    const compute = (): StructuredVal => {
      const k = dae.getExprKind(exprId);
      switch (k) {
        case ExprKind.RealLiteral:
          return { kind: "scalar", exprId: arena.addRealLiteral(dae.getExprRealValue(exprId)) };
        case ExprKind.IntLiteral:
          return { kind: "scalar", exprId: arena.addIntLiteral(dae.getExprData1(exprId)) };
        case ExprKind.BoolLiteral:
          return { kind: "scalar", exprId: arena.addBoolLiteral(dae.getExprData1(exprId) !== 0) };
        case ExprKind.StringLiteral:
          return {
            kind: "scalar",
            exprId: arena.addStringLiteral(dae.interner.resolve(dae.getExprData1(exprId)) ?? ""),
          };
        case ExprKind.EnumLiteral: {
          const ord = dae.getExprData1(exprId);
          const pathStr = dae.interner.resolve(dae.getExprLeft(exprId)) ?? "";
          return { kind: "scalar", exprId: arena.addEnumLiteral(ord, pathStr) };
        }
        case ExprKind.Name: {
          const nmRaw = dae.interner.resolve(dae.getExprData1(exprId)) ?? "";
          const nm = nmRaw.startsWith("\0loop\0") ? nmRaw.slice(6) : nmRaw;
          if (localEnv) {
            if (localEnv.has(nm)) return localEnv.get(nm)!;
            const parts = nm.split(".");
            const parseSeg = (seg: string): { key: string; idxs: number[] | null } => {
              const m = /^([^[]+)\[([^\]]+)\]$/.exec(seg);
              if (!m) return { key: seg, idxs: null };
              const idxs: number[] = [];
              for (const part of m[2]!.split(",")) {
                const trimmed = part.trim();
                if (/^-?\d+$/.test(trimmed)) {
                  idxs.push(Number(trimmed) - 1);
                } else {
                  const lv = localEnv.get(trimmed);
                  const lc = lv?.kind === "scalar" ? getScalarConst(lv.exprId) : null;
                  if (typeof lc === "number" && Number.isFinite(lc)) {
                    idxs.push(Math.trunc(lc) - 1);
                  } else {
                    return { key: seg, idxs: null };
                  }
                }
              }
              return { key: m[1]!, idxs };
            };
            const applyIdx = (v: StructuredVal | undefined, idxs: number[] | null): StructuredVal | undefined => {
              let cur = v;
              if (!cur || !idxs) return cur;
              for (const idx of idxs) {
                if (cur?.kind === "array" && idx >= 0 && idx < cur.elems.length) {
                  cur = cur.elems[idx];
                } else {
                  return undefined;
                }
              }
              return cur;
            };
            const seg0 = parseSeg(parts[0]!);
            let cur = applyIdx(localEnv.get(seg0.key), seg0.idxs);
            for (let pi = 1; pi < parts.length && cur; pi++) {
              const seg = parseSeg(parts[pi]!);
              if (cur.kind === "record") {
                cur = applyIdx(cur.fields.get(seg.key), seg.idxs);
              } else {
                cur = undefined;
              }
            }
            if (cur) return cur;
            if (dae !== arena && localEnv.has(seg0.key) && abortOnUnresolvedFnRefDepth > 0) {
              throw new SymbolicInlineAbort();
            }
          }
          if (dae !== arena && abortOnUnresolvedFnRefDepth > 0 && !isKnownInArena(nm)) {
            throw new SymbolicInlineAbort();
          }
          return resolveNameFromArena(nm);
        }
        case ExprKind.Negate:
          return negateVal(evalInDae(dae, dae.getExprLeft(exprId), localEnv, depth + 1));
        case ExprKind.Unary: {
          const uop = dae.getExprData1(exprId) as UnaryOp;
          const sub = evalInDae(dae, dae.getExprLeft(exprId), localEnv, depth + 1);
          if (uop === UnaryOp.Negate) return negateVal(sub);
          if (uop === UnaryOp.Not && sub.kind === "scalar") {
            const c = getScalarConst(sub.exprId);
            if (c !== null)
              return { kind: "scalar", exprId: arena.addBoolLiteral(!(typeof c === "boolean" ? c : c !== 0)) };
            return { kind: "scalar", exprId: arena.addUnaryExpr(uop, sub.exprId) };
          }
          return mapScalarUnary(sub, (eid) => arena.addUnaryExpr(uop, eid));
        }
        case ExprKind.Binary: {
          const op = dae.getExprData1(exprId) as BinOp;
          const lv = evalInDae(dae, dae.getExprLeft(exprId), localEnv, depth + 1);
          const rv = evalInDae(dae, dae.getExprRight(exprId), localEnv, depth + 1);
          return applyBinaryVal(op, lv, rv);
        }
        case ExprKind.IfElse: {
          const cv = evalInDae(dae, dae.getExprData1(exprId), localEnv, depth + 1);
          if (cv.kind === "scalar") {
            const cc = getScalarConst(cv.exprId);
            if (cc !== null) {
              const truth = typeof cc === "boolean" ? cc : cc !== 0;
              return evalInDae(dae, truth ? dae.getExprLeft(exprId) : dae.getExprRight(exprId), localEnv, depth + 1);
            }
          }
          const tv = evalInDae(dae, dae.getExprLeft(exprId), localEnv, depth + 1);
          const fv = evalInDae(dae, dae.getExprRight(exprId), localEnv, depth + 1);
          return combineIfElseVal(cv.kind === "scalar" ? cv.exprId : valToExprId(cv), tv, fv);
        }
        case ExprKind.Der: {
          const inner = evalInDae(dae, dae.getExprData1(exprId), localEnv, depth + 1);
          return mapScalarUnary(inner, (eid) => {
            const c = getScalarConst(eid);
            if (typeof c === "number") return arena.addRealLiteral(0.0);
            return arena.addDerExpr(eid);
          });
        }
        case ExprKind.Pre: {
          const inner = evalInDae(dae, dae.getExprData1(exprId), localEnv, depth + 1);
          return mapScalarUnary(inner, (eid) => arena.addPreExpr(eid));
        }
        case ExprKind.ArrayCtor: {
          const rawElems = getArenaArrayCtorElems(dae, exprId);
          return {
            kind: "array",
            elems: rawElems.map((el) => evalInDae(dae, el, localEnv, depth + 1)),
          };
        }
        case ExprKind.Tuple: {
          const count = dae.getExprData1(exprId);
          const elems: StructuredVal[] = [];
          for (let i = 0; i < count; i++) {
            const el = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
            elems.push(evalInDae(dae, el, localEnv, depth + 1));
          }
          return { kind: "array", elems };
        }
        case ExprKind.Range: {
          const startV = evalInDae(dae, dae.getExprData1(exprId), localEnv, depth + 1);
          const stepId = dae.getExprLeft(exprId);
          const stepV = stepId >= 0 ? evalInDae(dae, stepId, localEnv, depth + 1) : null;
          const stopV = evalInDae(dae, dae.getExprRight(exprId), localEnv, depth + 1);
          const s = startV.kind === "scalar" ? getScalarConst(startV.exprId) : null;
          const st = stepV ? (stepV.kind === "scalar" ? getScalarConst(stepV.exprId) : null) : 1;
          const e = stopV.kind === "scalar" ? getScalarConst(stopV.exprId) : null;
          if (
            startV.kind === "scalar" &&
            stopV.kind === "scalar" &&
            typeof s === "number" &&
            typeof st === "number" &&
            typeof e === "number" &&
            st !== 0
          ) {
            const elems: StructuredVal[] = [];
            const real =
              isRealExpr(startV.exprId) ||
              (stepV && stepV.kind === "scalar" ? isRealExpr(stepV.exprId) : false) ||
              isRealExpr(stopV.exprId);
            if (st > 0) {
              for (let x = s; x <= e && elems.length < 1024; x += st) {
                elems.push({ kind: "scalar", exprId: mkNum(x, real || !Number.isInteger(x)) });
              }
            } else {
              for (let x = s; x >= e && elems.length < 1024; x += st) {
                elems.push({ kind: "scalar", exprId: mkNum(x, real || !Number.isInteger(x)) });
              }
            }
            return { kind: "array", elems };
          }
          return { kind: "scalar", exprId };
        }
        case ExprKind.Subscript: {
          const baseVal = evalInDae(dae, dae.getExprData1(exprId), localEnv, depth + 1);
          const subCount = dae.getExprRight(exprId);
          const subVals: StructuredVal[] = [];
          for (let i = 0; i < subCount; i++) {
            const sId = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
            subVals.push(evalInDae(dae, sId, localEnv, depth + 1));
          }
          const indexIntoVal = (cur: StructuredVal, sIdx: number): StructuredVal => {
            if (sIdx >= subVals.length) return cur;
            const sv = subVals[sIdx]!;
            if (cur.kind === "array") {
              if (sv.kind === "scalar") {
                const ci = getScalarConst(sv.exprId);
                if (typeof ci === "number") {
                  const pos = Math.trunc(ci) - 1;
                  if (pos >= 0 && pos < cur.elems.length) {
                    return indexIntoVal(cur.elems[pos]!, sIdx + 1);
                  }
                }
                // Symbolic scalar index over array elements
                if (cur.elems.length > 0) {
                  let acc = indexIntoVal(cur.elems[cur.elems.length - 1]!, sIdx + 1);
                  for (let k = cur.elems.length - 2; k >= 0; k--) {
                    const cond = mkBin(BinOp.Eq, sv.exprId, arena.addIntLiteral(k + 1));
                    const br = indexIntoVal(cur.elems[k]!, sIdx + 1);
                    acc = combineIfElseVal(cond, br, acc);
                  }
                  return acc;
                }
              } else if (sv.kind === "array") {
                const sliced: StructuredVal[] = [];
                for (const elIdxVal of sv.elems) {
                  if (elIdxVal.kind === "scalar") {
                    const ci = getScalarConst(elIdxVal.exprId);
                    if (typeof ci === "number") {
                      const pos = Math.trunc(ci) - 1;
                      if (pos >= 0 && pos < cur.elems.length) {
                        sliced.push(indexIntoVal(cur.elems[pos]!, sIdx + 1));
                      }
                    }
                  }
                }
                return { kind: "array", elems: sliced };
              }
            }
            if (cur.kind === "scalar" && arena.getExprKind(cur.exprId) === ExprKind.Name) {
              const constIdxs: number[] = [];
              let allConst = true;
              for (let j = sIdx; j < subVals.length; j++) {
                const jv = subVals[j]!;
                const ci = jv.kind === "scalar" ? getScalarConst(jv.exprId) : null;
                if (typeof ci === "number" && Number.isFinite(ci)) {
                  constIdxs.push(Math.trunc(ci));
                } else {
                  allConst = false;
                  break;
                }
              }
              if (allConst && constIdxs.length > 0) {
                const baseNm = arena.interner.resolve(arena.getExprData1(cur.exprId)) ?? "";
                const fullNm = `${baseNm}[${constIdxs.join(",")}]`;
                if (isKnownInArena(fullNm)) {
                  return resolveNameFromArena(fullNm);
                }
              }
            }
            return { kind: "scalar", exprId: arena.addSubscriptExpr(valToExprId(cur), subVals.map(valToExprId)) };
          };
          return indexIntoVal(baseVal, 0);
        }
        case ExprKind.Comprehension: {
          const cfn = dae.interner.resolve(dae.getExprData1(exprId)) ?? "";
          const iterCount = dae.getExprRight(exprId);
          const inner = dae.getExprLeft(exprId);
          const iters: Array<{ name: string; vals: StructuredVal[] }> = [];
          for (let i = 0; i < iterCount; i++) {
            const iterNode = exprId + 1 + i;
            const rawVarName = dae.interner.resolve(dae.getExprData1(iterNode)) ?? "i";
            const varName = rawVarName.startsWith("\0loop\0") ? rawVarName.slice(6) : rawVarName;
            const rVal = evalInDae(dae, dae.getExprLeft(iterNode), localEnv, depth + 1);
            iters.push({ name: varName, vals: rVal.kind === "array" ? rVal.elems : [] });
          }
          const compEnv = new Map(localEnv ?? []);
          const collected: StructuredVal[] = [];
          const runLoop = (dim: number) => {
            if (dim >= iters.length) {
              collected.push(evalInDae(dae, inner, compEnv, depth + 1));
              return;
            }
            const it = iters[dim]!;
            for (const v of it.vals) {
              compEnv.set(it.name, v);
              runLoop(dim + 1);
            }
          };
          runLoop(0);
          if (cfn === "sum" && collected.length > 0) {
            return reduceBalanced(collected, (a, b) => applyBinaryVal(BinOp.Add, a, b));
          }
          if (cfn === "product" && collected.length > 0) {
            return reduceBalanced(collected, (a, b) => applyBinaryVal(BinOp.Mul, a, b));
          }
          return { kind: "array", elems: collected };
        }
        case ExprKind.Call: {
          const fnName = dae.interner.resolve(dae.getExprData1(exprId)) ?? "";
          const argCount = dae.getExprRight(exprId);
          const rawArgIds: number[] = [];
          for (let a = 0; a < argCount; a++) {
            rawArgIds.push(a === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + a));
          }
          const argVals = rawArgIds.map((aid) => evalInDae(dae, aid, localEnv, depth + 1));
          return evalCallVal(fnName, argVals, depth);
        }
        case ExprKind.PartialFunc: {
          const pfn = dae.interner.resolve(dae.getExprData1(exprId)) ?? "";
          const pcount = dae.getExprRight(exprId);
          const pArgIds: number[] = [];
          for (let a = 0; a < pcount; a++) {
            const argVal = evalInDae(dae, dae.getExprLeft(exprId + a), localEnv, depth + 1);
            pArgIds.push(valToExprId(argVal));
          }
          return { kind: "scalar", exprId: arena.addPartialFuncExpr(pfn, pArgIds) };
        }
        default:
          if (dae !== arena && abortOnUnresolvedFnRefDepth > 0) {
            throw new SymbolicInlineAbort();
          }
          return { kind: "scalar", exprId };
      }
    };

    const res = compute();
    if (dae === arena && !localEnv && activeTempKind === null) {
      topLevelCache.set(exprId, res);
    }
    return res;
  };

  const evalCallVal = (fnName: string, argVals: StructuredVal[], depth: number): StructuredVal => {
    // 1. Casts & continuity wrappers
    if (fnName === "/*Real*/" || fnName === "Real" || fnName.startsWith("/*Real[")) {
      const a0 = argVals[0];
      if (!a0) return { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
      return mapScalarUnary(a0, (eid) => {
        if (arena.getExprKind(eid) === ExprKind.IntLiteral) return arena.addRealLiteral(arena.getExprData1(eid));
        if (arena.getExprKind(eid) === ExprKind.RealLiteral) return eid;
        return arena.addCallExpr("/*Real*/", [eid]);
      });
    }
    if ((fnName === "smooth" || fnName === "noEvent") && argVals.length >= 1) {
      const pArg =
        fnName === "smooth" ? (argVals[0] ?? { kind: "scalar" as const, exprId: arena.addIntLiteral(0) }) : null;
      const body = fnName === "smooth" ? (argVals[1] ?? argVals[0]!) : argVals[0]!;
      return mapScalarUnary(body, (eid) => {
        if (getScalarConst(eid) !== null) return eid;
        return fnName === "smooth" && pArg?.kind === "scalar"
          ? arena.addCallExpr("smooth", [pArg.exprId, eid])
          : fnName === "noEvent"
            ? arena.addCallExpr("noEvent", [eid])
            : eid;
      });
    }

    // 2. Built-in array constructors & linear-algebra intrinsics
    if (fnName === "zeros" || fnName === "ones" || fnName === "fill") {
      const isFill = fnName === "fill";
      const fillVal: StructuredVal = isFill
        ? (argVals[0] ?? { kind: "scalar", exprId: arena.addRealLiteral(0.0) })
        : { kind: "scalar", exprId: arena.addIntLiteral(fnName === "ones" ? 1 : 0) };
      const dimStart = isFill ? 1 : 0;
      const dims: number[] = [];
      let valid = argVals.length > dimStart;
      for (let i = dimStart; i < argVals.length; i++) {
        const av = argVals[i]!;
        const c = av.kind === "scalar" ? getScalarConst(av.exprId) : null;
        if (typeof c === "number" && c >= 0) dims.push(Math.trunc(c));
        else {
          valid = false;
          break;
        }
      }
      if (valid) {
        const buildFill = (di: number): StructuredVal => {
          if (di >= dims.length) return fillVal;
          const elems: StructuredVal[] = [];
          for (let k = 0; k < dims[di]!; k++) elems.push(buildFill(di + 1));
          return { kind: "array", elems };
        };
        return buildFill(0);
      }
    }
    if (fnName === "identity" && argVals.length === 1 && argVals[0]!.kind === "scalar") {
      const n = getScalarConst(argVals[0]!.exprId);
      if (typeof n === "number" && n >= 0 && n <= 32) {
        const dim = Math.trunc(n);
        const rows: StructuredVal[] = [];
        for (let i = 0; i < dim; i++) {
          const cols: StructuredVal[] = [];
          for (let j = 0; j < dim; j++) {
            cols.push({ kind: "scalar", exprId: arena.addIntLiteral(i === j ? 1 : 0) });
          }
          rows.push({ kind: "array", elems: cols });
        }
        return { kind: "array", elems: rows };
      }
    }
    if (fnName === "diagonal" && argVals.length === 1 && argVals[0]!.kind === "array") {
      const vec = argVals[0]!.elems;
      const dim = vec.length;
      const rows: StructuredVal[] = [];
      for (let i = 0; i < dim; i++) {
        const cols: StructuredVal[] = [];
        for (let j = 0; j < dim; j++) {
          cols.push(i === j ? vec[i]! : { kind: "scalar", exprId: arena.addRealLiteral(0.0) });
        }
        rows.push({ kind: "array", elems: cols });
      }
      return { kind: "array", elems: rows };
    }
    if (fnName === "transpose" && argVals.length === 1 && argVals[0]!.kind === "array") {
      const mat = argVals[0]!.elems;
      if (mat.length > 0 && mat[0]!.kind === "array") {
        const rows = mat.length;
        const cols = (mat[0] as { kind: "array"; elems: StructuredVal[] }).elems.length;
        const out: StructuredVal[] = [];
        for (let j = 0; j < cols; j++) {
          const rowOut: StructuredVal[] = [];
          for (let i = 0; i < rows; i++) {
            rowOut.push((mat[i] as { kind: "array"; elems: StructuredVal[] }).elems[j]!);
          }
          out.push({ kind: "array", elems: rowOut });
        }
        return { kind: "array", elems: out };
      }
    }
    if (fnName === "promote" && argVals.length === 2 && argVals[1]!.kind === "scalar") {
      const targetDimsRaw = getScalarConst(argVals[1]!.exprId);
      if (typeof targetDimsRaw === "number" && targetDimsRaw >= 0 && targetDimsRaw <= 8) {
        const targetDims = Math.trunc(targetDimsRaw);
        const getNdims = (v: StructuredVal): number => {
          if (v.kind === "array") {
            if (v.elems.length > 0) return 1 + getNdims(v.elems[0]!);
            if (v.shape && v.shape.length > 0) return v.shape.length;
            return 1;
          }
          return 0;
        };
        const curDims = getNdims(argVals[0]!);
        const extra = targetDims - curDims;
        if (extra === 0) return argVals[0]!;
        if (extra > 0) {
          const addTrailingDims = (v: StructuredVal): StructuredVal => {
            if (v.kind === "array") {
              if (v.elems.length === 0 && v.shape) {
                return { kind: "array", elems: [], shape: [...v.shape, ...new Array<number>(extra).fill(1)] };
              }
              return { kind: "array", elems: v.elems.map(addTrailingDims) };
            }
            let wrapped: StructuredVal = v;
            for (let e = 0; e < extra; e++) wrapped = { kind: "array", elems: [wrapped] };
            return wrapped;
          };
          return addTrailingDims(argVals[0]!);
        }
      }
    }
    if (fnName === "cat" && argVals.length >= 2 && argVals[0]!.kind === "scalar") {
      const kRaw = getScalarConst(argVals[0]!.exprId);
      if (typeof kRaw === "number" && kRaw >= 1 && kRaw <= 8) {
        const axis = Math.trunc(kRaw);
        const parts = argVals.slice(1);
        const catAlong = (ax: number, vals: StructuredVal[]): StructuredVal | null => {
          if (vals.length === 0 || !vals.every((v) => v.kind === "array")) return null;
          const arrs = vals as Array<{ kind: "array"; elems: StructuredVal[]; shape?: number[] }>;
          if (ax === 1) {
            const merged: StructuredVal[] = [];
            for (const a of arrs) merged.push(...a.elems);
            if (merged.length === 0 && arrs[0]!.shape && arrs[0]!.shape.length > 0) {
              let dim0 = 0;
              for (const a of arrs) dim0 += a.shape ? (a.shape[0] ?? a.elems.length) : a.elems.length;
              return { kind: "array", elems: [], shape: [dim0, ...arrs[0]!.shape.slice(1)] };
            }
            return { kind: "array", elems: merged };
          }
          const rowCount = arrs[0]!.elems.length;
          if (!arrs.every((a) => a.elems.length === rowCount)) return null;
          const outRows: StructuredVal[] = [];
          for (let r = 0; r < rowCount; r++) {
            const sub = catAlong(
              ax - 1,
              arrs.map((a) => a.elems[r]!),
            );
            if (!sub) return null;
            outRows.push(sub);
          }
          return { kind: "array", elems: outRows };
        };
        const catted = catAlong(axis, parts);
        if (catted) return catted;
      }
    }
    if (fnName === "vector" && argVals.length === 1) {
      const flat: StructuredVal[] = [];
      const collectScalars = (v: StructuredVal): boolean => {
        if (v.kind === "array") {
          for (const el of v.elems) if (!collectScalars(el)) return false;
          return true;
        }
        flat.push(v);
        return v.kind === "scalar";
      };
      if (collectScalars(argVals[0]!)) return { kind: "array", elems: flat };
    }
    if (fnName === "matrix" && argVals.length === 1) {
      const v0 = argVals[0]!;
      if (v0.kind === "scalar") return { kind: "array", elems: [{ kind: "array", elems: [v0] }] };
      if (v0.kind === "array") {
        if (v0.elems.length > 0 && v0.elems[0]!.kind === "scalar") {
          return { kind: "array", elems: v0.elems.map((el) => ({ kind: "array", elems: [el] })) };
        }
        if (
          v0.elems.length > 0 &&
          v0.elems[0]!.kind === "array" &&
          (v0.elems[0]!.elems.length === 0 || v0.elems[0]!.elems[0]!.kind === "scalar")
        ) {
          return v0;
        }
      }
    }
    const cross3 = (a: StructuredVal[], b: StructuredVal[]): StructuredVal[] => [
      applyBinaryVal(BinOp.Sub, applyBinaryVal(BinOp.Mul, a[1]!, b[2]!), applyBinaryVal(BinOp.Mul, a[2]!, b[1]!)),
      applyBinaryVal(BinOp.Sub, applyBinaryVal(BinOp.Mul, a[2]!, b[0]!), applyBinaryVal(BinOp.Mul, a[0]!, b[2]!)),
      applyBinaryVal(BinOp.Sub, applyBinaryVal(BinOp.Mul, a[0]!, b[1]!), applyBinaryVal(BinOp.Mul, a[1]!, b[0]!)),
    ];
    const dot3 = (a: StructuredVal[], b: StructuredVal[]): StructuredVal =>
      applyBinaryVal(
        BinOp.Add,
        applyBinaryVal(BinOp.Add, applyBinaryVal(BinOp.Mul, a[0]!, b[0]!), applyBinaryVal(BinOp.Mul, a[1]!, b[1]!)),
        applyBinaryVal(BinOp.Mul, a[2]!, b[2]!),
      );
    const axisUnit3 = (axis: number): StructuredVal => {
      const z: StructuredVal = { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
      const o: StructuredVal = { kind: "scalar", exprId: arena.addRealLiteral(1.0) };
      return {
        kind: "array",
        elems: [axis === 1 ? o : z, axis === 2 ? o : z, axis === 3 ? o : z],
      };
    };

    if (
      (fnName === "cross" || fnName.endsWith(".Vectors.cross")) &&
      argVals.length === 2 &&
      argVals[0]!.kind === "array" &&
      argVals[1]!.kind === "array" &&
      argVals[0]!.elems.length === 3 &&
      argVals[1]!.elems.length === 3
    ) {
      return {
        kind: "array",
        elems: cross3(argVals[0]!.elems, argVals[1]!.elems),
      };
    }
    if (
      (fnName === "skew" || fnName.endsWith(".Matrices.skew")) &&
      argVals.length === 1 &&
      argVals[0]!.kind === "array" &&
      argVals[0]!.elems.length === 3
    ) {
      const v = argVals[0]!.elems;
      const z: StructuredVal = { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
      return {
        kind: "array",
        elems: [
          { kind: "array", elems: [z, negateVal(v[2]!), v[1]!] },
          { kind: "array", elems: [v[2]!, z, negateVal(v[0]!)] },
          { kind: "array", elems: [negateVal(v[1]!), v[0]!, z] },
        ],
      };
    }
    if (fnName === "sum" && argVals.length === 1 && argVals[0]!.kind === "array") {
      const elems = argVals[0]!.elems;
      if (elems.length === 0) return { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
      return reduceBalanced(elems, (a, b) => applyBinaryVal(BinOp.Add, a, b));
    }
    if (fnName === "product" && argVals.length === 1 && argVals[0]!.kind === "array") {
      const elems = argVals[0]!.elems;
      if (elems.length === 0) return { kind: "scalar", exprId: arena.addRealLiteral(1.0) };
      return reduceBalanced(elems, (a, b) => applyBinaryVal(BinOp.Mul, a, b));
    }
    if ((fnName === "min" || fnName === "max") && argVals.length === 1 && argVals[0]!.kind === "array") {
      const flattenVals = (v: StructuredVal): StructuredVal[] =>
        v.kind === "array" ? v.elems.flatMap(flattenVals) : [v];
      const flat = flattenVals(argVals[0]!);
      if (flat.length > 0) {
        return reduceBalanced(flat, (a, b) => evalCallVal(fnName, [a, b], depth + 1));
      }
    }
    if (
      (fnName === "Modelica.Math.BooleanVectors.countTrue" || fnName === "countTrue") &&
      argVals.length === 1 &&
      argVals[0]!.kind === "array"
    ) {
      const elems = argVals[0]!.elems;
      if (elems.length === 0) return { kind: "scalar", exprId: arena.addIntLiteral(0) };
      const terms: StructuredVal[] = elems.map((el) =>
        el.kind === "scalar"
          ? { kind: "scalar", exprId: mkIf(el.exprId, arena.addIntLiteral(1), arena.addIntLiteral(0)) }
          : { kind: "scalar", exprId: arena.addIntLiteral(0) },
      );
      return reduceBalanced(terms, (a, b) => applyBinaryVal(BinOp.Add, a, b));
    }
    if (
      (fnName === "Modelica.Math.BooleanVectors.anyTrue" ||
        fnName === "BooleanVectors.anyTrue" ||
        fnName === "anyTrue" ||
        fnName === "Modelica.Math.BooleanVectors.allTrue" ||
        fnName === "BooleanVectors.allTrue" ||
        fnName === "allTrue") &&
      argVals.length === 1 &&
      argVals[0]!.kind === "array"
    ) {
      const isAny = fnName.endsWith("anyTrue");
      const flattenBoolVals = (v: StructuredVal): number[] =>
        v.kind === "array" ? v.elems.flatMap(flattenBoolVals) : v.kind === "scalar" ? [v.exprId] : [];
      const flat = flattenBoolVals(argVals[0]!);
      if (flat.length === 0) {
        return { kind: "scalar", exprId: arena.addBoolLiteral(!isAny) };
      }
      const op = isAny ? BinOp.Or : BinOp.And;
      return { kind: "scalar", exprId: reduceBalanced(flat, (a, b) => mkBin(op, a, b)) };
    }
    if (fnName === "scalar" && argVals.length === 1 && argVals[0]!.kind === "array") {
      let cur: StructuredVal = argVals[0]!;
      while (cur.kind === "array" && cur.elems.length > 0) cur = cur.elems[0]!;
      return cur;
    }
    if (fnName === "size" && argVals.length >= 1 && argVals[0]!.kind === "array") {
      const dim = argVals[1]?.kind === "scalar" ? getScalarConst(argVals[1].exprId) : 1;
      if (typeof dim === "number") {
        let cur: StructuredVal = argVals[0]!;
        for (let d = 1; d < Math.trunc(dim) && cur.kind === "array"; d++) {
          if (cur.elems.length > 0) {
            cur = cur.elems[0]!;
          } else if (cur.shape && d < cur.shape.length) {
            return { kind: "scalar", exprId: arena.addIntLiteral(cur.shape[d]!) };
          } else {
            return { kind: "scalar", exprId: arena.addIntLiteral(0) };
          }
        }
        if (cur.kind === "array") {
          const len = cur.elems.length === 0 && cur.shape && cur.shape.length > 0 ? cur.shape[0]! : cur.elems.length;
          return { kind: "scalar", exprId: arena.addIntLiteral(len) };
        }
      }
    }

    if (
      (fnName === "Modelica.Math.Matrices.isEqual" ||
        fnName === "Modelica.Math.Vectors.isEqual" ||
        fnName === "Modelica.Math.isEqual" ||
        fnName === "Matrices.isEqual" ||
        fnName === "Vectors.isEqual" ||
        fnName === "isEqual") &&
      argVals.length >= 2
    ) {
      const aVal = argVals[0]!;
      const bVal = argVals[1]!;
      const epsExprId =
        argVals.length >= 3 && argVals[2]!.kind === "scalar" ? argVals[2]!.exprId : arena.addRealLiteral(0);
      const epsConst = getScalarConst(epsExprId);
      const epsNum = typeof epsConst === "number" ? epsConst : null;

      const getDims = (v: StructuredVal): number[] | null => {
        if (v.kind === "scalar") return [];
        if (v.kind !== "array") return null;
        if (v.elems.length === 0) return v.shape ? [...v.shape] : [0];
        const firstSub = getDims(v.elems[0]!);
        if (!firstSub) return null;
        return [v.elems.length, ...firstSub];
      };

      const dimsA = getDims(aVal);
      const dimsB = getDims(bVal);
      if (dimsA && dimsB) {
        if (dimsA.length !== dimsB.length || dimsA.some((d, idx) => d !== dimsB[idx])) {
          return { kind: "scalar", exprId: arena.addBoolLiteral(false) };
        }
        const pairs: Array<[number, number]> = [];
        const collectPairs = (x: StructuredVal, y: StructuredVal): boolean => {
          if (x.kind === "scalar" && y.kind === "scalar") {
            pairs.push([x.exprId, y.exprId]);
            return true;
          }
          if (x.kind === "array" && y.kind === "array" && x.elems.length === y.elems.length) {
            for (let idx = 0; idx < x.elems.length; idx++) {
              if (!collectPairs(x.elems[idx]!, y.elems[idx]!)) return false;
            }
            return true;
          }
          return false;
        };
        if (collectPairs(aVal, bVal)) {
          const conds: number[] = [];
          for (const [xId, yId] of pairs) {
            const xc = getScalarConst(xId);
            const yc = getScalarConst(yId);
            if (typeof xc === "number" && typeof yc === "number" && epsNum !== null) {
              if (!(Math.abs(xc - yc) <= epsNum)) {
                return { kind: "scalar", exprId: arena.addBoolLiteral(false) };
              }
              continue;
            }
            const diff = mkBin(BinOp.Sub, xId, yId);
            const absDiff = arena.addCallExpr("abs", [diff]);
            conds.push(mkBin(BinOp.Lte, absDiff, epsExprId));
          }
          return {
            kind: "scalar",
            exprId:
              conds.length === 0 ? arena.addBoolLiteral(true) : reduceBalanced(conds, (a, b) => mkBin(BinOp.And, a, b)),
          };
        }
      }
    }

    // 2b. Builtin MultiBody Frames planarRotationAngle & axesRotationsAngles when short-aliased/missing from arena.functions
    if (
      (fnName === "planarRotationAngle" || fnName.endsWith(".planarRotationAngle")) &&
      !lookupFnDae(fnName) &&
      argVals.length === 3 &&
      argVals[0]!.kind === "array" &&
      argVals[0]!.elems.length === 3 &&
      argVals[1]!.kind === "array" &&
      argVals[1]!.elems.length === 3 &&
      argVals[2]!.kind === "array" &&
      argVals[2]!.elems.length === 3
    ) {
      const eVec = argVals[0]!.elems;
      const v1Vec = argVals[1]!.elems;
      const v2Vec = argVals[2]!.elems;
      const yArg = negateVal(dot3(cross3(eVec, v1Vec), v2Vec));
      const xArg = applyBinaryVal(
        BinOp.Sub,
        dot3(v1Vec, v2Vec),
        applyBinaryVal(BinOp.Mul, dot3(eVec, v1Vec), dot3(eVec, v2Vec)),
      );
      return evalCallVal("atan2", [yArg, xArg], depth + 1);
    }

    if (
      (fnName === "axesRotationsAngles" || fnName.endsWith(".axesRotationsAngles")) &&
      !lookupFnDae(fnName) &&
      argVals.length >= 1
    ) {
      const rotMat =
        argVals[0]!.kind === "record"
          ? argVals[0]!.fields.get("T")
          : argVals[0]!.kind === "array" && argVals[0]!.elems.length === 3
            ? argVals[0]!
            : undefined;
      if (rotMat && rotMat.kind === "array" && rotMat.elems.length === 3) {
        const seq =
          argVals[1]?.kind === "array" && argVals[1]!.elems.length === 3
            ? argVals[1]!.elems.map((el) => {
                const c = el.kind === "scalar" ? getScalarConst(el.exprId) : null;
                return typeof c === "number" ? Math.trunc(c) : null;
              })
            : [1, 2, 3];
        if (seq.every((s): s is number => s !== null && s >= 1 && s <= 3)) {
          const guess1: StructuredVal =
            argVals[2]?.kind === "scalar" ? argVals[2]! : { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
          const e1 = axisUnit3(seq[0]!);
          const e2 = axisUnit3(seq[1]!);
          const e3_2 = axisUnit3(seq[2]!);
          const e3_1 = rotMat.elems[seq[2]! - 1]!;
          if (
            e1.kind === "array" &&
            e2.kind === "array" &&
            e3_2.kind === "array" &&
            e3_1.kind === "array" &&
            e3_1.elems.length === 3
          ) {
            const A = dot3(e2.elems, e3_1.elems);
            const B = dot3(cross3(e1.elems, e2.elems), e3_1.elems);
            const absA = evalCallVal("abs", [A], depth + 1);
            const absB = evalCallVal("abs", [B], depth + 1);
            const eps: StructuredVal = { kind: "scalar", exprId: arena.addRealLiteral(1e-12) };
            const isSing = applyBinaryVal(
              BinOp.And,
              applyBinaryVal(BinOp.Lte, absA, eps),
              applyBinaryVal(BinOp.Lte, absB, eps),
            );
            const a1a = evalCallVal("atan2", [A, negateVal(B)], depth + 1);
            const a1b = evalCallVal("atan2", [negateVal(A), B], depth + 1);
            const d1a = evalCallVal("abs", [applyBinaryVal(BinOp.Sub, a1a, guess1)], depth + 1);
            const d1b = evalCallVal("abs", [applyBinaryVal(BinOp.Sub, a1b, guess1)], depth + 1);
            const bestNonSing = combineIfElseVal(valToExprId(applyBinaryVal(BinOp.Lte, d1a, d1b)), a1a, a1b);
            const angle1 = combineIfElseVal(valToExprId(isSing), guess1, bestNonSing);
            const T_1a = evalCallVal(
              "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.planarRotation",
              [e1, angle1],
              depth + 1,
            );
            const e3_1a = evalCallVal(
              "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.resolve2",
              [T_1a, e3_1],
              depth + 1,
            );
            const angle2 = evalCallVal("planarRotationAngle", [e2, e3_1a, e3_2], depth + 1);
            const e2_1 = evalCallVal(
              "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.resolve1",
              [T_1a, e2],
              depth + 1,
            );
            const e2_2 = evalCallVal(
              "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.resolve2",
              [rotMat, e2_1],
              depth + 1,
            );
            const angle3 = evalCallVal("planarRotationAngle", [e3_2, e2, e2_2], depth + 1);
            return { kind: "array", elems: [angle1, angle2, angle3] };
          }
        }
      }
    }

    // 3. Replaceable MultiBody world.gravityAcceleration(r)
    if ((fnName === "gravityAcceleration" || fnName.endsWith(".gravityAcceleration")) && !lookupFnDae(fnName)) {
      const dot = fnName.lastIndexOf(".");
      const worldPrefix = dot > 0 ? fnName.slice(0, dot) : "world";
      const gtIdx = arena.getVarIdxByName(`${worldPrefix}.gravityType`);
      let gravityTypeVal = 2; // default UniformGravity
      if (gtIdx >= 0) {
        const gtExpr = arena.getVarExpression(gtIdx);
        const gtConst = gtExpr !== undefined && gtExpr >= 0 ? getScalarConst(gtExpr) : null;
        gravityTypeVal =
          typeof gtConst === "number" ? Math.trunc(gtConst) : Math.trunc(arena.getVarStartValue(gtIdx) || 2);
      }
      if (gravityTypeVal === 1) {
        const z: StructuredVal = { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
        return { kind: "array", elems: [z, z, z] };
      }
      if (gravityTypeVal === 2) {
        const gExpr = resolveNameFromArena(`${worldPrefix}.g`);
        const nVal = resolveNameFromArena(`${worldPrefix}.n`);
        if (nVal.kind === "array" && nVal.elems.length === 3) {
          const nLenSq = applyBinaryVal(BinOp.Mul, nVal, nVal);
          const nLen: StructuredVal = {
            kind: "scalar",
            exprId:
              nLenSq.kind === "scalar" && getScalarConst(nLenSq.exprId) === 1
                ? arena.addRealLiteral(1.0)
                : evalCallVal("sqrt", [nLenSq], depth + 1).kind === "scalar"
                  ? (evalCallVal("sqrt", [nLenSq], depth + 1) as { kind: "scalar"; exprId: number }).exprId
                  : arena.addCallExpr("sqrt", [valToExprId(nLenSq)]),
          };
          const factor = applyBinaryVal(BinOp.Div, gExpr, nLen);
          return applyBinaryVal(BinOp.Mul, factor, nVal);
        }
      }
      if (gravityTypeVal === 3 && argVals.length >= 1 && argVals[0]!.kind === "array") {
        const muExpr = resolveNameFromArena(`${worldPrefix}.mu`);
        const rVal = argVals[0]!;
        const rSq = applyBinaryVal(BinOp.Mul, rVal, rVal);
        const rLen = evalCallVal("sqrt", [rSq], depth + 1);
        const denom = applyBinaryVal(BinOp.Mul, rSq, rLen);
        const factor = negateVal(applyBinaryVal(BinOp.Div, muExpr, denom));
        return applyBinaryVal(BinOp.Mul, factor, rVal);
      }
    }

    // 4. Arena-defined Modelica functions (Frames.*, Math.Vectors.*, user functions)
    const isScalarBuiltinMath = BUILTIN_SCALAR_MATH_FNS.has(fnName) && argVals.every((a) => a.kind === "scalar");
    const fnEntry = isScalarBuiltinMath ? undefined : lookupFnEntry(fnName, argVals.length);
    const fn = fnEntry?.fn;
    const resolvedFnKey = fnEntry?.key ?? fnName;
    if (fn && depth < 32 && !activeCalls.has(resolvedFnKey)) {
      const inputs: Array<{ varIdx: number; name: string }> = [];
      const outputs: Array<{ varIdx: number; name: string }> = [];
      const locals: Array<{ varIdx: number; name: string }> = [];
      for (let v = 0; v < fn.varCount; v++) {
        if (fn.isVarRemoved(v)) continue;
        const c = fn.getVarCausality(v);
        const nm = fn.getVarName(v);
        if (c === Causality.Input) inputs.push({ varIdx: v, name: nm });
        else if (c === Causality.Output) outputs.push({ varIdx: v, name: nm });
        else locals.push({ varIdx: v, name: nm });
      }

      // Record constructor (e.g. Frames.Orientation(T, w)).
      // Never treat external C/Fortran functions (e.g. CombiTimeTable getTimeTableValueNoDer2) as records!
      const isExternalFn = Boolean((fn as { externalDecl?: string | null }).externalDecl);
      const outCustomType = outputs.length === 1 ? fn.getVarCustomType?.(outputs[0]!.varIdx) : undefined;
      if (
        fn.stmtCount === 0 &&
        !isExternalFn &&
        outputs.length === 1 &&
        inputs.length === argVals.length &&
        (Boolean(outCustomType) || outputs[0]!.name === "res")
      ) {
        const fields = new Map<string, StructuredVal>();
        for (let i = 0; i < inputs.length; i++) {
          fields.set(inputs[i]!.name, argVals[i]!);
        }
        return { kind: "record", fields, typeName: resolvedFnKey || outCustomType };
      }

      if (
        (fnName.endsWith(".setSmoothState") || fnName === "setSmoothState") &&
        argVals.length === 4 &&
        argVals[1]!.kind === "record" &&
        argVals[2]!.kind === "record" &&
        fn.stmtCount === 1 &&
        fn.getStmtKind(0) === StmtKind.Assignment &&
        fn.getStmtLeft(0) >= 0 &&
        fn.getExprKind(fn.getStmtLeft(0)) === ExprKind.ArrayCtor &&
        fn.getExprData1(fn.getStmtLeft(0)) === 0
      ) {
        const smoothFnDae = lookupFnDae("Modelica.Media.Common.smoothStep");
        const mkSmoothVal = (fieldName: string, a: StructuredVal, b: StructuredVal): StructuredVal => {
          if (a.kind === "scalar" && b.kind === "scalar") {
            if (fieldName === "phase") {
              const xE = valToExprId(argVals[0]!);
              return {
                kind: "scalar",
                exprId: mkIf(mkBin(BinOp.Gte, xE, arena.addRealLiteral(0.0)), a.exprId, b.exprId),
              };
            }
            if (smoothFnDae) {
              return evalCallVal("Modelica.Media.Common.smoothStep", [argVals[0]!, a, b, argVals[3]!], depth + 1);
            }
            return {
              kind: "scalar",
              exprId: arena.addCallExpr("Modelica.Media.Common.smoothStep", [
                valToExprId(argVals[0]!),
                a.exprId,
                b.exprId,
                valToExprId(argVals[3]!),
              ]),
            };
          }
          if (a.kind === "array" && b.kind === "array" && a.elems.length === b.elems.length) {
            return { kind: "array", elems: a.elems.map((ea, idx) => mkSmoothVal(fieldName, ea, b.elems[idx]!)) };
          }
          if (a.kind === "record" && b.kind === "record") {
            const sub = new Map<string, StructuredVal>();
            for (const [fk, fv] of a.fields) {
              const fb = b.fields.get(fk);
              sub.set(fk, fb ? mkSmoothVal(fk, fv, fb) : fv);
            }
            return { kind: "record", fields: sub, typeName: a.typeName || b.typeName };
          }
          return a;
        };
        const outFields = new Map<string, StructuredVal>();
        for (const [fk, fv] of argVals[1]!.fields) {
          const fb = argVals[2]!.fields.get(fk);
          outFields.set(fk, fb ? mkSmoothVal(fk, fv, fb) : fv);
        }
        return {
          kind: "record",
          fields: outFields,
          typeName: argVals[1]!.typeName || argVals[2]!.typeName || outCustomType,
        };
      }

      if (fn.stmtCount > 0 && outputs.length >= 1) {
        activeCalls.add(resolvedFnKey);
        try {
          const fnEnv = new Map<string, StructuredVal>();
          const fnShapeExprs = (fn as { getVarShapeExprs?: (v: number) => number[] }).getVarShapeExprs?.bind(fn);
          const mkDefaultScalar = (vt: VarType): StructuredVal => {
            if (vt === VarType.Integer || vt === VarType.Enumeration) {
              return { kind: "scalar", exprId: arena.addIntLiteral(0) };
            }
            if (vt === VarType.Boolean) {
              return { kind: "scalar", exprId: arena.addBoolLiteral(false) };
            }
            return { kind: "scalar", exprId: arena.addRealLiteral(0.0) };
          };
          const buildZeroVal = (varIdx: number): StructuredVal => {
            const vt = fn.getVarType(varIdx);
            const rawShapeExprs = fnShapeExprs ? fnShapeExprs(varIdx) : undefined;
            let dims: number[] = [];
            if (rawShapeExprs && rawShapeExprs.length > 0) {
              dims = rawShapeExprs.map((se) => {
                if (se < 0) return 0;
                const ev = evalInDae(fn, se, fnEnv, depth + 1);
                const c = ev.kind === "scalar" ? getScalarConst(ev.exprId) : null;
                return typeof c === "number" && Number.isFinite(c) ? Math.max(0, Math.trunc(c)) : 0;
              });
            } else {
              dims = fn.getVarShape(varIdx).map((d) => (d > 0 ? d : 0));
            }
            if (dims.length === 0) return mkDefaultScalar(vt);
            const buildDims = (dimIdx: number): StructuredVal => {
              const d = dims[dimIdx]!;
              if (d <= 0) return { kind: "array", elems: [], shape: dims.slice(dimIdx) };
              const elems: StructuredVal[] = [];
              if (dimIdx === dims.length - 1) {
                for (let k = 0; k < d; k++) elems.push(mkDefaultScalar(vt));
              } else {
                for (let k = 0; k < d; k++) elems.push(buildDims(dimIdx + 1));
              }
              return { kind: "array", elems, shape: dims.slice(dimIdx) };
            };
            return buildDims(0);
          };

          for (let i = 0; i < inputs.length; i++) {
            const inp = inputs[i]!;
            if (i < argVals.length) {
              fnEnv.set(inp.name, argVals[i]!);
            } else {
              const defId = fn.getVarExpression(inp.varIdx);
              if (defId !== undefined && defId >= 0) {
                fnEnv.set(inp.name, evalInDae(fn, defId, fnEnv, depth + 1));
              }
            }
          }
          for (const out of outputs) {
            const outBind = fn.getVarExpression(out.varIdx);
            if (outBind !== undefined && outBind >= 0) {
              fnEnv.set(out.name, evalInDae(fn, outBind, fnEnv, depth + 1));
            } else {
              fnEnv.set(out.name, buildZeroVal(out.varIdx));
            }
          }
          for (const loc of locals) {
            const locBind = fn.getVarExpression(loc.varIdx);
            if (locBind !== undefined && locBind >= 0) {
              let locVal = evalInDae(fn, locBind, fnEnv, depth + 1);
              if (activeTempKind !== null && countValNodes(locVal) > 10) {
                locVal = materializeValAsTemp(locVal);
              }
              fnEnv.set(loc.name, locVal);
            } else {
              fnEnv.set(loc.name, buildZeroVal(loc.varIdx));
            }
          }

          const setArrayPath = (
            arr: StructuredVal | undefined,
            idxs: number[],
            dim: number,
            rhsVal: StructuredVal,
          ): StructuredVal => {
            const curElems = arr && arr.kind === "array" ? [...arr.elems] : [];
            const idx = idxs[dim]!;
            if (idx < 0 || idx >= 4096) {
              return arr ?? { kind: "array", elems: curElems };
            }
            if (dim === idxs.length - 1) {
              while (curElems.length <= idx) {
                curElems.push({ kind: "scalar", exprId: arena.addRealLiteral(0.0) });
              }
              curElems[idx] = rhsVal;
            } else {
              while (curElems.length <= idx) {
                curElems.push({ kind: "array", elems: [] });
              }
              curElems[idx] = setArrayPath(curElems[idx], idxs, dim + 1, rhsVal);
            }
            return { kind: "array", elems: curElems };
          };

          const assignTargetInEnv = (
            env: Map<string, StructuredVal>,
            targetExprId: number,
            rhsVal: StructuredVal,
          ): void => {
            if (targetExprId < 0) return;
            const tk = fn.getExprKind(targetExprId);
            if (tk === ExprKind.Name) {
              const tName = fn.interner.resolve(fn.getExprData1(targetExprId)) ?? "";
              if (!tName || tName === "_") return;
              const val =
                activeTempKind !== null && locals.some((l) => l.name === tName) && countValNodes(rhsVal) > 10
                  ? materializeValAsTemp(rhsVal)
                  : rhsVal;
              if (!tName.includes("[") && !tName.includes(".")) {
                env.set(tName, val);
                return;
              }
              const parts = tName.split(".");
              const parseSeg = (seg: string): { key: string; idxs: number[] | null } => {
                const m = /^([^[]+)\[(\d+(?:,\d+)*)\]$/.exec(seg);
                if (!m) return { key: seg, idxs: null };
                return { key: m[1]!, idxs: m[2]!.split(",").map((s) => Number(s) - 1) };
              };
              const segs = parts.map(parseSeg);
              const writeSeg = (cur: StructuredVal | undefined, si: number): StructuredVal => {
                const seg = segs[si]!;
                if (si === segs.length - 1) {
                  return seg.idxs ? setArrayPath(cur, seg.idxs, 0, val) : val;
                }
                const recFields = cur && cur.kind === "record" ? new Map(cur.fields) : new Map<string, StructuredVal>();
                const nextKey = segs[si + 1]!.key;
                recFields.set(nextKey, writeSeg(recFields.get(nextKey), si + 1));
                return { kind: "record", fields: recFields };
              };
              const s0 = segs[0]!;
              if (segs.length === 1) {
                env.set(s0.key, s0.idxs ? setArrayPath(env.get(s0.key), s0.idxs, 0, val) : val);
              } else {
                const rootRec = env.get(s0.key);
                if (!s0.idxs) {
                  env.set(s0.key, writeSeg(rootRec, 0));
                }
              }
              return;
            }
            if (tk === ExprKind.Subscript && fn.getExprKind(fn.getExprData1(targetExprId)) === ExprKind.Name) {
              const baseName = fn.interner.resolve(fn.getExprData1(fn.getExprData1(targetExprId))) ?? "";
              if (!baseName || baseName === "_") return;
              const subCount = fn.getExprRight(targetExprId);
              const idxs: number[] = [];
              for (let s = 0; s < subCount; s++) {
                const sv = evalInDae(
                  fn,
                  s === 0 ? fn.getExprLeft(targetExprId) : fn.getExprLeft(targetExprId + s),
                  env,
                  depth + 1,
                );
                const c = sv.kind === "scalar" ? getScalarConst(sv.exprId) : null;
                if (typeof c === "number" && Math.trunc(c) >= 1) idxs.push(Math.trunc(c) - 1);
              }
              if (idxs.length === subCount && idxs.length > 0) {
                env.set(baseName, setArrayPath(env.get(baseName), idxs, 0, rhsVal));
              }
            }
          };

          type StmtOutcome = "normal" | "return" | "break";
          const earlyReturns: Array<{ cond: number; env: Map<string, StructuredVal> }> = [];
          const canAbortToCall =
            outputs.length === 1 && !outCustomType && fn.getVarShape(outputs[0]!.varIdx).length === 0;
          const abortIfScalarFallback = () => {
            if (canAbortToCall || abortOnUnresolvedFnRefDepth > 0) {
              throw new SymbolicInlineAbort();
            }
          };
          let loopDepth = 0;

          const execStmts = (
            start: number,
            count: number,
            env: Map<string, StructuredVal>,
            pathCond: number | null,
          ): StmtOutcome => {
            let i = start;
            const end = start + count;
            while (i < end) {
              const sk = fn.getStmtKind(i);
              const d1 = fn.getStmtData1(i);
              const l = fn.getStmtLeft(i);
              const r = fn.getStmtRight(i);
              let nextIdx = i + 1;
              if (sk === StmtKind.Assignment) {
                const rhsVal = evalInDae(fn, l, env, depth + 1);
                assignTargetInEnv(env, d1, rhsVal);
              } else if (sk === StmtKind.ComplexAssignment) {
                const numTargets = d1;
                nextIdx = i + 1 + numTargets;
                const rhsVal = evalInDae(fn, l, env, depth + 1);
                if (numTargets === 1) {
                  assignTargetInEnv(env, fn.getStmtData1(i + 1), rhsVal);
                } else if (rhsVal.kind === "array") {
                  for (let t = 0; t < numTargets && t < rhsVal.elems.length; t++) {
                    assignTargetInEnv(env, fn.getStmtData1(i + 1 + t), rhsVal.elems[t]!);
                  }
                }
              } else if (sk === StmtKind.Return) {
                if (pathCond !== null) {
                  earlyReturns.push({ cond: pathCond, env: new Map(env) });
                }
                return "return";
              } else if (sk === StmtKind.Break) {
                return "break";
              } else if (sk === StmtKind.ProcedureCall) {
                if (d1 >= 0) {
                  evalInDae(fn, d1, env, depth + 1);
                }
              } else if (sk === StmtKind.If) {
                const condVal = evalInDae(fn, d1, env, depth + 1);
                const condExpr = condVal.kind === "scalar" ? condVal.exprId : valToExprId(condVal);
                const condConst = getScalarConst(condExpr);
                const blockStart = i + 1;
                const thenSlots = countArenaStatementSlots(fn, blockStart, l);
                nextIdx = blockStart + thenSlots;
                const branches: Array<{ cond: number | null; start: number; slots: number }> = [
                  { cond: condExpr, start: blockStart, slots: thenSlots },
                ];
                for (let b = 0; b < r; b++) {
                  const bIdx = nextIdx;
                  const bCond = fn.getStmtData1(bIdx);
                  const bCount = fn.getStmtLeft(bIdx);
                  const bSlots = countArenaStatementSlots(fn, bIdx + 1, bCount);
                  nextIdx = bIdx + 1 + bSlots;
                  if (fn.getStmtKind(bIdx) === StmtKind.Block) {
                    const bCondExpr = bCond >= 0 ? valToExprId(evalInDae(fn, bCond, env, depth + 1)) : null;
                    branches.push({ cond: bCondExpr, start: bIdx + 1, slots: bSlots });
                  }
                }
                if (condConst !== null) {
                  // Static branch evaluation
                  for (const br of branches) {
                    if (br.cond === null) {
                      const out = execStmts(br.start, br.slots, env, pathCond);
                      if (out !== "normal") return out;
                      break;
                    }
                    const bc = getScalarConst(br.cond);
                    if (bc !== null) {
                      if (typeof bc === "boolean" ? bc : bc !== 0) {
                        const out = execStmts(br.start, br.slots, env, pathCond);
                        if (out !== "normal") return out;
                        break;
                      }
                    } else {
                      const brPath = pathCond !== null ? mkBin(BinOp.And, pathCond, br.cond) : br.cond;
                      const out = execStmts(br.start, br.slots, env, brPath);
                      if (out !== "normal") return out;
                      break;
                    }
                  }
                } else {
                  // Symbolic branch merging (preserving early return paths)
                  const fallthroughBranches: Array<{ cond: number | null; env: Map<string, StructuredVal> }> = [];
                  const hasElse = branches.some((br) => br.cond === null);
                  let notPrev: number | null = null;
                  for (const br of branches) {
                    const brGuard =
                      br.cond !== null ? (notPrev !== null ? mkBin(BinOp.And, notPrev, br.cond) : br.cond) : notPrev;
                    if (br.cond !== null) {
                      const notBr = arena.addUnaryExpr(UnaryOp.Not, br.cond);
                      notPrev = notPrev !== null ? mkBin(BinOp.And, notPrev, notBr) : notBr;
                    }
                    const childPath =
                      brGuard !== null ? (pathCond !== null ? mkBin(BinOp.And, pathCond, brGuard) : brGuard) : pathCond;
                    const bEnv = new Map(env);
                    const out = execStmts(br.start, br.slots, bEnv, childPath);
                    if (out === "break" || (loopDepth > 0 && out === "return")) {
                      abortIfScalarFallback();
                    }
                    if (out !== "return") {
                      fallthroughBranches.push({ cond: br.cond, env: bEnv });
                    }
                  }
                  if (!hasElse) {
                    fallthroughBranches.push({ cond: null, env });
                  }
                  if (fallthroughBranches.length === 0) {
                    return "return";
                  }
                  if (fallthroughBranches.length === 1 && fallthroughBranches[0]!.env !== env) {
                    for (const [k, v] of fallthroughBranches[0]!.env) env.set(k, v);
                  } else if (fallthroughBranches.length > 1) {
                    const allKeys = new Set<string>();
                    for (const be of fallthroughBranches) {
                      for (const k of be.env.keys()) allKeys.add(k);
                    }
                    for (const k of allKeys) {
                      const orig = env.get(k);
                      let anyDiff = false;
                      for (const be of fallthroughBranches) {
                        if (be.env.get(k) !== orig) {
                          anyDiff = true;
                          break;
                        }
                      }
                      if (!anyDiff) continue;
                      const lastBe = fallthroughBranches[fallthroughBranches.length - 1]!;
                      let merged = lastBe.cond === null ? (lastBe.env.get(k) ?? orig) : orig;
                      const startMerge =
                        lastBe.cond === null ? fallthroughBranches.length - 2 : fallthroughBranches.length - 1;
                      for (let bi = startMerge; bi >= 0; bi--) {
                        const be = fallthroughBranches[bi]!;
                        const brVal = be.env.get(k) ?? orig;
                        if (be.cond !== null && brVal) {
                          merged = merged ? combineIfElseVal(be.cond, brVal, merged) : brVal;
                        }
                      }
                      if (merged) env.set(k, merged);
                    }
                  }
                }
              } else if (sk === StmtKind.Block) {
                const slots = countArenaStatementSlots(fn, i + 1, l);
                const out = execStmts(i + 1, slots, env, pathCond);
                if (out !== "normal") return out;
                nextIdx = i + 1 + slots;
              } else if (sk === StmtKind.For) {
                const rawVarName = fn.interner.resolve(d1) ?? "i";
                const varName = rawVarName.startsWith("\0loop\0") ? rawVarName.slice(6) : rawVarName;
                const rangeVal = evalInDae(fn, l, env, depth + 1);
                const bodySlots = countArenaStatementSlots(fn, i + 1, r);
                nextIdx = i + 1 + bodySlots;
                if (rangeVal.kind === "array") {
                  const hadPrev = env.has(varName);
                  const prevVal = env.get(varName);
                  loopDepth++;
                  try {
                    for (const elem of rangeVal.elems) {
                      env.set(varName, elem);
                      const out = execStmts(i + 1, bodySlots, env, pathCond);
                      if (out === "return") {
                        if (hadPrev && prevVal) env.set(varName, prevVal);
                        else env.delete(varName);
                        return "return";
                      }
                      if (out === "break") break;
                    }
                  } finally {
                    loopDepth--;
                  }
                  if (hadPrev && prevVal) env.set(varName, prevVal);
                  else env.delete(varName);
                } else {
                  abortIfScalarFallback();
                }
              } else if (sk === StmtKind.While) {
                const bodySlots = countArenaStatementSlots(fn, i + 1, l);
                nextIdx = i + 1 + bodySlots;
                let loopExited = false;
                loopDepth++;
                try {
                  for (let iter = 0; iter < 256; iter++) {
                    const cv = evalInDae(fn, d1, env, depth + 1);
                    const cExpr = cv.kind === "scalar" ? cv.exprId : valToExprId(cv);
                    const cc = getScalarConst(cExpr);
                    if (cc === null) {
                      abortIfScalarFallback();
                      loopExited = true;
                      break;
                    }
                    if (!(typeof cc === "boolean" ? cc : cc !== 0)) {
                      loopExited = true;
                      break;
                    }
                    const out = execStmts(i + 1, bodySlots, env, pathCond);
                    if (out === "return") return "return";
                    if (out === "break") {
                      loopExited = true;
                      break;
                    }
                  }
                } finally {
                  loopDepth--;
                }
                if (!loopExited) {
                  abortIfScalarFallback();
                }
              }
              i = nextIdx;
            }
            return "normal";
          };

          const varWatermark = arena.varCount;
          const eqWatermark = arena.eqCount;
          let inlinedOk = true;
          if (canAbortToCall) abortOnUnresolvedFnRefDepth++;
          try {
            execStmts(0, fn.stmtCount, fnEnv, null);
          } catch (err) {
            if (err instanceof SymbolicInlineAbort && canAbortToCall) {
              inlinedOk = false;
            } else {
              throw err;
            }
          } finally {
            if (canAbortToCall) abortOnUnresolvedFnRefDepth--;
          }
          if (!inlinedOk) {
            for (let eq = eqWatermark; eq < arena.eqCount; eq++) {
              arena.markEqRemoved(eq);
            }
            for (let v = varWatermark; v < arena.varCount; v++) {
              arena.markVarRemoved(v);
            }
          }
          if (inlinedOk) {
            if (earlyReturns.length > 0) {
              for (const o of outputs) {
                let merged = fnEnv.get(o.name);
                for (let ei = earlyReturns.length - 1; ei >= 0; ei--) {
                  const er = earlyReturns[ei]!;
                  const erVal = er.env.get(o.name);
                  if (erVal) {
                    merged = merged ? combineIfElseVal(er.cond, erVal, merged) : erVal;
                  }
                }
                if (merged) fnEnv.set(o.name, merged);
              }
            }
            if (outputs.length === 1) {
              const outVal = fnEnv.get(outputs[0]!.name);
              if (outVal) return outVal;
            } else {
              const outVals = outputs.map(
                (o) => fnEnv.get(o.name) ?? { kind: "scalar" as const, exprId: arena.addRealLiteral(0.0) },
              );
              return { kind: "array", elems: outVals };
            }
          }
        } finally {
          activeCalls.delete(resolvedFnKey);
        }
      }
    }

    // 5. Built-in scalar math calls
    const mathShortName = fnName.startsWith("Modelica.Math.") ? fnName.slice("Modelica.Math.".length) : fnName;
    if (argVals.length === 1 && argVals[0]!.kind === "scalar") {
      const c = getScalarConst(argVals[0]!.exprId);
      if (typeof c === "number") {
        let folded: number | null = null;
        let forceInt = false;
        if (mathShortName === "sin") folded = Math.sin(c);
        else if (mathShortName === "cos") folded = Math.cos(c);
        else if (mathShortName === "tan") folded = Math.tan(c);
        else if (mathShortName === "asin" && c >= -1 && c <= 1) folded = Math.asin(c);
        else if (mathShortName === "acos" && c >= -1 && c <= 1) folded = Math.acos(c);
        else if (mathShortName === "atan") folded = Math.atan(c);
        else if (mathShortName === "sinh") folded = Math.sinh(c);
        else if (mathShortName === "cosh") folded = Math.cosh(c);
        else if (mathShortName === "tanh") folded = Math.tanh(c);
        else if (mathShortName === "asinh") folded = Math.asinh(c);
        else if (mathShortName === "acosh" && c >= 1) folded = Math.acosh(c);
        else if (mathShortName === "atanh" && c > -1 && c < 1) folded = Math.atanh(c);
        else if (mathShortName === "sqrt" && c >= 0) folded = Math.sqrt(c);
        else if (mathShortName === "abs") {
          folded = Math.abs(c);
          forceInt = !isRealExpr(argVals[0]!.exprId) && Number.isInteger(folded);
        } else if (mathShortName === "exp") folded = Math.exp(c);
        else if (mathShortName === "log" && c > 0) folded = Math.log(c);
        else if (mathShortName === "log10" && c > 0) folded = Math.log10(c);
        else if (mathShortName === "sign") {
          folded = Math.sign(c);
          forceInt = true;
        } else if (mathShortName === "floor") folded = Math.floor(c);
        else if (mathShortName === "ceil") folded = Math.ceil(c);
        else if (mathShortName === "integer") {
          folded = Math.floor(c);
          forceInt = true;
        }
        if (folded !== null && Number.isFinite(folded)) {
          return { kind: "scalar", exprId: forceInt ? arena.addIntLiteral(folded) : arena.addRealLiteral(folded) };
        }
      }
      return { kind: "scalar", exprId: arena.addCallExpr(fnName, [argVals[0]!.exprId]) };
    }
    if (argVals.length === 2 && argVals[0]!.kind === "scalar" && argVals[1]!.kind === "scalar") {
      const c0 = getScalarConst(argVals[0]!.exprId);
      const c1 = getScalarConst(argVals[1]!.exprId);
      if (typeof c0 === "number" && typeof c1 === "number") {
        const eitherReal = isRealExpr(argVals[0]!.exprId) || isRealExpr(argVals[1]!.exprId);
        if (mathShortName === "atan2") return { kind: "scalar", exprId: arena.addRealLiteral(Math.atan2(c0, c1)) };
        if (mathShortName === "min") {
          return { kind: "scalar", exprId: mkNum(Math.min(c0, c1), eitherReal) };
        }
        if (mathShortName === "max") {
          return { kind: "scalar", exprId: mkNum(Math.max(c0, c1), eitherReal) };
        }
        if (mathShortName === "mod" && c1 !== 0) {
          return { kind: "scalar", exprId: mkNum(c0 - Math.floor(c0 / c1) * c1, eitherReal) };
        }
        if (mathShortName === "rem" && c1 !== 0) {
          return { kind: "scalar", exprId: mkNum(c0 - Math.trunc(c0 / c1) * c1, eitherReal) };
        }
        if (mathShortName === "div" && c1 !== 0) {
          return { kind: "scalar", exprId: mkNum(Math.trunc(c0 / c1), eitherReal) };
        }
      }
    }

    return { kind: "scalar", exprId: arena.addCallExpr(fnName, argVals.map(valToExprId)) };
  };

  // Step 1: Expand any remaining un-scalarized shaped variables (e.g. parameter arrays like body.Q_start)
  const origVarCount = arena.varCount;
  for (let v = 0; v < origVarCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const shape = arena.getVarShape(v);
    if (shape.length === 0 || shape.some((d) => d <= 0)) continue;
    const vName = arena.getVarName(v);
    const vType = arena.getVarType(v);
    const vVarb = arena.getVarVariability(v);
    const vCaus = arena.getVarCausality(v);
    const vFlags = arena.getVarFlags(v);
    const vStart = arena.getVarStartValue(v);
    const exprId = arena.getVarExpression(v);
    const startAttrId = arena.getVarAttrExprId(v, "start");
    const exprVal = exprId !== undefined && exprId >= 0 ? evalInDae(arena, exprId, null, 0) : null;
    const startVal = startAttrId !== undefined && startAttrId >= 0 ? evalInDae(arena, startAttrId, null, 0) : null;

    const pickIdxVal = (val: StructuredVal | null, idxs: number[]): number | null => {
      if (!val) return null;
      let cur: StructuredVal = val;
      for (const idx of idxs) {
        if (cur.kind !== "array" || idx - 1 < 0 || idx - 1 >= cur.elems.length) return null;
        cur = cur.elems[idx - 1]!;
      }
      return cur.kind === "scalar" ? cur.exprId : null;
    };

    const indices = generateShapeIndices(shape);
    for (const idxs of indices) {
      const elemName = `${vName}[${idxs.join(",")}]`;
      let elemIdx = arena.getVarIdxByName(elemName);
      if (elemIdx < 0) {
        const eBind = pickIdxVal(exprVal, idxs);
        const eStartExpr = pickIdxVal(startVal, idxs);
        const eStartConst = eStartExpr !== null ? getScalarConst(eStartExpr) : null;
        const eBindConst = eBind !== null ? getScalarConst(eBind) : null;
        const numStart =
          typeof eStartConst === "number" ? eStartConst : typeof eBindConst === "number" ? eBindConst : vStart;
        elemIdx = arena.addVariable(elemName, vType, vVarb, vCaus, numStart, vFlags);
        if (eBind !== null) arena.setVarExpression(elemIdx, eBind);
        if (eStartExpr !== null) arena.setVarAttr(elemIdx, "start", eStartExpr);
        indexVarNameStructure(elemName, []);
      }
    }
    arena.markVarRemoved(v);
  }

  // Step 1b: Expand complex binding & attribute expressions (e.g. `BooleanVectors.anyTrue(...)`, `Frames.resolve2(...)`) on scalar variables
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v) || arena.getVarShape(v).length > 0) continue;
    const bindId = arena.getVarExpression(v);
    if (typeof bindId === "number" && bindId >= 0) {
      const bk = arena.getExprKind(bindId);
      if (
        bk === ExprKind.Call ||
        bk === ExprKind.Subscript ||
        bk === ExprKind.IfElse ||
        bk === ExprKind.ArrayCtor ||
        bk === ExprKind.Binary ||
        bk === ExprKind.Unary ||
        bk === ExprKind.Negate
      ) {
        const bev = evalInDae(arena, bindId, null, 0);
        if (bev.kind === "scalar" && bev.exprId !== bindId) {
          arena.setVarExpression(v, bev.exprId);
        }
      }
    }
    for (const attrName of ["start", "stateSelect"] as const) {
      const attrId = arena.getVarAttrExprId(v, attrName);
      if (attrId === undefined || attrId < 0) continue;
      const k = arena.getExprKind(attrId);
      if (k !== ExprKind.Call && k !== ExprKind.Subscript && k !== ExprKind.IfElse && k !== ExprKind.ArrayCtor) {
        continue;
      }
      const ev = evalInDae(arena, attrId, null, 0);
      if (ev.kind === "scalar" && ev.exprId !== attrId) {
        arena.setVarAttr(v, attrName, ev.exprId);
        if (attrName === "start") {
          const c = getScalarConst(ev.exprId);
          if (typeof c === "number" && Number.isFinite(c)) {
            arena.setVarStartValue(v, c);
          }
        }
      }
    }
  }

  // Step 2: Emit scalarized equations for EqKind.Array and any equation containing arrays/records/functions
  const emitPairwise = (lhsV: StructuredVal, rhsV: StructuredVal, outKind: EqKind, flags: number): void => {
    if (lhsV.kind === "scalar" && rhsV.kind === "scalar") {
      if (lhsV.exprId < 0 || rhsV.exprId < 0) return;
      if (
        (arena.getExprKind(lhsV.exprId) === ExprKind.Name &&
          arena.interner.resolve(arena.getExprData1(lhsV.exprId)) === "_") ||
        (arena.getExprKind(rhsV.exprId) === ExprKind.Name &&
          arena.interner.resolve(arena.getExprData1(rhsV.exprId)) === "_")
      ) {
        return;
      }
      let rhsExpr = rhsV.exprId;
      if (isRealExpr(lhsV.exprId) && arena.getExprKind(rhsExpr) === ExprKind.IntLiteral) {
        rhsExpr = arena.addRealLiteral(arena.getExprData1(rhsExpr));
      }
      arena.addEquation(outKind, lhsV.exprId, rhsExpr, flags);
      return;
    }
    if (lhsV.kind === "array" && rhsV.kind === "array" && lhsV.elems.length === rhsV.elems.length) {
      for (let i = 0; i < lhsV.elems.length; i++) {
        emitPairwise(lhsV.elems[i]!, rhsV.elems[i]!, outKind, flags);
      }
      return;
    }
    if (lhsV.kind === "record" && rhsV.kind === "record") {
      for (const [f, lv] of lhsV.fields) {
        const rv = rhsV.fields.get(f);
        if (rv) emitPairwise(lv, rv, outKind, flags);
      }
      return;
    }
    arena.addEquation(outKind, valToExprId(lhsV), valToExprId(rhsV), flags);
  };

  const isLeakedInitialEqualityConstraint = (eqKind: number, lhsId: number, rhsId: number): boolean => {
    if (eqKind !== EqKind.Array) return false;
    const hasEqualityConstraintAndStart = (root: number): boolean => {
      if (root < 0) return false;
      let hasEqConstr = false;
      let hasStart = false;
      const stack = [root];
      const seen = new Set<number>();
      while (stack.length > 0) {
        const eid = stack.pop()!;
        if (eid < 0 || seen.has(eid)) continue;
        seen.add(eid);
        const k = arena.getExprKind(eid);
        if (k === ExprKind.Name) {
          const name = arena.interner.resolve(arena.getExprData1(eid)) ?? "";
          if (name.endsWith("_start") || name.includes("_start[")) hasStart = true;
        } else if (k === ExprKind.Call) {
          const fn = arena.interner.resolve(arena.getExprData1(eid)) ?? "";
          if (fn.endsWith(".equalityConstraint") || fn === "equalityConstraint") hasEqConstr = true;
          const argc = arena.getExprRight(eid);
          const firstArg = arena.getExprLeft(eid);
          for (let a = 0; a < argc; a++) stack.push(a === 0 ? firstArg : arena.getExprLeft(eid + a));
        } else if (k === ExprKind.Binary) {
          stack.push(arena.getExprLeft(eid), arena.getExprRight(eid));
        } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
          stack.push(arena.getExprLeft(eid));
        } else if (k === ExprKind.IfElse) {
          stack.push(arena.getExprData1(eid), arena.getExprLeft(eid), arena.getExprRight(eid));
        }
      }
      return hasEqConstr && hasStart;
    };
    return hasEqualityConstraintAndStart(rhsId) || hasEqualityConstraintAndStart(lhsId);
  };

  const origEqCount = arena.eqCount;
  for (let eqIdx = 0; eqIdx < origEqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    const eqKind = arena.getEqKind(eqIdx);
    if (eqKind !== EqKind.Array && eqKind !== EqKind.Simple && eqKind !== EqKind.InitialSimple) continue;
    const lhsId = arena.getEqLhs(eqIdx);
    const rhsId = arena.getEqRhs(eqIdx);
    const flags = arena.getEqFlags(eqIdx);
    const cleanFlags = eqKind === EqKind.Array || flags === -1 || flags >>> 0 === 0xffffffff ? 0 : flags;
    const isInitial =
      eqKind === EqKind.InitialSimple ||
      (eqKind !== EqKind.Array && arena.isEqInitial(eqIdx)) ||
      isLeakedInitialEqualityConstraint(eqKind, lhsId, rhsId);
    const outKind = isInitial ? EqKind.InitialSimple : EqKind.Simple;

    activeTempKind = outKind;
    activeTempFlags = cleanFlags;
    const lhsV = evalInDae(arena, lhsId, null, 0);
    const rhsV = evalInDae(arena, rhsId, null, 0);
    activeTempKind = null;

    if (
      eqKind !== EqKind.Array &&
      lhsV.kind === "scalar" &&
      rhsV.kind === "scalar" &&
      lhsV.exprId === lhsId &&
      rhsV.exprId === rhsId
    ) {
      continue;
    }
    arena.markEqRemoved(eqIdx);
    emitPairwise(lhsV, rhsV, outKind, cleanFlags);
  }

  // Step 3: Linearize any remaining bloated shared-subexpression DAGs in continuous Simple equations
  // (e.g. multi-branch function conditionals in NonCircularPipes/Fluid) so downstream passes see O(|DAG|).
  const estimateTreeCost = (rootId: number, limit: number): number => {
    if (rootId < 0 || limit <= 0) return 0;
    let total = 0;
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id < 0) continue;
      if (++total > limit) return total;
      const k = arena.getExprKind(id);
      if (k === ExprKind.Binary) {
        stack.push(arena.getExprRight(id), arena.getExprLeft(id));
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        stack.push(arena.getExprLeft(id));
      } else if (k === ExprKind.IfElse) {
        stack.push(arena.getExprRight(id), arena.getExprLeft(id), arena.getExprData1(id));
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(id);
        const firstArg = arena.getExprLeft(id);
        for (let a = 0; a < argc; a++) {
          stack.push(a === 0 ? firstArg : arena.getExprLeft(id + a));
        }
      }
    }
    return total;
  };

  const isBooleanBranchExpr = (id: number): boolean => {
    if (id < 0) return false;
    const k = arena.getExprKind(id);
    if (k === ExprKind.BoolLiteral) return true;
    if (k === ExprKind.Binary) return (arena.getExprData1(id) as BinOp) >= BinOp.And;
    if (k === ExprKind.Unary) return (arena.getExprData1(id) as UnaryOp) === UnaryOp.Not;
    return false;
  };

  const cseMemo = new Map<number, { id: number; cost: number }>();
  const rewriteBloatedDag = (eid: number): { id: number; cost: number } => {
    if (eid < 0) return { id: eid, cost: 1 };
    const cached = cseMemo.get(eid);
    if (cached) return cached;

    const k = arena.getExprKind(eid);
    let newId = eid;
    let cost = 1;
    let extractable = false;

    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(eid) as BinOp;
      const l = arena.getExprLeft(eid);
      const r = arena.getExprRight(eid);
      const rl = rewriteBloatedDag(l);
      const rr = rewriteBloatedDag(r);
      newId = rl.id !== l || rr.id !== r ? arena.addBinaryExpr(op, rl.id, rr.id) : eid;
      cost = 1 + rl.cost + rr.cost;
      extractable = op <= BinOp.ElemPow;
    } else if (k === ExprKind.Negate) {
      const l = arena.getExprLeft(eid);
      const rl = rewriteBloatedDag(l);
      newId = rl.id !== l ? arena.addNegateExpr(rl.id) : eid;
      cost = 1 + rl.cost;
      extractable = true;
    } else if (k === ExprKind.Unary) {
      const op = arena.getExprData1(eid) as UnaryOp;
      const l = arena.getExprLeft(eid);
      const rl = rewriteBloatedDag(l);
      newId = rl.id !== l ? arena.addUnaryExpr(op, rl.id) : eid;
      cost = 1 + rl.cost;
      extractable = op === UnaryOp.Negate;
    } else if (k === ExprKind.IfElse) {
      const c = arena.getExprData1(eid);
      const t = arena.getExprLeft(eid);
      const f = arena.getExprRight(eid);
      const rc = rewriteBloatedDag(c);
      const rt = rewriteBloatedDag(t);
      const rf = rewriteBloatedDag(f);
      newId = rc.id !== c || rt.id !== t || rf.id !== f ? arena.addIfElseExpr(rc.id, rt.id, rf.id) : eid;
      cost = 1 + rc.cost + rt.cost + rf.cost;
      extractable = !isBooleanBranchExpr(rt.id) && !isBooleanBranchExpr(rf.id);
    } else if (k === ExprKind.Call) {
      const argc = arena.getExprRight(eid);
      const fnName = arena.interner.resolve(arena.getExprData1(eid)) ?? "";
      if (argc > 0) {
        const firstArg = arena.getExprLeft(eid);
        const args: number[] = [];
        let changed = false;
        let sumCost = 2;
        for (let a = 0; a < argc; a++) {
          const orig = a === 0 ? firstArg : arena.getExprLeft(eid + a);
          const ra = rewriteBloatedDag(orig);
          if (ra.id !== orig) changed = true;
          args.push(ra.id);
          sumCost += ra.cost;
        }
        newId = changed ? arena.addCallExpr(fnName, args) : eid;
        cost = sumCost;
        extractable =
          fnName !== "noEvent" &&
          fnName !== "smooth" &&
          fnName !== "edge" &&
          fnName !== "change" &&
          fnName !== "initial" &&
          fnName !== "terminal" &&
          !fnName.startsWith("/*");
      }
    }

    let res = { id: newId, cost };
    if (extractable && cost > 24) {
      const tmpName = `$ms_cse_${++tempVarCounter}`;
      const vType = isRealExpr(newId) ? VarType.Real : VarType.Integer;
      arena.addVariable(tmpName, vType, Variability.Continuous, Causality.Local, 0.0);
      const tmpExpr = arena.addNameExpr(tmpName);
      arena.addEquation(EqKind.Simple, tmpExpr, newId, 0);
      res = { id: tmpExpr, cost: 1 };
    }
    cseMemo.set(eid, res);
    return res;
  };

  const preCseEqCount = arena.eqCount;
  for (let eqIdx = 0; eqIdx < preCseEqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.getEqKind(eqIdx) !== EqKind.Simple || arena.isEqInitial(eqIdx)) continue;
    const lhsId = arena.getEqLhs(eqIdx);
    const rhsId = arena.getEqRhs(eqIdx);
    if (estimateTreeCost(lhsId, 256) + estimateTreeCost(rhsId, 256) <= 256) continue;
    const rl = rewriteBloatedDag(lhsId);
    const rr = rewriteBloatedDag(rhsId);
    if (rl.id === lhsId && rr.id === rhsId) continue;
    const rawFlags = arena.getEqFlags(eqIdx);
    const cleanFlags = rawFlags === -1 || rawFlags >>> 0 === 0xffffffff ? 0 : rawFlags;
    arena.markEqRemoved(eqIdx);
    arena.addEquation(EqKind.Simple, rl.id, rr.id, cleanFlags);
  }
}

/**
 * Prunes duplicate unconnected zero-flow equations (`var = 0.0` with connection flags `-1`) when
 * all terms (or >= 2 same-sign terms) of an active `-1` Kirchhoff flow-sum equation are also
 * marked as zero-flow candidates (preserving valid single-term external passthrough aliases).
 */
export function pruneSpuriousZeroFlowConnectEqsArena(arena: DAEBuilder): number {
  const isZeroLit = (id: number): boolean =>
    id >= 0 &&
    ((arena.getExprKind(id) === ExprKind.RealLiteral && arena.getExprRealValue(id) === 0) ||
      (arena.getExprKind(id) === ExprKind.IntLiteral && arena.getExprData1(id) === 0));

  const formatRefKey = (id: number): string | null => {
    if (id < 0) return null;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      return arena.interner.resolve(arena.getExprData1(id)) ?? null;
    }
    if (k === ExprKind.Subscript) {
      const base = formatRefKey(arena.getExprData1(id));
      if (!base) return null;
      const subCount = Math.max(1, arena.getExprRight(id));
      const firstSub = arena.getExprLeft(id);
      const subs: string[] = [];
      for (let a = 0; a < subCount; a++) {
        const sid = a === 0 ? firstSub : arena.getExprLeft(id + a);
        if (sid < 0) return null;
        const sk = arena.getExprKind(sid);
        if (sk === ExprKind.IntLiteral) subs.push(String(arena.getExprData1(sid)));
        else if (sk === ExprKind.RealLiteral) subs.push(String(Math.trunc(arena.getExprRealValue(sid))));
        else {
          const inner = formatRefKey(sid);
          if (!inner) return null;
          subs.push(inner);
        }
      }
      return `${base}[${subs.join(",")}]`;
    }
    return null;
  };

  const extractSingleRef = (id: number): string | null => {
    const direct = formatRefKey(id);
    if (direct !== null) return direct;
    if (id >= 0 && arena.getExprKind(id) === ExprKind.Negate) {
      return formatRefKey(arena.getExprLeft(id));
    }
    return null;
  };

  const collectSignedTerms = (id: number, sign: number, out: Array<{ ref: string; sign: number }>): boolean => {
    if (id < 0) return false;
    const ref = formatRefKey(id);
    if (ref !== null) {
      out.push({ ref, sign });
      return true;
    }
    const k = arena.getExprKind(id);
    if (k === ExprKind.Negate) {
      return collectSignedTerms(arena.getExprLeft(id), -sign, out);
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(id) as BinOp;
      if (op === BinOp.Add) {
        return (
          collectSignedTerms(arena.getExprLeft(id), sign, out) && collectSignedTerms(arena.getExprRight(id), sign, out)
        );
      }
      if (op === BinOp.Sub) {
        return (
          collectSignedTerms(arena.getExprLeft(id), sign, out) && collectSignedTerms(arena.getExprRight(id), -sign, out)
        );
      }
    }
    return false;
  };

  const zeroByRef = new Map<string, number[]>();
  const sumEqs: Array<{ terms: Array<{ ref: string; sign: number }> }> = [];
  for (let e = 0; e < arena.eqCount; e++) {
    if (arena.isEqRemoved(e)) continue;
    const f = arena.getEqFlags(e);
    if (f !== -1 && f >>> 0 !== 0xffffffff) continue;
    if (arena.getEqKind(e) !== EqKind.Simple) continue;
    const l = arena.getEqLhs(e);
    const r = arena.getEqRhs(e);
    const lRef = isZeroLit(r) ? extractSingleRef(l) : null;
    const rRef = isZeroLit(l) ? extractSingleRef(r) : null;
    const zRef = lRef ?? rRef;
    if (zRef !== null) {
      let list = zeroByRef.get(zRef);
      if (!list) {
        list = [];
        zeroByRef.set(zRef, list);
      }
      list.push(e);
    } else {
      const terms: Array<{ ref: string; sign: number }> = [];
      const lZero = isZeroLit(l);
      const rZero = isZeroLit(r);
      const ok = (lZero || collectSignedTerms(l, 1, terms)) && (rZero || collectSignedTerms(r, -1, terms));
      if (ok && terms.length >= 2) {
        sumEqs.push({ terms });
      }
    }
  }

  const toRemove = new Set<number>();
  for (const { terms } of sumEqs) {
    let posZero = 0;
    let negZero = 0;
    for (const t of terms) {
      if (zeroByRef.has(t.ref)) {
        if (t.sign > 0) posZero++;
        else negZero++;
      }
    }
    const allZero = posZero + negZero === terms.length;
    if (allZero || posZero >= 2 || negZero >= 2) {
      for (const t of terms) {
        if (allZero || (t.sign > 0 ? posZero >= 2 : negZero >= 2)) {
          for (const e of zeroByRef.get(t.ref) ?? []) toRemove.add(e);
        }
      }
    }
  }
  for (const e of toRemove) arena.markEqRemoved(e);
  return toRemove.size;
}

/**
 * Promotes nested `EqKind.Array` equations inside `initial equation` `EqKind.If` blocks to
 * `EqKind.InitialSimple` before `scalarizeArena(arena, false)` so initial vector constraints
 * (e.g., `Body.mo` quaternion initial `equalityConstraint(Q, Q_start)`) do not leak into the
 * dynamic DAE as continuous equations.
 */
export function promoteInitialIfArrayEqsArena(arena: DAEBuilder): void {
  interface NestedEqNode {
    kind: EqKind;
    thenEquations?: NestedEqNode[];
    elseIfClauses?: Array<{ bodyEquations?: NestedEqNode[] }>;
    elseEquations?: NestedEqNode[];
    bodyEquations?: NestedEqNode[];
  }
  const visitBodyEqs = (eqs?: NestedEqNode[]) => {
    if (!eqs) return;
    for (const eq of eqs) {
      if (eq.kind === EqKind.Array || eq.kind === EqKind.Simple) {
        eq.kind = EqKind.InitialSimple;
      } else if (eq.kind === EqKind.If) {
        visitBodyEqs(eq.thenEquations);
        if (eq.elseIfClauses) {
          for (const c of eq.elseIfClauses) visitBodyEqs(c.bodyEquations);
        }
        visitBodyEqs(eq.elseEquations);
      } else if (eq.kind === EqKind.For || eq.kind === EqKind.InitialFor) {
        eq.kind = EqKind.InitialFor;
        visitBodyEqs(eq.bodyEquations);
      }
    }
  };
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i)) continue;
    if (arena.getEqKind(i) !== EqKind.If || !arena.isEqInitial(i)) continue;
    const meta = arena.getIfEquationMeta?.(i);
    if (!meta) continue;
    visitBodyEqs(meta.thenEquations);
    for (const c of meta.elseIfClauses ?? []) visitBodyEqs(c.bodyEquations);
    visitBodyEqs(meta.elseEquations);
  }
}

/**
 * Lowers non-initial `EqKind.If` equations whose branches (`then`, `elseif`, `else`) assign the
 * same set of scalar `Name` / `Der(Name)` left-hand sides into ordinary `EqKind.Simple` equations
 * with `ExprKind.IfElse` right-hand sides so Tarjan BLT causalizes them inline instead of deferring
 * them to the end of block evaluation.
 */
export function lowerMatchedBranchIfEquationsArena(arena: DAEBuilder): void {
  interface NestedIfEqNode {
    kind: EqKind;
    lhsExprId?: number;
    rhsExprId?: number;
    conditionExprId?: number;
    thenEquations?: NestedIfEqNode[];
    elseIfClauses?: Array<{ conditionExprId?: number; bodyEquations?: NestedIfEqNode[] }>;
    elseEquations?: NestedIfEqNode[];
  }

  const getLhsKey = (lhsId: number): string | null => {
    if (lhsId < 0) return null;
    const k = arena.getExprKind(lhsId);
    if (k === ExprKind.Name) return `n:${arena.getExprData1(lhsId)}`;
    if (k === ExprKind.Der) {
      const inner = arena.getExprLeft(lhsId);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        return `d:${arena.getExprData1(inner)}`;
      }
    }
    return null;
  };

  const flattenBranchList = (eqs?: NestedIfEqNode[]): Array<{ lhsExprId: number; rhsExprId: number }> | null => {
    if (!eqs || eqs.length === 0) return null;
    const out: Array<{ lhsExprId: number; rhsExprId: number }> = [];
    for (const eq of eqs) {
      if (eq.kind === EqKind.Simple && typeof eq.lhsExprId === "number" && typeof eq.rhsExprId === "number") {
        out.push({ lhsExprId: eq.lhsExprId, rhsExprId: eq.rhsExprId });
      } else if (eq.kind === EqKind.If) {
        const lowered = lowerIfNode(eq);
        if (!lowered) return null;
        out.push(...lowered);
      } else {
        return null;
      }
    }
    return out;
  };

  const lowerIfNode = (node: {
    conditionExprId?: number;
    lhsExprId?: number;
    thenEquations?: NestedIfEqNode[];
    elseIfClauses?: Array<{ conditionExprId?: number; bodyEquations?: NestedIfEqNode[] }>;
    elseEquations?: NestedIfEqNode[];
  }): Array<{ lhsExprId: number; rhsExprId: number }> | null => {
    const condExprId =
      typeof node.conditionExprId === "number" && node.conditionExprId >= 0 ? node.conditionExprId : node.lhsExprId;
    if (typeof condExprId !== "number" || condExprId < 0) return null;
    const thenEqs = flattenBranchList(node.thenEquations);
    const elseEqs = flattenBranchList(node.elseEquations);
    if (!thenEqs || !elseEqs || thenEqs.length === 0 || thenEqs.length !== elseEqs.length) return null;

    const elseIfBranches: Array<{ cond: number; eqs: Array<{ lhsExprId: number; rhsExprId: number }> }> = [];
    for (const c of node.elseIfClauses ?? []) {
      if (typeof c.conditionExprId !== "number" || c.conditionExprId < 0) return null;
      const bEqs = flattenBranchList(c.bodyEquations);
      if (!bEqs || bEqs.length !== thenEqs.length) return null;
      elseIfBranches.push({ cond: c.conditionExprId, eqs: bEqs });
    }

    const indexByLhs = (list: Array<{ lhsExprId: number; rhsExprId: number }>): Map<string, number> | null => {
      const m = new Map<string, number>();
      for (const item of list) {
        const key = getLhsKey(item.lhsExprId);
        if (!key || m.has(key)) return null;
        m.set(key, item.rhsExprId);
      }
      return m;
    };

    const thenKeys = thenEqs.map((e) => getLhsKey(e.lhsExprId));
    const elseMap = indexByLhs(elseEqs);
    const elseIfMaps = elseIfBranches.map((b) => indexByLhs(b.eqs));
    if (
      thenKeys.every((k) => k !== null) &&
      new Set(thenKeys).size === thenEqs.length &&
      elseMap &&
      elseIfMaps.every(Boolean)
    ) {
      if (thenKeys.every((k) => elseMap.has(k!) && elseIfMaps.every((m) => m!.has(k!)))) {
        const result: Array<{ lhsExprId: number; rhsExprId: number }> = [];
        for (let idx = 0; idx < thenEqs.length; idx++) {
          const key = thenKeys[idx]!;
          const tEq = thenEqs[idx]!;
          let rhsChain = elseMap.get(key)!;
          for (let ci = elseIfBranches.length - 1; ci >= 0; ci--) {
            rhsChain = arena.addIfElseExpr(elseIfBranches[ci]!.cond, elseIfMaps[ci]!.get(key)!, rhsChain);
          }
          const combinedRhs = arena.addIfElseExpr(condExprId, tEq.rhsExprId, rhsChain);
          result.push({ lhsExprId: tEq.lhsExprId, rhsExprId: combinedRhs });
        }
        return result;
      }
    }
    return null;
  };

  const initialEqCount = arena.eqCount;
  for (let i = 0; i < initialEqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    if (arena.getEqKind(i) !== EqKind.If) continue;
    const meta = arena.getIfEquationMeta?.(i) as NestedIfEqNode | undefined;
    if (!meta) continue;
    const lowered = lowerIfNode(meta);
    if (!lowered) continue;
    for (const eq of lowered) {
      arena.addEquation(EqKind.Simple, eq.lhsExprId, eq.rhsExprId);
    }
    arena.markEqRemoved(i);
  }
}

/**
 * Sparse bipartite Pantelides index reduction with Modelica `StateSelect`-aware dummy-derivative
 * state selection for large DAEs (`> 200` equations/variables) where the dense fast-path in
 * `@modelscript/runtime` skips multi-body kinematic constraints routed through algebraic frames.
 */
export function reduceArenaSparsePantelides(
  arena: DAEBuilder,
  stateVars: Set<number>,
  _derivativeVars: Set<number>,
  knownVars: Set<number>,
  parameters?: Map<string, number>,
  initialDummyDerivatives?: Set<number>,
  initialStateSelectionMap?: Map<number, number>,
): { dummyDerivatives: Set<number>; stateSelectionMap: Map<number, number> } {
  const dummyDerivatives = new Set<number>(initialDummyDerivatives);
  const stateSelectionMap = new Map<number, number>(initialStateSelectionMap);
  if (stateVars.size === 0) {
    return { dummyDerivatives, stateSelectionMap };
  }

  const exceedsTreeBudget = (exprId: number, budget: { left: number }): boolean => {
    if (exprId < 0) return false;
    if (--budget.left <= 0) return true;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Binary) {
      return (
        exceedsTreeBudget(arena.getExprLeft(exprId), budget) || exceedsTreeBudget(arena.getExprRight(exprId), budget)
      );
    }
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      return exceedsTreeBudget(arena.getExprLeft(exprId), budget);
    }
    if (k === ExprKind.IfElse) {
      return (
        exceedsTreeBudget(arena.getExprData1(exprId), budget) ||
        exceedsTreeBudget(arena.getExprLeft(exprId), budget) ||
        exceedsTreeBudget(arena.getExprRight(exprId), budget)
      );
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      const first = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        if (exceedsTreeBudget(a === 0 ? first : arena.getExprLeft(exprId + a), budget)) return true;
      }
    }
    return false;
  };

  const evalProbeExpr = (exprId: number, env: Map<string, number>, memo?: Map<number, number>): number => {
    if (exprId < 0) return Number.NaN;
    const cache = memo ?? new Map<number, number>();
    const cached = cache.get(exprId);
    if (cached !== undefined) return cached;
    let res = Number.NaN;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.RealLiteral) res = arena.getExprRealValue(exprId);
    else if (k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral || k === ExprKind.EnumLiteral) {
      res = arena.getExprData1(exprId);
    } else if (k === ExprKind.Name) {
      const nm = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      res = env.get(nm) ?? 0.0;
    } else if (k === ExprKind.Der) {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(inner)) ?? "";
        res = env.get(`der(${innerName})`) ?? 0.0;
      } else {
        res = 0.0;
      }
    } else if (k === ExprKind.Negate) {
      res = -evalProbeExpr(arena.getExprLeft(exprId), env, cache);
    } else if (k === ExprKind.Unary) {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const v = evalProbeExpr(arena.getExprLeft(exprId), env, cache);
      if (op === UnaryOp.Negate) res = -v;
      else if (op === UnaryOp.Not) res = v === 0 ? 1 : 0;
    } else if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId) as BinOp;
      const lv = evalProbeExpr(arena.getExprLeft(exprId), env, cache);
      const rv = evalProbeExpr(arena.getExprRight(exprId), env, cache);
      if (op === BinOp.Add || op === BinOp.ElemAdd) res = lv + rv;
      else if (op === BinOp.Sub || op === BinOp.ElemSub) res = lv - rv;
      else if (op === BinOp.Mul || op === BinOp.ElemMul) res = lv * rv;
      else if (op === BinOp.Div || op === BinOp.ElemDiv) res = lv / rv;
      else if (op === BinOp.Pow || op === BinOp.ElemPow) res = Math.pow(lv, rv);
      else if (op === BinOp.Lt) res = lv < rv ? 1 : 0;
      else if (op === BinOp.Lte) res = lv <= rv ? 1 : 0;
      else if (op === BinOp.Gt) res = lv > rv ? 1 : 0;
      else if (op === BinOp.Gte) res = lv >= rv ? 1 : 0;
      else if (op === BinOp.Eq) res = lv === rv ? 1 : 0;
      else if (op === BinOp.Neq) res = lv !== rv ? 1 : 0;
      else if (op === BinOp.And) res = lv !== 0 && rv !== 0 ? 1 : 0;
      else if (op === BinOp.Or) res = lv !== 0 || rv !== 0 ? 1 : 0;
    } else if (k === ExprKind.IfElse) {
      const cv = evalProbeExpr(arena.getExprData1(exprId), env, cache);
      if (Number.isFinite(cv)) {
        res =
          cv !== 0
            ? evalProbeExpr(arena.getExprLeft(exprId), env, cache)
            : evalProbeExpr(arena.getExprRight(exprId), env, cache);
      }
    } else if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const argc = arena.getExprRight(exprId);
      const a0 = argc >= 1 ? evalProbeExpr(arena.getExprLeft(exprId), env, cache) : Number.NaN;
      if (argc === 1) {
        if (fn === "sin") res = Math.sin(a0);
        else if (fn === "cos") res = Math.cos(a0);
        else if (fn === "tan") res = Math.tan(a0);
        else if (fn === "sqrt") res = Math.sqrt(a0);
        else if (fn === "abs") res = Math.abs(a0);
        else if (fn === "asin") res = Math.asin(a0);
        else if (fn === "acos") res = Math.acos(a0);
        else if (fn === "atan") res = Math.atan(a0);
        else if (fn === "exp") res = Math.exp(a0);
        else if (fn === "log") res = Math.log(a0);
        else if (fn === "sinh") res = Math.sinh(a0);
        else if (fn === "cosh") res = Math.cosh(a0);
        else if (fn === "tanh") res = Math.tanh(a0);
        else if (fn === "sign") res = a0 > 0 ? 1 : a0 < 0 ? -1 : 0;
        else if (fn === "floor") res = Math.floor(a0);
        else if (fn === "ceil") res = Math.ceil(a0);
        else if (fn === "noEvent" || fn === "Modelica.Math.Vectors.norm") {
          if (fn === "noEvent") res = a0;
        }
      } else if (argc === 2) {
        const a1 = evalProbeExpr(arena.getExprLeft(exprId + 1), env, cache);
        if (fn === "atan2") res = Math.atan2(a0, a1);
        else if (fn === "min") res = Math.min(a0, a1);
        else if (fn === "max") res = Math.max(a0, a1);
        else if (fn === "smooth" || fn === "homotopy") res = fn === "smooth" ? a1 : a0;
        else if (fn === "div") res = a1 !== 0 ? Math.trunc(a0 / a1) : Number.NaN;
        else if (fn === "mod") res = a1 !== 0 ? a0 - Math.floor(a0 / a1) * a1 : Number.NaN;
        else if (fn === "rem") res = a1 !== 0 ? a0 - Math.trunc(a0 / a1) * a1 : Number.NaN;
      } else if (argc === 3 && fn === "semiLinear") {
        const kp = evalProbeExpr(arena.getExprLeft(exprId + 1), env, cache);
        const kn = evalProbeExpr(arena.getExprLeft(exprId + 2), env, cache);
        res = a0 >= 0 ? a0 * kp : a0 * kn;
      }
      if (Number.isNaN(res) && !exceedsTreeBudget(exprId, { left: 512 })) {
        const fallback = evaluateArenaExpression(arena, exprId, env);
        res = typeof fallback === "number" ? fallback : Number.NaN;
      }
    } else if (!exceedsTreeBudget(exprId, { left: 512 })) {
      const fallback = evaluateArenaExpression(arena, exprId, env);
      res = typeof fallback === "number" ? fallback : Number.NaN;
    }
    cache.set(exprId, res);
    return res;
  };

  let cachedBaseProbeEnv: Map<string, number> | null = null;
  let cachedEnvVarCount = 0;
  let cachedEnvEqCount = 0;
  const buildProbeEnv = (activeStates: Set<number>): Map<string, number> => {
    if (!cachedBaseProbeEnv) {
      const env = new Map<string, number>();
      for (let v = 0; v < arena.varCount; v++) {
        if (arena.isVarRemoved(v)) continue;
        const n = arena.getVarName(v);
        const sv = arena.getVarStartValue(v);
        env.set(n, Number.isFinite(sv) ? sv : 0.0);
      }
      if (parameters) {
        for (const [k, val] of parameters) {
          if (Number.isFinite(val)) env.set(k, val);
        }
      }
      for (let pass = 0; pass < 2; pass++) {
        for (let v = 0; v < arena.varCount; v++) {
          if (arena.isVarRemoved(v)) continue;
          const n = arena.getVarName(v);
          if (parameters?.has(n)) continue;
          const stExpr = arena.getVarAttrExprId(v, "start");
          const bExpr = arena.getVarExpression(v);
          const eid =
            typeof stExpr === "number" && stExpr >= 0 ? stExpr : typeof bExpr === "number" && bExpr >= 0 ? bExpr : -1;
          if (eid >= 0) {
            const val = evalProbeExpr(eid, env);
            if (Number.isFinite(val)) env.set(n, val);
          }
        }
      }
      for (let pass = 0; pass < 6; pass++) {
        for (let eq = 0; eq < arena.eqCount; eq++) {
          if (arena.isEqRemoved(eq) || arena.isEqInitial(eq) || arena.getEqKind(eq) !== EqKind.Simple) continue;
          const l = arena.getEqLhs(eq);
          const r = arena.getEqRhs(eq);
          if (l < 0 || r < 0) continue;
          let tgtNid = -1;
          let rhsExpr = -1;
          if (arena.getExprKind(l) === ExprKind.Name) {
            tgtNid = arena.getExprData1(l);
            rhsExpr = r;
          } else if (arena.getExprKind(r) === ExprKind.Name) {
            tgtNid = arena.getExprData1(r);
            rhsExpr = l;
          }
          if (tgtNid < 0) continue;
          const tv = arena.lookupVariable(tgtNid);
          if (tv < 0 || knownVars.has(tv) || activeStates.has(tv) || arena.isVarFixed(tv)) continue;
          const val = evalProbeExpr(rhsExpr, env);
          if (Number.isFinite(val)) env.set(arena.getVarName(tv), val);
        }
      }
      cachedBaseProbeEnv = env;
      cachedEnvVarCount = arena.varCount;
      cachedEnvEqCount = arena.eqCount;
    } else if (arena.varCount > cachedEnvVarCount || arena.eqCount > cachedEnvEqCount) {
      for (let v = cachedEnvVarCount; v < arena.varCount; v++) {
        if (arena.isVarRemoved(v)) continue;
        const n = arena.getVarName(v);
        if (!cachedBaseProbeEnv.has(n)) {
          const sv = arena.getVarStartValue(v);
          cachedBaseProbeEnv.set(n, Number.isFinite(sv) ? sv : 0.0);
        }
      }
      for (let eq = cachedEnvEqCount; eq < arena.eqCount; eq++) {
        if (arena.isEqRemoved(eq) || arena.isEqInitial(eq) || arena.getEqKind(eq) !== EqKind.Simple) continue;
        const l = arena.getEqLhs(eq);
        const r = arena.getEqRhs(eq);
        if (l < 0 || r < 0) continue;
        let tgtNid = -1;
        let rhsExpr = -1;
        if (arena.getExprKind(l) === ExprKind.Name) {
          tgtNid = arena.getExprData1(l);
          rhsExpr = r;
        } else if (arena.getExprKind(r) === ExprKind.Name) {
          tgtNid = arena.getExprData1(r);
          rhsExpr = l;
        }
        if (tgtNid < 0) continue;
        const tv = arena.lookupVariable(tgtNid);
        if (tv < 0 || knownVars.has(tv) || activeStates.has(tv) || arena.isVarFixed(tv)) continue;
        const val = evalProbeExpr(rhsExpr, cachedBaseProbeEnv);
        if (Number.isFinite(val)) cachedBaseProbeEnv.set(arena.getVarName(tv), val);
      }
      cachedEnvVarCount = arena.varCount;
      cachedEnvEqCount = arena.eqCount;
    }
    return new Map(cachedBaseProbeEnv);
  };
  // Multiple variables (e.g. `body.v_0` and `body.body.v_0`) may equal `der(q)`, so store a list.
  const stateNameIdToIdx = new Map<number, number>();
  for (const s of stateVars) {
    stateNameIdToIdx.set(arena.getVarNameId(s), s);
  }
  const derToStateNameIds = new Map<number, number[]>();
  const derToPreferredVelNameIds = new Map<number, number[]>();
  const preferredVelVars = new Set<number>();
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i) || arena.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(i);
    const rhs = arena.getEqRhs(i);
    let derSide = -1;
    let valSide = -1;
    if (arena.getExprKind(lhs) === ExprKind.Der && arena.getExprKind(rhs) === ExprKind.Name) {
      derSide = lhs;
      valSide = rhs;
    } else if (arena.getExprKind(rhs) === ExprKind.Der && arena.getExprKind(lhs) === ExprKind.Name) {
      derSide = rhs;
      valSide = lhs;
    }
    if (derSide < 0 || valSide < 0) continue;
    const inner = arena.getExprData1(derSide);
    if (inner < 0 || arena.getExprKind(inner) !== ExprKind.Name) continue;
    const qNameId = arena.getExprData1(inner);
    const qIdx = stateNameIdToIdx.get(qNameId);
    const vNameId = arena.getExprData1(valSide);
    const vIdx = arena.lookupVariable(vNameId);
    if (qIdx !== undefined && vIdx >= 0 && vIdx !== qIdx && !arena.isVarRemoved(vIdx)) {
      if (stateVars.has(vIdx)) {
        let list = derToStateNameIds.get(qNameId);
        if (!list) {
          list = [];
          derToStateNameIds.set(qNameId, list);
        }
        if (!list.includes(vNameId)) list.push(vNameId);
      } else if (
        arena.getVarVariability(vIdx) === Variability.Continuous &&
        getStateDummyPriorityScore(arena, vIdx, parameters) < -5000
      ) {
        let pList = derToPreferredVelNameIds.get(qNameId);
        if (!pList) {
          pList = [];
          derToPreferredVelNameIds.set(qNameId, pList);
        }
        if (!pList.includes(vNameId)) pList.push(vNameId);
        preferredVelVars.add(vIdx);
      }
    }
  }

  // Collect non-state continuous variables whose unique active equation is literally `v = 0.0`
  // for `timeVaryingNameIds`, and separately collect evaluated constant continuous variables
  // (e.g., `world.frame_b.R.T[1,1] = 1.0`, or `(1 - e[3]^2)*cos(phi) + e[3]^2`) for `0 * der(x)`
  // edge pruning in `collectActiveDeps` / `finalizeDiffExpr` without suppressing `der(v)` in `eq: v = expr`.
  const zeroLitNameIds = new Set<number>();
  const constContValues = new Map<number, number>();
  const constContLhsAssigned = new Set<number>();
  const varsWithExistingDer = new Set<number>();
  {
    const derScan = (eid: number, seen = new Set<number>()): void => {
      if (eid < 0 || seen.has(eid)) return;
      seen.add(eid);
      const k = arena.getExprKind(eid);
      if (k === ExprKind.Der) {
        const inner = arena.getExprData1(eid);
        if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
          varsWithExistingDer.add(arena.getExprData1(inner));
        }
        return;
      }
      if (k === ExprKind.Binary) {
        derScan(arena.getExprLeft(eid), seen);
        derScan(arena.getExprRight(eid), seen);
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        derScan(arena.getExprLeft(eid), seen);
      } else if (k === ExprKind.IfElse) {
        derScan(arena.getExprData1(eid), seen);
        derScan(arena.getExprLeft(eid), seen);
        derScan(arena.getExprRight(eid), seen);
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(eid);
        for (let a = 0; a < argc; a++) derScan(arena.getExprLeft(eid + a), seen);
      }
    };
    const seenDerScan = new Set<number>();
    for (let i = 0; i < arena.eqCount; i++) {
      if (arena.isEqRemoved(i) || arena.isEqInitial(i) || arena.getEqKind(i) !== EqKind.Simple) continue;
      derScan(arena.getEqLhs(i), seenDerScan);
      derScan(arena.getEqRhs(i), seenDerScan);
    }
  }
  let constExprCache = new Map<number, number | null>();
  const evalConstVal = (exprId: number, visiting = new Set<number>()): number | null => {
    if (exprId < 0) return null;
    const cached = constExprCache.get(exprId);
    if (cached !== undefined) return cached;
    let res: number | null = null;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.RealLiteral) {
      res = arena.getExprRealValue(exprId);
    } else if (k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral || k === ExprKind.EnumLiteral) {
      res = arena.getExprData1(exprId);
    } else if (k === ExprKind.Negate) {
      const inner = evalConstVal(arena.getExprLeft(exprId), visiting);
      res = inner !== null ? -inner : null;
    } else if (k === ExprKind.Unary) {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const inner = evalConstVal(arena.getExprLeft(exprId), visiting);
      if (inner !== null) {
        if (op === UnaryOp.Negate) res = -inner;
        else if (op === UnaryOp.Not) res = inner === 0 ? 1 : 0;
      }
    } else if (k === ExprKind.Name) {
      const nameId = arena.getExprData1(exprId);
      if (constContValues.has(nameId)) {
        res = constContValues.get(nameId)!;
      } else {
        const vIdx = arena.lookupVariable(nameId);
        if (vIdx >= 0 && !visiting.has(vIdx)) {
          const vb = arena.getVarVariability(vIdx);
          if (vb === Variability.Constant || vb === Variability.Parameter) {
            const nm = arena.getVarName(vIdx);
            if (parameters?.has(nm)) {
              const pv = parameters.get(nm)!;
              if (Number.isFinite(pv)) res = pv;
            } else {
              const be = arena.getVarExpression(vIdx);
              if (be !== undefined && be >= 0) {
                visiting.add(vIdx);
                res = evalConstVal(be, visiting);
                visiting.delete(vIdx);
              }
              if (res === null && vb === Variability.Constant) {
                const sv = arena.getVarStartValue(vIdx);
                if (Number.isFinite(sv)) res = sv;
              }
            }
          }
        }
      }
    } else if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId) as BinOp;
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const lv = evalConstVal(l, visiting);
      const rv = evalConstVal(r, visiting);
      if (op === BinOp.Mul || op === BinOp.ElemMul) {
        if (lv === 0 || rv === 0) res = 0;
        else if (lv !== null && rv !== null) res = lv * rv;
      } else if (op === BinOp.Div || op === BinOp.ElemDiv) {
        if (lv === 0 && rv !== 0) res = 0;
        else if (lv !== null && rv !== null && rv !== 0) res = lv / rv;
      } else if (lv !== null && rv !== null) {
        if (op === BinOp.Add || op === BinOp.ElemAdd) res = lv + rv;
        else if (op === BinOp.Sub || op === BinOp.ElemSub) res = lv - rv;
        else if (op === BinOp.Pow || op === BinOp.ElemPow) res = Math.pow(lv, rv);
      }
    }
    if (res !== null && !Number.isFinite(res)) res = null;
    if (visiting.size === 0) constExprCache.set(exprId, res);
    return res;
  };
  {
    const loneCount = new Map<number, number>();
    const defExprCandidate = new Map<number, number>();
    const isLitZeroNode = (id: number): boolean =>
      id >= 0 &&
      ((arena.getExprKind(id) === ExprKind.RealLiteral && arena.getExprRealValue(id) === 0) ||
        (arena.getExprKind(id) === ExprKind.IntLiteral && arena.getExprData1(id) === 0));
    for (let i = 0; i < arena.eqCount; i++) {
      if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
      if (arena.getEqKind(i) !== EqKind.Simple) continue;
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
        const nid = arena.getExprData1(lhs);
        loneCount.set(nid, (loneCount.get(nid) ?? 0) + 1);
        defExprCandidate.set(nid, rhs);
        constContLhsAssigned.add(nid);
      }
      if (rhs >= 0 && arena.getExprKind(rhs) === ExprKind.Name) {
        const nid = arena.getExprData1(rhs);
        loneCount.set(nid, (loneCount.get(nid) ?? 0) + 1);
        defExprCandidate.set(nid, lhs);
      }
    }
    for (const [nid, exprId] of defExprCandidate) {
      if (loneCount.get(nid) !== 1) continue;
      const vi = arena.lookupVariable(nid);
      if (vi < 0 || stateVars.has(vi) || arena.getVarVariability(vi) !== Variability.Continuous) continue;
      if (isLitZeroNode(exprId)) zeroLitNameIds.add(nid);
    }
    for (let pass = 0; pass < 4; pass++) {
      let added = false;
      constExprCache = new Map<number, number | null>();
      for (const [nid, exprId] of defExprCandidate) {
        if (constContValues.has(nid) || loneCount.get(nid) !== 1) continue;
        const vi = arena.lookupVariable(nid);
        if (vi < 0 || stateVars.has(vi) || arena.getVarVariability(vi) !== Variability.Continuous) continue;
        const val = evalConstVal(exprId);
        if (val !== null) {
          constContValues.set(nid, val);
          added = true;
        }
      }
      if (!added) break;
    }
    constExprCache = new Map<number, number | null>();
  }

  // Check whether an expression is identically zero (literal 0 or parameter/constant expression equal to 0)
  // matching `isZeroExpr` in `@modelscript/runtime/analysis/wasm_blt.ts`, so `0 * der(x)` is pruned
  // before `buildInitBLT` sees un-differentiated `der(x)` dependencies.
  const isZeroValExpr = (exprId: number): boolean => evalConstVal(exprId) === 0;

  // Build `timeVaryingNameIds` lazily or update when flattening new `der(...)` variables
  const extraTimeVaryingNameIds = new Set<number>();

  const promotedPrefVels: Array<{ qNameId: number; vNameId: number; vIdx: number }> = [];
  const promotePreferredVelForPos = (qNameId: number, activeKnownStates: Set<number>): number => {
    const prefList = derToPreferredVelNameIds.get(qNameId);
    if (prefList) {
      for (const aliasVNameId of prefList) {
        const aliasVIdx = arena.lookupVariable(aliasVNameId);
        if (aliasVIdx >= 0 && !dummyDerivatives.has(aliasVIdx) && !knownVars.has(aliasVIdx)) {
          if (!stateVars.has(aliasVIdx)) {
            promotedPrefVels.push({ qNameId, vNameId: aliasVNameId, vIdx: aliasVIdx });
          }
          if (stateVars.has(aliasVIdx) && !activeKnownStates.has(aliasVIdx)) continue;
          return arena.addExpression(ExprKind.Name, aliasVNameId);
        }
      }
    }
    return -1;
  };

  // Flatten existing `ExprKind.Der(Name(v))` before differentiating again:
  // 1) If `v` has an active true-state velocity alias `w` (`der(v) = w` where both `v, w` remain states),
  //    substitute `Name(w)` so differentiation yields `der(w)` rather than nested `der(der(v))`.
  // 2) Otherwise promote `ExprKind.Der(Name(v))` to `ExprKind.Name("der(v)")` so differentiation
  //    yields `ExprKind.Der(ExprKind.Name("der(v)"))` (single Der wrapper) recognized by BLT.
  const flattenNonStateDerExpr = (exprId: number, activeKnownStates: Set<number>, skipAliasSub = false): number => {
    if (exprId < 0) return exprId;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Der) {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        const innerNameId = arena.getExprData1(inner);
        const innerIdx = arena.lookupVariable(innerNameId);
        if (!skipAliasSub && innerIdx >= 0 && activeKnownStates.has(innerIdx)) {
          const aliases = derToStateNameIds.get(innerNameId);
          if (aliases) {
            for (const aliasVNameId of aliases) {
              const aliasVIdx = arena.lookupVariable(aliasVNameId);
              if (aliasVIdx >= 0 && activeKnownStates.has(aliasVIdx)) {
                return arena.addExpression(ExprKind.Name, aliasVNameId);
              }
            }
          }
          const promoted = promotePreferredVelForPos(innerNameId, activeKnownStates);
          if (promoted >= 0) return promoted;
        }
        const innerName = arena.interner.resolve(innerNameId) ?? "";
        if (innerName) {
          const derName = `der(${innerName})`;
          if (arena.getVarIdxByName(derName) < 0) {
            arena.addVariable(derName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          }
          extraTimeVaryingNameIds.add(arena.interner.intern(derName));
          return arena.addNameExpr(derName);
        }
      }
      return exprId;
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId) as BinOp;
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      if ((op === BinOp.Mul || op === BinOp.ElemMul) && (isZeroValExpr(l) || isZeroValExpr(r))) {
        return arena.addRealLiteral(0.0);
      }
      const nl = flattenNonStateDerExpr(l, activeKnownStates);
      const nr = flattenNonStateDerExpr(r, activeKnownStates);
      return nl !== l || nr !== r ? arena.addBinaryExpr(op, nl, nr) : exprId;
    }
    if (k === ExprKind.Negate) {
      const l = arena.getExprLeft(exprId);
      const nl = flattenNonStateDerExpr(l, activeKnownStates);
      return nl !== l ? arena.addNegateExpr(nl) : exprId;
    }
    if (k === ExprKind.Unary) {
      const l = arena.getExprLeft(exprId);
      const nl = flattenNonStateDerExpr(l, activeKnownStates);
      return nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
    }
    if (k === ExprKind.IfElse) {
      const c = arena.getExprData1(exprId);
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nc = flattenNonStateDerExpr(c, activeKnownStates);
      const nl = flattenNonStateDerExpr(l, activeKnownStates);
      const nr = flattenNonStateDerExpr(r, activeKnownStates);
      return nc !== c || nl !== l || nr !== r ? arena.addIfElseExpr(nc, nl, nr) : exprId;
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      if (argc <= 0) return exprId;
      const fnNameId = arena.getExprData1(exprId);
      const args: number[] = [];
      let changed = false;
      for (let a = 0; a < argc; a++) {
        const orig = arena.getExprLeft(exprId + a);
        const next = flattenNonStateDerExpr(orig, activeKnownStates);
        if (next !== orig) changed = true;
        args.push(next);
      }
      return changed ? arena.addCallExpr(fnNameId, args) : exprId;
    }
    return exprId;
  };

  // Post-process differentiated expressions:
  // 1) Prune `0 * expr` (including known-zero parameters) so `der(x)` nodes multiplied by zero do not leak into `buildInitBLT`.
  // 2) Replace `der(q)` -> `v` when both `q` and `v` remain true differential states.
  // 3) Materialize continuous variables `"der(alg)"` in the arena for any newly created `der(...)`.
  const isLiteralZero = (eid: number): boolean =>
    eid >= 0 &&
    ((arena.getExprKind(eid) === ExprKind.RealLiteral && arena.getExprRealValue(eid) === 0) ||
      (arena.getExprKind(eid) === ExprKind.IntLiteral && arena.getExprData1(eid) === 0));

  const finalizeDiffExpr = (exprId: number, activeKnownStates: Set<number>): number => {
    if (exprId < 0) return exprId;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Der) {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
        const innerNameId = arena.getExprData1(inner);
        const innerIdx = arena.lookupVariable(innerNameId);
        if (innerIdx >= 0 && activeKnownStates.has(innerIdx)) {
          const aliases = derToStateNameIds.get(innerNameId);
          if (aliases) {
            for (const aliasVNameId of aliases) {
              const aliasVIdx = arena.lookupVariable(aliasVNameId);
              if (aliasVIdx >= 0 && activeKnownStates.has(aliasVIdx)) {
                return arena.addExpression(ExprKind.Name, aliasVNameId);
              }
            }
          }
          const promoted = promotePreferredVelForPos(innerNameId, activeKnownStates);
          if (promoted >= 0) return promoted;
        }
        const innerName = arena.interner.resolve(innerNameId) ?? "";
        if (innerName) {
          const derName = `der(${innerName})`;
          if (arena.getVarIdxByName(derName) < 0) {
            arena.addVariable(derName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          }
        }
      }
      return exprId;
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId) as BinOp;
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      if ((op === BinOp.Mul || op === BinOp.ElemMul) && (isZeroValExpr(l) || isZeroValExpr(r))) {
        return arena.addRealLiteral(0.0);
      }
      const nl = finalizeDiffExpr(l, activeKnownStates);
      if ((op === BinOp.Mul || op === BinOp.ElemMul || op === BinOp.Div || op === BinOp.ElemDiv) && isZeroValExpr(nl)) {
        return arena.addRealLiteral(0.0);
      }
      const nr = finalizeDiffExpr(r, activeKnownStates);
      if ((op === BinOp.Mul || op === BinOp.ElemMul) && isZeroValExpr(nr)) {
        return arena.addRealLiteral(0.0);
      }
      if (op === BinOp.Add || op === BinOp.ElemAdd) {
        if (isLiteralZero(nl)) return nr;
        if (isLiteralZero(nr)) return nl;
      } else if (op === BinOp.Sub || op === BinOp.ElemSub) {
        if (isLiteralZero(nr)) return nl;
        if (isLiteralZero(nl)) return arena.addNegateExpr(nr);
      }
      return nl !== l || nr !== r ? arena.addBinaryExpr(op, nl, nr) : exprId;
    }
    if (k === ExprKind.Negate) {
      const l = arena.getExprLeft(exprId);
      const nl = finalizeDiffExpr(l, activeKnownStates);
      if (isLiteralZero(nl)) return arena.addRealLiteral(0.0);
      return nl !== l ? arena.addNegateExpr(nl) : exprId;
    }
    if (k === ExprKind.Unary) {
      const l = arena.getExprLeft(exprId);
      const nl = finalizeDiffExpr(l, activeKnownStates);
      return nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
    }
    if (k === ExprKind.IfElse) {
      const c = arena.getExprData1(exprId);
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nc = finalizeDiffExpr(c, activeKnownStates);
      const nl = finalizeDiffExpr(l, activeKnownStates);
      const nr = finalizeDiffExpr(r, activeKnownStates);
      return nc !== c || nl !== l || nr !== r ? arena.addIfElseExpr(nc, nl, nr) : exprId;
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      if (argc <= 0) return exprId;
      const fnNameId = arena.getExprData1(exprId);
      const args: number[] = [];
      let changed = false;
      for (let a = 0; a < argc; a++) {
        const orig = arena.getExprLeft(exprId + a);
        const next = finalizeDiffExpr(orig, activeKnownStates);
        if (next !== orig) changed = true;
        args.push(next);
      }
      return changed ? arena.addCallExpr(fnNameId, args) : exprId;
    }
    return exprId;
  };

  const priorityCache = new Map<number, number>();
  const getPriority = (s: number): number => {
    let p = priorityCache.get(s);
    if (p === undefined) {
      p = getStateDummyPriorityScore(arena, s, parameters);
      priorityCache.set(s, p);
    }
    return p;
  };

  const diffedEqMap = new Map<number, number>();
  if (initialStateSelectionMap) {
    for (const eq of initialStateSelectionMap.keys()) {
      diffedEqMap.set(eq, -1);
    }
  }
  const unrepairableEqs = new Set<number>();
  const maxDemotions = Math.max(16, stateVars.size * 3);
  const cachedEqDeps = new Map<number, { allVars: number[]; bareVars: number[]; hasDer: boolean }>();
  let lastScannedVarCount = arena.varCount;

  for (let iter = 0; iter < maxDemotions; iter++) {
    const newVarsAdded = arena.varCount !== lastScannedVarCount;
    lastScannedVarCount = arena.varCount;
    const knownStates = new Set<number>();
    for (const s of stateVars) {
      if (!dummyDerivatives.has(s)) knownStates.add(s);
    }

    const unknownVarSet = new Set<number>();
    for (let v = 0; v < arena.varCount; v++) {
      if (arena.isVarRemoved(v) || knownVars.has(v) || knownStates.has(v)) continue;
      const nid = arena.getVarNameId(v);
      if (zeroLitNameIds.has(nid) && constContLhsAssigned.has(nid) && !varsWithExistingDer.has(nid)) {
        const vName = arena.getVarName(v);
        if (/\.r_0\[\d+\]$/.test(vName) && !vName.includes("frame_resolve")) continue;
      }
      const vb = arena.getVarVariability(v);
      if (vb === Variability.Parameter || vb === Variability.Constant || vb === Variability.Discrete) continue;
      unknownVarSet.add(v);
    }

    const collectActiveDeps = (
      exprId: number,
      out: Set<number>,
      includeDerVar: boolean,
      seen: Set<number>,
      derFlag?: { hasDer: boolean },
    ): void => {
      if (exprId < 0 || seen.has(exprId)) return;
      seen.add(exprId);
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Name) {
        const nid = arena.getExprData1(exprId);
        const vIdx = arena.lookupVariable(nid);
        if (vIdx >= 0) {
          out.add(vIdx);
        } else {
          const name = arena.interner.resolve(nid);
          if (name) {
            for (let idx = 1; idx <= 1024; idx++) {
              const elemIdx = arena.getVarIdxByName(`${name}[${idx}]`);
              if (elemIdx === -1) break;
              if (!arena.isVarRemoved(elemIdx)) out.add(elemIdx);
            }
          }
        }
        return;
      }
      if (k === ExprKind.Der) {
        if (derFlag) derFlag.hasDer = true;
        if (includeDerVar) {
          const inner = arena.getExprData1(exprId);
          if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
            const innerName = arena.interner.resolve(arena.getExprData1(inner));
            if (innerName) {
              const derVarIdx = arena.getVarIdxByName(`der(${innerName})`);
              if (derVarIdx !== -1) out.add(derVarIdx);
            }
          }
        }
        return;
      }
      if (k === ExprKind.Binary) {
        const op = arena.getExprData1(exprId) as BinOp;
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        if ((op === BinOp.Mul || op === BinOp.ElemMul) && (isZeroValExpr(l) || isZeroValExpr(r))) return;
        if ((op === BinOp.Div || op === BinOp.ElemDiv) && isZeroValExpr(l)) return;
        collectActiveDeps(l, out, includeDerVar, seen, derFlag);
        collectActiveDeps(r, out, includeDerVar, seen, derFlag);
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        collectActiveDeps(arena.getExprLeft(exprId), out, includeDerVar, seen, derFlag);
      } else if (k === ExprKind.Pre) {
        collectActiveDeps(arena.getExprData1(exprId), out, includeDerVar, seen, derFlag);
      } else if (k === ExprKind.IfElse) {
        collectActiveDeps(arena.getExprData1(exprId), out, includeDerVar, seen, derFlag);
        collectActiveDeps(arena.getExprLeft(exprId), out, includeDerVar, seen, derFlag);
        collectActiveDeps(arena.getExprRight(exprId), out, includeDerVar, seen, derFlag);
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(exprId);
        const first = arena.getExprLeft(exprId);
        for (let a = 0; a < argc; a++) {
          collectActiveDeps(a === 0 ? first : arena.getExprLeft(exprId + a), out, includeDerVar, seen, derFlag);
        }
      } else if (k === ExprKind.Subscript) {
        collectActiveDeps(arena.getExprData1(exprId), out, includeDerVar, seen, derFlag);
        const subCount = Math.max(1, arena.getExprRight(exprId));
        const firstSub = arena.getExprLeft(exprId);
        for (let a = 0; a < subCount; a++) {
          const subExpr = a === 0 ? firstSub : arena.getExprLeft(exprId + a);
          if (subExpr >= 0 && subExpr !== 0xffffffff) collectActiveDeps(subExpr, out, includeDerVar, seen, derFlag);
        }
      } else if (k === ExprKind.ArrayCtor) {
        const count = arena.getExprData1(exprId);
        const firstElem = arena.getExprLeft(exprId);
        for (let a = 0; a < count; a++) {
          const elem = a === 0 ? firstElem : arena.getExprLeft(exprId + a);
          if (elem >= 0) collectActiveDeps(elem, out, includeDerVar, seen, derFlag);
        }
      }
    };

    const activeEqs: number[] = [];
    const unknownAdj = new Map<number, number[]>();
    const bareStateAdj = new Map<number, number[]>();
    const tmpDeps = new Set<number>();
    const tmpSeen = new Set<number>();

    for (let i = 0; i < arena.eqCount; i++) {
      if (arena.isEqRemoved(i) || arena.isEqInitial(i) || arena.getEqKind(i) !== EqKind.Simple) continue;
      let cached = cachedEqDeps.get(i);
      if (!cached || (newVarsAdded && cached.hasDer)) {
        const lhs = arena.getEqLhs(i);
        const rhs = arena.getEqRhs(i);
        if (lhs === rhs) continue;
        if (
          lhs >= 0 &&
          rhs >= 0 &&
          arena.getExprKind(lhs) === ExprKind.Name &&
          arena.getExprKind(rhs) === ExprKind.Name &&
          arena.getExprData1(lhs) === arena.getExprData1(rhs)
        ) {
          continue;
        }
        const derFlag = { hasDer: false };
        tmpDeps.clear();
        tmpSeen.clear();
        collectActiveDeps(lhs, tmpDeps, true, tmpSeen, derFlag);
        collectActiveDeps(rhs, tmpDeps, true, tmpSeen, derFlag);
        const allVars = Array.from(tmpDeps);

        tmpDeps.clear();
        tmpSeen.clear();
        collectActiveDeps(lhs, tmpDeps, false, tmpSeen);
        collectActiveDeps(rhs, tmpDeps, false, tmpSeen);
        const bareVars = Array.from(tmpDeps);

        cached = { allVars, bareVars, hasDer: derFlag.hasDer };
        cachedEqDeps.set(i, cached);
      }

      const uList: number[] = [];
      for (const v of cached.allVars) {
        if (unknownVarSet.has(v)) uList.push(v);
      }
      const sList: number[] = [];
      for (const v of cached.bareVars) {
        if (knownStates.has(v)) sList.push(v);
      }

      if (uList.length === 0 && sList.length === 0) continue;
      activeEqs.push(i);
      unknownAdj.set(i, uList);
      bareStateAdj.set(i, sList);
    }

    // Maximum bipartite matching on (activeEqs, unknownVars) using greedy pre-match + Kuhn augmenting paths
    const eqToVar = new Map<number, number>();
    const varToEq = new Map<number, number>();
    for (const eq of activeEqs) {
      const adj = unknownAdj.get(eq)!;
      for (const u of adj) {
        if (!varToEq.has(u)) {
          eqToVar.set(eq, u);
          varToEq.set(u, eq);
          break;
        }
      }
    }

    const visitedVarsStamp = new Map<number, number>();
    let stamp = 0;
    const tryAugment = (eq: number): boolean => {
      for (const u of unknownAdj.get(eq) ?? []) {
        if (visitedVarsStamp.get(u) === stamp) continue;
        visitedVarsStamp.set(u, stamp);
        const owner = varToEq.get(u);
        if (owner === undefined || tryAugment(owner)) {
          eqToVar.set(eq, u);
          varToEq.set(u, eq);
          return true;
        }
      }
      return false;
    };

    const unmatched: number[] = [];
    for (const eq of activeEqs) {
      if (eqToVar.has(eq)) continue;
      stamp++;
      if (!tryAugment(eq) && !unrepairableEqs.has(eq)) {
        unmatched.push(eq);
      }
    }

    if (unmatched.length === 0) {
      break; // Structural Index = 1 achieved!
    }

    // Extract minimal alternating tree for the first repairable unmatched equation
    let repairedAny = false;
    for (const e0 of unmatched) {
      const mssEqs: number[] = [e0];
      const mssEqSet = new Set<number>([e0]);
      const mssVarSet = new Set<number>();
      for (let q = 0; q < mssEqs.length; q++) {
        const eq = mssEqs[q]!;
        for (const u of unknownAdj.get(eq) ?? []) {
          if (mssVarSet.has(u)) continue;
          mssVarSet.add(u);
          const owner = varToEq.get(u);
          if (owner !== undefined && !mssEqSet.has(owner)) {
            mssEqSet.add(owner);
            mssEqs.push(owner);
          }
        }
      }

      // Identify position-level states whose `der(s)` already appears as an unknown in `mssEqs`,
      // and velocity-level states whose coupled position `q` (`der(q) = s`) is already dummy.
      const derInMssVars = new Set<number>();
      for (const eq of mssEqs) {
        for (const u of unknownAdj.get(eq) ?? []) {
          const uName = arena.getVarName(u);
          if (uName.startsWith("der(") && uName.endsWith(")")) {
            const innerIdx = arena.getVarIdxByName(uName.slice(4, -1));
            if (innerIdx >= 0) derInMssVars.add(innerIdx);
          }
        }
      }
      const dummyBackedVelVars = new Set<number>();
      for (const [qNameId, vList] of derToStateNameIds) {
        const qIdx = stateNameIdToIdx.get(qNameId);
        if (qIdx !== undefined && dummyDerivatives.has(qIdx)) {
          for (const vNameId of vList) {
            const vIdx = arena.lookupVariable(vNameId);
            if (vIdx >= 0 && knownStates.has(vIdx)) dummyBackedVelVars.add(vIdx);
          }
        }
      }

      // Choose the best bare state in mssEqs to demote into dummyDerivatives
      const candidates = new Map<number, number>();
      let topBaseScore = -Infinity;
      for (const eq of mssEqs) {
        for (const s of bareStateAdj.get(eq) ?? []) {
          if (!knownStates.has(s) || dummyDerivatives.has(s) || candidates.has(s)) continue;
          let sc = getPriority(s);
          if (derInMssVars.has(s)) sc -= 100000;
          if (dummyBackedVelVars.has(s)) sc += 50000;
          candidates.set(s, sc);
          if (sc > topBaseScore) topBaseScore = sc;
        }
      }

      let chosenState = -1;
      let bestScore = -Infinity;
      const topCands = Array.from(candidates.entries())
        .filter(([, sc]) => sc >= topBaseScore - 100)
        .map(([s]) => s);
      const nonSingularCands = new Set<number>();
      if (topCands.length > 1) {
        const probeEnv = buildProbeEnv(knownStates);
        const m = mssEqs.length;
        const evalMssEq = (r: number, env: Map<string, number>): number => {
          const eq = mssEqs[r]!;
          const lv = evalProbeExpr(arena.getEqLhs(eq), env);
          const rv = evalProbeExpr(arena.getEqRhs(eq), env);
          return Number.isFinite(lv) && Number.isFinite(rv) ? lv - rv : Number.NaN;
        };
        const baseRes = Array.from({ length: m }, (_, r) => evalMssEq(r, probeEnv));
        const baseVarCols: number[][] = [];
        const matchedUList = Array.from(mssVarSet);
        const uToRows = new Map<number, number[]>();
        for (let r = 0; r < m; r++) {
          for (const u of unknownAdj.get(mssEqs[r]!) ?? []) {
            if (!mssVarSet.has(u)) continue;
            let list = uToRows.get(u);
            if (!list) {
              list = [];
              uToRows.set(u, list);
            }
            list.push(r);
          }
        }
        for (const u of matchedUList) {
          const col = new Array<number>(m).fill(0);
          const uName = arena.getVarName(u);
          const u0 = probeEnv.get(uName) ?? 0.0;
          const delta = 1e-6 * Math.max(1.0, Math.abs(u0));
          probeEnv.set(uName, u0 + delta);
          for (const r of uToRows.get(u) ?? []) {
            const val = evalMssEq(r, probeEnv);
            const deriv = Number.isFinite(val) && Number.isFinite(baseRes[r]!) ? (val - baseRes[r]!) / delta : 0;
            col[r] = deriv;
          }
          probeEnv.set(uName, u0);
          baseVarCols.push(col);
        }

        const candCols = new Map<number, number[]>();
        for (const s of topCands) {
          const col = new Array<number>(m).fill(0);
          const sName = arena.getVarName(s);
          const s0 = probeEnv.get(sName) ?? 0.0;
          const delta = 1e-6 * Math.max(1.0, Math.abs(s0));
          probeEnv.set(sName, s0 + delta);
          for (let r = 0; r < m; r++) {
            if (!(bareStateAdj.get(mssEqs[r]!) ?? []).includes(s)) continue;
            const val = evalMssEq(r, probeEnv);
            const deriv = Number.isFinite(val) && Number.isFinite(baseRes[r]!) ? (val - baseRes[r]!) / delta : 0;
            col[r] = deriv;
          }
          probeEnv.set(sName, s0);
          candCols.set(s, col);
        }

        const rowScale = new Array<number>(m).fill(0);
        for (const col of baseVarCols) {
          for (let r = 0; r < m; r++) {
            const a = Math.abs(col[r]!);
            if (a > rowScale[r]!) rowScale[r] = a;
          }
        }
        for (const col of candCols.values()) {
          for (let r = 0; r < m; r++) {
            const a = Math.abs(col[r]!);
            if (a > rowScale[r]!) rowScale[r] = a;
          }
        }
        for (let r = 0; r < m; r++) {
          rowScale[r] = rowScale[r]! > 1e-12 ? 1 / rowScale[r]! : 1;
        }

        // Orthonormalize the (m - 1) columns of J_base via modified Gram-Schmidt
        const qCols: number[][] = [];
        for (const rawCol of baseVarCols) {
          const v = rawCol.map((x, r) => x * rowScale[r]!);
          for (const qk of qCols) {
            let dot = 0;
            for (let r = 0; r < m; r++) dot += qk[r]! * v[r]!;
            for (let r = 0; r < m; r++) v[r] = v[r]! - dot * qk[r]!;
          }
          const norm = Math.hypot(...v);
          if (norm > 1e-10) {
            for (let r = 0; r < m; r++) v[r] = v[r]! / norm;
            qCols.push(v);
          }
        }

        // A candidate s restores full rank iff its residual orthogonal to span(J_base) is non-zero
        let bestOrthoRatio = 0;
        const candOrtho = new Map<number, number>();
        for (const [s, rawCol] of candCols) {
          const v = rawCol.map((x, r) => x * rowScale[r]!);
          const colNorm = Math.hypot(...v);
          if (colNorm <= 1e-12) continue;
          for (const qk of qCols) {
            let dot = 0;
            for (let r = 0; r < m; r++) dot += qk[r]! * v[r]!;
            for (let r = 0; r < m; r++) v[r] = v[r]! - dot * qk[r]!;
          }
          const ratio = Math.hypot(...v) / colNorm;
          candOrtho.set(s, ratio);
          if (ratio > bestOrthoRatio) bestOrthoRatio = ratio;
        }
        if (bestOrthoRatio > 1e-4) {
          for (const [s, ratio] of candOrtho) {
            if (ratio >= Math.min(1e-2, bestOrthoRatio * 0.1)) {
              nonSingularCands.add(s);
            }
          }
        }
      }

      for (const [s, sc] of candidates) {
        let totalSc = sc;
        if (nonSingularCands.has(s)) {
          totalSc += 100;
        }
        if (totalSc > bestScore) {
          bestScore = totalSc;
          chosenState = s;
        }
      }

      if (chosenState < 0) {
        unrepairableEqs.add(e0);
        continue;
      }

      dummyDerivatives.add(chosenState);
      const mapKeyEq = !stateSelectionMap.has(e0) ? e0 : (mssEqs.find((eq) => !stateSelectionMap.has(eq)) ?? e0);
      stateSelectionMap.set(mapKeyEq, chosenState);

      // Build time-varying NameId set for differentiation (all non-parameter/constant/discrete/zero-const vars)
      const timeVaryingNameIds = new Set<number>();
      for (let v = 0; v < arena.varCount; v++) {
        if (arena.isVarRemoved(v) || knownVars.has(v)) continue;
        const vb = arena.getVarVariability(v);
        if (vb === Variability.Parameter || vb === Variability.Constant || vb === Variability.Discrete) continue;
        const nid = arena.getVarNameId(v);
        if (zeroLitNameIds.has(nid) || (constContValues.has(nid) && !varsWithExistingDer.has(nid))) continue;
        timeVaryingNameIds.add(nid);
      }

      const nextKnownStates = new Set(knownStates);
      nextKnownStates.delete(chosenState);

      const hasIfElseInExpr = (id: number): boolean => {
        if (id < 0) return false;
        const k = arena.getExprKind(id);
        if (k === ExprKind.IfElse) return true;
        if (k === ExprKind.Binary)
          return hasIfElseInExpr(arena.getExprLeft(id)) || hasIfElseInExpr(arena.getExprRight(id));
        if (k === ExprKind.Negate || k === ExprKind.Unary) return hasIfElseInExpr(arena.getExprLeft(id));
        if (k === ExprKind.Call) {
          const argc = arena.getExprRight(id);
          for (let a = 0; a < argc; a++) {
            if (hasIfElseInExpr(arena.getExprLeft(id + a))) return true;
          }
        }
        return false;
      };
      const diffPreservingIfCond = (id: number): number => {
        if (id < 0 || !hasIfElseInExpr(id)) {
          return differentiateArenaExpression(arena, id, timeVaryingNameIds);
        }
        const k = arena.getExprKind(id);
        if (k === ExprKind.IfElse) {
          const cond = arena.getExprData1(id);
          const tBr = diffPreservingIfCond(arena.getExprLeft(id));
          const fBr = diffPreservingIfCond(arena.getExprRight(id));
          return arena.addIfElseExpr(cond, tBr, fBr);
        }
        if (k === ExprKind.Negate) {
          return arena.addNegateExpr(diffPreservingIfCond(arena.getExprLeft(id)));
        }
        if (k === ExprKind.Unary) {
          const uop = arena.getExprData1(id);
          if (uop === UnaryOp.Negate) return arena.addNegateExpr(diffPreservingIfCond(arena.getExprLeft(id)));
          return differentiateArenaExpression(arena, id, timeVaryingNameIds);
        }
        if (k === ExprKind.Binary) {
          const op = arena.getExprData1(id) as BinOp;
          const l = arena.getExprLeft(id);
          const r = arena.getExprRight(id);
          if (op === BinOp.Add || op === BinOp.ElemAdd || op === BinOp.Sub || op === BinOp.ElemSub) {
            return arena.addBinaryExpr(op, diffPreservingIfCond(l), diffPreservingIfCond(r));
          }
          if (op === BinOp.Mul || op === BinOp.ElemMul) {
            const dl = diffPreservingIfCond(l);
            const dr = diffPreservingIfCond(r);
            return arena.addBinaryExpr(
              BinOp.Add,
              arena.addBinaryExpr(BinOp.Mul, l, dr),
              arena.addBinaryExpr(BinOp.Mul, dl, r),
            );
          }
          if (op === BinOp.Div || op === BinOp.ElemDiv) {
            const dl = diffPreservingIfCond(l);
            const dr = diffPreservingIfCond(r);
            return arena.addBinaryExpr(
              BinOp.Div,
              arena.addBinaryExpr(
                BinOp.Sub,
                arena.addBinaryExpr(BinOp.Mul, dl, r),
                arena.addBinaryExpr(BinOp.Mul, l, dr),
              ),
              arena.addBinaryExpr(BinOp.Mul, r, r),
            );
          }
        }
        if (k === ExprKind.Call) {
          const fnName = arena.interner.resolve(arena.getExprData1(id)) ?? "";
          const argc = arena.getExprRight(id);
          if (fnName === "smooth" && argc >= 2) {
            return diffPreservingIfCond(arena.getExprLeft(id + 1));
          }
          if ((fnName === "smooth" || fnName === "noEvent") && argc >= 1) {
            return diffPreservingIfCond(arena.getExprLeft(id));
          }
        }
        return differentiateArenaExpression(arena, id, timeVaryingNameIds);
      };

      for (const eq of mssEqs) {
        if (diffedEqMap.has(eq)) continue;
        const eqLhsOrig = arena.getEqLhs(eq);
        const eqRhsOrig = arena.getEqRhs(eq);
        const isKinematicDefEq =
          (eqLhsOrig >= 0 &&
            arena.getExprKind(eqLhsOrig) === ExprKind.Name &&
            eqRhsOrig >= 0 &&
            arena.getExprKind(eqRhsOrig) === ExprKind.Der) ||
          (eqRhsOrig >= 0 &&
            arena.getExprKind(eqRhsOrig) === ExprKind.Name &&
            eqLhsOrig >= 0 &&
            arena.getExprKind(eqLhsOrig) === ExprKind.Der);
        const rawLhs = flattenNonStateDerExpr(eqLhsOrig, nextKnownStates, isKinematicDefEq);
        const rawRhs = flattenNonStateDerExpr(eqRhsOrig, nextKnownStates, isKinematicDefEq);
        for (const id of extraTimeVaryingNameIds) timeVaryingNameIds.add(id);
        const dLhs = simplifyArenaExpression(arena, diffPreservingIfCond(rawLhs));
        const dRhs = simplifyArenaExpression(arena, diffPreservingIfCond(rawRhs));
        const finalLhs = finalizeDiffExpr(dLhs, nextKnownStates);
        const finalRhs = finalizeDiffExpr(dRhs, nextKnownStates);
        const exprsStructurallyEqual = (a: number, b: number): boolean => {
          if (a === b) return true;
          if (a < 0 || b < 0) return false;
          const ka = arena.getExprKind(a);
          const kb = arena.getExprKind(b);
          if (ka !== kb) return false;
          if (ka === ExprKind.Der) {
            return exprsStructurallyEqual(arena.getExprData1(a), arena.getExprData1(b));
          }
          if (
            ka === ExprKind.Name ||
            ka === ExprKind.IntLiteral ||
            ka === ExprKind.BoolLiteral ||
            ka === ExprKind.EnumLiteral
          ) {
            return arena.getExprData1(a) === arena.getExprData1(b);
          }
          if (ka === ExprKind.RealLiteral) {
            return arena.getExprRealValue(a) === arena.getExprRealValue(b);
          }
          if (ka === ExprKind.Negate) {
            return exprsStructurallyEqual(arena.getExprLeft(a), arena.getExprLeft(b));
          }
          if (ka === ExprKind.Unary) {
            return (
              arena.getExprData1(a) === arena.getExprData1(b) &&
              exprsStructurallyEqual(arena.getExprLeft(a), arena.getExprLeft(b))
            );
          }
          if (ka === ExprKind.Binary) {
            return (
              arena.getExprData1(a) === arena.getExprData1(b) &&
              exprsStructurallyEqual(arena.getExprLeft(a), arena.getExprLeft(b)) &&
              exprsStructurallyEqual(arena.getExprRight(a), arena.getExprRight(b))
            );
          }
          return areArenaExprsEqual(arena, a, b);
        };
        if (exprsStructurallyEqual(finalLhs, finalRhs)) {
          diffedEqMap.set(eq, -1);
          continue;
        }
        const newEqIdx = arena.addEquation(EqKind.Simple, finalLhs, finalRhs);
        diffedEqMap.set(eq, newEqIdx);

        // Promote preferred velocity states (e.g. StateSelect.always `der_angles` coupled via `der(q) = v`)
        // whose `der(v)` was introduced during index reduction so they compete cleanly against `avoid` body states.
        const newDeps = new Set<number>();
        collectArenaExprDeps(arena, finalLhs, newDeps, true);
        collectArenaExprDeps(arena, finalRhs, newDeps, true);
        for (const depVar of newDeps) {
          if (
            !knownVars.has(depVar) &&
            !stateVars.has(depVar) &&
            !dummyDerivatives.has(depVar) &&
            preferredVelVars.has(depVar)
          ) {
            const dName = `der(${arena.getVarName(depVar)})`;
            let dVarIdx = arena.getVarIdxByName(dName);
            if (dVarIdx < 0) {
              dVarIdx = arena.addVariable(dName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
            }
            stateVars.add(depVar);
            _derivativeVars.add(dVarIdx);
            stateNameIdToIdx.set(arena.getVarNameId(depVar), depVar);
          }
        }
      }

      for (const pv of promotedPrefVels) {
        if (!dummyDerivatives.has(pv.vIdx) && !knownVars.has(pv.vIdx)) {
          const dName = `der(${arena.getVarName(pv.vIdx)})`;
          let dVarIdx = arena.getVarIdxByName(dName);
          if (dVarIdx < 0) {
            dVarIdx = arena.addVariable(dName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          }
          stateVars.add(pv.vIdx);
          _derivativeVars.add(dVarIdx);
          stateNameIdToIdx.set(pv.vNameId, pv.vIdx);
          let list = derToStateNameIds.get(pv.qNameId);
          if (!list) {
            list = [];
            derToStateNameIds.set(pv.qNameId, list);
          }
          if (!list.includes(pv.vNameId)) list.push(pv.vNameId);
        }
      }
      promotedPrefVels.length = 0;

      repairedAny = true;
      break;
    }

    if (!repairedAny) {
      break;
    }
  }

  // Repair any coupled small derivative system block (e.g. `der(freeMotion.Q[1..4])`) whose
  // numerical Jacobian at t=0 is rank-deficient due to greedy elimination of coupled velocity states.
  if (dummyDerivatives.size > 0 && stateVars.size > 1 && derToStateNameIds.size > 0) {
    const activeKnownStates = new Set<number>(stateVars);
    for (const d of dummyDerivatives) activeKnownStates.delete(d);
    const rankEnv = buildProbeEnv(activeKnownStates);
    const velStateSet = new Set<number>();
    for (const vList of derToStateNameIds.values()) {
      for (const vNid of vList) {
        const vIdx = arena.lookupVariable(vNid);
        if (vIdx >= 0) velStateSet.add(vIdx);
      }
    }
    const countDerBlockDeficit = (dummies: Set<number>): { deficit: number; deficientEqs: number[] } => {
      const blt = performBltTransformationArena(arena, stateVars, dummies, knownVars);
      let deficit = 0;
      const deficientEqs: number[] = [];
      for (const b of blt.blocks) {
        const m = b.vars.length;
        if (m < 2 || m > 12 || b.eqIdxs.length !== m) continue;
        if (!b.vars.some((v) => !dummies.has(v) && arena.getVarName(v).startsWith("der("))) continue;
        const cols: number[][] = [];
        const base = b.eqIdxs.map(
          (eq) => evalProbeExpr(arena.getEqLhs(eq), rankEnv) - evalProbeExpr(arena.getEqRhs(eq), rankEnv),
        );
        if (base.some((x) => !Number.isFinite(x))) continue;
        let hasUnfinitePerturb = false;
        for (let c = 0; c < m; c++) {
          const vn = arena.getVarName(b.vars[c]!);
          const v0 = rankEnv.get(vn) ?? 0;
          const d = 1e-6 * Math.max(1, Math.abs(v0));
          rankEnv.set(vn, v0 + d);
          const col = b.eqIdxs.map((eq, r) => {
            const val = evalProbeExpr(arena.getEqLhs(eq), rankEnv) - evalProbeExpr(arena.getEqRhs(eq), rankEnv);
            if (!Number.isFinite(val)) hasUnfinitePerturb = true;
            return Number.isFinite(val) ? (val - base[r]!) / d : 0;
          });
          rankEnv.set(vn, v0);
          cols.push(col);
        }
        if (hasUnfinitePerturb) continue;
        const rowScale = new Array<number>(m).fill(0);
        for (const col of cols) {
          for (let r = 0; r < m; r++) {
            const a = Math.abs(col[r]!);
            if (a > rowScale[r]!) rowScale[r] = a;
          }
        }
        const qCols: number[][] = [];
        for (const rawCol of cols) {
          const v = rawCol.map((x, r) => x * (rowScale[r]! > 1e-12 ? 1 / rowScale[r]! : 1));
          for (const qk of qCols) {
            let dot = 0;
            for (let r = 0; r < m; r++) dot += qk[r]! * v[r]!;
            for (let r = 0; r < m; r++) v[r] = v[r]! - dot * qk[r]!;
          }
          const norm = Math.hypot(...v);
          if (norm > 1e-6) {
            for (let r = 0; r < m; r++) v[r] = v[r]! / norm;
            qCols.push(v);
          }
        }
        if (qCols.length < m) {
          deficit += m - qCols.length;
          deficientEqs.push(...b.eqIdxs);
        }
      }
      return { deficit, deficientEqs };
    };

    const initCheck = countDerBlockDeficit(dummyDerivatives);
    if (initCheck.deficit > 0) {
      let curDeficit = initCheck.deficit;
      // Find top-level component roots coupled to the rank-deficient equations via BFS
      // (avoid wasting BLT runs on independent subsystems such as `referenceSystem.*`).
      const coupledVars = new Set<number>();
      const eqQueue = [...initCheck.deficientEqs];
      const seenEqs = new Set<number>(eqQueue);
      const varToEqs = new Map<number, number[]>();
      const allNonParamVars = new Set<number>();
      for (let v = 0; v < arena.varCount; v++) {
        if (!arena.isVarRemoved(v) && !knownVars.has(v)) allNonParamVars.add(v);
      }
      for (let eq = 0; eq < arena.eqCount; eq++) {
        if (arena.isEqRemoved(eq) || arena.isEqInitial(eq)) continue;
        const deps = new Set<number>();
        collectArenaExprDeps(arena, arena.getEqLhs(eq), deps, true);
        collectArenaExprDeps(arena, arena.getEqRhs(eq), deps, true);
        for (const dv of deps) {
          if (!allNonParamVars.has(dv)) continue;
          let list = varToEqs.get(dv);
          if (!list) {
            list = [];
            varToEqs.set(dv, list);
          }
          list.push(eq);
        }
      }
      while (eqQueue.length > 0 && coupledVars.size < 400) {
        const eq = eqQueue.pop()!;
        const deps = new Set<number>();
        collectArenaExprDeps(arena, arena.getEqLhs(eq), deps, true);
        collectArenaExprDeps(arena, arena.getEqRhs(eq), deps, true);
        for (const dv of deps) {
          if (!allNonParamVars.has(dv) || coupledVars.has(dv)) continue;
          coupledVars.add(dv);
          for (const nextEq of varToEqs.get(dv) ?? []) {
            if (!seenEqs.has(nextEq)) {
              seenEqs.add(nextEq);
              eqQueue.push(nextEq);
            }
          }
        }
      }
      const activeDummies = Array.from(dummyDerivatives).filter((v) => !arena.isVarRemoved(v) && coupledVars.has(v));
      const activeStates = Array.from(stateVars).filter(
        (v) =>
          !arena.isVarRemoved(v) &&
          !dummyDerivatives.has(v) &&
          coupledVars.has(v) &&
          getStateDummyPriorityScore(arena, v, parameters) > -15000,
      );
      const swapPairs: Array<{ s: number; d: number; rankKey: number }> = [];
      for (const s of activeStates) {
        const sIsVel = velStateSet.has(s);
        const sName = arena.getVarName(s);
        const sParts = sName.split(".");
        for (const d of activeDummies) {
          if (velStateSet.has(d) !== sIsVel) continue;
          const dName = arena.getVarName(d);
          const dParts = dName.split(".");
          let shared = 0;
          while (shared < sParts.length && shared < dParts.length && sParts[shared] === dParts[shared]) shared++;
          if (shared === 0) continue;
          const prio =
            getStateDummyPriorityScore(arena, s, parameters) - getStateDummyPriorityScore(arena, d, parameters);
          // Try velocity-level swaps first since position swaps cannot alter velocity state partitions
          swapPairs.push({ s, d, rankKey: (sIsVel ? 10000000 : 0) + shared * 100000 + prio });
        }
      }
      swapPairs.sort((a, b) => b.rankKey - a.rankKey);
      let tries = 0;
      for (const { s, d } of swapPairs) {
        if (curDeficit === 0 || tries >= 12) break;
        if (dummyDerivatives.has(s) || !dummyDerivatives.has(d)) continue;
        tries++;
        dummyDerivatives.delete(d);
        dummyDerivatives.add(s);
        const nextCheck = countDerBlockDeficit(dummyDerivatives);
        if (nextCheck.deficit < curDeficit) {
          curDeficit = nextCheck.deficit;
          for (const [eq, dv] of stateSelectionMap) {
            if (dv === d) {
              stateSelectionMap.set(eq, s);
              break;
            }
          }
        } else {
          dummyDerivatives.delete(s);
          dummyDerivatives.add(d);
        }
      }
    }
  }

  return { dummyDerivatives, stateSelectionMap };
}

/**
 * Materializes explicit declaration binding expressions (`Real x = expr`) on non-parameter,
 * non-constant scalar variables into `EqKind.Simple` equations before constant folding and
 * alias elimination so merging aliased variables never drops their declaration equations.
 */
export function materializeNonParamBindingsArena(arena: DAEBuilder): void {
  const simArena = arena as SimDAEBuilder;
  let existingBindingEqs: Map<number, Set<number>> | null = null;
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const variability = arena.getVarVariability(i);
    if (variability === Variability.Parameter || variability === Variability.Constant) continue;
    if (arena.getVarShape(i).length > 0) continue;
    if (!simArena.hasExplicitVarExpression?.(i)) continue;
    const exprId =
      typeof arena.getExplicitVarExpression === "function"
        ? arena.getExplicitVarExpression(i)
        : arena.getVarExpression(i);
    if (typeof exprId !== "number" || exprId < 0) continue;

    const varNameId = arena.getVarNameId(i);
    if (arena.getExprKind(exprId) === ExprKind.Name && arena.getExprData1(exprId) === varNameId) {
      // A component modifier like `outerStatePort(localActive=localActive)` can flatten into a
      // self-binding (`comp.sub.x = comp.sub.x`). Resolve it outward to the enclosing `comp.x` / `x`.
      const varName = arena.getVarName(i);
      const parts = varName.split(".");
      let resolvedExprId = -1;
      if (parts.length >= 2) {
        const leaf = parts[parts.length - 1]!;
        for (let prefixLen = parts.length - 2; prefixLen >= 0; prefixLen--) {
          const candidateName = prefixLen > 0 ? `${parts.slice(0, prefixLen).join(".")}.${leaf}` : leaf;
          const candidateIdx = arena.getVarIdxByName(candidateName);
          if (candidateIdx >= 0 && candidateIdx !== i && !arena.isVarRemoved(candidateIdx)) {
            resolvedExprId = arena.addNameExpr(candidateName);
            break;
          }
        }
      }
      if (resolvedExprId >= 0) {
        existingBindingEqs = ensureSimpleBindingEquation(arena, existingBindingEqs, varNameId, resolvedExprId);
      }
      arena.removeVarAttr(i, "binding");
      continue;
    }
    existingBindingEqs = ensureSimpleBindingEquation(arena, existingBindingEqs, varNameId, exprId);
    arena.removeVarAttr(i, "binding");
  }
}

/**
 * Materializes single-trigger discrete `when cond then v = rhs` equations (such as StateGraph's
 * `when enableFire then t_start = time` and `when suspend then oldActive = active`) as causal
 * `single` execution blocks `v = if (cond and not pre(cond)) then rhs else pre(v)` spliced into
 * `executionBlocks` after BLT. This avoids disturbing BLT's discrete-variability handling while
 * ensuring `v` and its consumers (like `t_dummy` and `fire`) update synchronously before stale `v`
 * values can be observed during event iteration.
 */
export function materializeSynchronousWhenBindingsArena(
  arena: DAEBuilder,
  executionBlocks: ArenaExecutionBlock[],
  stateVars: Set<number>,
): void {
  const exprHasForbiddenWhenOp = (exprId: number, seen = new Set<number>()): boolean => {
    if (exprId < 0 || seen.has(exprId)) return false;
    seen.add(exprId);
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Pre || k === ExprKind.Der) return true;
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      return exprHasForbiddenWhenOp(arena.getExprLeft(exprId), seen);
    }
    if (k === ExprKind.Binary) {
      return (
        exprHasForbiddenWhenOp(arena.getExprLeft(exprId), seen) ||
        exprHasForbiddenWhenOp(arena.getExprRight(exprId), seen)
      );
    }
    if (k === ExprKind.IfElse) {
      return (
        exprHasForbiddenWhenOp(arena.getExprData1(exprId), seen) ||
        exprHasForbiddenWhenOp(arena.getExprLeft(exprId), seen) ||
        exprHasForbiddenWhenOp(arena.getExprRight(exprId), seen)
      );
    }
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(exprId));
      const base = fn.includes(".") ? fn.slice(fn.lastIndexOf(".") + 1) : fn;
      if (
        base === "sample" ||
        base === "initial" ||
        base === "terminal" ||
        base === "edge" ||
        base === "change" ||
        base === "pre" ||
        base === "reinit" ||
        base === "previous" ||
        base === "hold"
      ) {
        return true;
      }
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        if (exprHasForbiddenWhenOp(a === 0 ? firstArg : arena.getExprLeft(exprId + a), seen)) return true;
      }
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const count = arena.getExprData1(exprId);
      const redirect = arena.getExprRight(exprId);
      const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
      for (let a = 0; a < count; a++) {
        const elId = a === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(baseId + a);
        if (exprHasForbiddenWhenOp(elId, seen)) return true;
      }
    }
    return false;
  };

  const collectNonPreNameIds = (exprId: number, out: Set<number>, seen = new Set<number>()): void => {
    if (exprId < 0 || seen.has(exprId)) return;
    seen.add(exprId);
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Pre || k === ExprKind.Der) return;
    if (k === ExprKind.Name) {
      out.add(arena.getExprData1(exprId));
      return;
    }
    if (k === ExprKind.Negate || k === ExprKind.Unary) {
      collectNonPreNameIds(arena.getExprLeft(exprId), out, seen);
      return;
    }
    if (k === ExprKind.Binary) {
      collectNonPreNameIds(arena.getExprLeft(exprId), out, seen);
      collectNonPreNameIds(arena.getExprRight(exprId), out, seen);
      return;
    }
    if (k === ExprKind.IfElse) {
      collectNonPreNameIds(arena.getExprData1(exprId), out, seen);
      collectNonPreNameIds(arena.getExprLeft(exprId), out, seen);
      collectNonPreNameIds(arena.getExprRight(exprId), out, seen);
      return;
    }
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(exprId));
      if (fn === "pre") return;
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        collectNonPreNameIds(a === 0 ? firstArg : arena.getExprLeft(exprId + a), out, seen);
      }
      return;
    }
    if (k === ExprKind.ArrayCtor || k === ExprKind.Tuple) {
      const count = arena.getExprData1(exprId);
      const redirect = arena.getExprRight(exprId);
      const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
      for (let a = 0; a < count; a++) {
        collectNonPreNameIds(a === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(baseId + a), out, seen);
      }
    }
  };

  const exprMentionsNameId = (exprId: number, targetNameId: number, seen = new Set<number>()): boolean => {
    if (exprId < 0 || seen.has(exprId)) return false;
    seen.add(exprId);
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) return arena.getExprData1(exprId) === targetNameId;
    if (k === ExprKind.Negate || k === ExprKind.Unary || k === ExprKind.Pre || k === ExprKind.Der) {
      return exprMentionsNameId(arena.getExprLeft(exprId), targetNameId, seen);
    }
    if (k === ExprKind.Binary) {
      return (
        exprMentionsNameId(arena.getExprLeft(exprId), targetNameId, seen) ||
        exprMentionsNameId(arena.getExprRight(exprId), targetNameId, seen)
      );
    }
    if (k === ExprKind.IfElse) {
      return (
        exprMentionsNameId(arena.getExprData1(exprId), targetNameId, seen) ||
        exprMentionsNameId(arena.getExprLeft(exprId), targetNameId, seen) ||
        exprMentionsNameId(arena.getExprRight(exprId), targetNameId, seen)
      );
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        if (exprMentionsNameId(a === 0 ? firstArg : arena.getExprLeft(exprId + a), targetNameId, seen)) return true;
      }
    }
    return false;
  };

  const hasSimpleDefNameIds = new Set<number>();
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    if (arena.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(i);
    if (lhs >= 0 && arena.getExprKind(lhs) === ExprKind.Name) {
      hasSimpleDefNameIds.add(arena.getExprData1(lhs));
    }
  }
  for (const b of executionBlocks) {
    if (b.type === "single") hasSimpleDefNameIds.add(arena.getVarNameId(b.varIdx));
    else if (b.type === "system") for (const v of b.vars) hasSimpleDefNameIds.add(arena.getVarNameId(v));
  }

  const excludedTargets = new Set<number>();
  for (const sIdx of stateVars) {
    excludedTargets.add(arena.getVarNameId(sIdx));
  }

  const candidates = new Map<number, { targetIdx: number; condExprId: number; rhsExprId: number }>();
  const targetAssignCount = new Map<number, number>();

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.When) continue;
    const meta = arena.getWhenEquationMeta?.(eqIdx);
    if (!meta) continue;

    const recordExcludedBody = (eqs: Array<{ kind: EqKind; lhsExprId?: number; rhsExprId?: number }>) => {
      for (const bEq of eqs) {
        if (typeof bEq.lhsExprId === "number" && bEq.lhsExprId >= 0) {
          const lk = arena.getExprKind(bEq.lhsExprId);
          if (lk === ExprKind.Name) excludedTargets.add(arena.getExprData1(bEq.lhsExprId));
          else if (lk === ExprKind.Call && arena.getExprRight(bEq.lhsExprId) >= 1) {
            const first = arena.getExprLeft(bEq.lhsExprId);
            if (first >= 0 && arena.getExprKind(first) === ExprKind.Name) {
              excludedTargets.add(arena.getExprData1(first));
            }
          }
        }
      }
    };

    if ((meta.elseWhenClauses?.length ?? 0) > 0) {
      recordExcludedBody(meta.bodyEquations ?? []);
      for (const ew of meta.elseWhenClauses ?? []) recordExcludedBody(ew.bodyEquations ?? []);
      continue;
    }

    const cond = meta.conditionExprId;
    if (cond < 0) continue;
    if (arena.getExprKind(cond) === ExprKind.BoolLiteral && arena.getExprData1(cond) === 0) continue;
    const body = meta.bodyEquations ?? [];
    if (exprHasForbiddenWhenOp(cond)) {
      recordExcludedBody(body);
      continue;
    }

    for (const bEq of body) {
      if (bEq.kind !== EqKind.Simple || typeof bEq.lhsExprId !== "number" || typeof bEq.rhsExprId !== "number") {
        recordExcludedBody([bEq]);
        continue;
      }
      if (bEq.lhsExprId < 0 || arena.getExprKind(bEq.lhsExprId) !== ExprKind.Name) {
        recordExcludedBody([bEq]);
        continue;
      }
      const targetNameId = arena.getExprData1(bEq.lhsExprId);
      const count = (targetAssignCount.get(targetNameId) ?? 0) + 1;
      targetAssignCount.set(targetNameId, count);
      if (count > 1) {
        excludedTargets.add(targetNameId);
        continue;
      }
      if (hasSimpleDefNameIds.has(targetNameId) || excludedTargets.has(targetNameId)) continue;
      if (exprMentionsNameId(cond, targetNameId) || exprMentionsNameId(bEq.rhsExprId, targetNameId)) {
        excludedTargets.add(targetNameId);
        continue;
      }
      if (exprHasForbiddenWhenOp(bEq.rhsExprId)) {
        excludedTargets.add(targetNameId);
        continue;
      }
      const targetIdx = arena.lookupVariable(targetNameId);
      if (
        typeof targetIdx !== "number" ||
        targetIdx < 0 ||
        arena.isVarRemoved(targetIdx) ||
        arena.getVarShape(targetIdx).length > 0
      ) {
        excludedTargets.add(targetNameId);
        continue;
      }
      const vb = arena.getVarVariability(targetIdx);
      if (vb === Variability.Parameter || vb === Variability.Constant) {
        excludedTargets.add(targetNameId);
        continue;
      }
      candidates.set(targetNameId, { targetIdx, condExprId: cond, rhsExprId: bEq.rhsExprId });
    }
  }

  for (const [targetNameId, info] of candidates) {
    if (excludedTargets.has(targetNameId)) continue;
    if ((targetAssignCount.get(targetNameId) ?? 0) !== 1) continue;
    const targetName = arena.interner.resolve(targetNameId);
    const preCond = arena.addPreExpr(info.condExprId);
    const notPreCond = arena.addUnaryExpr(UnaryOp.Not, preCond);
    const edgeCond = arena.addBinaryExpr(BinOp.And, info.condExprId, notPreCond);
    const preTarget = arena.addPreExpr(arena.addNameExpr(targetName));
    const syncRhs = arena.addIfElseExpr(edgeCond, info.rhsExprId, preTarget);

    const depNames = new Set<number>();
    collectNonPreNameIds(info.condExprId, depNames);
    collectNonPreNameIds(info.rhsExprId, depNames);

    let insertAt = 0;
    for (let bi = 0; bi < executionBlocks.length; bi++) {
      const b = executionBlocks[bi]!;
      if (b.type === "single") {
        if (depNames.has(arena.getVarNameId(b.varIdx))) insertAt = bi + 1;
      } else if (b.type === "system") {
        for (const v of b.vars) {
          if (depNames.has(arena.getVarNameId(v))) {
            insertAt = bi + 1;
            break;
          }
        }
      }
    }

    // Collect any earlier `single` blocks that read `targetNameId` (directly or transitively)
    // and are not themselves ancestors of `depNames`, so consumers like `t_dummy = time - t_start`
    // evaluate after `t_start` updates.
    const moveNameIds = new Set<number>([targetNameId]);
    const blocksToMove: ArenaExecutionBlock[] = [];
    const remaining: ArenaExecutionBlock[] = [];
    for (let bi = 0; bi < insertAt; bi++) {
      const b = executionBlocks[bi]!;
      if (b.type === "single") {
        const bNameId = arena.getVarNameId(b.varIdx);
        if (!depNames.has(bNameId)) {
          const bDeps = new Set<number>();
          collectNonPreNameIds(b.exprId, bDeps);
          let readsMoved = false;
          for (const d of bDeps) {
            if (moveNameIds.has(d)) {
              readsMoved = true;
              break;
            }
          }
          if (readsMoved) {
            moveNameIds.add(bNameId);
            blocksToMove.push(b);
            continue;
          }
        }
      }
      remaining.push(b);
    }
    const newBlock: ArenaExecutionBlock = { type: "single", varIdx: info.targetIdx, exprId: syncRhs };
    const tail = executionBlocks.slice(insertAt);
    executionBlocks.length = 0;
    executionBlocks.push(...remaining, newBlock, ...blocksToMove, ...tail);
  }
}

/**
 * Wraps zero-crossing `eventIndicators` that only appear under Boolean `and` guards
 * (e.g. `fire = enableFire and time >= t_start + waitTime`) with `if guard then relExpr else ±1.0`.
 * This prevents disabled timers (where `enableFire == false` and `t_start == 0`) from triggering
 * spurious zero-crossings that collide with active timers at identical thresholds.
 */
export function gateGuardedEventIndicatorsArena(
  arena: DAEBuilder,
  eventIndicators: Array<{ exprId: number; direction: number }>,
  executionBlocks: ArenaExecutionBlock[],
): void {
  if (eventIndicators.length === 0) return;

  const isRelOp = (op: BinOp): boolean => op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte;

  const hasRelExpr = (id: number, seen = new Set<number>()): boolean => {
    if (id < 0 || seen.has(id)) return false;
    seen.add(id);
    const k = arena.getExprKind(id);
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(id) as BinOp;
      if (isRelOp(op) || op === BinOp.Eq || op === BinOp.Neq) return true;
      return hasRelExpr(arena.getExprLeft(id), seen) || hasRelExpr(arena.getExprRight(id), seen);
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) return hasRelExpr(arena.getExprLeft(id), seen);
    if (k === ExprKind.IfElse) {
      return (
        hasRelExpr(arena.getExprData1(id), seen) ||
        hasRelExpr(arena.getExprLeft(id), seen) ||
        hasRelExpr(arena.getExprRight(id), seen)
      );
    }
    return false;
  };

  const hasContRealOrTime = (id: number, seen = new Set<number>()): boolean => {
    if (id < 0 || seen.has(id)) return false;
    seen.add(id);
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      const nm = arena.interner.resolve(arena.getExprData1(id));
      if (!nm) return false;
      if (nm === "time") return true;
      const vi = arena.lookupVariable(arena.getExprData1(id));
      if (vi < 0) return false;
      const vt = arena.getVarType(vi);
      const vb = arena.getVarVariability(vi);
      return vt === VarType.Real && vb !== Variability.Parameter && vb !== Variability.Constant;
    }
    if (k === ExprKind.Der) return true;
    if (k === ExprKind.Binary) {
      return hasContRealOrTime(arena.getExprLeft(id), seen) || hasContRealOrTime(arena.getExprRight(id), seen);
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) return hasContRealOrTime(arena.getExprLeft(id), seen);
    if (k === ExprKind.IfElse) {
      return (
        hasContRealOrTime(arena.getExprData1(id), seen) ||
        hasContRealOrTime(arena.getExprLeft(id), seen) ||
        hasContRealOrTime(arena.getExprRight(id), seen)
      );
    }
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(id));
      if (fn === "noEvent" || fn === "smooth") return false;
      const argc = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) {
        if (hasContRealOrTime(a === 0 ? first : arena.getExprLeft(id + a), seen)) return true;
      }
    }
    return false;
  };

  const unguardedRels: Array<{ lhs: number; rhs: number }> = [];
  const guardedRels: Array<{ lhs: number; rhs: number; falseVal: number; guard: number }> = [];

  const scanExpr = (id: number, guard: number | null): void => {
    if (id < 0) return;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(id) as BinOp;
      const l = arena.getExprLeft(id);
      const r = arena.getExprRight(id);
      if (op === BinOp.And) {
        const rIsSimple = !hasRelExpr(r);
        const lIsSimple = !hasRelExpr(l);
        const guardL = rIsSimple ? (guard !== null ? arena.addBinaryExpr(BinOp.And, guard, r) : r) : guard;
        const guardR = lIsSimple ? (guard !== null ? arena.addBinaryExpr(BinOp.And, guard, l) : l) : guard;
        scanExpr(l, guardL);
        scanExpr(r, guardR);
        return;
      }
      if (isRelOp(op)) {
        if (guard !== null && (hasContRealOrTime(l) || hasContRealOrTime(r))) {
          guardedRels.push({
            lhs: l,
            rhs: r,
            falseVal: op === BinOp.Gt || op === BinOp.Gte ? -1.0 : 1.0,
            guard,
          });
        } else {
          unguardedRels.push({ lhs: l, rhs: r });
        }
        return;
      }
      scanExpr(l, null);
      scanExpr(r, null);
      return;
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) {
      scanExpr(arena.getExprLeft(id), null);
    } else if (k === ExprKind.IfElse) {
      scanExpr(arena.getExprData1(id), null);
      scanExpr(arena.getExprLeft(id), null);
      scanExpr(arena.getExprRight(id), null);
    } else if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(id));
      if (fn === "noEvent" || fn === "smooth") return;
      const argc = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) {
        scanExpr(a === 0 ? first : arena.getExprLeft(id + a), null);
      }
    }
  };

  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    const ek = arena.getEqKind(i);
    if (ek === EqKind.Simple) {
      scanExpr(arena.getEqLhs(i), null);
      scanExpr(arena.getEqRhs(i), null);
    } else if (ek === EqKind.When) {
      const meta = arena.getWhenEquationMeta?.(i);
      if (meta) {
        scanExpr(meta.conditionExprId, null);
        for (const ew of meta.elseWhenClauses ?? []) scanExpr(ew.conditionExprId, null);
      }
    } else if (ek === EqKind.If) {
      const meta = arena.getIfEquationMeta?.(i);
      if (meta) scanExpr(meta.conditionExprId, null);
    }
  }
  for (const b of executionBlocks) {
    if (b.type === "single") scanExpr(b.exprId, null);
  }

  if (guardedRels.length === 0) return;

  for (const ei of eventIndicators) {
    const eid = ei.exprId;
    if (eid < 0 || arena.getExprKind(eid) !== ExprKind.Binary) continue;
    if (arena.getExprData1(eid) !== BinOp.Sub) continue;
    const eiL = arena.getExprLeft(eid);
    const eiR = arena.getExprRight(eid);
    if (unguardedRels.some((u) => areArenaExprsEqual(arena, u.lhs, eiL) && areArenaExprsEqual(arena, u.rhs, eiR))) {
      continue;
    }
    const matched = guardedRels.filter(
      (g) => areArenaExprsEqual(arena, g.lhs, eiL) && areArenaExprsEqual(arena, g.rhs, eiR),
    );
    if (matched.length === 0) continue;
    const falseVal = matched[0]!.falseVal;
    if (!matched.every((m) => m.falseVal === falseVal)) continue;
    let combinedGuard = matched[0]!.guard;
    for (let i = 1; i < matched.length; i++) {
      const gExpr = matched[i]!.guard;
      if (!areArenaExprsEqual(arena, combinedGuard, gExpr)) {
        combinedGuard = arena.addBinaryExpr(BinOp.Or, combinedGuard, gExpr);
      }
    }
    ei.exprId = arena.addIfElseExpr(combinedGuard, eid, arena.addRealLiteral(falseVal));
  }
}

/**
 * Identifies parameter and constant variables in the arena, evaluates their binding expressions
 * or start attributes, and populates `parameterVars` and `parameters`.
 */
export function resolveArenaParameters(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  parameterVars: Set<number>,
  stateVars: Set<number>,
  preOverrides?: Map<string, number> | null,
): void {
  const exprReferencesContinuous = (exprId: number): boolean => {
    if (exprId < 0) return false;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      const nameId = arena.getExprData1(exprId);
      const name = arena.interner.resolve(nameId);
      if (name === "time") return true;
      const vIdx = arena.lookupVariable(nameId);
      if (vIdx >= 0) {
        const v = arena.getVarVariability(vIdx);
        return v !== Variability.Parameter && v !== Variability.Constant;
      }
      return false;
    }
    if (k === ExprKind.Der || k === ExprKind.Pre) return true;
    if (k === ExprKind.Unary || k === ExprKind.Negate) {
      return exprReferencesContinuous(arena.getExprLeft(exprId));
    }
    if (k === ExprKind.Binary) {
      return (
        exprReferencesContinuous(arena.getExprLeft(exprId)) || exprReferencesContinuous(arena.getExprRight(exprId))
      );
    }
    if (k === ExprKind.IfElse) {
      return (
        exprReferencesContinuous(arena.getExprData1(exprId)) ||
        exprReferencesContinuous(arena.getExprLeft(exprId)) ||
        exprReferencesContinuous(arena.getExprRight(exprId))
      );
    }
    if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        const argId = a === 0 ? firstArg : arena.getExprLeft(exprId + a);
        if (exprReferencesContinuous(argId)) return true;
      }
    }
    return false;
  };

  const simArena = arena as SimDAEBuilder;
  let paramRuntimeVals: Float64Array | null = null;
  const evalParamExpr = (exprId: number, varIdx: number): unknown => {
    const rawVal = evaluateArenaExpression(arena, exprId, parameters);
    if (typeof rawVal === "string" || Array.isArray(rawVal)) {
      return rawVal;
    }
    if (rawVal !== null && rawVal !== undefined) {
      const numVal = typeof rawVal === "boolean" ? (rawVal ? 1 : 0) : rawVal;
      if (typeof numVal === "number" && Number.isFinite(numVal)) {
        return rawVal;
      }
    }
    if (varIdx >= 0 && arena.getVarType(varIdx) === VarType.String) {
      return rawVal;
    }
    const neededLen = Math.max(arena.interner.size + 64, 4096);
    if (!paramRuntimeVals || paramRuntimeVals.length < neededLen) {
      paramRuntimeVals = new Float64Array(neededLen);
    }
    for (let v = 0; v < arena.varCount; v++) {
      if (arena.isVarRemoved(v)) continue;
      const vid = arena.getVarNameId(v);
      if (vid >= 0 && vid < paramRuntimeVals.length) {
        paramRuntimeVals[vid] = arena.getVarStartValue(v);
      }
    }
    for (const [k, v] of parameters) {
      if (typeof v === "number" && Number.isFinite(v)) {
        const sid = arena.interner.intern(k);
        if (sid >= 0 && sid < paramRuntimeVals.length) {
          paramRuntimeVals[sid] = v;
        }
      }
    }
    try {
      const rtVal = evaluateArenaRuntime(arena, exprId, paramRuntimeVals);
      if (Number.isFinite(rtVal)) {
        return rtVal;
      }
    } catch {
      // Ignore domain/assertion errors while evaluating fallback parameter expressions
    }
    return rawVal;
  };

  let existingBindingEqs: Map<number, Set<number>> | null = null;
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const variability = arena.getVarVariability(i);
    const isParam = variability === Variability.Parameter || variability === Variability.Constant;
    const hasExplicitExpr = simArena.hasExplicitVarExpression?.(i);
    const isNotState = !stateVars.has(i);

    if (!isParam && !(hasExplicitExpr && isNotState)) continue;

    const exprId = typeof arena.getVarExpression === "function" ? arena.getVarExpression(i) : undefined;
    if (!isParam && typeof exprId === "number" && exprId >= 0 && exprReferencesContinuous(exprId)) {
      // Continuous/discrete variable with a continuous binding expression (e.g. from omcCompatibility: true).
      // Ensure its binding equation is present in the DAE arena rather than treating it as a static parameter.
      const varNameId = arena.getVarNameId(i);
      if (arena.getExprKind(exprId) === ExprKind.Name && arena.getExprData1(exprId) === varNameId) {
        continue;
      }
      existingBindingEqs = ensureSimpleBindingEquation(arena, existingBindingEqs, varNameId, exprId);
      continue;
    }

    parameterVars.add(i);

    const name = arena.getVarName(i);
    if (preOverrides && preOverrides.has(name)) {
      parameters.set(name, preOverrides.get(name)!);
      continue;
    }
    let val: number | null = null;
    if (typeof exprId === "number" && exprId !== -1) {
      const rawVal = evalParamExpr(exprId, i);
      if (Array.isArray(rawVal)) {
        for (let idx = 0; idx < rawVal.length; idx++) {
          const elem = rawVal[idx];
          const numElem = typeof elem === "boolean" ? (elem ? 1 : 0) : elem;
          if (typeof numElem === "number" && isFinite(numElem)) {
            const elemKey = `${name}[${idx + 1}]`;
            arena.interner.intern(elemKey);
            parameters.set(elemKey, numElem);
          }
        }
      } else {
        const numVal = typeof rawVal === "boolean" ? (rawVal ? 1 : 0) : rawVal;
        if (typeof numVal === "number" && isFinite(numVal)) {
          val = numVal;
        }
      }
    }
    if (val === null || typeof val !== "number" || !isFinite(val)) {
      val = arena.getVarStartValue(i);
    }
    parameters.set(name, val);
    arena.setVarStartValue(i, val);
  }

  // Multi-pass resolution to ensure dependent parameter expressions and fixed=false InitialSimple parameter equations converge
  for (let pass = 0; pass < 20; pass++) {
    let changed = false;
    for (const i of parameterVars) {
      if (arena.isVarRemoved(i)) continue;
      if (!arena.isVarFixed(i) && !simArena.hasExplicitVarExpression?.(i)) continue;
      const name = arena.getVarName(i);
      if (preOverrides && preOverrides.has(name)) continue;
      const exprId = typeof arena.getVarExpression === "function" ? arena.getVarExpression(i) : undefined;
      if (typeof exprId === "number" && exprId !== -1) {
        const rawVal = evalParamExpr(exprId, i);
        if (Array.isArray(rawVal)) {
          for (let idx = 0; idx < rawVal.length; idx++) {
            const elem = rawVal[idx];
            const numElem = typeof elem === "boolean" ? (elem ? 1 : 0) : elem;
            if (typeof numElem === "number" && isFinite(numElem)) {
              const elemKey = `${name}[${idx + 1}]`;
              arena.interner.intern(elemKey);
              if (parameters.get(elemKey) !== numElem) {
                parameters.set(elemKey, numElem);
                changed = true;
              }
            }
          }
        } else {
          const numVal = typeof rawVal === "boolean" ? (rawVal ? 1 : 0) : rawVal;
          if (typeof numVal === "number" && isFinite(numVal)) {
            if (parameters.get(name) !== numVal) {
              parameters.set(name, numVal);
              arena.setVarStartValue(i, numVal);
              changed = true;
            }
          }
        }
      }
    }

    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      const eqKind = arena.getEqKind(eqIdx);
      if (eqKind !== EqKind.InitialSimple && eqKind !== EqKind.Simple) continue;
      const lhs = arena.getEqLhs(eqIdx);
      const rhs = arena.getEqRhs(eqIdx);
      if (lhs < 0 || rhs < 0 || arena.getExprKind(lhs) !== ExprKind.Name) continue;
      const lhsNameId = arena.getExprData1(lhs);
      const vIdx = arena.lookupVariable(lhsNameId);
      if (vIdx < 0 || !parameterVars.has(vIdx)) continue;
      if (arena.isVarFixed(vIdx) || simArena.hasExplicitVarExpression?.(vIdx)) continue;
      const vName = arena.getVarName(vIdx);
      if (preOverrides && preOverrides.has(vName)) continue;
      if (exprReferencesContinuous(rhs)) continue;
      const rawVal = evalParamExpr(rhs, vIdx);
      const numVal = typeof rawVal === "boolean" ? (rawVal ? 1 : 0) : rawVal;
      if (typeof numVal === "number" && isFinite(numVal)) {
        if (parameters.get(vName) !== numVal) {
          parameters.set(vName, numVal);
          arena.setVarStartValue(vIdx, numVal);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Propagate resolved parameter values into variable `start` attributes (e.g. `Real e1q(start = e1q0)`)
  for (let vIdx = 0; vIdx < arena.varCount; vIdx++) {
    if (arena.isVarRemoved(vIdx) || parameterVars.has(vIdx)) continue;
    const startAttrId = arena.getVarAttr(vIdx, "start");
    if (typeof startAttrId === "number" && startAttrId >= 0) {
      const rawStart = evalParamExpr(startAttrId, vIdx);
      const numStart = typeof rawStart === "boolean" ? (rawStart ? 1 : 0) : rawStart;
      if (typeof numStart === "number" && isFinite(numStart)) {
        arena.setVarStartValue(vIdx, numStart);
      }
    }
  }
}

/**
 * Resolves translational (`v = der(s)`) and rotational (`w = der(phi)`) kinematic velocity couplings
 * across rigid mechanical components to prevent redundant index-2 velocity state constraints.
 */
export function resolveArenaKinematicVelocities(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  parameterVars: Set<number>,
  eliminatedDerVars: Set<number>,
): void {
  // 1. Identify all differential pairs v = der(p) (and second-order a = der(v)) in the DAE
  const derVarOf = new Map<number, number>(); // pIdx -> vIdx
  const derEqOf = new Map<number, number>(); // pIdx -> eqIdx
  const isDerTarget = new Set<number>();
  const flowCoupledVars = new Set<number>();

  for (let v = 0; v < arena.varCount; v++) {
    if (!arena.isVarRemoved(v) && arena.isVarFlow(v)) {
      flowCoupledVars.add(v);
    }
  }

  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    if (arena.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(i);
    const rhs = arena.getEqRhs(i);
    if (arena.getExprKind(rhs) === ExprKind.Der && arena.getExprKind(lhs) === ExprKind.Name) {
      const derArg = arena.getExprData1(rhs);
      if (arena.getExprKind(derArg) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(lhs));
        const pIdx = arena.lookupVariable(arena.getExprData1(derArg));
        if (vIdx >= 0 && pIdx >= 0 && !flowCoupledVars.has(vIdx)) {
          derVarOf.set(pIdx, vIdx);
          derEqOf.set(pIdx, i);
          isDerTarget.add(vIdx);
        }
      }
    }
  }

  if (derVarOf.size === 0) return;

  // Helper: check if an expression references a specific variable index or any flow-coupled variable
  const exprRefsVar = (exprId: number, targetVarIdx: number): boolean => {
    if (exprId < 0) return false;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Name) {
      return arena.lookupVariable(arena.getExprData1(exprId)) === targetVarIdx;
    }
    if (kind === ExprKind.Binary) {
      return (
        exprRefsVar(arena.getExprLeft(exprId), targetVarIdx) || exprRefsVar(arena.getExprRight(exprId), targetVarIdx)
      );
    }
    if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      return exprRefsVar(arena.getExprLeft(exprId), targetVarIdx);
    }
    if (kind === ExprKind.IfElse) {
      return (
        exprRefsVar(arena.getExprData1(exprId), targetVarIdx) ||
        exprRefsVar(arena.getExprLeft(exprId), targetVarIdx) ||
        exprRefsVar(arena.getExprRight(exprId), targetVarIdx)
      );
    }
    return false;
  };

  const exprHasDer = (exprId: number): boolean => {
    if (exprId < 0) return false;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Der) return true;
    if (kind === ExprKind.Binary) {
      return exprHasDer(arena.getExprLeft(exprId)) || exprHasDer(arena.getExprRight(exprId));
    }
    if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      return exprHasDer(arena.getExprLeft(exprId));
    }
    if (kind === ExprKind.IfElse) {
      return (
        exprHasDer(arena.getExprData1(exprId)) ||
        exprHasDer(arena.getExprLeft(exprId)) ||
        exprHasDer(arena.getExprRight(exprId))
      );
    }
    return false;
  };

  // Determine generalized inertia for a differential pair (pIdx, vIdx):
  // > 0 if backed by positive mass/inertia or non-derivative kinematic source equation;
  // === 0 if degenerate zero-mass/inertia; < 0 if massless kinematic sensor/element.
  const getGeneralizedInertiaStatus = (pIdx: number, vIdx: number): "positive" | "zero" | "kinematic" => {
    const aIdx = derVarOf.get(vIdx) ?? -1;
    const vName = arena.getVarName(vIdx);
    const dotPos = vName.lastIndexOf(".");
    const prefix = dotPos >= 0 ? vName.substring(0, dotPos) : "";

    if (prefix) {
      // Check any mass/inertia parameter in the same component scope multiplying acceleration
      for (const suffix of ["m", "J"]) {
        const paramIdx = arena.getVarIdxByName(`${prefix}.${suffix}`);
        if (paramIdx >= 0 && parameterVars.has(paramIdx)) {
          const pVal = parameters.get(`${prefix}.${suffix}`) ?? arena.getVarStartValue(paramIdx);
          return pVal > 0 ? "positive" : "zero";
        }
      }
    }

    // Structural check on dynamic equation involving acceleration `aIdx` and flow variables
    if (aIdx >= 0) {
      for (let k = 0; k < arena.eqCount; k++) {
        if (arena.getEqKind(k) !== EqKind.Simple || k === derEqOf.get(vIdx)) continue;
        const kLhs = arena.getEqLhs(k);
        const kRhs = arena.getEqRhs(k);
        if (exprRefsVar(kLhs, aIdx) || exprRefsVar(kRhs, aIdx)) {
          for (const fVar of flowCoupledVars) {
            if (exprRefsVar(kLhs, fVar) || exprRefsVar(kRhs, fVar)) {
              return "positive";
            }
          }
        }
      }
    }

    // Structural check for kinematic position source equation (pIdx defined by non-derivative, non-flow equation)
    for (let k = 0; k < arena.eqCount; k++) {
      if (arena.getEqKind(k) !== EqKind.Simple || k === derEqOf.get(pIdx)) continue;
      const kLhs = arena.getEqLhs(k);
      const kRhs = arena.getEqRhs(k);
      if (
        arena.getExprKind(kLhs) === ExprKind.Name &&
        arena.lookupVariable(arena.getExprData1(kLhs)) === pIdx &&
        !exprHasDer(kRhs)
      ) {
        return "positive";
      }
    }

    return "kinematic";
  };

  const velOfPos = new Map<number, number>();
  const inertiaStatusOfPos = new Map<number, "positive" | "zero" | "kinematic">();

  for (const [pIdx, vIdx] of derVarOf) {
    if (isDerTarget.has(pIdx)) continue; // Skip second-order (v, a) pairs
    const status = getGeneralizedInertiaStatus(pIdx, vIdx);
    inertiaStatusOfPos.set(pIdx, status);
    if (status === "positive") {
      velOfPos.set(pIdx, vIdx);
      // Also seed same-component connector positions connected by constant geometry offset
      const pName = arena.getVarName(pIdx);
      const dotIdx = pName.lastIndexOf(".");
      if (dotIdx >= 0) {
        const prefix = pName.substring(0, dotIdx);
        const leaf = pName.substring(dotIdx + 1);
        for (const port of ["flange_a", "flange_b", "flange"]) {
          const portVarIdx = arena.getVarIdxByName(`${prefix}.${port}.${leaf}`);
          if (portVarIdx >= 0) velOfPos.set(portVarIdx, vIdx);
        }
      }
    }
  }

  const coupledMasses = new Map<number, number>();
  const coupledMassPos = new Map<number, number>();
  for (const [pIdx, vIdx] of derVarOf) {
    if (!isDerTarget.has(pIdx)) coupledMassPos.set(vIdx, pIdx);
  }
  const resolveCoupledRoot = (v: number): number => {
    let cur = v;
    for (let hop = 0; hop < 64 && coupledMasses.has(cur); hop++) {
      cur = coupledMasses.get(cur)!;
    }
    return cur;
  };

  // 2. Propagate driving velocities across position equality and constant-offset equations
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < arena.eqCount; i++) {
      if (arena.getEqKind(i) !== EqKind.Simple && arena.getEqKind(i) !== EqKind.Connect) continue;
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (arena.getExprKind(lhs) === ExprKind.Name && arena.getExprKind(rhs) === ExprKind.Name) {
        const id1 = arena.lookupVariable(arena.getExprData1(lhs));
        const id2 = arena.lookupVariable(arena.getExprData1(rhs));
        if (id1 >= 0 && id2 >= 0) {
          const v1 = velOfPos.get(id1);
          const v2 = velOfPos.get(id2);
          if (v1 !== undefined && v2 === undefined) {
            velOfPos.set(id2, v1);
            changed = true;
          } else if (v2 !== undefined && v1 === undefined) {
            velOfPos.set(id1, v2);
            changed = true;
          } else if (v1 !== undefined && v2 !== undefined && v1 !== v2) {
            const root1 = resolveCoupledRoot(v1);
            const root2 = resolveCoupledRoot(v2);
            if (root1 !== root2) {
              const p1 = coupledMassPos.get(root1) ?? id1;
              const p2 = coupledMassPos.get(root2) ?? id2;
              const score1 =
                getStateDummyPriorityScore(arena, p1, parameters) +
                getStateDummyPriorityScore(arena, root1, parameters);
              const score2 =
                getStateDummyPriorityScore(arena, p2, parameters) +
                getStateDummyPriorityScore(arena, root2, parameters);
              const pickFirstAsPrimary = score1 !== score2 ? score1 < score2 : root1 < root2;
              const primary = pickFirstAsPrimary ? root1 : root2;
              const secondary = pickFirstAsPrimary ? root2 : root1;
              coupledMasses.set(secondary, primary);
              changed = true;
            }
          }
        }
      }
    }
  }
  for (const [sec] of coupledMasses) {
    coupledMasses.set(sec, resolveCoupledRoot(sec));
  }

  // 3. Rewrite dependent kinematic velocity (and coupled acceleration) equations
  for (const [sIdx, vIdx] of derVarOf) {
    if (isDerTarget.has(sIdx)) continue;
    const eqIdx = derEqOf.get(sIdx)!;

    if (coupledMasses.has(vIdx)) {
      const primaryV = coupledMasses.get(vIdx)!;
      const vExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(primaryV));
      arena.setEqRhs(eqIdx, vExpr);
      eliminatedDerVars.add(sIdx);
      const aIdx = derVarOf.get(vIdx) ?? -1;
      const primaryAIdx = derVarOf.get(primaryV) ?? -1;
      if (aIdx >= 0 && primaryAIdx >= 0) {
        const aEqIdx = derEqOf.get(vIdx);
        if (aEqIdx !== undefined) {
          const aExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(primaryAIdx));
          arena.setEqRhs(aEqIdx, aExpr);
          eliminatedDerVars.add(vIdx);
        }
      }
      continue;
    }

    const status = inertiaStatusOfPos.get(sIdx);
    if (status === "positive" || status === "zero") continue;

    let resolvedV = velOfPos.get(sIdx);
    if (resolvedV === undefined) {
      const sName = arena.getVarName(sIdx);
      const dotIdx = sName.lastIndexOf(".");
      if (dotIdx >= 0) {
        const prefix = sName.substring(0, dotIdx);
        const leaf = sName.substring(dotIdx + 1).replace(/_rel$/, "");
        for (const port of ["flange", "flange_b", "flange_a"]) {
          const portIdx = arena.getVarIdxByName(`${prefix}.${port}.${leaf}`);
          if (portIdx >= 0 && velOfPos.has(portIdx)) {
            resolvedV = velOfPos.get(portIdx);
            break;
          }
        }
      }
    }

    if (resolvedV !== undefined && resolvedV !== vIdx) {
      const vExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(resolvedV));
      arena.setEqRhs(eqIdx, vExpr);
      eliminatedDerVars.add(sIdx);
    }
  }

  // 4. Structural kinematic ratio resolution for zero-inertia chains coupled to positive-inertia chains
  //    via linear transformer/rolling-wheel constraints (e.g. `(phi_R - phi_0) * radius = s_T - s_0`)
  const posChainOf = new Map<number, number>();
  for (const [pIdx] of derVarOf) {
    if (isDerTarget.has(pIdx)) continue;
    posChainOf.set(pIdx, pIdx);
    const pName = arena.getVarName(pIdx);
    const dotIdx = pName.lastIndexOf(".");
    if (dotIdx >= 0) {
      const prefix = pName.substring(0, dotIdx);
      const leaf = pName.substring(dotIdx + 1).replace(/_rel$/, "");
      for (const port of ["flange_a", "flange_b", "flange"]) {
        const portVarIdx = arena.getVarIdxByName(`${prefix}.${port}.${leaf}`);
        if (portVarIdx >= 0 && !posChainOf.has(portVarIdx)) {
          posChainOf.set(portVarIdx, pIdx);
        }
      }
    }
  }
  let chainChanged = true;
  while (chainChanged) {
    chainChanged = false;
    for (let i = 0; i < arena.eqCount; i++) {
      if (arena.getEqKind(i) !== EqKind.Simple && arena.getEqKind(i) !== EqKind.Connect) continue;
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (arena.getExprKind(lhs) === ExprKind.Name && arena.getExprKind(rhs) === ExprKind.Name) {
        const id1 = arena.lookupVariable(arena.getExprData1(lhs));
        const id2 = arena.lookupVariable(arena.getExprData1(rhs));
        if (id1 >= 0 && id2 >= 0 && !flowCoupledVars.has(id1) && !flowCoupledVars.has(id2)) {
          const c1 = posChainOf.get(id1);
          const c2 = posChainOf.get(id2);
          if (c1 !== undefined && c2 === undefined) {
            posChainOf.set(id2, c1);
            chainChanged = true;
          } else if (c2 !== undefined && c1 === undefined) {
            posChainOf.set(id1, c2);
            chainChanged = true;
          }
        }
      }
    }
  }

  for (const [pZeroIdx, vZeroIdx] of derVarOf) {
    if (inertiaStatusOfPos.get(pZeroIdx) !== "zero") continue;
    const aZeroIdx = derVarOf.get(vZeroIdx) ?? -1;
    const zeroPrefix = arena.getVarName(pZeroIdx).split(".").slice(0, -2).join(".");

    // Find a positive-inertia chain coupled via a linear kinematic equation
    for (const [pPosIdx, vPosIdx] of derVarOf) {
      if (inertiaStatusOfPos.get(pPosIdx) !== "positive" || pPosIdx === pZeroIdx) continue;
      const posPrefix = arena.getVarName(pPosIdx).split(".").slice(0, -2).join(".");
      if (zeroPrefix !== posPrefix) continue;

      interface PairLinComb {
        cZero: number;
        cPos: number;
        constVal: number;
        unknowns: Map<number, number>;
      }

      const pairVarComb = new Map<number, { cZero: number; cPos: number; constVal: number }>();

      const evalPairLin = (exprId: number): PairLinComb | null => {
        if (exprId < 0) return null;
        const k = arena.getExprKind(exprId);
        if (k === ExprKind.RealLiteral) {
          return { cZero: 0, cPos: 0, constVal: arena.getExprRealValue(exprId), unknowns: new Map() };
        }
        if (k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral || k === ExprKind.EnumLiteral) {
          return { cZero: 0, cPos: 0, constVal: arena.getExprData1(exprId), unknowns: new Map() };
        }
        if (k === ExprKind.Name) {
          const nameId = arena.getExprData1(exprId);
          const vIdx = arena.lookupVariable(nameId);
          if (vIdx < 0) {
            const name = arena.interner.resolve(nameId);
            if (name && parameters.has(name)) {
              return { cZero: 0, cPos: 0, constVal: parameters.get(name)!, unknowns: new Map() };
            }
            return null;
          }
          if (parameterVars.has(vIdx)) {
            const name = arena.getVarName(vIdx);
            const val = parameters.get(name) ?? arena.getVarStartValue(vIdx);
            return { cZero: 0, cPos: 0, constVal: val, unknowns: new Map() };
          }
          if (flowCoupledVars.has(vIdx)) return null;
          const chainRoot = posChainOf.get(vIdx);
          if (vIdx === pZeroIdx || vIdx === vZeroIdx || chainRoot === pZeroIdx) {
            return { cZero: 1, cPos: 0, constVal: 0, unknowns: new Map() };
          }
          if (vIdx === pPosIdx || vIdx === vPosIdx || chainRoot === pPosIdx) {
            return { cZero: 0, cPos: 1, constVal: 0, unknowns: new Map() };
          }
          if (chainRoot !== undefined || derVarOf.has(vIdx) || isDerTarget.has(vIdx)) {
            return null;
          }
          const known = pairVarComb.get(vIdx);
          if (known) {
            return { cZero: known.cZero, cPos: known.cPos, constVal: known.constVal, unknowns: new Map() };
          }
          return { cZero: 0, cPos: 0, constVal: 0, unknowns: new Map([[vIdx, 1.0]]) };
        }
        if (k === ExprKind.Negate || (k === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Negate)) {
          const sub = evalPairLin(arena.getExprLeft(exprId));
          if (!sub) return null;
          const unknowns = new Map<number, number>();
          for (const [uk, uv] of sub.unknowns) unknowns.set(uk, -uv);
          return { cZero: -sub.cZero, cPos: -sub.cPos, constVal: -sub.constVal, unknowns };
        }
        if (k === ExprKind.Binary) {
          const op = arena.getExprData1(exprId) as BinOp;
          const l = evalPairLin(arena.getExprLeft(exprId));
          if (!l) return null;
          const r = evalPairLin(arena.getExprRight(exprId));
          if (!r) return null;
          if (op === BinOp.Add || op === BinOp.Sub) {
            const s = op === BinOp.Add ? 1 : -1;
            const unknowns = new Map(l.unknowns);
            for (const [uk, uv] of r.unknowns) {
              const next = (unknowns.get(uk) ?? 0) + s * uv;
              if (Math.abs(next) < 1e-14) unknowns.delete(uk);
              else unknowns.set(uk, next);
            }
            return {
              cZero: l.cZero + s * r.cZero,
              cPos: l.cPos + s * r.cPos,
              constVal: l.constVal + s * r.constVal,
              unknowns,
            };
          }
          if (op === BinOp.Mul) {
            const lPureConst = l.cZero === 0 && l.cPos === 0 && l.unknowns.size === 0;
            const rPureConst = r.cZero === 0 && r.cPos === 0 && r.unknowns.size === 0;
            if (lPureConst) {
              const f = l.constVal;
              const unknowns = new Map<number, number>();
              for (const [uk, uv] of r.unknowns) if (Math.abs(uv * f) >= 1e-14) unknowns.set(uk, uv * f);
              return { cZero: r.cZero * f, cPos: r.cPos * f, constVal: r.constVal * f, unknowns };
            }
            if (rPureConst) {
              const f = r.constVal;
              const unknowns = new Map<number, number>();
              for (const [uk, uv] of l.unknowns) if (Math.abs(uv * f) >= 1e-14) unknowns.set(uk, uv * f);
              return { cZero: l.cZero * f, cPos: l.cPos * f, constVal: l.constVal * f, unknowns };
            }
            return null;
          }
          if (op === BinOp.Div) {
            const rPureConst = r.cZero === 0 && r.cPos === 0 && r.unknowns.size === 0 && Math.abs(r.constVal) > 1e-15;
            if (rPureConst) {
              const f = 1.0 / r.constVal;
              const unknowns = new Map<number, number>();
              for (const [uk, uv] of l.unknowns) if (Math.abs(uv * f) >= 1e-14) unknowns.set(uk, uv * f);
              return { cZero: l.cZero * f, cPos: l.cPos * f, constVal: l.constVal * f, unknowns };
            }
            return null;
          }
        }
        return null;
      };

      let ratioVal = 0;
      const usedPairEqs = new Set<number>();
      let pairProg = true;
      while (pairProg && ratioVal === 0) {
        pairProg = false;
        for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
          if (usedPairEqs.has(eqIdx) || arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
          const lComb = evalPairLin(arena.getEqLhs(eqIdx));
          if (!lComb) continue;
          const rComb = evalPairLin(arena.getEqRhs(eqIdx));
          if (!rComb) continue;
          const unknowns = new Map(lComb.unknowns);
          for (const [uk, uv] of rComb.unknowns) {
            const next = (unknowns.get(uk) ?? 0) - uv;
            if (Math.abs(next) < 1e-14) unknowns.delete(uk);
            else unknowns.set(uk, next);
          }
          const cZero = lComb.cZero - rComb.cZero;
          const cPos = lComb.cPos - rComb.cPos;
          const constVal = lComb.constVal - rComb.constVal;

          if (unknowns.size === 0) {
            if (Math.abs(cZero) > 1e-12 && Math.abs(cPos) > 1e-12) {
              ratioVal = Math.abs(cZero / cPos);
              break;
            }
          } else if (unknowns.size === 1) {
            const [uIdx, uCoeff] = unknowns.entries().next().value!;
            if (Math.abs(uCoeff) > 1e-12) {
              pairVarComb.set(uIdx, {
                cZero: -cZero / uCoeff,
                cPos: -cPos / uCoeff,
                constVal: -constVal / uCoeff,
              });
              usedPairEqs.add(eqIdx);
              pairProg = true;
            }
          } else if (Math.abs(cZero) > 1e-12 && Math.abs(cPos) > 1e-12) {
            // Equation couples cZero and cPos alongside fixed housing/support offsets
            let allSupportOffsets = true;
            for (const uIdx of unknowns.keys()) {
              if (flowCoupledVars.has(uIdx) || derVarOf.has(uIdx) || isDerTarget.has(uIdx)) {
                allSupportOffsets = false;
                break;
              }
            }
            if (allSupportOffsets) {
              ratioVal = Math.abs(cZero / cPos);
              break;
            }
          }
        }
      }

      // Fallback: check parameter in scope ONLY if it is referenced in an equation alongside a position chain variable
      if (ratioVal === 0) {
        for (const pVarIdx of parameterVars) {
          const pVarName = arena.getVarName(pVarIdx);
          const matchesScope = zeroPrefix ? pVarName.startsWith(zeroPrefix + ".") : !pVarName.includes(".");
          if (!matchesScope || !(pVarName.endsWith(".radius") || pVarName.endsWith(".R"))) continue;
          const val = parameters.get(pVarName) ?? arena.getVarStartValue(pVarIdx);
          if (val <= 0) continue;
          let referencedWithChain = false;
          for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
            if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
            const lhs = arena.getEqLhs(eqIdx);
            const rhs = arena.getEqRhs(eqIdx);
            if (exprRefsVar(lhs, pVarIdx) || exprRefsVar(rhs, pVarIdx)) {
              for (const [chainVarIdx, rootIdx] of posChainOf) {
                if (rootIdx === pZeroIdx || rootIdx === pPosIdx) {
                  if (exprRefsVar(lhs, chainVarIdx) || exprRefsVar(rhs, chainVarIdx)) {
                    referencedWithChain = true;
                    break;
                  }
                }
              }
            }
            if (referencedWithChain) break;
          }
          if (referencedWithChain) {
            ratioVal = val;
            break;
          }
        }
      }

      if (ratioVal > 0) {
        const vZeroEq = derEqOf.get(pZeroIdx);
        if (vZeroEq !== undefined) {
          const vExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(vPosIdx));
          const rExpr = arena.addRealLiteral(ratioVal);
          arena.setEqRhs(vZeroEq, arena.addBinaryExpr(BinOp.Div, vExpr, rExpr));
          eliminatedDerVars.add(pZeroIdx);
        }
        const aPosIdx = derVarOf.get(vPosIdx) ?? -1;
        const aZeroEq = derEqOf.get(vZeroIdx);
        if (aZeroIdx >= 0 && aPosIdx >= 0 && aZeroEq !== undefined) {
          const aExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(aPosIdx));
          const rExpr = arena.addRealLiteral(ratioVal);
          arena.setEqRhs(aZeroEq, arena.addBinaryExpr(BinOp.Div, aExpr, rExpr));
          eliminatedDerVars.add(vZeroIdx);
        }
        break;
      }
    }
  }
}

/**
 * Performs symbolic index-reduction on affine constraints among differentiated states
 * (e.g., Rigidly connected rotational inertias `phi1 = phi2 + c` or translational masses `s1 = s2`).
 *
 * 1. Scans all `EqKind.Simple` equations to identify candidate state variables (`allDerVars`) and
 *    first-order derivative aliases (`w = der(x)`).
 * 2. Evaluates equations symbolically into affine combinations (`constant + sum_i coeff_i * x_i`).
 * 3. Uses `stateSelect` priority attributes (`never` > `avoid` > `default` > `prefer` > `always`)
 *    and `fixed` flags to select dependent states for elimination.
 * 4. Rewrites `der(sDep)` (and second-order `der(wDep)`) into linear combinations of independent state derivatives.
 */
export function reduceArenaAffineStateConstraints(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  parameterVars: Set<number>,
  eliminatedDerVars: Set<number>,
): void {
  const allDerVars = new Set<number>();
  const derAliasOf = new Map<number, number>();
  const isDerAliasTarget = new Set<number>();

  // Helper: ignore degenerate zero-inertia or zero-mass mechanical states
  const isZeroMassOrInertia = (varIdx: number): boolean => {
    const name = arena.getVarName(varIdx);
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx < 0) return false;
    const prefix = name.substring(0, dotIdx);
    for (const paramSuffix of ["J", "m"]) {
      const pIdx = arena.getVarIdxByName(`${prefix}.${paramSuffix}`);
      if (pIdx >= 0 && parameterVars.has(pIdx)) {
        const pVal = parameters.get(`${prefix}.${paramSuffix}`) ?? arena.getVarStartValue(pIdx);
        if (pVal === 0) return true;
      }
    }
    return false;
  };

  // 1. Recursively scan arena expressions to collect all variables appearing inside `der(x)`
  const scanDerExpr = (exprId: number) => {
    if (exprId < 0) return;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Der) {
      currentEqHasDerOrNonAffine = true;
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(argId));
        if (vIdx >= 0 && !isZeroMassOrInertia(vIdx)) {
          allDerVars.add(vIdx);
        }
      }
      return;
    }
    switch (kind) {
      case ExprKind.Binary:
        scanDerExpr(arena.getExprLeft(exprId));
        scanDerExpr(arena.getExprRight(exprId));
        break;
      case ExprKind.Unary:
      case ExprKind.Negate:
        scanDerExpr(arena.getExprLeft(exprId));
        break;
      case ExprKind.IfElse:
        currentEqHasDerOrNonAffine = true;
        scanDerExpr(arena.getExprData1(exprId));
        scanDerExpr(arena.getExprLeft(exprId));
        scanDerExpr(arena.getExprRight(exprId));
        break;
      case ExprKind.Call: {
        currentEqHasDerOrNonAffine = true;
        const argCount = arena.getExprRight(exprId);
        if (argCount > 0) {
          const firstArg = arena.getExprLeft(exprId);
          for (let a = 0; a < argCount; a++) {
            scanDerExpr(a === 0 ? firstArg : arena.getExprLeft(exprId + a));
          }
        }
        break;
      }
      case ExprKind.Tuple:
      case ExprKind.ArrayCtor: {
        currentEqHasDerOrNonAffine = true;
        const count = arena.getExprData1(exprId);
        if (count > 0) {
          const firstElem = arena.getExprLeft(exprId);
          for (let e = 0; e < count; e++) {
            scanDerExpr(e === 0 ? firstElem : arena.getExprLeft(exprId + e));
          }
        }
        break;
      }
    }
  };

  let currentEqHasDerOrNonAffine = false;
  const affineCandidateEqs: number[] = [];

  // Also record direct velocity/angular-velocity alias equations `w = der(x)`
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved(i) || arena.isEqInitial(i)) continue;
    if (arena.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(i);
    const rhs = arena.getEqRhs(i);
    currentEqHasDerOrNonAffine = false;
    scanDerExpr(lhs);
    scanDerExpr(rhs);
    if (!currentEqHasDerOrNonAffine) {
      affineCandidateEqs.push(i);
    }

    if (arena.getExprKind(lhs) === ExprKind.Name && arena.getExprKind(rhs) === ExprKind.Der) {
      const derArg = arena.getExprData1(rhs);
      if (arena.getExprKind(derArg) === ExprKind.Name) {
        const wIdx = arena.lookupVariable(arena.getExprData1(lhs));
        const xIdx = arena.lookupVariable(arena.getExprData1(derArg));
        if (wIdx >= 0 && xIdx >= 0 && !isZeroMassOrInertia(xIdx)) {
          derAliasOf.set(xIdx, wIdx);
          isDerAliasTarget.add(wIdx);
        }
      }
    } else if (arena.getExprKind(rhs) === ExprKind.Name && arena.getExprKind(lhs) === ExprKind.Der) {
      const derArg = arena.getExprData1(lhs);
      if (arena.getExprKind(derArg) === ExprKind.Name) {
        const wIdx = arena.lookupVariable(arena.getExprData1(rhs));
        const xIdx = arena.lookupVariable(arena.getExprData1(derArg));
        if (wIdx >= 0 && xIdx >= 0 && !isZeroMassOrInertia(xIdx)) {
          derAliasOf.set(xIdx, wIdx);
          isDerAliasTarget.add(wIdx);
        }
      }
    }
  }

  if (allDerVars.size === 0 || affineCandidateEqs.length === 0) return;

  // 2. Seed primary candidate states (excluding derivative alias targets `w` where `w = der(phi)`)
  const activeCandidateStates = new Set<number>();
  for (const v of allDerVars) {
    if (!isDerAliasTarget.has(v)) {
      activeCandidateStates.add(v);
    }
  }
  if (activeCandidateStates.size === 0) return;

  const collectExprNonParamVars = (exprId: number, out: Set<number>): void => {
    if (exprId < 0) return;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      const vIdx = arena.lookupVariable(arena.getExprData1(exprId));
      if (vIdx >= 0 && !parameterVars.has(vIdx)) {
        out.add(vIdx);
      }
      return;
    }
    if (k === ExprKind.Binary) {
      collectExprNonParamVars(arena.getExprLeft(exprId), out);
      collectExprNonParamVars(arena.getExprRight(exprId), out);
    } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
      collectExprNonParamVars(arena.getExprLeft(exprId), out);
    } else if (k === ExprKind.IfElse) {
      collectExprNonParamVars(arena.getExprData1(exprId), out);
      collectExprNonParamVars(arena.getExprLeft(exprId), out);
      collectExprNonParamVars(arena.getExprRight(exprId), out);
    }
  };

  // Fast structural pre-check: an affine state constraint can only arise if either
  // (a) some derivative-free equation references ONLY candidate states (0 non-state variables), or
  // (b) some non-state variable appears in >= 2 derivative-free equations.
  const eqVarsScratch = new Set<number>();
  const nonStateDegree = new Map<number, number>();
  let canHaveAffineStateConstraint = false;
  for (let idx = 0; idx < affineCandidateEqs.length; idx++) {
    const eqIdx = affineCandidateEqs[idx]!;
    eqVarsScratch.clear();
    collectExprNonParamVars(arena.getEqLhs(eqIdx), eqVarsScratch);
    collectExprNonParamVars(arena.getEqRhs(eqIdx), eqVarsScratch);
    let stateCount = 0;
    let nonStateCount = 0;
    for (const v of eqVarsScratch) {
      if (activeCandidateStates.has(v)) {
        stateCount++;
      } else {
        nonStateCount++;
        const deg = (nonStateDegree.get(v) ?? 0) + 1;
        nonStateDegree.set(v, deg);
        if (deg >= 2) {
          canHaveAffineStateConstraint = true;
        }
      }
    }
    if (stateCount > 0 && nonStateCount === 0) {
      canHaveAffineStateConstraint = true;
    }
  }
  if (!canHaveAffineStateConstraint) return;

  // Identify flow-coupled generalized force/torque variables structurally from connector flow flags
  // and multi-term non-state force/torque balances (e.g. tau = tau_c + tau_d), without poisoning
  // kinematic potential variables across constitutive equations (e.g. spring.tau = c * spring.phi_rel).
  const directFlowVars = new Set<number>();
  for (let v = 0; v < arena.varCount; v++) {
    if (!arena.isVarRemoved(v) && arena.isVarFlow(v)) {
      directFlowVars.add(v);
    }
  }
  const initialFlowSeeds = new Set<number>(directFlowVars);
  if (initialFlowSeeds.size > 0) {
    for (let idx = 0; idx < affineCandidateEqs.length; idx++) {
      const eqIdx = affineCandidateEqs[idx]!;
      eqVarsScratch.clear();
      collectExprNonParamVars(arena.getEqLhs(eqIdx), eqVarsScratch);
      collectExprNonParamVars(arena.getEqRhs(eqIdx), eqVarsScratch);
      let touchesState = false;
      let touchesSeedFlow = false;
      for (const v of eqVarsScratch) {
        if (allDerVars.has(v)) touchesState = true;
        if (initialFlowSeeds.has(v)) touchesSeedFlow = true;
      }
      if (!touchesState && touchesSeedFlow) {
        for (const v of eqVarsScratch) {
          directFlowVars.add(v);
        }
      }
    }
  }

  const potentialVars = new Set<number>(activeCandidateStates);
  let potChanged = potentialVars.size > 0;
  while (potChanged) {
    potChanged = false;
    for (let idx = 0; idx < affineCandidateEqs.length; idx++) {
      const eqIdx = affineCandidateEqs[idx]!;
      eqVarsScratch.clear();
      collectExprNonParamVars(arena.getEqLhs(eqIdx), eqVarsScratch);
      collectExprNonParamVars(arena.getEqRhs(eqIdx), eqVarsScratch);
      let touchesDirectFlow = false;
      let touchesVel = false;
      let touchesPot = false;
      for (const v of eqVarsScratch) {
        if (directFlowVars.has(v)) touchesDirectFlow = true;
        if (isDerAliasTarget.has(v)) touchesVel = true;
        if (potentialVars.has(v)) touchesPot = true;
      }
      if (!touchesDirectFlow && !touchesVel && touchesPot) {
        for (const v of eqVarsScratch) {
          if (!potentialVars.has(v)) {
            potentialVars.add(v);
            potChanged = true;
          }
        }
      }
    }
  }

  const flowCoupledVars = new Set<number>(directFlowVars);
  let flowChanged = flowCoupledVars.size > 0;
  while (flowChanged) {
    flowChanged = false;
    for (let idx = 0; idx < affineCandidateEqs.length; idx++) {
      const eqIdx = affineCandidateEqs[idx]!;
      eqVarsScratch.clear();
      collectExprNonParamVars(arena.getEqLhs(eqIdx), eqVarsScratch);
      collectExprNonParamVars(arena.getEqRhs(eqIdx), eqVarsScratch);
      let touchesState = false;
      let touchesPot = false;
      let touchesFlow = false;
      for (const v of eqVarsScratch) {
        if (allDerVars.has(v)) touchesState = true;
        if (potentialVars.has(v)) touchesPot = true;
        if (flowCoupledVars.has(v)) touchesFlow = true;
      }
      if (!touchesState && !touchesPot && touchesFlow) {
        for (const v of eqVarsScratch) {
          if (!flowCoupledVars.has(v)) {
            flowCoupledVars.add(v);
            flowChanged = true;
          }
        }
      }
    }
  }

  interface AffineComb {
    constant: number;
    coeffs: Map<number, number>;
  }

  const stateComb = new Map<number, AffineComb>();
  for (const s of activeCandidateStates) {
    stateComb.set(s, { constant: 0, coeffs: new Map([[s, 1.0]]) });
  }

  const cloneComb = (c: AffineComb): AffineComb => ({
    constant: c.constant,
    coeffs: new Map(c.coeffs),
  });

  const addComb = (a: AffineComb, b: AffineComb, signB: number): AffineComb => {
    const coeffs = new Map(a.coeffs);
    for (const [k, v] of b.coeffs) {
      const next = (coeffs.get(k) ?? 0) + signB * v;
      if (Math.abs(next) < 1e-14) {
        coeffs.delete(k);
      } else {
        coeffs.set(k, next);
      }
    }
    return { constant: a.constant + signB * b.constant, coeffs };
  };

  const scaleComb = (a: AffineComb, factor: number): AffineComb => {
    if (Math.abs(factor) < 1e-15) {
      return { constant: 0, coeffs: new Map() };
    }
    const coeffs = new Map<number, number>();
    for (const [k, v] of a.coeffs) {
      const next = v * factor;
      if (Math.abs(next) >= 1e-14) {
        coeffs.set(k, next);
      }
    }
    return { constant: a.constant * factor, coeffs };
  };

  // 3. Symbolically evaluate an arena expression into an AffineComb if it is purely linear/affine
  const evalAffine = (exprId: number): AffineComb | null => {
    if (exprId < 0) return null;
    const kind = arena.getExprKind(exprId);
    switch (kind) {
      case ExprKind.RealLiteral:
        return { constant: arena.getExprRealValue(exprId), coeffs: new Map() };
      case ExprKind.IntLiteral:
      case ExprKind.BoolLiteral:
      case ExprKind.EnumLiteral:
        return { constant: arena.getExprData1(exprId), coeffs: new Map() };
      case ExprKind.Name: {
        const nameId = arena.getExprData1(exprId);
        const vIdx = arena.lookupVariable(nameId);
        if (vIdx < 0) {
          const name = arena.interner.resolve(nameId);
          if (name && parameters.has(name)) {
            return { constant: parameters.get(name)!, coeffs: new Map() };
          }
          return null;
        }
        if (parameterVars.has(vIdx)) {
          const name = arena.getVarName(vIdx);
          const val = parameters.get(name) ?? arena.getVarStartValue(vIdx);
          return { constant: val, coeffs: new Map() };
        }
        if (isDerAliasTarget.has(vIdx) || flowCoupledVars.has(vIdx)) {
          return null;
        }
        const existing = stateComb.get(vIdx);
        if (existing) {
          return cloneComb(existing);
        }
        return { constant: 0, coeffs: new Map([[vIdx, 1.0]]) };
      }
      case ExprKind.Negate: {
        const sub = evalAffine(arena.getExprLeft(exprId));
        return sub ? scaleComb(sub, -1.0) : null;
      }
      case ExprKind.Unary: {
        const op = arena.getExprData1(exprId);
        const sub = evalAffine(arena.getExprLeft(exprId));
        if (!sub) return null;
        if (op === UnaryOp.Negate) return scaleComb(sub, -1.0);
        return null;
      }
      case ExprKind.Binary: {
        const op = arena.getExprData1(exprId);
        const left = evalAffine(arena.getExprLeft(exprId));
        if (!left) return null;
        const right = evalAffine(arena.getExprRight(exprId));
        if (!right) return null;
        if (op === BinOp.Add) return addComb(left, right, 1.0);
        if (op === BinOp.Sub) return addComb(left, right, -1.0);
        if (op === BinOp.Mul) {
          if (left.coeffs.size === 0) return scaleComb(right, left.constant);
          if (right.coeffs.size === 0) return scaleComb(left, right.constant);
          return null;
        }
        if (op === BinOp.Div) {
          if (right.coeffs.size === 0 && Math.abs(right.constant) > 1e-15) {
            return scaleComb(left, 1.0 / right.constant);
          }
          return null;
        }
        return null;
      }
      default:
        return null;
    }
  };

  const usedEqs = new Set<number>();
  const eliminatedStates: number[] = [];

  // 4. Fixed-point Gaussian elimination over affine algebraic equations
  let changed = true;
  while (changed) {
    changed = false;
    for (let idx = 0; idx < affineCandidateEqs.length; idx++) {
      const eqIdx = affineCandidateEqs[idx]!;
      if (usedEqs.has(eqIdx)) continue;
      const lhs = arena.getEqLhs(eqIdx);
      const rhs = arena.getEqRhs(eqIdx);
      const lComb = evalAffine(lhs);
      if (!lComb) continue;
      const rComb = evalAffine(rhs);
      if (!rComb) continue;
      const diff = addComb(lComb, rComb, -1.0);

      const unknownNonStates: number[] = [];
      for (const k of diff.coeffs.keys()) {
        if (!activeCandidateStates.has(k)) {
          unknownNonStates.push(k);
        }
      }

      if (unknownNonStates.length === 1) {
        // Case A: Equation defines a single algebraic kinematic variable `u` in terms of states
        const u = unknownNonStates[0]!;
        const cu = diff.coeffs.get(u)!;
        if (Math.abs(cu) > 1e-12) {
          const coeffsU = new Map<number, number>();
          for (const [k, v] of diff.coeffs) {
            if (k === u) continue;
            const c = -v / cu;
            if (Math.abs(c) >= 1e-14) coeffsU.set(k, c);
          }
          stateComb.set(u, { constant: -diff.constant / cu, coeffs: coeffsU });
          usedEqs.add(eqIdx);
          changed = true;
        }
      } else if (unknownNonStates.length === 0) {
        // Case B: Pure affine constraint among candidate states — score and eliminate one dependent state `bestS`
        usedEqs.add(eqIdx);
        if (diff.coeffs.size >= 1) {
          const lhsVarIdx =
            arena.getExprKind(lhs) === ExprKind.Name ? arena.lookupVariable(arena.getExprData1(lhs)) : -1;
          let bestS = -1;
          let bestScore = -Infinity;
          for (const [s, cs] of diff.coeffs) {
            if (Math.abs(cs) <= 1e-12) continue;
            const sName = arena.getVarName(s);
            let score = getStateDummyPriorityScore(arena, s, parameters);
            const isRelativeCoordinate = (s === lhsVarIdx && diff.coeffs.size >= 3) || sName.endsWith("_rel");
            if (isRelativeCoordinate) {
              score += 1000;
            }
            if (s === lhsVarIdx) score += 50;
            score += s * 1e-4;
            if (score > bestScore) {
              bestScore = score;
              bestS = s;
            }
          }

          if (bestS >= 0) {
            const cDep = diff.coeffs.get(bestS)!;
            const coeffsDep = new Map<number, number>();
            for (const [s, cs] of diff.coeffs) {
              if (s === bestS) continue;
              const c = -cs / cDep;
              if (Math.abs(c) >= 1e-14) coeffsDep.set(s, c);
            }
            const combDep: AffineComb = {
              constant: -diff.constant / cDep,
              coeffs: coeffsDep,
            };
            activeCandidateStates.delete(bestS);
            eliminatedStates.push(bestS);

            // Substitute bestS -> combDep in all existing stateComb entries
            for (const [vKey, vComb] of stateComb) {
              void vKey;
              const coeffInV = vComb.coeffs.get(bestS);
              if (coeffInV !== undefined) {
                vComb.coeffs.delete(bestS);
                vComb.constant += coeffInV * combDep.constant;
                for (const [sRem, cRem] of combDep.coeffs) {
                  const next = (vComb.coeffs.get(sRem) ?? 0) + coeffInV * cRem;
                  if (Math.abs(next) < 1e-14) {
                    vComb.coeffs.delete(sRem);
                  } else {
                    vComb.coeffs.set(sRem, next);
                  }
                }
              }
            }
            stateComb.set(bestS, combDep);
            changed = true;
          }
        }
      }
    }
  }

  if (eliminatedStates.length === 0) return;

  // 5. Differentiate the affine state relation `sDep = c_0 + sum c_i * s_i` to synthesize
  //    `der(sDep) = sum c_i * der(s_i)` (order 1) and `der(wDep) = sum c_i * der(w_i)` (order 2)
  const buildLinearDerComboExpr = (coeffs: Map<number, number>, order: 1 | 2): number => {
    let sumExpr = -1;
    for (const [s, c] of coeffs) {
      if (Math.abs(c) < 1e-14) continue;
      let baseDerExpr: number;
      if (order === 1) {
        const wIdx = derAliasOf.get(s);
        if (wIdx !== undefined && allDerVars.has(wIdx)) {
          baseDerExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(wIdx));
        } else {
          const sNameExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(s));
          baseDerExpr = arena.addDerExpr(sNameExpr);
        }
      } else {
        const wIdx = derAliasOf.get(s);
        if (wIdx !== undefined) {
          const targetNameExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(wIdx));
          baseDerExpr = arena.addDerExpr(targetNameExpr);
        } else {
          const sNameExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(s));
          baseDerExpr = arena.addDerExpr(arena.addDerExpr(sNameExpr));
        }
      }

      let termExpr: number;
      const absC = Math.abs(c);
      const isNeg = c < 0;
      if (Math.abs(absC - 1.0) < 1e-12) {
        termExpr = baseDerExpr;
      } else {
        const cLit = arena.addRealLiteral(absC);
        termExpr = arena.addBinaryExpr(BinOp.Mul, cLit, baseDerExpr);
      }

      if (sumExpr === -1) {
        sumExpr = isNeg ? arena.addNegateExpr(termExpr) : termExpr;
      } else {
        sumExpr = arena.addBinaryExpr(isNeg ? BinOp.Sub : BinOp.Add, sumExpr, termExpr);
      }
    }
    if (sumExpr === -1) {
      sumExpr = arena.addRealLiteral(0.0);
    }
    return sumExpr;
  };

  const replaceDerInExpr = (exprId: number, targetVarIdx: number, replacementExprId: number): number => {
    if (exprId < 0) return exprId;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Der) {
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(argId));
        if (vIdx === targetVarIdx) {
          return replacementExprId;
        }
      }
      return exprId;
    }
    switch (kind) {
      case ExprKind.Binary: {
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        const nr = replaceDerInExpr(r, targetVarIdx, replacementExprId);
        if (nl !== l || nr !== r) {
          return arena.addBinaryExpr(arena.getExprData1(exprId), nl, nr);
        }
        return exprId;
      }
      case ExprKind.Negate: {
        const l = arena.getExprLeft(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        if (nl !== l) {
          return arena.addNegateExpr(nl);
        }
        return exprId;
      }
      case ExprKind.Unary: {
        const l = arena.getExprLeft(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        if (nl !== l) {
          return arena.addUnaryExpr(arena.getExprData1(exprId), nl);
        }
        return exprId;
      }
      case ExprKind.IfElse: {
        const cond = arena.getExprData1(exprId);
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nCond = replaceDerInExpr(cond, targetVarIdx, replacementExprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        const nr = replaceDerInExpr(r, targetVarIdx, replacementExprId);
        if (nCond !== cond || nl !== l || nr !== r) {
          return arena.addExpression(ExprKind.IfElse, nCond, nl, nr);
        }
        return exprId;
      }
      default:
        return exprId;
    }
  };

  // 6. Rewrite all occurrences of `der(sDep)` and `der(wDep)` across the DAE equation arena,
  //    and record their definitions on the arena so output reconstruction still reports them accurately.
  const simArena = arena as {
    _eliminatedDerSimpleAliases?: Map<number, { targetId: number; negated: boolean }>;
    _eliminatedDerExprs?: Map<number, number>;
  };
  const recordEliminatedDer = (varIdx: number, coeffs: Map<number, number>, order: 1 | 2, derExprId: number) => {
    const derNameId = arena.interner.intern(`der(${arena.getVarName(varIdx)})`);
    const nonZero: [number, number][] = [];
    for (const [s, c] of coeffs) {
      if (Math.abs(c) >= 1e-14) nonZero.push([s, c]);
    }
    if (nonZero.length === 1) {
      const [s, c] = nonZero[0]!;
      if (Math.abs(Math.abs(c) - 1.0) < 1e-12) {
        let targetId: number;
        if (order === 1) {
          const wIdx = derAliasOf.get(s);
          targetId =
            wIdx !== undefined && allDerVars.has(wIdx)
              ? arena.getVarNameId(wIdx)
              : arena.interner.intern(`der(${arena.getVarName(s)})`);
        } else {
          const wIdx = derAliasOf.get(s);
          const targetIdx = wIdx !== undefined ? wIdx : s;
          targetId = arena.interner.intern(`der(${arena.getVarName(targetIdx)})`);
        }
        if (!simArena._eliminatedDerSimpleAliases) {
          simArena._eliminatedDerSimpleAliases = new Map();
        }
        simArena._eliminatedDerSimpleAliases.set(derNameId, { targetId, negated: c < 0 });
        return;
      }
    }
    if (!simArena._eliminatedDerExprs) {
      simArena._eliminatedDerExprs = new Map();
    }
    simArena._eliminatedDerExprs.set(derNameId, derExprId);
  };

  for (const sDep of eliminatedStates) {
    const finalComb = stateComb.get(sDep);
    if (!finalComb) continue;
    eliminatedDerVars.add(sDep);
    const derExpr1 = buildLinearDerComboExpr(finalComb.coeffs, 1);
    recordEliminatedDer(sDep, finalComb.coeffs, 1, derExpr1);
    for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
      if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
      const lhs = arena.getEqLhs(eqIdx);
      const rhs = arena.getEqRhs(eqIdx);
      const nLhs = replaceDerInExpr(lhs, sDep, derExpr1);
      const nRhs = replaceDerInExpr(rhs, sDep, derExpr1);
      if (nLhs !== lhs) arena.setEqLhs(eqIdx, nLhs);
      if (nRhs !== rhs) arena.setEqRhs(eqIdx, nRhs);
    }

    const wDep = derAliasOf.get(sDep);
    const allHaveVelAlias = Array.from(finalComb.coeffs.entries()).every(
      ([s, c]) => Math.abs(c) < 1e-14 || derAliasOf.has(s),
    );
    if (wDep !== undefined && allDerVars.has(wDep) && allHaveVelAlias) {
      eliminatedDerVars.add(wDep);
      const derExpr2 = buildLinearDerComboExpr(finalComb.coeffs, 2);
      recordEliminatedDer(wDep, finalComb.coeffs, 2, derExpr2);
      for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
        if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        const nLhs = replaceDerInExpr(lhs, wDep, derExpr2);
        const nRhs = replaceDerInExpr(rhs, wDep, derExpr2);
        if (nLhs !== lhs) arena.setEqLhs(eqIdx, nLhs);
        if (nRhs !== rhs) arena.setEqRhs(eqIdx, nRhs);
      }
    }
  }

  // 7. Propagate fixed=true initial conditions from eliminated dummy states/velocities to surviving
  //    free relative/selected states (e.g. J2.w(fixed=true, start=0) = J1.w + clutch1.w_rel).
  const explicitInitVars = new Set<number>();
  const scanInitNames = (eId: number): void => {
    if (eId < 0) return;
    const k = arena.getExprKind(eId);
    if (k === ExprKind.Name) {
      const vi = arena.lookupVariable(arena.getExprData1(eId));
      if (vi >= 0) explicitInitVars.add(vi);
    } else if (k === ExprKind.Der || k === ExprKind.Negate || k === ExprKind.Unary) {
      scanInitNames(k === ExprKind.Der ? arena.getExprData1(eId) : arena.getExprLeft(eId));
    } else if (k === ExprKind.Binary) {
      scanInitNames(arena.getExprLeft(eId));
      scanInitNames(arena.getExprRight(eId));
    } else if (k === ExprKind.IfElse) {
      scanInitNames(arena.getExprData1(eId));
      scanInitNames(arena.getExprLeft(eId));
      scanInitNames(arena.getExprRight(eId));
    }
  };
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    const ek = arena.getEqKind(eqIdx);
    if (ek === EqKind.InitialSimple || arena.isEqInitial(eqIdx)) {
      scanInitNames(arena.getEqLhs(eqIdx));
      scanInitNames(arena.getEqRhs(eqIdx));
    }
  }

  const getResolvedStart = (vIdx: number): number => {
    const startAttrId = arena.getVarAttrExprId(vIdx, "start");
    if (typeof startAttrId === "number" && startAttrId >= 0) {
      const ev = evaluateArenaExpression(arena, startAttrId, parameters);
      if (typeof ev === "number" && Number.isFinite(ev)) return ev;
    }
    if (typeof arena.getVarAttrExpr === "function") {
      const wasmStartId = arena.getVarAttrExpr(vIdx, VarAttrKind.Start);
      if (typeof wasmStartId === "number" && wasmStartId > 0) {
        const ev = evaluateArenaExpression(arena, wasmStartId, parameters);
        if (typeof ev === "number" && Number.isFinite(ev)) return ev;
      }
    }
    const sv = arena.getVarStartValue(vIdx);
    return Number.isFinite(sv) ? sv : 0;
  };

  const solveUniqueLinearFixedStarts = (constraints: Array<{ terms: Map<number, number>; rhs: number }>): void => {
    if (constraints.length === 0) return;
    const colVars: number[] = [];
    const colOf = new Map<number, number>();
    for (const c of constraints) {
      for (const v of c.terms.keys()) {
        if (!colOf.has(v)) {
          colOf.set(v, colVars.length);
          colVars.push(v);
        }
      }
    }
    const nCols = colVars.length;
    if (nCols === 0) return;
    const mat: number[][] = constraints.map((c) => {
      const row = new Array<number>(nCols + 1).fill(0);
      for (const [v, coeff] of c.terms) {
        row[colOf.get(v)!] = coeff;
      }
      row[nCols] = c.rhs;
      return row;
    });

    // Reduced row echelon form (RREF)
    let r = 0;
    for (let col = 0; col < nCols && r < mat.length; col++) {
      let bestRow = r;
      let bestAbs = Math.abs(mat[r]![col]!);
      for (let rr = r + 1; rr < mat.length; rr++) {
        const a = Math.abs(mat[rr]![col]!);
        if (a > bestAbs) {
          bestAbs = a;
          bestRow = rr;
        }
      }
      if (bestAbs < 1e-12) continue;
      if (bestRow !== r) {
        const tmp = mat[r]!;
        mat[r] = mat[bestRow]!;
        mat[bestRow] = tmp;
      }
      const piv = mat[r]![col]!;
      for (let c = col; c <= nCols; c++) mat[r]![c] = mat[r]![c]! / piv;
      for (let rr = 0; rr < mat.length; rr++) {
        if (rr === r) continue;
        const f = mat[rr]![col]!;
        if (Math.abs(f) < 1e-14) continue;
        for (let c = col; c <= nCols; c++) {
          mat[rr]![c] = mat[rr]![c]! - f * mat[r]![c]!;
        }
      }
      r++;
    }

    // Abort if any row is inconsistent (0 = nonzero)
    for (const row of mat) {
      let anyNZ = false;
      for (let c = 0; c < nCols; c++) {
        if (Math.abs(row[c]!) > 1e-10) {
          anyNZ = true;
          break;
        }
      }
      if (!anyNZ && Math.abs(row[nCols]!) > 1e-7) return;
    }

    // Assign every uniquely determined unknown
    for (const row of mat) {
      let nzCol = -1;
      let nzCount = 0;
      for (let c = 0; c < nCols; c++) {
        if (Math.abs(row[c]!) > 1e-10) {
          nzCol = c;
          nzCount++;
          if (nzCount > 1) break;
        }
      }
      if (nzCount === 1 && nzCol >= 0) {
        const vIdx = colVars[nzCol]!;
        const val = row[nCols]! / row[nzCol]!;
        if (!Number.isFinite(val)) continue;
        arena.setVarStartValue(vIdx, val);
        if (typeof arena.setVarFixed === "function") arena.setVarFixed(vIdx, true);
        const litId = arena.addRealLiteral(val);
        if (typeof arena.setVarAttrExpr === "function") {
          arena.setVarAttrExpr(vIdx, VarAttrKind.Start, litId);
        }
        arena.getVarAttrExprIds?.(vIdx)?.set("start", litId);
      }
    }
  };

  const posConstraints: Array<{ terms: Map<number, number>; rhs: number }> = [];
  const velConstraints: Array<{ terms: Map<number, number>; rhs: number }> = [];
  for (const sDep of eliminatedStates) {
    const finalComb = stateComb.get(sDep);
    if (!finalComb) continue;

    // Position constraint: c_0 + sum c_i * s_i = start(sDep)
    if (arena.isVarFixed(sDep) && !explicitInitVars.has(sDep)) {
      let rhs = getResolvedStart(sDep) - finalComb.constant;
      const terms = new Map<number, number>();
      let ok = true;
      for (const [s, c] of finalComb.coeffs) {
        if (Math.abs(c) < 1e-14) continue;
        if (explicitInitVars.has(s)) {
          ok = false;
          break;
        }
        if (arena.isVarFixed(s)) {
          rhs -= c * getResolvedStart(s);
        } else {
          terms.set(s, c);
        }
      }
      if (ok && terms.size > 0) posConstraints.push({ terms, rhs });
    }

    // Velocity constraint: sum c_i * w_i = start(wDep)
    const wDep = derAliasOf.get(sDep);
    if (wDep !== undefined && arena.isVarFixed(wDep) && !explicitInitVars.has(wDep)) {
      let rhs = getResolvedStart(wDep);
      const terms = new Map<number, number>();
      let ok = true;
      for (const [s, c] of finalComb.coeffs) {
        if (Math.abs(c) < 1e-14) continue;
        const w = derAliasOf.get(s);
        if (w === undefined || explicitInitVars.has(w)) {
          ok = false;
          break;
        }
        if (arena.isVarFixed(w)) {
          rhs -= c * getResolvedStart(w);
        } else {
          terms.set(w, c);
        }
      }
      if (ok && terms.size > 0) velConstraints.push({ terms, rhs });
    }
  }
  solveUniqueLinearFixedStarts(posConstraints);
  solveUniqueLinearFixedStarts(velConstraints);
}

/**
 * Transforms bilinear extensive-intensive state product constraints of the form `U = m * u`
 * (where `U` and `m` both appear in `der(...)` and `u` is a continuous intensive property)
 * using the product rule `der(U) = der(m) * u + m * der(u)`. This promotes `u` to the ODE state
 * variable and avoids `0 / 0` division singularities in `u = U / m` when `m -> 0` (e.g. empty tanks).
 */
export function reduceArenaBilinearVolumeStates(
  arena: DAEBuilder,
  parameterVars: Set<number>,
  eliminatedDerVars: Set<number>,
): void {
  const currentDerVars = new Set<number>();
  const scanDer = (exprId: number): void => {
    if (exprId < 0) return;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Der) {
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(argId));
        if (vIdx >= 0 && !eliminatedDerVars.has(vIdx)) {
          currentDerVars.add(vIdx);
        }
      }
      return;
    }
    if (k === ExprKind.Binary) {
      scanDer(arena.getExprLeft(exprId));
      scanDer(arena.getExprRight(exprId));
    } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
      scanDer(arena.getExprLeft(exprId));
    } else if (k === ExprKind.IfElse) {
      scanDer(arena.getExprData1(exprId));
      scanDer(arena.getExprLeft(exprId));
      scanDer(arena.getExprRight(exprId));
    }
  };

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
    scanDer(arena.getEqLhs(eqIdx));
    scanDer(arena.getEqRhs(eqIdx));
  }
  if (currentDerVars.size < 2) return;

  const replaceDerInExpr = (exprId: number, targetVarIdx: number, replacementExprId: number): number => {
    if (exprId < 0) return exprId;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Der) {
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const vIdx = arena.lookupVariable(arena.getExprData1(argId));
        if (vIdx === targetVarIdx) {
          return replacementExprId;
        }
      }
      return exprId;
    }
    switch (kind) {
      case ExprKind.Binary: {
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        const nr = replaceDerInExpr(r, targetVarIdx, replacementExprId);
        if (nl !== l || nr !== r) {
          return arena.addBinaryExpr(arena.getExprData1(exprId), nl, nr);
        }
        return exprId;
      }
      case ExprKind.Negate: {
        const l = arena.getExprLeft(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        return nl !== l ? arena.addNegateExpr(nl) : exprId;
      }
      case ExprKind.Unary: {
        const l = arena.getExprLeft(exprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        return nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
      }
      case ExprKind.IfElse: {
        const cond = arena.getExprData1(exprId);
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nCond = replaceDerInExpr(cond, targetVarIdx, replacementExprId);
        const nl = replaceDerInExpr(l, targetVarIdx, replacementExprId);
        const nr = replaceDerInExpr(r, targetVarIdx, replacementExprId);
        if (nCond !== cond || nl !== l || nr !== r) {
          return arena.addExpression(ExprKind.IfElse, nCond, nl, nr);
        }
        return exprId;
      }
      default:
        return exprId;
    }
  };

  const matchProductEq = (sideA: number, sideB: number): { U: number; m: number; u: number } | null => {
    if (arena.getExprKind(sideA) !== ExprKind.Name) return null;
    if (arena.getExprKind(sideB) !== ExprKind.Binary || arena.getExprData1(sideB) !== BinOp.Mul) {
      return null;
    }
    const f1 = arena.getExprLeft(sideB);
    const f2 = arena.getExprRight(sideB);
    if (arena.getExprKind(f1) !== ExprKind.Name || arena.getExprKind(f2) !== ExprKind.Name) {
      return null;
    }
    const U = arena.lookupVariable(arena.getExprData1(sideA));
    const v1 = arena.lookupVariable(arena.getExprData1(f1));
    const v2 = arena.lookupVariable(arena.getExprData1(f2));
    if (U < 0 || v1 < 0 || v2 < 0) return null;
    if (!currentDerVars.has(U) || arena.isVarFixed(U)) return null;
    const v1IsState = currentDerVars.has(v1);
    const v2IsState = currentDerVars.has(v2);
    if (v1IsState === v2IsState) return null;
    const m = v1IsState ? v1 : v2;
    const u = v1IsState ? v2 : v1;
    if (m === U || u === U) return null;
    if (parameterVars.has(u) || arena.isVarFixed(u) || arena.getVarType(u) !== VarType.Real) {
      return null;
    }
    return { U, m, u };
  };

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
    if (arena.isEqInitial(eqIdx)) continue;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    const matched = matchProductEq(lhs, rhs) ?? matchProductEq(rhs, lhs);
    if (!matched) continue;
    const { U, m, u } = matched;

    eliminatedDerVars.add(U);
    currentDerVars.delete(U);
    currentDerVars.add(u);

    const mNameExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(m));
    const uNameExpr = arena.addExpression(ExprKind.Name, arena.getVarNameId(u));
    const derMExpr = arena.addDerExpr(mNameExpr);
    const derUExpr = arena.addDerExpr(uNameExpr);
    const term1 = arena.addBinaryExpr(BinOp.Mul, derMExpr, uNameExpr);

    const absM = arena.addCallExpr("abs", [mNameExpr]);
    const epsPos = arena.addRealLiteral(1e-2);
    const epsNeg = arena.addRealLiteral(-1e-2);
    const zeroLit = arena.addRealLiteral(0.0);
    const isSmall = arena.addBinaryExpr(BinOp.Lt, absM, epsPos);
    const isNonNeg = arena.addBinaryExpr(BinOp.Gte, mNameExpr, zeroLit);
    const clampedSign = arena.addExpression(ExprKind.IfElse, isNonNeg, epsPos, epsNeg);
    const mSafe = arena.addExpression(ExprKind.IfElse, isSmall, clampedSign, mNameExpr);

    const term2 = arena.addBinaryExpr(BinOp.Mul, mSafe, derUExpr);
    const prodRuleExpr = arena.addBinaryExpr(BinOp.Add, term1, term2);

    for (let k = 0; k < arena.eqCount; k++) {
      if (arena.getEqKind(k) !== EqKind.Simple) continue;
      const kl = arena.getEqLhs(k);
      const kr = arena.getEqRhs(k);
      const nkl = replaceDerInExpr(kl, U, prodRuleExpr);
      const nkr = replaceDerInExpr(kr, U, prodRuleExpr);
      if (nkl !== kl) arena.setEqLhs(k, nkl);
      if (nkr !== kr) arena.setEqRhs(k, nkr);
    }
  }
}

/**
 * Scans all DAE arena equations for `ExprKind.Der` nodes, registers their inner variables
 * in `stateVars` (excluding derivatives already eliminated by kinematic/affine reduction),
 * and ensures a corresponding `der(x)` variable exists in `derivativeVars`.
 */
export function identifyArenaDerivatives(
  arena: DAEBuilder,
  stateVars: Set<number>,
  derivativeVars: Set<number>,
  parameterVars: Set<number>,
  eliminatedDerVars: Set<number>,
): void {
  const scanExpr = (exprId: number) => {
    if (exprId < 0) return;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Der) {
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const nameId = arena.getExprData1(argId);
        // O(1): resolve StringId → name → VarIdx via name index
        const name = arena.interner.resolve(nameId);
        if (name) {
          const varIdx = arena.getVarIdxByName(name);
          if (varIdx !== -1) {
            if (eliminatedDerVars.has(varIdx)) return;

            stateVars.add(varIdx);
            parameterVars.delete(varIdx);
            // O(1): look up derivative variable, or create it if it doesn't exist
            const derName = `der(${name})`;
            let derVarIdx = arena.getVarIdxByName(derName);
            if (derVarIdx === -1) {
              const baseVarType = arena.getVarType(varIdx);
              // The derivative variable always has continuous variability and inherits base causality/type.
              derVarIdx = arena.addVariable(
                derName,
                baseVarType,
                Variability.Continuous,
                arena.getVarCausality(varIdx),
                0.0,
              );
            }
            derivativeVars.add(derVarIdx);
            parameterVars.delete(derVarIdx);
          }
        }
      }
      return;
    }
    switch (kind) {
      case ExprKind.Binary:
        scanExpr(arena.getExprLeft(exprId));
        scanExpr(arena.getExprRight(exprId));
        break;
      case ExprKind.Unary:
      case ExprKind.Negate:
        scanExpr(arena.getExprLeft(exprId));
        break;
      case ExprKind.IfElse:
        scanExpr(arena.getExprData1(exprId));
        scanExpr(arena.getExprLeft(exprId));
        scanExpr(arena.getExprRight(exprId));
        break;
      case ExprKind.Call: {
        const argCount = arena.getExprRight(exprId);
        if (argCount > 0) {
          const firstArg = arena.getExprLeft(exprId);
          for (let a = 0; a < argCount; a++) {
            scanExpr(a === 0 ? firstArg : arena.getExprLeft(exprId + a));
          }
        }
        break;
      }
      case ExprKind.Tuple:
      case ExprKind.ArrayCtor: {
        const count = arena.getExprData1(exprId);
        if (count > 0) {
          const firstElem = arena.getExprLeft(exprId);
          for (let e = 0; e < count; e++) {
            scanExpr(e === 0 ? firstElem : arena.getExprLeft(exprId + e));
          }
        }
        break;
      }
    }
  };

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    scanExpr(arena.getEqLhs(eqIdx));
    scanExpr(arena.getEqRhs(eqIdx));
  }
}

/**
 * Pre-resolves mechanical friction/stiction state variables and associated connector
 * flow variables once during prepare(), avoiding inner-loop string parsing and full-arena scans.
 */
export function prepareArenaFrictionMappings(
  arena: DAEBuilder,
  stateVars: Set<number>,
  parameters: Map<string, number>,
): FrictionStateMapping[] {
  const frictionStateMappings: FrictionStateMapping[] = [];
  const stateStringIds = Array.from(stateVars).map((v) => arena.getVarNameId(v));
  const n = stateStringIds.length;

  const frictionSuffixes = [
    ".locked",
    ".startForward",
    ".startBackward",
    ".sa",
    ".f_c",
    ".tau_c",
    ".v_small",
    ".w_small",
    ".mode",
    ".free",
    ".mu_pos",
    ".cgeo",
    ".F_prop",
    ".F_Coulomb",
  ];

  let hasAnyFrictionIndicator = false;
  for (let vIdx = 0; vIdx < arena.varCount; vIdx++) {
    if (arena.isVarRemoved(vIdx)) continue;
    const vName = arena.getVarName(vIdx);
    for (const suf of frictionSuffixes) {
      if (vName.endsWith(suf)) {
        hasAnyFrictionIndicator = true;
        break;
      }
    }
    if (hasAnyFrictionIndicator) break;
  }

  if (!hasAnyFrictionIndicator) return frictionStateMappings;

  for (let i = 0; i < n; i++) {
    const sId = stateStringIds[i] ?? -1;
    if (sId < 0) continue;
    const name = arena.interner.resolve(sId);
    if (!name) continue;
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx < 0) continue;
    const leaf = name.substring(dotIdx + 1);
    if (leaf !== "v" && leaf !== "w" && leaf !== "v_rel" && leaf !== "w_rel") continue;

    const prefix = name.substring(0, dotIdx);
    let hasFrictionIndicator = false;
    for (const suf of frictionSuffixes) {
      if (arena.getVarIdxByName(prefix + suf) >= 0 || parameters.has(prefix + suf)) {
        hasFrictionIndicator = true;
        break;
      }
    }
    if (!hasFrictionIndicator) continue;

    let flowVarNameId = -1;
    for (let vIdx = 0; vIdx < arena.varCount; vIdx++) {
      if (arena.isVarRemoved(vIdx) || !arena.isVarFlow(vIdx)) continue;
      const vName = arena.getVarName(vIdx);
      if (vName.startsWith(prefix + ".")) {
        flowVarNameId = arena.getVarNameId(vIdx);
        break;
      }
    }
    if (flowVarNameId < 0) {
      const faIdx = arena.getVarIdxByName(`${prefix}.flange_a.f`);
      const faPhiIdx = arena.getVarIdxByName(`${prefix}.flange_a.tau`);
      if (faIdx >= 0) flowVarNameId = arena.getVarNameId(faIdx);
      else if (faPhiIdx >= 0) flowVarNameId = arena.getVarNameId(faPhiIdx);
    }
    if (flowVarNameId >= 0) {
      frictionStateMappings.push({
        stateIndex: i,
        stateId: sId,
        flowVarId: flowVarNameId,
      });
    }
  }
  return frictionStateMappings;
}

/**
 * Projects velocity states of components with dry/rolling friction to rest (0)
 * when the velocity crosses zero or is within regularized friction boundary
 * without an active driving force/torque.
 */
export function projectArenaFrictionRestStates(
  frictionStateMappings: FrictionStateMapping[],
  y0: Float64Array | number[],
  vals: Float64Array,
  _stateIds: number[],
): void {
  if (frictionStateMappings.length === 0) return;

  for (const mapping of frictionStateMappings) {
    const v0 = y0[mapping.stateIndex] ?? 0;
    const v1 = vals[mapping.stateId] ?? 0;
    const crossedZero = (v0 > 1e-9 && v1 <= 0) || (v0 < -1e-9 && v1 >= 0);
    const deceleratingIntoStiction =
      Math.abs(v0) > Math.abs(v1) && ((v0 > 0 && v1 <= 0.005) || (v0 < 0 && v1 >= -0.005) || Math.abs(v1) <= 1e-4);
    if (!crossedZero && !deceleratingIntoStiction) continue;

    const flowVal = vals[mapping.flowVarId] ?? 0;
    if (Math.abs(flowVal) < 1e-3) {
      vals[mapping.stateId] = 0;
    }
  }
}

function traceArenaStateJacobianDeps(
  arena: DAEBuilder,
  executionBlocks: ArenaExecutionBlock[],
  stateStringIds: number[],
): Map<number, Set<number>> {
  const n = stateStringIds.length;
  const stateDeps = new Map<number, Set<number>>();
  for (let j = 0; j < n; j++) {
    stateDeps.set(stateStringIds[j] as number, new Set([j]));
  }

  const visitedExprs = new Set<number>();
  const collectExprDeps = (exprId: number, out: Set<number>): void => {
    if (exprId < 0 || visitedExprs.has(exprId)) return;
    visitedExprs.add(exprId);
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Name) {
      const nid = arena.getExprData1(exprId);
      const deps = stateDeps.get(nid);
      if (deps) {
        for (const s of deps) out.add(s);
      }
      return;
    }
    if (kind === ExprKind.Der) {
      const inner = arena.getExprData1(exprId);
      if (arena.getExprKind(inner) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(inner));
        if (innerName) {
          const derId = arena.interner.intern(`der(${innerName})`);
          const deps = stateDeps.get(derId);
          if (deps) {
            for (const s of deps) out.add(s);
          }
        }
      }
      return;
    }
    if (kind === ExprKind.Binary) {
      collectExprDeps(arena.getExprLeft(exprId), out);
      collectExprDeps(arena.getExprRight(exprId), out);
      return;
    }
    if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      collectExprDeps(arena.getExprLeft(exprId), out);
      return;
    }
    if (kind === ExprKind.IfElse) {
      collectExprDeps(arena.getExprData1(exprId), out);
      collectExprDeps(arena.getExprLeft(exprId), out);
      collectExprDeps(arena.getExprRight(exprId), out);
      return;
    }
    if (kind === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        collectExprDeps(a === 0 ? firstArg : arena.getExprLeft(exprId + a), out);
      }
    }
  };

  for (const block of executionBlocks) {
    if (block.type === "single") {
      visitedExprs.clear();
      const deps = new Set<number>();
      collectExprDeps(block.exprId, deps);
      stateDeps.set(arena.getVarNameId(block.varIdx), deps);
    } else if (block.type === "system") {
      visitedExprs.clear();
      const deps = new Set<number>();
      for (const eqIdx of block.eqIdxs) {
        collectExprDeps(arena.getEqLhs(eqIdx), deps);
        collectExprDeps(arena.getEqRhs(eqIdx), deps);
      }
      for (const vIdx of block.vars) {
        stateDeps.set(arena.getVarNameId(vIdx), deps);
      }
    }
  }

  const eliminatedDerExprs = (arena as SimDAEBuilder)._eliminatedDerExprs;
  if (eliminatedDerExprs) {
    for (const [derNameId, exprId] of eliminatedDerExprs) {
      visitedExprs.clear();
      const deps = new Set<number>();
      collectExprDeps(exprId, deps);
      stateDeps.set(derNameId, deps);
    }
  }

  return stateDeps;
}

/** Structural sparsity pattern of the ODE state Jacobian `df/dy` in both CSR and CCS form. */
export interface ArenaStateJacobianPattern {
  n: number;
  rowPtr: Int32Array;
  colIdx: Int32Array;
  ccs: { row_indices: number[]; col_ptr: number[] };
  nnz: number;
  complete: boolean;
}

/**
 * Computes the structural sparsity pattern of the ODE state Jacobian `df/dy`
 * by propagating state dependencies through `executionBlocks` and `_eliminatedDerExprs`.
 */
export function computeArenaStateJacobianPattern(
  arena: DAEBuilder,
  executionBlocks: ArenaExecutionBlock[],
  stateStringIds: number[],
  derivStringIds: number[],
): ArenaStateJacobianPattern {
  const n = stateStringIds.length;
  const rowPtr = new Int32Array(n + 1);
  if (n === 0) {
    return { n: 0, rowPtr, colIdx: new Int32Array(0), ccs: { row_indices: [], col_ptr: [0] }, nnz: 0, complete: true };
  }

  const stateDeps = traceArenaStateJacobianDeps(arena, executionBlocks, stateStringIds);
  const colsByCol: number[][] = Array.from({ length: n }, () => []);
  const rowLists: number[][] = new Array(n);
  let complete = true;
  let nnz = 0;

  for (let i = 0; i < n; i++) {
    const dDeps = stateDeps.get(derivStringIds[i] as number);
    if (!dDeps) {
      complete = false;
      rowLists[i] = [];
      rowPtr[i + 1] = nnz;
      continue;
    }
    const cols = Array.from(dDeps).sort((a, b) => a - b);
    rowLists[i] = cols;
    nnz += cols.length;
    rowPtr[i + 1] = nnz;
    for (const j of cols) {
      colsByCol[j]!.push(i);
    }
  }

  const colIdx = new Int32Array(nnz);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    for (const j of rowLists[i]!) {
      colIdx[pos++] = j;
    }
  }

  const col_ptr: number[] = [0];
  const row_indices: number[] = [];
  for (let j = 0; j < n; j++) {
    const rows = colsByCol[j]!;
    for (let k = 0; k < rows.length; k++) {
      row_indices.push(rows[k]!);
    }
    col_ptr.push(row_indices.length);
  }

  return { n, rowPtr, colIdx, ccs: { row_indices, col_ptr }, nnz, complete };
}

/**
 * Computes the structural upper (`mu`) and lower (`ml`) bandwidths of the ODE state Jacobian
 * by propagating state dependencies through `executionBlocks`.
 */
export function computeArenaStateJacobianBandwidth(
  arena: DAEBuilder,
  executionBlocks: ArenaExecutionBlock[],
  stateStringIds: number[],
  derivStringIds: number[],
): { mu: number; ml: number } {
  const n = stateStringIds.length;
  if (n <= 1) return { mu: 0, ml: 0 };

  const stateDeps = traceArenaStateJacobianDeps(arena, executionBlocks, stateStringIds);

  let mu = 0;
  let ml = 0;
  for (let i = 0; i < n; i++) {
    const dDeps = stateDeps.get(derivStringIds[i] as number);
    if (!dDeps) continue;
    for (const j of dDeps) {
      if (j > i && j - i > mu) mu = j - i;
      if (i > j && i - j > ml) ml = i - j;
    }
  }
  return { mu, ml };
}
