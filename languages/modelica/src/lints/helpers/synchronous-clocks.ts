// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module lints/helpers/synchronous-clocks
 *
 * Synchronous clock domain, sampling factor, state machine transition, and function purity helpers.
 */

import type { CodeGraph, i32, u32 } from "@modelscript/dsl";
import { findClassByName, findDeclInClass } from "./class-lookup.js";
import { TYPE_BOOLEAN, TYPE_REAL, TYPE_STRING, type ModelicaGrammarSymbols } from "./constants.js";
import {
  getCallCalleeNode,
  getEnclosingClass,
  hasTypePrefix,
  isClassKind,
  isDescendantOfInnerClass,
  isDescendantOfSubscript,
} from "./cst-utils.js";
import { inferExprType } from "./type-inference.js";

const DOMAIN_CONTINUOUS = "__continuous__";

/**
 * Reads the exact source text of `node` from the linear-memory interner pool.
 */
function readNodeText(db: CodeGraph, node: u32): string {
  if (node == 0) return "";
  const strId = db.scope.internNode(node);
  const pool = db.scope.pool;
  const off = pool.stringOffsets.get(strId);
  const len = pool.stringLengths.get(strId);
  let out = "";
  for (let i: u32 = 0; i < len; i++) {
    out += String.fromCharCode(pool.charBuffer.get(off + i));
  }
  return out;
}

/**
 * Strips ASCII whitespace to canonicalize clock constructor expressions (e.g. `Clock(0.1)`).
 */
function stripWhitespace(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c != 32 && c != 9 && c != 10 && c != 13) {
      out += s.charAt(i);
    }
  }
  return out;
}

/**
 * Returns the index of `target` in `arr`, or `-1` if absent.
 */
function findStrIndex(arr: Array<string>, target: string): i32 {
  for (let i: i32 = 0; i < (arr.length as i32); i++) {
    if ((arr[i] as string) == target) return i;
  }
  return -1;
}

/**
 * Appends `val` to `arr` if non-empty and not already present.
 */
function pushUniqueStr(arr: Array<string>, val: string): void {
  if (val.length == 0 || findStrIndex(arr, val) >= 0) return;
  arr.push(val);
}

/**
 * Unwraps single-child and parenthesized `(inner)` wrappers.
 */
function unwrapExpr(db: CodeGraph, exprNode: u32, $: ModelicaGrammarSymbols): u32 {
  let cur = exprNode;
  for (let depth = 0; depth < 12 && cur != 0; depth++) {
    const t = db.ast.getType(cur);
    if (
      t == $.identifier ||
      t == $.component_reference ||
      t == $.unsigned_integer ||
      t == $.unsigned_real ||
      t == $.unsigned_number ||
      t == $.number ||
      t == $.string_literal
    ) {
      break;
    }
    const fc = db.ast.getFirstChild(cur);
    if (fc == 0) break;
    const sc = db.ast.getNextSibling(fc);
    if (sc == 0) {
      cur = fc;
      continue;
    }
    const tc = db.ast.getNextSibling(sc);
    if (tc != 0 && db.ast.getNextSibling(tc) == 0 && db.ast.textEquals(fc, "(") && db.ast.textEquals(tc, ")")) {
      cur = sc;
      continue;
    }
    break;
  }
  return cur;
}

/**
 * Checks whether `tok` is a binary arithmetic/relational/logical operator token.
 */
function isBinaryClockOp(db: CodeGraph, tok: u32): boolean {
  return (
    db.ast.textEquals(tok, "+") ||
    db.ast.textEquals(tok, "-") ||
    db.ast.textEquals(tok, ".+") ||
    db.ast.textEquals(tok, ".-") ||
    db.ast.textEquals(tok, "*") ||
    db.ast.textEquals(tok, ".*") ||
    db.ast.textEquals(tok, "/") ||
    db.ast.textEquals(tok, "./") ||
    db.ast.textEquals(tok, "^") ||
    db.ast.textEquals(tok, ".^") ||
    db.ast.textEquals(tok, "==") ||
    db.ast.textEquals(tok, "<>") ||
    db.ast.textEquals(tok, "<") ||
    db.ast.textEquals(tok, "<=") ||
    db.ast.textEquals(tok, ">") ||
    db.ast.textEquals(tok, ">=") ||
    db.ast.textEquals(tok, "and") ||
    db.ast.textEquals(tok, "or")
  );
}

/**
 * Extracts a canonical variable/port key from `node` (e.g. `x`, `a.y`, or `a.y` for `a[1].y`),
 * stripping array subscripts. Returns `""` if `node` is not a variable/component reference.
 */
function getComponentRefKey(db: CodeGraph, node: u32, $: ModelicaGrammarSymbols): string {
  const u = unwrapExpr(db, node, $);
  if (u == 0) return "";
  const t = db.ast.getType(u);
  if (t == $.identifier) return readNodeText(db, u).trim();
  if (t == $.component_reference) {
    let key = "";
    for (const id of db.ast.getDescendants(u, $.identifier)) {
      if (isDescendantOfSubscript(db, id, u, $)) continue;
      const part = readNodeText(db, id).trim();
      if (part.length == 0) continue;
      if (key.length > 0) key += ".";
      key += part;
    }
    return key;
  }
  return "";
}

/**
 * Resolves a raw component key (`y` or `p.v`) inside `prefix` (`"a."`), falling back to `rawKey`
 * if only the unprefixed name exists in `varNames`.
 */
function resolvePrefixedVarName(varNames: Array<string>, prefix: string, rawKey: string): string {
  if (rawKey.length == 0) return "";
  if (prefix.length > 0) {
    const prefixed = prefix + rawKey;
    if (findStrIndex(varNames, prefixed) >= 0) return prefixed;
  }
  return rawKey;
}

/**
 * Returns the effective clock domain of `varKey` (`""`, `DOMAIN_CONTINUOUS`, or clock partition string).
 */
function getEffectiveVarDomain(
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
  varKey: string,
): string {
  if (varKey.length == 0) return "";
  const idx = findStrIndex(varNames, varKey);
  if (idx < 0) return "";
  if (varIsParamConst[idx] as boolean) return "";
  const dom = varDomains[idx] as string;
  if (dom.length > 0) return dom;
  if (findStrIndex(contNames, varKey) >= 0) return DOMAIN_CONTINUOUS;
  return "";
}

/**
 * Assigns `dom` (either `DOMAIN_CONTINUOUS` or a clock partition) to `targetName` if currently unassigned.
 * Returns `true` if `varDomains` or `contNames` changed.
 */
function assignClockDomain(
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
  targetName: string,
  dom: string,
): boolean {
  if (targetName.length == 0 || dom.length == 0) return false;
  const idx = findStrIndex(varNames, targetName);
  if (idx < 0 || (varIsParamConst[idx] as boolean)) return false;
  if (dom == DOMAIN_CONTINUOUS) {
    if ((varDomains[idx] as string) == "" && findStrIndex(contNames, targetName) < 0) {
      pushUniqueStr(contNames, targetName);
      return true;
    }
    return false;
  }
  if ((varDomains[idx] as string) == "" && findStrIndex(contNames, targetName) < 0) {
    varDomains[idx] = dom;
    return true;
  }
  return false;
}

/**
 * Returns true if the document contains any synchronous clock keywords/operators, memoized per lint run.
 */
function docHasClockConstructs(db: CodeGraph, $: ModelicaGrammarSymbols): boolean {
  const docRoot = db.ast.getRootNode();
  if (docRoot == 0) return false;
  const span = db.ast.getTextSpan(docRoot);
  const cached = db.ast.getCachedByName(0x434c4b53 /* CLKS */, span);
  if (cached >= 0) return cached == 1;
  let has = false;
  for (const id of db.ast.getDescendants(docRoot, $.identifier)) {
    if (
      db.ast.textEquals(id, "Clock") ||
      db.ast.textEquals(id, "sample") ||
      db.ast.textEquals(id, "subSample") ||
      db.ast.textEquals(id, "superSample") ||
      db.ast.textEquals(id, "shiftSample") ||
      db.ast.textEquals(id, "backSample") ||
      db.ast.textEquals(id, "noClock") ||
      db.ast.textEquals(id, "hold") ||
      db.ast.textEquals(id, "previous")
    ) {
      has = true;
      break;
    }
  }
  db.ast.setCachedByName(0x434c4b53, span, has ? 1 : 0);
  return has;
}

/**
 * Returns the enclosing `when_equation`'s clock domain if `node` sits inside `when Clock(...) then ...`.
 */
function getEnclosingWhenClockDomain(
  db: CodeGraph,
  node: u32,
  $: ModelicaGrammarSymbols,
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
  encClass: u32,
  curPrefix: string,
): string {
  if ($.when_equation == 0) return "";
  for (const anc of db.ast.getAncestors(node, 0, encClass)) {
    if (anc == encClass) break;
    if (db.ast.getType(anc) == $.when_equation) {
      let condNode: u32 = 0;
      const fc = db.ast.getFirstChild(anc);
      if (fc != 0) {
        const sc = db.ast.getNextSibling(fc);
        if (sc != 0) condNode = sc;
      }
      if (condNode != 0) {
        const d = inferExprClockDomain(
          db,
          condNode,
          $,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
          encClass,
          "",
          curPrefix,
          0,
        );
        if (d.length > 0 && d != DOMAIN_CONTINUOUS) return d;
      }
    }
  }
  return "";
}

/**
 * Infers the clock domain string of `exprNode` (`""` = clock-polymorphic/unknown, `DOMAIN_CONTINUOUS` = continuous-time,
 * `"clk:..."` / `"sub(...)"` = concrete clock partition).
 */
function inferExprClockDomain(
  db: CodeGraph,
  exprNode: u32,
  $: ModelicaGrammarSymbols,
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
  encClass: u32,
  whenDom: string,
  curPrefix: string,
  depth: u32,
): string {
  if (exprNode == 0 || depth > 16) return "";
  const u = unwrapExpr(db, exprNode, $);
  if (u == 0) return "";
  const t = db.ast.getType(u);

  if (t == $.unsigned_integer || t == $.unsigned_real || t == $.number || t == $.string_literal) {
    return "";
  }

  if (t == $.identifier || t == $.component_reference) {
    if (db.ast.textEquals(u, "time")) return DOMAIN_CONTINUOUS;
    const rawKey = getComponentRefKey(db, u, $);
    if (rawKey.length == 0) return "";
    if (rawKey == "time") return DOMAIN_CONTINUOUS;
    const vName = resolvePrefixedVarName(varNames, curPrefix, rawKey);
    return getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, vName);
  }

  // Unary `+x` / `-x`
  const fc = db.ast.getFirstChild(u);
  if (fc != 0) {
    const sc = db.ast.getNextSibling(fc);
    if (sc != 0 && db.ast.getNextSibling(sc) == 0 && (db.ast.textEquals(fc, "-") || db.ast.textEquals(fc, "+"))) {
      return inferExprClockDomain(
        db,
        sc,
        $,
        varNames,
        varIsParamConst,
        varDomains,
        contNames,
        encClass,
        whenDom,
        curPrefix,
        depth + 1,
      );
    }
  }

  // Call expressions (`Clock(...)`, `sample(...)`, `subSample(...)`, `previous(...)`, `hold(...)`, `der(...)`)
  const fnName = getCallCalleeNode(db, u, $);
  if (fnName != 0) {
    if (db.ast.textEquals(fnName, "Clock") || db.ast.textEquals(fnName, ".Clock")) {
      const arg0 = getCallArg(db, u, 1, "interval", $);
      if (arg0 != 0) {
        const arg1 = getCallArg(db, u, 2, "resolution", $);
        if (arg1 != 0) {
          return "clk:" + stripWhitespace(readNodeText(db, arg0)) + "," + stripWhitespace(readNodeText(db, arg1));
        }
        return "clk:" + stripWhitespace(readNodeText(db, arg0));
      }
      return "clk:" + stripWhitespace(readNodeText(db, u));
    }
    if (db.ast.textEquals(fnName, "der")) {
      return DOMAIN_CONTINUOUS;
    }
    if (db.ast.textEquals(fnName, "hold")) {
      return DOMAIN_CONTINUOUS;
    }
    if (db.ast.textEquals(fnName, "noClock")) {
      return "";
    }
    if (db.ast.textEquals(fnName, "previous")) {
      const arg0 = getCallArg(db, u, 1, "u", $);
      if (arg0 != 0) {
        return inferExprClockDomain(
          db,
          arg0,
          $,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
          encClass,
          whenDom,
          curPrefix,
          depth + 1,
        );
      }
      return "";
    }
    if (db.ast.textEquals(fnName, "sample")) {
      const clkArg = getCallArg(db, u, 2, "clock", $);
      if (clkArg != 0) {
        const clkDom = inferExprClockDomain(
          db,
          clkArg,
          $,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
          encClass,
          whenDom,
          curPrefix,
          depth + 1,
        );
        if (clkDom.length > 0 && clkDom != DOMAIN_CONTINUOUS) return clkDom;
        const rawClk = getComponentRefKey(db, clkArg, $);
        if (rawClk.length > 0) {
          return "clkvar:" + resolvePrefixedVarName(varNames, curPrefix, rawClk);
        }
        return "clk:" + stripWhitespace(readNodeText(db, clkArg));
      }
      return whenDom;
    }
    if (
      db.ast.textEquals(fnName, "subSample") ||
      db.ast.textEquals(fnName, "superSample") ||
      db.ast.textEquals(fnName, "shiftSample") ||
      db.ast.textEquals(fnName, "backSample")
    ) {
      const factorArg = getCallArg(db, u, 2, "factor", $);
      const factorTxt = factorArg != 0 ? stripWhitespace(readNodeText(db, factorArg)) : "";
      // Inferred factor 0 adapts to the context clock domain.
      if (factorTxt == "0" || factorTxt == "-0" || factorTxt == "+0") {
        return "";
      }
      const sigArg = getCallArg(db, u, 1, "u", $);
      const baseDom =
        sigArg != 0
          ? inferExprClockDomain(
              db,
              sigArg,
              $,
              varNames,
              varIsParamConst,
              varDomains,
              contNames,
              encClass,
              whenDom,
              curPrefix,
              depth + 1,
            )
          : "";
      const fnTxt = readNodeText(db, fnName).trim();
      return fnTxt + "(" + (baseDom.length > 0 ? baseDom : "base") + "," + factorTxt + ")";
    }

    // Generic function call: propagate clock domain from arguments if non-empty
    const arg0 = getCallArg(db, u, 1, "", $);
    if (arg0 != 0) {
      return inferExprClockDomain(
        db,
        arg0,
        $,
        varNames,
        varIsParamConst,
        varDomains,
        contNames,
        encClass,
        whenDom,
        curPrefix,
        depth + 1,
      );
    }
    return "";
  }

  // Binary expression `left op right`
  if (fc != 0) {
    const op = db.ast.getNextSibling(fc);
    if (op != 0 && isBinaryClockOp(db, op)) {
      const rc = db.ast.getNextSibling(op);
      if (rc != 0 && db.ast.getNextSibling(rc) == 0) {
        const dL = inferExprClockDomain(
          db,
          fc,
          $,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
          encClass,
          whenDom,
          curPrefix,
          depth + 1,
        );
        const dR = inferExprClockDomain(
          db,
          rc,
          $,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
          encClass,
          whenDom,
          curPrefix,
          depth + 1,
        );
        if (dL.length > 0 && dL != DOMAIN_CONTINUOUS) return dL;
        if (dR.length > 0 && dR != DOMAIN_CONTINUOUS) return dR;
        if (dL == DOMAIN_CONTINUOUS || dR == DOMAIN_CONTINUOUS) return DOMAIN_CONTINUOUS;
        return "";
      }
    }
  }

  return "";
}

/**
 * Recursively collects scopes (inheritance + subcomponent instances), variable declarations,
 * and `der(...)` continuity markers for `clsNode` under dotted `prefix`.
 */
function collectClassVarsAndScopes(
  db: CodeGraph,
  clsNode: u32,
  $: ModelicaGrammarSymbols,
  prefix: string,
  depth: u32,
  scopeNodes: Array<u32>,
  scopePrefixes: Array<string>,
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
): void {
  if (clsNode == 0 || depth > 4) return;
  for (let i: i32 = 0; i < (scopeNodes.length as i32); i++) {
    if ((scopeNodes[i] as u32) == clsNode && (scopePrefixes[i] as string) == prefix) return;
  }
  scopeNodes.push(clsNode);
  scopePrefixes.push(prefix);

  // 0. Inherited base classes via extends_clause (sharing the same `prefix`)
  if ($.extends_clause != 0) {
    for (const ext of db.ast.getDescendants(clsNode, $.extends_clause)) {
      if (isDescendantOfInnerClass(db, ext, clsNode, $)) continue;
      let typeSpec = db.ast.getChildByFieldId(ext, "type_specifier");
      if (typeSpec == 0 && $.type_specifier != 0) {
        for (const ts of db.ast.getDescendants(ext, $.type_specifier)) {
          typeSpec = ts;
          break;
        }
      }
      if (typeSpec != 0) {
        const baseCls = findClassByName(db, typeSpec, $);
        if (baseCls != 0 && baseCls != clsNode) {
          collectClassVarsAndScopes(
            db,
            baseCls,
            $,
            prefix,
            depth + 1,
            scopeNodes,
            scopePrefixes,
            varNames,
            varIsParamConst,
            varDomains,
            contNames,
          );
        }
      }
    }
  }

  // 1. Immediate component declarations in `clsNode` (plus recursive subcomponent instances)
  for (const compClause of db.ast.getDescendants(clsNode, $.component_clause)) {
    if (isDescendantOfInnerClass(db, compClause, clsNode, $)) continue;
    const isParamOrConst =
      hasTypePrefix(db, compClause, "parameter", $) || hasTypePrefix(db, compClause, "constant", $);
    let typeSpec = db.ast.getChildByFieldId(compClause, "type_specifier");
    if (typeSpec == 0 && $.type_specifier != 0) {
      for (const ts of db.ast.getDescendants(compClause, $.type_specifier)) {
        typeSpec = ts;
        break;
      }
    }
    const subCls = typeSpec != 0 ? findClassByName(db, typeSpec, $) : 0;

    for (const decl of db.ast.getDescendants(compClause, $.declaration)) {
      if (isDescendantOfInnerClass(db, decl, clsNode, $)) continue;
      let idNode: u32 = 0;
      for (const id of db.ast.getDescendants(decl, $.identifier)) {
        idNode = id;
        break;
      }
      if (idNode == 0) continue;
      const vName = readNodeText(db, idNode).trim();
      if (vName.length == 0) continue;
      const fullName = prefix + vName;
      if (findStrIndex(varNames, fullName) < 0) {
        varNames.push(fullName);
        varIsParamConst.push(isParamOrConst);
        varDomains.push("");
      }
      if (subCls != 0 && subCls != clsNode && depth < 3) {
        collectClassVarsAndScopes(
          db,
          subCls,
          $,
          fullName + ".",
          depth + 1,
          scopeNodes,
          scopePrefixes,
          varNames,
          varIsParamConst,
          varDomains,
          contNames,
        );
      }
    }
  }

  // 2. Mark variables inside `der(v)` as explicitly continuous-time
  if ($.primary != 0) {
    for (const p of db.ast.getDescendants(clsNode, $.primary)) {
      if (isDescendantOfInnerClass(db, p, clsNode, $)) continue;
      const fn = getCallCalleeNode(db, p, $);
      if (fn != 0 && db.ast.textEquals(fn, "der")) {
        const arg0 = getCallArg(db, p, 1, "", $);
        if (arg0 != 0) {
          const rawKey = getComponentRefKey(db, arg0, $);
          const resolved = resolvePrefixedVarName(varNames, prefix, rawKey);
          pushUniqueStr(contNames, resolved);
        }
      }
    }
  }
  if ($.lhs_primary != 0) {
    for (const p of db.ast.getDescendants(clsNode, $.lhs_primary)) {
      if (isDescendantOfInnerClass(db, p, clsNode, $)) continue;
      const fn = getCallCalleeNode(db, p, $);
      const pFirst = db.ast.getFirstChild(p);
      const isDer =
        (fn != 0 && db.ast.textEquals(fn, "der")) ||
        (pFirst != 0 && db.ast.textEquals(pFirst, "der")) ||
        db.ast.startsWith(p, "der(") ||
        db.ast.startsWith(p, "der ");
      if (isDer) {
        for (const cr of db.ast.getDescendants(p, $.component_reference)) {
          const rawKey = getComponentRefKey(db, cr, $);
          if (rawKey.length > 0 && rawKey != "der") {
            const resolved = resolvePrefixedVarName(varNames, prefix, rawKey);
            pushUniqueStr(contNames, resolved);
            break;
          }
        }
      }
    }
  }
}

/**
 * Extracts `modification_expression` directly owned by a `modification` node.
 */
function getDirectModExpr(db: CodeGraph, mod: u32, $: ModelicaGrammarSymbols): u32 {
  if (mod == 0) return 0;
  let modExpr = db.ast.getChildByFieldId(mod, "modification_expression");
  if (modExpr == 0 && $.modification_expression != 0) {
    let mc = db.ast.getFirstChild(mod);
    while (mc != 0) {
      if (db.ast.getType(mc) == $.modification_expression) {
        modExpr = mc;
        break;
      }
      mc = db.ast.getNextSibling(mc);
    }
  }
  return modExpr;
}

/**
 * Collects variable declarations, `der(...)` continuity markers, and propagates clock domains
 * across component bindings, hierarchical subcomponents, simple equations, and `connect()` equations within `encClass`.
 */
function analyzeClassClocks(
  db: CodeGraph,
  encClass: u32,
  $: ModelicaGrammarSymbols,
  varNames: Array<string>,
  varIsParamConst: Array<boolean>,
  varDomains: Array<string>,
  contNames: Array<string>,
): void {
  if (encClass == 0) return;

  const scopeNodes = new Array<u32>();
  const scopePrefixes = new Array<string>();
  collectClassVarsAndScopes(
    db,
    encClass,
    $,
    "",
    0,
    scopeNodes,
    scopePrefixes,
    varNames,
    varIsParamConst,
    varDomains,
    contNames,
  );

  // Fixed-point propagation across bindings, modifications, simple equations, and connect equations (up to 6 passes)
  for (let iter = 0; iter < 6; iter++) {
    let changed = false;

    for (let s: i32 = 0; s < (scopeNodes.length as i32); s++) {
      const curCls = scopeNodes[s] as u32;
      const curPrefix = scopePrefixes[s] as string;

      // 3a. Component bindings (`Real y = expr;`, `Clock c = Clock(0.1);`) & instance modifications (`Sub a(u = expr);`)
      for (const compClause of db.ast.getDescendants(curCls, $.component_clause)) {
        if (isDescendantOfInnerClass(db, compClause, curCls, $)) continue;
        if (hasTypePrefix(db, compClause, "parameter", $) || hasTypePrefix(db, compClause, "constant", $)) {
          continue;
        }
        for (const decl of db.ast.getDescendants(compClause, $.declaration)) {
          if (isDescendantOfInnerClass(db, decl, curCls, $)) continue;
          let idNode: u32 = 0;
          for (const id of db.ast.getDescendants(decl, $.identifier)) {
            idNode = id;
            break;
          }
          if (idNode == 0) continue;
          const vName = readNodeText(db, idNode).trim();
          const fullName = curPrefix + vName;

          let mod = db.ast.getChildByFieldId(decl, "modification");
          if (mod == 0 && $.modification != 0) {
            let dc = db.ast.getFirstChild(decl);
            while (dc != 0) {
              if (db.ast.getType(dc) == $.modification) {
                mod = dc;
                break;
              }
              dc = db.ast.getNextSibling(dc);
            }
          }
          if (mod == 0) continue;

          const modExpr = getDirectModExpr(db, mod, $);
          if (modExpr != 0) {
            const dom = inferExprClockDomain(
              db,
              modExpr,
              $,
              varNames,
              varIsParamConst,
              varDomains,
              contNames,
              curCls,
              "",
              curPrefix,
              0,
            );
            if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, fullName, dom)) {
              changed = true;
            }
          }

          // Subcomponent instance modifications: e.g. `Sub a(u = sample(x, c1))`
          if ($.element_modification != 0) {
            for (const em of db.ast.getDescendants(mod, $.element_modification)) {
              let emMod = db.ast.getChildByFieldId(em, "modification");
              if (emMod == 0 && $.modification != 0) {
                let ec = db.ast.getFirstChild(em);
                while (ec != 0) {
                  if (db.ast.getType(ec) == $.modification) {
                    emMod = ec;
                    break;
                  }
                  ec = db.ast.getNextSibling(ec);
                }
              }
              const emExpr = getDirectModExpr(db, emMod, $);
              if (emExpr == 0) continue;

              // Build dotted path from outer element_modifications inside `mod`
              const segs = new Array<string>();
              for (const anc of db.ast.getAncestors(em, 0, mod)) {
                if (anc == mod) break;
                if (db.ast.getType(anc) == $.element_modification) {
                  let nNode = db.ast.getChildByFieldId(anc, "name");
                  if (nNode == 0 && $.name != 0) {
                    let ac = db.ast.getFirstChild(anc);
                    while (ac != 0) {
                      if (db.ast.getType(ac) == $.name || db.ast.getType(ac) == $.identifier) {
                        nNode = ac;
                        break;
                      }
                      ac = db.ast.getNextSibling(ac);
                    }
                  }
                  if (nNode != 0) {
                    const segTxt = stripWhitespace(readNodeText(db, nNode));
                    if (segTxt.length > 0) segs.push(segTxt);
                  }
                }
              }
              if (segs.length == 0) continue;
              let subPath = "";
              for (let k: i32 = (segs.length as i32) - 1; k >= 0; k--) {
                if (subPath.length > 0) subPath += ".";
                subPath += segs[k] as string;
              }
              const targetName = fullName + "." + subPath;
              const dom = inferExprClockDomain(
                db,
                emExpr,
                $,
                varNames,
                varIsParamConst,
                varDomains,
                contNames,
                curCls,
                "",
                curPrefix,
                0,
              );
              if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, targetName, dom)) {
                changed = true;
              }
            }
          }
        }
      }

      // 3b. Simple equations (`lhs = rhs;` outside `initial equation` and `annotation_clause`)
      if ($.simple_equation != 0) {
        for (const eq of db.ast.getDescendants(curCls, $.simple_equation)) {
          if (isDescendantOfInnerClass(db, eq, curCls, $)) continue;
          let skipEq = false;
          for (const anc of db.ast.getAncestors(eq, 0, curCls)) {
            if (anc == curCls) break;
            const at = db.ast.getType(anc);
            if (at == $.annotation_clause || (at == $.equation_section && db.ast.startsWith(anc, "initial"))) {
              skipEq = true;
              break;
            }
          }
          if (skipEq) continue;

          let lhs = db.ast.getChildByFieldId(eq, "lhs");
          let rhs = db.ast.getChildByFieldId(eq, "rhs");
          if (lhs == 0) lhs = db.ast.getFirstChild(eq);
          if (rhs == 0) {
            let seenEq = false;
            let sib = db.ast.getFirstChild(eq);
            while (sib != 0) {
              if (db.ast.textEquals(sib, "=")) seenEq = true;
              else if (seenEq && db.ast.getType(sib) != 0) {
                rhs = sib;
                break;
              }
              sib = db.ast.getNextSibling(sib);
            }
          }
          if (lhs == 0 || rhs == 0) continue;

          const whenDom = getEnclosingWhenClockDomain(
            db,
            eq,
            $,
            varNames,
            varIsParamConst,
            varDomains,
            contNames,
            curCls,
            curPrefix,
          );
          const lName = resolvePrefixedVarName(varNames, curPrefix, getComponentRefKey(db, lhs, $));
          const rName = resolvePrefixedVarName(varNames, curPrefix, getComponentRefKey(db, rhs, $));

          if (lName.length > 0) {
            let dR = inferExprClockDomain(
              db,
              rhs,
              $,
              varNames,
              varIsParamConst,
              varDomains,
              contNames,
              curCls,
              whenDom,
              curPrefix,
              0,
            );
            if (dR == "" && whenDom.length > 0) dR = whenDom;
            if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, lName, dR)) {
              changed = true;
            }
          }
          if (rName.length > 0) {
            let dL = inferExprClockDomain(
              db,
              lhs,
              $,
              varNames,
              varIsParamConst,
              varDomains,
              contNames,
              curCls,
              whenDom,
              curPrefix,
              0,
            );
            if (dL == "" && whenDom.length > 0) dL = whenDom;
            if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, rName, dL)) {
              changed = true;
            }
          }
        }
      }

      // 3c. Connect equations (`connect(lhs, rhs);` outside `initial equation` and `annotation_clause`)
      if ($.connect_equation != 0) {
        for (const conn of db.ast.getDescendants(curCls, $.connect_equation)) {
          if (isDescendantOfInnerClass(db, conn, curCls, $)) continue;
          let skipConn = false;
          for (const anc of db.ast.getAncestors(conn, 0, curCls)) {
            if (anc == curCls) break;
            const at = db.ast.getType(anc);
            if (at == $.annotation_clause || (at == $.equation_section && db.ast.startsWith(anc, "initial"))) {
              skipConn = true;
              break;
            }
          }
          if (skipConn) continue;

          let lhs = db.ast.getChildByFieldId(conn, "lhs");
          let rhs = db.ast.getChildByFieldId(conn, "rhs");
          if ((lhs == 0 || rhs == 0) && $.component_reference != 0) {
            let count: u32 = 0;
            for (const cr of db.ast.getDescendants(conn, $.component_reference)) {
              if (count == 0 && lhs == 0) lhs = cr;
              else if (count == 1 && rhs == 0) rhs = cr;
              count++;
              if (count >= 2) break;
            }
          }
          if (lhs == 0 || rhs == 0) continue;

          const whenDom = getEnclosingWhenClockDomain(
            db,
            conn,
            $,
            varNames,
            varIsParamConst,
            varDomains,
            contNames,
            curCls,
            curPrefix,
          );
          const lName = resolvePrefixedVarName(varNames, curPrefix, getComponentRefKey(db, lhs, $));
          const rName = resolvePrefixedVarName(varNames, curPrefix, getComponentRefKey(db, rhs, $));

          let dL = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, lName);
          let dR = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, rName);
          if (dL == "" && whenDom.length > 0) dL = whenDom;
          if (dR == "" && whenDom.length > 0) dR = whenDom;

          if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, lName, dR)) {
            changed = true;
          }
          if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, rName, dL)) {
            changed = true;
          }

          // Composite connector fields (`connect(a.p, b.p)` propagates across `a.p.<f>` <-> `b.p.<f>`)
          if (lName.length > 0 && rName.length > 0) {
            const lDot = lName + ".";
            const rDot = rName + ".";
            for (let vi: i32 = 0; vi < (varNames.length as i32); vi++) {
              const lField = varNames[vi] as string;
              if (!lField.startsWith(lDot)) continue;
              const suffix = lField.slice(lDot.length);
              const rField = rDot + suffix;
              if (findStrIndex(varNames, rField) < 0) continue;
              const dLF = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, lField);
              const dRF = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, rField);
              if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, lField, dRF)) {
                changed = true;
              }
              if (assignClockDomain(varNames, varIsParamConst, varDomains, contNames, rField, dLF)) {
                changed = true;
              }
            }
          }
        }
      }
    }

    if (!changed) break;
  }
}

/**
 * Checks if a binary expression, simple equation, or `connect()` equation mixes signals
 * from different clock domains (or mixes clocked and continuous signals).
 */
export function hasMixedClockDomains(db: CodeGraph, exprNode: u32, $: ModelicaGrammarSymbols): boolean {
  for (const anc of db.ast.getAncestors(exprNode, 0)) {
    const at = db.ast.getType(anc);
    if (($.annotation != 0 && at == $.annotation) || ($.annotation_clause != 0 && at == $.annotation_clause)) {
      return false;
    }
    if (at == $.equation_section && db.ast.startsWith(anc, "initial")) {
      return false;
    }
    if (at == $.primary || at == $.function_call) {
      const fn = getCallCalleeNode(db, anc, $);
      if (fn != 0 && db.ast.textEquals(fn, "Clock")) return false;
    }
  }

  const nodeType = db.ast.getType(exprNode);

  if ($.connect_equation != 0 && nodeType == $.connect_equation) {
    if (!docHasClockConstructs(db, $)) return false;
    let lhs = db.ast.getChildByFieldId(exprNode, "lhs");
    let rhs = db.ast.getChildByFieldId(exprNode, "rhs");
    if ((lhs == 0 || rhs == 0) && $.component_reference != 0) {
      let count: u32 = 0;
      for (const cr of db.ast.getDescendants(exprNode, $.component_reference)) {
        if (count == 0 && lhs == 0) lhs = cr;
        else if (count == 1 && rhs == 0) rhs = cr;
        count++;
        if (count >= 2) break;
      }
    }
    if (lhs == 0 || rhs == 0) return false;

    const encClass = getEnclosingClass(db, exprNode, $);
    const varNames = new Array<string>();
    const varIsParamConst = new Array<boolean>();
    const varDomains = new Array<string>();
    const contNames = new Array<string>();
    analyzeClassClocks(db, encClass, $, varNames, varIsParamConst, varDomains, contNames);
    const whenDom =
      encClass != 0
        ? getEnclosingWhenClockDomain(db, exprNode, $, varNames, varIsParamConst, varDomains, contNames, encClass, "")
        : "";

    const dLeft = inferExprClockDomain(
      db,
      lhs,
      $,
      varNames,
      varIsParamConst,
      varDomains,
      contNames,
      encClass,
      whenDom,
      "",
      0,
    );
    const dRight = inferExprClockDomain(
      db,
      rhs,
      $,
      varNames,
      varIsParamConst,
      varDomains,
      contNames,
      encClass,
      whenDom,
      "",
      0,
    );
    if (dLeft.length > 0 && dRight.length > 0 && dLeft != dRight) {
      return true;
    }

    const lKey = getComponentRefKey(db, lhs, $);
    const rKey = getComponentRefKey(db, rhs, $);
    if (lKey.length > 0 && rKey.length > 0) {
      const lDot = lKey + ".";
      const rDot = rKey + ".";
      for (let vi: i32 = 0; vi < (varNames.length as i32); vi++) {
        const lField = varNames[vi] as string;
        if (!lField.startsWith(lDot)) continue;
        const rField = rDot + lField.slice(lDot.length);
        if (findStrIndex(varNames, rField) < 0) continue;
        const dLF = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, lField);
        const dRF = getEffectiveVarDomain(varNames, varIsParamConst, varDomains, contNames, rField);
        if (dLF.length > 0 && dRF.length > 0 && dLF != dRF) {
          return true;
        }
      }
    }
    return false;
  }

  if ($.simple_equation != 0 && nodeType == $.simple_equation) {
    if (!docHasClockConstructs(db, $)) return false;
    let lhs = db.ast.getChildByFieldId(exprNode, "lhs");
    let rhs = db.ast.getChildByFieldId(exprNode, "rhs");
    if (lhs == 0) lhs = db.ast.getFirstChild(exprNode);
    if (rhs == 0) {
      let seenEq = false;
      let sib = db.ast.getFirstChild(exprNode);
      while (sib != 0) {
        if (db.ast.textEquals(sib, "=")) seenEq = true;
        else if (seenEq && db.ast.getType(sib) != 0) {
          rhs = sib;
          break;
        }
        sib = db.ast.getNextSibling(sib);
      }
    }
    if (lhs == 0 || rhs == 0) return false;

    const encClass = getEnclosingClass(db, exprNode, $);
    const varNames = new Array<string>();
    const varIsParamConst = new Array<boolean>();
    const varDomains = new Array<string>();
    const contNames = new Array<string>();
    analyzeClassClocks(db, encClass, $, varNames, varIsParamConst, varDomains, contNames);
    const whenDom =
      encClass != 0
        ? getEnclosingWhenClockDomain(db, exprNode, $, varNames, varIsParamConst, varDomains, contNames, encClass, "")
        : "";

    const dLeft = inferExprClockDomain(
      db,
      lhs,
      $,
      varNames,
      varIsParamConst,
      varDomains,
      contNames,
      encClass,
      whenDom,
      "",
      0,
    );
    const dRight = inferExprClockDomain(
      db,
      rhs,
      $,
      varNames,
      varIsParamConst,
      varDomains,
      contNames,
      encClass,
      whenDom,
      "",
      0,
    );
    if (dLeft.length > 0 && dRight.length > 0 && dLeft != dRight) {
      return true;
    }
    if (dLeft.length > 0 && dRight.length == 0 && whenDom.length > 0 && dLeft != whenDom) {
      return true;
    }
    return false;
  }

  let unwrapped = exprNode;
  while (unwrapped != 0 && db.ast.getChildCount(unwrapped) == 1) {
    unwrapped = db.ast.getFirstChild(unwrapped);
  }
  if (unwrapped == 0 || db.ast.getChildCount(unwrapped) != 3) return false;
  const left = db.ast.getFirstChild(unwrapped);
  if (left == 0) return false;
  const op = db.ast.getNextSibling(left);
  if (op == 0 || !isBinaryClockOp(db, op)) return false;
  const right = db.ast.getNextSibling(op);
  if (right == 0) return false;

  if (!docHasClockConstructs(db, $)) return false;

  const encClass = getEnclosingClass(db, exprNode, $);
  const varNames = new Array<string>();
  const varIsParamConst = new Array<boolean>();
  const varDomains = new Array<string>();
  const contNames = new Array<string>();
  analyzeClassClocks(db, encClass, $, varNames, varIsParamConst, varDomains, contNames);
  const whenDom =
    encClass != 0
      ? getEnclosingWhenClockDomain(db, exprNode, $, varNames, varIsParamConst, varDomains, contNames, encClass, "")
      : "";

  const dLeft = inferExprClockDomain(
    db,
    left,
    $,
    varNames,
    varIsParamConst,
    varDomains,
    contNames,
    encClass,
    whenDom,
    "",
    0,
  );
  const dRight = inferExprClockDomain(
    db,
    right,
    $,
    varNames,
    varIsParamConst,
    varDomains,
    contNames,
    encClass,
    whenDom,
    "",
    0,
  );

  if (dLeft.length > 0 && dRight.length > 0 && dLeft != dRight) {
    return true;
  }

  // Fallback for direct `sample(..., Clock(...)) + previous(unclocked)` when `x` has no explicit `der(x)`
  let leftClockArg: u32 = 0;
  let leftHasPrevious = false;
  for (const p of db.ast.getDescendants(left, $.primary)) {
    const fnName = getCallCalleeNode(db, p, $);
    if (fnName != 0) {
      if (db.ast.textEquals(fnName, "Clock")) {
        for (const arg of db.ast.getDescendants(p, $.function_argument)) {
          leftClockArg = arg;
          break;
        }
      } else if (db.ast.textEquals(fnName, "previous")) {
        leftHasPrevious = true;
      }
    }
  }

  let rightClockArg: u32 = 0;
  let rightHasPrevious = false;
  for (const p of db.ast.getDescendants(right, $.primary)) {
    const fnName = getCallCalleeNode(db, p, $);
    if (fnName != 0) {
      if (db.ast.textEquals(fnName, "Clock")) {
        for (const arg of db.ast.getDescendants(p, $.function_argument)) {
          rightClockArg = arg;
          break;
        }
      } else if (db.ast.textEquals(fnName, "previous")) {
        rightHasPrevious = true;
      }
    }
  }

  if (leftClockArg != 0 && rightClockArg != 0) {
    return !db.ast.textEqualsNode(leftClockArg, rightClockArg);
  }
  if (leftClockArg != 0 && rightHasPrevious && (dRight.length == 0 || dRight != dLeft)) {
    return true;
  }
  if (rightClockArg != 0 && leftHasPrevious && (dLeft.length == 0 || dLeft != dRight)) {
    return true;
  }
  return false;
}

/**
 * Checks if the second positional (or `factor=`) argument of subSample/superSample/shiftSample/backSample
 * is negative or non-integer. Factor `0` means an inferred factor per MLS §16.3 and is valid.
 */
export function hasNonPositiveSampleFactor(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): boolean {
  const secondArg = getCallArg(db, callNode, 2, "factor", $);
  if (secondArg == 0) return false;

  const txt = stripWhitespace(readNodeText(db, secondArg));
  if (txt == "0" || txt == "-0" || txt == "+0") return false;
  if (txt.startsWith("-")) return true;

  // Non-integer literal (Real, Boolean, String)
  if ($.unsigned_real != 0) {
    let hasId = false;
    for (const _id of db.ast.getDescendants(secondArg, $.identifier)) {
      hasId = true;
      break;
    }
    if (!hasId) {
      for (const _ur of db.ast.getDescendants(secondArg, $.unsigned_real)) {
        return true;
      }
      if (db.ast.getType(secondArg) == $.unsigned_real) return true;
      if ($.string_literal != 0) {
        for (const _sl of db.ast.getDescendants(secondArg, $.string_literal)) {
          return true;
        }
      }
      if (txt == "true" || txt == "false") return true;
    }
  }

  const exprType = inferExprType(db, secondArg, $);
  if (exprType == TYPE_REAL || exprType == TYPE_BOOLEAN || exprType == TYPE_STRING) {
    return true;
  }

  return false;
}

/**
 * Checks if previous() is applied to 'time', a literal, a parameter/constant, or an unclocked continuous variable
 * (including dotted subcomponent variables such as `a.y`).
 */
export function isPreviousOnNonClocked(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): boolean {
  let firstArg: u32 = 0;
  for (const arg of db.ast.getDescendants(callNode, $.function_argument)) {
    firstArg = arg;
    break;
  }
  if (firstArg == 0) return false;
  if (db.ast.textEquals(firstArg, "time")) return true;

  let argId: u32 = 0;
  for (const id of db.ast.getDescendants(firstArg, $.identifier)) {
    argId = id;
    break;
  }
  if (argId == 0) {
    // Reject pure literals such as previous(1.0)
    for (const _num of db.ast.getDescendants(firstArg, $.unsigned_number)) {
      return true;
    }
    return false;
  }
  if (db.ast.textEquals(argId, "time")) return true;

  const encClass = getEnclosingClass(db, callNode, $);
  if (encClass == 0) return false;

  const argKey = getComponentRefKey(db, firstArg, $);
  if (argKey.length > 0) {
    const varNames = new Array<string>();
    const varIsParamConst = new Array<boolean>();
    const varDomains = new Array<string>();
    const contNames = new Array<string>();
    analyzeClassClocks(db, encClass, $, varNames, varIsParamConst, varDomains, contNames);
    const idx = findStrIndex(varNames, argKey);
    if (idx >= 0) {
      if (varIsParamConst[idx] as boolean) return true;
      if ((varDomains[idx] as string) == "" && findStrIndex(contNames, argKey) >= 0) {
        return true;
      }
      return false;
    }
  }

  const decl = findDeclInClass(db, encClass, argId, $);
  if (decl == 0) return false;
  let compClause: u32 = 0;
  for (const anc of db.ast.getAncestors(decl, 0, encClass)) {
    if (db.ast.getType(anc) == $.component_clause) {
      compClause = anc;
      break;
    }
  }
  if (compClause == 0) return false;
  if (hasTypePrefix(db, compClause, "parameter", $) || hasTypePrefix(db, compClause, "constant", $)) {
    return true;
  }
  return false;
}

/**
 * Checks if an impure function is called inside a pure (non-impure) function.
 */
function isInsidePureOperator(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): boolean {
  for (const anc of db.ast.getAncestors(callNode, 0)) {
    const t = db.ast.getType(anc);
    if (t == $.function_call || t == $.primary || t == $.lhs_primary) {
      if (
        db.ast.startsWith(anc, "pure(") ||
        db.ast.startsWith(anc, "pure ") ||
        db.ast.startsWith(anc, "pure\t") ||
        db.ast.startsWith(anc, "pure\n")
      ) {
        return true;
      }
      const ancCallee = getCallCalleeNode(db, anc, $);
      if (ancCallee != 0 && db.ast.textEquals(ancCallee, "pure")) {
        return true;
      }
    }
  }
  return false;
}

export function isImpureCalledInPureFunction(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (isInsidePureOperator(db, callNode, $)) return false;
  const name = getCallCalleeNode(db, callNode, $);
  if (name == 0) return false;
  const callerCls = getEnclosingClass(db, callNode, $);
  if (callerCls == 0) return false;
  if (!isClassKind(db, callerCls, "function") || isClassKind(db, callerCls, "impure")) return false;
  const calledCls = findClassByName(db, name, $);
  if (calledCls == 0) return false;
  return isClassKind(db, calledCls, "impure");
}

/**
 * Checks if an impure function is called inside a continuous equation_section (outside when_equation and initial equation).
 */
export function isImpureCalledInEquationSection(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (isInsidePureOperator(db, callNode, $)) return false;
  let inEqSec = false;
  for (const anc of db.ast.getAncestors(callNode, 0)) {
    const t = db.ast.getType(anc);
    if (t == $.when_equation) return false;
    if (t == $.equation_section) {
      if (db.ast.startsWith(anc, "initial")) return false;
      inEqSec = true;
    }
  }
  if (!inEqSec) return false;
  const name = getCallCalleeNode(db, callNode, $);
  if (name == 0) return false;
  const calledCls = findClassByName(db, name, $);
  if (calledCls == 0) return false;
  return isClassKind(db, calledCls, "impure");
}

/**
 * Extracts a direct argument of `callNode` by either 1-based positional index `posIndex` (skipping
 * any `named_argument` slots) or by named argument name `namedKey`.
 */
function getCallArg(db: CodeGraph, callNode: u32, posIndex: u32, namedKey: string, $: ModelicaGrammarSymbols): u32 {
  if (callNode == 0) return 0;
  if ($.named_argument != 0 && namedKey.length > 0) {
    for (const na of db.ast.getDescendants(callNode, $.named_argument)) {
      let innerCall: u32 = 0;
      for (const anc of db.ast.getAncestors(na, 0, callNode)) {
        if (anc == na) continue;
        if (anc == callNode) break;
        const t = db.ast.getType(anc);
        if (t == $.function_call || (t == $.primary && getCallCalleeNode(db, anc, $) != 0)) {
          innerCall = anc;
          break;
        }
      }
      if (innerCall != 0) continue;
      let nameId = db.ast.getChildByFieldId(na, "name");
      if (nameId == 0) {
        for (const id of db.ast.getDescendants(na, $.identifier)) {
          nameId = id;
          break;
        }
      }
      if (nameId != 0 && db.ast.textEquals(nameId, namedKey)) {
        const val = db.ast.getChildByFieldId(na, "value");
        if (val != 0) return val;
        let last: u32 = 0;
        let ch = db.ast.getFirstChild(na);
        while (ch != 0) {
          last = ch;
          ch = db.ast.getNextSibling(ch);
        }
        return last;
      }
    }
  }
  if ($.function_argument != 0 && posIndex > 0) {
    let idx: u32 = 0;
    for (const arg of db.ast.getDescendants(callNode, $.function_argument)) {
      let isNamedOrNested = false;
      for (const anc of db.ast.getAncestors(arg, 0, callNode)) {
        if (anc == arg) continue;
        if (anc == callNode) break;
        const t = db.ast.getType(anc);
        if ($.named_argument != 0 && t == $.named_argument) {
          isNamedOrNested = true;
          break;
        }
        if (t == $.function_call || (t == $.primary && getCallCalleeNode(db, anc, $) != 0)) {
          isNamedOrNested = true;
          break;
        }
      }
      if (isNamedOrNested) continue;
      idx++;
      if (idx == posIndex) return arg;
    }
  }
  return 0;
}

/**
 * Checks if a `transition(from, to, condition, immediate, reset, synchronize, priority)` call
 * (MLS §17.3.2) has an invalid priority (<= 0) or duplicate priority from the same source state.
 */
export function getInvalidTransitionPriorityNode(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): u32 {
  const name = getCallCalleeNode(db, callNode, $);
  if (name == 0 || !db.ast.textEquals(name, "transition")) return 0;

  // MLS §17.3.2: parameter 7 is `priority` (parameter 4 is `immediate`).
  const prioArg = getCallArg(db, callNode, 7, "priority", $);
  if (prioArg != 0 && (db.ast.textEquals(prioArg, "0") || db.ast.startsWith(prioArg, "-"))) {
    return prioArg;
  }

  const fromArg = getCallArg(db, callNode, 1, "from", $);
  if (fromArg != 0 && prioArg != 0 && $.equation_section != 0) {
    for (const anc of db.ast.getAncestors(callNode, 0)) {
      if (db.ast.getType(anc) == $.equation_section) {
        for (const fc of db.ast.getDescendants(anc, $.function_call)) {
          if (fc == callNode) continue;
          const fn = getCallCalleeNode(db, fc, $);
          if (fn == 0 || !db.ast.textEquals(fn, "transition")) continue;
          const from2 = getCallArg(db, fc, 1, "from", $);
          const prio2 = getCallArg(db, fc, 7, "priority", $);
          if (
            from2 != 0 &&
            prio2 != 0 &&
            db.ast.textEqualsNode(fromArg, from2) &&
            db.ast.textEqualsNode(prioArg, prio2)
          ) {
            return prioArg;
          }
        }
        break;
      }
    }
  }
  return 0;
}

/**
 * Checks if firstTick() or interval() is applied to continuous 'time', a numeric literal, or a parameter/constant variable.
 */
export function getNonClockedOperatorArgNode(db: CodeGraph, callNode: u32, $: ModelicaGrammarSymbols): u32 {
  let firstArg: u32 = 0;
  for (const arg of db.ast.getDescendants(callNode, $.function_argument)) {
    firstArg = arg;
    break;
  }
  if (firstArg == 0) return 0;
  if (isPreviousOnNonClocked(db, callNode, $)) return firstArg;
  for (const _num of db.ast.getDescendants(firstArg, $.unsigned_number)) {
    let hasId = false;
    for (const _id of db.ast.getDescendants(firstArg, $.identifier)) {
      hasId = true;
      break;
    }
    if (!hasId) return firstArg;
  }
  return 0;
}
