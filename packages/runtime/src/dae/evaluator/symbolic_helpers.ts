// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Helper functions for compile-time symbolic evaluation over `DAEBuilder` arenas:
 * raw subscript evaluation, record field access, scalarized array reassembly,
 * linear-algebra/broadcasting binary ops, and structural `size`/`ndims` queries.
 */

import type { QueryDB, SymbolEntry, SymbolId } from "../../runtime.js";
import { BinOp, type DAEBuilder, ExprKind, Variability } from "../wasm_dae.js";
import { lookupRecordConstructorArena } from "../wasm_statement_executor.js";
import { evaluateBuiltinMathFunction } from "./builtins.js";
import type { ArenaExprEvalFn } from "./symbolic_wasm.js";
import { type ArenaValue, type CstNodeLike, isArenaObject, splitTopLevelIndices } from "./value_types.js";

export function evalRawSubscriptIndex(
  rawIdx: string,
  parameters: Map<string, ArenaValue>,
  db?: QueryDB,
  dae?: DAEBuilder,
): number | undefined {
  const trimmed = rawIdx.trim();
  if (parameters.has(trimmed)) {
    const pv = parameters.get(trimmed);
    if (typeof pv === "number") return pv;
  }
  const n = Number(trimmed);
  if (!isNaN(n)) return n;

  if (trimmed.startsWith("size(") && trimmed.endsWith(")")) {
    const inner = trimmed.slice(5, -1).trim();
    const parts = splitTopLevelIndices(inner);
    const vName = parts[0];
    const dNum = parts.length > 1 ? Number(parts[1]) : 1;
    if (vName && parameters.has(vName)) {
      const pVal = parameters.get(vName);
      if (Array.isArray(pVal)) {
        let cur: unknown = pVal;
        let d = 1;
        while (d < dNum && Array.isArray(cur) && cur.length > 0 && Array.isArray(cur[0])) {
          cur = cur[0];
          d++;
        }
        if (Array.isArray(cur)) return cur.length;
      }
    }
  }

  let depth = 0;
  let splitOpIdx = -1;
  for (let i = trimmed.length - 1; i > 0; i--) {
    const ch = trimmed[i];
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") depth--;
    if (depth === 0 && (ch === "+" || ch === "-")) {
      splitOpIdx = i;
      break;
    }
  }
  if (splitOpIdx > 0) {
    const op = trimmed[splitOpIdx];
    const leftStr = trimmed.slice(0, splitOpIdx).trim();
    const rightStr = trimmed.slice(splitOpIdx + 1).trim();
    const lVal = evalRawSubscriptIndex(leftStr, parameters, db, dae);
    const rVal = evalRawSubscriptIndex(rightStr, parameters, db, dae);
    if (lVal !== undefined && rVal !== undefined) {
      return op === "+" ? lVal + rVal : lVal - rVal;
    }
  }

  const effectiveDb = db ?? dae?.db;
  if (effectiveDb && trimmed.includes(".")) {
    const parts = trimmed.split(".");
    const litName = parts.pop()!;
    const typeName = parts.length > 0 ? parts.pop()! : null;
    const dbWithIndex = effectiveDb as QueryDB & { index?: { symbols?: Map<number, SymbolEntry> } };
    const candidateSyms: SymbolEntry[] = typeName
      ? effectiveDb.byName(typeName)
      : dbWithIndex.index?.symbols
        ? Array.from(dbWithIndex.index.symbols.values()).filter((s) => s.kind === "Class")
        : [];
    for (const s of candidateSyms) {
      const idx = resolveEnumLiteralIndexFromSymbol(effectiveDb, s, litName);
      if (idx !== undefined) return idx;
    }
  }

  return undefined;
}

function resolveEnumLiteralIndexFromSymbol(db: QueryDB, s: SymbolEntry, litName: string): number | undefined {
  const metaLits = (s.metadata as Record<string, unknown> | undefined)?.["literals"];
  if (Array.isArray(metaLits)) {
    const idx = metaLits.indexOf(litName);
    if (idx >= 0) return idx + 1;
  }

  const cst = (db.cstNode ? db.cstNode(s.id) : null) as CstNodeLike | null;
  if (cst) {
    const lits: string[] = [];
    const collectEnumLits = (node: CstNodeLike | null | undefined) => {
      if (!node) return;
      if (node.type === "enumeration_literal" || node.type === "EnumerationLiteral") {
        const idNode = (node.children || []).find((c) => c.type === "identifier" || c.type === "IDENT");
        const name = idNode?.text?.trim() ?? node.text?.trim()?.split(/\s+/)[0];
        if (name) lits.push(name);
        return;
      }
      for (const ch of node.children || []) {
        collectEnumLits(ch);
      }
    };
    collectEnumLits(cst);
    if (lits.length > 0) {
      const idx = lits.indexOf(litName);
      if (idx >= 0) return idx + 1;
    }
  }

  const cstText = cst?.text ?? "";
  const match = /enumeration\s*\(([^)]+)\)/.exec(cstText);
  if (match?.[1]) {
    const lits = match[1].split(",").map((x: string) => x.trim().split(/\s+/)[0]);
    const idx = lits.indexOf(litName);
    if (idx >= 0) return idx + 1;
  }
  return undefined;
}

export function resolveRecordFieldAccess(
  dae: DAEBuilder,
  name: string,
  parameters: Map<string, ArenaValue>,
  db: QueryDB | undefined,
  scopeId: SymbolId | undefined,
  visitedVars: Set<number>,
  onlyConstants: boolean,
  functionLookup: ((funcNameId: number, args: ArenaValue[]) => ArenaValue | null) | undefined,
  callerDae: DAEBuilder | undefined,
  instancePrefix: string | undefined,
  evalExpr: ArenaExprEvalFn,
): { matched: true; value: ArenaValue | null } | { matched: false } {
  const dotIdx = name.indexOf(".");
  if (dotIdx <= 0) return { matched: false };

  const root = name.substring(0, dotIdx);
  const rest = name.substring(dotIdx + 1);
  let obj: ArenaValue | null = parameters.get(root) ?? null;
  if (obj === null && root.includes("[")) {
    const subMatch = root.match(/^([^[\]]+)\[(.*)\]$/);
    if (subMatch?.[1] && subMatch[2]) {
      let baseVal: ArenaValue | null = parameters.get(subMatch[1]) ?? null;
      if (baseVal === null && db && scopeId !== undefined) {
        baseVal = resolveQueryDbSymbolValue(db, scopeId, subMatch[1], onlyConstants);
      }
      if (Array.isArray(baseVal)) {
        let cur: ArenaValue = baseVal;
        let ok = true;
        for (const rawIdx of splitTopLevelIndices(subMatch[2])) {
          const idxNum = evalRawSubscriptIndex(rawIdx, parameters, db, dae);
          if (idxNum !== undefined && Array.isArray(cur) && idxNum >= 1 && idxNum <= cur.length) {
            cur = cur[idxNum - 1] as ArenaValue;
          } else {
            ok = false;
            break;
          }
        }
        if (ok) obj = cur;
      }
    }
  }
  if (obj === null) {
    const rootIdx = dae.getVarIdxByName(root);
    if (rootIdx >= 0) {
      const bindExpr = dae.getVarExpression(rootIdx);
      if (typeof bindExpr === "number" && bindExpr >= 0) {
        if (visitedVars.has(rootIdx)) return { matched: true, value: null };
        visitedVars.add(rootIdx);
        try {
          obj = evalExpr(
            dae,
            bindExpr,
            parameters,
            db,
            scopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
          );
        } finally {
          visitedVars.delete(rootIdx);
        }
      }
    }
  }
  if (obj === null && db && scopeId !== undefined) {
    obj = resolveQueryDbSymbolValue(db, scopeId, root, onlyConstants);
  }
  if (obj !== null && isArenaObject(obj)) {
    const segments = rest.split(".");
    let current: ArenaValue | undefined = obj;
    for (const seg of segments) {
      if (!isArenaObject(current)) return { matched: true, value: null };
      current = current.fields.get(seg);
      if (current === undefined) return { matched: true, value: null };
    }
    return { matched: true, value: current ?? null };
  }
  if (obj !== null && Array.isArray(obj) && !rest.includes(".")) {
    const rootIdx = dae.getVarIdxByName(root);
    let customType = rootIdx >= 0 ? dae.getVarCustomType(rootIdx) : undefined;
    if (!customType && rootIdx >= 0) {
      const rootExprId = dae.getVarExpression(rootIdx);
      if (typeof rootExprId === "number" && rootExprId >= 0 && dae.getExprKind(rootExprId) === ExprKind.Call) {
        const calledName = dae.interner.resolve(dae.getExprData1(rootExprId));
        if (calledName) customType = calledName;
      }
    }
    const ctorArena = customType
      ? lookupRecordConstructorArena(dae, customType, callerDae ?? dae.parentDae)
      : undefined;
    if (ctorArena) {
      let fIdx = 0;
      for (let vi = 0; vi < ctorArena.varCount; vi++) {
        if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
          if (ctorArena.getVarName(vi) === rest && fIdx < obj.length) {
            return { matched: true, value: obj[fIdx]! };
          }
          fIdx++;
        }
      }
    }
  }

  return { matched: false };
}

export function resolveScalarizedArrayVariable(
  targetDae: DAEBuilder,
  effectiveName: string,
  parameters: Map<string, ArenaValue>,
  db: QueryDB | undefined,
  scopeId: SymbolId | undefined,
  visitedVars: Set<number>,
  onlyConstants: boolean,
  functionLookup: ((funcNameId: number, args: ArenaValue[]) => ArenaValue | null) | undefined,
  callerDae: DAEBuilder | undefined,
  instancePrefix: string | undefined,
  evalExpr: ArenaExprEvalFn,
): ArenaValue {
  const elements = targetDae.getArrayElementIndices(effectiveName);
  const result: (ArenaValue | null)[] = [];
  for (const idx of elements) {
    const variability = targetDae.getVarVariability(idx);
    if (variability === Variability.Constant || (!onlyConstants && variability === Variability.Parameter)) {
      const bindingExprId = targetDae.getVarExpression(idx);
      if (typeof bindingExprId === "number" && bindingExprId >= 0) {
        if (!visitedVars.has(idx)) {
          visitedVars.add(idx);
          try {
            const evalElem = evalExpr(
              targetDae,
              bindingExprId,
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            );
            result.push(evalElem !== null ? evalElem : targetDae.getVarStartValue(idx));
          } finally {
            visitedVars.delete(idx);
          }
        } else {
          result.push(null);
        }
      } else {
        result.push(targetDae.getVarStartValue(idx));
      }
    } else if (targetDae.isVarFixed(idx)) {
      result.push(targetDae.getVarStartValue(idx));
    } else {
      result.push(null);
    }
  }
  if (elements.length > 0) {
    const lastIdx = elements[elements.length - 1]!;
    const lastVarName = targetDae.getVarName(lastIdx);
    const dimMatch = lastVarName.match(/\[(\d+(?:,\d+)+)\]$/);
    if (dimMatch && dimMatch[1]) {
      const dims = dimMatch[1].split(",").map(Number);
      const total = dims.reduce((acc, d) => acc * d, 1);
      if (dims.length > 1 && total === result.length) {
        type ReshapedElem = ArenaValue | null | ReshapedElem[];
        const reshape = (flat: (ArenaValue | null)[], shape: number[], offset: { idx: number }): ReshapedElem[] => {
          const len = shape[0]!;
          if (shape.length === 1) {
            const slice = flat.slice(offset.idx, offset.idx + len);
            offset.idx += len;
            return slice;
          }
          const rest = shape.slice(1);
          const outArr: ReshapedElem[] = [];
          for (let k = 0; k < len; k++) {
            outArr.push(reshape(flat, rest, offset));
          }
          return outArr;
        };
        return reshape(result, dims, { idx: 0 }) as ArenaValue;
      }
    }
  }
  return result as ArenaValue;
}

/**
 * Recursive helper supporting linear algebra (`*` for 1D dot product, 2D*2D matrix
 * product, 2D*1D matrix-vector, and 1D*2D vector-matrix) and element-wise broadcasting.
 */
export function applyArenaBinaryOp(a: ArenaValue, b: ArenaValue, op: BinOp): ArenaValue | null {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (op === BinOp.Mul) {
      if (a.every((v) => typeof v === "number") && b.every((v) => typeof v === "number")) {
        if (a.length !== b.length) return null;
        let sum = 0;
        for (let i = 0; i < a.length; i++) {
          sum += (a[i] as number) * (b[i] as number);
        }
        return sum;
      }
      const a0 = a[0];
      const b0 = b[0];
      if (a.length > 0 && b.length > 0 && Array.isArray(a0) && Array.isArray(b0) && a0.length === b.length) {
        const cols = b0.length;
        return a.map((row) =>
          Array.from({ length: cols }, (_, j) =>
            (row as number[]).reduce((sum, val, k) => sum + val * ((b[k] as number[])[j] ?? 0), 0),
          ),
        ) as ArenaValue;
      }
      if (a.length > 0 && Array.isArray(a0) && b.every((v) => typeof v === "number") && a0.length === b.length) {
        return a.map((row) => (row as number[]).reduce((sum, val, k) => sum + val * (b[k] as number), 0)) as ArenaValue;
      }
      if (a.every((v) => typeof v === "number") && b.length > 0 && Array.isArray(b0) && a.length === b.length) {
        const cols = b0.length;
        return Array.from({ length: cols }, (_, j) =>
          (a as number[]).reduce((sum, val, k) => sum + val * ((b[k] as number[])[j] ?? 0), 0),
        ) as ArenaValue;
      }
    }
    if (a.length !== b.length) return null;
    const res = a.map((val, idx) => {
      const bVal = b[idx];
      if (bVal === undefined) return null;
      return applyArenaBinaryOp(val, bVal, op);
    });
    if (res.includes(null)) return null;
    return res as ArenaValue;
  } else if (Array.isArray(a)) {
    const res = a.map((val) => applyArenaBinaryOp(val, b, op));
    if (res.includes(null)) return null;
    return res as ArenaValue;
  } else if (Array.isArray(b)) {
    const res = b.map((val) => applyArenaBinaryOp(a, val, op));
    if (res.includes(null)) return null;
    return res as ArenaValue;
  }

  if (typeof a === "string" && typeof b === "string") {
    switch (op) {
      case BinOp.Add:
      case BinOp.ElemAdd:
        return a + b;
      case BinOp.Eq:
        return a === b;
      case BinOp.Neq:
        return a !== b;
    }
  }

  if (typeof a === "number" && typeof b === "number") {
    switch (op) {
      case BinOp.Add:
      case BinOp.ElemAdd:
        return a + b;
      case BinOp.Sub:
      case BinOp.ElemSub:
        return a - b;
      case BinOp.Mul:
      case BinOp.ElemMul:
        return a * b;
      case BinOp.Div:
      case BinOp.ElemDiv:
        return a / b;
      case BinOp.Pow:
      case BinOp.ElemPow:
        return Math.pow(a, b);
      case BinOp.Eq:
        return a === b;
      case BinOp.Neq:
        return a !== b;
      case BinOp.Lt:
        return a < b;
      case BinOp.Lte:
        return a <= b;
      case BinOp.Gt:
        return a > b;
      case BinOp.Gte:
        return a >= b;
    }
  }
  return null;
}

export function evaluateSizeOrNdimsCall(
  dae: DAEBuilder,
  funcName: "size" | "ndims",
  argIds: number[],
  argCount: number,
  parameters: Map<string, ArenaValue>,
  db: QueryDB | undefined,
  scopeId: SymbolId | undefined,
  visitedVars: Set<number>,
  onlyConstants: boolean,
  functionLookup: ((funcNameId: number, args: ArenaValue[]) => ArenaValue | null) | undefined,
  callerDae: DAEBuilder | undefined,
  instancePrefix: string | undefined,
  evalExpr: ArenaExprEvalFn,
): { matched: true; value: ArenaValue | null } | { matched: false } {
  const firstArgId = argIds[0];
  if (firstArgId !== undefined && dae.getExprKind(firstArgId) === ExprKind.Name) {
    const varName = dae.interner.resolve(dae.getExprData1(firstArgId));
    if (varName) {
      let shape: number[] | null = null;
      if (parameters && parameters.has(varName)) {
        const pVal = parameters.get(varName);
        if (Array.isArray(pVal)) {
          const valShape: number[] = [];
          let cur: unknown = pVal;
          while (Array.isArray(cur)) {
            valShape.push(cur.length);
            cur = cur[0];
          }
          shape = valShape;
        }
      }
      if (!shape) {
        const namedShape = dae.getNamedArrayShape(varName) ?? dae.namedArrayShapes.get(varName);
        if (namedShape && namedShape.length > 0) {
          shape = namedShape;
        } else {
          const varIdx = dae.getVarIdxByName(varName);
          if (varIdx >= 0) {
            const varShape = dae.getVarShape(varIdx);
            if (varShape && varShape.length > 0) shape = varShape;
          } else if (dae.hasArrayElements(varName)) {
            const elements = dae.getArrayElementIndices(varName);
            if (elements.length > 0) {
              const lastIdx = elements[elements.length - 1];
              if (lastIdx !== undefined) {
                const lastElemName = dae.getVarName(lastIdx);
                const match = lastElemName.match(/\[([\d,]+)\]$/);
                if (match && match[1]) {
                  shape = match[1].split(",").map(Number);
                }
              }
            }
          }
        }
      }
      if (shape && shape.length > 0) {
        if (funcName === "ndims") return { matched: true, value: shape.length };
        if (funcName === "size") {
          if (argCount === 1) return { matched: true, value: shape };
          const dimArgId = argIds[1];
          if (dimArgId !== undefined) {
            const dim = evalExpr(
              dae,
              dimArgId,
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            );
            if (typeof dim === "number" && dim >= 1 && dim <= shape.length) {
              const s = shape[dim - 1];
              return { matched: true, value: typeof s === "number" && s > 0 ? s : null };
            }
          }
        }
      }
    }
  } else if (firstArgId !== undefined && dae.getExprKind(firstArgId) === ExprKind.Call) {
    const callFuncNameId = dae.getExprData1(firstArgId);
    const fnDae = dae.functions.get(callFuncNameId);
    if (fnDae) {
      let shape: number[] | null = null;
      for (let i = 0; i < fnDae.varCount; i++) {
        if (fnDae.getVarCausality(i) === 2 /* Output */) {
          const varShape = fnDae.getVarShape(i);
          if (varShape && varShape.length > 0 && !varShape.includes(0)) shape = varShape;
          break;
        }
      }
      if (shape && shape.length > 0 && !shape.includes(0)) {
        if (funcName === "ndims") return { matched: true, value: shape.length };
        if (funcName === "size") {
          if (argCount === 1) return { matched: true, value: shape };
          const dimArgId = argIds[1];
          if (dimArgId !== undefined) {
            const dim = evalExpr(
              dae,
              dimArgId,
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            );
            if (typeof dim === "number" && dim >= 1 && dim <= shape.length) {
              return { matched: true, value: shape[dim - 1] ?? null };
            }
          }
        }
      }
    }
  } else if (firstArgId !== undefined && dae.getExprKind(firstArgId) === ExprKind.ArrayCtor) {
    const elementsCount = dae.getExprData1(firstArgId);
    const shape = [elementsCount];
    const firstElementId = dae.getExprLeft(firstArgId);
    if (firstElementId >= 0 && dae.getExprKind(firstElementId) === ExprKind.ArrayCtor) {
      shape.push(dae.getExprData1(firstElementId));
    }
    if (funcName === "ndims") return { matched: true, value: shape.length };
    if (funcName === "size") {
      if (argCount === 1) return { matched: true, value: shape };
      const dimArgId = argIds[1];
      if (dimArgId !== undefined) {
        const dim = evalExpr(
          dae,
          dimArgId,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        );
        if (typeof dim === "number" && dim >= 1 && dim <= shape.length) {
          return { matched: true, value: shape[dim - 1] ?? null };
        }
      }
    }
  }

  return { matched: false };
}

interface QueryModArgLike {
  name?: string;
  evaluationScopeId?: SymbolId;
  nestedArgs?: QueryModArgLike[];
  value?: {
    kind?: string;
    text?: string;
    evaluationScopeId?: SymbolId;
    bindingExpression?: {
      kind?: string;
      text?: string;
      evaluationScopeId?: SymbolId;
    } | null;
  } | null;
}

interface QueryModResultLike {
  args?: QueryModArgLike[];
  evaluationScopeId?: SymbolId;
  bindingExpression?: {
    kind?: string;
    text?: string;
    evaluationScopeId?: SymbolId;
  } | null;
}

const queryDbValueCache = new WeakMap<QueryDB, Map<string, ArenaValue | null>>();

function stepChildInClass(db: QueryDB, parentId: SymbolId, name: string): SymbolEntry | null {
  const resolveSimple = db.query<((n: string) => SymbolEntry | null) | null>("resolveSimpleName", parentId);
  if (resolveSimple) {
    const direct = resolveSimple(name);
    if (direct && direct.kind !== "Reference") return direct;
  }
  const visited = new Set<SymbolId>();
  const queue: SymbolId[] = [parentId];
  while (queue.length > 0 && visited.size < 32) {
    const curId = queue.shift()!;
    if (visited.has(curId)) continue;
    visited.add(curId);
    const children = db.childrenOf(curId);
    const match =
      children.find((c) => c.name === name && c.kind !== "Reference" && c.kind !== "Import") ??
      children.find((c) => c.name === name && c.kind !== "Reference");
    if (match) return match;
    const baseCls = db.query<SymbolEntry | null>("resolvedBaseClass", curId);
    if (baseCls && !visited.has(baseCls.id)) queue.push(baseCls.id);
    for (const c of children) {
      if (c.kind === "Extends") {
        const extBase = db.query<SymbolEntry | null>("resolvedBaseClass", c.id);
        if (extBase && !visited.has(extBase.id)) queue.push(extBase.id);
      }
    }
  }
  return null;
}

function resolvePathFromScope(
  db: QueryDB,
  scopeId: SymbolId | undefined,
  rawName: string,
): { sym?: SymbolEntry; enumValue?: number } | null {
  const hasLeadingDot = rawName.startsWith(".");
  const clean = rawName.replace(/^\.+/, "");
  if (!clean) return null;
  if (!clean.includes(".")) {
    if (scopeId === undefined) return null;
    const resolveName = db.query<((q: string) => SymbolEntry | null) | null>("resolveName", scopeId);
    const sym = resolveName?.(clean) ?? null;
    return sym ? { sym } : null;
  }

  db.ensureFQNIndexed?.(clean);
  const parts = clean.split(".");
  const first = parts[0]!;

  const walkFrom = (startNode: SymbolEntry, fromIdx: number): { sym?: SymbolEntry; enumValue?: number } | null => {
    let cur: SymbolEntry = startNode;
    for (let i = fromIdx; i < parts.length; i++) {
      const part = parts[i]!;
      if (i === parts.length - 1 && cur.kind === "Class") {
        const enumIdx = resolveEnumLiteralIndexFromSymbol(db, cur, part);
        if (enumIdx !== undefined) return { enumValue: enumIdx };
      }
      let next = stepChildInClass(db, cur.id, part);
      if (!next) {
        // Fallback across duplicate package symbol entries sharing the same FQN or parent (e.g. MSL lazy stubs).
        const curFqn = (cur as SymbolEntry & { _fqn?: string })._fqn;
        for (const dup of db.byName(cur.name)) {
          if (dup.id === cur.id) continue;
          const dupFqn = (dup as SymbolEntry & { _fqn?: string })._fqn;
          if ((curFqn && dupFqn === curFqn) || dup.parentId === cur.parentId) {
            if (i === parts.length - 1 && dup.kind === "Class") {
              const enumIdx = resolveEnumLiteralIndexFromSymbol(db, dup, part);
              if (enumIdx !== undefined) return { enumValue: enumIdx };
            }
            next = stepChildInClass(db, dup.id, part);
            if (next) break;
          }
        }
      }
      if (!next) return null;
      cur = next;
    }
    return { sym: cur };
  };

  if (!hasLeadingDot && scopeId !== undefined) {
    const firstResolved = db.query<((q: string) => SymbolEntry | null) | null>("resolveName", scopeId)?.(first) ?? null;
    if (firstResolved) {
      const walked = walkFrom(firstResolved, 1);
      if (walked) return walked;
    }
  }

  const roots = db.byName(first);
  const orderedRoots = [
    ...roots.filter((e) => e.parentId === null && (e.kind === "Class" || e.kind === "Package")),
    ...roots.filter((e) => e.parentId !== null && (e.kind === "Class" || e.kind === "Package")),
    ...roots.filter((e) => e.kind !== "Class" && e.kind !== "Package"),
  ];
  for (const r of orderedRoots) {
    const walked = walkFrom(r, 1);
    if (walked) return walked;
  }

  // Last-resort ancestor-chain match for the leaf symbol (or enum class + literal)
  const leaf = parts[parts.length - 1]!;
  const matchesChain = (sym: SymbolEntry, idxFromEnd: number): boolean => {
    let cur: SymbolEntry | undefined = sym;
    for (let pi = parts.length - 1 - idxFromEnd; pi >= 0; pi--) {
      if (!cur || cur.name !== parts[pi]) return false;
      cur = cur.parentId !== null ? db.symbol(cur.parentId) ?? undefined : undefined;
    }
    return true;
  };
  for (const cand of db.byName(leaf)) {
    if (cand.kind !== "Reference" && cand.kind !== "Import" && matchesChain(cand, 0)) {
      return { sym: cand };
    }
  }
  if (parts.length >= 2) {
    const enumClsName = parts[parts.length - 2]!;
    for (const enumCls of db.byName(enumClsName)) {
      if (enumCls.kind === "Class" && matchesChain(enumCls, 1)) {
        const enumIdx = resolveEnumLiteralIndexFromSymbol(db, enumCls, leaf);
        if (enumIdx !== undefined) return { enumValue: enumIdx };
      }
    }
  }

  return null;
}

function findInheritedModificationArg(
  db: QueryDB,
  startScopeId: SymbolId | undefined,
  targetName: string,
): { arg: QueryModArgLike; evalScopeId: SymbolId } | null {
  if (startScopeId === undefined || targetName.includes(".")) return null;
  const visited = new Set<SymbolId>();
  const queue: SymbolId[] = [startScopeId];
  while (queue.length > 0 && visited.size < 24) {
    const curId = queue.shift()!;
    if (visited.has(curId)) continue;
    visited.add(curId);

    const effMod = db.query<QueryModResultLike | null>("effectiveModification", curId);
    const effArg = effMod?.args?.find((a) => a.name === targetName);
    if (effArg && (effArg.value?.bindingExpression || effArg.value?.text || (effArg.nestedArgs?.length ?? 0) > 0)) {
      return {
        arg: effArg,
        evalScopeId: effArg.value?.bindingExpression?.evaluationScopeId ?? effArg.evaluationScopeId ?? curId,
      };
    }

    for (const child of db.childrenOf(curId)) {
      if (child.kind !== "Extends") continue;
      const extMod = db.query<QueryModResultLike | null>("extendsModificationParsed", child.id);
      const extArg = extMod?.args?.find((a) => a.name === targetName);
      if (extArg && (extArg.value?.bindingExpression || extArg.value?.text || (extArg.nestedArgs?.length ?? 0) > 0)) {
        return {
          arg: extArg,
          evalScopeId: extArg.value?.bindingExpression?.evaluationScopeId ?? extArg.evaluationScopeId ?? curId,
        };
      }
      const extBase = db.query<SymbolEntry | null>("resolvedBaseClass", child.id);
      if (extBase && !visited.has(extBase.id)) queue.push(extBase.id);
    }

    const baseCls = db.query<SymbolEntry | null>("resolvedBaseClass", curId);
    if (baseCls && !visited.has(baseCls.id)) queue.push(baseCls.id);
  }
  return null;
}

function tokenizeModelicaConstExpr(input: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i]!;
    if (ch <= " ") {
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < n - 1 && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (input[j] === "\\") {
          j += 2;
          continue;
        }
        if (input[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      tokens.push(input.slice(i, j));
      i = j;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && input[i + 1]! >= "0" && input[i + 1]! <= "9")) {
      let j = i;
      while (j < n && ((input[j]! >= "0" && input[j]! <= "9") || input[j] === ".")) j++;
      if (j < n && (input[j] === "e" || input[j] === "E")) {
        j++;
        if (j < n && (input[j] === "+" || input[j] === "-")) j++;
        while (j < n && input[j]! >= "0" && input[j]! <= "9") j++;
      }
      tokens.push(input.slice(i, j));
      i = j;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "<>" ||
      two === ".+" ||
      two === ".-" ||
      two === ".*" ||
      two === "./" ||
      two === ".^"
    ) {
      tokens.push(two);
      i += 2;
      continue;
    }
    if ("+-*/^=<>(){}[],;:.".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      let j = i + 1;
      while (
        j < n &&
        ((input[j]! >= "a" && input[j]! <= "z") ||
          (input[j]! >= "A" && input[j]! <= "Z") ||
          (input[j]! >= "0" && input[j]! <= "9") ||
          input[j] === "_")
      ) {
        j++;
      }
      tokens.push(input.slice(i, j));
      i = j;
      continue;
    }
    tokens.push(ch);
    i++;
  }
  return tokens;
}

function evalModelicaConstTextExpr(
  text: string,
  resolveIdent: (ident: string) => ArenaValue | null,
): ArenaValue | null {
  const tokens = tokenizeModelicaConstExpr(text);
  if (tokens.length === 0) return null;
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const consume = (): string | undefined => tokens[pos++];

  const parseIf = (): ArenaValue | null => {
    if (peek() !== "if") return parseOr();
    consume();
    const cond = parseOr();
    if (consume() !== "then") return null;
    const tBranch = parseIf();
    while (peek() === "elseif") {
      consume();
      const ec = parseOr();
      if (consume() !== "then") return null;
      const eb = parseIf();
      if (cond === false || cond === 0) {
        if (ec === true || (typeof ec === "number" && ec !== 0)) {
          // consume remaining branches and return eb
          while (peek() === "elseif") {
            consume();
            parseOr();
            if (consume() !== "then") return null;
            parseIf();
          }
          if (consume() !== "else") return null;
          parseIf();
          return eb;
        }
      }
    }
    if (consume() !== "else") return null;
    const fBranch = parseIf();
    if (cond === null) return null;
    const isTrue = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : false;
    return isTrue ? tBranch : fBranch;
  };

  const parseOr = (): ArenaValue | null => {
    let left = parseAnd();
    while (peek() === "or") {
      consume();
      const right = parseAnd();
      if (left === null || right === null) return null;
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };

  const parseAnd = (): ArenaValue | null => {
    let left = parseNot();
    while (peek() === "and") {
      consume();
      const right = parseNot();
      if (left === null || right === null) return null;
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };

  const parseNot = (): ArenaValue | null => {
    if (peek() === "not") {
      consume();
      const v = parseRel();
      return v === null ? null : !Boolean(v);
    }
    return parseRel();
  };

  const parseRel = (): ArenaValue | null => {
    const left = parseAdd();
    const opTok = peek();
    if (opTok === "==" || opTok === "<>" || opTok === "<" || opTok === "<=" || opTok === ">" || opTok === ">=") {
      consume();
      const right = parseAdd();
      if (left === null || right === null) return null;
      const binOp =
        opTok === "=="
          ? BinOp.Eq
          : opTok === "<>"
            ? BinOp.Neq
            : opTok === "<"
              ? BinOp.Lt
              : opTok === "<="
                ? BinOp.Lte
                : opTok === ">"
                  ? BinOp.Gt
                  : BinOp.Gte;
      return applyArenaBinaryOp(left, right, binOp);
    }
    return left;
  };

  const parseAdd = (): ArenaValue | null => {
    let left = parseMul();
    while (peek() === "+" || peek() === "-" || peek() === ".+" || peek() === ".-") {
      const op = consume()!;
      const right = parseMul();
      if (left === null || right === null) return null;
      left = applyArenaBinaryOp(left, right, op.includes("+") ? BinOp.Add : BinOp.Sub);
    }
    return left;
  };

  const parseMul = (): ArenaValue | null => {
    let left = parseUnary();
    while (peek() === "*" || peek() === "/" || peek() === ".*" || peek() === "./") {
      const op = consume()!;
      const right = parseUnary();
      if (left === null || right === null) return null;
      left = applyArenaBinaryOp(left, right, op.includes("*") ? BinOp.Mul : BinOp.Div);
    }
    return left;
  };

  const parseUnary = (): ArenaValue | null => {
    if (peek() === "+") {
      consume();
      return parseUnary();
    }
    if (peek() === "-") {
      consume();
      const v = parseUnary();
      if (typeof v === "number") return -v;
      if (Array.isArray(v)) return applyArenaBinaryOp(-1, v, BinOp.Mul);
      return null;
    }
    return parsePow();
  };

  const parsePow = (): ArenaValue | null => {
    const base = parsePrimary();
    if (peek() === "^" || peek() === ".^") {
      consume();
      const exp = parseUnary();
      if (base === null || exp === null) return null;
      return applyArenaBinaryOp(base, exp, BinOp.Pow);
    }
    return base;
  };

  const parsePrimary = (): ArenaValue | null => {
    const tok = peek();
    if (!tok) return null;
    if (tok === "(") {
      consume();
      const val = parseIf();
      if (consume() !== ")") return null;
      return val;
    }
    if (tok === "{" || tok === "[") {
      const close = tok === "{" ? "}" : "]";
      consume();
      const rows: ArenaValue[][] = [[]];
      while (peek() !== undefined && peek() !== close) {
        const el = parseIf();
        if (el === null) return null;
        rows[rows.length - 1]!.push(el);
        if (peek() === ",") {
          consume();
        } else if (peek() === ";") {
          consume();
          rows.push([]);
        } else {
          break;
        }
      }
      if (consume() !== close) return null;
      return tok === "[" && rows.length > 1 ? rows : rows[0]!;
    }
    if (tok.startsWith('"') && tok.endsWith('"')) {
      consume();
      return tok.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    if (tok === "true") {
      consume();
      return true;
    }
    if (tok === "false") {
      consume();
      return false;
    }
    if ((tok[0]! >= "0" && tok[0]! <= "9") || (tok[0] === "." && tok.length > 1 && tok[1]! >= "0" && tok[1]! <= "9")) {
      consume();
      const num = Number(tok);
      return Number.isFinite(num) ? num : null;
    }

    let qName = "";
    if (tok === ".") {
      consume();
      qName = ".";
      const first = consume();
      if (!first) return null;
      qName += first;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) {
      qName = consume()!;
    } else {
      return null;
    }
    while (peek() === "." && tokens[pos + 1] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[pos + 1]!)) {
      consume();
      qName += `.${consume()}`;
    }

    if (peek() === "(") {
      consume();
      const args: ArenaValue[] = [];
      while (peek() !== undefined && peek() !== ")") {
        const arg = parseIf();
        if (arg === null) return null;
        args.push(arg);
        if (peek() === ",") consume();
        else break;
      }
      if (consume() !== ")") return null;
      const cleanFn = qName.replace(/^(Modelica\.)?Math\./, "");
      const mRes = evaluateBuiltinMathFunction(cleanFn, args);
      if (mRes !== undefined) return mRes;
      if (qName === "Real" && args.length === 1) return args[0]!;
      if (qName === "Integer" && typeof args[0] === "number") return Math.trunc(args[0]);
      return null;
    }

    let val = resolveIdent(qName);
    while (peek() === "[" && val !== null) {
      consume();
      const indices: number[] = [];
      while (peek() !== undefined && peek() !== "]") {
        const idxVal = parseIf();
        if (typeof idxVal !== "number") return null;
        indices.push(idxVal);
        if (peek() === ",") consume();
        else break;
      }
      if (consume() !== "]") return null;
      for (const idx of indices) {
        if (!Array.isArray(val) || idx < 1 || idx > val.length) return null;
        val = val[idx - 1] as ArenaValue;
      }
    }
    return val;
  };

  const result = parseIf();
  return pos === tokens.length ? result : null;
}

function evalModArgValue(
  db: QueryDB,
  arg: QueryModArgLike,
  evalScopeId: SymbolId,
  onlyConstants: boolean,
  visitedSyms: Set<SymbolId>,
): ArenaValue | null {
  const bText = arg.value?.bindingExpression?.text ?? arg.value?.text;
  if (bText) {
    return evalModelicaConstTextExpr(bText, (ident) =>
      resolveQueryDbSymbolValue(db, evalScopeId, ident, onlyConstants, visitedSyms),
    );
  }
  if (arg.nestedArgs && arg.nestedArgs.length > 0) {
    const fields = new Map<string, ArenaValue>();
    for (const nArg of arg.nestedArgs) {
      if (!nArg.name) continue;
      const nv = evalModArgValue(
        db,
        nArg,
        nArg.evaluationScopeId ?? evalScopeId,
        onlyConstants,
        visitedSyms,
      );
      if (nv !== null) fields.set(nArg.name, nv);
    }
    return { __kind: "object", fields };
  }
  return null;
}

/**
 * Resolves a simple or qualified constant/parameter/enumeration symbol value from the
 * Salsa `QueryDB`, honoring inheritance (`extends`) modifications and record constants.
 */
export function resolveQueryDbSymbolValue(
  db: QueryDB,
  scopeId: SymbolId | undefined,
  name: string,
  onlyConstants: boolean,
  visitedSyms: Set<SymbolId> = new Set(),
): ArenaValue | null {
  let cache = queryDbValueCache.get(db);
  if (!cache) {
    cache = new Map<string, ArenaValue | null>();
    queryDbValueCache.set(db, cache);
  }
  const cacheKey = `${scopeId ?? -1}|${onlyConstants ? 1 : 0}|${name}`;
  if (visitedSyms.size === 0 && cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  const compute = (): ArenaValue | null => {
    const inheritedOverride = findInheritedModificationArg(db, scopeId, name);
    if (inheritedOverride) {
      const ovVal = evalModArgValue(
        db,
        inheritedOverride.arg,
        inheritedOverride.evalScopeId,
        onlyConstants,
        visitedSyms,
      );
      if (ovVal !== null) return ovVal;
    }

    const found = resolvePathFromScope(db, scopeId, name);
    if (!found) return null;
    if (found.enumValue !== undefined) return found.enumValue;

    const resolved = found.sym;
    if (!resolved || resolved.kind !== "Component") return null;
    if (visitedSyms.has(resolved.id)) return null;

    if (resolved.metadata) {
      const tabularValue = resolved.metadata["lasValue"] ?? resolved.metadata["csvValue"];
      if (tabularValue !== undefined) return tabularValue as ArenaValue;
    }

    const variability =
      (resolved.metadata?.["variability"] as string | undefined) ??
      (resolved.metadata?.["typePrefix"] as string | undefined) ??
      db.query<string | null>("variability", resolved.id);
    if (variability !== "constant" && (onlyConstants || variability !== "parameter")) {
      return null;
    }

    visitedSyms.add(resolved.id);
    try {
      const mod = db.query<QueryModResultLike | null>("effectiveModification", resolved.id);
      const evalScope = mod?.bindingExpression?.evaluationScopeId ?? mod?.evaluationScopeId ?? resolved.parentId ?? scopeId;
      if (mod?.bindingExpression?.text) {
        const val = evalModelicaConstTextExpr(mod.bindingExpression.text, (ident) =>
          resolveQueryDbSymbolValue(db, evalScope ?? undefined, ident, onlyConstants, visitedSyms),
        );
        if (val !== null) return val;
      }

      if (mod?.args && mod.args.length > 0) {
        const fields = new Map<string, ArenaValue>();
        const typeSpec = resolved.metadata?.["typeSpecifier"] as string | undefined;
        if (typeSpec && resolved.parentId !== null) {
          const typeFound = resolvePathFromScope(db, resolved.parentId, typeSpec);
          if (typeFound?.sym && typeFound.sym.kind === "Class") {
            const typeElements =
              db.query<SymbolEntry[] | null>("allElements", typeFound.sym.id) ?? db.childrenOf(typeFound.sym.id);
            for (const el of typeElements) {
              if (el.kind !== "Component") continue;
              const defMod = db.query<QueryModResultLike | null>("effectiveModification", el.id);
              if (defMod?.bindingExpression?.text) {
                const dv = evalModelicaConstTextExpr(defMod.bindingExpression.text, (ident) =>
                  resolveQueryDbSymbolValue(db, typeFound.sym!.id, ident, onlyConstants, visitedSyms),
                );
                if (dv !== null) fields.set(el.name, dv);
              }
            }
          }
        }
        for (const arg of mod.args) {
          if (!arg.name) continue;
          const av = evalModArgValue(
            db,
            arg,
            arg.evaluationScopeId ?? evalScope ?? resolved.parentId ?? 0,
            onlyConstants,
            visitedSyms,
          );
          if (av !== null) fields.set(arg.name, av);
        }
        if (fields.size > 0) return { __kind: "object", fields };
      }

      const fallbackText =
        (resolved.metadata?.["expression"] as string | undefined) ??
        (resolved.metadata?.["value"] as string | undefined);
      if (typeof fallbackText === "string" && fallbackText.trim()) {
        const val = evalModelicaConstTextExpr(fallbackText, (ident) =>
          resolveQueryDbSymbolValue(db, resolved.parentId ?? scopeId, ident, onlyConstants, visitedSyms),
        );
        if (val !== null) return val;
      }
    } finally {
      visitedSyms.delete(resolved.id);
    }

    return null;
  };

  const out = compute();
  if (visitedSyms.size === 0 && out !== null) {
    cache.set(cacheKey, out);
  }
  return out;
}
