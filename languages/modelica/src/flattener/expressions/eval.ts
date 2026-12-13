// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  evaluateArenaFunctionCall,
  ExprKind,
  inferArenaExprVarType,
  UnaryOp,
  Variability,
  VarType,
  type QueryDB,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/runtime";
import type { SyntaxNode } from "../../../src-gen/bindings.js";
import { getExprArrayShape, getFlatteningState, getNamedArrayShape, type FlatteningState } from "../support/state.js";
import type { FlattenerHostLike } from "../types.js";
import { exprReferencesRuntimeParameter } from "./binary-ops.js";
import {
  beginExternalCstEval,
  cstContainsNodeType,
  endExternalCstEval,
  evalBinaryNumericOp,
  evalScalarBuiltinCall,
  evaluateCSTNumber,
  extractBindingExprFromDeclCst,
  extractBracketSubscripts,
  extractFunctionCallArgExprNodesCst,
  getSymbolEnumLiterals,
  isIntegerTypeSpec,
  lookupDbConstant,
  parseStandaloneExpressionCst,
  parseTrailingNumericSubscripts,
  stripAnnotation,
  stripArraySubscripts,
  stripLeadingDot,
  stripOuterDoubleQuotes,
  unwrapParenExprCst,
} from "./cst-utils.js";
import { getSymbolQualifiedName, SCALAR_VECTORIZABLE_FUNCTIONS } from "./functions.js";

export type EvalValue = number | boolean | string | EvalValue[];

type NameResolver = (name: string) => SymbolEntry | SymbolEntry[] | null | undefined;
type SimpleNameResolver = (name: string) => SymbolEntry | null | undefined;

interface RawDimDescriptor {
  kind?: string | undefined;
  value?: unknown;
  text?: string | undefined;
  cstBytes?: readonly [number, number] | undefined;
}
type RawDimItem = number | RawDimDescriptor | null | undefined;

interface BindingExprLike {
  text?: string | undefined;
  cstBytes?: readonly [number, number] | undefined;
}

interface ComponentInstEvalLike {
  modification?:
    | {
        bindingExpression?: BindingExprLike | undefined;
        value?: BindingExprLike | undefined;
      }
    | undefined;
  bindingExpression?: BindingExprLike | undefined;
}

interface EffectiveModEvalLike {
  bindingExpression?: BindingExprLike | undefined;
}

interface OverconstrainedGraphLike {
  selectedRoots?: Set<string> | undefined;
  roots?: Set<string> | undefined;
  rootedMap?: Map<string, boolean> | undefined;
}

type EvalFlatteningState = FlatteningState & {
  realLoopVars?: Set<string> | undefined;
  _exprDimsByNameCache?: Map<string, number[] | null> | undefined;
  _callStaticDimsCache?: Map<string, number[] | null | "DYNAMIC"> | undefined;
};

type EvalDaeExt = DAEBuilder & {
  builtinFunctions?: Map<string, DAEBuilder> | undefined;
  parentDae?: EvalDaeExt | undefined;
  _recordConstVarIndices?: Set<number> | undefined;
  pendingModValues?: Map<string, number | boolean> | undefined;
  pendingModExprs?: Map<string, string> | undefined;
  pendingModExprOrigins?: Map<string, string> | undefined;
  enclosingScopeId?: SymbolId | undefined;
  symId?: SymbolId | undefined;
  namedArrayTypes?: Map<string, number> | undefined;
  _evalNameDbCache?: Map<string, EvalValue | null> | undefined;
  _evalPendingExprCache?: Map<string, EvalValue | null> | undefined;
};

interface DbConstCacheValue {
  value: number | string | number[];
  isInteger: boolean;
  isBoolean?: boolean;
}

type DbRealConstExt = QueryDB & {
  _dbConstantCache?: Map<string, DbConstCacheValue | null> | undefined;
  _hasRealDivConstLeaf?: Map<string, boolean> | undefined;
  _verifiedRealConstRefs?: Set<string> | undefined;
  _checkedAlgRealSections?: Set<string> | undefined;
  _repairedDbConstCacheSize?: number | undefined;
};

type VisitedExprSet = Set<number> & {
  _memo?: Map<number, EvalValue | null> | undefined;
  _cycle?: boolean | undefined;
};

interface SymbolMetaLike {
  classKind?: string | undefined;
  variability?: string | undefined;
}

function getConstBindingText(sym: SymbolEntry, db: QueryDB): string {
  const mod = db.query<EffectiveModEvalLike | null>("effectiveModification", sym.id);
  const modText = mod?.bindingExpression?.text;
  if (modText) return stripAnnotation(modText).replace(/^=\s*/, "").trim();
  const cst = db.cstNode(sym.id) as SyntaxNode | null | undefined;
  const declBind = extractBindingExprFromDeclCst(cst, sym.name);
  const declText = declBind?.text ?? "";
  return declText ? stripAnnotation(declText).replace(/^=\s*/, "").trim() : "";
}

function isNonIntegerNumericConst(sym: SymbolEntry, db: QueryDB): boolean {
  if (sym.kind !== "Component") return false;
  const v = (sym.metadata as SymbolMetaLike | undefined)?.variability ?? db.query<string | null>("variability", sym.id);
  if (v !== "constant") return false;
  const typeSpec = db.query<string | null>("typeSpecifier", sym.id);
  if (!typeSpec) return true;
  if (typeSpec === "Boolean" || typeSpec === "String") return false;
  return !isIntegerTypeSpec(typeSpec, db, undefined, sym.parentId ?? undefined);
}

function resolveSymbolInScopeChain(refText: string, db: QueryDB, scopeId?: SymbolId): SymbolEntry | null {
  const clean = stripLeadingDot(refText.trim());
  if (!clean) return null;
  const parts = clean.split(".");
  const hasLeadingDot = refText.trim().startsWith(".");

  const descendParts = (startSym: SymbolEntry, startIdx: number): SymbolEntry | null => {
    let cur: SymbolEntry = startSym;
    for (let i = startIdx; i < parts.length; i++) {
      const seg = parts[i]!;
      let nextSym: SymbolEntry | null =
        db.query<SimpleNameResolver | null>("resolveSimpleName", cur.id)?.(seg) ??
        db.childrenOf(cur.id)?.find((c) => c.name === seg) ??
        null;
      if (!nextSym) {
        const seen = new Set<SymbolId>([cur.id]);
        const queue: SymbolId[] = [];
        const directBase = db.query<SymbolEntry | null>("resolvedBaseClass", cur.id);
        if (directBase) queue.push(directBase.id);
        for (const ch of db.childrenOf(cur.id) || []) {
          if (ch.kind === "Extends") {
            const eb = db.query<SymbolEntry | null>("resolvedBaseClass", ch.id);
            if (eb && !seen.has(eb.id)) queue.push(eb.id);
          }
        }
        while (queue.length > 0 && !nextSym) {
          const bid = queue.shift()!;
          if (seen.has(bid)) continue;
          seen.add(bid);
          nextSym = db.childrenOf(bid)?.find((c) => c.name === seg) ?? null;
          if (!nextSym) {
            const nb = db.query<SymbolEntry | null>("resolvedBaseClass", bid);
            if (nb && !seen.has(nb.id)) queue.push(nb.id);
          }
        }
      }
      if (!nextSym) return null;
      cur = nextSym;
    }
    return cur;
  };

  if (!hasLeadingDot && scopeId !== undefined) {
    const direct = db.query<SimpleNameResolver | null>("resolveName", scopeId)?.(clean);
    if (direct && !Array.isArray(direct)) return direct;
    let curScope: SymbolId | null | undefined = scopeId;
    for (let hop = 0; hop < 12 && curScope !== null && curScope !== undefined; hop++) {
      const head =
        db.query<SimpleNameResolver | null>("resolveName", curScope)?.(parts[0]!) ??
        db.query<SimpleNameResolver | null>("resolveSimpleName", curScope)?.(parts[0]!) ??
        db.childrenOf(curScope)?.find((c) => c.name === parts[0]!) ??
        null;
      if (head && !Array.isArray(head)) {
        const found = descendParts(head, 1);
        if (found) return found;
      }
      curScope = db.symbol(curScope)?.parentId;
    }
  }

  for (const root of db.byName(parts[0]!)) {
    if (hasLeadingDot && root.parentId !== null) continue;
    if (root.kind === "Component" && parts.length > 1) continue;
    const found = descendParts(root, 1);
    if (found) return found;
  }
  return null;
}

/**
 * Evaluates a CST numeric expression using Modelica real division (`integerDivision = false`)
 * so `Real` constant expressions containing `/` (such as `Modelica.Constants.k / CHARGE`)
 * do not suffer integer floor truncation.
 */
function evalCstRealExpr(
  nodeOrText: SyntaxNode | string | null | undefined,
  scopeId: SymbolId | undefined,
  db: QueryDB,
  dae?: DAEBuilder,
  prefix = "",
  depth = 0,
): number | null {
  if (!nodeOrText || depth > 12) return null;
  const root: SyntaxNode | null | undefined =
    typeof nodeOrText === "string" ? parseStandaloneExpressionCst(nodeOrText) : nodeOrText;
  if (!root) {
    return typeof nodeOrText === "string" ? evaluateCSTNumber(nodeOrText, undefined, scopeId, db, dae, prefix) : null;
  }

  const evalNode = (node: SyntaxNode | null | undefined): number | null => {
    let cur = node;
    while (
      cur &&
      cur.childCount === 1 &&
      cur.type !== "component_reference" &&
      cur.type !== "identifier" &&
      cur.type !== "unsigned_integer" &&
      cur.type !== "unsigned_real" &&
      cur.type !== "unsigned_number"
    ) {
      cur = cur.child(0);
    }
    if (!cur) return null;
    if (cur.childCount === 3 && cur.child(0)?.text === "(" && cur.child(2)?.text === ")") {
      return evalNode(cur.child(1));
    }
    const text = stripAnnotation(cur.text ?? "").trim();
    if (!text) return null;
    if (text === "true") return 1;
    if (text === "false") return 0;
    const num = Number(text);
    if (!isNaN(num) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      return num;
    }
    if (cur.type === "expression" && cur.child(0)?.text === "if") {
      let i = 0;
      while (i < cur.childCount) {
        const tok = cur.child(i)?.text;
        if ((tok === "if" || tok === "elseif") && i + 3 < cur.childCount && cur.child(i + 2)?.text === "then") {
          const condVal = evalNode(cur.child(i + 1));
          if (condVal === null) return null;
          if (condVal !== 0) return evalNode(cur.child(i + 3));
          i += 4;
          continue;
        }
        if (tok === "else" && i + 1 < cur.childCount) {
          return evalNode(cur.child(i + 1));
        }
        i++;
      }
      return null;
    }
    if (cur.type === "expression" && cur.childCount === 2) {
      const op = stripOuterDoubleQuotes(cur.child(0)?.text?.trim() ?? cur.child(0)?.type ?? "");
      const v = evalNode(cur.child(1));
      if (v === null) return null;
      if (op === "-") return -v;
      if (op === "+") return v;
      if (op === "not") return v === 0 ? 1 : 0;
      return null;
    }
    if (cur.type === "expression" && cur.childCount === 3) {
      const op = stripOuterDoubleQuotes(cur.child(1)?.text?.trim() ?? cur.child(1)?.type ?? "");
      const l = evalNode(cur.child(0));
      const r = evalNode(cur.child(2));
      if (l !== null && r !== null) {
        return evalBinaryNumericOp(op, l, r, false);
      }
      return null;
    }
    if (cur.type === "primary") {
      const callee = stripLeadingDot(cur.childForFieldName("callee")?.text?.trim() ?? "");
      if (callee) {
        const argNodes = extractFunctionCallArgExprNodesCst(cur);
        const argVals: number[] = [];
        for (const an of argNodes) {
          const av = evalNode(an);
          if (av === null) {
            argVals.length = 0;
            break;
          }
          argVals.push(av);
        }
        if (argVals.length === argNodes.length && argVals.length > 0) {
          const scalarVal = evalScalarBuiltinCall(callee.split(".").pop() ?? callee, argVals);
          if (scalarVal !== null) return scalarVal;
        }
        return evaluateCSTNumber(cur, undefined, scopeId, db, dae, prefix);
      }
    }
    if (cur.type === "component_reference" || cur.type === "identifier") {
      const sym = resolveSymbolInScopeChain(text, db, scopeId);
      if (sym && isNonIntegerNumericConst(sym, db)) {
        const bText = getConstBindingText(sym, db);
        if (bText && bText !== text && bText !== sym.name) {
          if (bText.includes("/")) {
            const subVal = evalCstRealExpr(bText, sym.parentId ?? scopeId, db, dae, "", depth + 1);
            if (subVal !== null && Number.isFinite(subVal)) return subVal;
          }
        }
      }
      const dbRes = lookupDbConstant(text, db, scopeId);
      if (dbRes && typeof dbRes.value === "number" && Number.isFinite(dbRes.value)) {
        if (!dbRes.isInteger && !dbRes.isBoolean && Number.isInteger(dbRes.value) && sym) {
          const bText = getConstBindingText(sym, db);
          if (bText.includes("/")) {
            const fixed = evalCstRealExpr(bText, sym.parentId ?? scopeId, db, dae, "", depth + 1);
            if (fixed !== null && Number.isFinite(fixed)) return fixed;
          }
        }
        return dbRes.value;
      }
      return evaluateCSTNumber(cur, undefined, scopeId, db, dae, prefix);
    }
    return evaluateCSTNumber(cur, undefined, scopeId, db, dae, prefix);
  };

  return evalNode(root);
}

function seedRealConstantCache(
  dbExt: DbRealConstExt,
  sym: SymbolEntry,
  refText: string,
  trueVal: number,
  scopeId?: SymbolId,
  rootScopeId?: SymbolId,
): void {
  let cache = dbExt._dbConstantCache;
  if (!cache) {
    cache = new Map();
    dbExt._dbConstantCache = cache;
  }
  const entry: DbConstCacheValue = { value: trueVal, isInteger: false };
  const scopes = new Set<SymbolId>();
  const addAncestors = (startId: SymbolId | null | undefined) => {
    let cur = startId;
    for (let hop = 0; hop < 8 && cur !== null && cur !== undefined; hop++) {
      scopes.add(cur);
      cur = dbExt.symbol(cur)?.parentId;
    }
  };
  addAncestors(scopeId);
  addAncestors(rootScopeId);
  addAncestors(sym.parentId);

  const qual = getSymbolQualifiedName(dbExt, sym.id);
  const segs = qual ? qual.split(".") : [sym.name];
  const dottedSuffixes: string[] = [];
  for (let i = 0; i < segs.length - 1; i++) {
    dottedSuffixes.push(segs.slice(i).join("."));
  }
  const cleanRef = stripLeadingDot(refText.trim());
  for (const sId of scopes) {
    cache.set(`${sId}:${cleanRef}`, entry);
    if (refText.trim() !== cleanRef) cache.set(`${sId}:${refText.trim()}`, entry);
    for (const suf of dottedSuffixes) {
      cache.set(`${sId}:${suf}`, entry);
    }
  }
  if (sym.parentId !== null && sym.parentId !== undefined) {
    cache.set(`${sym.parentId}:${sym.name}`, entry);
  }
}

function hasAnyRealDivConstantWithLeaf(dbExt: DbRealConstExt, leaf: string): boolean {
  let leafMap = dbExt._hasRealDivConstLeaf;
  if (!leafMap) {
    leafMap = new Map();
    dbExt._hasRealDivConstLeaf = leafMap;
  }
  const cached = leafMap.get(leaf);
  if (cached !== undefined) return cached;
  let found = false;
  for (const c of dbExt.byName(leaf)) {
    if (isNonIntegerNumericConst(c, dbExt) && getConstBindingText(c, dbExt).includes("/")) {
      found = true;
      break;
    }
  }
  leafMap.set(leaf, found);
  return found;
}

/**
 * Repairs any integer-truncated `/` entries already in `_dbConstantCache` and pre-seeds
 * true real-division values for any `constant Real` references inside `rootNode` before
 * expression lowering invokes `lookupDbConstant`.
 */
export function ensureCstRealConstantsResolved(
  rootNode: SyntaxNode | null | undefined,
  db: QueryDB | null | undefined,
  scopeId?: SymbolId,
  rootScopeId?: SymbolId,
): void {
  if (!db) return;
  const dbExt = db as DbRealConstExt;
  const cache = dbExt._dbConstantCache;
  if (cache && cache.size > (dbExt._repairedDbConstCacheSize ?? 0)) {
    let idx = 0;
    const prevCount = dbExt._repairedDbConstCacheSize ?? 0;
    for (const [k, v] of cache.entries()) {
      if (idx++ < prevCount) continue;
      if (v && !v.isInteger && !v.isBoolean && typeof v.value === "number" && Number.isInteger(v.value)) {
        const colon = k.indexOf(":");
        if (colon > 0) {
          const entryScope = Number(k.slice(0, colon)) || undefined;
          const refName = k.slice(colon + 1);
          const leaf = refName.includes(".") ? refName.slice(refName.lastIndexOf(".") + 1) : refName;
          if (hasAnyRealDivConstantWithLeaf(dbExt, leaf)) {
            const sym = resolveSymbolInScopeChain(refName, dbExt, entryScope);
            if (sym && isNonIntegerNumericConst(sym, dbExt)) {
              const bText = getConstBindingText(sym, dbExt);
              if (bText.includes("/")) {
                const trueVal = evalCstRealExpr(bText, sym.parentId ?? entryScope, dbExt);
                if (trueVal !== null && Number.isFinite(trueVal) && trueVal !== v.value) {
                  cache.set(k, { value: trueVal, isInteger: false });
                }
              }
            }
          }
        }
      }
    }
    dbExt._repairedDbConstCacheSize = cache.size;
  }

  if (!rootNode) return;
  if (rootNode.type === "algorithm_clause" || rootNode.type === "algorithm_section") {
    let checkedSecs = dbExt._checkedAlgRealSections;
    if (!checkedSecs) {
      checkedSecs = new Set();
      dbExt._checkedAlgRealSections = checkedSecs;
    }
    const secKey = `${scopeId ?? 0}:${rootNode.startIndex}:${rootNode.endIndex}`;
    if (checkedSecs.has(secKey)) return;
    checkedSecs.add(secKey);
  }

  let verifiedRefs = dbExt._verifiedRealConstRefs;
  if (!verifiedRefs) {
    verifiedRefs = new Set();
    dbExt._verifiedRealConstRefs = verifiedRefs;
  }

  const walk = (n: SyntaxNode | null | undefined) => {
    if (!n) return;
    if (n.type === "component_reference" || n.type === "identifier") {
      const refText = n.text?.trim();
      if (refText && !refText.includes("[")) {
        const refKey = `${scopeId ?? 0}:${rootScopeId ?? 0}:${refText}`;
        if (!verifiedRefs!.has(refKey)) {
          verifiedRefs!.add(refKey);
          const leaf = refText.includes(".") ? refText.slice(refText.lastIndexOf(".") + 1) : refText;
          if (hasAnyRealDivConstantWithLeaf(dbExt, leaf)) {
            const sym =
              resolveSymbolInScopeChain(refText, dbExt, scopeId) ??
              (rootScopeId !== undefined && rootScopeId !== scopeId
                ? resolveSymbolInScopeChain(refText, dbExt, rootScopeId)
                : null);
            if (sym && isNonIntegerNumericConst(sym, dbExt)) {
              const bText = getConstBindingText(sym, dbExt);
              if (bText.includes("/")) {
                const trueVal = evalCstRealExpr(bText, sym.parentId ?? scopeId, dbExt);
                if (trueVal !== null && Number.isFinite(trueVal)) {
                  seedRealConstantCache(dbExt, sym, refText, trueVal, scopeId, rootScopeId);
                }
              }
            }
          }
        }
      }
      return;
    }
    const cnt = n.childCount ?? 0;
    for (let i = 0; i < cnt; i++) {
      walk(n.child(i));
    }
  };
  walk(rootNode);
}

/**
 * Determines whether a raw expression string represents a balanced top-level
 * Modelica array constructor literal `{...}` rather than multiple separate
 * brace-enclosed expressions (such as `{1, 2} + {3, 4}`).
 *
 * Scans character-by-character while tracking string literal state, escape
 * sequences, and nesting depth across `{}`, `[]`, and `()`.
 *
 * @param text - Raw expression text to inspect.
 * @returns `true` if `text` is a single outer `{...}` array literal.
 */
export function isArrayLiteral(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{" || ch === "[" || ch === "(") {
      depth++;
    } else if (ch === "}" || ch === "]" || ch === ")") {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) {
        return false;
      }
    }
  }
  return depth === 0;
}

/**
 * Splits a top-level `{...}` Modelica array literal string into its direct
 * comma-separated element substrings without splitting nested sub-arrays,
 * function call arguments, or subscripts.
 *
 * If the input is not a balanced `{...}` array literal, returns a single-element
 * array containing the trimmed input string.
 *
 * @param text - Array literal string to split.
 * @returns Array of trimmed top-level element expression strings.
 */
export function parseArrayLiteralElements(text: string): string[] {
  const trimmed = text.trim();
  if (!isArrayLiteral(trimmed)) return [trimmed];
  const inner = trimmed.slice(1, -1).trim();
  const elements: string[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let current = "";
  for (const ch of inner) {
    if (escape) {
      escape = false;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      current += ch;
      continue;
    }
    if (!inString) {
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") depth--;
      if (ch === "," && depth === 0) {
        elements.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    elements.push(current.trim());
  }
  return elements;
}

/**
 * Checks whether an interned variable or component reference symbol resolves
 * to a `Real`-typed scalar or array element in the DAE arena or Salsa symbol table.
 *
 * Resolution proceeds in four stages:
 * 1. Active loop variable checks (`realLoopVars` vs integer `activeLoopVars`) and built-in `time`.
 * 2. Direct DAE variable lookup by exact name or scalarized element probe (`name[1]`, `name[1,1]`).
 * 3. Subscripted array reference stripping (`v[i]` -> `v`) and DAE base lookup.
 * 4. Record field traversal and fallback Salsa `typeSpecifier` / `resolvedBaseClass` queries.
 *
 * @param symId - Interned string ID of the variable/reference name in `dae.interner`.
 * @param dae - Target `DAEBuilder` arena containing declared variables and flattening state.
 * @returns `true` if the named symbol has base type `Real` (and is not an operator record).
 */
export function isRealNameExpr(symId: number, dae: DAEBuilder): boolean {
  const name = dae.interner.resolve(symId);
  const state = getFlatteningState(dae) as EvalFlatteningState;
  if (state.realLoopVars?.has(name)) return true;
  if (state.activeLoopVars?.has(name)) return false;
  if (name === "time") return true;
  // 1. Direct variable lookup (scalar or array)
  let vIdx = dae.getVarIdxByName(name);
  if (vIdx < 0) vIdx = dae.getVarIdxByName(`${name}[1]`);
  if (vIdx < 0) vIdx = dae.getVarIdxByName(`${name}[1,1]`);
  if (vIdx >= 0) {
    if (dae.getVarCustomType(vIdx)) return false;
    return dae.getVarType(vIdx) === VarType.Real;
  }

  // 2. Variable with subscripts: e.g. "v[1]", "v[i]", "myTable.v[integer(...)]"
  if (name.endsWith("]")) {
    const firstOpen = name.indexOf("[");
    const arrayBaseName = name.slice(0, firstOpen);
    let aIdx = dae.getVarIdxByName(arrayBaseName);
    if (aIdx < 0) aIdx = dae.getVarIdxByName(`${arrayBaseName}[1]`);
    if (aIdx < 0) aIdx = dae.getVarIdxByName(`${arrayBaseName}[1,1]`);
    if (aIdx >= 0) {
      if (dae.getVarCustomType(aIdx)) return false;
      return dae.getVarType(aIdx) === VarType.Real;
    }
  }

  // 3. Field access on a record variable: e.g. "r[i].x" or "r.x" or "r.x[i]"
  let baseName = "";
  let fieldRest = "";
  if (name.includes(".")) {
    const firstDot = name.indexOf(".");
    const rawBase = name.slice(0, firstDot);
    baseName = rawBase.includes("[") ? rawBase.slice(0, rawBase.indexOf("[")) : rawBase;
    fieldRest = name.slice(firstDot + 1);
  }

  const activeDb: QueryDB | undefined = state.db;
  if (baseName && fieldRest) {
    let rIdx = dae.getVarIdxByName(baseName);
    if (rIdx < 0) rIdx = dae.getVarIdxByName(`${baseName}[1]`);
    if (rIdx >= 0) {
      const cType = dae.getVarCustomType(rIdx);
      if (cType) {
        if (activeDb) {
          const segs = fieldRest.split(".");
          const currentClassId: SymbolId | undefined = state.flattener?.currentClassId ?? state.currentClassId;
          let currentScopeId: SymbolId | undefined = currentClassId;
          const resolver = currentScopeId
            ? (activeDb.query<NameResolver | null>("resolveName", currentScopeId) ??
              activeDb.query<NameResolver | null>("resolveSimpleName", currentScopeId))
            : null;
          let syms = resolver ? resolver(cType) : null;
          let targetSym: SymbolEntry | null = syms ? (Array.isArray(syms) ? (syms[0] ?? null) : syms) : null;
          if (!targetSym) {
            const leafType = cType.includes(".") ? cType.split(".").pop()! : cType;
            const matches = activeDb.byName(leafType);
            targetSym = matches.find((s) => s.kind === "Class" || s.kind === "Record") ?? matches[0] ?? null;
          }

          if (targetSym) {
            let currClass: SymbolEntry | null = targetSym;
            for (let i = 0; i < segs.length; i++) {
              if (!currClass) break;
              const seg = segs[i]!;
              const cleanSeg = seg.includes("[") ? seg.split("[")[0]! : seg;
              const children = activeDb.childrenOf(currClass.id);
              const comp = children.find((c) => c.name === cleanSeg && c.kind === "Component");
              if (!comp) {
                currClass = null;
                break;
              }
              if (i === segs.length - 1) {
                const typeSpec = activeDb.query<string | null>("typeSpecifier", comp.id);
                if (typeSpec === "Real") return true;
                if (typeSpec === "Integer" || typeSpec === "Boolean" || typeSpec === "String" || typeSpec === "Clock")
                  return false;
                if (typeSpec) {
                  const resolvedT = activeDb.query<SymbolEntry | null>("resolvedType", comp.id);
                  const typeMatches = resolvedT
                    ? [resolvedT]
                    : activeDb.byName(typeSpec.includes(".") ? typeSpec.split(".").pop()! : typeSpec);
                  for (const tm of typeMatches) {
                    if (tm.kind === "Class") {
                      let cur: SymbolEntry | null = tm;
                      const seen = new Set<SymbolId>();
                      while (cur && !seen.has(cur.id)) {
                        seen.add(cur.id);
                        if (cur.name === "Real") return true;
                        const meta = cur.metadata as Record<string, unknown> | undefined;
                        if (meta?.["baseType"] === "Real" || meta?.["primitiveType"] === "Real") return true;
                        const curTs = activeDb.query<string | null>("typeSpecifier", cur.id);
                        if (curTs === "Real") return true;
                        cur = activeDb.query<SymbolEntry | null>("resolvedBaseClass", cur.id);
                      }
                    }
                  }
                }
                currClass = null;
                break;
              } else {
                const resolvedT = activeDb.query<SymbolEntry | null>("resolvedType", comp.id);
                if (resolvedT) {
                  currClass = resolvedT;
                } else {
                  const typeSpec = activeDb.query<string | null>("typeSpecifier", comp.id);
                  if (typeSpec) {
                    const typeMatches = activeDb.byName(typeSpec.includes(".") ? typeSpec.split(".").pop()! : typeSpec);
                    currClass = typeMatches.find((s) => s.kind === "Class" || s.kind === "Record") ?? null;
                  } else {
                    currClass = null;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  if (activeDb) {
    const currentClassId: SymbolId | undefined = state.flattener?.currentClassId ?? state.currentClassId;
    const lastPart = name.includes(".") ? name.split(".").pop()! : name;
    const cleanLastPart = lastPart.includes("[") ? lastPart.split("[")[0]! : lastPart;
    let syms: SymbolEntry[] = [];
    if (currentClassId && !name.includes(".")) {
      const resolver =
        activeDb.query<SimpleNameResolver | null>("resolveSimpleName", currentClassId) ??
        activeDb.query<SimpleNameResolver | null>("resolveName", currentClassId);
      const res = resolver?.(cleanLastPart);
      if (res) {
        syms = [res];
      } else {
        const scopeSyms = activeDb.childrenOf(currentClassId);
        syms = scopeSyms.filter((s) => s.name === cleanLastPart);
      }
    }
    if (syms.length === 0 && name.includes(".")) {
      const parts = name.split(".");
      const startClassIds = [currentClassId, state.flattener?.currentRootClassId, state.currentRootClassId].filter(
        (id, idx, arr): id is SymbolId => id != null && arr.indexOf(id) === idx,
      );
      for (const startClsId of startClassIds) {
        let curClsId: SymbolId | undefined = startClsId;
        let leafSym: SymbolEntry | null = null;
        for (let pi = 0; pi < parts.length && curClsId !== undefined; pi++) {
          const rawSeg = parts[pi]!;
          const seg = rawSeg.includes("[") ? rawSeg.split("[")[0]! : rawSeg;
          if (!seg) {
            leafSym = null;
            break;
          }
          const instIds: SymbolId[] = activeDb.query<SymbolId[]>("instantiate", curClsId) ?? [];
          let comp: SymbolEntry | undefined = instIds
            .map((eid) => activeDb.symbol(eid))
            .find((c): c is SymbolEntry =>
              Boolean(c && c.kind === "Component" && (c.name ? c.name.split("[")[0] : "") === seg),
            );
          if (!comp) {
            comp = activeDb
              .childrenOf(curClsId)
              .find((c) => c.kind === "Component" && (c.name ? c.name.split("[")[0] : "") === seg);
          }
          if (!comp) {
            const resolver: SimpleNameResolver | null =
              activeDb.query<SimpleNameResolver | null>("resolveSimpleName", curClsId) ??
              activeDb.query<SimpleNameResolver | null>("resolveName", curClsId);
            const r: SymbolEntry | null | undefined = resolver?.(seg);
            if (r && (r.kind === "Component" || (r.kind === "Class" && pi < parts.length - 1))) {
              comp = r;
            }
          }
          if (!comp) {
            leafSym = null;
            break;
          }
          if (pi === parts.length - 1) {
            leafSym = comp;
            break;
          }
          if (comp.kind === "Class") {
            curClsId = comp.id;
          } else {
            const nextCls: SymbolId | { id?: SymbolId | null } | null = activeDb.query<
              SymbolId | { id?: SymbolId | null } | null
            >("classInstance", comp.id);
            const resolvedT: SymbolId | undefined =
              typeof nextCls === "number"
                ? nextCls
                : (nextCls?.id ?? activeDb.query<SymbolEntry | null>("resolvedType", comp.id)?.id);
            curClsId = resolvedT;
          }
        }
        if (leafSym) {
          syms = [leafSym];
          break;
        }
      }
      if (syms.length === 0 && currentClassId !== undefined) {
        const curResolver =
          activeDb.query<SimpleNameResolver | null>("resolveSimpleName", currentClassId) ??
          activeDb.query<SimpleNameResolver | null>("resolveName", currentClassId);
        const curMatch = curResolver?.(cleanLastPart);
        if (curMatch && curMatch.kind === "Component") {
          syms = [curMatch];
        }
      }
      if (syms.length === 0) {
        const parentRaw = parts[parts.length - 2] ?? "";
        const parentSeg = parentRaw.includes("[") ? parentRaw.split("[")[0]! : parentRaw;
        const allByLast = activeDb.byName(cleanLastPart);
        const directParentMatches = allByLast.filter((s) => {
          const pSym = s.parentId ? activeDb.symbol(s.parentId) : null;
          return pSym?.name === parentSeg;
        });
        if (directParentMatches.length > 0) {
          syms = directParentMatches;
        } else if (parentSeg) {
          const parentComps = activeDb.byName(parentSeg).filter((s) => s.kind === "Component");
          for (const pc of parentComps) {
            const pcType = activeDb.query<SymbolEntry | null>("resolvedType", pc.id);
            if (pcType) {
              const resolver =
                activeDb.query<SimpleNameResolver | null>("resolveSimpleName", pcType.id) ??
                activeDb.query<SimpleNameResolver | null>("resolveName", pcType.id);
              const res = resolver?.(cleanLastPart);
              if (res) syms.push(res);
            }
          }
        }
      }
    }
    if (syms.length === 0 && !name.includes(".")) {
      syms = activeDb.byName(cleanLastPart);
    }
    for (const s of syms) {
      if (s.kind === "Component") {
        const typeSpec = activeDb.query<string | null>("typeSpecifier", s.id);
        if (typeSpec === "Real") return true;
        if (typeSpec === "Integer" || typeSpec === "Boolean" || typeSpec === "String" || typeSpec === "Clock")
          return false;
        if (typeSpec) {
          const resolvedT = activeDb.query<SymbolEntry | null>("resolvedType", s.id);
          const typeMatches = resolvedT
            ? [resolvedT]
            : activeDb.byName(typeSpec.includes(".") ? typeSpec.split(".").pop()! : typeSpec);
          for (const tm of typeMatches) {
            if (tm.kind === "Class") {
              let cur: SymbolEntry | null = tm;
              const seen = new Set<SymbolId>();
              while (cur && !seen.has(cur.id)) {
                seen.add(cur.id);
                if (cur.name === "Real") return true;
                const meta = cur.metadata as Record<string, unknown> | undefined;
                if (meta?.["baseType"] === "Real" || meta?.["primitiveType"] === "Real") return true;
                const curTs = activeDb.query<string | null>("typeSpecifier", cur.id);
                if (curTs === "Real") return true;
                cur = activeDb.query<SymbolEntry | null>("resolvedBaseClass", cur.id);
              }
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * Recursively determines whether a lowered DAE arena expression evaluates to a
 * `Real` scalar or `Real` array according to Modelica type promotion rules.
 *
 * Used during expression lowering to decide when integer sub-expressions must
 * be wrapped in `/*Real* /` coercion casts (e.g., mixed `Real`/`Integer` binary
 * arithmetic, `if`-expressions, array constructors, and built-in calls).
 *
 * @param exprId - Arena expression ID in `dae`.
 * @param dae - Target `DAEBuilder` arena.
 * @returns `true` if `exprId` has a `Real` scalar or array type.
 */
export function isRealExpr(exprId: number, dae: DAEBuilder): boolean {
  if (exprId < 0) return false;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.RealLiteral) return true;
  if (kind === ExprKind.IntLiteral || kind === ExprKind.BoolLiteral || kind === ExprKind.StringLiteral) return false;
  if (kind === ExprKind.Der) return true;
  if (kind === ExprKind.Pre) return isRealExpr(dae.getExprData1(exprId), dae);
  if (kind === ExprKind.Name) {
    const symId = dae.getExprData1(exprId);
    const state = getFlatteningState(dae);
    const cache = state.isRealNameCache;
    const hasLoopVars = Boolean(state.activeLoopVars && state.activeLoopVars.size > 0);
    if (!hasLoopVars) {
      const cached = cache.get(symId);
      if (cached === true) return true;
    }

    const res = isRealNameExpr(symId, dae);
    if (!hasLoopVars && res) {
      cache.set(symId, true);
    }
    return res;
  }
  if (kind === ExprKind.Subscript) {
    const baseId = dae.getExprData1(exprId);
    return isRealExpr(baseId, dae);
  }
  if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    return isRealExpr(dae.getExprLeft(exprId), dae);
  }
  if (kind === ExprKind.Range) {
    return isRealExpr(dae.getExprData1(exprId), dae) || isRealExpr(dae.getExprRight(exprId), dae);
  }
  if (kind === ExprKind.Binary) {
    const op = dae.getExprData1(exprId);
    if (op === BinOp.Div || op === BinOp.ElemDiv || op === BinOp.Pow || op === BinOp.ElemPow) return true;
    if (
      op === BinOp.Add ||
      op === BinOp.Sub ||
      op === BinOp.Mul ||
      op === BinOp.Colon ||
      op === BinOp.ElemAdd ||
      op === BinOp.ElemSub ||
      op === BinOp.ElemMul
    ) {
      return isRealExpr(dae.getExprLeft(exprId), dae) || isRealExpr(dae.getExprRight(exprId), dae);
    }
  }
  if (kind === ExprKind.IfElse) {
    const thenExpr = dae.getExprLeft(exprId);
    const elseExpr = dae.getExprRight(exprId);
    return isRealExpr(thenExpr, dae) || isRealExpr(elseExpr, dae);
  }
  if (kind === ExprKind.Call) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    if (
      fnName === "/*Real*/" ||
      fnName === "Real" ||
      fnName.startsWith("/*Real") ||
      fnName === "homotopy" ||
      fnName === "semiLinear" ||
      fnName === "smooth" ||
      fnName === "sin" ||
      fnName === "cos" ||
      fnName === "tan" ||
      fnName === "asin" ||
      fnName === "acos" ||
      fnName === "atan" ||
      fnName === "atan2" ||
      fnName === "sinh" ||
      fnName === "cosh" ||
      fnName === "tanh" ||
      fnName === "exp" ||
      fnName === "log" ||
      fnName === "log10" ||
      fnName === "sqrt" ||
      fnName === "inStream" ||
      fnName === "actualStream" ||
      fnName === "timeInState" ||
      fnName === "interval"
    ) {
      return true;
    }
    if (
      fnName === "abs" ||
      fnName === "noEvent" ||
      fnName === "fill" ||
      fnName === "sum" ||
      fnName === "product" ||
      fnName === "hold" ||
      fnName === "previous" ||
      fnName === "shiftSample" ||
      fnName === "subSample" ||
      fnName === "superSample" ||
      fnName === "backSample" ||
      fnName === "noClock"
    ) {
      const firstArg = dae.getExprLeft(exprId);
      return isRealExpr(firstArg, dae);
    }
    if (fnName === "sample") {
      const argCount = dae.getExprRight(exprId);
      if (argCount === 1) {
        return isRealExpr(dae.getExprLeft(exprId), dae);
      }
      if (argCount === 2) {
        const arg1 = dae.getExprLeft(exprId + 1);
        const t1 = inferArenaExprVarType(dae, arg1);
        if (t1 === VarType.Real || t1 === VarType.Integer) {
          return false;
        }
        const k1 = dae.getExprKind(arg1);
        if (k1 === ExprKind.RealLiteral || k1 === ExprKind.IntLiteral) {
          return false;
        }
        return isRealExpr(dae.getExprLeft(exprId), dae);
      }
      return false;
    }
    if (fnName === "Clock" || fnName.startsWith("Clock")) return false;
    if (fnName === "sign") return false;
    if (
      fnName === "abs" ||
      fnName === "min" ||
      fnName === "max" ||
      fnName === "div" ||
      fnName === "mod" ||
      fnName === "rem"
    ) {
      const argCount = dae.getExprRight(exprId);
      if (argCount > 0) {
        if (isRealExpr(dae.getExprLeft(exprId), dae)) return true;
        for (let i = 1; i < argCount; i++) {
          if (isRealExpr(dae.getExprLeft(exprId + i), dae)) return true;
        }
        return false;
      }
      return true;
    }
    if (fnName === "delay" || fnName === "cross") {
      return true;
    }
    if (fnName === "floor" || fnName === "ceil" || fnName === "trunc") return true;
    if (fnName === "integer") return false;
    const daeExt = dae as EvalDaeExt;
    const fnDae =
      dae.functions.get(fnName) ??
      daeExt.builtinFunctions?.get(fnName) ??
      daeExt.parentDae?.functions?.get(fnName) ??
      daeExt.parentDae?.builtinFunctions?.get(fnName);
    if (fnDae) {
      for (let i = 0; i < fnDae.varCount; i++) {
        if (fnDae.getVarCausality(i) === Causality.Output) {
          if (fnDae.getVarCustomType(i)) return false;
          return fnDae.getVarType(i) === VarType.Real;
        }
      }
    }
    return false;
  }
  if (kind === ExprKind.ArrayCtor) {
    const count = dae.getExprData1(exprId);
    if (count === 0) return true;
    const elem0 = dae.getExprLeft(exprId);
    return isRealExpr(elem0, dae);
  }
  if (kind === ExprKind.Comprehension) {
    const state = getFlatteningState(dae) as EvalFlatteningState;
    const iterCount = dae.getExprRight(exprId);
    const addedVars: string[] = [];
    const addedRealVars: string[] = [];
    for (let i = 0; i < iterCount; i++) {
      const iterNodeId = exprId + 1 + i;
      const iterVarName = dae.interner.resolve(dae.getExprData1(iterNodeId));
      const rangeId = dae.getExprLeft(iterNodeId);
      if (iterVarName && !state.activeLoopVars?.has(iterVarName)) {
        if (!state.activeLoopVars) state.activeLoopVars = new Set<string>();
        state.activeLoopVars.add(iterVarName);
        addedVars.push(iterVarName);
        if (isRealExpr(rangeId, dae)) {
          if (!state.realLoopVars) state.realLoopVars = new Set<string>();
          state.realLoopVars.add(iterVarName);
          addedRealVars.push(iterVarName);
        }
      }
    }
    try {
      return isRealExpr(dae.getExprLeft(exprId), dae);
    } finally {
      for (const v of addedVars) state.activeLoopVars?.delete(v);
      for (const v of addedRealVars) state.realLoopVars?.delete(v);
    }
  }
  return false;
}

/**
 * Infers both the multi-dimensional array shape and the primitive Modelica base
 * type name (`"Real"`, `"Integer"`, `"Boolean"`, `"String"`, `"Enumeration"`, `"Clock"`)
 * of an expression in the DAE arena.
 *
 * Handles array constructors (`fill`, `zeros`, `ones`, `{...}`), binary/unary
 * operations, conditional `if`-expressions, and variable/subscript references.
 *
 * @param dae - Target `DAEBuilder` arena.
 * @param exprId - Arena expression ID to inspect.
 * @returns Object containing `shape` (array of dimension sizes, empty for scalars) and `typeName`.
 */
export function inferArenaExprShapeAndType(dae: DAEBuilder, exprId: number): { shape: number[]; typeName: string } {
  if (exprId < 0) return { shape: [], typeName: "Real" };
  const exprKind = dae.getExprKind(exprId);
  if (exprKind === ExprKind.Call) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    if (fnName === "fill") {
      const argCount = dae.getExprRight(exprId);
      const valArg = dae.getExprLeft(exprId);
      const valInfo = inferArenaExprShapeAndType(dae, valArg);
      const callShape: number[] = [];
      for (let i = 1; i < argCount; i++) {
        const dimArg = dae.getExprLeft(exprId + i);
        const dimVal = evalDaeExpr(dimArg, dae);
        if (typeof dimVal === "number" && dimVal > 0) {
          callShape.push(dimVal);
        } else {
          callShape.push(1);
        }
      }
      return { shape: [...callShape, ...valInfo.shape], typeName: valInfo.typeName };
    }
    if (fnName === "zeros" || fnName === "ones") {
      const argCount = dae.getExprRight(exprId);
      const callShape: number[] = [];
      for (let i = 0; i < argCount; i++) {
        const dimArg = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
        const dimVal = evalDaeExpr(dimArg, dae);
        if (typeof dimVal === "number" && dimVal > 0) {
          callShape.push(dimVal);
        } else {
          callShape.push(1);
        }
      }
      return { shape: callShape, typeName: "Real" };
    }
    const dims = getExprDims(exprId, dae);
    if (dims && dims.length > 0) {
      let vType = VarType.Real;
      if (isRealExpr(exprId, dae)) {
        vType = VarType.Real;
      } else {
        vType = inferArenaExprVarType(dae, exprId) ?? VarType.Real;
      }
      const typeNames: Record<number, string> = {
        [VarType.Real]: "Real",
        [VarType.Integer]: "Integer",
        [VarType.Boolean]: "Boolean",
        [VarType.String]: "String",
      };
      return { shape: dims, typeName: typeNames[vType] ?? "Real" };
    }
  }
  if (exprKind === ExprKind.Binary) {
    const op = dae.getExprData1(exprId);
    const lInfo = inferArenaExprShapeAndType(dae, dae.getExprLeft(exprId));
    const rInfo = inferArenaExprShapeAndType(dae, dae.getExprRight(exprId));
    const shape = lInfo.shape.length > 0 ? lInfo.shape : rInfo.shape;
    if (
      op === BinOp.Eq ||
      op === BinOp.Neq ||
      op === BinOp.Lt ||
      op === BinOp.Lte ||
      op === BinOp.Gt ||
      op === BinOp.Gte ||
      op === BinOp.And ||
      op === BinOp.Or
    ) {
      return { shape, typeName: "Boolean" };
    }
    const typeName = lInfo.typeName === "Real" || rInfo.typeName === "Real" ? "Real" : lInfo.typeName;
    return { shape, typeName };
  }
  if (exprKind === ExprKind.Unary || exprKind === ExprKind.Negate) {
    const subInfo = inferArenaExprShapeAndType(dae, dae.getExprLeft(exprId));
    if (exprKind === ExprKind.Unary && dae.getExprData1(exprId) === UnaryOp.Not) {
      return { shape: subInfo.shape, typeName: "Boolean" };
    }
    return subInfo;
  }
  const shape: number[] = [];
  let curr = exprId;
  while (curr >= 0 && dae.getExprKind(curr) === ExprKind.ArrayCtor) {
    const count = dae.getExprData1(curr);
    shape.push(count);
    curr = count > 0 ? dae.getExprLeft(curr) : -1;
  }
  if (curr >= 0 && dae.getExprKind(curr) === ExprKind.IfElse) {
    const subInfo = inferArenaExprShapeAndType(dae, dae.getExprLeft(curr));
    return { shape: [...shape, ...subInfo.shape], typeName: subInfo.typeName };
  }
  if (curr >= 0 && shape.length > 0) {
    const subDims = getExprDims(curr, dae);
    if (subDims && subDims.length > 0) {
      shape.push(...subDims);
    }
  }
  let vType = VarType.Real;
  if (curr >= 0) {
    const kind = dae.getExprKind(curr);
    if (kind === ExprKind.IntLiteral) {
      vType = VarType.Integer;
    } else if (kind === ExprKind.RealLiteral) {
      vType = VarType.Real;
    } else if (kind === ExprKind.BoolLiteral) {
      vType = VarType.Boolean;
    } else if (kind === ExprKind.StringLiteral) {
      vType = VarType.String;
    } else if (kind === ExprKind.Name) {
      const name = dae.interner.resolve(dae.getExprData1(curr));
      let vIdx = dae.getVarIdxByName(name);
      if (vIdx < 0 && name.includes("[")) {
        vIdx = dae.getVarIdxByName(name.split("[")[0]!);
      }
      if (vIdx < 0) {
        vIdx = dae.getVarIdxByName(`${name}[1]`);
      }
      if (vIdx >= 0) {
        vType = dae.getVarType(vIdx);
      }
    } else if (kind === ExprKind.Subscript) {
      const baseId = dae.getExprData1(curr);
      if (dae.getExprKind(baseId) === ExprKind.Name) {
        const name = dae.interner.resolve(dae.getExprData1(baseId));
        let vIdx = dae.getVarIdxByName(name);
        if (vIdx < 0) vIdx = dae.getVarIdxByName(`${name}[1]`);
        if (vIdx >= 0) vType = dae.getVarType(vIdx);
      }
    } else if (isRealExpr(curr, dae)) {
      vType = VarType.Real;
    } else {
      vType = inferArenaExprVarType(dae, curr) ?? VarType.Real;
    }
  }
  const typeNames: Record<number, string> = {
    [VarType.Real]: "Real",
    [VarType.Integer]: "Integer",
    [VarType.Boolean]: "Boolean",
    [VarType.String]: "String",
    [VarType.Enumeration]: "Enumeration",
    [VarType.Clock]: "Clock",
  };
  const typeName = typeNames[vType] ?? "Real";
  return { shape, typeName };
}

/**
 * Searches an expression subtree (traversing through unary and binary operators)
 * for the first nested `ExprKind.IfElse` conditional expression node.
 *
 * @param dae - Target `DAEBuilder` arena.
 * @param exprId - Root expression ID to search.
 * @returns Arena expression ID of the first `IfElse` node found, or `-1` if none exists.
 */
export function findIfElseExpr(dae: DAEBuilder, exprId: number): number {
  if (exprId < 0) return -1;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.IfElse) return exprId;
  if (kind === ExprKind.Binary) {
    const left = findIfElseExpr(dae, dae.getExprLeft(exprId));
    if (left >= 0) return left;
    return findIfElseExpr(dae, dae.getExprRight(exprId));
  }
  if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    return findIfElseExpr(dae, dae.getExprLeft(exprId));
  }
  return -1;
}

/**
 * Coerces an integer-typed DAE arena expression to a `Real`-typed arena expression,
 * matching OpenModelica's canonical type-promotion output.
 *
 * - `IntLiteral` nodes are converted directly to `RealLiteral` nodes (e.g. `100` -> `100.0`).
 * - Negated `IntLiteral` nodes become negated `RealLiteral` nodes.
 * - `ArrayCtor` and `IfElse` expressions recursively coerce their elements/branches.
 * - `fill(val, ...dims)` coerces its fill value argument in-place.
 * - Array expressions with known dimensions `[d1, d2, ...]` are wrapped in `/*Real[d1, d2, ...]* /(expr)`.
 * - Scalar non-literal expressions are wrapped in `/*Real* /(expr)`.
 *
 * @param exprId - Arena expression ID to coerce.
 * @param dae - Target `DAEBuilder` arena.
 * @returns Coerced `Real`-typed arena expression ID (or `exprId` unchanged if already `Real`).
 */
export function castToRealExpr(exprId: number, dae: DAEBuilder): number {
  if (exprId < 0) return exprId;
  if (isRealExpr(exprId, dae)) return exprId;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) {
    const val = dae.getExprData1(exprId);
    return dae.addRealLiteral(val);
  }
  if (kind === ExprKind.Negate) {
    const operand = dae.getExprLeft(exprId);
    if (dae.getExprKind(operand) === ExprKind.IntLiteral) {
      return dae.addExpression(ExprKind.Negate, 0, dae.addRealLiteral(dae.getExprData1(operand)));
    }
    return dae.addCallExpr("/*Real*/", [exprId]);
  }
  if (kind === ExprKind.ArrayCtor) {
    const count = dae.getExprData1(exprId);
    const elemIds: number[] = [];
    for (let i = 0; i < count; i++) {
      const elemId = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
      elemIds.push(castToRealExpr(elemId, dae));
    }
    return dae.addArrayCtorExpr(elemIds);
  }
  if (kind === ExprKind.IfElse) {
    const cond = dae.getExprData1(exprId);
    const thenExpr = castToRealExpr(dae.getExprLeft(exprId), dae);
    const elseExpr = castToRealExpr(dae.getExprRight(exprId), dae);
    return dae.addExpression(ExprKind.IfElse, cond, thenExpr, elseExpr);
  }
  if (kind === ExprKind.Call) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    if (
      fnName === "/*Real*/" ||
      fnName === "Real" ||
      fnName.startsWith("/*Real[") ||
      fnName === "cat" ||
      fnName === "promote"
    )
      return exprId;
    if (isRealExpr(exprId, dae)) return exprId;
    if (fnName === "fill") {
      const argCount = dae.getExprRight(exprId);
      if (argCount >= 2) {
        const firstArg = dae.getExprLeft(exprId);
        const castFirstArg = castToRealExpr(firstArg, dae);
        const otherArgs: number[] = [];
        for (let i = 1; i < argCount; i++) {
          otherArgs.push(dae.getExprLeft(exprId + i));
        }
        return dae.addCallExpr("fill", [castFirstArg, ...otherArgs]);
      }
    }
    const isIntegerReturningBuiltin =
      fnName === "integer" ||
      fnName === "sign" ||
      fnName === "size" ||
      fnName === "ndims" ||
      fnName === "cardinality" ||
      fnName === "abs" ||
      fnName === "min" ||
      fnName === "max" ||
      fnName === "div" ||
      fnName === "mod" ||
      fnName === "rem" ||
      fnName === "sum" ||
      fnName === "product" ||
      fnName === "noEvent" ||
      fnName === "hold" ||
      fnName === "previous" ||
      fnName === "sample" ||
      fnName === "shiftSample" ||
      fnName === "subSample" ||
      fnName === "superSample" ||
      fnName === "backSample" ||
      fnName === "noClock";
    let isKnownIntegerCall = isIntegerReturningBuiltin;
    if (!isKnownIntegerCall) {
      type DaeFunctionLookup = {
        functions?: Map<string, DAEBuilder>;
        builtinFunctions?: Map<string, DAEBuilder>;
        parentDae?: DaeFunctionLookup;
      };
      const daeLookup = dae as unknown as DaeFunctionLookup;
      const fnDae =
        dae.functions.get(fnName) ??
        daeLookup.builtinFunctions?.get(fnName) ??
        daeLookup.parentDae?.functions?.get(fnName) ??
        daeLookup.parentDae?.builtinFunctions?.get(fnName);
      if (fnDae) {
        for (let i = 0; i < fnDae.varCount; i++) {
          if (fnDae.getVarCausality(i) === Causality.Output) {
            isKnownIntegerCall = fnDae.getVarType(i) === VarType.Integer;
            break;
          }
        }
      }
    }
    if (!isKnownIntegerCall) {
      return exprId;
    }
    const dims = getExprDims(exprId, dae);
    if (dims && dims.length > 0) {
      return dae.addCallExpr(`/*Real[${dims.join(", ")}]*/`, [exprId]);
    }
    return dae.addCallExpr("/*Real*/", [exprId]);
  }
  if (kind === ExprKind.Der) {
    return exprId;
  }
  if (kind === ExprKind.Comprehension) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    if (fnName === "array") {
      const iterCount = dae.getExprRight(exprId);
      const colons = Array(Math.max(1, iterCount)).fill(":").join(", ");
      return dae.addCallExpr(`/*Real[${colons}]*/`, [exprId]);
    }
  }
  if (kind === ExprKind.Binary && dae.getExprData1(exprId) === BinOp.Colon) {
    const l = castToRealExpr(dae.getExprLeft(exprId), dae);
    const r = castToRealExpr(dae.getExprRight(exprId), dae);
    return dae.addBinaryExpr(BinOp.Colon, l, r);
  }
  if (kind === ExprKind.Range) {
    const startId = castToRealExpr(dae.getExprData1(exprId), dae);
    const stepId = dae.getExprLeft(exprId);
    const castStepId = stepId >= 0 && stepId !== 0xffffffff ? castToRealExpr(stepId, dae) : stepId;
    const stopId = castToRealExpr(dae.getExprRight(exprId), dae);
    return dae.addRangeExpr(startId, castStepId, stopId);
  }
  const dims = getExprDims(exprId, dae);
  if (dims && dims.length > 0) {
    return dae.addCallExpr(`/*Real[${dims.join(", ")}]*/`, [exprId]);
  }
  return dae.addCallExpr("/*Real*/", [exprId]);
}

/**
 * Normalizes raw dimension query results from Salsa (`arrayDimensions`) into a
 * concrete array of positive integer dimension lengths, or returns `null` if any
 * dimension is symbolic, unknown, or non-positive.
 *
 * @param rawDims - Raw dimension descriptors returned by `db.query("arrayDimensions", ...)`.
 * @returns Array of positive integer dimension sizes, or `null` if not statically resolved.
 */
function normalizeDims(rawDims: readonly RawDimItem[] | null | undefined): number[] | null {
  if (!rawDims || rawDims.length === 0) return null;
  const res: number[] = [];
  for (const d of rawDims) {
    if (typeof d === "number" && d > 0) res.push(d);
    else if (d && typeof d === "object" && d.kind === "literal" && typeof d.value === "number" && d.value > 0)
      res.push(d.value);
    else if (d && typeof d === "object" && typeof d.value === "number" && d.value > 0) res.push(d.value);
    else return null;
  }
  return res.length > 0 ? res : null;
}

/**
 * Infers the multi-dimensional tensor shape (`[d1, d2, ...]`) of a lowered DAE
 * arena expression, or returns `null` if the expression is scalar or its shape
 * cannot be statically determined.
 *
 * Shape inference handles:
 * - Cached per-expression shapes (`getExprArrayShape`) recorded during lowering.
 * - Variable references (`ExprKind.Name`): checks named array shape registry,
 *   unexpanded DAE variable shape metadata, scalarized array elements (`v[1,2]`),
 *   and Salsa symbol table `arrayDimensions` / enumeration literal counts.
 * - Nested array constructors (`ExprKind.ArrayCtor`): prepends outer element count
 *   to the first element's recursive dimensions.
 * - Array comprehensions (`ExprKind.Comprehension`): evaluates each iterator's range
 *   length (`start:step:stop` or array literal) and concatenates body dimensions.
 * - Conditional expressions (`ExprKind.IfElse`): evaluates static condition or
 *   unifies matching branch dimensions.
 * - Binary operations (`ExprKind.Binary`): applies linear algebra contraction rules
 *   for `*` (matrix-matrix `[m,k]*[k,n] -> [m,n]`, matrix-vector `[m,k]*[k] -> [m]`,
 *   vector-matrix `[k]*[k,n] -> [n]`, inner product `[k]*[k] -> scalar`) and broadcasts
 *   element-wise operators.
 * - Built-in and user function calls (`ExprKind.Call`): resolves shapes for `zeros`,
 *   `ones`, `fill`, `identity`, `diagonal`, `linspace`, `outerProduct`, vectorized
 *   scalar builtins, compiled `fnObj` output shapes, and symbolic output dimension
 *   expressions depending on call-site input arguments (`size(u, 1)`, etc.).
 * - Array subscripting (`ExprKind.Subscript`): drops scalar-indexed axes while
 *   retaining slice dimensions (`:`, `a:b`, vector subscripts) and trailing unindexed axes.
 *
 * @param exprId - Arena expression ID in `dae`.
 * @param dae - Target `DAEBuilder` arena.
 * @param db - Optional Salsa `QueryDB` for symbol-table dimension lookups.
 * @param flattener - Optional flattener instance for scope context.
 * @returns Array of dimension sizes `[d1, d2, ...]`, or `null` if scalar/unknown.
 */
export function getExprDims(
  exprId: number,
  dae: DAEBuilder,
  db?: QueryDB | null,
  flattener?: FlattenerHostLike | null,
): number[] | null {
  if (exprId < 0) return null;
  const state = getFlatteningState(dae) as EvalFlatteningState;
  db = db ?? state.db;
  flattener = flattener ?? state.flattener;
  const activeDb = db;
  const activeFlattener = flattener;
  // Fast path: check if an explicit array shape was already recorded for this arena node
  const storedShape = getExprArrayShape(dae, exprId);
  if (storedShape && storedShape.length > 0) return storedShape;
  const kind = dae.getExprKind(exprId);

  // ── Case 1: Variable or type reference (ExprKind.Name) ──
  if (kind === ExprKind.Name) {
    const vName = dae.interner.resolve(dae.getExprData1(exprId));
    if (vName) {
      const flat = activeFlattener ?? state.flattener;
      const leafVarName = vName.includes(".") ? vName.split(".").pop()! : vName;
      // Active for-loop iterator variables are always scalar
      if (state.activeLoopVars?.has(vName) || state.activeLoopVars?.has(leafVarName)) {
        return null;
      }
      // Avoid self-referential shape recursion when lowering a function variable's own binding
      if (dae.classKind === "function" && flat?.currentBindingCompName === vName) {
        return null;
      }
      // 1a. Check named array shape table populated during component instantiation
      const namedShape = getNamedArrayShape(dae, vName);
      if (namedShape && namedShape.length > 0) return namedShape;
      // 1b. Check unexpanded variable entry in DAEBuilder
      const varIdx = dae.getVarIdxByName(vName);
      if (varIdx >= 0) {
        const shape = dae.getVarShape(varIdx);
        if (shape && shape.length > 0) return shape;
        const shapeExprs = dae.getVarShapeExprs ? dae.getVarShapeExprs(varIdx) : null;
        if (shapeExprs && shapeExprs.length > 0) return shapeExprs;
        if (!dae.hasArrayElements(vName)) return null;
      }

      // 1c. Reconstruct multi-dimensional bounds from scalarized DAE variables `vName[i,j,...]`
      if (dae.hasArrayElements(vName)) {
        if (dae.classKind === "function" && flat?.currentBindingCompName === vName) {
          return null;
        }
        const prefixMatch = `${vName}[`;
        const maxDims: number[] = [];
        for (const v of dae.getArrayElementIndices(vName)) {
          if (!dae.isVarRemoved(v)) {
            const n = dae.getVarName(v);
            if (n.startsWith(prefixMatch) && n.endsWith("]")) {
              const indices = n.slice(prefixMatch.length, -1).split(",").map(Number);
              for (let i = 0; i < indices.length; i++) {
                const idx = indices[i];
                if (idx !== undefined && !isNaN(idx)) {
                  while (maxDims.length <= i) maxDims.push(0);
                  if (idx > maxDims[i]!) maxDims[i] = idx;
                }
              }
            }
          }
        }
        if (maxDims.length > 0 && maxDims.every((d) => d > 0)) return maxDims;
      }
      // 1d. Fallback to Salsa symbol table queries (cached per scope + variable name)
      if (activeDb) {
        const currentScopeId =
          state.currentClassId ?? state.flattener?.currentClassId ?? state.flattener?.currentRootClassId;
        let dimsCache = state._exprDimsByNameCache;
        if (!dimsCache) {
          dimsCache = new Map();
          state._exprDimsByNameCache = dimsCache;
        }
        const cacheKey = `${currentScopeId ?? 0}:${vName}`;
        if (dimsCache.has(cacheKey)) {
          return dimsCache.get(cacheKey)!;
        }
        const computeDbDims = (): number[] | null => {
          const hasDot = vName.includes(".");
          const simpleName = hasDot ? vName.split(".").pop()! : vName;
          const cleanVName = stripArraySubscripts(vName);
          let sym: SymbolEntry | null = null;
          if (currentScopeId) {
            const resolver =
              activeDb.query<SimpleNameResolver | null>("resolveName", currentScopeId) ??
              activeDb.query<SimpleNameResolver | null>("resolveSimpleName", currentScopeId);
            const res = resolver?.(vName) ?? resolver?.(cleanVName) ?? (!hasDot ? resolver?.(simpleName) : null);
            if (res) sym = res;
          }
          if (!sym && hasDot) {
            const rootClsId = state.flattener?.currentRootClassId ?? currentScopeId;
            if (rootClsId) {
              const segs = cleanVName.split(".");
              const tryWalk = (startId: SymbolId, segSlice: string[]): SymbolEntry | null => {
                let clsId: SymbolId | undefined = startId;
                for (let si = 0; si < segSlice.length && clsId !== undefined; si++) {
                  const seg = segSlice[si]!;
                  const els: SymbolId[] = activeDb.query<SymbolId[]>("instantiate", clsId) ?? [];
                  const compId = els.find((eid) => activeDb.symbol(eid)?.name === seg);
                  if (compId === undefined) return null;
                  if (si === segSlice.length - 1) return activeDb.symbol(compId) ?? null;
                  const nextCls = activeDb.query<SymbolId | { id?: SymbolId | null } | null>("classInstance", compId);
                  clsId = typeof nextCls === "number" ? nextCls : (nextCls?.id ?? undefined);
                }
                return null;
              };
              sym = tryWalk(rootClsId, segs);
              if (!sym && currentScopeId && currentScopeId !== rootClsId) {
                sym = tryWalk(currentScopeId, segs);
              }
              if (!sym && segs.length >= 2) {
                sym = tryWalk(rootClsId, segs.slice(1));
              }
            }
          }
          const syms = sym ? [sym] : activeDb.byName(simpleName);
          const parentSeg = hasDot ? cleanVName.slice(0, cleanVName.lastIndexOf(".")).split(".").pop()! : null;
          for (const s of syms) {
            if (s.kind === "Component") {
              if (s !== sym) {
                if (!hasDot) {
                  if (currentScopeId && s.parentId !== currentScopeId && s.parentId !== null) continue;
                } else {
                  const pSym = s.parentId ? activeDb.symbol(s.parentId) : null;
                  if (!pSym || pSym.name !== parentSeg) continue;
                }
              }
              const fullName = activeDb.query<string | null>("symbolFullName", s.id) ?? s.name;
              const matchesScope = !currentScopeId || s === sym || s.parentId === currentScopeId;
              if (s === sym || fullName === vName || (s.name === simpleName && matchesScope)) {
                const rawDims = activeDb.query<RawDimItem[] | null>("arrayDimensions", s.id);
                let dims = normalizeDims(rawDims);
                if (!dims && rawDims && rawDims.length > 0) {
                  const compInstData = activeDb.query<{
                    modification?: { bindingExpression?: { text?: string } | null } | null;
                  } | null>("componentInstance", s.id);
                  const bText = (compInstData?.modification?.bindingExpression?.text ?? "").trim().replace(/^=\s*/, "");
                  if (bText.startsWith("[") && bText.endsWith("]")) {
                    const inner = bText.slice(1, -1).trim();
                    if (inner.length > 0) {
                      let depth = 0;
                      let rowCount = 1;
                      let firstRowEnd = -1;
                      for (let ci = 0; ci < inner.length; ci++) {
                        const ch = inner[ci];
                        if (ch === "(" || ch === "[" || ch === "{") depth++;
                        else if (ch === ")" || ch === "]" || ch === "}") depth--;
                        else if (ch === ";" && depth === 0) {
                          if (firstRowEnd < 0) firstRowEnd = ci;
                          rowCount++;
                        }
                      }
                      const firstRow = (firstRowEnd >= 0 ? inner.slice(0, firstRowEnd) : inner).trim();
                      let colCount = 1;
                      let cDepth = 0;
                      for (let ci = 0; ci < firstRow.length; ci++) {
                        const ch = firstRow[ci];
                        if (ch === "(" || ch === "[" || ch === "{") cDepth++;
                        else if (ch === ")" || ch === "]" || ch === "}") cDepth--;
                        else if (ch === "," && cDepth === 0) colCount++;
                      }
                      if (rawDims.length === 2) dims = [rowCount, colCount];
                      else if (rawDims.length === 1) dims = [rowCount > 1 ? rowCount : colCount];
                    }
                  } else if (bText.startsWith("{") && bText.endsWith("}")) {
                    let depth = 0;
                    let elemCount = 0;
                    let hasNonWs = false;
                    const inner = bText.slice(1, -1);
                    for (let ci = 0; ci < inner.length; ci++) {
                      const ch = inner[ci]!;
                      if (ch === "(" || ch === "[" || ch === "{") depth++;
                      else if (ch === ")" || ch === "]" || ch === "}") depth--;
                      else if (ch === "," && depth === 0) {
                        elemCount++;
                        hasNonWs = false;
                      } else if (!/\s/.test(ch)) {
                        hasNonWs = true;
                      }
                    }
                    if (hasNonWs) elemCount++;
                    if (elemCount > 0 && rawDims.length === 1) dims = [elemCount];
                  }
                }
                if (!dims) {
                  // Also check if the component's type alias itself carries array dimensions
                  const typeSpec = activeDb.query<string | null>("typeSpecifier", s.id);
                  if (typeSpec) {
                    const typeMatches = activeDb.byName(typeSpec.includes(".") ? typeSpec.split(".").pop()! : typeSpec);
                    for (const tm of typeMatches) {
                      if (tm.kind === "Class") {
                        const rawTDims = activeDb.query<RawDimItem[] | null>("arrayDimensions", tm.id);
                        const tDims = normalizeDims(rawTDims);
                        if (tDims) {
                          dims = tDims;
                          break;
                        }
                      }
                    }
                  }
                }
                if (dims) {
                  const bracketIdx = vName.indexOf("[");
                  const lastDotBeforeBracket =
                    bracketIdx >= 0 ? vName.lastIndexOf(".", bracketIdx) : vName.lastIndexOf(".");
                  const lastSeg = lastDotBeforeBracket >= 0 ? vName.slice(lastDotBeforeBracket + 1) : vName;
                  const subMatches = extractBracketSubscripts(lastSeg);
                  if (subMatches.length > 0) {
                    const remaining: number[] = [];
                    let dIdx = 0;
                    for (const subContent of subMatches) {
                      const indices = subContent.split(",").map((idx: string) => idx.trim());
                      for (const idx of indices) {
                        if (idx === ":") {
                          if (dIdx < dims.length) remaining.push(dims[dIdx]!);
                        }
                        dIdx++;
                      }
                    }
                    for (let i = dIdx; i < dims.length; i++) {
                      remaining.push(dims[i]!);
                    }
                    return remaining.length > 0 ? remaining : null;
                  }
                  return dims;
                }
              }
            } else if (s.kind === "Class" || (s.metadata as SymbolMetaLike | undefined)?.classKind === "type") {
              // Enumeration type names used as range bounds (e.g. `size(EnumType)`) have 1D length = literal count
              if (hasDot && s !== sym) {
                const pSym = s.parentId ? activeDb.symbol(s.parentId) : null;
                if (!pSym || pSym.name !== parentSeg) continue;
              }
              const literals = getSymbolEnumLiterals(activeDb, s);
              if (literals && literals.length > 0) {
                return [literals.length];
              }
            }
          }
          return null;
        };
        const resDims = computeDbDims();
        dimsCache.set(cacheKey, resDims);
        if (resDims) return resDims;
      }
    }
    return null;
  }

  // ── Case 2: Array constructor `{e1, e2, ...}` (ExprKind.ArrayCtor) ──
  // Outer dimension is the element count; inner dimensions are inferred from the first element.
  if (kind === ExprKind.ArrayCtor) {
    const count = dae.getExprData1(exprId);
    if (count === 0) return [0];
    const firstElem = dae.getExprLeft(exprId);
    const subDims = getExprDims(firstElem, dae, db, flattener);
    return subDims ? [count, ...subDims] : [count];
  }

  // ── Case 3: Array comprehension `{body for i in r1, j in r2}` (ExprKind.Comprehension) ──
  // Each iterator range contributes one leading axis, followed by any dimensions of `body`.
  if (kind === ExprKind.Comprehension) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    if (fnName === "array") {
      const bodyId = dae.getExprLeft(exprId);
      const iterCount = dae.getExprRight(exprId);
      const dims: number[] = [];
      for (let i = 1; i <= iterCount; i++) {
        const rangeId = dae.getExprLeft(exprId + i);
        const rKind = dae.getExprKind(rangeId);
        if (rKind === ExprKind.Range) {
          const rStart = evalDaeExpr(dae.getExprData1(rangeId), dae);
          const stepId = dae.getExprLeft(rangeId);
          const rEnd = evalDaeExpr(dae.getExprRight(rangeId), dae);
          const rStep = stepId !== -1 && stepId !== 0xffffffff ? (evalDaeExpr(stepId, dae) ?? 1) : 1;
          if (typeof rStart === "number" && typeof rEnd === "number" && typeof rStep === "number" && rStep !== 0) {
            dims.push(Math.max(0, Math.floor((rEnd - rStart) / rStep + 1e-9) + 1));
          } else {
            return null;
          }
        } else if (rKind === ExprKind.ArrayCtor) {
          dims.push(dae.getExprData1(rangeId));
        } else {
          return null;
        }
      }
      const subDims = getExprDims(bodyId, dae, db, flattener);
      return subDims ? [...dims, ...subDims] : dims;
    }
  }

  // ── Case 4: Conditional expression `if cond then a else b` (ExprKind.IfElse) ──
  // If `cond` evaluates statically, take the active branch's shape; otherwise verify both branches agree.
  if (kind === ExprKind.IfElse) {
    const condVal = evalDaeExpr(dae.getExprData1(exprId), dae);
    if (condVal === true) {
      return getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
    }
    if (condVal === false) {
      return getExprDims(dae.getExprRight(exprId), dae, db, flattener);
    }
    const thenDims = getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
    const elseDims = getExprDims(dae.getExprRight(exprId), dae, db, flattener);
    if (thenDims && elseDims) {
      if (thenDims.length !== elseDims.length) return null;
      for (let i = 0; i < thenDims.length; i++) {
        if (thenDims[i] !== elseDims[i]) return null;
      }
      return thenDims;
    }
    return thenDims ?? elseDims;
  }

  // ── Case 5: Binary operators (ExprKind.Binary) ──
  // Standard multiplication (`BinOp.Mul`) performs tensor contraction on 1D/2D operands:
  //   - [m, k] * [k, n] -> [m, n] (matrix-matrix product)
  //   - [m, k] * [k]    -> [m]    (matrix-vector product)
  //   - [k]    * [k, n] -> [n]    (vector-matrix product)
  //   - [k]    * [k]    -> null   (dot product -> scalar)
  // All other binary operators preserve the non-scalar operand shape.
  if (kind === ExprKind.Range) {
    const rStart = evalDaeExpr(dae.getExprData1(exprId), dae);
    const stepId = dae.getExprLeft(exprId);
    const rEnd = evalDaeExpr(dae.getExprRight(exprId), dae);
    const rStep = stepId !== -1 && stepId !== 0xffffffff ? (evalDaeExpr(stepId, dae) ?? 1) : 1;
    if (typeof rStart === "number" && typeof rEnd === "number" && typeof rStep === "number" && rStep !== 0) {
      return [Math.max(0, Math.floor((rEnd - rStart) / rStep + 1e-9) + 1)];
    }
    return [-1];
  }
  if (kind === ExprKind.Binary) {
    const op = dae.getExprData1(exprId);
    if (op === BinOp.Colon) {
      const rStart = evalDaeExpr(dae.getExprLeft(exprId), dae);
      const rEnd = evalDaeExpr(dae.getExprRight(exprId), dae);
      if (typeof rStart === "number" && typeof rEnd === "number") {
        return [Math.max(0, Math.floor(rEnd - rStart + 1e-9) + 1)];
      }
      return [-1];
    }
    const lDims = getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
    const rDims = getExprDims(dae.getExprRight(exprId), dae, db, flattener);
    if (op === BinOp.Mul) {
      if (lDims && rDims) {
        if (lDims.length === 2 && rDims.length === 2) return [lDims[0]!, rDims[1]!];
        if (lDims.length === 2 && rDims.length === 1) return [lDims[0]!];
        if (lDims.length === 1 && rDims.length === 2) return [rDims[1]!];
        if (lDims.length === 1 && rDims.length === 1) return null; // scalar product
      }
    }
    return lDims ?? rDims;
  }

  // ── Case 6: Unary / Negation / Der / Pre operators ──
  if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    return getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
  }
  if (kind === ExprKind.Der || kind === ExprKind.Pre) {
    return getExprDims(dae.getExprData1(exprId), dae, db, flattener);
  }

  // ── Case 7: Function calls and built-in array constructors (ExprKind.Call) ──
  if (kind === ExprKind.Call) {
    const fnName = dae.interner.resolve(dae.getExprData1(exprId));
    // `zeros(d1, d2, ...)`, `ones(d1, d2, ...)`, and `fill(val, d1, d2, ...)`
    if (fnName === "zeros" || fnName === "ones" || fnName === "fill") {
      const argCount = dae.getExprRight(exprId);
      const startIdx = fnName === "fill" ? 1 : 0;
      const dims: number[] = [];
      for (let i = startIdx; i < argCount; i++) {
        const aId = dae.getExprLeft(exprId + i);
        const val = evalDaeExpr(aId, dae);
        if (typeof val === "number") dims.push(val);
        else dims.push(-1);
      }
      return dims.length > 0 ? dims : null;
    }
    // `identity(n)` -> [n, n]
    if (fnName === "identity") {
      const aId = dae.getExprLeft(exprId);
      const val = evalDaeExpr(aId, dae);
      if (typeof val === "number") return [val, val];
      return null;
    }
    // `diagonal(v)` where `v` has shape [n] -> [n, n]
    if (fnName === "diagonal") {
      const aId = dae.getExprLeft(exprId);
      const subDims = getExprDims(aId, dae, db, flattener);
      if (subDims && subDims.length === 1) return [subDims[0]!, subDims[0]!];
      return null;
    }
    // `linspace(x1, x2, n)` -> [n]
    if (fnName === "linspace") {
      const argCount = dae.getExprRight(exprId);
      if (argCount >= 3) {
        const nId = dae.getExprLeft(exprId + 2);
        const nVal = evalDaeExpr(nId, dae);
        if (typeof nVal === "number") return [nVal];
      }
      return [100];
    }
    // Synthetic Real array cast wrapper `/*Real[d1, d2]*/(expr)`
    if (fnName.startsWith("/*Real[") && fnName.endsWith("]*/")) {
      const inner = fnName.slice(7, -3);
      const dims = inner.split(",").map((s) => Number(s.trim()));
      if (dims.every((d) => !isNaN(d) && d >= 0)) return dims;
    }
    // `outerProduct(v1, v2)` where v1 is [m] and v2 is [n] -> [m, n]
    if (fnName === "outerProduct" && dae.getExprRight(exprId) >= 2) {
      const d1 = getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
      const d2 = getExprDims(dae.getExprLeft(exprId + 1), dae, db, flattener);
      if (d1 && d1.length === 1 && d2 && d2.length === 1) {
        return [d1[0]!, d2[0]!];
      }
      return null;
    }
    if (
      (fnName === "Connections.uniqueRootIndices" || fnName === "uniqueRootIndices") &&
      dae.getExprRight(exprId) >= 2
    ) {
      return getExprDims(dae.getExprLeft(exprId + 1), dae, db, flattener);
    }
    const cleanCallFn = fnName.includes(".") ? fnName.slice(fnName.lastIndexOf(".") + 1) : fnName;
    // `promote(A, n)` pads shape of A with trailing 1s to rank n
    if ((fnName === "promote" || cleanCallFn === "promote") && dae.getExprRight(exprId) >= 2) {
      const aId = dae.getExprLeft(exprId);
      const nId = dae.getExprLeft(exprId + 1);
      const nVal = evalDaeExpr(nId, dae);
      if (typeof nVal === "number" && Number.isInteger(nVal) && nVal >= 1) {
        const subDims = getExprDims(aId, dae, db, flattener) ?? [];
        const res = [...subDims];
        while (res.length < nVal) res.push(1);
        return res;
      }
      return null;
    }
    // `cat(k, A1, A2, ...)` concatenates arrays along 1-based dimension `k`
    if ((fnName === "cat" || cleanCallFn === "cat") && dae.getExprRight(exprId) >= 2) {
      const argCount = dae.getExprRight(exprId);
      const kId = dae.getExprLeft(exprId);
      const kVal = evalDaeExpr(kId, dae);
      if (typeof kVal === "number" && Number.isInteger(kVal) && kVal >= 1) {
        const argDimsList: (number[] | null)[] = [];
        let maxRank = kVal;
        for (let ai = 1; ai < argCount; ai++) {
          const d = getExprDims(dae.getExprLeft(exprId + ai), dae, db, flattener);
          argDimsList.push(d);
          if (d && d.length > maxRank) maxRank = d.length;
        }
        const res = new Array<number>(maxRank).fill(-1);
        let sumAxis = 0;
        let allAxisKnown = true;
        for (const d of argDimsList) {
          if (!d) {
            allAxisKnown = false;
            continue;
          }
          const axisSize = kVal - 1 < d.length ? d[kVal - 1]! : 1;
          if (axisSize < 0) {
            allAxisKnown = false;
          } else {
            sumAxis += axisSize;
          }
          for (let r = 0; r < d.length; r++) {
            if (r !== kVal - 1 && res[r] === -1 && d[r]! >= 0) {
              res[r] = d[r]!;
            }
          }
        }
        res[kVal - 1] = allAxisKnown ? sumAxis : -1;
        return res;
      }
      return null;
    }
    // `cat(k, A1, A2, ...)` sums dimension k (1-indexed) across concatenated array arguments
    if ((fnName === "cat" || cleanCallFn === "cat") && dae.getExprRight(exprId) >= 2) {
      const argCount = dae.getExprRight(exprId);
      const kVal = evalDaeExpr(dae.getExprLeft(exprId), dae);
      const firstDims = getExprDims(dae.getExprLeft(exprId + 1), dae, db, flattener);
      if (
        firstDims &&
        firstDims.length > 0 &&
        typeof kVal === "number" &&
        Number.isInteger(kVal) &&
        kVal >= 1 &&
        kVal <= firstDims.length
      ) {
        const res = [...firstDims];
        let sumDim = firstDims[kVal - 1]!;
        for (let i = 2; i < argCount; i++) {
          const di = getExprDims(dae.getExprLeft(exprId + i), dae, db, flattener);
          if (!di || di.length !== firstDims.length) return null;
          sumDim += di[kVal - 1]!;
        }
        res[kVal - 1] = sumDim;
        return res;
      }
      return null;
    }
    // `transpose(A)` swaps the first two dimensions of A
    if ((fnName === "transpose" || cleanCallFn === "transpose") && dae.getExprRight(exprId) >= 1) {
      const subDims = getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
      if (subDims && subDims.length >= 2) {
        return [subDims[1]!, subDims[0]!, ...subDims.slice(2)];
      }
      return null;
    }
    // `symmetric(A)` preserves the shape of A
    if ((fnName === "symmetric" || cleanCallFn === "symmetric") && dae.getExprRight(exprId) >= 1) {
      return getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
    }
    if (fnName === "smooth" && dae.getExprRight(exprId) >= 2) {
      return getExprDims(dae.getExprLeft(exprId + 1), dae, db, flattener);
    }
    if (fnName === "homotopy") {
      const d0 = getExprDims(dae.getExprLeft(exprId), dae, db, flattener);
      if (d0) return d0;
      if (dae.getExprRight(exprId) >= 2) {
        return getExprDims(dae.getExprLeft(exprId + 1), dae, db, flattener);
      }
      return null;
    }
    // Clocked sampling operators and vectorizable mathematical builtins preserve first argument's shape
    if (
      fnName === "superSample" ||
      fnName === "subSample" ||
      fnName === "shiftSample" ||
      fnName === "backSample" ||
      fnName === "previous" ||
      fnName === "sample" ||
      fnName === "hold" ||
      fnName === "semiLinear" ||
      fnName === "noEvent" ||
      fnName === "inStream" ||
      fnName === "actualStream" ||
      SCALAR_VECTORIZABLE_FUNCTIONS.has(fnName)
    ) {
      const aId = dae.getExprLeft(exprId);
      return getExprDims(aId, dae, db, flattener);
    }
    // User-defined function already compiled into `dae.functions` or indexed in Salsa `db`:
    // cache static output shapes (including scalar `null`) to avoid rescanning huge parameter records.
    const fnObj =
      dae.getFunction?.(fnName) ??
      (flattener?.currentPrefix ? dae.getFunction?.(`${flattener.currentPrefix}.${fnName}`) : undefined);
    let callStaticCache = state._callStaticDimsCache;
    if (!callStaticCache) {
      callStaticCache = new Map();
      state._callStaticDimsCache = callStaticCache;
    }
    const callCacheKey = `${fnObj ? "1" : "0"}:${db ? "1" : "0"}:${fnName}`;
    const cachedStatic = callStaticCache.get(callCacheKey);
    if (cachedStatic !== undefined && cachedStatic !== "DYNAMIC") {
      return cachedStatic;
    }
    let isDynamicCallDims = false;
    const resolveUserCallDims = (): number[] | null => {
      if (fnObj) {
        const fnState = getFlatteningState(fnObj);
        const inputNames: string[] = [];
        for (let vi = 0; vi < fnObj.varCount; vi++) {
          if (!fnObj.isVarRemoved(vi) && fnObj.getVarCausality(vi) === Causality.Input) {
            inputNames.push(fnObj.getVarName(vi));
          }
        }
        const callArgCount = dae.getExprRight(exprId);
        const scalarOutputCounts = new Map<string, number[]>();
        for (let vi = 0; vi < fnObj.varCount; vi++) {
          if (fnObj.getVarCausality(vi) === Causality.Output) {
            const vName = fnObj.getVarName(vi);
            const explicitShape = fnObj.getVarShape(vi);
            const shapeExprs = fnObj.getVarShapeExprs?.(vi);
            if (shapeExprs && shapeExprs.length > 0) {
              isDynamicCallDims = true;
              let hasInputDep = false;
              const callSiteShape: number[] = [];
              for (let dIdx = 0; dIdx < shapeExprs.length; dIdx++) {
                const seId = shapeExprs[dIdx]!;
                if (seId >= 0 && fnObj.getExprKind(seId) === ExprKind.Name) {
                  const seName = fnObj.interner.resolve(fnObj.getExprData1(seId)) ?? "";
                  const inpIdx = inputNames.indexOf(seName);
                  if (inpIdx >= 0 && inpIdx < callArgCount) {
                    hasInputDep = true;
                    const argExprId = inpIdx === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + inpIdx);
                    const evalVal = evalDaeExpr(argExprId, dae);
                    callSiteShape.push(typeof evalVal === "number" && evalVal > 0 ? Math.round(evalVal) : -1);
                    continue;
                  }
                }
                callSiteShape.push(explicitShape?.[dIdx] ?? -1);
              }
              if (hasInputDep) {
                return callSiteShape;
              }
            }
            const outShape =
              explicitShape && explicitShape.length > 0 && explicitShape.every((d) => d > 0)
                ? explicitShape
                : (fnState.deducedOutputShapes?.get(vName) ?? explicitShape);
            if (outShape && outShape.length > 0 && outShape.every((d) => d > 0)) return outShape;
            const parsed = parseTrailingNumericSubscripts(vName);
            if (parsed) {
              const { base, indices } = parsed;
              const prev = scalarOutputCounts.get(base) ?? indices.map(() => 0);
              for (let k = 0; k < indices.length; k++) {
                if (indices[k]! > (prev[k] ?? 0)) prev[k] = indices[k]!;
              }
              scalarOutputCounts.set(base, prev);
            }
          }
        }
        for (const dims of scalarOutputCounts.values()) {
          if (dims.length > 0 && dims.every((d) => d > 0)) return dims;
        }
      }
      // Fallback to Salsa symbol table for user-defined functions with symbolic output dimensions
      // (e.g. `output Real y[size(u, 1), n]` evaluated by substituting actual call-site argument shapes/values)
      if (db) {
        const cleanFnName = fnName.includes(".") ? fnName.split(".").pop()! : fnName;
        let fnSyms = db.byName(cleanFnName).filter((s) => s.kind === "Function" || s.kind === "Class");
        if (fnName.includes(".") && fnSyms.length > 1) {
          const normTarget = stripLeadingDot(fnName);
          const qualifiedMatches = fnSyms.filter((s) => {
            const fqn = String(db.query<string | null>("symbolFullName", s.id) ?? s.name);
            return fqn === normTarget || fqn.endsWith(`.${normTarget}`) || normTarget.endsWith(`.${fqn}`);
          });
          if (qualifiedMatches.length > 0) {
            fnSyms = qualifiedMatches;
          }
        }
        for (const fnSym of fnSyms) {
          const children = db.childrenOf(fnSym.id) || [];
          for (const c of children) {
            if (c.kind === "Component" && db.query<string | null>("causality", c.id) === "output") {
              const rawDims = db.query<RawDimItem[] | null>("arrayDimensions", c.id);
              const dims = normalizeDims(rawDims);
              if (dims) {
                return dims;
              }
              if (rawDims && Array.isArray(rawDims) && rawDims.length > 0) {
                isDynamicCallDims = true;
                const inputs = children.filter(
                  (ch) => ch.kind === "Component" && db.query<string | null>("causality", ch.id) === "input",
                );
                const resolved: number[] = [];
                let allResolved = true;
                for (const rd of rawDims) {
                  const norm = normalizeDims([rd]);
                  if (norm && norm[0]! > 0) {
                    resolved.push(norm[0]!);
                    continue;
                  }
                  const rdObj = rd && typeof rd === "object" ? rd : null;
                  const dimText = rdObj?.text?.trim();
                  if (dimText) {
                    const inputIdx = inputs.findIndex((inp) => inp.name === dimText);
                    if (inputIdx >= 0) {
                      const argExprId = inputIdx === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + inputIdx);
                      const evalVal = evalDaeExpr(argExprId, dae);
                      if (typeof evalVal === "number" && evalVal > 0) {
                        resolved.push(Math.round(evalVal));
                        continue;
                      }
                    }
                    const argDimCache = new Map<number, number[] | null>();
                    const argValCache = new Map<number, number | null>();
                    const getArgExprId = (iIdx: number): number =>
                      iIdx === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + iIdx);
                    const getArgVal = (iIdx: number): number | null => {
                      if (argValCache.has(iIdx)) return argValCache.get(iIdx)!;
                      const ev = evalDaeExpr(getArgExprId(iIdx), dae);
                      const num = typeof ev === "number" ? ev : typeof ev === "boolean" ? (ev ? 1 : 0) : null;
                      argValCache.set(iIdx, num);
                      return num;
                    };
                    const getArgDims = (iIdx: number): number[] | null => {
                      if (argDimCache.has(iIdx)) return argDimCache.get(iIdx)!;
                      const dimsVal = getExprDims(getArgExprId(iIdx), dae, db, flattener);
                      argDimCache.set(iIdx, dimsVal);
                      return dimsVal;
                    };
                    const evalOutputDimNode = (node: SyntaxNode | null | undefined): number | null => {
                      if (!node) return null;
                      if (node.childCount === 3 && node.child(0)?.text === "(" && node.child(2)?.text === ")") {
                        return evalOutputDimNode(node.child(1));
                      }
                      if (
                        node.childCount === 1 &&
                        node.type !== "component_reference" &&
                        node.type !== "identifier" &&
                        node.type !== "unsigned_integer" &&
                        node.type !== "unsigned_real" &&
                        node.type !== "unsigned_number"
                      ) {
                        return evalOutputDimNode(node.child(0));
                      }
                      const nText = node.text?.trim() ?? "";
                      if (nText === "true") return 1;
                      if (nText === "false") return 0;
                      if (
                        node.type === "unsigned_integer" ||
                        node.type === "unsigned_real" ||
                        node.type === "unsigned_number"
                      ) {
                        const num = Number(nText);
                        return isNaN(num) ? null : num;
                      }
                      if (node.type === "expression" && node.child(0)?.text === "if") {
                        const cond0 = evalOutputDimNode(node.child(1));
                        if (cond0 === null) return null;
                        if (cond0 !== 0) return evalOutputDimNode(node.child(3));
                        let idx = 4;
                        while (idx + 3 < node.childCount && node.child(idx)?.text === "elseif") {
                          const condK = evalOutputDimNode(node.child(idx + 1));
                          if (condK === null) return null;
                          if (condK !== 0) return evalOutputDimNode(node.child(idx + 3));
                          idx += 4;
                        }
                        if (idx + 1 < node.childCount && node.child(idx)?.text === "else") {
                          return evalOutputDimNode(node.child(idx + 1));
                        }
                        return null;
                      }
                      if (
                        node.type === "primary" &&
                        node.childCount === 2 &&
                        node.child(1)?.type === "function_call_args"
                      ) {
                        const callee = node.child(0)?.text?.trim();
                        const callArgs = extractFunctionCallArgExprNodesCst(node);
                        if (callee === "size") {
                          const arrName = unwrapParenExprCst(callArgs[0])?.text?.trim();
                          const dimIdx = callArgs[1] ? evalOutputDimNode(callArgs[1]) : 1;
                          if (arrName && dimIdx !== null && dimIdx >= 1) {
                            const iIdx = inputs.findIndex((inp) => inp.name === arrName);
                            if (iIdx >= 0) {
                              const argDims = getArgDims(iIdx);
                              if (argDims && dimIdx <= argDims.length && argDims[dimIdx - 1]! > 0) {
                                return argDims[dimIdx - 1]!;
                              }
                            }
                          }
                          return evaluateCSTNumber(node, undefined, c.parentId ?? fnSym.id, db, dae);
                        }
                        if ((callee === "min" || callee === "max") && callArgs.length > 0) {
                          const vals: number[] = [];
                          for (const ca of callArgs) {
                            const v = evalOutputDimNode(ca);
                            if (v === null) {
                              vals.length = 0;
                              break;
                            }
                            vals.push(v);
                          }
                          if (vals.length === callArgs.length) {
                            return callee === "min" ? Math.min(...vals) : Math.max(...vals);
                          }
                        }
                        if (callee === "integer" && callArgs[0]) {
                          return evalOutputDimNode(callArgs[0]);
                        }
                        return evaluateCSTNumber(node, undefined, c.parentId ?? fnSym.id, db, dae);
                      }
                      if (node.type === "expression" && node.childCount === 2) {
                        const op = stripOuterDoubleQuotes(node.child(0)?.text?.trim() ?? "");
                        const v = evalOutputDimNode(node.child(1));
                        if (v !== null) {
                          if (op === "+") return v;
                          if (op === "-") return -v;
                          if (op === "not") return v === 0 ? 1 : 0;
                        }
                      }
                      if (node.type === "expression" && node.childCount === 3) {
                        const op = stripOuterDoubleQuotes(node.child(1)?.text?.trim() ?? "");
                        const l = evalOutputDimNode(node.child(0));
                        const r = evalOutputDimNode(node.child(2));
                        if (l !== null && r !== null) {
                          const res = evalBinaryNumericOp(op, l, r, false);
                          if (res !== null) return res;
                        }
                      }
                      if (node.type === "component_reference" || node.type === "identifier") {
                        const iIdx = inputs.findIndex((inp) => inp.name === nText);
                        if (iIdx >= 0) {
                          const v = getArgVal(iIdx);
                          if (v !== null) return v;
                        }
                      }
                      return evaluateCSTNumber(node, undefined, c.parentId ?? fnSym.id, db, dae);
                    };
                    const dimCst =
                      (rdObj?.cstBytes
                        ? (db.cstNodeRange(rdObj.cstBytes[0], rdObj.cstBytes[1], c) as SyntaxNode | null)
                        : null) ?? parseStandaloneExpressionCst(dimText);
                    const evalDim = dimCst
                      ? evalOutputDimNode(dimCst)
                      : evaluateCSTNumber(dimText, undefined, c.parentId ?? fnSym.id, db, dae);
                    if (typeof evalDim === "number" && evalDim > 0) {
                      resolved.push(Math.round(evalDim));
                      continue;
                    }
                  }
                  allResolved = false;
                  break;
                }
                if (allResolved && resolved.length === rawDims.length) {
                  return resolved;
                }
              } else if (!fnObj?.description?.includes("record constructor") && fnName.includes("ComplexMath.")) {
                isDynamicCallDims = true;
                const inputs = children.filter(
                  (ch) => ch.kind === "Component" && db.query<string | null>("causality", ch.id) === "input",
                );
                const hasArrayDimInHierarchy = (symId: number): boolean => {
                  let curId: number | null = symId;
                  for (let hop = 0; hop < 8 && curId !== null; hop++) {
                    const dims = db.query<RawDimItem[] | null>("arrayDimensions", curId);
                    if (dims && dims.length > 0) return true;
                    const baseSym: { id: number } | null = db.query<{ id: number } | null>("resolvedBaseClass", curId);
                    curId = baseSym ? baseSym.id : null;
                  }
                  return false;
                };
                const callArgCount = dae.getExprRight(exprId);
                const maxCheck = Math.min(callArgCount, inputs.length);
                for (let ai = 0; ai < maxCheck; ai++) {
                  if (!hasArrayDimInHierarchy(inputs[ai]!.id)) {
                    const argId = ai === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + ai);
                    const argDims = getExprDims(argId, dae, db, flattener);
                    if (argDims && argDims.length > 0) return argDims;
                    if (argId >= 0 && dae.getExprKind(argId) === ExprKind.Comprehension) {
                      const iterCnt = dae.getExprRight(argId);
                      return Array<number>(iterCnt > 0 ? iterCnt : 1).fill(-1);
                    }
                  }
                }
              }
            }
          }
        }
      }
      return null;
    };
    const resolvedCallDims = resolveUserCallDims();
    callStaticCache.set(callCacheKey, isDynamicCallDims ? "DYNAMIC" : resolvedCallDims);
    if (resolvedCallDims) return resolvedCallDims;
  }

  // ── Case 8: Subscripted expression `base[s1, s2, ...]` (ExprKind.Subscript) ──
  // Scalar subscripts collapse their corresponding axis, whereas full-slice `:`,
  // array index vectors `{i1, i2}`, and ranges `start:step:stop` preserve an axis
  // with the slice's length, followed by any trailing unindexed dimensions of `base`.
  if (kind === ExprKind.Subscript) {
    const baseId = dae.getExprData1(exprId);
    const subCount = dae.getExprRight(exprId);
    if (subCount === 1 && dae.getExprKind(baseId) === ExprKind.Call) {
      const fnName = dae.interner.resolve(dae.getExprData1(baseId));
      const fnObj =
        dae.getFunction?.(fnName) ??
        (flattener?.currentPrefix ? dae.getFunction?.(`${flattener.currentPrefix}.${fnName}`) : undefined);
      let outCount = 0;
      if (fnObj) {
        for (let vi = 0; vi < fnObj.varCount; vi++) {
          if (fnObj.getVarCausality(vi) === Causality.Output) outCount++;
        }
      } else if (db && fnName) {
        const cleanFnName = fnName.includes(".") ? fnName.split(".").pop()! : fnName;
        const fnSym = db.byName(cleanFnName).find((s) => s.kind === "Function" || s.kind === "Class");
        if (fnSym) {
          outCount = (db.childrenOf(fnSym.id) || []).filter(
            (c) => c.kind === "Component" && db.query<string | null>("causality", c.id) === "output",
          ).length;
        }
      }
      if (outCount > 1) {
        return getExprDims(baseId, dae, db, flattener);
      }
    }
    const baseDims = getExprDims(baseId, dae, db, flattener);
    if (baseDims) {
      const remainingDims: number[] = [];
      for (let i = 0; i < subCount; i++) {
        const subExpr = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
        const subKind = dae.getExprKind(subExpr);
        if (
          subKind === ExprKind.Colon ||
          (subKind === ExprKind.Name && dae.interner.resolve(dae.getExprData1(subExpr)) === ":")
        ) {
          if (i < baseDims.length) remainingDims.push(baseDims[i]!);
        } else if (subKind === ExprKind.ArrayCtor) {
          remainingDims.push(dae.getExprData1(subExpr));
        } else if (subKind === ExprKind.Range) {
          const startId = dae.getExprData1(subExpr);
          const stepId = dae.getExprLeft(subExpr);
          const stopId = dae.getExprRight(subExpr);
          let rStart = evalDaeExpr(startId, dae);
          let rEnd = evalDaeExpr(stopId, dae);
          const rStep = stepId !== -1 && stepId !== 0xffffffff ? (evalDaeExpr(stepId, dae) ?? 1) : 1;
          let dummyUsed = false;
          if (typeof rStart !== "number" || typeof rEnd !== "number") {
            dummyUsed = true;
            const evalWithDummy = (id: number, dummy: number): number | null => {
              if (id < 0) return null;
              const v = evalDaeExpr(id, dae);
              if (typeof v === "number") return v;
              const k = dae.getExprKind(id);
              if (k === ExprKind.Name) return dummy;
              if (k === ExprKind.Negate || (k === ExprKind.Unary && dae.getExprData1(id) === UnaryOp.Negate)) {
                const sub = evalWithDummy(dae.getExprLeft(id), dummy);
                return sub !== null ? -sub : null;
              }
              if (k === ExprKind.Binary) {
                const l = evalWithDummy(dae.getExprLeft(id), dummy);
                const r = evalWithDummy(dae.getExprRight(id), dummy);
                if (l === null || r === null) return null;
                const op = dae.getExprData1(id);
                if (op === BinOp.Add) return l + r;
                if (op === BinOp.Sub) return l - r;
                if (op === BinOp.Mul) return l * r;
                if (op === BinOp.Div && r !== 0) return l / r;
              }
              return null;
            };
            const s1 = typeof rStart === "number" ? rStart : evalWithDummy(startId, 1);
            const e1 = typeof rEnd === "number" ? rEnd : evalWithDummy(stopId, 1);
            const s10 = typeof rStart === "number" ? rStart : evalWithDummy(startId, 10);
            const e10 = typeof rEnd === "number" ? rEnd : evalWithDummy(stopId, 10);
            if (
              typeof s1 === "number" &&
              typeof e1 === "number" &&
              typeof s10 === "number" &&
              typeof e10 === "number"
            ) {
              const len1 = Math.max(0, Math.floor((e1 - s1) / (typeof rStep === "number" ? rStep : 1) + 1e-9) + 1);
              const len10 = Math.max(0, Math.floor((e10 - s10) / (typeof rStep === "number" ? rStep : 1) + 1e-9) + 1);
              if (len1 > 0 && len1 === len10) {
                rStart = s1;
                rEnd = e1;
              }
            }
          }
          if (typeof rStart === "number" && typeof rEnd === "number" && typeof rStep === "number" && rStep !== 0) {
            remainingDims.push(Math.max(0, Math.floor((rEnd - rStart) / rStep + 1e-9) + 1));
          } else {
            remainingDims.push(dummyUsed ? -1 : i < baseDims.length ? baseDims[i]! : 1);
          }
        }
      }
      for (let i = subCount; i < baseDims.length; i++) {
        remainingDims.push(baseDims[i]!);
      }
      return remainingDims.length > 0 ? remainingDims : null;
    }
  }
  return null;
}

/**
 * Evaluates a DAE arena expression tree (`exprId`) at compile/flattening time
 * into a concrete JavaScript primitive (`number`, `boolean`, `string`) or
 * nested multi-dimensional array, or returns `null` if the expression depends
 * on runtime variables or cannot be folded statically.
 *
 * Cycle-safe via `visitedExprs` and `visitedVars` sets to guard against
 * mutually recursive parameter/constant bindings.
 *
 * @param exprId - Arena expression ID to evaluate.
 * @param dae - Target `DAEBuilder` arena containing expressions and declared variables.
 * @param visitedExprs - Optional recursion guard set for arena expression IDs.
 * @param visitedVars - Optional recursion guard set for DAE variable indices.
 * @returns Evaluated scalar (`number | boolean | string`), nested array, or `null`.
 */
export function evalDaeExpr(
  exprId: number,
  dae: DAEBuilder,
  visitedExprs?: Set<number>,
  visitedVars?: Set<number>,
): EvalValue | null {
  if (exprId < 0) return null;
  const isTopLevel = !visitedExprs;
  const visited: VisitedExprSet = (visitedExprs ?? new Set<number>()) as VisitedExprSet;
  let memo = visited._memo;
  if (!memo) {
    memo = new Map<number, EvalValue | null>();
    visited._memo = memo;
  }
  if (memo.has(exprId)) return memo.get(exprId) ?? null;
  if (visited.has(exprId)) {
    visited._cycle = true;
    return null;
  }
  if (isTopLevel) beginExternalCstEval();
  visited.add(exprId);
  try {
    const res = evalDaeExprInner(exprId, dae, visited, visitedVars);
    if (!visited._cycle) {
      memo.set(exprId, res);
    }
    return res;
  } finally {
    visited.delete(exprId);
    if (isTopLevel) endExternalCstEval();
  }
}

function evalDaeExprInner(
  exprId: number,
  dae: DAEBuilder,
  visitedExprs: Set<number>,
  visitedVars?: Set<number>,
): EvalValue | null {
  {
    const daeExt = dae as EvalDaeExt;
    const kind = dae.getExprKind(exprId);
    switch (kind) {
      // ── Primitive scalar literals ──
      case ExprKind.IntLiteral:
        return dae.getExprData1(exprId);
      case ExprKind.RealLiteral:
        return dae.getExprRealValue(exprId);
      case ExprKind.BoolLiteral:
        return dae.getExprData1(exprId) !== 0;
      case ExprKind.EnumLiteral:
        return dae.getExprData1(exprId);

      // ── Variable / constant / parameter reference resolution ──
      case ExprKind.Name: {
        const name = dae.interner.resolve(dae.getExprData1(exprId));
        if (!name) return null;
        if (name === "true") return true;
        if (name === "false") return false;
        if (name === "Modelica.ComplexMath.j" || name === "ComplexMath.j" || name.endsWith(".ComplexMath.j")) {
          return [0.0, 1.0];
        }
        // 1. Direct scalar variable lookup in DAEBuilder
        const varIdx = dae.lookupVariable(name);
        if (varIdx >= 0) {
          if (!visitedVars) visitedVars = new Set<number>();
          if (visitedVars.has(varIdx)) return null;
          visitedVars.add(varIdx);
          try {
            const v = dae.getVarVariability(varIdx);
            const isRecConst = Boolean(daeExt._recordConstVarIndices?.has(varIdx));
            // Only constants and parameters can be folded at compile time
            if (v === Variability.Constant || v === Variability.Parameter || isRecConst) {
              const bindingId = dae.getVarExpression(varIdx);
              if (bindingId !== undefined && bindingId >= 0 && bindingId !== exprId) {
                return evalDaeExpr(bindingId, dae, visitedExprs, visitedVars);
              }
              // Fallback to explicit `start` attribute if no direct binding expression exists
              const startAttr = dae.getVarAttr(varIdx, "start");
              if (startAttr === undefined || startAttr < 0) {
                return null;
              }
              const startVal = dae.getVarStartValue(varIdx);
              if (dae.getVarType(varIdx) === VarType.Boolean) {
                return startVal !== 0;
              }
              return startVal;
            }
            return null;
          } finally {
            visitedVars.delete(varIdx);
          }
        }
        // 1b. Subscripted reference `arr[i]` where `arr` is an unexpanded array variable in DAEBuilder
        if (name.includes("[") && name.endsWith("]")) {
          const baseName = name.slice(0, name.indexOf("["));
          const baseIdx = dae.lookupVariable(baseName);
          if (baseIdx >= 0) {
            const v = dae.getVarVariability(baseIdx);
            const isRecConst = Boolean(daeExt._recordConstVarIndices?.has(baseIdx));
            if (v === Variability.Constant || v === Variability.Parameter || isRecConst) {
              const bindingId = dae.getVarExpression(baseIdx);
              if (bindingId !== undefined && bindingId >= 0 && bindingId !== exprId) {
                const baseVal = evalDaeExpr(bindingId, dae, visitedExprs, visitedVars);
                if (Array.isArray(baseVal)) {
                  const subIndices = name
                    .slice(name.indexOf("[") + 1, -1)
                    .split(",")
                    .map((s) => parseInt(s.trim(), 10));
                  let cur: EvalValue | null | undefined = baseVal;
                  for (const idx of subIndices) {
                    if (Array.isArray(cur) && idx >= 1 && idx <= cur.length) {
                      cur = cur[idx - 1];
                    } else {
                      cur = null;
                      break;
                    }
                  }
                  if (cur !== null && cur !== undefined) return cur;
                }
              }
            }
          }
        }
        // 2. Expanded array variable in DAE: gather scalarized elements `name[1]..name[N]`
        // and reshape flat row-major values back into nested N-dimensional arrays
        const state = getFlatteningState(dae);
        const arrShape = getNamedArrayShape(dae, name);
        if (arrShape && arrShape.some((d) => d === 0)) {
          return [];
        }
        if (dae.hasArrayElements(name)) {
          const elemIndices = dae.getArrayElementIndices(name);
          if (elemIndices.length > 0) {
            const elemVals: EvalValue[] = [];
            for (const idx of elemIndices) {
              if (!visitedVars) visitedVars = new Set<number>();
              if (visitedVars.has(idx)) return null;
              visitedVars.add(idx);
              try {
                const v = dae.getVarVariability(idx);
                if (v !== Variability.Constant && v !== Variability.Parameter) return null;
                const bId = dae.getVarExpression(idx);
                let val: EvalValue | null = null;
                if (bId !== undefined && bId >= 0) {
                  val = evalDaeExpr(bId, dae, visitedExprs, visitedVars);
                } else {
                  const startAttr = dae.getVarAttr(idx, "start");
                  if (startAttr !== undefined && startAttr >= 0) {
                    const startVal = dae.getVarStartValue(idx);
                    val = dae.getVarType(idx) === VarType.Boolean ? startVal !== 0 : startVal;
                  }
                }
                if (val === null) return null;
                elemVals.push(val);
              } finally {
                visitedVars.delete(idx);
              }
            }
            // Reshape flat element vector into nested tensor matching `arrShape` from innermost to outermost axis
            if (arrShape && arrShape.length > 1) {
              let reshaped: EvalValue[] = elemVals;
              for (let d = arrShape.length - 1; d >= 1; d--) {
                const dimLen = arrShape[d]!;
                if (dimLen <= 0) break;
                const next: EvalValue[] = [];
                for (let i = 0; i < reshaped.length; i += dimLen) {
                  next.push(reshaped.slice(i, i + dimLen));
                }
                reshaped = next;
              }
              return reshaped;
            }
            return elemVals;
          }
        }
        // 3. Fallback to Salsa symbol table (`componentInstance` / `effectiveModification`)
        // for package constants or parameters not yet materialized in the local DAE arena
        {
          const pendingVals = daeExt.pendingModValues;
          if (pendingVals?.has(name)) {
            return pendingVals.get(name)!;
          }
          const flat = state.flattener;
          const db = state.db ?? flat?.db;
          const rawScopeIds = [
            daeExt.enclosingScopeId,
            flat?.currentParentMods?.currentClassId,
            flat?.currentParentMods?.ownerClassId,
            flat?.currentClassId,
            state.currentClassId,
            daeExt.symId ? db?.symbol(daeExt.symId)?.parentId : null,
          ];
          const uniqueScopeIds: SymbolId[] = [];
          for (const id of rawScopeIds) {
            if (id != null && !uniqueScopeIds.includes(id)) uniqueScopeIds.push(id);
          }
          const scopeId = uniqueScopeIds[0] ?? null;
          if (db) {
            const simpleName = name.includes(".") ? name.split(".").pop()! : name;
            const prefixPart = name.includes(".") ? name.split(".").slice(0, -1).join(".") : "";
            const pendingExprs = daeExt.pendingModExprs;
            const pendingOrigins = daeExt.pendingModExprOrigins;
            const pendingExprText = pendingExprs?.get(name);
            const pendingOrigin = pendingOrigins?.get(name);
            if (
              pendingExprText &&
              ((pendingOrigin !== undefined && pendingOrigin !== prefixPart) ||
                (pendingExprText !== simpleName && pendingExprText !== name))
            ) {
              let pendingCache = daeExt._evalPendingExprCache;
              if (!pendingCache) {
                pendingCache = new Map();
                daeExt._evalPendingExprCache = pendingCache;
              }
              const pendingKey = `${dae.varCount}:${scopeId ?? 0}:${pendingOrigin ?? prefixPart}:${pendingExprText}`;
              let evalVal: EvalValue | null | undefined = pendingCache.get(pendingKey);
              if (evalVal === undefined) {
                evalVal = pendingExprText.includes("/")
                  ? (evalCstRealExpr(pendingExprText, scopeId ?? undefined, db, dae, pendingOrigin ?? prefixPart) ??
                    evaluateCSTNumber(
                      pendingExprText,
                      undefined,
                      scopeId ?? undefined,
                      db,
                      dae,
                      pendingOrigin ?? prefixPart,
                    ))
                  : evaluateCSTNumber(
                      pendingExprText,
                      undefined,
                      scopeId ?? undefined,
                      db,
                      dae,
                      pendingOrigin ?? prefixPart,
                    );
                pendingCache.set(pendingKey, evalVal);
              }
              if (evalVal !== null) return evalVal;
            }
            let nameDbCache = daeExt._evalNameDbCache;
            if (!nameDbCache) {
              nameDbCache = new Map();
              daeExt._evalNameDbCache = nameDbCache;
            }
            const nameDbKey = `${dae.varCount}:${uniqueScopeIds.join(",")}:${name}`;
            if (nameDbCache.has(nameDbKey)) {
              return nameDbCache.get(nameDbKey)!;
            }
            const resolveFromDb = (): EvalValue | null => {
              const candidates: SymbolEntry[] = [];
              for (const sId of uniqueScopeIds) {
                const parentChild =
                  db.childrenOf(sId)?.find((c) => c.name === simpleName && c.kind === "Component") ??
                  db.query<SimpleNameResolver | null>("resolveSimpleName", sId)?.(simpleName);
                if (parentChild && parentChild.kind === "Component" && !candidates.includes(parentChild)) {
                  candidates.push(parentChild);
                }
              }
              if (candidates.length === 0) {
                const byNameCands = db.byName(simpleName);
                if (byNameCands && byNameCands.length <= 32) {
                  for (const c of byNameCands) {
                    if (c.kind === "Component") candidates.push(c);
                  }
                }
              }
              for (const cand of candidates) {
                const v =
                  (cand.metadata as SymbolMetaLike | undefined)?.variability ??
                  db.query<string | null>("variability", cand.id);
                if (v === "constant" || v === "parameter") {
                  const compInst = db.query<ComponentInstEvalLike | null>("componentInstance", cand.id);
                  const compMod = db.query<EffectiveModEvalLike | null>("effectiveModification", cand.id);
                  const bExpr =
                    compInst?.modification?.bindingExpression ??
                    compInst?.bindingExpression ??
                    compInst?.modification?.value ??
                    compMod?.bindingExpression;
                  if (bExpr?.text) {
                    const bText = bExpr.text.trim();
                    if (
                      isArrayLiteral(bText) &&
                      !cstContainsNodeType(
                        (bExpr.cstBytes
                          ? (db.cstNodeRange(bExpr.cstBytes[0], bExpr.cstBytes[1], cand) as SyntaxNode | null)
                          : null) ?? parseStandaloneExpressionCst(bText),
                        "for_indices",
                      )
                    ) {
                      const elems = parseArrayLiteralElements(bText);
                      const parsedElems: number[] = [];
                      let allOk = true;
                      for (const e of elems) {
                        const num = Number(e.trim());
                        if (!isNaN(num)) {
                          parsedElems.push(num);
                        } else {
                          allOk = false;
                          break;
                        }
                      }
                      if (allOk) return parsedElems;
                    }
                    const num = Number(bText);
                    if (!isNaN(num)) return num;
                    if (bText === "true") return true;
                    if (bText === "false") return false;
                    if (bText !== simpleName && bText !== name) {
                      const useRealDiv = bText.includes("/") && isNonIntegerNumericConst(cand, db);
                      const evalVal = useRealDiv
                        ? (evalCstRealExpr(bText, cand.parentId ?? scopeId ?? undefined, db, dae, prefixPart) ??
                          evaluateCSTNumber(
                            bText,
                            undefined,
                            cand.parentId ?? scopeId ?? undefined,
                            db,
                            dae,
                            prefixPart,
                          ))
                        : evaluateCSTNumber(
                            bText,
                            undefined,
                            cand.parentId ?? scopeId ?? undefined,
                            db,
                            dae,
                            prefixPart,
                          );
                      if (evalVal !== null) return evalVal;
                    }
                  }
                }
              }
              return null;
            };
            const dbVal = resolveFromDb();
            nameDbCache.set(nameDbKey, dbVal);
            if (dbVal !== null) return dbVal;
          }
        }
        return null;
      }

      // ── Unary and derivative operators ──
      case ExprKind.Negate: {
        const operand = evalDaeExpr(dae.getExprLeft(exprId), dae, visitedExprs, visitedVars);
        if (typeof operand === "number") return -operand;
        return null;
      }
      case ExprKind.Unary: {
        const op = dae.getExprData1(exprId);
        const operand = evalDaeExpr(dae.getExprLeft(exprId), dae, visitedExprs, visitedVars);
        if (operand === null) return null;
        if (op === UnaryOp.Negate && typeof operand === "number") return -operand;
        if (op === UnaryOp.Not) {
          if (typeof operand === "boolean") return !operand;
          if (typeof operand === "number") return operand === 0;
        }
        return null;
      }
      case ExprKind.Der: {
        // The time derivative of any constant/parameter expression is identically 0.0
        const inner = evalDaeExpr(dae.getExprData1(exprId), dae, visitedExprs, visitedVars);
        if (typeof inner === "number") return 0.0;
        return null;
      }

      // ── Binary arithmetic, relational, logical, and string operators ──
      case ExprKind.Binary: {
        const op = dae.getExprData1(exprId);
        const left = evalDaeExpr(dae.getExprLeft(exprId), dae, visitedExprs, visitedVars);
        if (op === BinOp.And && left === false) return false;
        if (op === BinOp.Or && left === true) return true;
        const right = evalDaeExpr(dae.getExprRight(exprId), dae, visitedExprs, visitedVars);
        if (op === BinOp.And && right === false) return false;
        if (op === BinOp.Or && right === true) return true;
        if (left === null || right === null) {
          // Special case: equality/inequality comparison between two qualified enumeration literals
          // (e.g. `State.Off == State.On`) which do not evaluate to numeric values via `evalDaeExpr`
          if (op === BinOp.Eq || op === BinOp.Neq) {
            const resolveEnumName = (id: number, depth = 0): string | null => {
              if (id < 0 || depth > 8) return null;
              if (dae.getExprKind(id) === ExprKind.EnumLiteral) {
                return dae.interner.resolve(dae.getExprLeft(id)) || null;
              }
              if (dae.getExprKind(id) !== ExprKind.Name) return null;
              const n = dae.interner.resolve(dae.getExprData1(id));
              if (!n) return null;
              const vIdx = dae.lookupVariable(n);
              if (vIdx >= 0) {
                const v = dae.getVarVariability(vIdx);
                if (v === Variability.Constant || v === Variability.Parameter) {
                  const bId = dae.getVarExpression(vIdx);
                  if (bId !== undefined && bId >= 0 && bId !== id) {
                    return resolveEnumName(bId, depth + 1);
                  }
                }
                return null;
              }
              return n.includes(".") ? n : null;
            };
            const lEnum = resolveEnumName(dae.getExprLeft(exprId));
            const rEnum = resolveEnumName(dae.getExprRight(exprId));
            if (lEnum && rEnum) {
              const lPre = lEnum.slice(0, lEnum.lastIndexOf("."));
              const rPre = rEnum.slice(0, rEnum.lastIndexOf("."));
              const lLeafType = lPre.includes(".") ? lPre.slice(lPre.lastIndexOf(".") + 1) : lPre;
              const rLeafType = rPre.includes(".") ? rPre.slice(rPre.lastIndexOf(".") + 1) : rPre;
              if (lLeafType && lLeafType === rLeafType) {
                const lLit = lEnum.slice(lEnum.lastIndexOf(".") + 1);
                const rLit = rEnum.slice(rEnum.lastIndexOf(".") + 1);
                return op === BinOp.Eq ? lLit === rLit : lLit !== rLit;
              }
            }
          }
          return null;
        }
        if (typeof left === "number" && typeof right === "number") {
          switch (op) {
            case BinOp.Add:
              return left + right;
            case BinOp.Sub:
              return left - right;
            case BinOp.Mul:
              return left * right;
            case BinOp.Div:
              return right !== 0 ? left / right : null;
            case BinOp.Pow:
              return Math.pow(left, right);
            case BinOp.Eq:
              return left === right;
            case BinOp.Neq:
              return left !== right;
            case BinOp.Lt:
              return left < right;
            case BinOp.Lte:
              return left <= right;
            case BinOp.Gt:
              return left > right;
            case BinOp.Gte:
              return left >= right;
          }
        } else if (Array.isArray(left) && typeof right === "number" && op === BinOp.Div && right !== 0) {
          if (left.every((x) => typeof x === "number")) {
            return left.map((x: number) => x / right);
          }
        } else if (typeof left === "boolean" && typeof right === "boolean") {
          switch (op) {
            case BinOp.And:
              return left && right;
            case BinOp.Or:
              return left || right;
            case BinOp.Eq:
              return left === right;
            case BinOp.Neq:
              return left !== right;
          }
        } else if (typeof left === "string" && typeof right === "string") {
          switch (op) {
            case BinOp.Add:
              return left + right;
            case BinOp.Eq:
              return left === right;
            case BinOp.Neq:
              return left !== right;
            case BinOp.Lt:
              return left < right;
            case BinOp.Lte:
              return left <= right;
            case BinOp.Gt:
              return left > right;
            case BinOp.Gte:
              return left >= right;
          }
        }
        return null;
      }
      case ExprKind.StringLiteral:
        return dae.interner.resolve(dae.getExprData1(exprId));

      // ── Array constructor `{e1, e2, ...}` ──
      case ExprKind.ArrayCtor: {
        const count = dae.getExprData1(exprId);
        const result: EvalValue[] = [];
        for (let i = 0; i < count; i++) {
          const elemId = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
          const val = evalDaeExpr(elemId, dae, visitedExprs, visitedVars);
          if (val === null) return null;
          result.push(val);
        }
        return result;
      }

      // ── Built-in and mathematical function calls ──
      case ExprKind.Call: {
        const fnNameId = dae.getExprData1(exprId);
        const fnName = dae.interner.resolve(fnNameId);
        if (!fnName) return null;
        const cleanFn = fnName.split(".").pop() ?? fnName;
        const argCount = dae.getExprRight(exprId);
        const firstArg = dae.getExprLeft(exprId);

        // `size(A)` -> shape vector; `size(A, dim)` -> 1-based dimension length
        if (cleanFn === "size") {
          let dims: number[] | null = null;
          dims = getExprDims(firstArg, dae);
          if (!dims) {
            const arrVal = evalDaeExpr(firstArg, dae, visitedExprs, visitedVars);
            if (Array.isArray(arrVal)) {
              dims = [];
              let curr: EvalValue | undefined = arrVal;
              while (Array.isArray(curr)) {
                dims.push(curr.length);
                curr = curr[0];
              }
            }
          }
          if (dims && dims.length > 0) {
            if (argCount === 1) {
              return dims.every((d) => d >= 0) ? dims : null;
            }
            const dimArgId = dae.getExprLeft(exprId + 1);
            const dimVal = evalDaeExpr(dimArgId, dae, visitedExprs, visitedVars);
            if (typeof dimVal === "number" && dimVal >= 1 && dimVal <= dims.length) {
              const d = dims[dimVal - 1]!;
              return d >= 0 ? d : null;
            }
          }
          return null;
        }

        // Single-argument array reductions `max(A)` / `min(A)`
        if ((cleanFn === "max" || cleanFn === "min") && argCount === 1) {
          const arrVal = evalDaeExpr(firstArg, dae, visitedExprs, visitedVars);
          if (Array.isArray(arrVal)) {
            const flat = (arrVal as unknown[]).flat(Infinity) as EvalValue[];
            if (flat.length > 0) {
              if (flat.every((x): x is number => typeof x === "number")) {
                return cleanFn === "max" ? Math.max(...flat) : Math.min(...flat);
              }
              if (flat.every((x): x is boolean => typeof x === "boolean")) {
                return cleanFn === "max" ? flat.some(Boolean) : flat.every(Boolean);
              }
            } else {
              // Empty Boolean array reduction: min(empty) = true, max(empty) = false
              if (dae.getExprKind(firstArg) === ExprKind.Name) {
                const arrName = dae.interner.resolve(dae.getExprData1(firstArg));
                const arrTypes = daeExt.namedArrayTypes;
                if (arrName && arrTypes?.get(arrName) === VarType.Boolean) {
                  return cleanFn === "min";
                }
              }
            }
          }
          return null;
        }

        // Single-argument array reductions `sum(A)` / `product(A)`
        if ((cleanFn === "sum" || cleanFn === "product") && argCount === 1) {
          const arrVal = evalDaeExpr(firstArg, dae, visitedExprs, visitedVars);
          if (Array.isArray(arrVal)) {
            const flat = (arrVal as unknown[]).flat(Infinity) as EvalValue[];
            if (flat.length === 0) {
              return cleanFn === "sum" ? 0 : 1;
            }
            if (flat.every((x): x is number => typeof x === "number")) {
              return cleanFn === "sum" ? flat.reduce((a, b) => a + b, 0) : flat.reduce((a, b) => a * b, 1);
            }
          }
          return null;
        }

        if (cleanFn === "noEvent" && argCount === 1) {
          if (exprReferencesRuntimeParameter(firstArg, dae)) return null;
          return evalDaeExpr(firstArg, dae, visitedExprs, visitedVars);
        }

        // Overconstrained connection graph queries: `Connections.isRoot(c)` and `Connections.rooted(c)`
        if ((fnName === "Connections.isRoot" || cleanFn === "isRoot") && argCount === 1) {
          if (dae.getExprKind(firstArg) === ExprKind.Name) {
            const connName = dae.interner.resolve(dae.getExprData1(firstArg));
            const graph = dae.extensionMetadata?.["overconstrainedGraph"] as OverconstrainedGraphLike | undefined;
            if (connName && graph) {
              if (graph.selectedRoots instanceof Set) {
                return graph.selectedRoots.has(connName);
              }
              if (graph.roots instanceof Set && graph.roots.has(connName)) {
                return true;
              }
            }
          }
          return null;
        }

        if ((fnName === "Connections.rooted" || fnName === "rooted" || cleanFn === "rooted") && argCount === 1) {
          if (dae.getExprKind(firstArg) === ExprKind.Name) {
            const connName = dae.interner.resolve(dae.getExprData1(firstArg));
            const graph = dae.extensionMetadata?.["overconstrainedGraph"] as OverconstrainedGraphLike | undefined;
            if (connName && graph?.rootedMap instanceof Map && graph.rootedMap.has(connName)) {
              return graph.rootedMap.get(connName)!;
            }
          }
          return null;
        }

        // Evaluate all call arguments before dispatching scalar/array built-in functions
        const args: EvalValue[] = [];
        for (let i = 0; i < argCount; i++) {
          const aId = i === 0 ? firstArg : dae.getExprLeft(exprId + i);
          const aVal = evalDaeExpr(aId, dae, visitedExprs, visitedVars);
          if (aVal === null) return null;
          args.push(aVal);
        }
        if (cleanFn.startsWith("/*Real[") || cleanFn === "/*Real*/" || cleanFn === "Real") {
          const arg0 = args[0];
          if (typeof arg0 === "number") return arg0;
          if (Array.isArray(arg0)) return arg0.map((x) => (typeof x === "number" ? Number(x) : x));
          return null;
        }
        if (cleanFn === "/*Integer*/" || cleanFn === "Integer" || cleanFn === "integer" || cleanFn === "floor") {
          return typeof args[0] === "number" ? Math.floor(args[0]) : null;
        }
        if (cleanFn === "ceil") {
          return typeof args[0] === "number" ? Math.ceil(args[0]) : null;
        }
        if (cleanFn === "round") {
          return typeof args[0] === "number" ? Math.round(args[0]) : null;
        }
        if (cleanFn === "div" && typeof args[0] === "number" && typeof args[1] === "number") {
          return args[1] !== 0 ? Math.trunc(args[0] / args[1]) : null;
        }
        if (cleanFn === "rem" && typeof args[0] === "number" && typeof args[1] === "number") {
          return args[1] !== 0 ? args[0] - Math.trunc(args[0] / args[1]) * args[1] : null;
        }
        if (cleanFn === "mod" && typeof args[0] === "number" && typeof args[1] === "number") {
          return args[1] !== 0 ? args[0] - Math.floor(args[0] / args[1]) * args[1] : null;
        }
        if (cleanFn === "max" && args.length >= 2) {
          if (args.every((a): a is number => typeof a === "number")) return Math.max(...args);
          if (args.every((a): a is boolean => typeof a === "boolean")) return args.some(Boolean);
        }
        if (cleanFn === "min" && args.length >= 2) {
          if (args.every((a): a is number => typeof a === "number")) return Math.min(...args);
          if (args.every((a): a is boolean => typeof a === "boolean")) return args.every(Boolean);
        }
        if (cleanFn === "homotopy" && args.length >= 1) {
          return args[0] ?? null;
        }
        if (cleanFn === "smooth" && args.length >= 2) {
          return args[1] ?? null;
        }
        if (cleanFn === "semiLinear" && args.length === 3) {
          const evalSemi = (
            x: EvalValue | undefined,
            kPos: EvalValue | undefined,
            kNeg: EvalValue | undefined,
          ): EvalValue | null => {
            if (typeof x === "number" && typeof kPos === "number" && typeof kNeg === "number") {
              return x >= 0 ? kPos * x : kNeg * x;
            }
            if (Array.isArray(x)) {
              const out: EvalValue[] = [];
              for (let idx = 0; idx < x.length; idx++) {
                const elem = evalSemi(
                  x[idx],
                  Array.isArray(kPos) ? kPos[idx] : kPos,
                  Array.isArray(kNeg) ? kNeg[idx] : kNeg,
                );
                if (elem === null) return null;
                out.push(elem);
              }
              return out;
            }
            return null;
          };
          return evalSemi(args[0], args[1], args[2]);
        }
        if (cleanFn === "outerProduct" && args.length === 2 && Array.isArray(args[0]) && Array.isArray(args[1])) {
          const a0 = args[0];
          const a1 = args[1];
          if (
            a0.every((x): x is number => typeof x === "number") &&
            a1.every((y): y is number => typeof y === "number")
          ) {
            return a0.map((x) => a1.map((y) => x * y));
          }
        }
        if (cleanFn === "to_unit1" && args.length === 1 && args[0] !== undefined) {
          return args[0];
        }
        if (cleanFn === "fill" && args.length >= 2) {
          const dims = args.slice(1);
          if (dims.every((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 1000)) {
            const fillVal = args[0]!;
            const buildFill = (dimIdx: number): EvalValue => {
              if (dimIdx >= dims.length) return fillVal;
              const len = dims[dimIdx]!;
              const arr: EvalValue[] = [];
              for (let i = 0; i < len; i++) {
                arr.push(buildFill(dimIdx + 1));
              }
              return arr;
            };
            return buildFill(0);
          }
        }
        if (cleanFn === "promote" && args.length === 2 && typeof args[1] === "number" && Number.isInteger(args[1])) {
          const targetRank = args[1];
          let curRank = 0;
          let probe: EvalValue | undefined = args[0];
          while (Array.isArray(probe)) {
            curRank++;
            probe = probe[0];
          }
          const extraDims = targetRank - curRank;
          if (extraDims <= 0) return args[0] ?? null;
          const wrapLeaves = (v: EvalValue, depth: number): EvalValue => {
            if (depth > 0 && Array.isArray(v)) {
              return v.map((elem) => wrapLeaves(elem, depth - 1));
            }
            let res: EvalValue = v;
            for (let k = 0; k < extraDims; k++) {
              res = [res];
            }
            return res;
          };
          return wrapLeaves(args[0]!, curRank);
        }
        if (cleanFn === "cat" && args.length >= 2 && typeof args[0] === "number" && Number.isInteger(args[0])) {
          const kDim = args[0];
          const catArrs = args.slice(1);
          if (kDim >= 1 && catArrs.every((a): a is EvalValue[] => Array.isArray(a))) {
            const catAlong = (dim: number, list: EvalValue[][]): EvalValue[] | null => {
              if (dim === 1) {
                const res: EvalValue[] = [];
                for (const arr of list) res.push(...arr);
                return res;
              }
              const firstLen = list[0]?.length ?? 0;
              if (list.some((arr) => !Array.isArray(arr) || arr.length !== firstLen)) return null;
              const out: EvalValue[] = [];
              for (let idx = 0; idx < firstLen; idx++) {
                const slices: EvalValue[][] = [];
                for (const arr of list) {
                  const elem = arr[idx];
                  if (!Array.isArray(elem)) return null;
                  slices.push(elem);
                }
                const sub = catAlong(dim - 1, slices);
                if (sub === null) return null;
                out.push(sub);
              }
              return out;
            };
            return catAlong(kDim, catArrs);
          }
        }
        if (
          cleanFn === "length" &&
          args.length === 1 &&
          Array.isArray(args[0]) &&
          args[0].every((x): x is number => typeof x === "number")
        ) {
          return Math.sqrt(args[0].reduce((s, x) => s + x * x, 0));
        }
        if (
          (cleanFn === "normalizeWithAssert" || cleanFn === "normalize") &&
          args.length >= 1 &&
          Array.isArray(args[0]) &&
          args[0].every((x): x is number => typeof x === "number")
        ) {
          const vec = args[0];
          const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
          return norm > 0 ? vec.map((x) => x / norm) : vec;
        }
        const scalarBuiltin = SCALAR_VECTORIZABLE_FUNCTIONS.get(cleanFn);
        if (scalarBuiltin?.fold && args.every((a): a is number => typeof a === "number")) {
          return scalarBuiltin.fold(...args);
        }
        let fnObj = dae.getFunction(fnName) ?? dae.getFunction(cleanFn);
        if (!fnObj) {
          const suffix = `.${cleanFn}`;
          for (const candFn of dae.functions.values()) {
            if (
              candFn.description?.includes("record constructor") &&
              (candFn.name === fnName || candFn.name === cleanFn || candFn.name.endsWith(suffix))
            ) {
              fnObj = candFn;
              break;
            }
          }
        }
        if (fnObj?.description?.includes("record constructor")) {
          return args;
        }
        if (fnObj) {
          const evalState = getFlatteningState(dae);
          const fnExt = fnObj as EvalDaeExt & { isExplicitImpure?: boolean; isBeingFlattened?: boolean };
          if (
            !fnExt.isExplicitImpure &&
            !fnExt.isBeingFlattened &&
            (!fnExt.symId || !evalState.flattener?.activeFlatteningFunctionIds?.has(fnExt.symId)) &&
            args.every(
              (a) => typeof a === "number" || typeof a === "boolean" || typeof a === "string" || Array.isArray(a),
            )
          ) {
            try {
              const fnEvalName = dae.interner.intern(fnObj.name || cleanFn || fnName);
              const evalOut = evaluateArenaFunctionCall(
                dae,
                fnEvalName,
                args as never[],
                evalState.db,
                evalState.currentRootClassId,
              );
              if (
                evalOut !== null &&
                evalOut !== undefined &&
                (typeof evalOut === "number" ||
                  typeof evalOut === "boolean" ||
                  typeof evalOut === "string" ||
                  Array.isArray(evalOut))
              ) {
                return evalOut as EvalValue;
              }
            } catch {
              // Fall back to unevaluated null if runtime evaluation hits dynamic/unresolvable refs
            }
          }
        }
        return null;
      }

      // ── Conditional expression `if cond then thenBranch else elseBranch` ──
      case ExprKind.IfElse: {
        const condVal = evalDaeExpr(dae.getExprData1(exprId), dae, visitedExprs, visitedVars);
        if (typeof condVal === "boolean") {
          return condVal
            ? evalDaeExpr(dae.getExprLeft(exprId), dae, visitedExprs, visitedVars)
            : evalDaeExpr(dae.getExprRight(exprId), dae, visitedExprs, visitedVars);
        }
        return null;
      }

      // ── 1-based multi-dimensional array subscripting `base[i, j, ...]` ──
      case ExprKind.Subscript: {
        const baseVal = evalDaeExpr(dae.getExprData1(exprId), dae, visitedExprs, visitedVars);
        if (!Array.isArray(baseVal)) return null;
        const subCount = dae.getExprRight(exprId);
        let curr: EvalValue = baseVal;
        for (let i = 0; i < subCount; i++) {
          if (!Array.isArray(curr)) return null;
          const subExprId = i === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + i);
          const subVal = evalDaeExpr(subExprId, dae, visitedExprs, visitedVars);
          if (typeof subVal === "number" && Number.isInteger(subVal)) {
            const idx = subVal - 1;
            if (idx >= 0 && idx < curr.length) {
              curr = curr[idx]!;
            } else {
              return null;
            }
          } else {
            return null;
          }
        }
        return curr;
      }
      default:
        return null;
    }
  }
}

/**
 * Convenience wrapper around {@link evalDaeExpr} that returns a finite numeric
 * constant value for `id`, or `null` if the expression is non-numeric or not
 * statically evaluable.
 *
 * @param id - Arena expression ID to evaluate.
 * @param dae - Target `DAEBuilder` arena.
 * @param visited - Optional recursion guard set of visited expression IDs.
 * @returns Finite `number` value, or `null`.
 */
export function getConstVal(id: number, dae: DAEBuilder, visited?: Set<number>): number | null {
  const val = evalDaeExpr(id, dae, visited);
  return typeof val === "number" && !isNaN(val) ? val : null;
}

/**
 * Materializes a constant-evaluated JavaScript value (`number`, `boolean`,
 * `string`, or nested array) back into `DAEBuilder` linear memory as an arena
 * expression node (`IntLiteral`, `RealLiteral`, `BoolLiteral`, `StringLiteral`,
 * or nested `ArrayCtor`).
 *
 * @param dae - Target `DAEBuilder` arena.
 * @param value - Evaluated constant scalar or nested array value.
 * @param expectedType - Optional expected `VarType` to disambiguate `Real` vs `Integer` numbers.
 * @returns Newly allocated arena expression ID, or `-1` if `value` cannot be represented.
 */
export function addArenaValueAsExpr(dae: DAEBuilder, value: unknown, expectedType?: VarType): number {
  if (typeof value === "number") {
    if (expectedType === VarType.Real) {
      return dae.addRealLiteral(value);
    }
    if (expectedType === VarType.Integer) {
      return dae.addIntLiteral(value);
    }
    return Number.isInteger(value) ? dae.addIntLiteral(value) : dae.addRealLiteral(value);
  }
  if (typeof value === "boolean") {
    return dae.addExpression(ExprKind.BoolLiteral, value ? 1 : 0);
  }
  if (typeof value === "string") {
    return dae.addExpression(ExprKind.StringLiteral, dae.interner.intern(value));
  }
  if (Array.isArray(value)) {
    const elemIds = value.map((v) => addArenaValueAsExpr(dae, v, expectedType));
    return dae.addArrayCtorExpr(elemIds);
  }
  return -1;
}

/**
 * Recursively checks whether a DAE arena expression subtree contains any
 * `ExprKind.Name` symbolic reference node.
 *
 * @param exprId - Root arena expression ID to inspect.
 * @param dae - Target `DAEBuilder` arena.
 * @param visited - Cycle-detection set of already-visited expression IDs.
 * @returns `true` if any sub-expression is an `ExprKind.Name` node.
 */
export function exprContainsNameRef(exprId: number, dae: DAEBuilder, visited = new Set<number>()): boolean {
  if (exprId < 0 || visited.has(exprId)) return false;
  visited.add(exprId);
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.Name) return true;
  const left = dae.getExprLeft(exprId);
  const right = dae.getExprRight(exprId);
  const data1 = dae.getExprData1(exprId);
  if (kind === ExprKind.Der || kind === ExprKind.Pre) {
    return exprContainsNameRef(data1, dae, visited);
  }
  if (kind === ExprKind.Subscript) {
    const baseId = data1;
    if (exprContainsNameRef(baseId, dae, visited)) return true;
    const subCount = right;
    for (let i = 0; i < subCount; i++) {
      const subId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNameRef(subId, dae, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.Range) {
    if (exprContainsNameRef(data1, dae, visited)) return true;
    if (right >= 0 && exprContainsNameRef(right, dae, visited)) return true;
    if (left >= 0 && left !== 0xffffffff && exprContainsNameRef(left, dae, visited)) return true;
    return false;
  }
  if (kind === ExprKind.Binary || kind === ExprKind.IfElse) {
    if (kind === ExprKind.IfElse) {
      if (exprContainsNameRef(data1, dae, visited)) return true;
      if (exprContainsNameRef(left, dae, visited)) return true;
      if (exprContainsNameRef(right, dae, visited)) return true;
      return false;
    }
    if (exprContainsNameRef(left, dae, visited)) return true;
    if (exprContainsNameRef(right, dae, visited)) return true;
    return false;
  }
  if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    return exprContainsNameRef(left, dae, visited);
  }
  if (kind === ExprKind.Call) {
    const argCount = right;
    for (let i = 0; i < argCount; i++) {
      const argId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNameRef(argId, dae, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.ArrayCtor || kind === ExprKind.Tuple) {
    const count = data1;
    for (let i = 0; i < count; i++) {
      const elemId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNameRef(elemId, dae, visited)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Recursively checks whether a DAE arena expression subtree references any
 * non-constant symbol (such as runtime variables, parameters, `time`, `der()`,
 * or `pre()`).
 *
 * Used to determine whether an expression is strictly a compile-time constant
 * (`Variability.Constant`) that can be eagerly folded into a literal.
 * Note that `size()` and `ndims()` calls are treated as constant since array
 * dimensions are structural in Modelica.
 *
 * @param exprId - Root arena expression ID to inspect.
 * @param dae - Target `DAEBuilder` arena.
 * @param visited - Cycle-detection set of already-visited expression IDs.
 * @returns `true` if `exprId` depends on any non-constant reference.
 */
export function exprContainsNonConstantRef(exprId: number, dae: DAEBuilder, visited = new Set<number>()): boolean {
  if (exprId < 0 || visited.has(exprId)) return false;
  visited.add(exprId);
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    const name = dae.interner.resolve(dae.getExprData1(exprId));
    if (!name) return true;
    if (name === "true" || name === "false") return false;
    if (name === "time") return true;
    const varIdx = dae.lookupVariable(name);
    if (varIdx >= 0) {
      const variability = dae.getVarVariability(varIdx);
      if (variability === Variability.Parameter && getFlatteningState(dae).evaluatedParams?.has(name)) {
        return false;
      }
      return variability !== Variability.Constant;
    }
    if (dae.hasArrayElements(name)) {
      const elems = dae.getArrayElementIndices(name);
      const evalParams = getFlatteningState(dae).evaluatedParams;
      for (const e of elems) {
        const v = dae.getVarVariability(e);
        if (v !== Variability.Constant && !(v === Variability.Parameter && evalParams?.has(dae.getVarName(e)))) {
          return true;
        }
      }
      return false;
    }
    if (dae.classKind === "function") {
      const state = getFlatteningState(dae);
      const flat = state.flattener;
      const db = state.db ?? flat?.db;
      const daeExt = dae as EvalDaeExt;
      const scopeId =
        daeExt.enclosingScopeId ?? (daeExt.symId ? db?.symbol(daeExt.symId)?.parentId : null) ?? flat?.currentClassId;
      if (scopeId && db) {
        const parentChild = db.childrenOf(scopeId)?.find((c) => c.name === name && c.kind === "Component");
        if (parentChild) {
          const v =
            (parentChild.metadata as SymbolMetaLike | undefined)?.variability ??
            db.query<string | null>("variability", parentChild.id);
          if (v === "constant" || v === "parameter") {
            return false;
          }
        }
      }
    }
    return true;
  }
  const left = dae.getExprLeft(exprId);
  const right = dae.getExprRight(exprId);
  const data1 = dae.getExprData1(exprId);
  if (kind === ExprKind.Der || kind === ExprKind.Pre) {
    return true;
  }
  if (kind === ExprKind.Subscript) {
    const baseId = data1;
    if (exprContainsNonConstantRef(baseId, dae, visited)) return true;
    const subCount = right;
    for (let i = 0; i < subCount; i++) {
      const subId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNonConstantRef(subId, dae, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.Range) {
    if (exprContainsNonConstantRef(data1, dae, visited)) return true;
    if (right >= 0 && exprContainsNonConstantRef(right, dae, visited)) return true;
    if (left >= 0 && left !== 0xffffffff && exprContainsNonConstantRef(left, dae, visited)) return true;
    return false;
  }
  if (kind === ExprKind.Binary || kind === ExprKind.IfElse) {
    if (kind === ExprKind.IfElse) {
      if (exprContainsNonConstantRef(data1, dae, visited)) return true;
      if (exprContainsNonConstantRef(left, dae, visited)) return true;
      if (exprContainsNonConstantRef(right, dae, visited)) return true;
      return false;
    }
    if (exprContainsNonConstantRef(left, dae, visited)) return true;
    if (exprContainsNonConstantRef(right, dae, visited)) return true;
    return false;
  }
  if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
    return exprContainsNonConstantRef(left, dae, visited);
  }
  if (kind === ExprKind.Call) {
    const fnName = dae.interner.resolve(data1);
    if (fnName === "size" || fnName === "ndims") {
      return false;
    }
    const argCount = right;
    for (let i = 0; i < argCount; i++) {
      const argId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNonConstantRef(argId, dae, visited)) return true;
    }
    return false;
  }
  if (kind === ExprKind.ArrayCtor || kind === ExprKind.Tuple) {
    const count = data1;
    for (let i = 0; i < count; i++) {
      const elemId = i === 0 ? left : dae.getExprLeft(exprId + i);
      if (exprContainsNonConstantRef(elemId, dae, visited)) return true;
    }
    return false;
  }
  return false;
}
