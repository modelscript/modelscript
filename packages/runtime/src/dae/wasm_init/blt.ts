// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  VarAttrKind,
  Variability,
  VarType,
} from "../wasm_dae.js";
import {
  analyzeAlgorithmSection,
  canonicalizeScalarizedSubscripts,
  collectExprVarNames,
  expandArrayExprForCount,
  expandForEquationArena,
  expandMultiDimIndices,
  exprStructuralKey,
  extractDerName,
  extractPreName,
  extractSimpleName,
  flatElements,
  getScalarizedRecordVarsMap,
  getScalarizedShapeMap,
  isEqInitialFlag,
} from "./helpers.js";
import type { InitBlock, InitBLTResult } from "./types.js";

function augmentInit(
  eqIdx: number,
  eqDeps: Map<number, Set<string>>,
  matchVarToEq: Map<string, number>,
  matchEqToVar: Map<number, string>,
  visited: Set<string>,
  blockedVars?: Set<string>,
): boolean {
  const deps = eqDeps.get(eqIdx);
  if (!deps) return false;

  for (const v of deps) {
    if (visited.has(v) || blockedVars?.has(v)) continue;
    visited.add(v);

    const prevEq = matchVarToEq.get(v);
    if (prevEq === undefined || augmentInit(prevEq, eqDeps, matchVarToEq, matchEqToVar, visited, blockedVars)) {
      matchVarToEq.set(v, eqIdx);
      matchEqToVar.set(eqIdx, v);
      return true;
    }
  }
  return false;
}

interface AlgSectionEntry {
  sectionStart: number;
  sectionCount: number;
  targets: string[];
  inputs: string[];
  isInitial: boolean;
}

function buildRecordFieldSubscripts(dae: DAEBuilder, relPath: string): number[] {
  const subs: number[] = [];
  for (const seg of relPath.split(".")) {
    const lb = seg.indexOf("[");
    if (lb > 0 && seg.endsWith("]")) {
      subs.push(dae.addStringLiteral(seg.slice(0, lb)));
      for (const idxStr of seg.slice(lb + 1, -1).split(",")) {
        const idx = Number.parseInt(idxStr.trim(), 10);
        if (Number.isFinite(idx)) subs.push(dae.addIntLiteral(idx));
      }
    } else {
      subs.push(dae.addStringLiteral(seg));
    }
  }
  return subs;
}

function buildRecordFieldRhs(dae: DAEBuilder, rhs: number, relPath: string): number {
  const kind = dae.getExprKind(rhs);
  if (kind === ExprKind.Name) {
    const otherRec = dae.interner.resolve(dae.getExprData1(rhs));
    if (otherRec) {
      const candidate = `${otherRec}.${relPath}`;
      if (dae.getVarIdxByName(candidate) >= 0) {
        return dae.addNameExpr(candidate);
      }
    }
  } else if (kind === ExprKind.IfElse) {
    return dae.addIfElseExpr(
      dae.getExprData1(rhs),
      buildRecordFieldRhs(dae, dae.getExprLeft(rhs), relPath),
      buildRecordFieldRhs(dae, dae.getExprRight(rhs), relPath),
    );
  }
  return dae.addSubscriptExpr(rhs, buildRecordFieldSubscripts(dae, relPath));
}

function flattenEquationPair(
  dae: DAEBuilder,
  lhs: number,
  rhs: number,
  scalarShapes: Map<string, number[]>,
  recordVars: Map<string, string[]>,
  canonMemo: Map<number, number>,
): { lhs: number; rhs: number }[] {
  const out: { lhs: number; rhs: number }[] = [];
  const pushPair = (l: number, r: number): void => {
    out.push({
      lhs: canonicalizeScalarizedSubscripts(dae, l, canonMemo),
      rhs: canonicalizeScalarizedSubscripts(dae, r, canonMemo),
    });
  };

  if (dae.getExprKind(lhs) === ExprKind.Tuple && dae.getExprKind(rhs) === ExprKind.Call) {
    const tupleCount = dae.getExprData1(lhs);
    const firstSlot = dae.getExprLeft(lhs);
    for (let k = 0; k < tupleCount; k++) {
      const slotLhs = k === 0 ? firstSlot : dae.getExprLeft(lhs + k);
      const slotRhs = dae.addSubscriptExpr(rhs, [dae.addIntLiteral(k + 1)]);
      out.push(...flattenEquationPair(dae, slotLhs, slotRhs, scalarShapes, recordVars, canonMemo));
    }
    return out;
  }

  if (dae.getExprKind(lhs) === ExprKind.Name) {
    const lhsName = dae.interner.resolve(dae.getExprData1(lhs));
    if (lhsName) {
      const varIdx = dae.getVarIdxByName(lhsName);
      const arrShape =
        varIdx >= 0
          ? dae.getVarShape(varIdx)
          : (dae.getNamedArrayShape?.(lhsName) ?? scalarShapes.get(lhsName) ?? []);
      if (arrShape.length > 0 && flatElements(rhs, dae).length === 1) {
        const rhsKind = dae.getExprKind(rhs);
        const isCallableOrSubscripted =
          rhsKind === ExprKind.Call ||
          (rhsKind === ExprKind.Subscript && dae.getExprKind(dae.getExprData1(rhs)) === ExprKind.Call);
        if (isCallableOrSubscripted) {
          for (const idxStr of expandMultiDimIndices(arrShape)) {
            const elemName = `${lhsName}[${idxStr}]`;
            const elemLhs =
              dae.getVarIdxByName(elemName) >= 0
                ? dae.addNameExpr(elemName)
                : dae.addSubscriptExpr(
                    lhs,
                    idxStr.split(",").map((s) => dae.addIntLiteral(Number.parseInt(s, 10))),
                  );
            const idxExprs = idxStr.split(",").map((s) => dae.addIntLiteral(Number.parseInt(s, 10)));
            pushPair(elemLhs, dae.addSubscriptExpr(rhs, idxExprs));
          }
          return out;
        }
      }
      const fields = varIdx < 0 && arrShape.length === 0 ? recordVars.get(lhsName) : undefined;
      if (fields && fields.length > 0) {
        for (const fieldVar of fields) {
          const relPath = fieldVar.slice(lhsName.length + 1);
          pushPair(dae.addNameExpr(fieldVar), buildRecordFieldRhs(dae, rhs, relPath));
        }
        return out;
      }
    }
  }

  let lhsElems = flatElements(lhs, dae);
  let rhsElems = flatElements(rhs, dae);
  if (lhsElems.length > 1 && rhsElems.length === 1) {
    rhsElems = expandArrayExprForCount(rhs, lhsElems.length, dae);
  } else if (rhsElems.length > 1 && lhsElems.length === 1) {
    lhsElems = expandArrayExprForCount(lhs, rhsElems.length, dae);
  }
  const n = Math.max(lhsElems.length, rhsElems.length);
  for (let j = 0; j < n; j++) {
    const l = lhsElems[j] ?? lhsElems[0];
    const r = rhsElems[j] ?? rhsElems[0];
    if (l !== undefined && r !== undefined) {
      pushPair(l, r);
    }
  }
  return out;
}

function getStartAttrExprId(dae: DAEBuilder, varIdx: number): number {
  const attrMapId = typeof dae.getVarAttrExprId === "function" ? dae.getVarAttrExprId(varIdx, "start") : undefined;
  if (typeof attrMapId === "number" && attrMapId >= 0) return attrMapId;
  if (typeof dae.getVarAttrExpr === "function") {
    const wasmAttr = dae.getVarAttrExpr(varIdx, VarAttrKind.Start);
    if (typeof wasmAttr === "number" && wasmAttr > 0) return wasmAttr;
  }
  return -1;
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
  const fixedWithStartExprs: { varIdx: number; varName: string; exprId: number }[] = [];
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
      const explicitExprId =
        typeof dae.getExplicitVarExpression === "function"
          ? dae.getExplicitVarExpression(i)
          : dae.hasExplicitVarExpression(i)
            ? dae.getVarExpression(i)
            : undefined;
      if (typeof explicitExprId === "number" && explicitExprId >= 0) {
        paramWithExprs.push({ varIdx: i, varName, exprId: explicitExprId });
        continue;
      }
      if (dae.isVarFixed(i)) {
        const startExprId = getStartAttrExprId(dae, i);
        if (startExprId >= 0) {
          const refs = new Set<string>();
          collectExprVarNames(startExprId, dae, refs);
          if (refs.size > 0) {
            paramWithExprs.push({ varIdx: i, varName, exprId: startExprId });
            continue;
          }
        }
        knowns.add(varName);
        continue;
      }
      // fixed=false parameter without explicit binding: unknown solved at t=0
      if (varType === VarType.Integer || varType === VarType.Boolean) {
        discreteVarNames.add(varName);
      }
      continue;
    }

    if (dae.isVarFixed(i)) {
      const startExprId = getStartAttrExprId(dae, i);
      if (startExprId >= 0) {
        const refs = new Set<string>();
        collectExprVarNames(startExprId, dae, refs);
        const isPureSelfRef = refs.size === 1 && refs.has(varName) && dae.getExprKind(startExprId) === ExprKind.Name;
        if (refs.size > 0 && !isPureSelfRef) {
          let allRefsActive = true;
          for (const r of refs) {
            if (r === "time") continue;
            const lookup = r.startsWith("der(") && r.endsWith(")") ? r.slice(4, -1) : r;
            const rIdx = dae.getVarIdxByName(lookup);
            if (rIdx >= 0) {
              if (dae.isVarRemoved(rIdx)) {
                allRefsActive = false;
                break;
              }
            } else {
              const bPos = lookup.indexOf("[");
              const baseIdx = bPos > 0 ? dae.getVarIdxByName(lookup.slice(0, bPos)) : -1;
              if (baseIdx < 0 || dae.isVarRemoved(baseIdx)) {
                allRefsActive = false;
                break;
              }
            }
          }
          if (allRefsActive) {
            fixedWithStartExprs.push({ varIdx: i, varName, exprId: startExprId });
            continue;
          }
        }
      }
      knowns.add(varName);
      continue;
    }

    const varExprId =
      typeof dae.getExplicitVarExpression === "function"
        ? dae.getExplicitVarExpression(i)
        : typeof dae.getVarExpression === "function"
          ? dae.getVarExpression(i)
          : -1;
    if (typeof varExprId === "number" && varExprId >= 0 && dae.getVarShape(i).length === 0) {
      varWithExprs.push({ varIdx: i, varName, exprId: varExprId });
    }
    if (varType === VarType.Integer || varType === VarType.Boolean) {
      discreteVarNames.add(varName);
    }
  }

  // Precompute referenced names once before fixed-point propagation.
  const paramRefsList = paramWithExprs.map((p) => {
    const refs = new Set<string>();
    collectExprVarNames(p.exprId, dae, refs);
    return Array.from(refs);
  });
  const fixedRefsList = fixedWithStartExprs.map((f) => {
    const refs = new Set<string>();
    collectExprVarNames(f.exprId, dae, refs);
    return Array.from(refs);
  });

  // Fixed-point propagation for parameters and fixed=true variables whose start/binding
  // expressions depend only on already-known quantities.
  let paramKnownChanged = true;
  while (paramKnownChanged) {
    paramKnownChanged = false;
    for (let pi = 0; pi < paramWithExprs.length; pi++) {
      const p = paramWithExprs[pi]!;
      if (knowns.has(p.varName)) continue;
      let allKnown = true;
      for (const r of paramRefsList[pi]!) {
        if (knowns.has(r)) continue;
        const rIdx = dae.getVarIdxByName(r);
        if (rIdx >= 0) {
          allKnown = false;
          break;
        }
        const bracketPos = r.indexOf("[");
        if (bracketPos > 0 && dae.getVarIdxByName(r.slice(0, bracketPos)) >= 0 && !knowns.has(r.slice(0, bracketPos))) {
          allKnown = false;
          break;
        }
      }
      if (allKnown) {
        knowns.add(p.varName);
        paramKnownChanged = true;
      }
    }
    for (let fi = 0; fi < fixedWithStartExprs.length; fi++) {
      const f = fixedWithStartExprs[fi]!;
      if (knowns.has(f.varName)) continue;
      // Only fold into `knowns` directly when every ref is a parameter/constant (already
      // evaluated by initializeArenaEnvironment into valuesByStringId); non-param refs
      // must remain explicit initial equations so they evaluate after their targets.
      let allParamOrConstKnown = true;
      for (const r of fixedRefsList[fi]!) {
        if (r === "time") continue;
        if (!knowns.has(r)) {
          allParamOrConstKnown = false;
          break;
        }
        const rIdx = dae.getVarIdxByName(r);
        if (rIdx >= 0) {
          const rv = dae.getVarVariability(rIdx);
          if (rv !== Variability.Constant && rv !== Variability.Parameter) {
            allParamOrConstKnown = false;
            break;
          }
        }
      }
      if (allParamOrConstKnown) {
        knowns.add(f.varName);
        paramKnownChanged = true;
      }
    }
  }

  const initEquations: {
    lhs: number;
    rhs: number;
    source: "initial" | "continuous";
    lhsRefs?: Set<string>;
    rhsRefs?: Set<string>;
  }[] = [];
  const algSections: AlgSectionEntry[] = [];
  const allDerRefs = new Set<string>();
  const initReferenced = new Set<string>();
  const initRefVisited = new Set<number>();
  const canonMemo = new Map<number, number>();
  const derScanRefs = new Set<string>();
  const derScanVisited = new Set<number>();

  for (const p of paramWithExprs) {
    if (knowns.has(p.varName)) continue;
    if (dae.getVarShape(p.varIdx).length > 0) continue;
    const cl = dae.addNameExpr(p.varName);
    const cr = canonicalizeScalarizedSubscripts(dae, p.exprId, canonMemo);
    initEquations.push({ lhs: cl, rhs: cr, source: "initial" });
    collectExprVarNames(cl, dae, initReferenced, initRefVisited);
    collectExprVarNames(cr, dae, initReferenced, initRefVisited);
  }

  for (const f of fixedWithStartExprs) {
    if (knowns.has(f.varName)) continue;
    if (dae.getVarShape(f.varIdx).length > 0) continue;
    const cl = dae.addNameExpr(f.varName);
    const cr = canonicalizeScalarizedSubscripts(dae, f.exprId, canonMemo);
    initEquations.push({ lhs: cl, rhs: cr, source: "initial" });
    collectExprVarNames(cl, dae, initReferenced, initRefVisited);
    collectExprVarNames(cr, dae, initReferenced, initRefVisited);
  }

  const initAlgSecs = dae.initialAlgorithmSections ?? [];
  const regAlgSecs = dae.algorithmSections ?? [];

  if (initAlgSecs.length > 0) {
    for (const sec of initAlgSecs) {
      const analysis = analyzeAlgorithmSection(dae, sec.start, sec.count, true);
      if (
        !analysis.hasControlFlowOrMultiAssign &&
        analysis.simpleAssignments.length > 0 &&
        analysis.simpleAssignments.length === analysis.targets.length
      ) {
        for (const a of analysis.simpleAssignments) {
          const cl = canonicalizeScalarizedSubscripts(dae, a.lhs, canonMemo);
          const cr = canonicalizeScalarizedSubscripts(dae, a.rhs, canonMemo);
          initEquations.push({ lhs: cl, rhs: cr, source: "initial" });
          collectExprVarNames(cl, dae, initReferenced, initRefVisited);
          collectExprVarNames(cr, dae, initReferenced, initRefVisited);
        }
      } else if (analysis.targets.length > 0) {
        for (const t of analysis.targets) initReferenced.add(t);
        for (const inp of analysis.inputs) initReferenced.add(inp);
        algSections.push({
          sectionStart: sec.start,
          sectionCount: sec.count,
          targets: analysis.targets,
          inputs: analysis.inputs,
          isInitial: true,
        });
      }
    }
  }

  if (regAlgSecs.length > 0) {
    for (const sec of regAlgSecs) {
      const analysis = analyzeAlgorithmSection(dae, sec.start, sec.count, false);
      if (analysis.targets.length > 0) {
        algSections.push({
          sectionStart: sec.start,
          sectionCount: sec.count,
          targets: analysis.targets,
          inputs: analysis.inputs,
          isInitial: false,
        });
      }
    }
  }

  if (initAlgSecs.length === 0 && regAlgSecs.length === 0 && dae.stmtCount > 0) {
    for (let s = 0; s < dae.stmtCount; s++) {
      if (dae.getStmtKind(s) === StmtKind.Assignment) {
        const lhs = dae.getStmtData1(s);
        const rhs = dae.getStmtLeft(s);
        if (lhs >= 0 && rhs >= 0) {
          initEquations.push({ lhs, rhs, source: "initial" });
          collectExprVarNames(lhs, dae, initReferenced, initRefVisited);
          collectExprVarNames(rhs, dae, initReferenced, initRefVisited);
        }
      }
    }
  }

  const scalarShapes = getScalarizedShapeMap(dae);
  const recordVars = getScalarizedRecordVarsMap(dae);
  const compositeMembers = new Map<string, string[]>();

  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i)) continue;
    const kind = dae.getEqKind(i);
    const lhs = dae.getEqLhs(i);
    const rhs = dae.getEqRhs(i);
    const isInit = kind === EqKind.InitialSimple || kind === EqKind.InitialFor || isEqInitialFlag(dae, i);
    if (!isInit) continue;

    if (kind === EqKind.InitialSimple || kind === EqKind.Simple || kind === EqKind.Array) {
      for (const pair of flattenEquationPair(dae, lhs, rhs, scalarShapes, recordVars, canonMemo)) {
        initEquations.push({ lhs: pair.lhs, rhs: pair.rhs, source: "initial" });
        collectExprVarNames(pair.lhs, dae, initReferenced, initRefVisited);
        collectExprVarNames(pair.rhs, dae, initReferenced, initRefVisited);
      }
    } else if (kind === EqKind.InitialFor || kind === EqKind.For) {
      const expanded = expandForEquationArena(dae, i);
      for (const eq of expanded) {
        initEquations.push({ lhs: eq.lhs, rhs: eq.rhs, source: "initial" });
        collectExprVarNames(eq.lhs, dae, initReferenced, initRefVisited);
        collectExprVarNames(eq.rhs, dae, initReferenced, initRefVisited);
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
      collectExprVarNames(lhs, dae, derScanRefs, derScanVisited);
      collectExprVarNames(rhs, dae, derScanRefs, derScanVisited);
      for (const pair of flattenEquationPair(dae, lhs, rhs, scalarShapes, recordVars, canonMemo)) {
        initEquations.push({ lhs: pair.lhs, rhs: pair.rhs, source: "continuous" });
      }
    } else if (kind === EqKind.For) {
      const expanded = expandForEquationArena(dae, i);
      for (const eq of expanded) {
        collectExprVarNames(eq.lhs, dae, derScanRefs, derScanVisited);
        collectExprVarNames(eq.rhs, dae, derScanRefs, derScanVisited);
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
              canonicalizeScalarizedSubscripts(dae, eq.lhsExprId, canonMemo),
              canonicalizeScalarizedSubscripts(dae, eq.rhsExprId, canonMemo),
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
              let rhsChain = canonicalizeScalarizedSubscripts(dae, eEq.rhsExprId, canonMemo);
              for (let ci = elseIfs.length - 1; ci >= 0; ci--) {
                rhsChain = dae.addIfElseExpr(
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.conditionExprId, canonMemo),
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.bodyEquations[k]!.rhsExprId, canonMemo),
                  rhsChain,
                );
              }
              combinedLhs = canonicalizeScalarizedSubscripts(dae, tEq.lhsExprId, canonMemo);
              combinedRhs = dae.addIfElseExpr(
                canonicalizeScalarizedSubscripts(dae, meta.conditionExprId, canonMemo),
                canonicalizeScalarizedSubscripts(dae, tEq.rhsExprId, canonMemo),
                rhsChain,
              );
            } else {
              let resChain = toRes(eEq);
              for (let ci = elseIfs.length - 1; ci >= 0; ci--) {
                resChain = dae.addIfElseExpr(
                  canonicalizeScalarizedSubscripts(dae, elseIfs[ci]!.conditionExprId, canonMemo),
                  toRes(elseIfs[ci]!.bodyEquations[k]!),
                  resChain,
                );
              }
              combinedLhs = dae.addRealLiteral(0.0);
              combinedRhs = dae.addIfElseExpr(
                canonicalizeScalarizedSubscripts(dae, meta.conditionExprId, canonMemo),
                toRes(tEq),
                resChain,
              );
            }
            collectExprVarNames(combinedLhs, dae, derScanRefs, derScanVisited);
            collectExprVarNames(combinedRhs, dae, derScanRefs, derScanVisited);
            initEquations.push({ lhs: combinedLhs, rhs: combinedRhs, source: "continuous" });
          }
        }
      }
    }
  }
  for (const r of derScanRefs) {
    if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
  }

  for (const b of varWithExprs) {
    if (knowns.has(b.varName)) continue;
    const cl = dae.addNameExpr(b.varName);
    const cr = canonicalizeScalarizedSubscripts(dae, b.exprId, canonMemo);
    initEquations.push({ lhs: cl, rhs: cr, source: "continuous" });
  }

  if (initEquations.length === 0 && algSections.length === 0) {
    return { blocks: [], knowns, unknowns: new Set(), equationCount: 0, matchedEquationCount: 0 };
  }

  const allReferenced = new Set<string>();
  const allRefVisited = new Set<number>();
  for (const eq of initEquations) {
    collectExprVarNames(eq.lhs, dae, allReferenced, allRefVisited);
    collectExprVarNames(eq.rhs, dae, allReferenced, allRefVisited);
  }
  for (const sec of algSections) {
    for (const t of sec.targets) allReferenced.add(t);
    for (const inp of sec.inputs) allReferenced.add(inp);
  }
  for (const r of allReferenced) {
    if (r.startsWith("der(") && r.endsWith(")")) allDerRefs.add(r);
  }

  const unknowns = new Set<string>();
  const ensureCompositeMembers = (name: string): string[] | undefined => {
    const existing = compositeMembers.get(name);
    if (existing) return existing;
    const shape = dae.getNamedArrayShape?.(name) ?? scalarShapes.get(name);
    if (shape && shape.length > 0) {
      const members = expandMultiDimIndices(shape).map((idxStr) => `${name}[${idxStr}]`);
      compositeMembers.set(name, members);
      return members;
    }
    const fields = recordVars.get(name);
    if (fields && fields.length > 0) {
      compositeMembers.set(name, fields);
      return fields;
    }
    return undefined;
  };

  for (const name of allReferenced) {
    if (knowns.has(name)) continue;
    if (name.startsWith("der(") || (name.startsWith("pre(") && initReferenced.has(name))) {
      unknowns.add(name);
      continue;
    }
    const vIdx = dae.getVarIdxByName(name);
    if (vIdx >= 0) {
      const shape = dae.getVarShape(vIdx);
      if (shape.length === 0) {
        unknowns.add(name);
      } else {
        const members = expandMultiDimIndices(shape).map((idxStr) => `${name}[${idxStr}]`);
        compositeMembers.set(name, members);
        for (const elemName of members) {
          if (!knowns.has(elemName)) unknowns.add(elemName);
        }
      }
      continue;
    }
    const members = ensureCompositeMembers(name);
    if (members) {
      for (const m of members) {
        if (!knowns.has(m)) unknowns.add(m);
      }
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

  const expandAlgNames = (list: string[]): string[] => {
    const expanded: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const members = ensureCompositeMembers(item);
      if (members) {
        for (const m of members) {
          if (!seen.has(m)) {
            seen.add(m);
            expanded.push(m);
          }
        }
      } else if (!seen.has(item)) {
        seen.add(item);
        expanded.push(item);
      }
    }
    return expanded;
  };
  for (const sec of algSections) {
    sec.targets = expandAlgNames(sec.targets);
    sec.inputs = expandAlgNames(sec.inputs);
  }

  const seenContinuousKeys = new Set<string>();
  const exprKeyMemo = new Map<number, string>();
  const exprKeyIntern = new Map<string, string>();
  let writeIdx = 0;
  for (let i = 0; i < initEquations.length; i++) {
    const eq = initEquations[i]!;
    const lhsRefs = new Set<string>();
    const rhsRefs = new Set<string>();
    collectExprVarNames(eq.lhs, dae, lhsRefs);
    collectExprVarNames(eq.rhs, dae, rhsRefs);
    const refHasUnknown = (r: string): boolean => {
      if (unknowns.has(r)) return true;
      const members = compositeMembers.get(r);
      return members ? members.some((m) => unknowns.has(m)) : false;
    };
    let hasUnknown = false;
    for (const r of lhsRefs) {
      if (refHasUnknown(r)) {
        hasUnknown = true;
        break;
      }
    }
    if (!hasUnknown) {
      for (const r of rhsRefs) {
        if (refHasUnknown(r)) {
          hasUnknown = true;
          break;
        }
      }
    }
    if (!hasUnknown) continue;

    const lKey = exprStructuralKey(dae, eq.lhs, 0, exprKeyMemo, exprKeyIntern);
    const rKey = exprStructuralKey(dae, eq.rhs, 0, exprKeyMemo, exprKeyIntern);
    if (lKey === rKey) continue;

    if (eq.source === "continuous") {
      const pairKey = lKey < rKey ? `${lKey}==${rKey}` : `${rKey}==${lKey}`;
      if (seenContinuousKeys.has(pairKey)) continue;
      seenContinuousKeys.add(pairKey);
    }

    eq.lhsRefs = lhsRefs;
    eq.rhsRefs = rhsRefs;
    initEquations[writeIdx++] = eq;
  }
  initEquations.length = writeIdx;

  // Build algorithm target slots for sections that have unknown targets
  interface AlgTargetSlot {
    algIdx: number;
    target: string;
    isInitial: boolean;
  }
  const algTargetSlots: AlgTargetSlot[] = [];
  for (let ai = 0; ai < algSections.length; ai++) {
    const sec = algSections[ai]!;
    const activeTargets = sec.targets.filter((t) => unknowns.has(t));
    sec.targets = activeTargets;
    for (const t of activeTargets) {
      algTargetSlots.push({ algIdx: ai, target: t, isInitial: sec.isInitial });
    }
  }

  const totalEffectiveEquations = initEquations.length + algTargetSlots.length;

  const buildEqDepsMap = (eqHasDerOut: Uint8Array): Map<number, Set<string>> => {
    const map = new Map<number, Set<string>>();
    for (let i = 0; i < initEquations.length; i++) {
      const eq = initEquations[i]!;
      const derFirst: string[] = [];
      const nonDer: string[] = [];
      const addSideRefs = (sideRefs: Set<string>) => {
        for (const r of sideRefs) {
          if (unknowns.has(r)) {
            if (r.startsWith("der(") && r.endsWith(")")) {
              derFirst.push(r);
              eqHasDerOut[i] = 1;
            } else {
              nonDer.push(r);
            }
          } else {
            const members = compositeMembers.get(r);
            if (members) {
              for (const m of members) {
                if (unknowns.has(m)) nonDer.push(m);
              }
            }
          }
        }
      };
      if (eq.lhsRefs && eq.rhsRefs) {
        addSideRefs(eq.lhsRefs);
        addSideRefs(eq.rhsRefs);
      } else {
        const refs = new Set<string>();
        collectExprVarNames(eq.lhs, dae, refs);
        collectExprVarNames(eq.rhs, dae, refs);
        addSideRefs(refs);
      }
      map.set(i, new Set([...derFirst, ...nonDer]));
    }
    return map;
  };

  if (unknowns.size > totalEffectiveEquations) {
    // 3-pass preliminary bipartite matching:
    //   1) initial equations & initial algorithm targets
    //   2) continuous algebraic/state equations WITHOUT der(...) & continuous algorithm targets
    //   3) continuous equations WITH der(...), prioritizing matching der(...) variables
    // This ensures states constrained by algebraic/conservation equations (e.g. `m = rho * A * h`)
    // remain in `unknowns` while unconstrained states cleanly fall back to their start values.
    const eqHasDer = new Uint8Array(initEquations.length);
    const prelimEqDeps = buildEqDepsMap(eqHasDer);
    for (let si = 0; si < algTargetSlots.length; si++) {
      const slot = algTargetSlots[si]!;
      prelimEqDeps.set(initEquations.length + si, new Set([slot.target]));
    }

    const prelimMatchVarToEq = new Map<string, number>();
    const prelimMatchEqToVar = new Map<number, string>();

    const runPrelimPass = (predicate: (idx: number) => boolean) => {
      for (let u = 0; u < initEquations.length + algTargetSlots.length; u++) {
        if (!predicate(u)) continue;
        const visited = new Set<string>();
        augmentInit(u, prelimEqDeps, prelimMatchVarToEq, prelimMatchEqToVar, visited);
      }
    };

    runPrelimPass((u) =>
      u < initEquations.length
        ? initEquations[u]!.source === "initial"
        : algTargetSlots[u - initEquations.length]!.isInitial,
    );
    runPrelimPass((u) =>
      u < initEquations.length
        ? initEquations[u]!.source === "continuous" && eqHasDer[u] === 0
        : !algTargetSlots[u - initEquations.length]!.isInitial,
    );
    // Variables matched to initial or non-der algebraic continuous equations (e.g. m = d*V,
    // u = h - R*T) must never be frozen in Pass A/C, because turning them into fixed knowns
    // leaves their algebraic defining equation unsatisfiable.
    const algebraicallyMatchedVars = new Set<string>(prelimMatchVarToEq.keys());
    runPrelimPass((u) => u < initEquations.length && initEquations[u]!.source === "continuous" && eqHasDer[u] === 1);

    const tryFreezeVar = (varName: string): void => {
      unknowns.delete(varName);
      knowns.add(varName);
    };

    const hasExplicitFixedFalseAttr = (varName: string): boolean => {
      const vIdx = dae.getVarIdxByName(varName);
      return (
        vIdx >= 0 &&
        !dae.isVarFixed(vIdx) &&
        (dae.getVarAttrExprId(vIdx, "fixed") !== undefined ||
          (typeof dae.getVarAttrExpr === "function" && dae.getVarAttrExpr(vIdx, VarAttrKind.Fixed) >= 0))
      );
    };

    // Pass A: freeze states NOT referenced in initial equations/algorithms
    for (const onlyUnmatched of [true, false]) {
      if (unknowns.size <= totalEffectiveEquations) break;
      for (const allowExplicitFixedFalse of [false, true]) {
        if (unknowns.size <= totalEffectiveEquations) break;
        for (const ref of allDerRefs) {
          if (unknowns.size <= totalEffectiveEquations) break;
          if (ref.startsWith("der(") && ref.endsWith(")")) {
            const stateName = ref.slice(4, -1);
            if (initReferenced.has(stateName) || initReferenced.has(ref)) continue;
            if (!unknowns.has(stateName)) continue;
            if (algebraicallyMatchedVars.has(stateName)) continue;
            if (onlyUnmatched && prelimMatchVarToEq.has(stateName)) continue;
            if (!allowExplicitFixedFalse && hasExplicitFixedFalseAttr(stateName)) continue;
            tryFreezeVar(stateName);
          }
        }
      }
    }

    // Pass B: freeze unmatched top-level Input variables (partial/block test models)
    if (unknowns.size > totalEffectiveEquations) {
      for (const u of Array.from(unknowns)) {
        if (unknowns.size <= totalEffectiveEquations) break;
        if (prelimMatchVarToEq.has(u)) continue;
        const vIdx = dae.getVarIdxByName(u);
        if (vIdx >= 0 && dae.getVarCausality(vIdx) === Causality.Input) {
          tryFreezeVar(u);
        }
      }
    }

    // Pass C: last-resort freeze for remaining unmatched states (even if referenced in an
    // under-determined initial equation like `x1 + x2 = 1`)
    if (unknowns.size > totalEffectiveEquations) {
      for (const allowExplicitFixedFalse of [false, true]) {
        if (unknowns.size <= totalEffectiveEquations) break;
        for (const ref of allDerRefs) {
          if (unknowns.size <= totalEffectiveEquations) break;
          if (ref.startsWith("der(") && ref.endsWith(")")) {
            const stateName = ref.slice(4, -1);
            if (!unknowns.has(stateName)) continue;
            if (algebraicallyMatchedVars.has(stateName)) continue;
            if (prelimMatchVarToEq.has(stateName)) continue;
            if (!allowExplicitFixedFalse && hasExplicitFixedFalseAttr(stateName)) continue;
            tryFreezeVar(stateName);
          }
        }
      }
    }

    // Pass D: freeze unfixed states matched to continuous algebraic equations ONLY if
    // the matched equation can re-match via an augmenting path without reducing matching cardinality.
    if (unknowns.size > totalEffectiveEquations) {
      const frozenBlocked = new Set<string>();
      for (const k of knowns) frozenBlocked.add(k);
      for (const allowExplicitFixedFalse of [false, true]) {
        if (unknowns.size <= totalEffectiveEquations) break;
        for (const ref of allDerRefs) {
          if (unknowns.size <= totalEffectiveEquations) break;
          if (!ref.startsWith("der(") || !ref.endsWith(")")) continue;
          const stateName = ref.slice(4, -1);
          if (initReferenced.has(stateName) || initReferenced.has(ref)) continue;
          if (!unknowns.has(stateName)) continue;
          if (!allowExplicitFixedFalse && hasExplicitFixedFalseAttr(stateName)) continue;

          const matchedEq = prelimMatchVarToEq.get(stateName);
          if (matchedEq === undefined) {
            tryFreezeVar(stateName);
            frozenBlocked.add(stateName);
            continue;
          }
          if (matchedEq >= initEquations.length || initEquations[matchedEq]!.source !== "continuous") {
            continue;
          }
          const savedV2E = new Map(prelimMatchVarToEq);
          const savedE2V = new Map(prelimMatchEqToVar);
          prelimMatchVarToEq.delete(stateName);
          prelimMatchEqToVar.delete(matchedEq);
          frozenBlocked.add(stateName);
          if (
            augmentInit(matchedEq, prelimEqDeps, prelimMatchVarToEq, prelimMatchEqToVar, new Set([stateName]), frozenBlocked)
          ) {
            tryFreezeVar(stateName);
          } else {
            frozenBlocked.delete(stateName);
            prelimMatchVarToEq.clear();
            for (const [k, v] of savedV2E) prelimMatchVarToEq.set(k, v);
            prelimMatchEqToVar.clear();
            for (const [k, v] of savedE2V) prelimMatchEqToVar.set(k, v);
          }
        }
      }
    }
  }

  if (unknowns.size === 0) {
    return { blocks: [], knowns, unknowns, equationCount: totalEffectiveEquations, matchedEquationCount: 0 };
  }

  // Refresh active algorithm target slots in case any unknown was frozen
  const finalAlgTargetSlots: AlgTargetSlot[] = [];
  for (let ai = 0; ai < algSections.length; ai++) {
    const sec = algSections[ai]!;
    sec.targets = sec.targets.filter((t) => unknowns.has(t));
    sec.inputs = sec.inputs.filter((inp) => unknowns.has(inp));
    for (const t of sec.targets) {
      finalAlgTargetSlots.push({ algIdx: ai, target: t, isInitial: sec.isInitial });
    }
  }

  const finalEqHasDer = new Uint8Array(initEquations.length);
  const eqDeps = buildEqDepsMap(finalEqHasDer);
  for (let si = 0; si < finalAlgTargetSlots.length; si++) {
    eqDeps.set(initEquations.length + si, new Set([finalAlgTargetSlots[si]!.target]));
  }

  const unknownList = Array.from(unknowns);
  const matchVarToEq = new Map<string, number>();
  const matchEqToVar = new Map<number, string>();

  const totalNodes = initEquations.length + finalAlgTargetSlots.length;
  // Match initial equations & non-der equations before der-containing equations so
  // derivative variables stay matched to their derivative definitions.
  for (let pass = 0; pass < 3; pass++) {
    for (let u = 0; u < totalNodes; u++) {
      if (u < initEquations.length) {
        const eq = initEquations[u]!;
        const hasDer = finalEqHasDer[u] === 1;
        if (pass === 0 && eq.source !== "initial") continue;
        if (pass === 1 && (eq.source !== "continuous" || hasDer)) continue;
        if (pass === 2 && (eq.source !== "continuous" || !hasDer)) continue;
      } else {
        const slot = finalAlgTargetSlots[u - initEquations.length]!;
        if (pass === 0 && !slot.isInitial) continue;
        if (pass === 1 && slot.isInitial) continue;
        if (pass === 2) continue;
      }
      const visited = new Set<string>();
      augmentInit(u, eqDeps, matchVarToEq, matchEqToVar, visited);
    }
  }

  const getVarDeps = (v: string): string[] => {
    const eqIdx = matchVarToEq.get(v);
    if (eqIdx === undefined) return [];
    if (eqIdx >= initEquations.length) {
      const slot = finalAlgTargetSlots[eqIdx - initEquations.length]!;
      const sec = algSections[slot.algIdx]!;
      const deps: string[] = [];
      for (const inp of sec.inputs) {
        if (inp !== v && unknowns.has(inp)) deps.push(inp);
      }
      for (const t of sec.targets) {
        if (t !== v && unknowns.has(t)) deps.push(t);
      }
      return deps;
    }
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
  const emittedAlgSecs = new Set<number>();

  const hasUnsolvedDeps = (deps: Set<string>, exclude: string): boolean => {
    for (const d of deps) {
      if (d !== exclude && !solvedVars.has(d)) return true;
    }
    return false;
  };

  for (const scc of sccs) {
    // Check if this SCC corresponds purely to an algorithm section
    const algIdsInScc = new Set<number>();
    let hasEqInScc = false;
    for (const v of scc) {
      const eqIdx = matchVarToEq.get(v);
      if (eqIdx === undefined) continue;
      if (eqIdx >= initEquations.length) {
        algIdsInScc.add(finalAlgTargetSlots[eqIdx - initEquations.length]!.algIdx);
      } else {
        hasEqInScc = true;
      }
    }

    if (!hasEqInScc && algIdsInScc.size === 1) {
      const algIdx = Array.from(algIdsInScc)[0]!;
      if (!emittedAlgSecs.has(algIdx)) {
        emittedAlgSecs.add(algIdx);
        const sec = algSections[algIdx]!;
        blocks.push({
          type: "algorithm",
          sectionStart: sec.sectionStart,
          sectionCount: sec.sectionCount,
          targets: [...sec.targets],
          isInitial: sec.isInitial,
        });
      }
      for (const v of scc) solvedVars.add(v);
      continue;
    }

    if (scc.length === 1) {
      const varName = scc[0]!;
      const eqIdx = matchVarToEq.get(varName);
      if (eqIdx === undefined || eqIdx >= initEquations.length) continue;
      const eq = initEquations[eqIdx]!;
      const deps = eqDeps.get(eqIdx) ?? new Set();

      const lhsName = extractSimpleName(eq.lhs, dae);
      const rhsName = extractSimpleName(eq.rhs, dae);
      const derLhs = extractDerName(eq.lhs, dae);
      const derRhs = extractDerName(eq.rhs, dae);
      const preLhs = extractPreName(eq.lhs, dae);
      const preRhs = extractPreName(eq.rhs, dae);

      let lhsRefs = eq.lhsRefs;
      if (!lhsRefs) {
        lhsRefs = new Set<string>();
        collectExprVarNames(eq.lhs, dae, lhsRefs);
      }
      let rhsRefs = eq.rhsRefs;
      if (!rhsRefs) {
        rhsRefs = new Set<string>();
        collectExprVarNames(eq.rhs, dae, rhsRefs);
      }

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
      } else if (preLhs && `pre(${preLhs})` === varName && !rhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
        blocks.push({ type: "explicit", target: varName, expr: eq.rhs });
        solvedVars.add(varName);
      } else if (preRhs && `pre(${preRhs})` === varName && !lhsRefs.has(varName) && !hasUnsolvedDeps(deps, varName)) {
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
      // If any algorithm sections are coupled inside a mixed SCC, emit them first so their
      // outputs are up to date, and include the remaining algebraic equations as an implicit loop.
      for (const algIdx of algIdsInScc) {
        if (!emittedAlgSecs.has(algIdx)) {
          emittedAlgSecs.add(algIdx);
          const sec = algSections[algIdx]!;
          blocks.push({
            type: "algorithm",
            sectionStart: sec.sectionStart,
            sectionCount: sec.sectionCount,
            targets: [...sec.targets],
            isInitial: sec.isInitial,
          });
        }
      }
      const loopVars: string[] = [];
      const loopEqs: { lhs: number; rhs: number }[] = [];
      let hasDiscrete = false;
      for (const v of scc) {
        const eqIdx = matchVarToEq.get(v);
        if (eqIdx !== undefined && eqIdx < initEquations.length) {
          const eq = initEquations[eqIdx]!;
          loopVars.push(v);
          loopEqs.push({ lhs: eq.lhs, rhs: eq.rhs });
        }
        if (discreteVarNames.has(v)) hasDiscrete = true;
        solvedVars.add(v);
      }
      if (loopVars.length > 0 && loopEqs.length > 0) {
        blocks.push({
          type: "implicit",
          unknowns: loopVars,
          equations: loopEqs,
          hasDiscreteVars: hasDiscrete,
        });
      }
    }
  }

  return {
    blocks,
    knowns,
    unknowns,
    equationCount: totalNodes,
    matchedEquationCount: matchVarToEq.size,
  };
}
