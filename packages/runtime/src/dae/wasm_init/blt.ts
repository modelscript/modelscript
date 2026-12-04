// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, DAEBuilder, EqKind, ExprKind, StmtKind, VarAttrKind, Variability, VarType } from "../wasm_dae.js";
import {
  canonicalizeScalarizedSubscripts,
  collectExprVarNames,
  expandForEquationArena,
  expandMultiDimIndices,
  extractDerName,
  extractSimpleName,
  flatElements,
  isEqInitialFlag,
} from "./helpers.js";
import type { InitBlock, InitBLTResult } from "./types.js";

function augmentInit(
  eqIdx: number,
  eqDeps: Map<number, Set<string>>,
  matchVarToEq: Map<string, number>,
  matchEqToVar: Map<number, string>,
  visited: Set<string>,
): boolean {
  const deps = eqDeps.get(eqIdx);
  if (!deps) return false;

  for (const v of deps) {
    if (visited.has(v)) continue;
    visited.add(v);

    const prevEq = matchVarToEq.get(v);
    if (prevEq === undefined || augmentInit(prevEq, eqDeps, matchVarToEq, matchEqToVar, visited)) {
      matchVarToEq.set(v, eqIdx);
      matchEqToVar.set(eqIdx, v);
      return true;
    }
  }
  return false;
}

/**
 * Build the initialization BLT from a flattened DAE.
 *
 * @param dae The flattened DAE with initialEquations and variables
 * @returns Ordered sequence of init blocks ready for solving
 */
export function buildInitBLT(dae: DAEBuilder): InitBLTResult {
  const knowns = new Set<string>();
  const discreteVarNames = new Set<string>();
  knowns.add("time");

  const paramWithExprs: { varIdx: number; varName: string; exprId: number }[] = [];
  const varWithExprs: { varIdx: number; varName: string; exprId: number }[] = [];

  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    const varName = dae.getVarName(i);
    const variability = dae.getVarVariability(i);
    const varType = dae.getVarType(i);

    if (variability === Variability.Constant) {
      knowns.add(varName);
      continue;
    }
    if (variability === Variability.Parameter) {
      const exprId = typeof dae.getVarExpression === "function" ? dae.getVarExpression(i) : -1;
      if (typeof exprId === "number" && exprId >= 0) {
        paramWithExprs.push({ varIdx: i, varName, exprId });
        continue;
      }
      if (dae.isVarFixed(i) || dae.hasExplicitVarExpression(i)) {
        knowns.add(varName);
        continue;
      }
    }
    if (dae.isVarFixed(i)) {
      knowns.add(varName);
      continue;
    }
    const varExprId = typeof dae.getVarExpression === "function" ? dae.getVarExpression(i) : -1;
    if (typeof varExprId === "number" && varExprId >= 0 && dae.getVarShape(i).length === 0) {
      varWithExprs.push({ varIdx: i, varName, exprId: varExprId });
    }
    if (varType === VarType.Integer || varType === VarType.Boolean) {
      discreteVarNames.add(varName);
    }
  }

  let paramKnownChanged = true;
  while (paramKnownChanged) {
    paramKnownChanged = false;
    for (const p of paramWithExprs) {
      if (knowns.has(p.varName)) continue;
      const refs = new Set<string>();
      collectExprVarNames(p.exprId, dae, refs);
      let allRefsKnown = true;
      for (const r of refs) {
        if (knowns.has(r)) continue;
        const rIdx = dae.getVarIdxByName(r);
        if (rIdx >= 0) {
          allRefsKnown = false;
          break;
        }
        const bracketPos = r.indexOf("[");
        if (bracketPos > 0) {
          const baseName = r.slice(0, bracketPos);
          if (dae.getVarIdxByName(baseName) >= 0 && !knowns.has(baseName)) {
            allRefsKnown = false;
            break;
          }
        }
      }
      if (allRefsKnown) {
        knowns.add(p.varName);
        paramKnownChanged = true;
      }
    }
  }

  const initEquations: { lhs: number; rhs: number; source: "initial" | "continuous" }[] = [];
  const allDerRefs = new Set<string>();
  const initReferenced = new Set<string>();

  for (const p of paramWithExprs) {
    if (knowns.has(p.varName)) continue;
    if (dae.getVarShape(p.varIdx).length > 0) continue;
    const cl = dae.addNameExpr(p.varName);
    const cr = canonicalizeScalarizedSubscripts(dae, p.exprId);
    initEquations.push({ lhs: cl, rhs: cr, source: "initial" });
    collectExprVarNames(cl, dae, initReferenced);
    collectExprVarNames(cr, dae, initReferenced);
  }

  for (const b of varWithExprs) {
    if (knowns.has(b.varName)) continue;
    const cl = dae.addNameExpr(b.varName);
    const cr = canonicalizeScalarizedSubscripts(dae, b.exprId);
    initEquations.push({ lhs: cl, rhs: cr, source: "continuous" });
  }

  if (dae.initialAlgorithmSections && dae.initialAlgorithmSections.length > 0) {
    for (const sec of dae.initialAlgorithmSections) {
      for (let s = sec.start; s < sec.start + sec.count; s++) {
        if (dae.getStmtKind(s) === StmtKind.Assignment) {
          const lhs = dae.getStmtData1(s);
          const rhs = dae.getStmtLeft(s);
          if (lhs >= 0 && rhs >= 0) {
            initEquations.push({ lhs, rhs, source: "initial" });
            collectExprVarNames(lhs, dae, initReferenced);
            collectExprVarNames(rhs, dae, initReferenced);
          }
        }
      }
    }
  } else if (dae.stmtCount > 0) {
    for (let s = 0; s < dae.stmtCount; s++) {
      if (dae.getStmtKind(s) === StmtKind.Assignment) {
        const lhs = dae.getStmtData1(s);
        const rhs = dae.getStmtLeft(s);
        if (lhs >= 0 && rhs >= 0) {
          initEquations.push({ lhs, rhs, source: "initial" });
          collectExprVarNames(lhs, dae, initReferenced);
          collectExprVarNames(rhs, dae, initReferenced);
        }
      }
    }
  }

  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i)) continue;
    const kind = dae.getEqKind(i);
    const lhs = dae.getEqLhs(i);
    const rhs = dae.getEqRhs(i);
    const isInit = kind === EqKind.InitialSimple || kind === EqKind.InitialFor || isEqInitialFlag(dae, i);
    if (!isInit) continue;

    if (kind === EqKind.InitialSimple || kind === EqKind.Simple || kind === EqKind.Array) {
      const lhsElems = flatElements(lhs, dae);
      const rhsElems = flatElements(rhs, dae);
      const n = Math.max(lhsElems.length, rhsElems.length);
      for (let j = 0; j < n; j++) {
        const l = lhsElems[j] ?? lhsElems[0];
        const r = rhsElems[j] ?? rhsElems[0];
        if (l !== undefined && r !== undefined) {
          const cl = canonicalizeScalarizedSubscripts(dae, l);
          const cr = canonicalizeScalarizedSubscripts(dae, r);
          initEquations.push({ lhs: cl, rhs: cr, source: "initial" });
          collectExprVarNames(cl, dae, initReferenced);
          collectExprVarNames(cr, dae, initReferenced);
        }
      }
    } else if (kind === EqKind.InitialFor || kind === EqKind.For) {
      const expanded = expandForEquationArena(dae, i);
      for (const eq of expanded) {
        initEquations.push({ lhs: eq.lhs, rhs: eq.rhs, source: "initial" });
        collectExprVarNames(eq.lhs, dae, initReferenced);
        collectExprVarNames(eq.rhs, dae, initReferenced);
      }
    }
  }

  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i)) continue;
    const kind = dae.getEqKind(i);
    const lhs = dae.getEqLhs(i);
    const rhs = dae.getEqRhs(i);
    const isInit = kind === EqKind.InitialSimple || kind === EqKind.InitialFor || isEqInitialFlag(dae, i);
    if (isInit || kind === EqKind.When) continue;

    if (kind === EqKind.Array || kind === EqKind.Simple) {
      const eqRefs = new Set<string>();
      collectExprVarNames(lhs, dae, eqRefs);
      collectExprVarNames(rhs, dae, eqRefs);
      for (const r of eqRefs) {
        if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
      }
      if (dae.getExprKind(lhs) === ExprKind.Der) {
        const derTarget = extractDerName(lhs, dae);
        if (!derTarget || !initReferenced.has(`der(${derTarget})`)) {
          continue;
        }
      }
      const lhsElems = flatElements(lhs, dae);
      const rhsElems = flatElements(rhs, dae);
      const n = Math.max(lhsElems.length, rhsElems.length);
      for (let j = 0; j < n; j++) {
        const l = lhsElems[j] ?? lhsElems[0];
        const r = rhsElems[j] ?? rhsElems[0];
        if (l !== undefined && r !== undefined) {
          initEquations.push({
            lhs: canonicalizeScalarizedSubscripts(dae, l),
            rhs: canonicalizeScalarizedSubscripts(dae, r),
            source: "continuous",
          });
        }
      }
    } else if (kind === EqKind.For) {
      const expanded = expandForEquationArena(dae, i);
      for (const eq of expanded) {
        const eqRefs = new Set<string>();
        collectExprVarNames(eq.lhs, dae, eqRefs);
        collectExprVarNames(eq.rhs, dae, eqRefs);
        for (const r of eqRefs) {
          if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
        }
        if (dae.getExprKind(eq.lhs) === ExprKind.Der) {
          const derTarget = extractDerName(eq.lhs, dae);
          if (!derTarget || !initReferenced.has(`der(${derTarget})`)) {
            continue;
          }
        }
        initEquations.push({ lhs: eq.lhs, rhs: eq.rhs, source: "continuous" });
      }
    } else if (kind === EqKind.If) {
      const meta = dae.getIfEquationMeta(i);
      if (
        meta &&
        meta.thenEquations.length > 0 &&
        meta.elseEquations &&
        meta.elseEquations.length === meta.thenEquations.length
      ) {
        const elseIfs = meta.elseIfClauses ?? [];
        if (elseIfs.every((c) => c.bodyEquations.length === meta.thenEquations.length)) {
          const sameLhs = (a: number, b: number) =>
            dae.getExprKind(a) === ExprKind.Name &&
            dae.getExprKind(b) === ExprKind.Name &&
            dae.getExprData1(a) === dae.getExprData1(b);
          const toRes = (eq: { lhsExprId: number; rhsExprId: number }) =>
            dae.addBinaryExpr(
              BinOp.Sub,
              canonicalizeScalarizedSubscripts(dae, eq.lhsExprId),
              canonicalizeScalarizedSubscripts(dae, eq.rhsExprId),
            );
          for (let k = 0; k < meta.thenEquations.length; k++) {
            const tEq = meta.thenEquations[k]!;
            const eEq = meta.elseEquations[k]!;
            if (tEq.kind !== EqKind.Simple || eEq.kind !== EqKind.Simple) continue;
            const allSame =
              sameLhs(tEq.lhsExprId, eEq.lhsExprId) &&
              elseIfs.every((c) => sameLhs(tEq.lhsExprId, c.bodyEquations[k]!.lhsExprId));
            let combinedLhs: number;
            let combinedRhs: number;
            if (allSame) {
              let rhsChain = canonicalizeScalarizedSubscripts(dae, eEq.rhsExprId);
              for (let ci = elseIfs.length - 1; ci >= 0; ci--) {
                rhsChain = dae.addIfElseExpr(
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.conditionExprId),
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.bodyEquations[k]!.rhsExprId),
                  rhsChain,
                );
              }
              combinedLhs = canonicalizeScalarizedSubscripts(dae, tEq.lhsExprId);
              combinedRhs = dae.addIfElseExpr(
                canonicalizeScalarizedSubscripts(dae, meta.conditionExprId),
                canonicalizeScalarizedSubscripts(dae, tEq.rhsExprId),
                rhsChain,
              );
            } else {
              let resChain = toRes(eEq);
              for (let ci = elseIfs.length - 1; ci >= 0; ci--) {
                resChain = dae.addIfElseExpr(
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.conditionExprId),
                  toRes(elseIfs[ci]!.bodyEquations[k]!),
                  resChain,
                );
              }
              combinedLhs = dae.addRealLiteral(0.0);
              combinedRhs = dae.addIfElseExpr(
                canonicalizeScalarizedSubscripts(dae, meta.conditionExprId),
                toRes(tEq),
                resChain,
              );
            }
            const eqRefs = new Set<string>();
            collectExprVarNames(combinedLhs, dae, eqRefs);
            collectExprVarNames(combinedRhs, dae, eqRefs);
            for (const r of eqRefs) {
              if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
            }
            if (dae.getExprKind(combinedLhs) === ExprKind.Der) {
              const derTarget = extractDerName(combinedLhs, dae);
              if (!derTarget || !initReferenced.has(`der(${derTarget})`)) {
                continue;
              }
            }
            initEquations.push({ lhs: combinedLhs, rhs: combinedRhs, source: "continuous" });
          }
        }
      }
    }
  }

  if (initEquations.length === 0) {
    return { blocks: [], knowns, unknowns: new Set(), equationCount: 0, matchedEquationCount: 0 };
  }

  const isResolvableVarName = (n: string): boolean =>
    n.startsWith("der(") ||
    dae.getVarIdxByName(n) >= 0 ||
    Boolean(dae.getNamedArrayShape && dae.getNamedArrayShape(n)?.length);
  let knownAliasChanged = true;
  while (knownAliasChanged) {
    knownAliasChanged = false;
    for (const eq of initEquations) {
      if (eq.source !== "continuous") continue;
      if (dae.getExprKind(eq.lhs) === ExprKind.Name && dae.getExprKind(eq.rhs) === ExprKind.Name) {
        const lName = dae.interner.resolve(dae.getExprData1(eq.lhs)) ?? "";
        const rName = dae.interner.resolve(dae.getExprData1(eq.rhs)) ?? "";
        if (!lName || !rName || lName === rName) continue;
        if (knowns.has(lName) && !knowns.has(rName) && isResolvableVarName(rName)) {
          knowns.add(rName);
          knownAliasChanged = true;
        } else if (knowns.has(rName) && !knowns.has(lName) && isResolvableVarName(lName)) {
          knowns.add(lName);
          knownAliasChanged = true;
        }
      }
    }
  }

  const allReferenced = new Set<string>();
  for (const eq of initEquations) {
    collectExprVarNames(eq.lhs, dae, allReferenced);
    collectExprVarNames(eq.rhs, dae, allReferenced);
  }
  for (const r of allReferenced) {
    if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
  }

  const unknowns = new Set<string>();
  for (const name of allReferenced) {
    if (knowns.has(name)) continue;
    if (
      name.startsWith("der(") ||
      dae.getVarIdxByName(name) >= 0 ||
      Boolean(dae.getNamedArrayShape && dae.getNamedArrayShape(name)?.length)
    ) {
      unknowns.add(name);
    }
  }

  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    const varName = dae.getVarName(i);
    const shape = dae.getVarShape(i);
    if (shape.length > 0 && unknowns.has(varName)) {
      const idxStrings = expandMultiDimIndices(shape);
      for (const idxStr of idxStrings) {
        const elemName = `${varName}[${idxStr}]`;
        if (!knowns.has(elemName)) unknowns.add(elemName);
      }
    }
  }

  const seenSimplePairs = new Set<string>();
  let writeIdx = 0;
  for (let i = 0; i < initEquations.length; i++) {
    const eq = initEquations[i]!;
    const refs = new Set<string>();
    collectExprVarNames(eq.lhs, dae, refs);
    collectExprVarNames(eq.rhs, dae, refs);
    let hasUnknown = false;
    for (const r of refs) {
      if (unknowns.has(r)) {
        hasUnknown = true;
        break;
      }
    }
    if (!hasUnknown) continue;
    if (dae.getExprKind(eq.lhs) === ExprKind.Name && dae.getExprKind(eq.rhs) === ExprKind.Name) {
      const lName = dae.interner.resolve(dae.getExprData1(eq.lhs)) ?? "";
      const rName = dae.interner.resolve(dae.getExprData1(eq.rhs)) ?? "";
      if (lName === rName) continue;
      const pairKey = lName < rName ? `${lName}==${rName}` : `${rName}==${lName}`;
      if (seenSimplePairs.has(pairKey)) continue;
      seenSimplePairs.add(pairKey);
    }
    initEquations[writeIdx++] = eq;
  }
  initEquations.length = writeIdx;

  if (unknowns.size > initEquations.length) {
    // Run a preliminary bipartite matching (initial equations first) so states constrained
    // transitively through algebraic equations (e.g. TransferFunction Init.InitialOutput `y = y_start`)
    // are kept in `unknowns` rather than prematurely frozen at their start values.
    const prelimEqDeps = new Map<number, Set<string>>();
    for (let i = 0; i < initEquations.length; i++) {
      const eq = initEquations[i]!;
      const refs = new Set<string>();
      collectExprVarNames(eq.lhs, dae, refs);
      collectExprVarNames(eq.rhs, dae, refs);
      const filtered = new Set<string>();
      for (const r of refs) {
        if (unknowns.has(r)) filtered.add(r);
      }
      prelimEqDeps.set(i, filtered);
    }
    const prelimMatchVarToEq = new Map<string, number>();
    const prelimMatchEqToVar = new Map<number, string>();
    for (const srcPass of ["initial", "continuous"] as const) {
      for (let u = 0; u < initEquations.length; u++) {
        if (initEquations[u]!.source !== srcPass) continue;
        const visited = new Set<string>();
        augmentInit(u, prelimEqDeps, prelimMatchVarToEq, prelimMatchEqToVar, visited);
      }
    }

    for (const onlyUnmatched of [true, false]) {
      if (unknowns.size <= initEquations.length) break;
      for (const allowExplicitFixedFalse of [false, true]) {
        if (unknowns.size <= initEquations.length) break;
        for (const ref of allDerRefs) {
          if (unknowns.size <= initEquations.length) break;
          if (ref.startsWith("der(") && ref.endsWith(")")) {
            const stateName = ref.slice(4, -1);
            if (initReferenced.has(stateName) || initReferenced.has(ref)) {
              continue;
            }
            if (!unknowns.has(stateName)) continue;
            if (onlyUnmatched && prelimMatchVarToEq.has(stateName)) continue;
            if (!allowExplicitFixedFalse) {
              const vIdx = dae.getVarIdxByName(stateName);
              const hasExplicitFixedFalse =
                vIdx >= 0 &&
                !dae.isVarFixed(vIdx) &&
                (dae.getVarAttrExprId(vIdx, "fixed") !== undefined ||
                  (typeof dae.getVarAttrExpr === "function" && dae.getVarAttrExpr(vIdx, VarAttrKind.Fixed) >= 0));
              if (hasExplicitFixedFalse) continue;
            }
            unknowns.delete(stateName);
            knowns.add(stateName);
          }
        }
      }
    }
  }

  if (unknowns.size === 0) {
    return { blocks: [], knowns, unknowns, equationCount: initEquations.length, matchedEquationCount: 0 };
  }

  const eqDeps = new Map<number, Set<string>>();
  for (let i = 0; i < initEquations.length; i++) {
    const eq = initEquations[i]!;
    const refs = new Set<string>();
    collectExprVarNames(eq.lhs, dae, refs);
    collectExprVarNames(eq.rhs, dae, refs);
    const filtered = new Set<string>();
    for (const r of refs) {
      if (unknowns.has(r)) filtered.add(r);
    }
    eqDeps.set(i, filtered);
  }

  const unknownList = Array.from(unknowns);
  const matchVarToEq = new Map<string, number>();
  const matchEqToVar = new Map<number, string>();

  for (let u = 0; u < initEquations.length; u++) {
    const visited = new Set<string>();
    augmentInit(u, eqDeps, matchVarToEq, matchEqToVar, visited);
  }

  const getVarDeps = (v: string): string[] => {
    const eqIdx = matchVarToEq.get(v);
    if (eqIdx === undefined) return [];
    return Array.from(eqDeps.get(eqIdx) ?? []).filter((dep) => dep !== v);
  };

  let indexCounter = 0;
  const indexMap = new Map<string, number>();
  const lowlinkMap = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongconnect = (v: string): void => {
    indexMap.set(v, indexCounter);
    lowlinkMap.set(v, indexCounter);
    indexCounter++;
    stack.push(v);
    onStack.add(v);

    for (const w of getVarDeps(v)) {
      if (!indexMap.has(w)) {
        strongconnect(w);
        lowlinkMap.set(v, Math.min(lowlinkMap.get(v)!, lowlinkMap.get(w)!));
      } else if (onStack.has(w)) {
        lowlinkMap.set(v, Math.min(lowlinkMap.get(v)!, indexMap.get(w)!));
      }
    }

    if (lowlinkMap.get(v) === indexMap.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        const popped = stack.pop();
        if (popped === undefined) break;
        w = popped;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      sccs.push(scc);
    }
  };

  for (const v of unknownList) {
    if (matchVarToEq.has(v) && !indexMap.has(v)) {
      strongconnect(v);
    }
  }

  const blocks: InitBlock[] = [];
  const solvedVars = new Set<string>();

  const hasUnsolvedDeps = (deps: Set<string>, exclude: string): boolean => {
    for (const d of deps) {
      if (d !== exclude && !solvedVars.has(d)) return true;
    }
    return false;
  };

  for (const scc of sccs) {
    if (scc.length === 1) {
      const varName = scc[0]!;
      const eqIdx = matchVarToEq.get(varName);
      if (eqIdx === undefined) continue;
      const eq = initEquations[eqIdx]!;
      const deps = eqDeps.get(eqIdx) ?? new Set();

      const lhsName = extractSimpleName(eq.lhs, dae);
      const rhsName = extractSimpleName(eq.rhs, dae);
      const derLhs = extractDerName(eq.lhs, dae);
      const derRhs = extractDerName(eq.rhs, dae);

      const lhsRefs = new Set<string>();
      collectExprVarNames(eq.lhs, dae, lhsRefs);
      const rhsRefs = new Set<string>();
      collectExprVarNames(eq.rhs, dae, rhsRefs);

      if (lhsName === varName && !rhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
        blocks.push({ type: "explicit", target: varName, expr: eq.rhs });
        solvedVars.add(varName);
      } else if (rhsName === varName && !lhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
        blocks.push({ type: "explicit", target: varName, expr: eq.lhs });
        solvedVars.add(varName);
      } else if (derLhs && `der(${derLhs})` === varName && !rhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
        blocks.push({ type: "explicit", target: varName, expr: eq.rhs });
        solvedVars.add(varName);
      } else if (derRhs && `der(${derRhs})` === varName && !lhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
        blocks.push({ type: "explicit", target: varName, expr: eq.lhs });
        solvedVars.add(varName);
      } else {
        blocks.push({
          type: "implicit",
          unknowns: [varName],
          equations: [{ lhs: eq.lhs, rhs: eq.rhs }],
          hasDiscreteVars: discreteVarNames.has(varName),
        });
        solvedVars.add(varName);
      }
    } else {
      const loopEqs: { lhs: number; rhs: number }[] = [];
      let hasDiscrete = false;
      for (const v of scc) {
        const eqIdx = matchVarToEq.get(v);
        if (eqIdx !== undefined) {
          const eq = initEquations[eqIdx]!;
          loopEqs.push({ lhs: eq.lhs, rhs: eq.rhs });
        }
        if (discreteVarNames.has(v)) hasDiscrete = true;
        solvedVars.add(v);
      }
      blocks.push({
        type: "implicit",
        unknowns: scc,
        equations: loopEqs,
        hasDiscreteVars: hasDiscrete,
      });
    }
  }

  return {
    blocks,
    knowns,
    unknowns,
    equationCount: initEquations.length,
    matchedEquationCount: matchVarToEq.size,
  };
}
