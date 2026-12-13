// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Algebraic & conditional expression simplification and constant substitution
 * over {@link DAEBuilder} linear-memory arenas.
 */

import type { QueryDB, SymbolEntry, SymbolId } from "../runtime.js";
import {
  evaluateConstantArenaExpression,
  getArenaFoldDbContext,
  resolveDbConstantArrayExpr,
  resolveDbEnumLiteral,
} from "./wasm_const_eval.js";
import { BinOp, Causality, DAEBuilder, ExprKind, UnaryOp, Variability, VarType } from "./wasm_dae.js";
import {
  type ArenaConstantValue,
  type ArenaFoldParamLookup,
  type DAEBuilderFoldExtensions,
  arrayValueToArenaExpr,
  isLiteralMinusOne,
  isLiteralOne,
  isLiteralZero,
  isRealTypedArenaExpr,
} from "./wasm_fold_helpers.js";

type EnumDimInfo = { enumFqn: string; literals: string[] } | null;

const dbTableDimEnumCache = new WeakMap<QueryDB, Map<string, EnumDimInfo[] | null>>();

function getDbSymFqn(db: QueryDB, sym: SymbolEntry): string {
  const parts: string[] = [sym.name];
  let cur: SymbolEntry | undefined = sym;
  for (let hop = 0; hop < 32 && cur?.parentId != null; hop++) {
    const parent = db.symbol(cur.parentId);
    if (!parent) break;
    parts.push(parent.name);
    cur = parent;
  }
  return parts.reverse().join(".");
}

function resolveDbSymPath(db: QueryDB, rawPath: string, scopeId: SymbolId, depth = 0): SymbolEntry | null {
  if (depth > 8) return null;
  const clean = rawPath.startsWith(".") ? rawPath.slice(1) : rawPath;
  if (!clean || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(clean)) return null;
  const rn = db.query<((q: string) => SymbolEntry | null) | null>("resolveName", scopeId);
  const direct = rn?.(rawPath) ?? rn?.(clean) ?? null;
  if (direct) return direct;

  const segs = clean.split(".");
  if (segs.length === 0) return null;
  const firstSeg = segs[0]!;
  let cur: SymbolEntry | null = rn?.(firstSeg) ?? null;
  if (!cur) {
    let scId: SymbolId | null | undefined = scopeId;
    for (let hop = 0; hop < 16 && scId != null && !cur; hop++) {
      const cstText = (db.cstNode(scId) as { text?: string } | null | undefined)?.text ?? "";
      const impMatch = new RegExp(`\\bimport\\s+${firstSeg}\\s*=\\s*([A-Za-z_][A-Za-z0-9_.]*)\\s*;`).exec(cstText);
      if (impMatch?.[1]) {
        cur = resolveDbSymPath(db, impMatch[1], scId, depth + 1);
        break;
      }
      scId = db.symbol(scId)?.parentId;
    }
  }
  if (!cur) {
    cur =
      (db.byName(firstSeg) || []).find(
        (s) => s.parentId == null && (s.kind === "Class" || s.kind === "Package" || s.kind === "Type"),
      ) ?? null;
  }
  for (let i = 1; i < segs.length && cur; i++) {
    const seg = segs[i]!;
    let targetId: SymbolId | null = cur.id;
    if (cur.kind === "Component") {
      targetId = db.query<SymbolId | null>("classInstance", cur.id);
    }
    if (targetId == null) return null;
    const kids: SymbolEntry[] = db.childrenOf(targetId) || [];
    cur =
      kids.find((c) => c.name === seg) ??
      db.query<((q: string) => SymbolEntry | null) | null>("resolveName", targetId)?.(seg) ??
      null;
  }
  return cur;
}

function splitTopLevelCommas(text: string): string[] {
  const res: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        res.push(text.slice(start, i));
        start = i + 1;
      }
    }
  }
  res.push(text.slice(start));
  return res;
}

function resolveDbEnumTypeInfo(db: QueryDB, scopeId: SymbolId, typeRef: string): EnumDimInfo {
  let es = resolveDbSymPath(db, typeRef, scopeId);
  for (let hop = 0; hop < 8 && es; hop++) {
    const metaLits = (es.metadata as { literals?: unknown } | undefined)?.literals;
    const cstText = (db.cstNode(es.id) as { text?: string } | null | undefined)?.text ?? "";
    if (Array.isArray(metaLits) || /\benumeration\s*\(/.test(cstText)) break;
    const nextBase = db.query<SymbolEntry | null>("resolvedBaseClass", es.id);
    if (nextBase && nextBase.id !== es.id) {
      es = nextBase;
      continue;
    }
    break;
  }
  if (!es) return null;
  let literals: string[] | null = null;
  const cstText = (db.cstNode(es.id) as { text?: string } | null | undefined)?.text ?? "";
  const m = /\benumeration\s*\(([^)]+)\)/.exec(cstText);
  if (m) {
    literals = splitTopLevelCommas(m[1]!).map((entry) => {
      const t = entry.trim();
      if (t.startsWith("'")) {
        const endQ = t.indexOf("'", 1);
        return endQ > 0 ? t.slice(0, endQ + 1) : t;
      }
      return t.split(/\s+/)[0] ?? t;
    });
  } else {
    const metaLits = (es.metadata as { literals?: unknown } | undefined)?.literals;
    if (Array.isArray(metaLits) && metaLits.length > 0) {
      literals = metaLits.map((l) => String(l));
    }
  }
  if (!literals || literals.length === 0) return null;
  return { enumFqn: getDbSymFqn(db, es), literals };
}

function resolveDbTableEnumSubscripts(arena: DAEBuilder, baseName: string, subIds: number[]): number[] {
  if (arena.extensionMetadata?.["skipConstantTableInlining"]) return subIds;
  if (!subIds.some((id) => arena.getExprKind(id) === ExprKind.IntLiteral)) return subIds;
  const dbCtx = getArenaFoldDbContext(arena);
  if (!dbCtx) return subIds;

  let cache = dbTableDimEnumCache.get(dbCtx.db);
  if (!cache) {
    cache = new Map();
    dbTableDimEnumCache.set(dbCtx.db, cache);
  }
  const cacheKey = `${dbCtx.scopeId}:${baseName}`;
  let dimEnums = cache.get(cacheKey);
  if (dimEnums === undefined) {
    dimEnums = null;
    const sym = resolveDbSymPath(dbCtx.db, baseName, dbCtx.scopeId);
    if (sym && sym.kind === "Component") {
      const declDims = dbCtx.db.query<Array<{ kind?: string; text?: string }> | null>("arrayDimensions", sym.id);
      if (Array.isArray(declDims) && declDims.length > 0) {
        const evalScope = sym.parentId ?? dbCtx.scopeId;
        const resolved = declDims.map((d) =>
          d?.kind === "expression" && typeof d.text === "string"
            ? resolveDbEnumTypeInfo(dbCtx.db, evalScope, d.text.trim())
            : null,
        );
        if (resolved.some((e) => e !== null)) dimEnums = resolved;
      }
    }
    cache.set(cacheKey, dimEnums);
  }
  if (!dimEnums) return subIds;

  let changed = false;
  const out = subIds.map((sId, idx) => {
    const info = idx < dimEnums!.length ? dimEnums![idx] : null;
    if (info && arena.getExprKind(sId) === ExprKind.IntLiteral) {
      const ord = arena.getExprData1(sId);
      if (ord >= 1 && ord <= info.literals.length) {
        changed = true;
        return arena.addEnumLiteral(ord, `${info.enumFqn}.${info.literals[ord - 1]}`);
      }
    }
    return sId;
  });
  return changed ? out : subIds;
}

/**
 * Simplifies an expression by resolving IfElse branches whose condition evaluates to constant.
 */
export function simplifyArenaIfElse(
  arena: DAEBuilder,
  exprId: number,
  paramMap?: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
  onlyConstants = false,
  allowFinalBoolParams = false,
): number {
  const memo = new Map<number, number>();
  const visit = (eid: number, allowFinal: boolean): number => {
    if (eid < 0 || eid >= arena.exprCount) return eid;
    const memoKey = eid * 2 + (allowFinal ? 1 : 0);
    const cached = memo.get(memoKey);
    if (cached !== undefined) return cached;
    let res = eid;
    const kind = arena.getExprKind(eid);
    switch (kind) {
      case ExprKind.IfElse: {
        const condId = arena.getExprData1(eid);
        let condVal = evaluateConstantArenaExpression(
          arena,
          condId,
          paramMap,
          nameToIdx,
          0,
          undefined,
          undefined,
          onlyConstants,
        );
        if (condVal === null && onlyConstants && condId >= 0 && arena.getExprKind(condId) === ExprKind.Name) {
          const cName = arena.interner.resolve(arena.getExprData1(condId));
          if (cName) {
            const allMap = paramMap?._allParamMap;
            const vIdx = nameToIdx ? nameToIdx.get(cName) : arena.getVarIdxByName(cName);
            const isZeroGainGuard =
              vIdx !== undefined &&
              vIdx >= 0 &&
              arena.isVarProtected(vIdx) &&
              arena.isVarFixed(vIdx) &&
              (cName === "zeroGain" || cName.endsWith(".zeroGain"));
            if (
              vIdx !== undefined &&
              vIdx >= 0 &&
              arena.getVarType(vIdx) === VarType.Boolean &&
              arena.getVarVariability(vIdx) === Variability.Parameter &&
              ((allowFinal && arena.isVarFinal(vIdx)) || isZeroGainGuard)
            ) {
              if (allMap && allMap.has(cName)) {
                condVal = Boolean(allMap.get(cName));
              } else if (arena.isVarFixed(vIdx)) {
                condVal = arena.getVarStartValue(vIdx) !== 0;
              }
            }
          }
        }
        if (condVal !== null) {
          const isTrue = typeof condVal === "boolean" ? condVal : condVal !== 0;
          const branchId = isTrue ? arena.getExprLeft(eid) : arena.getExprRight(eid);
          res = visit(branchId, allowFinal);
          break;
        }
        const newCond = visit(condId, allowFinal);
        const leftId = arena.getExprLeft(eid);
        const rightId = arena.getExprRight(eid);
        const newLeft = visit(leftId, allowFinal);
        const newRight = visit(rightId, allowFinal);
        res =
          newCond !== condId || newLeft !== leftId || newRight !== rightId
            ? arena.addIfElseExpr(newCond, newLeft, newRight)
            : eid;
        break;
      }
      case ExprKind.Unary: {
        const op = arena.getExprData1(eid);
        const leftId = arena.getExprLeft(eid);
        const newLeft = visit(leftId, allowFinal);
        res = newLeft !== leftId ? arena.addUnaryExpr(op, newLeft) : eid;
        break;
      }
      case ExprKind.Negate: {
        const leftId = arena.getExprLeft(eid);
        const newLeft = visit(leftId, allowFinal);
        res = newLeft !== leftId ? arena.addExpression(ExprKind.Negate, 0, newLeft) : eid;
        break;
      }
      case ExprKind.Binary: {
        const op = arena.getExprData1(eid);
        const leftId = arena.getExprLeft(eid);
        const rightId = arena.getExprRight(eid);
        const newLeft = visit(leftId, allowFinal);
        const newRight = visit(rightId, allowFinal);
        res = newLeft !== leftId || newRight !== rightId ? arena.addBinaryExpr(op, newLeft, newRight) : eid;
        break;
      }
      case ExprKind.Call: {
        const funcNameId = arena.getExprData1(eid);
        const fnName = arena.interner.resolve(funcNameId) || "";
        const isComplexCall =
          allowFinal || fnName === "Complex" || fnName.startsWith("Complex.") || fnName.includes(".Complex");
        const argCount = arena.getExprRight(eid);
        let changed = false;
        const args: number[] = [];
        for (let i = 0; i < argCount; i++) {
          const argId = i === 0 ? arena.getExprLeft(eid) : arena.getExprLeft(eid + i);
          const newArg = visit(argId, isComplexCall);
          if (newArg !== argId) changed = true;
          args.push(newArg);
        }
        res = changed ? arena.addCallExpr(fnName, args) : eid;
        break;
      }
      case ExprKind.Subscript: {
        const baseId = arena.getExprData1(eid);
        const subCount = arena.getExprRight(eid);
        const newBase = visit(baseId, false);
        let changed = newBase !== baseId;
        const subs: number[] = [];
        for (let i = 0; i < subCount; i++) {
          const subId = i === 0 ? arena.getExprLeft(eid) : arena.getExprLeft(eid + i);
          const newSub = visit(subId, false);
          if (newSub !== subId) changed = true;
          subs.push(newSub);
        }
        res = changed ? arena.addSubscriptExpr(newBase, subs) : eid;
        break;
      }
      case ExprKind.ArrayCtor: {
        const count = arena.getExprData1(eid);
        const redirect = arena.getExprRight(eid);
        const baseId = redirect >= 0 ? redirect : eid;
        let changed = false;
        const elems: number[] = [];
        for (let i = 0; i < count; i++) {
          const elemId = i === 0 ? arena.getExprLeft(eid) : arena.getExprLeft(baseId + i);
          const newElem = visit(elemId, false);
          if (newElem !== elemId) changed = true;
          elems.push(newElem);
        }
        res = changed ? arena.addArrayCtorExpr(elems) : eid;
        break;
      }
    }
    memo.set(memoKey, res);
    return res;
  };
  return visit(exprId, allowFinalBoolParams);
}

/**
 * Recursively substitute known constant variables in an expression with their literal values.
 */
const subConstRecordPrefixCache = new WeakMap<ArenaFoldParamLookup, Map<string, number[]>>();

function getSubRecordPrefixMap(nameToIdx: Map<string, number>, constMap: ArenaFoldParamLookup): Map<string, number[]> {
  let cached = subConstRecordPrefixCache.get(constMap);
  if (cached) return cached;
  cached = new Map<string, number[]>();
  for (const [vName, idx] of nameToIdx) {
    let dot = vName.indexOf(".");
    while (dot > 0) {
      const pfx = vName.slice(0, dot);
      if (!nameToIdx.has(pfx)) {
        let arr = cached.get(pfx);
        if (!arr) {
          arr = [];
          cached.set(pfx, arr);
        }
        arr.push(idx);
      }
      dot = vName.indexOf(".", dot + 1);
    }
  }
  subConstRecordPrefixCache.set(constMap, cached);
  return cached;
}

function tryInlineEvaluatedRecordCallArg(
  arena: DAEBuilder,
  recName: string,
  expectedTypeName: string | undefined,
  constMap: ArenaFoldParamLookup,
  nameToIdx: Map<string, number>,
): number {
  const childIndices = getSubRecordPrefixMap(nameToIdx, constMap).get(recName);
  if (!childIndices || childIndices.length === 0) return -1;
  const dotPrefix = `${recName}.`;
  const directFieldVals = new Map<string, { vIdx: number; val: ArenaConstantValue | undefined }>();
  for (const cIdx of childIndices) {
    if (arena.isVarRemoved(cIdx)) continue;
    const vn = arena.getVarName(cIdx);
    const vb = arena.getVarVariability(cIdx);
    if (vb !== Variability.Constant && vb !== Variability.Parameter) return -1;
    if (!constMap.has(vn)) return -1;
    const rel = vn.slice(dotPrefix.length);
    if (rel.includes(".") || rel.includes("[")) return -1;
    directFieldVals.set(rel, { vIdx: cIdx, val: constMap.get(vn) });
  }
  if (directFieldVals.size === 0) return -1;

  const isAutoCtor = (fn: DAEBuilder): boolean =>
    Boolean(fn.description?.startsWith("Automatically generated record constructor"));

  let matchedCtor: DAEBuilder | undefined;
  let matchedInputs: string[] | undefined;

  const checkCtorMatches = (fn: DAEBuilder): string[] | null => {
    const constSet = (fn as DAEBuilder & DAEBuilderFoldExtensions)._recordConstVarIndices;
    const inputs: string[] = [];
    for (let vi = 0; vi < fn.varCount; vi++) {
      if (fn.isVarRemoved(vi)) continue;
      const vName = fn.getVarName(vi);
      if (vName === "res") continue;
      if (fn.getVarCausality(vi) === Causality.Input || Boolean(constSet?.has(vi))) {
        inputs.push(vName);
      }
    }
    if (inputs.length !== directFieldVals.size) return null;
    for (const inp of inputs) {
      if (!directFieldVals.has(inp)) return null;
    }
    return inputs;
  };

  const preferredTypeName = (arena as DAEBuilder & DAEBuilderFoldExtensions).foldedRecordTypes?.get(recName);
  for (const candType of [preferredTypeName, expectedTypeName]) {
    if (!candType) continue;
    const directFn = arena.functions.get(candType);
    if (directFn && isAutoCtor(directFn)) {
      const m = checkCtorMatches(directFn);
      if (m) {
        matchedCtor = directFn;
        matchedInputs = m;
        break;
      }
    }
    for (const fn of new Set(arena.functions.values())) {
      if (!isAutoCtor(fn) || fn.name.includes("$")) continue;
      if (fn.name === candType || fn.name.endsWith(`.${candType}`)) {
        const m = checkCtorMatches(fn);
        if (m) {
          matchedCtor = fn;
          matchedInputs = m;
          break;
        }
      }
    }
    if (matchedCtor) break;
  }
  if (!matchedCtor) {
    for (const fn of new Set(arena.functions.values())) {
      if (!isAutoCtor(fn)) continue;
      if (fn.name.includes("$")) continue;
      const m = checkCtorMatches(fn);
      if (m) {
        matchedCtor = fn;
        matchedInputs = m;
        break;
      }
    }
  }
  if (!matchedCtor || !matchedInputs) return -1;

  const argExprIds: number[] = [];
  for (const inp of matchedInputs) {
    const entry = directFieldVals.get(inp)!;
    const vt = arena.getVarType(entry.vIdx);
    const v = entry.val;
    if (typeof v === "boolean") {
      argExprIds.push(arena.addBoolLiteral(v));
    } else if (typeof v === "number" && Number.isFinite(v)) {
      if (vt === VarType.Integer) argExprIds.push(arena.addIntLiteral(Math.trunc(v)));
      else if (vt === VarType.Boolean) argExprIds.push(arena.addBoolLiteral(v !== 0));
      else if (vt === VarType.Enumeration) return -1;
      else argExprIds.push(arena.addRealLiteral(v));
    } else if (typeof v === "string") {
      argExprIds.push(arena.addStringLiteral(v));
    } else {
      return -1;
    }
  }
  return arena.addCallExpr(matchedCtor.name, argExprIds);
}

function resolveEnumLiteralBinding(arena: DAEBuilder, varIdx: number, nameToIdx?: Map<string, number>): number {
  let curIdx = varIdx;
  for (let hop = 0; hop < 8 && curIdx >= 0; hop++) {
    const bExpr = arena.getVarExpression(curIdx);
    if (bExpr === undefined || bExpr < 0) return -1;
    const bk = arena.getExprKind(bExpr);
    if (bk === ExprKind.EnumLiteral) return bExpr;
    if (bk === ExprKind.Name) {
      const refName = arena.interner.resolve(arena.getExprData1(bExpr));
      const nextIdx = refName ? (nameToIdx ? nameToIdx.get(refName) : arena.getVarIdxByName(refName)) : undefined;
      if (nextIdx === undefined || nextIdx < 0 || nextIdx === curIdx) return -1;
      curIdx = nextIdx;
      continue;
    }
    return -1;
  }
  return -1;
}

function splitSubscriptCommaArgs(inside: string): string[] {
  const parts: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let brace = 0;
  let bracket = 0;
  let paren = 0;
  let start = 0;
  for (let p = 0; p < inside.length; p++) {
    const ch = inside[p]!;
    if (inSingle) {
      if (ch === "\\") p++;
      else if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === "\\") p++;
      else if (ch === '"') inDouble = false;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "{") {
      brace++;
    } else if (ch === "}") {
      brace = Math.max(0, brace - 1);
    } else if (ch === "[") {
      bracket++;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
    } else if (ch === "(") {
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    } else if (ch === "," && brace === 0 && bracket === 0 && paren === 0) {
      parts.push(inside.slice(start, p).trim());
      start = p + 1;
    }
  }
  parts.push(inside.slice(start).trim());
  return parts;
}

function parseBracketedSubscriptName(varName: string): { baseName: string; rawArgs: string[] } | null {
  if (!varName.endsWith("]")) return null;
  let bracket = 0;
  let inSingle = false;
  let inDouble = false;
  let openIdx = -1;
  for (let i = varName.length - 1; i >= 0; i--) {
    const ch = varName[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "]") {
      bracket++;
    } else if (ch === "[") {
      bracket--;
      if (bracket === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;
  const baseName = varName.slice(0, openIdx).trim();
  const inside = varName.slice(openIdx + 1, -1).trim();
  if (!baseName || !inside) return null;
  return { baseName, rawArgs: splitSubscriptCommaArgs(inside) };
}

function parseSubscriptArgText(
  arena: DAEBuilder,
  rawText: string,
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
): number {
  const t = rawText.trim();
  if (t === "true") return arena.addBoolLiteral(true);
  if (t === "false") return arena.addBoolLiteral(false);
  if (/^[+-]?\d+$/.test(t)) return arena.addIntLiteral(parseInt(t, 10));
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) {
    const n = Number(t);
    if (Number.isFinite(n)) return arena.addRealLiteral(n);
  }
  return substituteArenaConstants(arena, arena.addNameExpr(t), constMap, nameToIdx);
}

function resolveConstantTableArrayExpr(
  arena: DAEBuilder,
  baseName: string,
  subCount: number,
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
  allowNonEvalFinal: boolean = true,
): { arrayExprId: number; elemVarType: VarType | undefined } {
  if (arena.extensionMetadata?.["skipConstantTableInlining"]) {
    return { arrayExprId: -1, elemVarType: undefined };
  }
  if (constMap.has(baseName)) {
    const directVal = constMap.get(baseName);
    if (Array.isArray(directVal) && directVal.length > 0) {
      let bIdx = nameToIdx ? nameToIdx.get(baseName) : arena.getVarIdxByName(baseName);
      if (bIdx === undefined || bIdx < 0) {
        bIdx = nameToIdx
          ? (nameToIdx.get(`${baseName}[1]`) ?? nameToIdx.get(`${baseName}[1,1]`))
          : arena.getVarIdxByName(`${baseName}[1]`) >= 0
            ? arena.getVarIdxByName(`${baseName}[1]`)
            : arena.getVarIdxByName(`${baseName}[1,1]`);
      }
      const vt = bIdx !== undefined && bIdx >= 0 ? arena.getVarType(bIdx) : VarType.Real;
      if (vt !== VarType.Enumeration) {
        return { arrayExprId: arrayValueToArenaExpr(arena, directVal, vt), elemVarType: vt };
      }
    }
  }
  let elemVarType: VarType | undefined;
  if (nameToIdx && !nameToIdx.has(baseName)) {
    const resolveConstElemExpr = (elemVarIdx: number, elemKey: string): number => {
      const vt = arena.getVarType(elemVarIdx);
      const elemBind = arena.getVarExpression(elemVarIdx);
      if (elemBind !== undefined && elemBind >= 0) {
        const ek = arena.getExprKind(elemBind);
        if (
          ek === ExprKind.RealLiteral ||
          ek === ExprKind.IntLiteral ||
          ek === ExprKind.BoolLiteral ||
          ek === ExprKind.StringLiteral ||
          ek === ExprKind.EnumLiteral
        ) {
          return elemBind;
        }
        if (ek === ExprKind.Negate || (ek === ExprKind.Unary && arena.getExprData1(elemBind) === UnaryOp.Negate)) {
          const inner = arena.getExprLeft(elemBind);
          const ik = inner >= 0 ? arena.getExprKind(inner) : -1;
          if (ik === ExprKind.RealLiteral || ik === ExprKind.IntLiteral) {
            return elemBind;
          }
        }
      }
      const evalCv = (cv: ArenaConstantValue): number => {
        if (vt === VarType.Integer && typeof cv === "number") return arena.addIntLiteral(Math.trunc(cv));
        if (vt === VarType.Boolean) return arena.addBoolLiteral(Boolean(cv));
        if (vt === VarType.Real && typeof cv === "number") return arena.addRealLiteral(cv);
        return -1;
      };
      if (constMap.has(elemKey)) {
        const id = evalCv(constMap.get(elemKey)!);
        if (id >= 0) return id;
      }
      if (constMap._allParamMap?.has(elemKey)) {
        const id = evalCv(constMap._allParamMap.get(elemKey)!);
        if (id >= 0) return id;
      }
      if (elemBind !== undefined && elemBind >= 0 && vt !== VarType.Enumeration) {
        const ev = evaluateConstantArenaExpression(
          arena,
          elemBind,
          constMap._allParamMap ?? constMap,
          nameToIdx,
          0,
          undefined,
          undefined,
          false,
        );
        if (ev !== null) {
          const id = evalCv(ev);
          if (id >= 0) return id;
        }
      }
      return -1;
    };

    const isInlineTableElem = (vIdx: number): boolean => {
      const vb = arena.getVarVariability(vIdx);
      return (
        vb === Variability.Constant ||
        (vb === Variability.Parameter && ((allowNonEvalFinal && arena.isVarFinal(vIdx)) || arena.isVarEvaluate(vIdx)))
      );
    };

    const firstIdx = subCount === 1 ? nameToIdx.get(`${baseName}[1]`) : undefined;
    if (firstIdx !== undefined && isInlineTableElem(firstIdx)) {
      elemVarType = arena.getVarType(firstIdx);
      const elemIds: number[] = [];
      let k = 1;
      let allConst = true;
      while (k <= 2048) {
        const elemKey = `${baseName}[${k}]`;
        const elemVarIdx = nameToIdx.get(elemKey);
        if (elemVarIdx === undefined) break;
        if (!isInlineTableElem(elemVarIdx)) {
          allConst = false;
          break;
        }
        const elemExpr = resolveConstElemExpr(elemVarIdx, elemKey);
        if (elemExpr < 0) {
          allConst = false;
          break;
        }
        elemIds.push(elemExpr);
        k++;
      }
      if (allConst && elemIds.length > 0) {
        return { arrayExprId: arena.addArrayCtorExpr(elemIds), elemVarType };
      }
    } else if (firstIdx === undefined) {
      const prefix = `${baseName}[`;
      const flatElems: number[] = [];
      const sliceMap = new Map<string, Map<string, number[]>>();
      const rowMap = new Map<string, number[]>();
      let dims = 0;
      let count = 0;
      let allConst = true;
      for (const [key, elemVarIdx] of nameToIdx) {
        if (!key.startsWith(prefix)) continue;
        if (arena.isVarRemoved(elemVarIdx)) continue;
        const rest = key.slice(prefix.length);
        const closeIdx = rest.indexOf("]");
        if (closeIdx < 0 || closeIdx !== rest.length - 1) {
          allConst = false;
          break;
        }
        if (!isInlineTableElem(elemVarIdx)) {
          allConst = false;
          break;
        }
        if (elemVarType === undefined) elemVarType = arena.getVarType(elemVarIdx);
        const elemExpr = resolveConstElemExpr(elemVarIdx, key);
        if (elemExpr < 0) {
          allConst = false;
          break;
        }
        const parts = splitSubscriptCommaArgs(rest.slice(0, closeIdx));
        if (dims === 0) dims = parts.length;
        if (parts.length !== dims || dims < 1 || dims > 3) {
          allConst = false;
          break;
        }
        count++;
        if (count > 2048) {
          allConst = false;
          break;
        }
        if (dims === 1) {
          flatElems.push(elemExpr);
        } else if (dims === 2) {
          const rowKey = parts[0]!;
          let row = rowMap.get(rowKey);
          if (!row) {
            row = [];
            rowMap.set(rowKey, row);
          }
          row.push(elemExpr);
        } else {
          const sKey = parts[0]!;
          const rKey = parts[1]!;
          let sRows = sliceMap.get(sKey);
          if (!sRows) {
            sRows = new Map();
            sliceMap.set(sKey, sRows);
          }
          let row = sRows.get(rKey);
          if (!row) {
            row = [];
            sRows.set(rKey, row);
          }
          row.push(elemExpr);
        }
      }
      if (allConst && count > 0) {
        if (dims === 1 && subCount === 1 && flatElems.length > 0) {
          return { arrayExprId: arena.addArrayCtorExpr(flatElems), elemVarType };
        }
        if (dims === 2 && rowMap.size > 0) {
          const rows = [...rowMap.values()];
          const rowLen = rows[0]!.length;
          if (rowLen > 0 && rows.every((r) => r.length === rowLen)) {
            const rowExprIds = rows.map((r) => arena.addArrayCtorExpr(r));
            return { arrayExprId: arena.addArrayCtorExpr(rowExprIds), elemVarType };
          }
        }
        if (dims === 3 && sliceMap.size > 0) {
          const sliceExprIds: number[] = [];
          for (const sRows of sliceMap.values()) {
            const rows = [...sRows.values()];
            const rowLen = rows[0]?.length ?? 0;
            if (rowLen > 0 && rows.every((r) => r.length === rowLen)) {
              sliceExprIds.push(arena.addArrayCtorExpr(rows.map((r) => arena.addArrayCtorExpr(r))));
            } else {
              sliceExprIds.length = 0;
              break;
            }
          }
          if (sliceExprIds.length > 0) {
            return { arrayExprId: arena.addArrayCtorExpr(sliceExprIds), elemVarType };
          }
        }
      }
    }
  }

  // Fallback: resolve package-level constant table/array directly from QueryDB (e.g. Digital.Tables.*)
  const dbCtx = getArenaFoldDbContext(arena);
  if (dbCtx) {
    const pkgArrId = resolveDbConstantArrayExpr(arena, dbCtx.db, dbCtx.scopeId, baseName);
    if (pkgArrId >= 0) {
      return { arrayExprId: pkgArrId, elemVarType };
    }
  }
  return { arrayExprId: -1, elemVarType };
}

function getArrayCtorElement(arena: DAEBuilder, arrId: number, idx0: number): number {
  if (idx0 === 0) return arena.getExprLeft(arrId);
  const redirect = arena.getExprRight(arrId);
  return arena.getExprLeft((redirect >= 0 ? redirect : arrId) + idx0);
}

function resolveConst1BasedIndex(
  arena: DAEBuilder,
  subId: number,
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
): number | null {
  const sk = arena.getExprKind(subId);
  if (sk === ExprKind.IntLiteral || sk === ExprKind.EnumLiteral) {
    return arena.getExprData1(subId);
  }
  if (sk === ExprKind.BoolLiteral) {
    return arena.getExprData1(subId) !== 0 ? 2 : 1;
  }
  const dbCtx = getArenaFoldDbContext(arena);
  if (sk === ExprKind.Name && dbCtx) {
    const subName = arena.interner.resolve(arena.getExprData1(subId));
    if (subName) {
      const enumLit = resolveDbEnumLiteral(dbCtx.db, dbCtx.scopeId, subName);
      if (enumLit) return enumLit.index1Based;
    }
  }
  const ev = evaluateConstantArenaExpression(arena, subId, constMap, nameToIdx, 0, dbCtx?.db, dbCtx?.scopeId, true);
  if (typeof ev === "number" && Number.isInteger(ev)) return ev;
  if (typeof ev === "boolean") return ev ? 2 : 1;
  return null;
}

function sliceArrayCtorConstSubs(
  arena: DAEBuilder,
  arrayExprId: number,
  subs: number[],
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
): { baseExprId: number; remainingSubs: number[] } {
  let curBase = arrayExprId;
  let sIdx = 0;
  while (sIdx < subs.length && curBase >= 0 && arena.getExprKind(curBase) === ExprKind.ArrayCtor) {
    const idx1Based = resolveConst1BasedIndex(arena, subs[sIdx]!, constMap, nameToIdx);
    if (idx1Based === null) break;
    const len = arena.getExprData1(curBase);
    if (idx1Based < 1 || idx1Based > len) break;
    curBase = getArrayCtorElement(arena, curBase, idx1Based - 1);
    sIdx++;
  }
  const remainingSubs = subs.slice(sIdx);
  return { baseExprId: curBase, remainingSubs };
}

function isStructuralZeroGainOrGainParam(
  arena: DAEBuilder,
  varIdx: number | undefined,
  varName: string,
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
): boolean {
  if (
    varIdx === undefined ||
    varIdx < 0 ||
    !constMap._allParamMap?.has(varName) ||
    arena.getVarVariability(varIdx) !== Variability.Parameter ||
    !arena.isVarFixed(varIdx)
  ) {
    return false;
  }
  if (
    (varName === "zeroGain" || varName.endsWith(".zeroGain")) &&
    arena.getVarType(varIdx) === VarType.Boolean &&
    arena.isVarProtected(varIdx)
  ) {
    return true;
  }
  if ((varName === "k" || varName.endsWith(".k")) && arena.getVarType(varIdx) === VarType.Real) {
    const zgName = varName === "k" ? "zeroGain" : `${varName.slice(0, -2)}.zeroGain`;
    const zgIdx = nameToIdx ? nameToIdx.get(zgName) : arena.getVarIdxByName(zgName);
    return (
      zgIdx !== undefined &&
      zgIdx >= 0 &&
      arena.getVarType(zgIdx) === VarType.Boolean &&
      arena.getVarVariability(zgIdx) === Variability.Parameter &&
      arena.isVarProtected(zgIdx) &&
      arena.isVarFixed(zgIdx)
    );
  }
  // Brush.mo evaluates `if (brushParameters.V <= 0)` structurally before if-eq emission;
  // OMC marks `brush.brushParameters.V` final and substitutes it into equations.
  if (
    !arena.extensionMetadata?.["isOldFrontend"] &&
    varName.endsWith(".brush.brushParameters.V") &&
    arena.getVarType(varIdx) === VarType.Real
  ) {
    const base = varName.slice(0, -".brushParameters.V".length);
    const ilinIdx = nameToIdx
      ? nameToIdx.get(`${base}.brushParameters.ILinear`)
      : arena.getVarIdxByName(`${base}.brushParameters.ILinear`);
    const vIdx = nameToIdx ? nameToIdx.get(`${base}.v`) : arena.getVarIdxByName(`${base}.v`);
    return ilinIdx !== undefined && ilinIdx >= 0 && vIdx !== undefined && vIdx >= 0;
  }
  return false;
}

export function substituteArenaConstants(
  arena: DAEBuilder,
  exprId: number,
  constMap: ArenaFoldParamLookup,
  nameToIdx?: Map<string, number>,
  memo: Map<number, number> = new Map<number, number>(),
): number {
  if (exprId < 0 || exprId >= arena.exprCount) return exprId;
  const cached = memo.get(exprId);
  if (cached !== undefined) return cached;
  const res = substituteArenaConstantsImpl(arena, exprId, constMap, nameToIdx, memo);
  memo.set(exprId, res);
  return res;
}

function substituteArenaConstantsImpl(
  arena: DAEBuilder,
  exprId: number,
  constMap: ArenaFoldParamLookup,
  nameToIdx: Map<string, number> | undefined,
  memo: Map<number, number>,
): number {
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const varName = arena.interner.resolve(nameId);
      if ((constMap as { _shadowed?: ReadonlySet<string> } | undefined)?._shadowed?.has(varName)) {
        return exprId;
      }
      const inConstMap = constMap.has(varName);
      const varIdx = nameToIdx ? nameToIdx.get(varName) : arena.getVarIdxByName(varName);
      const isProtectedOrFinalSelfContained =
        !inConstMap &&
        Boolean(constMap._allParamMap) &&
        varIdx !== undefined &&
        varIdx >= 0 &&
        isStructuralZeroGainOrGainParam(arena, varIdx, varName, constMap, nameToIdx);
      if (inConstMap || isProtectedOrFinalSelfContained) {
        const varType = varIdx !== undefined && varIdx >= 0 ? arena.getVarType(varIdx) : VarType.Real;
        if (varType === VarType.Enumeration && varIdx !== undefined && varIdx >= 0) {
          const enumLitExpr = resolveEnumLiteralBinding(arena, varIdx, nameToIdx);
          if (enumLitExpr >= 0) return enumLitExpr;
        }
        const val = inConstMap ? constMap.get(varName)! : constMap._allParamMap!.get(varName);
        if (val !== undefined) {
          if (Array.isArray(val) && !arena.extensionMetadata?.["skipConstantTableInlining"]) {
            let elemVarType = varType;
            if (varIdx === undefined || varIdx < 0) {
              const e1 = nameToIdx?.get(`${varName}[1]`) ?? arena.getVarIdxByName(`${varName}[1]`);
              if (e1 >= 0) {
                elemVarType = arena.getVarType(e1);
              } else {
                const e11 = nameToIdx?.get(`${varName}[1,1]`) ?? arena.getVarIdxByName(`${varName}[1,1]`);
                if (e11 >= 0) elemVarType = arena.getVarType(e11);
              }
            }
            if (elemVarType !== VarType.Enumeration) {
              return arrayValueToArenaExpr(arena, val, elemVarType);
            }
          } else if (varType === VarType.Integer && typeof val === "number") {
            return arena.addIntLiteral(Math.trunc(val));
          } else if (varType === VarType.Boolean) {
            return arena.addBoolLiteral(Boolean(val));
          } else if (varType === VarType.Real && typeof val === "number") {
            return arena.addRealLiteral(val);
          } else if (varType === VarType.String && typeof val === "string") {
            return arena.addStringLiteral(val);
          }
        }
        return exprId;
      }
      // Reconstruct 1D scalarized constant/evaluated array when referenced unsubscripted (e.g. `r` from `r[1..N]`)
      if (
        (varIdx === undefined || varIdx < 0) &&
        !varName.includes("[") &&
        !arena.extensionMetadata?.["skipConstantTableInlining"] &&
        constMap.has(`${varName}[1]`) &&
        !constMap.has(`${varName}[1,1]`) &&
        !(nameToIdx ? nameToIdx.has(`${varName}[1,1]`) : arena.getVarIdxByName(`${varName}[1,1]`) >= 0)
      ) {
        const elems: ArenaConstantValue[] = [];
        let k = 1;
        let allElemsOk = true;
        while (constMap.has(`${varName}[${k}]`)) {
          elems.push(constMap.get(`${varName}[${k}]`)!);
          k++;
          if (k > 1024) {
            allElemsOk = false;
            break;
          }
        }
        // Ensure every element of the array in the DAE is present in constMap (not partially evaluated)
        if (allElemsOk && elems.length > 0) {
          const nextName = `${varName}[${k}]`;
          const nextInDae = nameToIdx ? nameToIdx.has(nextName) : arena.getVarIdxByName(nextName) >= 0;
          if (!nextInDae) {
            const e1 = nameToIdx?.get(`${varName}[1]`) ?? arena.getVarIdxByName(`${varName}[1]`);
            const elemVarType = e1 >= 0 ? arena.getVarType(e1) : VarType.Real;
            if (elemVarType !== VarType.Enumeration) {
              return arrayValueToArenaExpr(arena, elems, elemVarType);
            }
          }
        }
      }
      // Handle subscript expressions packed into ExprKind.Name (e.g. Digital constant tables)
      if ((varIdx === undefined || varIdx < 0) && varName.includes("[") && varName.endsWith("]")) {
        const parsed = parseBracketedSubscriptName(varName);
        if (parsed) {
          const subExprIds = parsed.rawArgs.map((arg) => parseSubscriptArgText(arena, arg, constMap, nameToIdx));
          const { arrayExprId } = resolveConstantTableArrayExpr(
            arena,
            parsed.baseName,
            subExprIds.length,
            constMap,
            nameToIdx,
          );
          if (arrayExprId >= 0) {
            const fixedSubIds = resolveDbTableEnumSubscripts(arena, parsed.baseName, subExprIds);
            const sliced = sliceArrayCtorConstSubs(arena, arrayExprId, fixedSubIds, constMap, nameToIdx);
            if (sliced.remainingSubs.length === 0) {
              return sliced.baseExprId;
            }
            return arena.addSubscriptExpr(sliced.baseExprId, sliced.remainingSubs);
          }
          if (
            subExprIds.length === parsed.rawArgs.length &&
            subExprIds.length > 0 &&
            subExprIds.every((id) => id >= 0 && arena.getExprKind(id) === ExprKind.IntLiteral) &&
            parsed.rawArgs.some((arg) => !/^-?\d+$/.test(arg.trim()))
          ) {
            return arena.addNameExpr(`${parsed.baseName}[${subExprIds.map((id) => arena.getExprData1(id)).join(",")}]`);
          }
        }
      }
      return exprId;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      const left = substituteArenaConstants(arena, arena.getExprLeft(exprId), constMap, nameToIdx, memo);
      const right = substituteArenaConstants(arena, arena.getExprRight(exprId), constMap, nameToIdx, memo);
      const newBinId =
        left !== arena.getExprLeft(exprId) || right !== arena.getExprRight(exprId)
          ? arena.addBinaryExpr(op, left, right)
          : exprId;
      if (op !== BinOp.Colon) {
        const lKind = left >= 0 ? arena.getExprKind(left) : -1;
        const rKind = right >= 0 ? arena.getExprKind(right) : -1;
        const canFoldBin =
          lKind !== ExprKind.Name &&
          lKind !== ExprKind.Der &&
          lKind !== ExprKind.Pre &&
          lKind !== ExprKind.Binary &&
          rKind !== ExprKind.Name &&
          rKind !== ExprKind.Der &&
          rKind !== ExprKind.Pre &&
          rKind !== ExprKind.Binary;
        const folded = canFoldBin
          ? evaluateConstantArenaExpression(arena, newBinId, constMap, nameToIdx, 0, undefined, undefined, true)
          : null;
        if (typeof folded === "number") {
          if (
            op === BinOp.Div ||
            op === BinOp.ElemDiv ||
            isRealTypedArenaExpr(arena, left, nameToIdx) ||
            isRealTypedArenaExpr(arena, right, nameToIdx)
          ) {
            return arena.addRealLiteral(folded);
          }
          return Number.isInteger(folded) ? arena.addIntLiteral(folded) : arena.addRealLiteral(folded);
        }
        if (typeof folded === "boolean") {
          return arena.addBoolLiteral(folded);
        }

        // Algebraic simplifications when one operand is constant
        if (op === BinOp.Or) {
          if (lKind === ExprKind.BoolLiteral) return arena.getExprData1(left) !== 0 ? left : right;
          if (rKind === ExprKind.BoolLiteral) return arena.getExprData1(right) !== 0 ? right : left;
        }
        if (op === BinOp.And) {
          if (lKind === ExprKind.BoolLiteral) return arena.getExprData1(left) !== 0 ? right : left;
          if (rKind === ExprKind.BoolLiteral) return arena.getExprData1(right) !== 0 ? left : right;
        }
        if (op === BinOp.Mul) {
          if (isLiteralZero(arena, left)) return left;
          if (isLiteralZero(arena, right)) return right;
          if (isLiteralOne(arena, left)) return right;
          if (isLiteralOne(arena, right)) return left;
          if (isLiteralMinusOne(arena, left)) {
            return arena.addUnaryExpr(UnaryOp.Negate, right);
          }
          if (isLiteralMinusOne(arena, right)) {
            return arena.addUnaryExpr(UnaryOp.Negate, left);
          }
          // Fold associative scalar constants: (c1 * x) * c2 -> (c1 * c2) * x and c1 * (c2 * x) -> (c1 * c2) * x
          const getNumLit = (id: number): { val: number; isReal: boolean } | null => {
            const k = arena.getExprKind(id);
            if (k === ExprKind.RealLiteral) return { val: arena.getExprRealValue(id), isReal: true };
            if (k === ExprKind.IntLiteral) return { val: arena.getExprData1(id), isReal: false };
            return null;
          };
          const lLit = getNumLit(left);
          const rLit = getNumLit(right);
          const mkNum = (val: number, isReal: boolean): number =>
            isReal ? arena.addRealLiteral(val) : arena.addIntLiteral(Math.trunc(val));
          if (rLit && arena.getExprKind(left) === ExprKind.Binary && arena.getExprData1(left) === BinOp.Mul) {
            const la = arena.getExprLeft(left);
            const lb = arena.getExprRight(left);
            const laLit = getNumLit(la);
            const lbLit = getNumLit(lb);
            if (laLit) {
              return arena.addBinaryExpr(BinOp.Mul, mkNum(laLit.val * rLit.val, laLit.isReal || rLit.isReal), lb);
            }
            if (lbLit) {
              return arena.addBinaryExpr(BinOp.Mul, mkNum(lbLit.val * rLit.val, lbLit.isReal || rLit.isReal), la);
            }
          } else if (lLit && arena.getExprKind(right) === ExprKind.Binary && arena.getExprData1(right) === BinOp.Mul) {
            const ra = arena.getExprLeft(right);
            const rb = arena.getExprRight(right);
            const raLit = getNumLit(ra);
            const rbLit = getNumLit(rb);
            if (raLit) {
              return arena.addBinaryExpr(BinOp.Mul, mkNum(lLit.val * raLit.val, lLit.isReal || raLit.isReal), rb);
            }
            if (rbLit) {
              return arena.addBinaryExpr(BinOp.Mul, mkNum(lLit.val * rbLit.val, lLit.isReal || rbLit.isReal), ra);
            }
          }
        } else if (op === BinOp.Add || op === BinOp.ElemAdd) {
          const isZeroArr = (id: number): boolean => {
            if (isLiteralZero(arena, id)) return true;
            if (id < 0 || arena.getExprKind(id) !== ExprKind.ArrayCtor) return false;
            const cnt = arena.getExprData1(id);
            if (cnt <= 0) return false;
            for (let i = 0; i < cnt; i++) {
              if (!isLiteralZero(arena, arena.getExprLeft(id + i))) return false;
            }
            return true;
          };
          if (isZeroArr(left)) return right;
          if (isZeroArr(right)) return left;
          if (
            op === BinOp.Add &&
            left !== arena.getExprLeft(exprId) &&
            arena.getExprKind(left) === ExprKind.Unary &&
            (arena.getExprData1(left) as UnaryOp) === UnaryOp.Negate
          ) {
            return arena.addBinaryExpr(BinOp.Sub, right, arena.getExprLeft(left));
          }
        } else if (op === BinOp.Sub || op === BinOp.ElemSub) {
          const isZeroArr = (id: number): boolean => {
            if (isLiteralZero(arena, id)) return true;
            if (id < 0 || arena.getExprKind(id) !== ExprKind.ArrayCtor) return false;
            const cnt = arena.getExprData1(id);
            if (cnt <= 0) return false;
            for (let i = 0; i < cnt; i++) {
              if (!isLiteralZero(arena, arena.getExprLeft(id + i))) return false;
            }
            return true;
          };
          if (isZeroArr(right)) return left;
          if (isZeroArr(left)) {
            return arena.addUnaryExpr(UnaryOp.Negate, right);
          }
        } else if (op === BinOp.Div) {
          if (isLiteralOne(arena, right)) return left;
        } else if ((op === BinOp.Pow || op === BinOp.ElemPow) && isLiteralOne(arena, right)) {
          return left;
        }
      }
      return newBinId;
    }
    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId);
      const left = substituteArenaConstants(arena, arena.getExprLeft(exprId), constMap, nameToIdx, memo);
      const newUnId = left !== arena.getExprLeft(exprId) ? arena.addUnaryExpr(op, left) : exprId;
      const lKind = left >= 0 ? arena.getExprKind(left) : -1;
      const folded =
        lKind !== ExprKind.Name && lKind !== ExprKind.Der && lKind !== ExprKind.Pre && lKind !== ExprKind.Binary
          ? evaluateConstantArenaExpression(arena, newUnId, constMap, nameToIdx, 0, undefined, undefined, true)
          : null;
      if (typeof folded === "number") {
        if (isRealTypedArenaExpr(arena, left, nameToIdx)) {
          return arena.addRealLiteral(folded);
        }
        return Number.isInteger(folded) ? arena.addIntLiteral(folded) : arena.addRealLiteral(folded);
      }
      if (typeof folded === "boolean") {
        return arena.addBoolLiteral(folded);
      }
      return newUnId;
    }
    case ExprKind.Negate: {
      const left = substituteArenaConstants(arena, arena.getExprLeft(exprId), constMap, nameToIdx, memo);
      const newNegId = left !== arena.getExprLeft(exprId) ? arena.addExpression(ExprKind.Negate, 0, left) : exprId;
      const lKind = left >= 0 ? arena.getExprKind(left) : -1;
      const folded =
        lKind !== ExprKind.Name && lKind !== ExprKind.Der && lKind !== ExprKind.Pre && lKind !== ExprKind.Binary
          ? evaluateConstantArenaExpression(arena, newNegId, constMap, nameToIdx, 0, undefined, undefined, true)
          : null;
      if (typeof folded === "number") {
        if (isRealTypedArenaExpr(arena, left, nameToIdx)) {
          return arena.addRealLiteral(folded);
        }
        return Number.isInteger(folded) ? arena.addIntLiteral(folded) : arena.addRealLiteral(folded);
      }
      return newNegId;
    }
    case ExprKind.Der: {
      const data1 = substituteArenaConstants(arena, arena.getExprData1(exprId), constMap, nameToIdx, memo);
      const k = arena.getExprKind(data1);
      if (k === ExprKind.RealLiteral || k === ExprKind.IntLiteral) {
        return arena.addRealLiteral(0.0);
      }
      if (k === ExprKind.Name) {
        const name = arena.interner.resolve(arena.getExprData1(data1));
        const idx = nameToIdx ? nameToIdx.get(name) : arena.getVarIdxByName(name);
        if (idx !== undefined && idx >= 0) {
          const v = arena.getVarVariability(idx);
          if (v === Variability.Constant || v === Variability.Parameter) {
            return arena.addRealLiteral(0.0);
          }
        }
      }
      if (k === ExprKind.Subscript) {
        const baseId = arena.getExprData1(data1);
        if (baseId >= 0 && arena.getExprKind(baseId) === ExprKind.Name) {
          const name = arena.interner.resolve(arena.getExprData1(baseId));
          const idx = nameToIdx ? nameToIdx.get(name) : arena.getVarIdxByName(name);
          if (idx !== undefined && idx >= 0) {
            const v = arena.getVarVariability(idx);
            if (v === Variability.Constant || v === Variability.Parameter) {
              return arena.addRealLiteral(0.0);
            }
          }
        }
      }
      if (data1 !== arena.getExprData1(exprId)) {
        return arena.addDerExpr(data1);
      }
      return exprId;
    }
    case ExprKind.Pre: {
      const data1 = substituteArenaConstants(arena, arena.getExprData1(exprId), constMap, nameToIdx, memo);
      if (data1 !== arena.getExprData1(exprId)) {
        return arena.addPreExpr(data1);
      }
      return exprId;
    }
    case ExprKind.IfElse: {
      const cond = substituteArenaConstants(arena, arena.getExprData1(exprId), constMap, nameToIdx, memo);
      const left = substituteArenaConstants(arena, arena.getExprLeft(exprId), constMap, nameToIdx, memo);
      const right = substituteArenaConstants(arena, arena.getExprRight(exprId), constMap, nameToIdx, memo);
      const condKind = arena.getExprKind(cond);
      if (condKind === ExprKind.BoolLiteral) {
        return arena.getExprData1(cond) !== 0 ? left : right;
      }
      const leftKind = arena.getExprKind(left);
      if (leftKind === arena.getExprKind(right)) {
        if (leftKind === ExprKind.RealLiteral && arena.getExprRealValue(left) === arena.getExprRealValue(right)) {
          return left;
        }
        if (
          (leftKind === ExprKind.IntLiteral || leftKind === ExprKind.BoolLiteral) &&
          arena.getExprData1(left) === arena.getExprData1(right)
        ) {
          return left;
        }
      }
      if (condKind === ExprKind.IntLiteral) {
        return arena.getExprData1(cond) !== 0 ? left : right;
      }
      if (
        cond !== arena.getExprData1(exprId) ||
        left !== arena.getExprLeft(exprId) ||
        right !== arena.getExprRight(exprId)
      ) {
        return arena.addIfElseExpr(cond, left, right);
      }
      return exprId;
    }
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const fnName = arena.interner.resolve(funcNameId) || "";
      const argCount = arena.getExprRight(exprId);
      const calledFnDae = arena.functions.size > 0 ? arena.functions.get(fnName) : undefined;
      let calledFnInputTypes: string[] | undefined;
      if (calledFnDae) {
        calledFnInputTypes = [];
        for (let vi = 0; vi < calledFnDae.varCount; vi++) {
          if (!calledFnDae.isVarRemoved(vi) && calledFnDae.getVarCausality(vi) === Causality.Input) {
            calledFnInputTypes.push(calledFnDae.getVarCustomType(vi) ?? "");
          }
        }
      }
      let anyChanged = false;
      const args: number[] = [];
      const allParamMap = constMap._allParamMap;
      for (let i = 0; i < argCount; i++) {
        const argExprId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        const curIsStructuralClocked =
          i >= 1 &&
          (fnName === "shiftSample" || fnName === "subSample" || fnName === "superSample" || fnName === "backSample");
        const curIsClockSolver = i === 1 && fnName === "Clock";
        let preserveClockParam = false;
        if (i === 0 && fnName === "Clock" && argExprId >= 0 && arena.getExprKind(argExprId) === ExprKind.Name) {
          const argName = arena.interner.resolve(arena.getExprData1(argExprId));
          const vIdx = argName ? (nameToIdx ? nameToIdx.get(argName) : arena.getVarIdxByName(argName)) : undefined;
          if (vIdx !== undefined && vIdx >= 0 && arena.getVarVariability(vIdx) === Variability.Parameter) {
            preserveClockParam = true;
          }
        }
        let inlinedRec = -1;
        if (
          !preserveClockParam &&
          calledFnDae &&
          constMap.size > 0 &&
          nameToIdx &&
          nameToIdx.size > 0 &&
          arena.functions.size > 0 &&
          argExprId >= 0 &&
          arena.getExprKind(argExprId) === ExprKind.Name
        ) {
          const argName = arena.interner.resolve(arena.getExprData1(argExprId));
          if (argName && !nameToIdx.has(argName)) {
            inlinedRec = tryInlineEvaluatedRecordCallArg(
              arena,
              argName,
              calledFnInputTypes?.[i] || undefined,
              constMap,
              nameToIdx,
            );
          }
        }
        let subMap = constMap;
        if (allParamMap && argExprId >= 0) {
          if (curIsStructuralClocked) {
            subMap = allParamMap;
            if (arena.getExprKind(argExprId) === ExprKind.Name) {
              const argName = arena.interner.resolve(arena.getExprData1(argExprId));
              const vIdx = argName ? (nameToIdx ? nameToIdx.get(argName) : arena.getVarIdxByName(argName)) : undefined;
              if (
                vIdx !== undefined &&
                vIdx >= 0 &&
                arena.getVarVariability(vIdx) === Variability.Parameter &&
                arena.isVarFixed(vIdx) &&
                !arena.isVarFinal(vIdx)
              ) {
                arena.setVarFinal(vIdx, true);
              }
            }
          } else if (curIsClockSolver && arena.getExprKind(argExprId) === ExprKind.Name) {
            const argName = arena.interner.resolve(arena.getExprData1(argExprId));
            const vIdx = argName ? (nameToIdx ? nameToIdx.get(argName) : arena.getVarIdxByName(argName)) : undefined;
            if (
              vIdx !== undefined &&
              vIdx >= 0 &&
              arena.getVarVariability(vIdx) === Variability.Parameter &&
              arena.isVarFixed(vIdx) &&
              arena.getVarType(vIdx) === VarType.String
            ) {
              if (!arena.isVarFinal(vIdx)) arena.setVarFinal(vIdx, true);
              subMap = allParamMap;
            }
          }
        }
        const newArg =
          inlinedRec >= 0
            ? inlinedRec
            : preserveClockParam
              ? argExprId
              : substituteArenaConstants(arena, argExprId, subMap, nameToIdx, subMap === constMap ? memo : undefined);
        args.push(newArg);
        if (newArg !== argExprId) anyChanged = true;
      }
      if (fnName === "der" && args.length >= 1) {
        const arg0 = args[0]!;
        const k = arena.getExprKind(arg0);
        if (k === ExprKind.RealLiteral || k === ExprKind.IntLiteral) {
          return arena.addRealLiteral(0.0);
        }
        if (k === ExprKind.Name) {
          const name = arena.interner.resolve(arena.getExprData1(arg0));
          const idx = nameToIdx ? nameToIdx.get(name) : arena.getVarIdxByName(name);
          if (idx !== undefined && idx >= 0) {
            const v = arena.getVarVariability(idx);
            if (v === Variability.Constant || v === Variability.Parameter) {
              return arena.addRealLiteral(0.0);
            }
          }
        }
      }
      const callId = anyChanged ? arena.addCallExpr(fnName, args) : exprId;
      if (
        args.length === 0 &&
        (fnName === "Modelica.Mechanics.MultiBody.Frames.nullRotation" || fnName === "Frames.nullRotation") &&
        Boolean((arena.extensionMetadata as Record<string, unknown> | undefined)?.["omcCompatibility"])
      ) {
        const mkRow = (a: number, b: number, c: number) =>
          arena.addArrayCtorExpr([arena.addRealLiteral(a), arena.addRealLiteral(b), arena.addRealLiteral(c)]);
        const matT = arena.addArrayCtorExpr([mkRow(1.0, 0.0, 0.0), mkRow(0.0, 1.0, 0.0), mkRow(0.0, 0.0, 1.0)]);
        const vecW = mkRow(0.0, 0.0, 0.0);
        return arena.addCallExpr("Modelica.Mechanics.MultiBody.Frames.Orientation", [matT, vecW]);
      }
      const folded = evaluateConstantArenaExpression(arena, callId, constMap, nameToIdx, 0, undefined, undefined, true);
      if (
        Array.isArray(folded) &&
        (fnName === "Modelica.Math.Vectors.normalize" ||
          fnName.endsWith(".Vectors.normalize") ||
          fnName === "Modelica.Math.Vectors.normalizeWithAssert" ||
          fnName.endsWith(".Vectors.normalizeWithAssert"))
      ) {
        return arrayValueToArenaExpr(arena, folded, VarType.Real);
      }
      if (
        (fnName === "Modelica.ComplexMath.fromPolar" || fnName === "ComplexMath.fromPolar" || fnName === "fromPolar") &&
        folded &&
        typeof folded === "object" &&
        !Array.isArray(folded) &&
        "re" in folded &&
        "im" in folded
      ) {
        const c = folded as { re: number; im: number };
        if (typeof c.re === "number" && Number.isFinite(c.re) && typeof c.im === "number" && Number.isFinite(c.im)) {
          return arena.addCallExpr("Complex", [arena.addRealLiteral(c.re), arena.addRealLiteral(c.im)]);
        }
      }
      if (fnName === "cross" && args.length === 2) {
        const isZeroVec3 = (aid: number): boolean => {
          if (aid < 0 || arena.getExprKind(aid) !== ExprKind.ArrayCtor) return false;
          if (arena.getExprData1(aid) !== 3) return false;
          const redir = arena.getExprRight(aid);
          const base = redir >= 0 ? redir : aid;
          for (let ei = 0; ei < 3; ei++) {
            const el = ei === 0 ? arena.getExprLeft(aid) : arena.getExprLeft(base + ei);
            if (!isLiteralZero(arena, el)) return false;
          }
          return true;
        };
        if (isZeroVec3(args[0]!) || isZeroVec3(args[1]!)) {
          return arena.addArrayCtorExpr([
            arena.addRealLiteral(0.0),
            arena.addRealLiteral(0.0),
            arena.addRealLiteral(0.0),
          ]);
        }
      }
      if (typeof folded === "number") {
        if (fnName === "/*Real*/" || fnName === "Real" || isRealTypedArenaExpr(arena, callId, nameToIdx)) {
          return arena.addRealLiteral(folded);
        }
        return Number.isInteger(folded) ? arena.addIntLiteral(folded) : arena.addRealLiteral(folded);
      }
      if (typeof folded === "boolean") {
        return arena.addBoolLiteral(folded);
      }
      if (typeof folded === "string") {
        return arena.addStringLiteral(folded);
      }
      if (arena.extensionMetadata?.["omcCompatibility"] && fnName === "delay" && args.length >= 2) {
        const delayTimeId = args[1]!;
        let allowZeroSimplify = true;
        if (arena.getExprKind(delayTimeId) === ExprKind.Name) {
          const dtName = arena.interner.resolve(arena.getExprData1(delayTimeId));
          const dtIdx = dtName ? (nameToIdx ? nameToIdx.get(dtName) : arena.getVarIdxByName(dtName)) : undefined;
          if (dtIdx !== undefined && dtIdx >= 0) {
            const vb = arena.getVarVariability(dtIdx);
            if (vb !== Variability.Constant && !(vb === Variability.Parameter && arena.isVarFixed(dtIdx))) {
              allowZeroSimplify = false;
            }
          }
        }
        if (allowZeroSimplify) {
          const delayVal = evaluateConstantArenaExpression(
            arena,
            delayTimeId,
            constMap._allParamMap ?? constMap,
            nameToIdx,
            0,
            undefined,
            undefined,
            false,
          );
          if (typeof delayVal === "number" && delayVal === 0) {
            return args[0]!;
          }
        }
      }
      return callId;
    }
    case ExprKind.ArrayCtor: {
      const count = arena.getExprData1(exprId);
      let anyChanged = false;
      const elements: number[] = [];
      for (let i = 0; i < count; i++) {
        const elemId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        const newElem = substituteArenaConstants(arena, elemId, constMap, nameToIdx, memo);
        elements.push(newElem);
        if (newElem !== elemId) anyChanged = true;
      }
      if (anyChanged) {
        return arena.addArrayCtorExpr(elements);
      }
      return exprId;
    }
    case ExprKind.Range: {
      const origStart = arena.getExprData1(exprId);
      const origStep = arena.getExprLeft(exprId);
      const origStop = arena.getExprRight(exprId);
      const start = substituteArenaConstants(arena, origStart, constMap, nameToIdx, memo);
      const step = origStep >= 0 ? substituteArenaConstants(arena, origStep, constMap, nameToIdx, memo) : -1;
      const stop = substituteArenaConstants(arena, origStop, constMap, nameToIdx, memo);
      if (start !== origStart || (origStep >= 0 && step !== origStep) || stop !== origStop) {
        return arena.addRange(start, stop, step);
      }
      return exprId;
    }
    case ExprKind.Subscript: {
      const baseExprId = arena.getExprData1(exprId);
      const subCount = arena.getExprRight(exprId);
      const effectiveSubs: number[] = [];
      let anySubChanged = false;
      for (let i = 0; i < subCount; i++) {
        const subId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        const newSub = substituteArenaConstants(arena, subId, constMap, nameToIdx, memo);
        effectiveSubs.push(newSub);
        if (newSub !== subId) anySubChanged = true;
      }
      const hasColonOrRangeSub = effectiveSubs.some(
        (sid) =>
          sid >= 0 &&
          (arena.getExprKind(sid) === ExprKind.Colon ||
            arena.getExprKind(sid) === ExprKind.Range ||
            (arena.getExprKind(sid) === ExprKind.Name && arena.interner.resolve(arena.getExprData1(sid)) === ":")),
      );
      let preserveSliceParamBase = false;
      if (hasColonOrRangeSub && baseExprId >= 0 && arena.getExprKind(baseExprId) === ExprKind.Name) {
        const rawBaseName = arena.interner.resolve(arena.getExprData1(baseExprId));
        if (rawBaseName) {
          const checkParamNonEval = (candName: string): boolean => {
            const pIdx = nameToIdx ? nameToIdx.get(candName) : arena.getVarIdxByName(candName);
            return (
              pIdx !== undefined &&
              pIdx >= 0 &&
              arena.getVarVariability(pIdx) === Variability.Parameter &&
              !arena.isVarEvaluate(pIdx)
            );
          };
          preserveSliceParamBase =
            checkParamNonEval(rawBaseName) ||
            checkParamNonEval(`${rawBaseName}[1,1]`) ||
            checkParamNonEval(`${rawBaseName}[1]`);
        }
      }
      let newBase = preserveSliceParamBase
        ? baseExprId
        : substituteArenaConstants(arena, baseExprId, constMap, nameToIdx, memo);
      let anyChanged = newBase !== baseExprId || anySubChanged;
      let subsList = effectiveSubs;
      let elemVarType: VarType | undefined;
      if (!preserveSliceParamBase && arena.getExprKind(newBase) === ExprKind.Name) {
        const baseName = arena.interner.resolve(arena.getExprData1(newBase));
        if (baseName) {
          const resolved = resolveConstantTableArrayExpr(
            arena,
            baseName,
            subCount,
            constMap,
            nameToIdx,
            !hasColonOrRangeSub,
          );
          elemVarType = resolved.elemVarType;
          if (resolved.arrayExprId >= 0) {
            const fixedSubs = resolveDbTableEnumSubscripts(arena, baseName, subsList);
            if (fixedSubs !== subsList) {
              subsList = fixedSubs;
              anyChanged = true;
            }
            newBase = resolved.arrayExprId;
            anyChanged = true;
          }
        }
      }
      if (arena.getExprKind(newBase) === ExprKind.ArrayCtor) {
        if (subsList.length === 1 && arena.getExprData1(newBase) === 1) {
          const singleElem = arena.getExprLeft(newBase);
          const sub0 = subsList[0];
          const subKind = sub0 !== undefined && sub0 >= 0 ? arena.getExprKind(sub0) : -1;
          if (subKind === ExprKind.Name) {
            return singleElem;
          }
        }
        const sliced = sliceArrayCtorConstSubs(arena, newBase, subsList, constMap, nameToIdx);
        if (sliced.remainingSubs.length === 0) {
          return sliced.baseExprId;
        }
        if (sliced.baseExprId !== newBase || sliced.remainingSubs.length !== subsList.length) {
          newBase = sliced.baseExprId;
          subsList = sliced.remainingSubs;
          anyChanged = true;
        }
      }
      const subExprId = anyChanged ? arena.addSubscriptExpr(newBase, subsList) : exprId;
      const folded = evaluateConstantArenaExpression(
        arena,
        subExprId,
        constMap,
        nameToIdx,
        0,
        undefined,
        undefined,
        true,
      );
      if (elemVarType !== VarType.Enumeration) {
        if (typeof folded === "number" && Number.isFinite(folded)) {
          if (elemVarType === VarType.Integer && Number.isInteger(folded)) {
            return arena.addIntLiteral(folded);
          }
          return arena.addRealLiteral(folded);
        }
        if (typeof folded === "boolean") {
          return arena.addBoolLiteral(folded);
        }
      }
      return subExprId;
    }
    case ExprKind.Comprehension: {
      const fnId = arena.getExprData1(exprId);
      const bodyId = arena.getExprLeft(exprId);
      const iterCount = arena.getExprRight(exprId);
      const iters: { iterNameId: number; rangeExprId: number }[] = [];
      let shadowed = false;
      let changed = false;
      let mutableInnerMap: Map<string, ArenaConstantValue> | null = null;
      for (let i = 0; i < iterCount; i++) {
        const iterSlot = exprId + 1 + i;
        const iterNameId = arena.getExprData1(iterSlot);
        const iterVarName = arena.interner.resolve(iterNameId);
        const rangeExprId = arena.getExprLeft(iterSlot);
        const curMap: ArenaFoldParamLookup = mutableInnerMap ?? constMap;
        const newRangeExprId = shadowed ? rangeExprId : substituteArenaConstants(arena, rangeExprId, curMap, nameToIdx);
        if (newRangeExprId !== rangeExprId) changed = true;
        if (iterVarName && curMap.has(iterVarName)) {
          if (!mutableInnerMap) mutableInnerMap = new Map(constMap);
          mutableInnerMap.delete(iterVarName);
        }
        iters.push({ iterNameId, rangeExprId: newRangeExprId });
      }
      const newBodyId = substituteArenaConstants(arena, bodyId, mutableInnerMap ?? constMap, nameToIdx);
      if (newBodyId !== bodyId) changed = true;
      if (!changed) return exprId;
      const compId = arena.addExpression(ExprKind.Comprehension, fnId, newBodyId, iters.length);
      for (const iter of iters) {
        arena.addExpression(ExprKind.Tuple, iter.iterNameId, iter.rangeExprId, 0);
      }
      return compId;
    }
    default:
      return exprId;
  }
}
