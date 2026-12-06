// SPDX-License-Identifier: AGPL-3.0-or-later

import { luFactorFlat, luSolveFlat } from "../../solvers/wasm_gaussian.js";
import { BinOp, DAEBuilder, ExprKind, StmtKind, substituteArenaExpr } from "../wasm_dae.js";
import { evaluateArenaRuntime } from "../wasm_evaluator.js";
import type { VariableBoundsAndNominal } from "./types.js";

const multiDimIndicesCache = new Map<string, string[]>();
const scalarizedShapeCache = new WeakMap<DAEBuilder, { varCount: number; shapes: Map<string, number[]> }>();
const scalarizedRecordVarsCache = new WeakMap<DAEBuilder, { varCount: number; members: Map<string, string[]> }>();
const resNeedsFdCache = new WeakMap<DAEBuilder, Map<number, boolean>>();

/** Expand a multi-dimensional shape (e.g. [2, 3]) into 1-based index strings ("1,1", "1,2", ...). */
export function expandMultiDimIndices(shape: number[]): string[] {
  if (shape.length === 0) return [];
  const key = shape.join(",");
  const cached = multiDimIndicesCache.get(key);
  if (cached) return cached;
  let acc: string[] = [""];
  for (let d = 0; d < shape.length; d++) {
    const dim = shape[d] ?? 0;
    if (dim <= 0) return [];
    const next: string[] = [];
    for (const prefix of acc) {
      for (let k = 1; k <= dim; k++) {
        next.push(prefix ? `${prefix},${k}` : `${k}`);
      }
    }
    acc = next;
  }
  if (multiDimIndicesCache.size < 512) multiDimIndicesCache.set(key, acc);
  return acc;
}

/** Infer array shapes for variables that were already scalarized into `base[i1,i2,...]` in the arena. */
export function getScalarizedShapeMap(arena: DAEBuilder): Map<string, number[]> {
  const existing = scalarizedShapeCache.get(arena);
  if (existing && existing.varCount === arena.varCount) {
    return existing.shapes;
  }
  const shapes = new Map<string, number[]>();
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const name = arena.getVarName(i);
    if (!name.endsWith("]")) continue;
    const lb = name.lastIndexOf("[");
    if (lb <= 0) continue;
    const inside = name.slice(lb + 1, -1);
    if (!inside) continue;
    const parts = inside.split(",");
    let valid = true;
    const idxs: number[] = new Array(parts.length);
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k]!.trim();
      if (!/^\d+$/.test(p)) {
        valid = false;
        break;
      }
      const n = Number.parseInt(p, 10);
      if (n <= 0) {
        valid = false;
        break;
      }
      idxs[k] = n;
    }
    if (!valid) continue;
    const base = name.slice(0, lb);
    let cur = shapes.get(base);
    if (!cur) {
      shapes.set(base, idxs);
    } else if (cur.length === idxs.length) {
      for (let k = 0; k < idxs.length; k++) {
        if (idxs[k]! > cur[k]!) cur[k] = idxs[k]!;
      }
    }
  }
  scalarizedShapeCache.set(arena, { varCount: arena.varCount, shapes });
  return shapes;
}

/**
 * Map record/component dotted prefixes (e.g. `smoothState`) to their scalarized leaf variable
 * names (e.g. `["smoothState.p", "smoothState.T"]`) in declaration order.
 */
export function getScalarizedRecordVarsMap(arena: DAEBuilder): Map<string, string[]> {
  const existing = scalarizedRecordVarsCache.get(arena);
  if (existing && existing.varCount === arena.varCount) {
    return existing.members;
  }
  const members = new Map<string, string[]>();
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const varName = arena.getVarName(i);
    let pos = varName.indexOf(".");
    while (pos > 0) {
      const prefix = varName.slice(0, pos);
      let list = members.get(prefix);
      if (!list) {
        list = [];
        members.set(prefix, list);
      }
      list.push(varName);
      pos = varName.indexOf(".", pos + 1);
    }
  }
  scalarizedRecordVarsCache.set(arena, { varCount: arena.varCount, members });
  return members;
}

/** Resolve a constant-index subscript expression (1D or multi-dimensional) to a scalarized name like "x[1]" or "A[1,2]". */
export function resolveConstSubscriptName(exprId: number, arena: DAEBuilder): string | null {
  if (exprId < 0 || arena.getExprKind(exprId) !== ExprKind.Subscript) return null;
  let currentExprId = exprId;
  const indexVals: number[] = [];
  while (currentExprId >= 0 && arena.getExprKind(currentExprId) === ExprKind.Subscript) {
    const firstSubId = arena.getExprLeft(currentExprId);
    const subCount = arena.getExprRight(currentExprId);
    if (subCount <= 0 || firstSubId < 0) return null;
    const chunk: number[] = [];
    for (let i = 0; i < subCount; i++) {
      const slotIdx = currentExprId + i;
      const subExprId =
        i === 0
          ? firstSubId
          : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
            ? arena.getExprLeft(slotIdx)
            : firstSubId + i;
      const val = evalRangeBoundArena(arena, subExprId);
      if (val === null || !Number.isFinite(val)) return null;
      chunk.push(Math.round(val));
    }
    indexVals.unshift(...chunk);
    currentExprId = arena.getExprData1(currentExprId);
  }
  if (currentExprId >= 0 && arena.getExprKind(currentExprId) === ExprKind.Name) {
    const baseName = arena.interner.resolve(arena.getExprData1(currentExprId));
    if (baseName && indexVals.length > 0) {
      return `${baseName}[${indexVals.join(",")}]`;
    }
  }
  return null;
}

export function isEqInitialFlag(dae: DAEBuilder, eqIdx: number): boolean {
  if (typeof dae.isEqInitial === "function") {
    return Boolean(dae.isEqInitial(eqIdx));
  }
  return (dae.getEqFlags(eqIdx) & 1) !== 0;
}

/** Unroll nested array constructor / tuple / bare array variable expressions into a flat list of scalar expression IDs. */
export function flatElements(exprId: number, arena: DAEBuilder): number[] {
  if (exprId < 0) return [];
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.ArrayCtor || kind === ExprKind.Tuple) {
    const count = arena.getExprData1(exprId);
    const firstElemId = arena.getExprLeft(exprId);
    const elements: number[] = [];
    for (let i = 0; i < count; i++) {
      const elemExprId = i === 0 ? firstElemId : arena.getExprLeft(exprId + i);
      elements.push(...flatElements(elemExprId, arena));
    }
    return elements;
  }
  if (kind === ExprKind.Name) {
    const varName = arena.interner.resolve(arena.getExprData1(exprId));
    if (varName) {
      const varIdx = arena.getVarIdxByName(varName);
      let shape = varIdx !== -1 ? arena.getVarShape(varIdx) : (arena.getNamedArrayShape?.(varName) ?? []);
      if (shape.length === 0) {
        shape = getScalarizedShapeMap(arena).get(varName) ?? [];
      }
      if (shape.length > 0) {
        const idxStrings = expandMultiDimIndices(shape);
        if (idxStrings.length > 0) {
          return idxStrings.map((idxStr) => {
            const candidateName = `${varName}[${idxStr}]`;
            if (arena.getVarIdxByName(candidateName) !== -1) {
              return arena.addNameExpr(candidateName);
            }
            const idxExprs = idxStr.split(",").map((s) => arena.addIntLiteral(Number.parseInt(s, 10)));
            return arena.addSubscriptExpr(exprId, idxExprs);
          });
        }
      }
    }
  }
  return [exprId];
}

/**
 * Expands an array-valued expression (such as `Call`, element-wise `Binary`, `Negate`, `IfElse`,
 * or scalar broadcast) into `targetCount` scalar expressions matching an expanded sibling side.
 */
export function expandArrayExprForCount(exprId: number, targetCount: number, arena: DAEBuilder): number[] {
  if (targetCount <= 1 || exprId < 0) return flatElements(exprId, arena);
  const flat = flatElements(exprId, arena);
  if (flat.length === targetCount) return flat;
  if (flat.length > 1) return flat;

  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Call) {
    const out: number[] = new Array(targetCount);
    for (let j = 0; j < targetCount; j++) {
      out[j] = arena.addSubscriptExpr(exprId, [arena.addIntLiteral(j + 1)]);
    }
    return out;
  }
  if (kind === ExprKind.Negate) {
    const inner = arena.getExprLeft(exprId);
    const expanded = expandArrayExprForCount(inner, targetCount, arena);
    if (expanded.length === targetCount) {
      return expanded.map((e) => arena.addNegateExpr(e));
    }
  } else if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    const l = arena.getExprLeft(exprId);
    const r = arena.getExprRight(exprId);
    const isElementWiseOp =
      op === BinOp.Add ||
      op === BinOp.Sub ||
      op === BinOp.ElemAdd ||
      op === BinOp.ElemSub ||
      op === BinOp.ElemMul ||
      op === BinOp.ElemDiv;
    const isScalarScaleOp = op === BinOp.Mul || op === BinOp.Div;
    if (isElementWiseOp || isScalarScaleOp) {
      const lElems = expandArrayExprForCount(l, targetCount, arena);
      const rElems = expandArrayExprForCount(r, targetCount, arena);
      if (lElems.length === targetCount && rElems.length === targetCount) {
        const out: number[] = new Array(targetCount);
        for (let j = 0; j < targetCount; j++) {
          out[j] = arena.addBinaryExpr(op, lElems[j]!, rElems[j]!);
        }
        return out;
      }
      if (lElems.length === targetCount && rElems.length === 1) {
        const rs = rElems[0]!;
        return lElems.map((le) => arena.addBinaryExpr(op, le, rs));
      }
      if (rElems.length === targetCount && lElems.length === 1 && op !== BinOp.Div) {
        const ls = lElems[0]!;
        return rElems.map((re) => arena.addBinaryExpr(op, ls, re));
      }
    }
  } else if (kind === ExprKind.IfElse) {
    const c = arena.getExprData1(exprId);
    const l = arena.getExprLeft(exprId);
    const r = arena.getExprRight(exprId);
    const lElems = expandArrayExprForCount(l, targetCount, arena);
    const rElems = expandArrayExprForCount(r, targetCount, arena);
    if (lElems.length === targetCount || rElems.length === targetCount) {
      const out: number[] = new Array(targetCount);
      for (let j = 0; j < targetCount; j++) {
        out[j] = arena.addExpression(ExprKind.IfElse, c, lElems[j] ?? lElems[0]!, rElems[j] ?? rElems[0]!);
      }
      return out;
    }
  }

  return flat;
}

/** Collect all variable names referenced in an expression (DAG-memoized via `visited`). */
export function collectExprVarNames(
  exprId: number,
  arena: DAEBuilder,
  names: Set<string>,
  visited: Set<number> = new Set(),
): void {
  if (exprId < 0 || visited.has(exprId)) return;
  visited.add(exprId);
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const name = arena.interner.resolve(nameId);
      names.add(name);
      if (name && name.endsWith("]") && arena.getVarIdxByName(name) < 0) {
        const lb = name.lastIndexOf("[");
        if (lb > 0) {
          names.add(name.slice(0, lb));
          for (const seg of name.slice(lb + 1, -1).split(",")) {
            const t = seg.trim();
            if (t && !/^-?\d+$/.test(t)) names.add(t);
          }
        }
      }
      break;
    }
    case ExprKind.RealLiteral:
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.StringLiteral:
    case ExprKind.EnumLiteral:
    case ExprKind.Colon:
      break;
    case ExprKind.Unary:
    case ExprKind.Negate: {
      collectExprVarNames(arena.getExprLeft(exprId), arena, names, visited);
      break;
    }
    case ExprKind.Pre: {
      const preVar = extractPreName(exprId, arena);
      if (preVar) {
        names.add(`pre(${preVar})`);
      } else {
        collectExprVarNames(arena.getExprData1(exprId), arena, names, visited);
      }
      break;
    }
    case ExprKind.Der: {
      const operand = arena.getExprData1(exprId);
      if (operand >= 0) {
        const opKind = arena.getExprKind(operand);
        if (opKind === ExprKind.Name) {
          const varName = arena.interner.resolve(arena.getExprData1(operand));
          names.add(`der(${varName})`);
        } else if (opKind === ExprKind.Subscript) {
          const subName = resolveConstSubscriptName(operand, arena);
          if (subName) names.add(`der(${subName})`);
        }
      }
      break;
    }
    case ExprKind.Binary: {
      collectExprVarNames(arena.getExprLeft(exprId), arena, names, visited);
      collectExprVarNames(arena.getExprRight(exprId), arena, names, visited);
      break;
    }
    case ExprKind.Call: {
      const nameId = arena.getExprData1(exprId);
      const funcName = arena.interner.resolve(nameId);
      const firstArgId = arena.getExprLeft(exprId);
      const argCount = arena.getExprRight(exprId);

      if ((funcName === "der" || funcName === "pre") && argCount === 1 && firstArgId >= 0) {
        const inner = extractSimpleName(firstArgId, arena);
        if (inner) {
          names.add(`${funcName}(${inner})`);
        } else {
          collectExprVarNames(firstArgId, arena, names, visited);
        }
        break;
      }

      for (let i = 0; i < argCount; i++) {
        const argExprId = i === 0 ? firstArgId : arena.getExprLeft(exprId + i);
        collectExprVarNames(argExprId, arena, names, visited);
      }
      break;
    }
    case ExprKind.Subscript: {
      const baseExprId = arena.getExprData1(exprId);
      const firstSubId = arena.getExprLeft(exprId);
      const subCount = arena.getExprRight(exprId);

      const subName = resolveConstSubscriptName(exprId, arena);
      if (subName) {
        names.add(subName);
      } else {
        collectExprVarNames(baseExprId, arena, names, visited);
      }
      for (let i = 0; i < subCount; i++) {
        const subExprId = i === 0 ? firstSubId : arena.getExprLeft(exprId + i);
        collectExprVarNames(subExprId, arena, names, visited);
      }
      break;
    }
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const count = arena.getExprData1(exprId);
      const firstElemId = arena.getExprLeft(exprId);
      for (let i = 0; i < count; i++) {
        const elemExprId = i === 0 ? firstElemId : arena.getExprLeft(exprId + i);
        collectExprVarNames(elemExprId, arena, names, visited);
      }
      break;
    }
    case ExprKind.IfElse: {
      collectExprVarNames(arena.getExprData1(exprId), arena, names, visited);
      collectExprVarNames(arena.getExprLeft(exprId), arena, names, visited);
      collectExprVarNames(arena.getExprRight(exprId), arena, names, visited);
      break;
    }
    case ExprKind.Comprehension: {
      collectExprVarNames(arena.getExprLeft(exprId), arena, names, visited);
      const iterCount = arena.getExprRight(exprId);
      for (let i = 0; i < iterCount; i++) {
        const iterNodeId = exprId + 1 + i;
        const rangeExpr = arena.getExprLeft(iterNodeId);
        if (rangeExpr >= 0) {
          collectExprVarNames(rangeExpr, arena, names, visited);
        }
      }
      break;
    }
    case ExprKind.PartialFunc:
      break;
    case ExprKind.Object: {
      const count = arena.getExprData1(exprId);
      if (count > 0) {
        collectExprVarNames(arena.getExprLeft(exprId), arena, names, visited);
        for (let i = 1; i < count; i++) {
          const fieldValueId = arena.getExprLeft(exprId + i);
          collectExprVarNames(fieldValueId, arena, names, visited);
        }
      }
      break;
    }
    case ExprKind.Range: {
      collectExprVarNames(arena.getExprData1(exprId), arena, names, visited);
      const step = arena.getExprLeft(exprId);
      if (step >= 0) collectExprVarNames(step, arena, names, visited);
      collectExprVarNames(arena.getExprRight(exprId), arena, names, visited);
      break;
    }
  }
}

export function canonicalizeScalarizedSubscripts(
  dae: DAEBuilder,
  exprId: number,
  memo: Map<number, number> = new Map(),
): number {
  if (exprId < 0) return exprId;
  const cached = memo.get(exprId);
  if (cached !== undefined) return cached;
  const res = canonicalizeScalarizedSubscriptsImpl(dae, exprId, memo);
  memo.set(exprId, res);
  return res;
}

function canonicalizeScalarizedSubscriptsImpl(dae: DAEBuilder, exprId: number, memo: Map<number, number>): number {
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    const name = dae.interner.resolve(dae.getExprData1(exprId));
    if (name && dae.getVarIdxByName(name) === -1 && name.includes("[")) {
      const m = /^(.+)(\[[^\][]+])\.([^.[\]]+)$/.exec(name);
      if (m) {
        const transposed = `${m[1]}.${m[3]}${m[2]}`;
        if (dae.getVarIdxByName(transposed) !== -1) {
          return dae.addNameExpr(transposed);
        }
      }
    }
    return exprId;
  }
  if (kind === ExprKind.Subscript) {
    const directSubName = resolveConstSubscriptName(exprId, dae);
    if (directSubName && dae.getVarIdxByName(directSubName) !== -1) {
      return dae.addNameExpr(directSubName);
    }
    const baseExpr = dae.getExprData1(exprId);
    const firstSub = dae.getExprLeft(exprId);
    const subCount = dae.getExprRight(exprId);
    const cBase = canonicalizeScalarizedSubscripts(dae, baseExpr, memo);
    let changed = cBase !== baseExpr;
    const cSubs: number[] = [];
    for (let j = 0; j < subCount; j++) {
      const slotIdx = exprId + j;
      const origSub =
        j === 0
          ? firstSub
          : slotIdx < dae.exprCount && dae.getExprKind(slotIdx) === ExprKind.Tuple
            ? dae.getExprLeft(slotIdx)
            : firstSub + j;
      const cSub = canonicalizeScalarizedSubscripts(dae, origSub, memo);
      if (cSub !== origSub) changed = true;
      cSubs.push(cSub);
    }
    if (dae.getExprKind(cBase) === ExprKind.Name) {
      const baseName = dae.interner.resolve(dae.getExprData1(cBase));
      const idxVals: number[] = [];
      let allConst = true;
      for (const cSub of cSubs) {
        const v = evalRangeBoundArena(dae, cSub);
        if (v !== null && Number.isFinite(v)) {
          idxVals.push(Math.round(v));
        } else {
          allConst = false;
          break;
        }
      }
      if (baseName && allConst && idxVals.length > 0) {
        const candidateName = `${baseName}[${idxVals.join(",")}]`;
        if (dae.getVarIdxByName(candidateName) !== -1) {
          return dae.addNameExpr(candidateName);
        }
      }
    }
    return changed ? dae.addSubscriptExpr(cBase, cSubs) : exprId;
  }
  if (kind === ExprKind.Der) {
    const arg = dae.getExprData1(exprId);
    const cArg = canonicalizeScalarizedSubscripts(dae, arg, memo);
    return cArg !== arg ? dae.addDerExpr(cArg) : exprId;
  }
  if (kind === ExprKind.Binary) {
    const l = dae.getExprLeft(exprId);
    const r = dae.getExprRight(exprId);
    const cl = canonicalizeScalarizedSubscripts(dae, l, memo);
    const cr = canonicalizeScalarizedSubscripts(dae, r, memo);
    return cl !== l || cr !== r ? dae.addBinaryExpr(dae.getExprData1(exprId), cl, cr) : exprId;
  }
  if (kind === ExprKind.Negate) {
    const l = dae.getExprLeft(exprId);
    const cl = canonicalizeScalarizedSubscripts(dae, l, memo);
    return cl !== l ? dae.addNegateExpr(cl) : exprId;
  }
  if (kind === ExprKind.Unary) {
    const l = dae.getExprLeft(exprId);
    const cl = canonicalizeScalarizedSubscripts(dae, l, memo);
    return cl !== l ? dae.addUnaryExpr(dae.getExprData1(exprId), cl) : exprId;
  }
  if (kind === ExprKind.IfElse) {
    const c = dae.getExprData1(exprId);
    const l = dae.getExprLeft(exprId);
    const r = dae.getExprRight(exprId);
    const cc = canonicalizeScalarizedSubscripts(dae, c, memo);
    const cl = canonicalizeScalarizedSubscripts(dae, l, memo);
    const cr = canonicalizeScalarizedSubscripts(dae, r, memo);
    return cc !== c || cl !== l || cr !== r ? dae.addExpression(ExprKind.IfElse, cc, cl, cr) : exprId;
  }
  if (kind === ExprKind.Call) {
    const funcNameId = dae.getExprData1(exprId);
    const firstArg = dae.getExprLeft(exprId);
    const count = dae.getExprRight(exprId);
    if (count <= 0 || firstArg < 0) return exprId;
    let changed = false;
    const newArgs: number[] = [];
    for (let j = 0; j < count; j++) {
      const slotIdx = exprId + j;
      const origArg =
        j === 0
          ? firstArg
          : slotIdx < dae.exprCount && dae.getExprKind(slotIdx) === ExprKind.Tuple
            ? dae.getExprLeft(slotIdx)
            : firstArg + j;
      const cArg = canonicalizeScalarizedSubscripts(dae, origArg, memo);
      if (cArg !== origArg) changed = true;
      newArgs.push(cArg);
    }
    if (!changed) return exprId;
    const callId = dae.addExpression(ExprKind.Call, funcNameId, newArgs[0]!, count);
    for (let j = 1; j < count; j++) {
      dae.addExpression(ExprKind.Tuple, 0, newArgs[j]!, 0);
    }
    return callId;
  }
  return exprId;
}

export function evalRangeBoundArena(dae: DAEBuilder, exprId: number): number | null {
  if (exprId < 0) return null;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) return dae.getExprData1(exprId);
  if (kind === ExprKind.RealLiteral) return dae.getExprRealValue(exprId);
  if (kind === ExprKind.Name) {
    const name = dae.interner.resolve(dae.getExprData1(exprId));
    if (name) {
      const varIdx = dae.getVarIdxByName(name);
      if (varIdx !== -1) {
        return dae.getVarStartValue(varIdx);
      }
    }
  }
  try {
    const val = evaluateArenaRuntime(dae, exprId, new Float64Array(0));
    if (Number.isFinite(val)) return val;
  } catch {
    // Fallback below
  }
  return null;
}

export function expandForEquationArena(dae: DAEBuilder, eqIdx: number): { lhs: number; rhs: number }[] {
  const expanded: { lhs: number; rhs: number }[] = [];
  const meta = dae.getForEquationMeta?.(eqIdx);
  if (!meta) return expanded;

  const rangeExprId = meta.rangeExprId;
  if (rangeExprId < 0 || dae.getExprKind(rangeExprId) !== ExprKind.Range) return expanded;

  const startExpr = dae.getExprData1(rangeExprId);
  const stepExpr = dae.getExprLeft(rangeExprId);
  const stopExpr = dae.getExprRight(rangeExprId);

  const startVal = evalRangeBoundArena(dae, startExpr);
  const stopVal = evalRangeBoundArena(dae, stopExpr);
  const stepVal = stepExpr >= 0 ? (evalRangeBoundArena(dae, stepExpr) ?? 1) : 1;

  if (startVal === null || stopVal === null || stepVal === 0) return expanded;

  const bodyEqs = meta.bodyEquations;
  const maxIter = 10000;
  let iterCount = 0;

  for (let idxVal = startVal; stepVal > 0 ? idxVal <= stopVal + 1e-12 : idxVal >= stopVal - 1e-12; idxVal += stepVal) {
    if (++iterCount > maxIter) break;
    const kExpr = dae.addIntLiteral(Math.round(idxVal));
    for (const bEq of bodyEqs) {
      const substLhs = canonicalizeScalarizedSubscripts(
        dae,
        substituteArenaExpr(dae, bEq.lhsExprId, meta.indexNameId, kExpr),
      );
      const substRhs = canonicalizeScalarizedSubscripts(
        dae,
        substituteArenaExpr(dae, bEq.rhsExprId, meta.indexNameId, kExpr),
      );
      expanded.push({ lhs: substLhs, rhs: substRhs });
    }
  }

  return expanded;
}

export function extractSimpleName(exprId: number, arena: DAEBuilder): string | null {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    return arena.interner.resolve(arena.getExprData1(exprId));
  }
  if (kind === ExprKind.Subscript) {
    return resolveConstSubscriptName(exprId, arena);
  }
  return null;
}

function extractOperatorVarName(
  exprId: number,
  arena: DAEBuilder,
  opKind: ExprKind.Der | ExprKind.Pre,
  opFuncName: "der" | "pre",
): string | null {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === opKind) {
    return extractSimpleName(arena.getExprData1(exprId), arena);
  }
  if (kind === ExprKind.Call) {
    const funcName = arena.interner.resolve(arena.getExprData1(exprId));
    const firstArgId = arena.getExprLeft(exprId);
    const argCount = arena.getExprRight(exprId);
    if (funcName === opFuncName && argCount === 1 && firstArgId >= 0) {
      return extractSimpleName(firstArgId, arena);
    }
  }
  return null;
}

/** Extract the variable name inside `der(x)` (either `ExprKind.Der` or `Call("der", ...)`). */
export function extractDerName(exprId: number, arena: DAEBuilder): string | null {
  return extractOperatorVarName(exprId, arena, ExprKind.Der, "der");
}

/** Extract the variable name inside `pre(x)` (either `ExprKind.Pre` or `Call("pre", ...)`). */
export function extractPreName(exprId: number, arena: DAEBuilder): string | null {
  return extractOperatorVarName(exprId, arena, ExprKind.Pre, "pre");
}

export function _depsExcluding(deps: Set<string>, exclude: string): boolean {
  for (const d of deps) {
    if (d !== exclude) return true;
  }
  return false;
}

export function solveLU(A: number[][], b: number[], n: number): number[] {
  const flatA = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const row = A[i];
    if (row) {
      const offset = i * n;
      for (let j = 0; j < n; j++) {
        flatA[offset + j] = row[j] ?? 0;
      }
    }
  }
  const fact = luFactorFlat(flatA, n);
  const rhs = new Float64Array(n);
  for (let i = 0; i < n; i++) rhs[i] = b[i] ?? 0;
  luSolveFlat(fact, rhs);
  return Array.from(rhs);
}

export function collectExprNameIds(
  arena: DAEBuilder,
  exprId: number,
  nameIds: Set<number>,
  visited: Set<number> = new Set(),
): void {
  if (exprId < 0 || visited.has(exprId)) return;
  visited.add(exprId);
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    nameIds.add(arena.getExprData1(exprId));
    return;
  }
  const data1 = arena.getExprData1(exprId);
  const left = arena.getExprLeft(exprId);
  const right = arena.getExprRight(exprId);

  if (kind === ExprKind.Der || kind === ExprKind.Pre) {
    const prefix = kind === ExprKind.Der ? "der" : "pre";
    const inner = extractSimpleName(data1, arena);
    if (inner) {
      nameIds.add(arena.interner.intern(`${prefix}(${inner})`));
    }
    if (!inner || arena.getExprKind(data1) === ExprKind.Subscript) {
      collectExprNameIds(arena, data1, nameIds, visited);
    }
    return;
  }

  switch (kind) {
    case ExprKind.Unary:
    case ExprKind.Negate:
      collectExprNameIds(arena, left, nameIds, visited);
      break;
    case ExprKind.Binary:
      collectExprNameIds(arena, left, nameIds, visited);
      collectExprNameIds(arena, right, nameIds, visited);
      break;
    case ExprKind.IfElse:
      collectExprNameIds(arena, data1, nameIds, visited);
      collectExprNameIds(arena, left, nameIds, visited);
      collectExprNameIds(arena, right, nameIds, visited);
      break;
    case ExprKind.Call: {
      const argCount = right;
      if (argCount > 0) collectExprNameIds(arena, left, nameIds, visited);
      for (let i = 1; i < argCount; i++) {
        collectExprNameIds(arena, arena.getExprLeft(exprId + i), nameIds, visited);
      }
      break;
    }
    case ExprKind.Subscript: {
      const subName = resolveConstSubscriptName(exprId, arena);
      if (subName) {
        nameIds.add(arena.interner.intern(subName));
      }
      collectExprNameIds(arena, data1, nameIds, visited);
      if (right > 0) collectExprNameIds(arena, left, nameIds, visited);
      for (let i = 1; i < right; i++) {
        collectExprNameIds(arena, arena.getExprLeft(exprId + i), nameIds, visited);
      }
      break;
    }
    case ExprKind.ArrayCtor: {
      const count = data1;
      if (count > 0) collectExprNameIds(arena, left, nameIds, visited);
      for (let i = 1; i < count; i++) {
        collectExprNameIds(arena, arena.getExprLeft(exprId + i), nameIds, visited);
      }
      break;
    }
    case ExprKind.Range:
      collectExprNameIds(arena, data1, nameIds, visited);
      if (left >= 0) collectExprNameIds(arena, left, nameIds, visited);
      collectExprNameIds(arena, right, nameIds, visited);
      break;
    default:
      break;
  }
}

export function containsHomotopyCall(
  arena: DAEBuilder,
  exprId: number,
  depth = 0,
  visited: Set<number> = new Set(),
): boolean {
  if (exprId < 0 || depth > 128 || visited.has(exprId)) return false;
  visited.add(exprId);
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Call) {
    const nameId = arena.getExprData1(exprId);
    if (arena.interner.resolve(nameId) === "homotopy") return true;
    const firstArgId = arena.getExprLeft(exprId);
    const argCount = arena.getExprRight(exprId);
    for (let i = 0; i < argCount; i++) {
      const argId = i === 0 ? firstArgId : arena.getExprLeft(exprId + i);
      if (containsHomotopyCall(arena, argId, depth + 1, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.Binary) {
    return (
      containsHomotopyCall(arena, arena.getExprLeft(exprId), depth + 1, visited) ||
      containsHomotopyCall(arena, arena.getExprRight(exprId), depth + 1, visited)
    );
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return containsHomotopyCall(arena, arena.getExprLeft(exprId), depth + 1, visited);
  }
  if (kind === ExprKind.Der || kind === ExprKind.Pre) {
    return containsHomotopyCall(arena, arena.getExprData1(exprId), depth + 1, visited);
  }
  if (kind === ExprKind.IfElse) {
    return (
      containsHomotopyCall(arena, arena.getExprData1(exprId), depth + 1, visited) ||
      containsHomotopyCall(arena, arena.getExprLeft(exprId), depth + 1, visited) ||
      containsHomotopyCall(arena, arena.getExprRight(exprId), depth + 1, visited)
    );
  }
  if (kind === ExprKind.ArrayCtor || kind === ExprKind.Tuple || kind === ExprKind.Object) {
    const count = arena.getExprData1(exprId);
    const firstId = arena.getExprLeft(exprId);
    for (let i = 0; i < count; i++) {
      const childId = i === 0 ? firstId : arena.getExprLeft(exprId + i);
      if (containsHomotopyCall(arena, childId, depth + 1, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.Subscript) {
    if (containsHomotopyCall(arena, arena.getExprData1(exprId), depth + 1, visited)) return true;
    const firstSub = arena.getExprLeft(exprId);
    const subCount = arena.getExprRight(exprId);
    for (let i = 0; i < subCount; i++) {
      const slotIdx = exprId + i;
      const subId =
        i === 0
          ? firstSub
          : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
            ? arena.getExprLeft(slotIdx)
            : firstSub + i;
      if (containsHomotopyCall(arena, subId, depth + 1, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.Range) {
    return (
      containsHomotopyCall(arena, arena.getExprData1(exprId), depth + 1, visited) ||
      containsHomotopyCall(arena, arena.getExprLeft(exprId), depth + 1, visited) ||
      containsHomotopyCall(arena, arena.getExprRight(exprId), depth + 1, visited)
    );
  }
  if (kind === ExprKind.Comprehension) {
    return containsHomotopyCall(arena, arena.getExprLeft(exprId), depth + 1, visited);
  }
  return false;
}

/** Structural key for deduplicating identical arena expressions without allocating AST wrappers (DAG-memoized). */
export function exprStructuralKey(
  arena: DAEBuilder,
  exprId: number,
  depth = 0,
  memo: Map<number, string> = new Map(),
  intern?: Map<string, string>,
): string {
  if (exprId < 0) return "_";
  const cached = memo.get(exprId);
  if (cached !== undefined) return cached;
  if (depth > 256) return `@${exprId}`;
  const kind = arena.getExprKind(exprId);
  const d1 = arena.getExprData1(exprId);
  const l = arena.getExprLeft(exprId);
  const r = arena.getExprRight(exprId);
  let res: string;
  switch (kind) {
    case ExprKind.Name:
      res = `N(${arena.interner.resolve(d1) ?? d1})`;
      break;
    case ExprKind.RealLiteral:
      res = `R(${arena.getExprRealValue(exprId)})`;
      break;
    case ExprKind.IntLiteral:
      res = `I(${d1})`;
      break;
    case ExprKind.BoolLiteral:
      res = `B(${d1})`;
      break;
    case ExprKind.StringLiteral:
      res = `S(${arena.interner.resolve(d1) ?? d1})`;
      break;
    case ExprKind.EnumLiteral:
      res = `E(${d1},${l})`;
      break;
    case ExprKind.Colon:
      res = ":";
      break;
    case ExprKind.Negate:
      res = `(-${exprStructuralKey(arena, l, depth + 1, memo, intern)})`;
      break;
    case ExprKind.Unary:
      res = `U${d1}(${exprStructuralKey(arena, l, depth + 1, memo, intern)})`;
      break;
    case ExprKind.Binary:
      res = `(${exprStructuralKey(arena, l, depth + 1, memo, intern)}@${d1}@${exprStructuralKey(arena, r, depth + 1, memo, intern)})`;
      break;
    case ExprKind.Der:
      res = `der(${exprStructuralKey(arena, d1, depth + 1, memo, intern)})`;
      break;
    case ExprKind.Pre:
      res = `pre(${exprStructuralKey(arena, d1, depth + 1, memo, intern)})`;
      break;
    case ExprKind.IfElse:
      res = `if(${exprStructuralKey(arena, d1, depth + 1, memo, intern)},${exprStructuralKey(arena, l, depth + 1, memo, intern)},${exprStructuralKey(arena, r, depth + 1, memo, intern)})`;
      break;
    case ExprKind.Call: {
      const fn = arena.interner.resolve(d1) ?? String(d1);
      const args: string[] = [];
      for (let i = 0; i < r; i++) {
        const argId = i === 0 ? l : arena.getExprLeft(exprId + i);
        args.push(exprStructuralKey(arena, argId, depth + 1, memo, intern));
      }
      res = `${fn}(${args.join(",")})`;
      break;
    }
    case ExprKind.Subscript: {
      const subs: string[] = [];
      for (let i = 0; i < r; i++) {
        const slotIdx = exprId + i;
        const subId =
          i === 0
            ? l
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : l + i;
        subs.push(exprStructuralKey(arena, subId, depth + 1, memo, intern));
      }
      res = `${exprStructuralKey(arena, d1, depth + 1, memo, intern)}[${subs.join(",")}]`;
      break;
    }
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const elems: string[] = [];
      for (let i = 0; i < d1; i++) {
        const elemId = i === 0 ? l : arena.getExprLeft(exprId + i);
        elems.push(exprStructuralKey(arena, elemId, depth + 1, memo, intern));
      }
      res = `${kind === ExprKind.ArrayCtor ? "{" : "("}${elems.join(",")}${kind === ExprKind.ArrayCtor ? "}" : ")"}`;
      break;
    }
    case ExprKind.Range:
      res = `rng(${exprStructuralKey(arena, d1, depth + 1, memo, intern)},${exprStructuralKey(arena, l, depth + 1, memo, intern)},${exprStructuralKey(arena, r, depth + 1, memo, intern)})`;
      break;
    default:
      res = `K${kind}(${d1},${l},${r})`;
      break;
  }
  if (intern) {
    let tag = intern.get(res);
    if (tag === undefined) {
      tag = `#${intern.size}`;
      intern.set(res, tag);
    }
    res = tag;
  }
  memo.set(exprId, res);
  return res;
}

export interface LinearSolveResult {
  solution: Float64Array;
  singular: boolean;
}

/**
 * Solves `flatJ * x = rhs` via row-equilibrated LU with singularity detection,
 * falling back to row-equilibrated Tikhonov/Levenberg-Marquardt `(J_eq^T J_eq + lambda D) x = J_eq^T rhs_eq`.
 */
export function solveLinearOrTikhonov(
  flatJ: Float64Array,
  rhs: ArrayLike<number>,
  n: number,
  tikLambda = 1e-6,
): LinearSolveResult {
  const rowScale = new Float64Array(n);
  const scaledJ = new Float64Array(n * n);
  const scaledRhs = new Float64Array(n);

  let rhsInf = 0;
  for (let i = 0; i < n; i++) {
    const offset = i * n;
    let rowMax = 0;
    for (let j = 0; j < n; j++) {
      const v = flatJ[offset + j] ?? 0;
      const av = Number.isFinite(v) ? Math.abs(v) : 0;
      if (av > rowMax) rowMax = av;
    }
    const s = rowMax > 1e-12 ? 1.0 / rowMax : 1.0;
    rowScale[i] = s;
    for (let j = 0; j < n; j++) {
      const v = flatJ[offset + j] ?? 0;
      scaledJ[offset + j] = Number.isFinite(v) ? v * s : 0;
    }
    const ri = rhs[i] ?? 0;
    const sri = Number.isFinite(ri) ? ri * s : 0;
    scaledRhs[i] = sri;
    if (Math.abs(sri) > rhsInf) rhsInf = Math.abs(sri);
  }

  const fact = luFactorFlat(new Float64Array(scaledJ), n);
  let hasZeroPivot = false;
  for (let i = 0; i < n; i++) {
    const diag = Math.abs(fact.mat[i * n + i] ?? 0);
    if (!Number.isFinite(diag) || diag < 1e-13) {
      hasZeroPivot = true;
      break;
    }
  }

  const luSol = new Float64Array(scaledRhs);
  luSolveFlat(fact, luSol);

  let luValid = !hasZeroPivot;
  let maxSol = 0;
  for (let i = 0; i < n && luValid; i++) {
    const v = luSol[i] ?? NaN;
    if (!Number.isFinite(v)) {
      luValid = false;
      break;
    }
    if (Math.abs(v) > maxSol) maxSol = Math.abs(v);
  }

  if (luValid && maxSol <= 1e10 * Math.max(1.0, rhsInf)) {
    let maxLinRes = 0;
    for (let i = 0; i < n; i++) {
      const offset = i * n;
      let rowVal = 0;
      for (let j = 0; j < n; j++) {
        rowVal += (scaledJ[offset + j] ?? 0) * (luSol[j] ?? 0);
      }
      const err = Math.abs(rowVal - (scaledRhs[i] ?? 0));
      if (err > maxLinRes) maxLinRes = err;
    }
    if (Number.isFinite(maxLinRes) && maxLinRes <= 1e-4 * Math.max(1.0, rhsInf)) {
      return { solution: luSol, singular: false };
    }
  }

  // Tikhonov-regularized normal equations on row-equilibrated system
  const A = new Float64Array(n * n);
  const b = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const kOff = k * n;
    const rk = scaledRhs[k] ?? 0;
    for (let i = 0; i < n; i++) {
      const Jki = scaledJ[kOff + i] ?? 0;
      if (Jki === 0) continue;
      b[i] = (b[i] ?? 0) + Jki * rk;
      const iOff = i * n;
      for (let j = 0; j < n; j++) {
        A[iOff + j] = (A[iOff + j] ?? 0) + Jki * (scaledJ[kOff + j] ?? 0);
      }
    }
  }
  const lam = Math.max(tikLambda, 1e-8);
  for (let i = 0; i < n; i++) {
    const diag = A[i * n + i] ?? 0;
    A[i * n + i] = diag + lam * Math.max(diag, 1.0);
  }
  const regFact = luFactorFlat(A, n);
  luSolveFlat(regFact, b);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(b[i] ?? NaN)) b[i] = 0;
  }
  return { solution: b, singular: true };
}

export interface StmtSectionAnalysis {
  targets: string[];
  inputs: string[];
  simpleAssignments: { lhs: number; rhs: number }[];
  hasControlFlowOrMultiAssign: boolean;
}

/** Collect assigned target variables and read input variables for a statement section. */
export function analyzeAlgorithmSection(
  arena: DAEBuilder,
  start: number,
  count: number,
  isInitial: boolean,
): StmtSectionAnalysis {
  const targetSet = new Set<string>();
  const inputSet = new Set<string>();
  const loopIters = new Set<string>();
  const simpleAssignments: { lhs: number; rhs: number }[] = [];
  let hasControlFlowOrMultiAssign = false;
  const end = Math.min(arena.stmtCount, start + count);

  const addTargetExpr = (exprId: number): void => {
    if (exprId < 0) return;
    const kind = arena.getExprKind(exprId);
    if (kind === ExprKind.Name) {
      const name = arena.interner.resolve(arena.getExprData1(exprId));
      if (name) {
        if (targetSet.has(name)) hasControlFlowOrMultiAssign = true;
        targetSet.add(name);
      }
    } else if (kind === ExprKind.Subscript) {
      const subName = resolveConstSubscriptName(exprId, arena);
      if (subName) {
        if (targetSet.has(subName)) hasControlFlowOrMultiAssign = true;
        targetSet.add(subName);
      } else {
        hasControlFlowOrMultiAssign = true;
        const base = arena.getExprData1(exprId);
        if (base >= 0 && arena.getExprKind(base) === ExprKind.Name) {
          const baseName = arena.interner.resolve(arena.getExprData1(base));
          if (baseName) targetSet.add(baseName);
        }
      }
      const firstSub = arena.getExprLeft(exprId);
      const subCount = arena.getExprRight(exprId);
      for (let j = 0; j < subCount; j++) {
        const slotIdx = exprId + j;
        const subId =
          j === 0
            ? firstSub
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : firstSub + j;
        collectExprVarNames(subId, arena, inputSet);
      }
    } else if (kind === ExprKind.Tuple || kind === ExprKind.ArrayCtor) {
      hasControlFlowOrMultiAssign = true;
      const cnt = arena.getExprData1(exprId);
      const firstId = arena.getExprLeft(exprId);
      for (let j = 0; j < cnt; j++) {
        addTargetExpr(j === 0 ? firstId : arena.getExprLeft(exprId + j));
      }
    } else {
      hasControlFlowOrMultiAssign = true;
    }
  };

  for (let s = start; s < end; s++) {
    const kind = arena.getStmtKind(s);
    switch (kind) {
      case StmtKind.Assignment: {
        const lhs = arena.getStmtData1(s);
        const rhs = arena.getStmtLeft(s);
        addTargetExpr(lhs);
        if (rhs >= 0) collectExprVarNames(rhs, arena, inputSet);
        if (!hasControlFlowOrMultiAssign && lhs >= 0 && rhs >= 0) {
          simpleAssignments.push({ lhs, rhs });
        }
        break;
      }
      case StmtKind.ComplexAssignment: {
        hasControlFlowOrMultiAssign = true;
        const numTargets = arena.getStmtData1(s);
        const rhs = arena.getStmtLeft(s);
        if (rhs >= 0) collectExprVarNames(rhs, arena, inputSet);
        for (let k = 1; k <= numTargets && s + k < end; k++) {
          const tExpr = arena.getStmtData1(s + k);
          addTargetExpr(tExpr);
        }
        s += numTargets;
        break;
      }
      case StmtKind.For: {
        hasControlFlowOrMultiAssign = true;
        const iterName = arena.interner.resolve(arena.getStmtData1(s));
        if (iterName) loopIters.add(iterName);
        const rangeExpr = arena.getStmtLeft(s);
        if (rangeExpr >= 0) collectExprVarNames(rangeExpr, arena, inputSet);
        break;
      }
      case StmtKind.While: {
        hasControlFlowOrMultiAssign = true;
        const condExpr = arena.getStmtData1(s);
        if (condExpr >= 0) collectExprVarNames(condExpr, arena, inputSet);
        break;
      }
      case StmtKind.If: {
        hasControlFlowOrMultiAssign = true;
        const condExpr = arena.getStmtData1(s);
        if (condExpr >= 0) collectExprVarNames(condExpr, arena, inputSet);
        break;
      }
      case StmtKind.Block: {
        hasControlFlowOrMultiAssign = true;
        const condExpr = arena.getStmtData1(s);
        if (condExpr >= 0) collectExprVarNames(condExpr, arena, inputSet);
        break;
      }
      case StmtKind.When: {
        hasControlFlowOrMultiAssign = true;
        const condExpr = arena.getStmtData1(s);
        if (condExpr >= 0) collectExprVarNames(condExpr, arena, inputSet);
        const whenHasInitial = (() => {
          const stack = [condExpr];
          const seen = new Set<number>();
          while (stack.length > 0) {
            const eid = stack.pop()!;
            if (eid < 0 || seen.has(eid)) continue;
            seen.add(eid);
            const ek = arena.getExprKind(eid);
            if (ek === ExprKind.Call) {
              const fn = arena.interner.resolve(arena.getExprData1(eid));
              if (fn === "initial") return true;
              const cnt = arena.getExprRight(eid);
              const first = arena.getExprLeft(eid);
              for (let a = 0; a < cnt; a++) stack.push(a === 0 ? first : arena.getExprLeft(eid + a));
            } else if (ek === ExprKind.ArrayCtor || ek === ExprKind.Tuple) {
              const cnt = arena.getExprData1(eid);
              const first = arena.getExprLeft(eid);
              for (let a = 0; a < cnt; a++) stack.push(a === 0 ? first : arena.getExprLeft(eid + a));
            } else if (ek === ExprKind.Binary || ek === ExprKind.IfElse) {
              stack.push(arena.getExprLeft(eid), arena.getExprRight(eid));
              if (ek === ExprKind.IfElse) stack.push(arena.getExprData1(eid));
            } else if (ek === ExprKind.Unary || ek === ExprKind.Negate) {
              stack.push(arena.getExprLeft(eid));
            }
          }
          return false;
        })();
        if (!isInitial && !whenHasInitial) {
          // Regular `when` inside `algorithm` only executes at events, not t=0
          const bodyCount = arena.getStmtLeft(s);
          const elseCount = arena.getStmtRight(s);
          let skipRemaining = bodyCount;
          let idx = s + 1;
          while (skipRemaining > 0 && idx < end) {
            const sk = arena.getStmtKind(idx);
            if (sk === StmtKind.ComplexAssignment) idx += arena.getStmtData1(idx);
            skipRemaining--;
            idx++;
          }
          for (let b = 0; b < elseCount && idx < end; b++) {
            const bCount = arena.getStmtLeft(idx);
            idx++;
            let rem = bCount;
            while (rem > 0 && idx < end) {
              const sk = arena.getStmtKind(idx);
              if (sk === StmtKind.ComplexAssignment) idx += arena.getStmtData1(idx);
              rem--;
              idx++;
            }
          }
          s = idx - 1;
        }
        break;
      }
      case StmtKind.ProcedureCall: {
        const callExpr = arena.getStmtData1(s);
        if (callExpr >= 0) collectExprVarNames(callExpr, arena, inputSet);
        break;
      }
      default:
        break;
    }
  }

  for (const it of loopIters) {
    inputSet.delete(it);
    targetSet.delete(it);
  }
  for (const t of targetSet) {
    if (inputSet.has(t)) {
      hasControlFlowOrMultiAssign = true;
    }
    inputSet.delete(t);
  }

  return {
    targets: Array.from(targetSet),
    inputs: Array.from(inputSet),
    simpleAssignments,
    hasControlFlowOrMultiAssign,
  };
}

export function safeEvalInitRuntime(arena: DAEBuilder, exprId: number, valuesByStringId: Float64Array): number {
  if (exprId === -1) return 0;
  try {
    return evaluateArenaRuntime(arena, exprId, valuesByStringId);
  } catch {
    return NaN;
  }
}

function exprMayNeedFdJacobian(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  let cache = resNeedsFdCache.get(arena);
  if (!cache) {
    cache = new Map<number, boolean>();
    resNeedsFdCache.set(arena, cache);
  }
  const cached = cache.get(exprId);
  if (cached !== undefined) return cached;

  let needs = false;
  const visited = new Set<number>();
  const stack: number[] = [exprId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id < 0 || id >= arena.exprCount || visited.has(id)) continue;
    visited.add(id);
    const kind = arena.getExprKind(id);
    if (kind === ExprKind.Call || kind === ExprKind.IfElse || kind === ExprKind.Subscript || kind === ExprKind.Pre) {
      needs = true;
      break;
    }
    if (kind === ExprKind.Binary) {
      stack.push(arena.getExprLeft(id), arena.getExprRight(id));
    } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      stack.push(arena.getExprLeft(id));
    } else if (kind === ExprKind.Der) {
      stack.push(arena.getExprData1(id));
    }
  }
  cache.set(exprId, needs);
  return needs;
}

export function evaluateInitJacobianEntry(
  arena: DAEBuilder,
  resExprId: number,
  jExprId: number,
  zj: number,
  rBase: number,
  valuesByStringId: Float64Array,
): number {
  let val = jExprId !== -1 ? safeEvalInitRuntime(arena, jExprId, valuesByStringId) : 0;
  const shouldProbeFd =
    !Number.isFinite(val) || jExprId === -1 || (val === 0 && exprMayNeedFdJacobian(arena, resExprId));
  if (shouldProbeFd && resExprId !== -1 && zj >= 0 && Number.isFinite(rBase)) {
    const orig = valuesByStringId[zj] ?? 0;
    const eps = 1.4901161193847656e-8 * Math.max(Math.abs(orig), 1.0);
    valuesByStringId[zj] = orig + eps;
    try {
      const rPert = evaluateArenaRuntime(arena, resExprId, valuesByStringId);
      if (Number.isFinite(rPert)) {
        val = (rPert - rBase) / eps;
      }
    } catch {
      // ignore domain errors during finite difference probe
    } finally {
      valuesByStringId[zj] = orig;
    }
  }
  return Number.isFinite(val) ? val : 0;
}

export function getAttrValue(
  arena: DAEBuilder,
  varIdx: number,
  attrName: string,
  valuesByStringId: Float64Array,
): number | undefined {
  const rawNumeric = arena.rawVarAttrs.get(varIdx)?.get(attrName);
  if (typeof rawNumeric === "number" && Number.isFinite(rawNumeric)) {
    return rawNumeric;
  }

  const raw =
    typeof arena.getVarAttrExprId === "function"
      ? arena.getVarAttrExprId(varIdx, attrName)
      : arena.getVarAttr(varIdx, attrName);
  if (raw === undefined || typeof raw !== "number") return undefined;
  if (!Number.isInteger(raw)) return Number.isFinite(raw) ? raw : undefined;

  if (raw >= 0 && raw < arena.exprCount) {
    const kind = arena.getExprKind(raw);
    if (kind === ExprKind.RealLiteral) {
      return arena.getExprRealValue(raw);
    }
    if (kind === ExprKind.IntLiteral) {
      return arena.getExprData1(raw);
    }
    try {
      const val = evaluateArenaRuntime(arena, raw, valuesByStringId);
      if (typeof val === "number" && Number.isFinite(val)) return val;
    } catch {
      // ignore
    }
    return undefined;
  }

  return Number.isFinite(raw) ? raw : undefined;
}

export function extractVariableBoundsAndNominal(
  arena: DAEBuilder,
  unknownList: number[],
  valuesByStringId: Float64Array,
): VariableBoundsAndNominal[] {
  const result: VariableBoundsAndNominal[] = [];
  for (let i = 0; i < unknownList.length; i++) {
    const nameId = unknownList[i]!;
    const name = arena.interner.resolve(nameId);
    let min = -1e12;
    let max = 1e12;
    let nominal = 1.0;

    if (name) {
      const isDer = name.startsWith("der(") && name.endsWith(")");
      const baseName = isDer ? name.slice(4, -1) : name;
      const varIdx = arena.getVarIdxByName(baseName);
      if (varIdx >= 0) {
        if (!isDer) {
          const rawMin = getAttrValue(arena, varIdx, "min", valuesByStringId);
          if (rawMin !== undefined && Number.isFinite(rawMin)) min = rawMin;

          const rawMax = getAttrValue(arena, varIdx, "max", valuesByStringId);
          if (rawMax !== undefined && Number.isFinite(rawMax)) max = rawMax;
        }

        const rawNom = getAttrValue(arena, varIdx, "nominal", valuesByStringId);
        if (rawNom !== undefined && Number.isFinite(rawNom) && Math.abs(rawNom) > 1e-12) {
          nominal = Math.abs(rawNom);
        } else {
          const startVal = arena.getVarStartValue(varIdx);
          const currentVal = valuesByStringId[nameId] ?? 0;
          const candidate = Math.abs(startVal) > 1e-4 ? Math.abs(startVal) : Math.abs(currentVal);
          if (candidate > 1e-4 && candidate < 1e8) {
            nominal = candidate;
          }
        }
      }
    }

    result.push({ min, max, nominal });
  }
  return result;
}
