// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Helper functions for compile-time symbolic evaluation over `DAEBuilder` arenas:
 * raw subscript evaluation, record field access, scalarized array reassembly,
 * linear-algebra/broadcasting binary ops, and structural `size`/`ndims` queries.
 */

import type { QueryDB, SymbolEntry, SymbolId } from "../../runtime.js";
import { BinOp, type DAEBuilder, ExprKind, Variability } from "../wasm_dae.js";
import { lookupRecordConstructorArena } from "../wasm_statement_executor.js";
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
      // 1. Check indexed metadata literals
      const metaLits = (s.metadata as Record<string, unknown> | undefined)?.["literals"];
      if (Array.isArray(metaLits)) {
        const idx = metaLits.indexOf(litName);
        if (idx >= 0) return idx + 1;
      }

      // 2. CST-native enumeration literals extraction
      const cst = (effectiveDb.cstNode ? effectiveDb.cstNode(s.id) : null) as CstNodeLike | null;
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

      // 3. Fallback text parsing only if CST inspection did not find literals
      const cstText = cst?.text ?? "";
      const match = /enumeration\s*\(([^)]+)\)/.exec(cstText);
      if (match && match[1]) {
        const lits = match[1].split(",").map((x: string) => x.trim().split(/\s+/)[0]);
        const idx = lits.indexOf(litName);
        if (idx >= 0) return idx + 1;
      }
    }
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
