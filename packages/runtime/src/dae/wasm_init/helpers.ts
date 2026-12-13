// SPDX-License-Identifier: AGPL-3.0-or-later

import { luFactorFlat, luSolveFlat } from "../../solvers/wasm_gaussian.js";
import { BinOp, DAEBuilder, ExprKind, StmtKind, UnaryOp, substituteArenaExpr } from "../wasm_dae.js";
import {
  arenaValueToScalar,
  evaluateArenaArgValue,
  evaluateArenaRuntime,
  evaluateWhenConditionRuntime,
  getSequenceElements,
  isArenaObject,
  type ArenaObjectValue,
  type ArenaValue,
} from "../wasm_evaluator.js";
import {
  ArenaBreakSignal,
  ArenaReturnSignal,
  countArenaStatementSlots,
  evaluateArenaFunctionCall,
  executeArenaStatements,
} from "../wasm_statement_executor.js";
import {
  assignArenaValueTargetRuntime,
  collectCallArgIdsRuntime,
  getArrayFields,
} from "../wasm_statement_executor/shared.js";
import type { VariableBoundsAndNominal } from "./types.js";

const multiDimIndicesCache = new Map<string, string[]>();
const scalarizedShapeCache = new WeakMap<DAEBuilder, { varCount: number; shapes: Map<string, number[]> }>();
const scalarizedRecordVarsCache = new WeakMap<DAEBuilder, { varCount: number; members: Map<string, string[]> }>();
const resNeedsFdCache = new WeakMap<DAEBuilder, Map<number, boolean>>();
const exprNeedsRichEvalCache = new WeakMap<DAEBuilder, Map<number, boolean>>();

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

  // Tikhonov-regularized normal equations on row-equilibrated system (sparse over nonzero entries)
  const A = new Float64Array(n * n);
  const b = new Float64Array(n);
  const nzCols: number[] = [];
  for (let k = 0; k < n; k++) {
    const kOff = k * n;
    const rk = scaledRhs[k] ?? 0;
    nzCols.length = 0;
    for (let j = 0; j < n; j++) {
      if ((scaledJ[kOff + j] ?? 0) !== 0) {
        nzCols.push(j);
      }
    }
    const nzLen = nzCols.length;
    for (let ii = 0; ii < nzLen; ii++) {
      const i = nzCols[ii]!;
      const Jki = scaledJ[kOff + i]!;
      b[i] = (b[i] ?? 0) + Jki * rk;
      const iOff = i * n;
      for (let jj = 0; jj < nzLen; jj++) {
        const j = nzCols[jj]!;
        A[iOff + j] = (A[iOff + j] ?? 0) + Jki * scaledJ[kOff + j]!;
      }
    }
  }
  const lam = Math.max(tikLambda, 1e-10);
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

/**
 * Builds the column sparsity pattern for an implicit block's residual expressions,
 * expanding composite record/array variable references (e.g. `frame_a.R`, `r_rel_a`)
 * into their active scalarized unknown column indices so FD Jacobian probes cover them.
 */
export function buildInitSparsityPattern(
  arena: DAEBuilder,
  residualExprIds: number[],
  unknownList: number[],
  nSolve: number,
): Set<number>[] {
  const unknownColById = new Map<number, number>();
  for (let j = 0; j < nSolve; j++) {
    unknownColById.set(unknownList[j]!, j);
  }
  const recordVars = getScalarizedRecordVarsMap(arena);
  const scalarShapes = getScalarizedShapeMap(arena);
  const expandedNameColsCache = new Map<number, number[]>();

  const getColsForNameId = (nameId: number): number[] => {
    const cached = expandedNameColsCache.get(nameId);
    if (cached) return cached;
    const cols: number[] = [];
    const directCol = unknownColById.get(nameId);
    if (directCol !== undefined) {
      cols.push(directCol);
    } else {
      const name = arena.interner.resolve(nameId);
      if (name) {
        const fields = recordVars.get(name);
        if (fields && fields.length > 0) {
          for (const fieldVar of fields) {
            const c = unknownColById.get(arena.interner.intern(fieldVar));
            if (c !== undefined) cols.push(c);
          }
        } else {
          const vIdx = arena.getVarIdxByName(name);
          const shape =
            (vIdx >= 0 ? arena.getVarShape(vIdx) : undefined) ??
            arena.getNamedArrayShape?.(name) ??
            scalarShapes.get(name);
          if (shape && shape.length > 0) {
            for (const idxStr of expandMultiDimIndices(shape)) {
              const elemName = `${name}[${idxStr}]`;
              const c = unknownColById.get(arena.interner.intern(elemName));
              if (c !== undefined) {
                cols.push(c);
              } else {
                const elemFields = recordVars.get(elemName);
                if (elemFields) {
                  for (const fv of elemFields) {
                    const fc = unknownColById.get(arena.interner.intern(fv));
                    if (fc !== undefined) cols.push(fc);
                  }
                }
              }
            }
          }
        }
      }
    }
    expandedNameColsCache.set(nameId, cols);
    return cols;
  };

  const sparsityPattern: Set<number>[] = new Array(nSolve);
  for (let i = 0; i < nSolve; i++) {
    const exprId = residualExprIds[i] ?? -1;
    const deps = new Set<number>();
    collectExprNameIds(arena, exprId, deps);
    const nonzeroCols = new Set<number>();
    for (const depId of deps) {
      for (const col of getColsForNameId(depId)) {
        nonzeroCols.add(col);
      }
    }
    sparsityPattern[i] = nonzeroCols;
  }
  return sparsityPattern;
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

function isFastInitCallName(cleanName: string): boolean {
  return isComplexInitCallName(cleanName) || isMultiBodyFramesInitCallName(cleanName);
}

function isMultiBodyFramesInitCallName(cleanName: string): boolean {
  return (
    cleanName === "Modelica.Mechanics.MultiBody.Frames.Orientation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.nullRotation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.resolve1" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.resolve2" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.relativeRotation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.absoluteRotation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.from_Q" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.Quaternions.orientationConstraint" ||
    cleanName === "cross" ||
    cleanName === "Modelica.Math.Vectors.cross" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.nullRotation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.resolve1" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.resolve2" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.relativeRotation" ||
    cleanName === "Modelica.Mechanics.MultiBody.Frames.TransformationMatrices.absoluteRotation"
  );
}

function extractMat3x3(val: ArenaValue): number[][] {
  if (Array.isArray(val) && val.length >= 3) {
    const out: number[][] = [];
    for (let i = 0; i < 3; i++) {
      const row = val[i];
      if (Array.isArray(row) && row.length >= 3) {
        out.push([arenaValueToScalar(row[0]), arenaValueToScalar(row[1]), arenaValueToScalar(row[2])]);
      } else {
        out.push([i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0]);
      }
    }
    return out;
  }
  return [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
}

function extractVec3(val: ArenaValue): [number, number, number] {
  if (Array.isArray(val) && val.length >= 3) {
    return [arenaValueToScalar(val[0]), arenaValueToScalar(val[1]), arenaValueToScalar(val[2])];
  }
  return [0, 0, 0];
}

function extractOrientationParts(val: ArenaValue): { T: number[][]; w: [number, number, number] } {
  if (isArenaObject(val)) {
    const tVal = val.fields.get("T");
    const wVal = val.fields.get("w");
    return {
      T: tVal !== undefined ? extractMat3x3(tVal) : extractMat3x3([]),
      w: wVal !== undefined ? extractVec3(wVal) : [0, 0, 0],
    };
  }
  if (Array.isArray(val)) {
    if (val.length === 2 && Array.isArray(val[0]) && val[0].length === 3) {
      return { T: extractMat3x3(val[0]), w: extractVec3(val[1]!) };
    }
    if (val.length === 3 && Array.isArray(val[0])) {
      return { T: extractMat3x3(val), w: [0, 0, 0] };
    }
  }
  return { T: extractMat3x3([]), w: [0, 0, 0] };
}

function makeOrientationObj(T: number[][], w: [number, number, number]): ArenaObjectValue {
  return {
    __kind: "object",
    fields: new Map<string, ArenaValue>([
      ["T", T],
      ["w", w],
    ]),
  };
}

function mulMat3x3Vec3(T: number[][], v: [number, number, number]): [number, number, number] {
  const r0 = T[0]!;
  const r1 = T[1]!;
  const r2 = T[2]!;
  return [
    r0[0]! * v[0] + r0[1]! * v[1] + r0[2]! * v[2],
    r1[0]! * v[0] + r1[1]! * v[1] + r1[2]! * v[2],
    r2[0]! * v[0] + r2[1]! * v[1] + r2[2]! * v[2],
  ];
}

function mulMat3x3TransposeVec3(T: number[][], v: [number, number, number]): [number, number, number] {
  const r0 = T[0]!;
  const r1 = T[1]!;
  const r2 = T[2]!;
  return [
    r0[0]! * v[0] + r1[0]! * v[1] + r2[0]! * v[2],
    r0[1]! * v[0] + r1[1]! * v[1] + r2[1]! * v[2],
    r0[2]! * v[0] + r1[2]! * v[1] + r2[2]! * v[2],
  ];
}

function mulMat3x3(A: number[][], B: number[][]): number[][] {
  const out: number[][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    const ai = A[i]!;
    const oi = out[i]!;
    for (let j = 0; j < 3; j++) {
      oi[j] = ai[0]! * B[0]![j]! + ai[1]! * B[1]![j]! + ai[2]! * B[2]![j]!;
    }
  }
  return out;
}

function mulMat3x3TransposeB(A: number[][], B: number[][]): number[][] {
  const out: number[][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    const ai = A[i]!;
    const oi = out[i]!;
    for (let j = 0; j < 3; j++) {
      const bj = B[j]!;
      oi[j] = ai[0]! * bj[0]! + ai[1]! * bj[1]! + ai[2]! * bj[2]!;
    }
  }
  return out;
}

function evalMultiBodyFramesInitCall(cleanName: string, args: ArenaValue[]): ArenaValue | undefined {
  const isTMat = cleanName.includes(".TransformationMatrices.");
  const short = cleanName.slice(cleanName.lastIndexOf(".") + 1);
  if (short === "Orientation" && args.length >= 2) {
    return makeOrientationObj(extractMat3x3(args[0]!), extractVec3(args[1]!));
  }
  if (short === "nullRotation") {
    const idT = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    return isTMat ? idT : makeOrientationObj(idT, [0, 0, 0]);
  }
  if (short === "resolve1" && args.length >= 2) {
    const { T } = extractOrientationParts(args[0]!);
    return mulMat3x3TransposeVec3(T, extractVec3(args[1]!));
  }
  if (short === "resolve2" && args.length >= 2) {
    const { T } = extractOrientationParts(args[0]!);
    return mulMat3x3Vec3(T, extractVec3(args[1]!));
  }
  if (short === "relativeRotation" && args.length >= 2) {
    const r1 = extractOrientationParts(args[0]!);
    const r2 = extractOrientationParts(args[1]!);
    const tRel = mulMat3x3TransposeB(r2.T, r1.T);
    if (isTMat) return tRel;
    const w1World = mulMat3x3TransposeVec3(r1.T, r1.w);
    const w1In2 = mulMat3x3Vec3(r2.T, w1World);
    return makeOrientationObj(tRel, [r2.w[0] - w1In2[0], r2.w[1] - w1In2[1], r2.w[2] - w1In2[2]]);
  }
  if (short === "absoluteRotation" && args.length >= 2) {
    const r1 = extractOrientationParts(args[0]!);
    const rRel = extractOrientationParts(args[1]!);
    const t2 = mulMat3x3(rRel.T, r1.T);
    if (isTMat) return t2;
    const w1In2 = mulMat3x3Vec3(rRel.T, r1.w);
    return makeOrientationObj(t2, [w1In2[0] + rRel.w[0], w1In2[1] + rRel.w[1], w1In2[2] + rRel.w[2]]);
  }
  if (short === "from_Q" && args.length >= 1) {
    const qArr = Array.isArray(args[0]) ? args[0] : [];
    const q1 = qArr.length > 0 ? arenaValueToScalar(qArr[0]) : 0;
    const q2 = qArr.length > 1 ? arenaValueToScalar(qArr[1]) : 0;
    const q3 = qArr.length > 2 ? arenaValueToScalar(qArr[2]) : 0;
    const q4 = qArr.length > 3 ? arenaValueToScalar(qArr[3]) : 1;
    const tMat = [
      [2 * (q1 * q1 + q4 * q4) - 1, 2 * (q1 * q2 + q3 * q4), 2 * (q1 * q3 - q2 * q4)],
      [2 * (q2 * q1 - q3 * q4), 2 * (q2 * q2 + q4 * q4) - 1, 2 * (q2 * q3 + q1 * q4)],
      [2 * (q3 * q1 + q2 * q4), 2 * (q3 * q2 - q1 * q4), 2 * (q3 * q3 + q4 * q4) - 1],
    ];
    if (isTMat) return tMat;
    const wVec: [number, number, number] = args.length >= 2 ? extractVec3(args[1]!) : [0, 0, 0];
    return makeOrientationObj(tMat, wVec);
  }
  if (short === "orientationConstraint" && cleanName.includes(".Quaternions.") && args.length >= 1) {
    const qArr = Array.isArray(args[0]) ? args[0] : [];
    const q1 = qArr.length > 0 ? arenaValueToScalar(qArr[0]) : 0;
    const q2 = qArr.length > 1 ? arenaValueToScalar(qArr[1]) : 0;
    const q3 = qArr.length > 2 ? arenaValueToScalar(qArr[2]) : 0;
    const q4 = qArr.length > 3 ? arenaValueToScalar(qArr[3]) : 1;
    return [q1 * q1 + q2 * q2 + q3 * q3 + q4 * q4 - 1];
  }
  if (short === "cross" && args.length >= 2) {
    const a = extractVec3(args[0]!);
    const b = extractVec3(args[1]!);
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  return undefined;
}

function isComplexInitCallName(cleanName: string): boolean {
  return (
    cleanName === "Complex" ||
    cleanName === "fromReal" ||
    cleanName === "fromPolar" ||
    cleanName.startsWith("Complex.") ||
    cleanName.startsWith("Modelica.ComplexMath.")
  );
}

function getCallArgIds(arena: DAEBuilder, exprId: number): number[] {
  const firstArg = arena.getExprLeft(exprId);
  const argCount = arena.getExprRight(exprId);
  const ids: number[] = [];
  for (let i = 0; i < argCount; i++) {
    if (i === 0) {
      if (firstArg >= 0) ids.push(firstArg);
    } else {
      const slot = exprId + i;
      if (slot < arena.exprCount && arena.getExprKind(slot) === ExprKind.Tuple) {
        const arg = arena.getExprLeft(slot);
        if (arg >= 0) ids.push(arg);
      } else if (firstArg >= 0) {
        ids.push(firstArg + i);
      }
    }
  }
  return ids;
}

function exprNeedsRichInitEval(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0 || exprId >= arena.exprCount) return false;
  let cache = exprNeedsRichEvalCache.get(arena);
  if (!cache) {
    cache = new Map<number, boolean>();
    exprNeedsRichEvalCache.set(arena, cache);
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
    if (kind === ExprKind.Call) {
      const rawName = arena.interner.resolve(arena.getExprData1(id)) ?? "";
      const cleanName = rawName.replace(/^\.+/, "");
      if (isFastInitCallName(cleanName)) {
        needs = true;
        break;
      }
      for (const aId of getCallArgIds(arena, id)) stack.push(aId);
    } else if (kind === ExprKind.Subscript) {
      let curBase = arena.getExprData1(id);
      let hasStringSub = false;
      let checkNode = id;
      while (checkNode >= 0 && arena.getExprKind(checkNode) === ExprKind.Subscript) {
        const fSub = arena.getExprLeft(checkNode);
        const sCnt = arena.getExprRight(checkNode);
        for (let s = 0; s < sCnt; s++) {
          const slotIdx = checkNode + s;
          const sExpr =
            s === 0
              ? fSub
              : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
                ? arena.getExprLeft(slotIdx)
                : fSub + s;
          if (sExpr >= 0 && arena.getExprKind(sExpr) === ExprKind.StringLiteral) {
            hasStringSub = true;
          } else if (sExpr >= 0) {
            stack.push(sExpr);
          }
        }
        checkNode = arena.getExprData1(checkNode);
      }
      curBase = checkNode;
      if (hasStringSub && curBase >= 0 && arena.getExprKind(curBase) === ExprKind.Call) {
        needs = true;
        break;
      }
      if (curBase >= 0) stack.push(curBase);
    } else if (kind === ExprKind.Binary || kind === ExprKind.Range) {
      const d1 = arena.getExprData1(id);
      const l = arena.getExprLeft(id);
      const r = arena.getExprRight(id);
      if (kind === ExprKind.Range && d1 >= 0) stack.push(d1);
      if (l >= 0) stack.push(l);
      if (r >= 0) stack.push(r);
    } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      const l = arena.getExprLeft(id);
      if (l >= 0) stack.push(l);
    } else if (kind === ExprKind.IfElse) {
      stack.push(arena.getExprData1(id), arena.getExprLeft(id), arena.getExprRight(id));
    } else if (kind === ExprKind.Der || kind === ExprKind.Pre) {
      stack.push(arena.getExprData1(id));
    } else if (kind === ExprKind.ArrayCtor) {
      for (const eId of getSequenceElements(arena, id, arena.getExprData1(id), arena.getExprLeft(id))) {
        stack.push(eId);
      }
    }
  }
  cache.set(exprId, needs);
  return needs;
}

function makeComplexObj(re: number, im: number): ArenaObjectValue {
  return {
    __kind: "object",
    fields: new Map<string, ArenaValue>([
      ["re", re],
      ["im", im],
    ]),
  };
}

function toComplexParts(val: ArenaValue): [number, number] {
  if (typeof val === "number") return [val, 0];
  if (typeof val === "boolean") return [val ? 1 : 0, 0];
  if (isArenaObject(val)) {
    const re = val.fields.get("re");
    const im = val.fields.get("im");
    return [typeof re === "number" ? re : arenaValueToScalar(re), typeof im === "number" ? im : arenaValueToScalar(im)];
  }
  if (Array.isArray(val)) {
    if (val.length >= 2 && typeof val[0] === "number" && typeof val[1] === "number") {
      return [val[0], val[1]];
    }
    if (val.length > 0) return [arenaValueToScalar(val[0]), 0];
  }
  return [0, 0];
}

function evalComplexInitCall(cleanName: string, args: ArenaValue[]): ArenaValue | undefined {
  const short = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
  if (cleanName === "Complex" || cleanName === "Complex.'constructor'.fromReal" || short === "fromReal") {
    const re = args.length > 0 ? arenaValueToScalar(args[0]) : 0;
    const im = args.length > 1 ? arenaValueToScalar(args[1]) : 0;
    return makeComplexObj(re, im);
  }
  if (cleanName === "Complex.'constructor'.fromPolar" || short === "fromPolar") {
    const len = args.length > 0 ? arenaValueToScalar(args[0]) : 0;
    const phi = args.length > 1 ? arenaValueToScalar(args[1]) : 0;
    return makeComplexObj(len * Math.cos(phi), len * Math.sin(phi));
  }
  if (cleanName === "Modelica.ComplexMath.j") {
    return makeComplexObj(0, 1);
  }
  if (cleanName === "Modelica.ComplexMath.real" && args.length >= 1) {
    return toComplexParts(args[0]!)[0];
  }
  if (cleanName === "Modelica.ComplexMath.imag" && args.length >= 1) {
    return toComplexParts(args[0]!)[1];
  }
  if (cleanName === "Modelica.ComplexMath.conj" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    return makeComplexObj(re, -im);
  }
  if (cleanName === "Modelica.ComplexMath.abs" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    return Math.hypot(re, im);
  }
  if (cleanName === "Modelica.ComplexMath.arg" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    return Math.atan2(im + 0, re + 0);
  }
  if (cleanName === "Modelica.ComplexMath.exp" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    const r = Math.exp(re);
    return makeComplexObj(r * Math.cos(im), r * Math.sin(im));
  }
  if (cleanName === "Modelica.ComplexMath.log" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    return makeComplexObj(Math.log(Math.hypot(re, im)), Math.atan2(im, re));
  }
  if (cleanName === "Modelica.ComplexMath.sqrt" && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    const r = Math.hypot(re, im);
    const phi = Math.atan2(im, re) * 0.5;
    const sr = Math.sqrt(r);
    return makeComplexObj(sr * Math.cos(phi), sr * Math.sin(phi));
  }
  if ((cleanName === "Modelica.ComplexMath.sin" || cleanName === "Modelica.ComplexMath.cos") && args.length >= 1) {
    const [re, im] = toComplexParts(args[0]!);
    if (cleanName.endsWith(".sin")) {
      return makeComplexObj(Math.sin(re) * Math.cosh(im), Math.cos(re) * Math.sinh(im));
    }
    return makeComplexObj(Math.cos(re) * Math.cosh(im), -Math.sin(re) * Math.sinh(im));
  }
  if (cleanName === "Modelica.ComplexMath.sum" && args.length >= 1) {
    let re = 0;
    let im = 0;
    const items = Array.isArray(args[0]) ? args[0] : args;
    for (const item of items) {
      const [r, m] = toComplexParts(item);
      re += r;
      im += m;
    }
    return makeComplexObj(re, im);
  }
  if (cleanName === "Modelica.ComplexMath.product" && args.length >= 1) {
    let re = 1;
    let im = 0;
    const items = Array.isArray(args[0]) ? args[0] : args;
    for (const item of items) {
      const [r, m] = toComplexParts(item);
      const nextRe = re * r - im * m;
      const nextIm = re * m + im * r;
      re = nextRe;
      im = nextIm;
    }
    return makeComplexObj(re, im);
  }
  if (cleanName.startsWith("Complex.'+'") || cleanName === "Complex.add") {
    if (args.length === 1) {
      const [re, im] = toComplexParts(args[0]!);
      return makeComplexObj(re, im);
    }
    if (args.length >= 2) {
      const [ar, ai] = toComplexParts(args[0]!);
      const [br, bi] = toComplexParts(args[1]!);
      return makeComplexObj(ar + br, ai + bi);
    }
  }
  if (cleanName.startsWith("Complex.'-'") || cleanName === "Complex.subtract" || cleanName === "Complex.negate") {
    if (args.length === 1 || short === "negate") {
      const [re, im] = toComplexParts(args[0]!);
      return makeComplexObj(-re, -im);
    }
    if (args.length >= 2) {
      const [ar, ai] = toComplexParts(args[0]!);
      const [br, bi] = toComplexParts(args[1]!);
      return makeComplexObj(ar - br, ai - bi);
    }
  }
  if (cleanName.startsWith("Complex.'*'") || cleanName === "Complex.multiply") {
    if (args.length >= 2) {
      const [ar, ai] = toComplexParts(args[0]!);
      const [br, bi] = toComplexParts(args[1]!);
      return makeComplexObj(ar * br - ai * bi, ar * bi + ai * br);
    }
  }
  if (cleanName.startsWith("Complex.'/'") || cleanName === "Complex.divide") {
    if (args.length >= 2) {
      const [ar, ai] = toComplexParts(args[0]!);
      const [br, bi] = toComplexParts(args[1]!);
      const d = br * br + bi * bi;
      if (d === 0) return makeComplexObj(NaN, NaN);
      return makeComplexObj((ar * br + ai * bi) / d, (ai * br - ar * bi) / d);
    }
  }
  if (cleanName.startsWith("Complex.'^'") || cleanName === "Complex.power") {
    if (args.length >= 2) {
      const [ar, ai] = toComplexParts(args[0]!);
      const [br, bi] = toComplexParts(args[1]!);
      if (ai === 0 && bi === 0) return makeComplexObj(Math.pow(ar, br), 0);
      const r = Math.hypot(ar, ai);
      if (r === 0) return makeComplexObj(br === 0 && bi === 0 ? 1 : 0, 0);
      const logR = Math.log(r);
      const theta = Math.atan2(ai, ar);
      const expRe = br * logR - bi * theta;
      const expIm = br * theta + bi * logR;
      const mag = Math.exp(expRe);
      return makeComplexObj(mag * Math.cos(expIm), mag * Math.sin(expIm));
    }
  }
  return undefined;
}

function lookupInitFunctionArena(arena: DAEBuilder, rawOrCleanName: string, nameId?: number): DAEBuilder | undefined {
  const cleanName = rawOrCleanName.replace(/^\.+/, "");
  const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
  const root = arena.parentDae;
  return (
    (nameId !== undefined ? (arena.functions?.get(nameId) ?? arena.getFunction?.(nameId)) : undefined) ??
    arena.getFunction?.(rawOrCleanName) ??
    arena.getFunction?.(cleanName) ??
    arena.getFunction?.(shortName) ??
    (nameId !== undefined ? (root?.functions?.get(nameId) ?? root?.getFunction?.(nameId)) : undefined) ??
    root?.getFunction?.(rawOrCleanName) ??
    root?.getFunction?.(cleanName) ??
    root?.getFunction?.(shortName)
  );
}

function resolveRecordFieldIndex(
  arena: DAEBuilder,
  fnArena: DAEBuilder | undefined,
  fieldKey: string,
  arrLen: number,
): number {
  if (fnArena) {
    const outputs: { idx: number; name: string }[] = [];
    const inputs: { idx: number; name: string }[] = [];
    for (let i = 0; i < fnArena.varCount; i++) {
      if (fnArena.isVarRemoved(i)) continue;
      const c = fnArena.getVarCausality(i);
      const nm = fnArena.getVarName(i);
      if (c === 2 /* Output */) outputs.push({ idx: i, name: nm });
      else if (c === 1 /* Input */) inputs.push({ idx: i, name: nm });
    }
    if (outputs.length > 1) {
      const idx = outputs.findIndex((o) => o.name === fieldKey);
      if (idx >= 0 && idx < arrLen) return idx;
    }
    if (outputs.length === 1) {
      const customType = fnArena.getVarCustomType(outputs[0]!.idx);
      if (customType) {
        const ctorArena = lookupInitFunctionArena(arena, customType);
        if (ctorArena) {
          let inIdx = 0;
          for (let i = 0; i < ctorArena.varCount; i++) {
            if (!ctorArena.isVarRemoved(i) && ctorArena.getVarCausality(i) === 1 /* Input */) {
              if (ctorArena.getVarName(i) === fieldKey && inIdx < arrLen) return inIdx;
              inIdx++;
            }
          }
        }
      }
    }
    const inIdx = inputs.findIndex((inp) => inp.name === fieldKey);
    if (inIdx >= 0 && inIdx < arrLen) return inIdx;
  }
  if (arrLen === 2) {
    if (fieldKey === "re" || fieldKey === "T") return 0;
    if (fieldKey === "im" || fieldKey === "w") return 1;
  }
  return -1;
}

function evalRichInitValue(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  depth: number,
): ArenaValue {
  if (exprId < 0 || exprId >= arena.exprCount || depth > 64) return 0;
  if (!exprNeedsRichInitEval(arena, exprId)) {
    return evaluateArenaArgValue(arena, exprId, valuesByStringId);
  }
  const kind = arena.getExprKind(exprId);
  const d1 = arena.getExprData1(exprId);
  const l = arena.getExprLeft(exprId);
  const r = arena.getExprRight(exprId);

  switch (kind) {
    case ExprKind.Negate:
      return -arenaValueToScalar(evalRichInitValue(arena, l, valuesByStringId, depth + 1));
    case ExprKind.Unary: {
      const v = arenaValueToScalar(evalRichInitValue(arena, l, valuesByStringId, depth + 1));
      if (d1 === UnaryOp.Negate) return -v;
      if (d1 === UnaryOp.Not) return v === 0 ? 1 : 0;
      return v;
    }
    case ExprKind.Binary: {
      const lv = arenaValueToScalar(evalRichInitValue(arena, l, valuesByStringId, depth + 1));
      const rv = arenaValueToScalar(evalRichInitValue(arena, r, valuesByStringId, depth + 1));
      switch (d1) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return lv + rv;
        case BinOp.Sub:
        case BinOp.ElemSub:
          return lv - rv;
        case BinOp.Mul:
        case BinOp.ElemMul:
          return lv * rv;
        case BinOp.Div:
        case BinOp.ElemDiv:
          return lv / rv;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return Math.pow(lv, rv);
        case BinOp.And:
          return lv !== 0 && rv !== 0 ? 1 : 0;
        case BinOp.Or:
          return lv !== 0 || rv !== 0 ? 1 : 0;
        case BinOp.Eq:
          return lv === rv ? 1 : 0;
        case BinOp.Neq:
          return lv !== rv ? 1 : 0;
        case BinOp.Lt:
          return lv < rv ? 1 : 0;
        case BinOp.Gt:
          return lv > rv ? 1 : 0;
        case BinOp.Lte:
          return lv <= rv ? 1 : 0;
        case BinOp.Gte:
          return lv >= rv ? 1 : 0;
        default:
          return 0;
      }
    }
    case ExprKind.IfElse: {
      const cond = arenaValueToScalar(evalRichInitValue(arena, d1, valuesByStringId, depth + 1));
      return evalRichInitValue(arena, cond !== 0 ? l : r, valuesByStringId, depth + 1);
    }
    case ExprKind.ArrayCtor: {
      const elems = getSequenceElements(arena, exprId, d1, l);
      return elems.map((eid) => evalRichInitValue(arena, eid, valuesByStringId, depth + 1));
    }
    case ExprKind.Call: {
      const rawName = arena.interner.resolve(d1) ?? "";
      const cleanName = rawName.replace(/^\.+/, "");
      const argIds = getCallArgIds(arena, exprId);
      const richArgs = argIds.map((aid) => evalRichInitValue(arena, aid, valuesByStringId, depth + 1));
      if (isComplexInitCallName(cleanName)) {
        const cRes = evalComplexInitCall(cleanName, richArgs);
        if (cRes !== undefined) return cRes;
      }
      if (isMultiBodyFramesInitCallName(cleanName)) {
        const mbRes = evalMultiBodyFramesInitCall(cleanName, richArgs);
        if (mbRes !== undefined) return mbRes;
      }
      const fnRes = evaluateArenaFunctionCall(arena.parentDae ?? arena, d1, richArgs);
      if (fnRes !== null && fnRes !== undefined) return fnRes;
      return evaluateArenaRuntime(arena, exprId, valuesByStringId);
    }
    case ExprKind.Subscript: {
      let rootBaseId = d1;
      const subChain: number[] = [exprId];
      while (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.Subscript) {
        subChain.unshift(rootBaseId);
        rootBaseId = arena.getExprData1(rootBaseId);
      }
      if (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.Call) {
        let cur: unknown = evalRichInitValue(arena, rootBaseId, valuesByStringId, depth + 1);
        const fnNameId = arena.getExprData1(rootBaseId);
        const fnName = arena.interner.resolve(fnNameId) ?? "";
        const fnArena = lookupInitFunctionArena(arena, fnName, fnNameId);
        for (const subNode of subChain) {
          const fSub = arena.getExprLeft(subNode);
          const sCnt = arena.getExprRight(subNode);
          for (let s = 0; s < sCnt; s++) {
            const slotIdx = subNode + s;
            const sExpr =
              s === 0
                ? fSub
                : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
                  ? arena.getExprLeft(slotIdx)
                  : fSub + s;
            if (sExpr >= 0 && arena.getExprKind(sExpr) === ExprKind.StringLiteral) {
              const fieldKey = arena.interner.resolve(arena.getExprData1(sExpr)) ?? "";
              if (isArenaObject(cur as ArenaValue)) {
                cur = (cur as ArenaObjectValue).fields.get(fieldKey);
              } else if (Array.isArray(cur)) {
                const idx = resolveRecordFieldIndex(arena, fnArena, fieldKey, cur.length);
                cur = idx >= 0 ? cur[idx] : undefined;
              } else {
                cur = undefined;
              }
            } else {
              const idxVal = Math.round(
                arenaValueToScalar(evalRichInitValue(arena, sExpr, valuesByStringId, depth + 1)),
              );
              cur = Array.isArray(cur) && idxVal >= 1 && idxVal <= cur.length ? cur[idxVal - 1] : undefined;
            }
          }
        }
        return (cur as ArenaValue) ?? 0;
      }
      return evaluateArenaArgValue(arena, exprId, valuesByStringId);
    }
    default:
      return evaluateArenaArgValue(arena, exprId, valuesByStringId);
  }
}

export function safeEvalInitRuntime(arena: DAEBuilder, exprId: number, valuesByStringId: Float64Array): number {
  if (exprId === -1) return 0;
  try {
    if (exprNeedsRichInitEval(arena, exprId)) {
      return arenaValueToScalar(evalRichInitValue(arena, exprId, valuesByStringId, 0));
    }
    return evaluateArenaRuntime(arena, exprId, valuesByStringId);
  } catch {
    return NaN;
  }
}

/** Evaluates an initialization expression preserving nested arrays and record objects. */
export function evaluateInitRichValue(arena: DAEBuilder, exprId: number, valuesByStringId: Float64Array): ArenaValue {
  return evalRichInitValue(arena, exprId, valuesByStringId, 0);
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
      const rPert = safeEvalInitRuntime(arena, resExprId, valuesByStringId);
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

function assignInitValueTarget(
  arena: DAEBuilder,
  targetExprId: number,
  value: ArenaValue,
  valuesByStringId: Float64Array,
): void {
  if (targetExprId < 0) return;
  if (
    arena.getExprKind(targetExprId) === ExprKind.Subscript &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    let cur = targetExprId;
    const suffixes: string[] = [];
    let ok = true;
    while (cur >= 0 && arena.getExprKind(cur) === ExprKind.Subscript) {
      const fSub = arena.getExprLeft(cur);
      const sCnt = arena.getExprRight(cur);
      const idxs: string[] = [];
      let fieldPart: string | null = null;
      for (let s = 0; s < sCnt; s++) {
        const slotIdx = cur + s;
        const sExpr =
          s === 0
            ? fSub
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : fSub + s;
        if (sExpr >= 0 && arena.getExprKind(sExpr) === ExprKind.StringLiteral) {
          fieldPart = arena.interner.resolve(arena.getExprData1(sExpr)) ?? "";
        } else {
          const iv = Math.round(safeEvalInitRuntime(arena, sExpr, valuesByStringId));
          if (!Number.isFinite(iv)) {
            ok = false;
            break;
          }
          idxs.push(String(iv));
        }
      }
      if (!ok) break;
      if (fieldPart !== null) suffixes.unshift(`.${fieldPart}`);
      else if (idxs.length > 0) suffixes.unshift(`[${idxs.join(",")}]`);
      cur = arena.getExprData1(cur);
    }
    if (ok && cur >= 0 && arena.getExprKind(cur) === ExprKind.Name) {
      const baseName = arena.interner.resolve(arena.getExprData1(cur));
      if (baseName) {
        const fullPrefix = `${baseName}${suffixes.join("")}`;
        const writeRec = (prefix: string, v: ArenaValue): void => {
          if (typeof v === "number" || typeof v === "boolean") {
            const nid = arena.interner.intern(prefix);
            if (nid >= 0 && nid < valuesByStringId.length) {
              valuesByStringId[nid] = typeof v === "boolean" ? (v ? 1 : 0) : v;
            }
            return;
          }
          if (isArenaObject(v)) {
            for (const [fk, fv] of v.fields.entries()) writeRec(`${prefix}.${fk}`, fv);
            return;
          }
          if (Array.isArray(v)) {
            const fields = getArrayFields(v);
            if (fields) {
              for (const [fk, fv] of fields.entries()) writeRec(`${prefix}.${fk}`, fv);
              return;
            }
            const writeArr = (arr: ArenaValue[], idxs: number[]): void => {
              for (let k = 0; k < arr.length; k++) {
                const el = arr[k]!;
                const nextIdxs = [...idxs, k + 1];
                if (Array.isArray(el) && !getArrayFields(el)) writeArr(el, nextIdxs);
                else writeRec(`${prefix}[${nextIdxs.join(",")}]`, el);
              }
            };
            writeArr(v, []);
          }
        };
        writeRec(fullPrefix, value);
        return;
      }
    }
  }
  assignArenaValueTargetRuntime(arena, targetExprId, value, valuesByStringId);
}

function executeInitStatementsInner(
  arena: DAEBuilder,
  startStmtIdx: number,
  stmtCount: number,
  valuesByStringId: Float64Array,
  isInitialSection: boolean,
  depth: number,
): void {
  if (depth > 32 || stmtCount <= 0) return;
  let i = startStmtIdx;
  const endIdx = Math.min(arena.stmtCount, startStmtIdx + stmtCount);

  while (i < endIdx) {
    const kind = arena.getStmtKind(i);
    const data1 = arena.getStmtData1(i);
    const left = arena.getStmtLeft(i);
    const right = arena.getStmtRight(i);
    let nextIdx = i + 1;

    switch (kind) {
      case StmtKind.Assignment: {
        const value = evalRichInitValue(arena, left, valuesByStringId, 0);
        assignInitValueTarget(arena, data1, value, valuesByStringId);
        break;
      }
      case StmtKind.ComplexAssignment: {
        const numTargets = data1;
        nextIdx += numTargets;
        if (numTargets === 1) {
          const targetExprId = arena.getStmtData1(i + 1);
          const value = evalRichInitValue(arena, left, valuesByStringId, 0);
          assignInitValueTarget(arena, targetExprId, value, valuesByStringId);
        } else if (arena.getExprKind(left) === ExprKind.Call) {
          const funcNameId = arena.getExprData1(left);
          const argIds = collectCallArgIdsRuntime(arena, left);
          const richArgs = argIds.map((aid) => evalRichInitValue(arena, aid, valuesByStringId, 0));
          const cevalRes = evaluateArenaFunctionCall(arena.parentDae ?? arena, funcNameId, richArgs);
          const outputs = Array.isArray(cevalRes)
            ? cevalRes
            : cevalRes !== null && cevalRes !== undefined
              ? [cevalRes]
              : null;
          if (outputs) {
            for (let k = 0; k < numTargets && k < outputs.length; k++) {
              const targetExprId = arena.getStmtData1(i + 1 + k);
              const outVal = outputs[k];
              if (outVal !== undefined) assignInitValueTarget(arena, targetExprId, outVal, valuesByStringId);
            }
          } else {
            executeArenaStatements(arena, i, 1 + numTargets, valuesByStringId);
          }
        } else if (arena.getExprKind(left) === ExprKind.Tuple || arena.getExprKind(left) === ExprKind.ArrayCtor) {
          const cnt = arena.getExprData1(left);
          const firstElem = arena.getExprLeft(left);
          for (let k = 0; k < numTargets && k < cnt; k++) {
            const elemExprId = k === 0 ? firstElem : arena.getExprLeft(left + k);
            const targetExprId = arena.getStmtData1(i + 1 + k);
            assignInitValueTarget(
              arena,
              targetExprId,
              evalRichInitValue(arena, elemExprId, valuesByStringId, 0),
              valuesByStringId,
            );
          }
        }
        break;
      }
      case StmtKind.For: {
        const bodySlots = countArenaStatementSlots(arena, i + 1, right);
        nextIdx = i + 1 + bodySlots;
        let startVal = 0;
        let stepVal = 1;
        let endVal = -1;
        if (arena.getExprKind(left) === ExprKind.Range) {
          startVal = safeEvalInitRuntime(arena, arena.getExprData1(left), valuesByStringId);
          const stepId = arena.getExprLeft(left);
          stepVal = stepId >= 0 ? safeEvalInitRuntime(arena, stepId, valuesByStringId) : 1;
          endVal = safeEvalInitRuntime(arena, arena.getExprRight(left), valuesByStringId);
        } else {
          startVal = safeEvalInitRuntime(arena, left, valuesByStringId);
          endVal = startVal;
        }
        if (stepVal !== 0 && Number.isFinite(startVal) && Number.isFinite(stepVal) && Number.isFinite(endVal)) {
          const prev = valuesByStringId[data1] ?? 0;
          let iterCount = 0;
          try {
            const cond = (v: number) => (stepVal > 0 ? v <= endVal + 1e-10 : v >= endVal - 1e-10);
            for (let v = startVal; cond(v); v += stepVal) {
              if (++iterCount > 100_000) break;
              valuesByStringId[data1] = Math.round(v * 1e10) / 1e10;
              try {
                executeInitStatementsInner(arena, i + 1, bodySlots, valuesByStringId, isInitialSection, depth + 1);
              } catch (e) {
                if (e === ArenaBreakSignal) break;
                throw e;
              }
            }
          } finally {
            valuesByStringId[data1] = prev;
          }
        }
        break;
      }
      case StmtKind.While: {
        const bodySlots = countArenaStatementSlots(arena, i + 1, left);
        nextIdx = i + 1 + bodySlots;
        let iterCount = 0;
        while (++iterCount <= 10_000) {
          if (safeEvalInitRuntime(arena, data1, valuesByStringId) === 0) break;
          try {
            executeInitStatementsInner(arena, i + 1, bodySlots, valuesByStringId, isInitialSection, depth + 1);
          } catch (e) {
            if (e === ArenaBreakSignal) break;
            throw e;
          }
        }
        break;
      }
      case StmtKind.If: {
        const blockStart = i + 1;
        const thenSlots = countArenaStatementSlots(arena, blockStart, left);
        nextIdx = blockStart + thenSlots;
        let executed = false;
        if (safeEvalInitRuntime(arena, data1, valuesByStringId) !== 0) {
          executeInitStatementsInner(arena, blockStart, thenSlots, valuesByStringId, isInitialSection, depth + 1);
          executed = true;
        }
        for (let b = 0; b < right; b++) {
          const bIdx = nextIdx;
          const bKind = arena.getStmtKind(bIdx);
          const bCond = arena.getStmtData1(bIdx);
          const bSlots = countArenaStatementSlots(arena, bIdx + 1, arena.getStmtLeft(bIdx));
          nextIdx = bIdx + 1 + bSlots;
          if (!executed && bKind === StmtKind.Block) {
            if (bCond === -1 || safeEvalInitRuntime(arena, bCond, valuesByStringId) !== 0) {
              executeInitStatementsInner(arena, bIdx + 1, bSlots, valuesByStringId, isInitialSection, depth + 1);
              executed = true;
            }
          }
        }
        break;
      }
      case StmtKind.When: {
        const blockStart = i + 1;
        const bodySlots = countArenaStatementSlots(arena, blockStart, left);
        nextIdx = blockStart + bodySlots;
        let executed = false;
        const whenCondActive = (condId: number): boolean => {
          if (!isInitialSection) {
            let hasInitial = false;
            const st = [condId];
            const seen = new Set<number>();
            while (st.length > 0) {
              const eid = st.pop()!;
              if (eid < 0 || seen.has(eid)) continue;
              seen.add(eid);
              const ek = arena.getExprKind(eid);
              if (ek === ExprKind.Call) {
                if (arena.interner.resolve(arena.getExprData1(eid)) === "initial") {
                  hasInitial = true;
                  break;
                }
                for (const aid of collectCallArgIdsRuntime(arena, eid)) st.push(aid);
              } else if (ek === ExprKind.ArrayCtor || ek === ExprKind.Tuple) {
                for (const eid2 of getSequenceElements(arena, eid, arena.getExprData1(eid), arena.getExprLeft(eid))) {
                  st.push(eid2);
                }
              }
            }
            if (!hasInitial) return false;
          }
          return evaluateWhenConditionRuntime(arena, condId, valuesByStringId);
        };
        if (whenCondActive(data1)) {
          executeInitStatementsInner(arena, blockStart, bodySlots, valuesByStringId, isInitialSection, depth + 1);
          executed = true;
        }
        for (let b = 0; b < right; b++) {
          const bIdx = nextIdx;
          const bCond = arena.getStmtData1(bIdx);
          const bSlots = countArenaStatementSlots(arena, bIdx + 1, arena.getStmtLeft(bIdx));
          nextIdx = bIdx + 1 + bSlots;
          if (!executed && whenCondActive(bCond)) {
            executeInitStatementsInner(arena, bIdx + 1, bSlots, valuesByStringId, isInitialSection, depth + 1);
            executed = true;
          }
        }
        break;
      }
      case StmtKind.Return:
        throw ArenaReturnSignal;
      case StmtKind.Break:
        throw ArenaBreakSignal;
      case StmtKind.ProcedureCall: {
        executeArenaStatements(arena, i, 1, valuesByStringId);
        break;
      }
      default:
        break;
    }
    i = nextIdx;
  }
}

/**
 * Executes an initialization/algorithm statement section with full record and array
 * unpacking support so Spice3/composite `rec := fn(...)` assignments populate scalarized fields.
 */
export function executeInitArenaStatements(
  arena: DAEBuilder,
  startStmtIdx: number,
  stmtCount: number,
  valuesByStringId: Float64Array,
  isInitialSection = true,
): void {
  try {
    executeInitStatementsInner(arena, startStmtIdx, stmtCount, valuesByStringId, isInitialSection, 0);
  } catch (e) {
    if (e === ArenaReturnSignal || e === ArenaBreakSignal) return;
    throw e;
  }
}
