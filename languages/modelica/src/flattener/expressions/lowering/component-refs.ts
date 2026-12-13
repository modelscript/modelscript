// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import {
  ArenaDAEPrinter,
  DAEBuilder,
  evaluateConstantArenaExpression,
  inferArenaExprVarType,
  matchVarPath,
  Variability,
  VarType,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../errors.js";
import { getElementDiagRange } from "../../support/range-utils.js";
import { getFlatteningState, getNamedArrayShape, type FlatteningState } from "../../support/state.js";
import type { ComponentInstanceData, FlattenerCstNode, LoweringContext } from "../../types.js";
import {
  evalArithmeticText,
  evaluateCSTNumber,
  expandVarToArrayCtor,
  extractBindingExprFromDeclCst,
  flattenColonNodes,
  getBaseEnumSymbol,
  getCompDeclSubEnumInfo,
  getDaeArrayDimCount,
  getDaeDimSize,
  getEnumLiteralIndex,
  getSymbolEnumLiterals,
  getVarPrefixSet,
  isAsciiIdentifier,
  lookupDbConstant,
  parseEnumLiteralsText,
  parseStandaloneExpressionCst,
  resolveEnumType,
  resolveScopedName,
  stripArraySubscripts,
  stripLeadingDots,
  stripOuterDoubleQuotes,
  stripOuterSingleQuotes,
} from "../cst-utils.js";
import { addArenaValueAsExpr, evalDaeExpr } from "../eval.js";
import { getSymbolQualifiedName } from "../functions.js";

import {
  asDaeExt,
  asFlattenerExt,
  cstHasTokenText,
  findLastItem,
  getDaeExtMeta,
  getModArgs,
  toDiagnosticRange,
} from "./helpers.js";
import { tryLowerSlicedCref } from "./subscripts-and-slices.js";
import type { EffectiveModLike, LowererDaeExt, LowerExprFn, ModArgLike, ScopeDataLike } from "./types.js";

export function lowerComponentRefCSTExpression(
  node: SyntaxNode,
  dae: DAEBuilder,
  ctx: LoweringContext,
  state: FlatteningState,
  lowerExpr: LowerExprFn,
): number | null {
  const { prefix = "", substitutions, imports, db, flattener, noArrayExpand, isAssignmentLhs } = ctx;
  const isLocalComponentIdent = (ident: string): boolean => {
    if (substitutions?.has(ident)) return true;
    const curClassId = flattener?.currentClassId;
    if (curClassId == null || !db) return false;
    const instIds = db.query<SymbolId[]>("instantiate", curClassId);
    return (
      instIds?.some((id) => {
        const s = db.symbol(id);
        return s && (s.kind === "Component" || s.kind === "Variable") && s.name === ident;
      }) ?? false
    );
  };
  const type = node.type;
  // ============================================================================
  // Identifier, Name & Multi-Dimensional Component Reference Lowering
  // ============================================================================
  // Identifier / Name / Component Reference
  if (
    type === "identifier" ||
    type === "name" ||
    type === "component_reference" ||
    (node.childCount === 0 && isAsciiIdentifier(node.text?.trim() ?? ""))
  ) {
    let rawName = node.text.trim();
    let alreadyScoped = false;
    // 1. Check active loop/comprehension/function-inlining substitution bindings first
    if (substitutions && substitutions.has(rawName)) {
      const sVal = substitutions.get(rawName)!;
      if (typeof sVal === "number") {
        return Number.isInteger(sVal) ? dae.addIntLiteral(sVal) : dae.addRealLiteral(sVal);
      }
      if (typeof sVal === "string" && sVal.startsWith("expr:")) {
        return Number(sVal.slice(5));
      }
      if (sVal === "true" || sVal === "false") {
        return dae.addExpression(ExprKind.BoolLiteral, sVal === "true" ? 1 : 0);
      }
      if (typeof sVal === "string" && sVal.includes(".")) {
        const lastDot = sVal.lastIndexOf(".");
        const pfx = sVal.slice(0, lastDot);
        const lit = sVal.slice(lastDot + 1);
        const scopeId =
          flattener?.currentClassId ?? flattener?.currentRootClassId ?? getFlatteningState(dae).currentClassId;
        const enumInfo = resolveEnumType(pfx, scopeId, db);
        if (enumInfo) {
          const idx = enumInfo.literals.indexOf(lit);
          if (idx >= 0) {
            let qual = enumInfo.qual;
            const rootName =
              (flattener?.currentRootClassId && db ? db.symbol(flattener.currentRootClassId)?.name : "") ||
              asDaeExt(dae).className;
            if (!dae.extensionMetadata?.["isOldFrontend"] && rootName && qual.startsWith(`${rootName}.`)) {
              qual = qual.slice(rootName.length + 1);
            }
            return dae.addEnumLiteral(idx + 1, `${qual}.${lit}`);
          }
        }
      }
      return dae.addExpression(ExprKind.Name, dae.interner.intern(sVal));
    }
    if (flattener?.activeLoopVars?.has(rawName)) {
      return dae.addExpression(ExprKind.Name, dae.interner.intern(rawName));
    }

    // 2. Decompose structured `component_reference` CST into dot-separated segments (`rawParts`),
    //    evaluating each subscript as a scalar index, `:` slice, `1:N` range, vector index, or boolean mask.
    if (type === "component_reference") {
      interface RawPartSubscript {
        node: SyntaxNode | null;
        text: string;
        isSlice: boolean;
        values: number[];
        scalarText?: string | undefined;
        isRealSub?: boolean | undefined;
      }
      interface RawPart {
        ident: string;
        hasSubscripts: boolean;
        subscripts: RawPartSubscript[];
      }
      const rawParts: RawPart[] = [];
      let currentIdent = "";
      for (const child of node.children || []) {
        const cType = child.type;
        const cText = child.text?.trim() ?? "";
        if (cType === "identifier" || cType === "property" || cType === "name") {
          currentIdent = cText;
          rawParts.push({ ident: currentIdent, hasSubscripts: false, subscripts: [] });
        } else if (cType === "array_subscripts" && rawParts.length > 0) {
          const lastPart = rawParts[rawParts.length - 1]!;
          lastPart.hasSubscripts = true;
          for (const sub of child.children || []) {
            if (sub.type === "subscript") {
              const expr = sub.children?.find((k) => k.type === "expression") ?? sub;
              const subText = expr.text?.trim() ?? "";

              let isConnRef = false;
              let currP = node.parent;
              while (currP) {
                const pType = currP.type;
                if (pType === "connect_equation" || pType === "connect_clause" || pType === "ConnectEquation") {
                  isConnRef = true;
                  break;
                }
                if (
                  (pType === "primary" || pType === "function_call" || pType === "FunctionCall") &&
                  (currP.child(0)?.text?.trim() === "inStream" || currP.child(0)?.text?.trim() === "actualStream")
                ) {
                  isConnRef = true;
                  break;
                }
                if (pType === "function_call_args" || pType === "FunctionCallArgs") {
                  const c0 = currP.parent?.child(0)?.text?.trim();
                  if (c0 === "inStream" || c0 === "actualStream") {
                    isConnRef = true;
                    break;
                  }
                }
                if (pType === "simple_equation" || pType?.endsWith("_equation") || pType === "component_clause") {
                  break;
                }
                currP = currP.parent;
              }

              if (isConnRef) {
                const collectConnSubscriptRefs = (rootNode: SyntaxNode): string[] => {
                  const refs: string[] = [];
                  const stack: SyntaxNode[] = [rootNode];
                  while (stack.length > 0) {
                    const cur = stack.pop()!;
                    if (cur.type === "function_call") {
                      const argsNode = cur.children?.find((c) => c.type === "function_call_args");
                      if (argsNode) stack.push(argsNode);
                      continue;
                    }
                    if (cur.type === "component_reference") {
                      const fullText = stripArraySubscripts(cur.text?.trim() ?? "").replace(/\s+/g, "");
                      if (fullText) refs.push(fullText);
                      for (const ch of cur.children || []) {
                        if (ch.type === "array_subscripts") stack.push(ch);
                      }
                      continue;
                    }
                    if (cur.type === "identifier" || (cur.childCount === 0 && isAsciiIdentifier(cur.text))) {
                      const t = cur.text.trim();
                      if (t) refs.push(t);
                      continue;
                    }
                    for (let i = cur.childCount - 1; i >= 0; i--) {
                      const ch = cur.child(i);
                      if (ch) stack.push(ch);
                    }
                  }
                  return refs;
                };
                const idMatches = collectConnSubscriptRefs(expr ?? sub);
                if (idMatches.length > 0) {
                  for (const idm of idMatches) {
                    if (
                      idm === "true" ||
                      idm === "false" ||
                      idm === "end" ||
                      idm === "if" ||
                      idm === "then" ||
                      idm === "else" ||
                      idm === "elseif" ||
                      substitutions?.has(idm) ||
                      flattener?.activeLoopVars?.has(idm)
                    )
                      continue;
                    let isLoop = false;
                    let p = node?.parent;
                    while (p) {
                      if (p.type === "for_equation" || p.type === "for_statement") {
                        const indicesNode = (p.children || []).find((c) => c.type === "for_indices");
                        const forIndices = (indicesNode?.children || []).filter((c) => c.type === "for_index");
                        for (const fi of forIndices) {
                          const vName = Cst.ForIndex.variable(fi)?.text?.trim() || fi.child(0)?.text?.trim();
                          if (vName === idm) {
                            isLoop = true;
                            break;
                          }
                        }
                        if (isLoop) break;
                      }
                      p = p.parent;
                    }
                    if (isLoop) continue;
                    const candidates = [
                      prefix ? `${prefix}.${idm}` : idm,
                      prefix.includes(".") ? `${prefix.split(".").slice(0, -1).join(".")}.${idm}` : idm,
                      idm,
                    ];
                    const candidateClassIds = [flattener?.currentClassId, flattener?.currentRootClassId].filter(
                      (id, idx, arr): id is SymbolId => id != null && arr.indexOf(id) === idx,
                    );
                    let curPre = prefix;
                    while (curPre) {
                      const pCandidate = `${curPre}.${idm}`;
                      if (!candidates.includes(pCandidate)) candidates.push(pCandidate);
                      const dotIdx = curPre.lastIndexOf(".");
                      if (dotIdx < 0) break;
                      curPre = curPre.slice(0, dotIdx);
                    }
                    let foundVarIdx = -1;
                    for (const c of candidates) {
                      const vi = dae.lookupVariable(c);
                      if (vi >= 0) {
                        foundVarIdx = vi;
                        break;
                      }
                    }
                    let isParam = false;
                    if (foundVarIdx >= 0) {
                      const vari = dae.getVarVariability(foundVarIdx);
                      if (vari === Variability.Parameter || vari === Variability.Constant) {
                        isParam = true;
                        if (
                          !dae.extensionMetadata?.["isOldFrontend"] &&
                          vari === Variability.Parameter &&
                          dae.getVarType(foundVarIdx) === VarType.Integer
                        ) {
                          dae.setVarFinal(foundVarIdx, true);
                        }
                      }
                    } else if (db) {
                      const rootIdent = idm.includes(".") ? idm.split(".")[0]! : idm;
                      for (const classId of candidateClassIds) {
                        const els = db.query<SymbolId[]>("instantiate", classId);
                        const instSym = els
                          ?.map((eid) => db.symbol(eid))
                          .find((s) => s?.name === rootIdent && s.kind === "Component");
                        const resolver = db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", classId);
                        const sym = instSym ?? (resolver ? resolver(rootIdent) : null);
                        if (sym) {
                          const symVari = db.query<string | null>("variability", sym.id);
                          if (symVari === "parameter" || symVari === "constant") {
                            isParam = true;
                            break;
                          }
                        }
                      }
                    }
                    if (!isParam) {
                      const r = {
                        startOffset: node.startIndex ?? node.startOffset ?? 0,
                        endOffset: node.endIndex ?? node.endOffset ?? 0,
                        startPosition: node.startPosition,
                        endPosition: node.endPosition,
                      };
                      dae.diagnostics.push({
                        severity: "error",
                        code: ModelicaErrorCode.CONNECTOR_NON_PARAMETER_SUBSCRIPT.code,
                        message: `Connector '${node.text?.trim() ?? ""}' has non-parameter subscript '${subText}'.`,
                        range: r,
                      });
                      return -1;
                    }
                  }
                }
              }
              const dimIdx = lastPart.subscripts.length;
              const needsDimSize = subText === ":" || cstHasTokenText(expr ?? sub, "end");
              const fullIdent = needsDimSize ? rawParts.map((p) => p.ident).join(".") : "";
              const fullIdentWithSubs = needsDimSize
                ? rawParts
                    .map((p, pIdx) => {
                      if (pIdx < rawParts.length - 1 && p.subscripts.length > 0) {
                        const subIdx = p.subscripts
                          .map((s) => (s.values && s.values.length > 0 ? s.values[0] : 1))
                          .join(",");
                        return `${p.ident}[${subIdx}]`;
                      }
                      return p.ident;
                    })
                    .join(".")
                : "";
              const dimSize = needsDimSize
                ? (fullIdentWithSubs !== fullIdent ? getDaeDimSize(prefix, fullIdentWithSubs, dimIdx, dae, db) : 0) ||
                  getDaeDimSize(prefix, fullIdent, dimIdx, dae, db) ||
                  getDaeDimSize(prefix, lastPart.ident, dimIdx, dae, db)
                : 0;
              let subsWithEnd: Map<string, number | string> | undefined = substitutions;
              if (dimSize > 0) {
                subsWithEnd = new Map<string, number | string>(substitutions ? substitutions : []);
                subsWithEnd.set("end", dimSize);
              }

              // 1. Colon slice: [:]
              if (subText === ":") {
                const vals = dimSize > 0 ? Array.from({ length: dimSize }, (_, i) => i + 1) : [];
                lastPart.subscripts.push({
                  node: sub,
                  text: subText,
                  isSlice: true,
                  values: vals,
                });
                continue;
              }

              // 2. Array constructor slice: e.g. {1, 3} or {2}
              if (subText.startsWith("{") && subText.endsWith("}")) {
                const inner = subText.slice(1, -1).trim();
                const items = inner.length > 0 ? inner.split(",") : [];
                const vals: number[] = [];
                for (const item of items) {
                  const it = item.trim();
                  let iv = parseInt(it, 10);
                  if (isNaN(iv) && subsWithEnd && subsWithEnd.has(it)) {
                    const s = subsWithEnd.get(it);
                    if (typeof s === "number") iv = s;
                  }
                  if (isNaN(iv)) {
                    const ev =
                      evaluateCSTNumber(it, subsWithEnd, undefined, db, dae, prefix) ??
                      evalArithmeticText(it, subsWithEnd);
                    if (ev !== null) iv = ev;
                  }
                  if (!isNaN(iv)) {
                    vals.push(iv);
                  }
                }
                lastPart.subscripts.push({
                  node: sub,
                  text: subText,
                  isSlice: true,
                  values: vals,
                });
                continue;
              }

              // 3. Range with colon: e.g. 2:n+1 or 1:2:4
              if (subText.includes(":")) {
                let startNode: SyntaxNode | null = null;
                let stepNode: SyntaxNode | null = null;
                let stopNode: SyntaxNode | null = null;
                const colonNodes = expr ? flattenColonNodes(expr) : [];
                if (colonNodes.length === 2) {
                  startNode = colonNodes[0] ?? null;
                  stopNode = colonNodes[1] ?? null;
                } else if (colonNodes.length === 3) {
                  startNode = colonNodes[0] ?? null;
                  stepNode = colonNodes[1] ?? null;
                  stopNode = colonNodes[2] ?? null;
                } else if (expr.childCount === 3 && (expr.child(1)?.text?.trim() ?? "") === ":") {
                  const c0 = expr.child(0);
                  if (c0 && c0.childCount === 3 && (c0.child(1)?.text?.trim() ?? "") === ":") {
                    startNode = c0.child(0);
                    stepNode = c0.child(2);
                    stopNode = expr.child(2);
                  } else {
                    startNode = c0;
                    stopNode = expr.child(2);
                  }
                }
                const evalBound = (bNode: SyntaxNode | string | null | undefined): number | null => {
                  if (!bNode) return null;
                  const t = (typeof bNode === "string" ? bNode : bNode.text)?.trim() ?? "";
                  if (t === "end") return dimSize > 0 ? dimSize : null;
                  if (t === "false") return 1;
                  if (t === "true") return 2;
                  if (subsWithEnd && subsWithEnd.has(t)) {
                    const s = subsWithEnd.get(t);
                    if (typeof s === "number") return s;
                  }
                  const numVal = evaluateCSTNumber(bNode, subsWithEnd, undefined, db, dae, prefix);
                  if (numVal !== null) return numVal;
                  const arithVal = evalArithmeticText(t, subsWithEnd);
                  if (arithVal !== null) return arithVal;
                  if (db) {
                    const enumIdx = getEnumLiteralIndex(t, db);
                    if (enumIdx !== null) return enumIdx;
                  }
                  return null;
                };
                let startVal = startNode ? evalBound(startNode) : null;
                let stopVal = stopNode ? evalBound(stopNode) : null;
                let stepVal = stepNode ? (evalBound(stepNode) ?? 1) : 1;
                if (startVal === null || stopVal === null) {
                  const colonParts = subText.split(":");
                  if (colonParts.length === 2) {
                    startVal = evalBound(colonParts[0]);
                    stopVal = evalBound(colonParts[1]);
                  } else if (colonParts.length === 3) {
                    startVal = evalBound(colonParts[0]);
                    stepVal = evalBound(colonParts[1]) ?? 1;
                    stopVal = evalBound(colonParts[2]);
                  }
                }
                if (startVal !== null && stopVal !== null) {
                  const vals: number[] = [];
                  if (stepVal > 0) {
                    for (let idx = startVal; idx <= stopVal; idx += stepVal) vals.push(idx);
                  } else if (stepVal < 0) {
                    for (let idx = startVal; idx >= stopVal; idx += stepVal) vals.push(idx);
                  }
                  lastPart.subscripts.push({
                    node: sub,
                    text: subText,
                    isSlice: true,
                    values: vals,
                  });
                  continue;
                }
              }

              // 4. Scalar subscript
              let isLoopVar = false;
              let isRealSub = false;
              const checkSubNode = expr ?? sub;
              const subWalkStack: SyntaxNode[] = checkSubNode ? [checkSubNode] : [];
              const INT_RETURNING_BUILTINS = new Set([
                "integer",
                "Integer",
                "floor",
                "ceil",
                "round",
                "div",
                "mod",
                "rem",
                "sign",
                "size",
                "ndims",
                "cardinality",
              ]);
              while (subWalkStack.length > 0) {
                const curNode = subWalkStack.pop();
                if (!curNode) continue;
                const cType = curNode.type;
                if (
                  cType === "function_call" ||
                  ((cType === "primary" || cType === "lhs_primary") &&
                    (curNode.child(1)?.type === "function_call_args" || curNode.child(1)?.type === "("))
                ) {
                  const calleeText = curNode.child(0)?.text?.trim() ?? "";
                  const calleeShort = calleeText.includes(".") ? calleeText.split(".").pop()! : calleeText;
                  if (INT_RETURNING_BUILTINS.has(calleeShort)) {
                    continue;
                  }
                }
                if (
                  flattener?.activeLoopVars &&
                  flattener.activeLoopVars.size > 0 &&
                  curNode.type === "identifier" &&
                  flattener.activeLoopVars.has(curNode.text?.trim() ?? "")
                ) {
                  isLoopVar = true;
                }
                if (curNode.type === "unsigned_real") {
                  isRealSub = true;
                } else if (
                  curNode.type === "expression" &&
                  curNode.childCount === 3 &&
                  stripOuterDoubleQuotes(curNode.child(1)?.text?.trim() ?? curNode.child(1)?.type ?? "") === "/"
                ) {
                  isRealSub = true;
                }
                for (let ci = (curNode.childCount ?? 0) - 1; ci >= 0; ci--) {
                  const ch = curNode.child(ci);
                  if (ch) subWalkStack.push(ch);
                }
              }
              if (flattener?.activeLoopVars?.has(subText)) {
                isLoopVar = true;
              }
              if (subsWithEnd && subsWithEnd.has(subText)) {
                const sVal = subsWithEnd.get(subText)!;
                lastPart.subscripts.push({
                  node: sub,
                  text: subText,
                  isSlice: false,
                  values: typeof sVal === "number" ? [sVal] : [],
                  scalarText: String(sVal),
                });
                continue;
              }

              if (isLoopVar) isRealSub = false;
              const isBoolLiteralSub = subText === "false" || subText === "true";
              const evaluatedNum =
                isLoopVar || isRealSub || isBoolLiteralSub
                  ? null
                  : (evaluateCSTNumber(expr, subsWithEnd, undefined, undefined, dae, prefix, true) ??
                    evalArithmeticText(subText, subsWithEnd));
              if (evaluatedNum !== null) {
                if (db && !isLoopVar) {
                  const classId = flattener?.currentClassId ?? flattener?.currentRootClassId;
                  const resolver = classId
                    ? db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", classId)
                    : null;
                  const compSym = resolver ? resolver(lastPart.ident) : null;
                  if (compSym && classId) {
                    const enumInfo = getCompDeclSubEnumInfo(compSym, dimIdx, classId, db);
                    if (enumInfo) {
                      let cur: SyntaxNode | null | undefined = node;
                      while (
                        cur &&
                        cur.type !== "component_clause" &&
                        cur.type !== "simple_equation" &&
                        cur.type !== "statement" &&
                        cur.type !== "assignment_statement"
                      ) {
                        cur = cur.parent;
                      }
                      const diagRange = getElementDiagRange(cur ?? node);
                      const simpleName = enumInfo.qual.includes(".") ? enumInfo.qual.split(".").pop()! : enumInfo.qual;
                      const enumTypeStr = `enumeration ${simpleName}(${enumInfo.literals.join(", ")})`;
                      dae.diagnostics.push({
                        severity: "error",
                        code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                        message: `Subscript '${subText}' has type Integer, expected type ${enumTypeStr}.`,
                        range: diagRange,
                      });
                      return -1;
                    }
                  }
                }
                lastPart.subscripts.push({
                  node: sub,
                  text: subText,
                  isSlice: false,
                  values: [evaluatedNum],
                  scalarText: String(evaluatedNum),
                });
              } else {
                const subId = lowerExpr(expr, dae, prefix, subsWithEnd, imports, db, flattener);
                if (subId >= 0) {
                  const subType = inferArenaExprVarType(dae, subId);
                  const subKind = dae.getExprKind(subId);
                  if (subKind === ExprKind.StringLiteral || subType === VarType.String) {
                    let cur: SyntaxNode | null | undefined = node;
                    while (
                      cur &&
                      cur.type !== "component_clause" &&
                      cur.type !== "simple_equation" &&
                      cur.type !== "statement" &&
                      cur.type !== "assignment_statement"
                    ) {
                      cur = cur.parent;
                    }
                    const diagRange = getElementDiagRange(cur ?? node);
                    dae.diagnostics.push({
                      severity: "error",
                      code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                      message: `Subscript '${subText}' has type String, expected type Integer.`,
                      range: diagRange,
                    });
                    return -1;
                  }
                  if (db && !isLoopVar && (subKind === ExprKind.IntLiteral || subType === VarType.Integer)) {
                    const classId = flattener?.currentClassId ?? flattener?.currentRootClassId;
                    const resolver = classId
                      ? db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", classId)
                      : null;
                    const compSym = resolver ? resolver(lastPart.ident) : null;
                    if (compSym && classId) {
                      const enumInfo = getCompDeclSubEnumInfo(compSym, dimIdx, classId, db);
                      if (enumInfo) {
                        let cur: SyntaxNode | null | undefined = node;
                        while (
                          cur &&
                          cur.type !== "component_clause" &&
                          cur.type !== "simple_equation" &&
                          cur.type !== "statement" &&
                          cur.type !== "assignment_statement"
                        ) {
                          cur = cur.parent;
                        }
                        const diagRange = getElementDiagRange(cur ?? node);
                        const simpleName = enumInfo.qual.includes(".")
                          ? enumInfo.qual.split(".").pop()!
                          : enumInfo.qual;
                        const enumTypeStr = `enumeration ${simpleName}(${enumInfo.literals.join(", ")})`;
                        dae.diagnostics.push({
                          severity: "error",
                          code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                          message: `Subscript '${subText}' has type Integer, expected type ${enumTypeStr}.`,
                          range: diagRange,
                        });
                        return -1;
                      }
                    }
                  }
                  if (subType === VarType.Real && !isLoopVar) {
                    isRealSub = true;
                  }
                  let numVal: number | null = null;
                  let enumLiteralText: string | null = null;
                  if (dae.getExprKind(subId) === ExprKind.EnumLiteral && !isLoopVar) {
                    numVal = dae.getExprData1(subId);
                    enumLiteralText = dae.interner.resolve(dae.getExprLeft(subId));
                  } else if (dae.getExprKind(subId) === ExprKind.BoolLiteral && !isLoopVar) {
                    numVal = dae.getExprData1(subId) ? 2 : 1;
                    enumLiteralText = dae.getExprData1(subId) ? "true" : "false";
                  } else if (dae.getExprKind(subId) === ExprKind.IntLiteral && !isRealSub && !isLoopVar) {
                    numVal = dae.getExprData1(subId);
                  } else if (!isRealSub && !isLoopVar) {
                    const ev = evalDaeExpr(subId, dae);
                    if (typeof ev === "number" && Number.isInteger(ev)) {
                      numVal = ev;
                    }
                  }
                  if (numVal !== null) {
                    lastPart.subscripts.push({
                      node: sub,
                      text: subText,
                      isSlice: false,
                      values: [numVal],
                      scalarText: enumLiteralText ?? String(numVal),
                      isRealSub,
                    });
                  } else {
                    const printer = new ArenaDAEPrinter({ write: () => {} }, dae, true);
                    const printed = printer.printExprToString(subId);
                    lastPart.subscripts.push({
                      node: sub,
                      text: subText,
                      isSlice: false,
                      values: [],
                      scalarText: printed,
                      isRealSub,
                    });
                  }
                } else {
                  lastPart.subscripts.push({
                    node: sub,
                    text: subText,
                    isSlice: false,
                    values: [],
                    scalarText: subText,
                    isRealSub,
                  });
                }
              }

              if (isRealSub) {
                const scopeName =
                  (flattener?.currentRootClassId ? db?.symbol(flattener.currentRootClassId)?.name : "") ??
                  flattener?.currentRootClassName ??
                  state.modelName ??
                  "";
                let stmtNode: SyntaxNode | null | undefined = node;
                let curr = node.parent;
                while (curr) {
                  if (
                    curr.type === "component_clause" ||
                    curr.type === "simple_equation" ||
                    curr.type?.endsWith("_equation")
                  ) {
                    stmtNode = curr;
                    break;
                  }
                  curr = curr.parent;
                }
                const r = {
                  startOffset: stmtNode.startIndex ?? stmtNode.startOffset,
                  endOffset: stmtNode.endIndex ?? stmtNode.endOffset,
                  startPosition: stmtNode.startPosition,
                  endPosition: stmtNode.endPosition,
                };
                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.ARRAY_INDEX_TYPE_MISMATCH.code,
                  message: `Subscript ${subText} of type Real is not a subtype of Integer, Boolean or enumeration.`,
                  range: r,
                });
                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                  message: `Variable ${lastPart.ident}[${subText}] not found in scope ${scopeName}.`,
                  range: r,
                });
                return -1;
              }
            }
          }
        }
      }

      for (let pi = 0; pi < rawParts.length; pi++) {
        const p = rawParts[pi]!;
        if (p.hasSubscripts) {
          const fullIdent = rawParts
            .slice(0, pi + 1)
            .map((x) => x.ident)
            .join(".");
          let expectedDimCount =
            getDaeArrayDimCount(prefix, fullIdent, dae, db) ??
            (pi === 0 ? getDaeArrayDimCount(prefix, p.ident, dae, db) : null);

          let isKnownTypeOrClass =
            p.ident === "Boolean" ||
            p.ident === "Real" ||
            p.ident === "Integer" ||
            p.ident === "String" ||
            p.ident === "StateSelect" ||
            p.ident === "AssertionLevel" ||
            p.ident === "ExternalObject" ||
            Boolean(db && db.byName(p.ident).some((s) => s.kind === "Class" || s.kind === "Type"));
          if (expectedDimCount === null) {
            if (isKnownTypeOrClass) {
              expectedDimCount = 0;
            } else if (fullIdent === "time" || p.ident === "time") {
              expectedDimCount = 0;
            } else if (flattener?.activeLoopVars?.has(p.ident) || (substitutions && substitutions.has(p.ident))) {
              expectedDimCount = 0;
            } else if (db && fullIdent.includes(".")) {
              const dotIdx = fullIdent.lastIndexOf(".");
              const enumTypeName = fullIdent.slice(0, dotIdx);
              const litName = fullIdent.slice(dotIdx + 1);
              const leafTypeName = enumTypeName.includes(".") ? enumTypeName.split(".").pop()! : enumTypeName;
              const typeTargets = db.byName(leafTypeName);
              for (const candidate of typeTargets) {
                const literals = getSymbolEnumLiterals(db, candidate);
                if (literals && literals.includes(litName)) {
                  expectedDimCount = 0;
                  break;
                }
              }
            }
          }
          if (expectedDimCount !== null && p.subscripts.length < expectedDimCount) {
            for (let d = p.subscripts.length; d < expectedDimCount; d++) {
              const dimSize =
                getDaeDimSize(prefix, fullIdent, d, dae, db) ?? getDaeDimSize(prefix, p.ident, d, dae, db);
              const vals = dimSize > 0 ? Array.from({ length: dimSize }, (_, i) => i + 1) : [];
              p.subscripts.push({
                node: null,
                text: ":",
                isSlice: true,
                values: vals,
              });
            }
          }

          for (let d = 0; d < p.subscripts.length; d++) {
            const s = p.subscripts[d]!;
            const dimSize = getDaeDimSize(prefix, fullIdent, d, dae, db) ?? getDaeDimSize(prefix, p.ident, d, dae, db);
            if (dimSize !== null && dimSize > 0 && s.values.length > 0) {
              for (const v of s.values) {
                if (v < 1 || v > dimSize) {
                  let stmtNode: SyntaxNode | null | undefined = node;
                  let curr = node.parent;
                  let inIfBranch = false;
                  while (curr) {
                    if (curr.type === "if_equation" || curr.type === "if_statement") {
                      inIfBranch = true;
                    }
                    if (
                      curr.type === "connect_equation" ||
                      curr.type === "simple_equation" ||
                      curr.type === "component_clause" ||
                      curr.type === "for_equation" ||
                      curr.type === "for_statement" ||
                      curr.type === "element_modification" ||
                      curr.type === "element_modification_or_replaceable" ||
                      curr.type?.endsWith("_equation")
                    ) {
                      stmtNode = curr;
                      break;
                    }
                    curr = curr.parent;
                  }
                  if (inIfBranch) {
                    continue;
                  }
                  const r = {
                    startOffset: stmtNode.startIndex ?? stmtNode.startOffset,
                    endOffset: stmtNode.endIndex ?? stmtNode.endOffset,
                    startPosition: stmtNode.startPosition,
                    endPosition: stmtNode.endPosition,
                  };
                  const subDisplay =
                    s.isSlice && s.values.length > 1
                      ? `{${s.values.join(", ")}}`
                      : (s.scalarText ?? (s.values[0] !== undefined ? String(s.values[0]) : s.text));
                  const subStrs = p.subscripts.map((subItem, sIdx) =>
                    sIdx === d
                      ? subDisplay
                      : subItem.isSlice && subItem.values.length > 1
                        ? `{${subItem.values.join(", ")}}`
                        : (subItem.scalarText ??
                          (subItem.values[0] !== undefined ? String(subItem.values[0]) : subItem.text)),
                  );
                  const refStr = rawParts
                    .map((x, idx) =>
                      idx === pi
                        ? `${x.ident}[${subStrs.join(",")}]`
                        : x.hasSubscripts
                          ? `${x.ident}[${x.subscripts.map((subItem) => (subItem.isSlice && subItem.values.length > 1 ? `{${subItem.values.join(", ")}}` : (subItem.scalarText ?? (subItem.values[0] !== undefined ? String(subItem.values[0]) : subItem.text)))).join(",")}]`
                          : x.ident,
                    )
                    .join(".");
                  const isConnect = stmtNode.type === "connect_equation";
                  const targetRefStr = isConnect ? refStr : rawParts[pi]!.ident;
                  dae.diagnostics.push({
                    severity: "error",
                    code: ModelicaErrorCode.ARRAY_INDEX_OUT_OF_BOUNDS.code,
                    message: `Subscript '${v}' for dimension ${d + 1} (size = ${dimSize}) of ${targetRefStr} is out of bounds.`,
                    range: r,
                  });
                  return -1;
                }
              }
            }
          }

          if (expectedDimCount !== null && p.subscripts.length > expectedDimCount) {
            let stmtNode: SyntaxNode | null | undefined = node;
            let curr = node.parent;
            while (curr) {
              if (
                curr.type === "component_clause" ||
                curr.type === "simple_equation" ||
                curr.type === "for_equation" ||
                curr.type === "for_statement" ||
                curr.type === "element_modification" ||
                curr.type === "element_modification_or_replaceable" ||
                curr.type?.endsWith("_equation")
              ) {
                stmtNode = curr;
                break;
              }
              curr = curr.parent;
            }
            const r = {
              startOffset: stmtNode.startIndex ?? stmtNode.startOffset,
              endOffset: stmtNode.endIndex ?? stmtNode.endOffset,
              startPosition: stmtNode.startPosition,
              endPosition: stmtNode.endPosition,
            };
            const subStrs = p.subscripts.map(
              (s) => s.scalarText ?? (s.values[0] !== undefined ? String(s.values[0]) : s.text),
            );
            const delim = getDaeExtMeta(dae)?.isOldFrontend ? "," : ", ";
            const rawRefText = node?.text?.trim();
            const refStr = getDaeExtMeta(dae)?.isOldFrontend
              ? rawParts
                  .map((x, idx) =>
                    idx === pi
                      ? `${x.ident}[${subStrs.join(delim)}]`
                      : x.hasSubscripts
                        ? `${x.ident}[${x.subscripts.map((s) => s.scalarText ?? (s.values[0] !== undefined ? String(s.values[0]) : s.text)).join(delim)}]`
                        : x.ident,
                  )
                  .join(".")
              : rawRefText && rawRefText.startsWith(rawParts[0]?.ident ?? "")
                ? rawRefText
                : rawParts
                    .map((x, idx) =>
                      idx === pi
                        ? `${x.ident}[${subStrs.join(delim)}]`
                        : x.hasSubscripts
                          ? `${x.ident}[${x.subscripts.map((s) => s.scalarText ?? (s.values[0] !== undefined ? String(s.values[0]) : s.text)).join(delim)}]`
                          : x.ident,
                    )
                    .join(".");
            const actualCount =
              pi < rawParts.length - 1 ? rawParts[rawParts.length - 1]!.subscripts.length : p.subscripts.length;
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.ARRAY_SUBSCRIPT_COUNT_MISMATCH.code,
              message: ModelicaErrorCode.ARRAY_SUBSCRIPT_COUNT_MISMATCH.message(refStr, actualCount, expectedDimCount),
              range: r,
            });
            if (flattener?.options?.omcCompatibility && getDaeExtMeta(dae)?.isOldFrontend) {
              const scopeName = flattener?.currentRootClassId
                ? (flattener.db?.symbol(flattener.currentRootClassId)?.name ?? "")
                : "";
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                message: ModelicaErrorCode.VARIABLE_NOT_FOUND.message(refStr, scopeName),
                range: r,
              });
            }
            return -1;
          }
        }
      }

      if (!isAssignmentLhs && rawParts.length > 0 && rawParts[0]!.hasSubscripts) {
        const baseName = resolveScopedName(rawParts[0]!.ident, prefix, dae, state.innerOuterComponents);
        const baseShape = getNamedArrayShape(dae, baseName);
        if (baseShape && baseShape.length > 0 && baseShape.every((d: number) => d >= 0) && baseShape.includes(0)) {
          const baseId = dae.addArrayCtorExpr([]);
          const subExprs = rawParts[0]!.subscripts.map((s) => {
            if (s.node) {
              const exprNode = s.node.children?.find((k) => k.type === "expression") ?? s.node;
              if (exprNode && exprNode.text?.trim() !== ":") {
                const eId = lowerExpr(exprNode, dae, prefix, substitutions, imports, db, flattener);
                if (eId >= 0) return eId;
              }
            }
            return dae.addExpression(ExprKind.Name, dae.interner.intern(s.text));
          });
          return dae.addSubscriptExpr(baseId, subExprs);
        }
      }

      if (!isAssignmentLhs && rawParts.length >= 2 && (state.inAlgorithmSection || dae.classKind === "function")) {
        const slicedRes = tryLowerSlicedCref(rawParts, dae, prefix, db, flattener);
        if (slicedRes) {
          state.lastLoweredShape = slicedRes.shape;
          return slicedRes.exprId;
        }
      }

      const hasSlice = rawParts.some((p) => p.subscripts.some((s) => s.isSlice));
      const isPkgConstSliceFallback =
        hasSlice &&
        rawParts.length === 1 &&
        Boolean((flattener as { _pkgConstCallDepth?: number } | null | undefined)?._pkgConstCallDepth) &&
        !dae.hasArrayElements(rawParts[0]!.ident) &&
        dae.getVarIdxByName(rawParts[0]!.ident) < 0;
      if (hasSlice && !isPkgConstSliceFallback) {
        const hasColonSlice = rawParts.some((p) => p.subscripts.some((s) => s.text === ":"));
        if ((isAssignmentLhs && rawParts.length === 1) || (noArrayExpand && hasColonSlice)) {
          const p = rawParts[rawParts.length - 1]!;
          const rawPrefixIdents = rawParts.map((rp) => rp.ident).join(".");
          const baseName = resolveScopedName(rawPrefixIdents, prefix, dae, state.innerOuterComponents);
          const baseId = dae.addExpression(ExprKind.Name, dae.interner.intern(baseName));
          const subExprs = p.subscripts.map((s) => {
            if (s.text === ":") {
              return dae.addExpression(ExprKind.Name, dae.interner.intern(":"));
            }
            if (s.isSlice && s.values.length > 0) {
              return dae.addArrayCtorExpr(s.values.map((v) => dae.addIntLiteral(v)));
            }
            if (s.node) {
              const exprNode = s.node.children?.find((k) => k.type === "expression") ?? s.node;
              if (exprNode && exprNode.text?.trim() !== ":") {
                const eId = lowerExpr(exprNode, dae, prefix, substitutions, imports, db, flattener);
                if (eId >= 0) return eId;
              }
            }
            return dae.addIntLiteral(s.values[0] ?? 1);
          });
          return dae.addSubscriptExpr(baseId, subExprs);
        }

        const sliceLists: number[][] = [];
        for (const p of rawParts) {
          for (const s of p.subscripts) {
            if (s.isSlice) sliceLists.push(s.values);
          }
        }

        const makeScalarExpr = (chosenSliceIndices: number[]): number => {
          const lastPart = rawParts.length >= 1 ? rawParts[rawParts.length - 1]! : undefined;
          const hasRuntimeNonSliceSub =
            rawParts.length >= 1 &&
            rawParts.slice(0, -1).every((p) => !p.hasSubscripts) &&
            Boolean(lastPart?.subscripts.some((s) => !s.isSlice && s.values.length === 0));
          if (hasRuntimeNonSliceSub && lastPart) {
            let sIdx = 0;
            const basePath = rawParts
              .map((p) => {
                let pIdent = p.ident;
                if (substitutions && substitutions.has(p.ident)) {
                  const sv = substitutions.get(p.ident);
                  if (typeof sv === "string") pIdent = sv;
                }
                return pIdent;
              })
              .join(".");
            const baseCandidate = resolveScopedName(basePath, prefix, dae, state.innerOuterComponents);
            const baseId = dae.addExpression(ExprKind.Name, dae.interner.intern(baseCandidate));
            const subExprIds: number[] = [];
            for (const s of lastPart.subscripts) {
              if (s.isSlice) {
                subExprIds.push(dae.addIntLiteral(chosenSliceIndices[sIdx++]!));
              } else if (s.values.length > 0) {
                subExprIds.push(dae.addIntLiteral(s.values[0]!));
              } else if (s.node) {
                const exprNode = s.node.children?.find((k) => k.type === "expression") ?? s.node;
                const loweredSub = lowerExpr(exprNode, dae, prefix, substitutions, imports, db, flattener);
                subExprIds.push(
                  loweredSub >= 0
                    ? loweredSub
                    : dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)),
                );
              } else {
                subExprIds.push(dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)));
              }
            }
            return dae.addSubscriptExpr(baseId, subExprIds);
          }

          let sIdx = 0;
          const concreteParts: string[] = [];
          for (const p of rawParts) {
            let pIdent = p.ident;
            if (substitutions && substitutions.has(p.ident)) {
              const s = substitutions.get(p.ident);
              if (typeof s === "string") pIdent = s;
            }
            if (!p.hasSubscripts) {
              concreteParts.push(pIdent);
            } else {
              const subStrs: (string | number)[] = [];
              for (const s of p.subscripts) {
                if (s.isSlice) {
                  subStrs.push(chosenSliceIndices[sIdx++]!);
                } else {
                  subStrs.push(s.scalarText ?? (s.values[0] !== undefined ? s.values[0] : ""));
                }
              }
              concreteParts.push(`${pIdent}[${subStrs.join(",")}]`);
            }
          }
          let concreteName = concreteParts.join(".");
          const localConcreteCand = resolveScopedName(concreteName, prefix, dae, state.innerOuterComponents);
          if (
            imports &&
            imports.has(rawParts[0]!.ident) &&
            !isLocalComponentIdent(rawParts[0]!.ident) &&
            dae.getVarIdxByName(localConcreteCand) < 0 &&
            !dae.hasArrayElements(localConcreteCand)
          ) {
            concreteName = [imports.get(rawParts[0]!.ident)!, ...concreteParts.slice(1)].join(".");
          }
          const candidate = resolveScopedName(concreteName, prefix, dae, state.innerOuterComponents);
          let vIdx = dae.getVarIdxByName(candidate);
          if (vIdx < 0 && rawParts.length === 1 && rawParts[0]!.subscripts.length === 1) {
            const pIdent = rawParts[0]!.ident;
            const fullTarget = prefix ? `${prefix}.${pIdent}[` : `${pIdent}[`;
            const matchingVars: string[] = [];
            for (let i = 0; i < dae.varCount; i++) {
              if (!dae.isVarRemoved(i)) {
                const vn = dae.getVarName(i);
                if (vn.startsWith(fullTarget) && vn.endsWith("]")) {
                  matchingVars.push(vn);
                }
              }
            }
            const chosen = chosenSliceIndices[0]!;
            if (matchingVars.length > 0 && chosen >= 1 && chosen <= matchingVars.length) {
              return dae.addExpression(ExprKind.Name, dae.interner.intern(matchingVars[chosen - 1]!));
            }
          }
          if (vIdx >= 0 && dae.getVarVariability(vIdx) === Variability.Constant) {
            const exprId = dae.getVarExpression(vIdx);
            if (exprId !== undefined && exprId >= 0) {
              const k = dae.getExprKind(exprId);
              if (k === ExprKind.RealLiteral) return dae.addRealLiteral(dae.getExprRealValue(exprId));
              if (k === ExprKind.IntLiteral) return dae.addIntLiteral(dae.getExprData1(exprId));
              if (k === ExprKind.BoolLiteral) return dae.addBoolLiteral(dae.getExprData1(exprId) !== 0);
            }
          }
          if (vIdx < 0 && db && candidate.includes("[")) {
            let baseName = candidate.slice(0, candidate.indexOf("["));
            if (baseName.startsWith(".")) baseName = baseName.slice(1);
            const subStr = candidate.slice(candidate.indexOf("[") + 1, candidate.indexOf("]"));
            const subIndices = subStr.split(",").map((s) => parseInt(s.trim(), 10));
            let pkgScopeId = flattener?.currentParentMods?.packageScopeId;
            if (!pkgScopeId && dae.classKind !== "package" && dae.name.includes(".")) {
              const encPkgName = dae.name.split(".").slice(0, -1).join(".");
              const encPkgShort = encPkgName.split(".").pop()!;
              const encPkgSym = db
                .byName(encPkgShort)
                .find((s) => s.kind === "Package" && getSymbolQualifiedName(db, s.id) === encPkgName);
              if (encPkgSym) pkgScopeId = encPkgSym.id;
            }
            const scopeId = flattener?.currentClassId ?? flattener?.currentRootClassId;
            const rootScopeId = flattener?.currentRootClassId;
            const strippedBaseName =
              prefix && baseName.startsWith(`${prefix}.`) ? baseName.slice(prefix.length + 1) : baseName;
            const bParts = strippedBaseName.split(".");
            const pkgRedeclSlice =
              bParts.length >= 2
                ? findLastItem(
                    getModArgs(flattener?.currentParentMods),
                    (a) =>
                      !a.isBreak &&
                      a.name === bParts[0] &&
                      Boolean(
                        (a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) && a.redeclaredTypeSpecifier,
                      ),
                  )
                : null;
            const redeclSliceName = pkgRedeclSlice?.redeclaredTypeSpecifier
              ? [stripLeadingDots(String(pkgRedeclSlice.redeclaredTypeSpecifier)), ...bParts.slice(1)].join(".")
              : null;
            const redeclSliceScope = pkgRedeclSlice?.evaluationScopeId ?? pkgRedeclSlice?.ownerClassId ?? scopeId;
            const constRes =
              (redeclSliceName
                ? (lookupDbConstant(redeclSliceName, db, redeclSliceScope) ??
                  (rootScopeId && rootScopeId !== redeclSliceScope
                    ? lookupDbConstant(redeclSliceName, db, rootScopeId)
                    : null))
                : null) ??
              (pkgScopeId ? lookupDbConstant(baseName, db, pkgScopeId) : null) ??
              lookupDbConstant(baseName, db, scopeId);
            if (constRes && Array.isArray(constRes.value)) {
              let val: unknown = constRes.value;
              for (const idx of subIndices) {
                if (Array.isArray(val) && idx >= 1 && idx <= val.length) {
                  val = val[idx - 1];
                } else {
                  val = null;
                  break;
                }
              }
              if (typeof val === "string") {
                return dae.addStringLiteral(val);
              }
              if (typeof val === "number") {
                if (constRes.isBoolean) return dae.addBoolLiteral(val !== 0);
                return constRes.isInteger ? dae.addIntLiteral(val) : dae.addRealLiteral(val);
              }
            }
          }
          if (vIdx < 0) {
            const elemIndices = dae.getArrayElementIndices(candidate);
            if (elemIndices.length > 0) {
              const entries: { idxs: number[]; name: string }[] = [];
              for (const eIdx of elemIndices) {
                const eName = dae.getVarName(eIdx);
                const idxs = matchVarPath(eName, candidate);
                if (idxs && idxs.length > 0) {
                  entries.push({ idxs, name: eName });
                }
              }
              if (entries.length > 0) {
                const subDimCount = entries[0]!.idxs.length;
                const shape: number[] = [];
                for (let d = 0; d < subDimCount; d++) {
                  let maxVal = 0;
                  for (const ent of entries) {
                    if (ent.idxs[d]! > maxVal) maxVal = ent.idxs[d]!;
                  }
                  shape.push(maxVal);
                }
                const buildSubArray = (dim: number, prefixIdxs: number[]): number => {
                  if (dim === shape.length) {
                    const entry = entries.find((e) => e.idxs.every((v, k) => v === prefixIdxs[k]));
                    return dae.addExpression(ExprKind.Name, dae.interner.intern(entry ? entry.name : ""));
                  }
                  const childExprs: number[] = [];
                  for (let i = 1; i <= shape[dim]!; i++) {
                    childExprs.push(buildSubArray(dim + 1, [...prefixIdxs, i]));
                  }
                  return dae.addArrayCtorExpr(childExprs);
                };
                return buildSubArray(0, []);
              }
            }
          }
          return dae.addExpression(ExprKind.Name, dae.interner.intern(candidate));
        };

        const buildSliceArray = (dim: number, currentIndices: number[]): number => {
          if (dim === sliceLists.length) {
            return makeScalarExpr(currentIndices);
          }
          const elems = sliceLists[dim]!.map((idx) => buildSliceArray(dim + 1, [...currentIndices, idx]));
          return dae.addArrayCtorExpr(elems);
        };

        return buildSliceArray(0, []);
      }

      if (
        rawParts.length === 1 &&
        !rawParts[0]!.hasSubscripts &&
        substitutions &&
        substitutions.has(rawParts[0]!.ident)
      ) {
        const sVal = substitutions.get(rawParts[0]!.ident)!;
        if (typeof sVal === "number")
          return Number.isInteger(sVal) ? dae.addIntLiteral(sVal) : dae.addRealLiteral(sVal);
        if (typeof sVal === "string" && sVal.startsWith("expr:")) return Number(sVal.slice(5));
        if (sVal === "true" || sVal === "false") {
          return dae.addExpression(ExprKind.BoolLiteral, sVal === "true" ? 1 : 0);
        }
      }
      const parts: string[] = [];
      for (const p of rawParts) {
        let pIdent = p.ident;
        if (substitutions && substitutions.has(p.ident)) {
          const s = substitutions.get(p.ident);
          if (typeof s === "string") pIdent = s;
        }
        if (!p.hasSubscripts) {
          parts.push(pIdent);
        } else {
          const subStrs = p.subscripts.map(
            (s) => s.scalarText ?? (s.values[0] !== undefined ? String(s.values[0]) : s.text === ":" ? ":" : ""),
          );
          parts.push(`${pIdent}[${subStrs.join(",")}]`);
        }
      }
      if (parts.length > 0) {
        let joined = parts.join(".");
        const localJoinedCand = resolveScopedName(joined, prefix, dae, state.innerOuterComponents, true);
        if (
          imports &&
          imports.has(parts[0]!) &&
          !isLocalComponentIdent(parts[0]!) &&
          dae.getVarIdxByName(localJoinedCand) < 0 &&
          !dae.hasArrayElements(localJoinedCand)
        ) {
          joined = [imports.get(parts[0]!)!, ...parts.slice(1)].join(".");
        }
        let candidate = resolveScopedName(joined, prefix, dae, state.innerOuterComponents, true);
        const directScoped = prefix ? `${prefix}.${joined}` : joined;
        const redirectedByInnerOuter = Boolean(
          state.innerOuterComponents?.has(directScoped) ||
          state.innerOuterComponents?.has(stripArraySubscripts(directScoped)),
        );
        if (
          !redirectedByInnerOuter &&
          dae.classKind !== "function" &&
          !joined.includes(".") &&
          prefix &&
          dae.getVarIdxByName(candidate) < 0 &&
          !dae.hasArrayElements(candidate) &&
          !getNamedArrayShape(dae, candidate) &&
          state.scopeDeclaredNames
        ) {
          let p: string | null = prefix;
          while (p !== null) {
            const baseP = stripArraySubscripts(p);
            if (state.scopeDeclaredNames.get(p)?.has(joined) || state.scopeDeclaredNames.get(baseP)?.has(joined)) {
              candidate = p ? `${p}.${joined}` : joined;
              break;
            }
            p = p.includes(".") ? p.split(".").slice(0, -1).join(".") : p === "" ? null : "";
          }
        }
        if (
          (rawParts.length >= 2 || (flattener?.activeLoopVars && flattener.activeLoopVars.size > 0)) &&
          rawParts.some((p) => p.hasSubscripts) &&
          dae.getVarIdxByName(candidate) < 0
        ) {
          const soaIdents = rawParts.map((p) => {
            let pIdent = p.ident;
            if (substitutions && substitutions.has(p.ident)) {
              const s = substitutions.get(p.ident);
              if (typeof s === "string") pIdent = s;
            }
            return pIdent;
          });
          let soaJoined = soaIdents.join(".");
          if (imports && imports.has(soaIdents[0]!)) {
            soaJoined = [imports.get(soaIdents[0]!)!, ...soaIdents.slice(1)].join(".");
          }
          const soaCandidate = resolveScopedName(soaJoined, prefix, dae, state.innerOuterComponents, true);
          const soaVarIdx = dae.getVarIdxByName(soaCandidate);
          if (soaVarIdx >= 0 && (dae.getVarShape(soaVarIdx)?.length ?? 0) > 0) {
            const combinedSubExprs: number[] = [];
            for (const p of rawParts) {
              if (p.hasSubscripts) {
                for (const s of p.subscripts) {
                  if (s.text === ":") {
                    combinedSubExprs.push(dae.addColonExpr());
                  } else if (s.node) {
                    const exprNode = s.node.children?.find((k) => k.type === "expression") ?? s.node;
                    const eId = lowerExpr(exprNode, dae, prefix, substitutions, imports, db, flattener);
                    if (eId >= 0) {
                      combinedSubExprs.push(eId);
                    } else if (s.values.length === 1) {
                      combinedSubExprs.push(dae.addIntLiteral(s.values[0]!));
                    } else {
                      combinedSubExprs.push(
                        dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)),
                      );
                    }
                  } else if (s.values.length === 1) {
                    combinedSubExprs.push(dae.addIntLiteral(s.values[0]!));
                  } else {
                    combinedSubExprs.push(
                      dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)),
                    );
                  }
                }
              }
            }
            if (combinedSubExprs.length > 0) {
              const baseExprId = dae.addExpression(ExprKind.Name, dae.interner.intern(soaCandidate));
              return dae.addSubscriptExpr(baseExprId, combinedSubExprs);
            }
          }
        }
        // Dynamic array subscripting on a scalarized array (e.g. `set1.expr[set1.firstActiveIndex]`):
        // emit `ExprKind.Subscript(Name("set1.expr"), [Name("set1.firstActiveIndex")])` so type
        // inference (`inferArenaExprShapeAndType`) and runtime evaluation resolve the element type
        // from `${base}[1]` rather than falling back to Real.
        const hasDynamicRangeInFn =
          dae.classKind === "function" &&
          !isAssignmentLhs &&
          rawParts.length > 0 &&
          rawParts[rawParts.length - 1]!.hasSubscripts &&
          rawParts[rawParts.length - 1]!.subscripts.some((s) => s.text.includes(":"));
        if (
          (dae.classKind !== "function" || hasDynamicRangeInFn) &&
          !(flattener?.activeLoopVars && flattener.activeLoopVars.size > 0) &&
          dae.getVarIdxByName(candidate) < 0 &&
          rawParts.length > 0 &&
          rawParts[rawParts.length - 1]!.hasSubscripts &&
          rawParts[rawParts.length - 1]!.subscripts.some((s) => !s.isSlice && s.values.length === 0)
        ) {
          const lastPart = rawParts[rawParts.length - 1]!;
          const baseParts = [
            ...parts.slice(0, -1),
            substitutions?.has(lastPart.ident) && typeof substitutions.get(lastPart.ident) === "string"
              ? (substitutions.get(lastPart.ident) as string)
              : lastPart.ident,
          ];
          let baseJoined = baseParts.join(".");
          const localBaseCand = resolveScopedName(baseJoined, prefix, dae, state.innerOuterComponents, true);
          if (
            imports &&
            imports.has(baseParts[0]!) &&
            !isLocalComponentIdent(baseParts[0]!) &&
            dae.getVarIdxByName(localBaseCand) < 0 &&
            !dae.hasArrayElements(localBaseCand)
          ) {
            baseJoined = [imports.get(baseParts[0]!)!, ...baseParts.slice(1)].join(".");
          }
          const baseCandidate = resolveScopedName(baseJoined, prefix, dae, state.innerOuterComponents, true);
          const baseNamedShape = getNamedArrayShape(dae, baseCandidate);
          const baseVarIdx = dae.getVarIdxByName(baseCandidate);
          if (
            dae.hasArrayElements(baseCandidate) ||
            (baseVarIdx >= 0 &&
              ((dae.getVarShape(baseVarIdx)?.length ?? 0) > 0 ||
                (dae.getVarShapeExprs?.(baseVarIdx)?.length ?? 0) > 0)) ||
            (baseNamedShape && baseNamedShape.length > 0)
          ) {
            const subExprs: number[] = [];
            for (let sIdx = 0; sIdx < lastPart.subscripts.length; sIdx++) {
              const s = lastPart.subscripts[sIdx]!;
              if (s.text === ":") {
                subExprs.push(dae.addColonExpr());
              } else if (!s.isSlice && s.values.length === 1 && s.text === "end") {
                subExprs.push(dae.addIntLiteral(s.values[0]!));
              } else if (s.node) {
                const exprNode = s.node.children?.find((k) => k.type === "expression") ?? s.node;
                let subSubs = substitutions;
                if (cstHasTokenText(exprNode, "end")) {
                  const dimSize = getDaeDimSize(prefix, baseCandidate, sIdx, dae, db);
                  if (dimSize > 0) {
                    subSubs = new Map<string, number | string>(substitutions ?? []);
                    subSubs.set("end", dimSize);
                  }
                }
                const eId = lowerExpr(exprNode, dae, prefix, subSubs, imports, db, flattener);
                if (eId >= 0) {
                  subExprs.push(eId);
                } else if (s.values.length === 1) {
                  subExprs.push(dae.addIntLiteral(s.values[0]!));
                } else {
                  subExprs.push(dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)));
                }
              } else if (s.values.length === 1) {
                subExprs.push(dae.addIntLiteral(s.values[0]!));
              } else {
                subExprs.push(dae.addExpression(ExprKind.Name, dae.interner.intern(s.scalarText ?? s.text)));
              }
            }
            if (subExprs.length > 0) {
              const baseExprId = dae.addExpression(ExprKind.Name, dae.interner.intern(baseCandidate));
              return dae.addSubscriptExpr(baseExprId, subExprs);
            }
          }
        }
        let vIdx = -1;
        if (!flattener?.activeLoopVars?.has(joined) && (!parts[0] || !flattener?.activeLoopVars?.has(parts[0]))) {
          vIdx = dae.getVarIdxByName(candidate);
          const isSelfBinding = Boolean(
            flattener?.currentBindingCompName && flattener.currentBindingCompName === candidate,
          );
          const compPrefix = asDaeExt(dae).componentPrefix;
          if (
            dae.classKind === "function" &&
            (vIdx < 0 || isSelfBinding) &&
            (compPrefix || isSelfBinding || flattener?.currentBindingCompName)
          ) {
            let rootDae: LowererDaeExt = asDaeExt(dae);
            while (rootDae.parentDae) rootDae = rootDae.parentDae;
            const rootDaeBuilder = rootDae as unknown as DAEBuilder;
            const rootEvalParams = getFlatteningState(rootDaeBuilder).evaluatedParams;
            const copyRootLiteral = (srcExprId: number | undefined): number | null => {
              if (srcExprId === undefined || srcExprId < 0) return null;
              const k = rootDae.getExprKind(srcExprId);
              if (k === ExprKind.RealLiteral) return dae.addRealLiteral(rootDae.getExprRealValue(srcExprId));
              if (k === ExprKind.IntLiteral) return dae.addIntLiteral(rootDae.getExprData1(srcExprId));
              if (k === ExprKind.BoolLiteral) return dae.addBoolLiteral(rootDae.getExprData1(srcExprId) !== 0);
              if (k === ExprKind.EnumLiteral) {
                return dae.addEnumLiteral(
                  rootDae.getExprData1(srcExprId),
                  rootDae.interner.resolve(rootDae.getExprLeft(srcExprId)) ?? "",
                );
              }
              return null;
            };
            const tryResolveFromRootDae = (targetName: string): number | null => {
              const targetVIdx = rootDae.getVarIdxByName(targetName);
              if (targetVIdx >= 0) {
                const isConstOrEval =
                  rootDae.getVarVariability(targetVIdx) === Variability.Constant ||
                  Boolean(rootEvalParams?.has(targetName));
                if (isConstOrEval) {
                  const lit = copyRootLiteral(rootDae.getVarExpression(targetVIdx));
                  if (lit !== null) return lit;
                }
                return dae.addExpression(ExprKind.Name, dae.interner.intern(targetName));
              }
              if (
                !isAssignmentLhs &&
                !noArrayExpand &&
                flattener?.options?.arrayMode !== "preserve" &&
                rootDaeBuilder.hasArrayElements(targetName)
              ) {
                const elemIndices = rootDaeBuilder.getArrayElementIndices(targetName);
                if (elemIndices.length > 0) {
                  const elems: number[] = [];
                  for (const eIdx of elemIndices) {
                    const eName = rootDaeBuilder.getVarName(eIdx);
                    const isConstOrEval =
                      rootDaeBuilder.getVarVariability(eIdx) === Variability.Constant ||
                      Boolean(rootEvalParams?.has(eName));
                    const lit = isConstOrEval ? copyRootLiteral(rootDaeBuilder.getVarExpression(eIdx)) : null;
                    elems.push(lit !== null ? lit : dae.addExpression(ExprKind.Name, dae.interner.intern(eName)));
                  }
                  return dae.addArrayCtorExpr(elems);
                }
              }
              return null;
            };
            if (compPrefix) {
              const resolvedCompRef = tryResolveFromRootDae(`${compPrefix}.${candidate}`);
              if (resolvedCompRef !== null) return resolvedCompRef;
            }
            if (flattener?.currentBindingCompName) {
              const resolvedRootRef = tryResolveFromRootDae(candidate);
              if (resolvedRootRef !== null) return resolvedRootRef;
            }
          }
          if (vIdx >= 0) {
            const isConstVar = dae.getVarVariability(vIdx) === Variability.Constant;
            const isEvalParam =
              !isConstVar &&
              !isAssignmentLhs &&
              !state.isInsideClock &&
              dae.classKind !== "function" &&
              !dae.extensionMetadata?.["isOldFrontend"] &&
              !flattener?.isOldFrontend &&
              Boolean(state.evaluatedParams?.has(candidate));
            if (isConstVar || isEvalParam) {
              const exprId = dae.getVarExpression(vIdx);
              if (exprId !== undefined && exprId >= 0) {
                const k = dae.getExprKind(exprId);
                if (k === ExprKind.RealLiteral) return dae.addRealLiteral(dae.getExprRealValue(exprId));
                if (k === ExprKind.IntLiteral) return dae.addIntLiteral(dae.getExprData1(exprId));
                if (isConstVar && k === ExprKind.BoolLiteral) return dae.addBoolLiteral(dae.getExprData1(exprId) !== 0);
              }
            }
            if (
              !isAssignmentLhs &&
              !noArrayExpand &&
              flattener?.options?.arrayMode !== "preserve" &&
              !candidate.includes("[") &&
              (dae.hasArrayElements(candidate) || (dae.getVarShape(vIdx)?.length ?? 0) > 0) &&
              !(dae.classKind === "function" && flattener?.currentBindingCompName === candidate)
            ) {
              const ctor = expandVarToArrayCtor(candidate, dae);
              if (ctor !== null) return ctor;
            }
            return dae.addExpression(ExprKind.Name, dae.interner.intern(candidate));
          }
          if (candidate.includes("[")) {
            const baseIdx = dae.getVarIdxByName(stripArraySubscripts(candidate));
            if (baseIdx >= 0 && dae.getVarVariability(baseIdx) !== Variability.Constant) {
              return dae.addExpression(ExprKind.Name, dae.interner.intern(candidate));
            }
          } else if (
            !isAssignmentLhs &&
            !noArrayExpand &&
            flattener?.options?.arrayMode !== "preserve" &&
            !(dae.classKind === "function" && flattener?.currentBindingCompName === candidate)
          ) {
            const ctor = expandVarToArrayCtor(candidate, dae);
            if (ctor !== null) return ctor;
          }
        } else {
          return dae.addExpression(ExprKind.Name, dae.interner.intern(candidate));
        }
        const isLocalRecordField = parts.length >= 2 && dae.getVarIdxByName(parts[0]!) >= 0;
        if (db && !isLocalRecordField) {
          let pkgScopeId = flattener?.currentParentMods?.packageScopeId;
          if (!pkgScopeId && dae.classKind !== "package" && dae.name.includes(".")) {
            const encPkgName = dae.name.split(".").slice(0, -1).join(".");
            const encPkgShort = encPkgName.split(".").pop()!;
            const encPkgSym = db
              .byName(encPkgShort)
              .find((s) => s.kind === "Package" && getSymbolQualifiedName(db, s.id) === encPkgName);
            if (encPkgSym) pkgScopeId = encPkgSym.id;
          }
          const scopeId =
            asDaeExt(dae).enclosingScopeId ??
            flattener?.currentClassId ??
            flattener?.currentFlatteningFunctionId ??
            flattener?.currentRootClassId;
          const rootScopeId = flattener?.currentRootClassId;
          const pkgRedeclForConst =
            parts.length >= 2
              ? findLastItem(
                  getModArgs(flattener?.currentParentMods),
                  (a) =>
                    !a.isBreak &&
                    a.name === parts[0] &&
                    Boolean(
                      (a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) && a.redeclaredTypeSpecifier,
                    ),
                )
              : null;
          const redeclJoined = pkgRedeclForConst?.redeclaredTypeSpecifier
            ? [stripLeadingDots(String(pkgRedeclForConst.redeclaredTypeSpecifier)), ...parts.slice(1)].join(".")
            : null;
          const redeclScopeId = pkgRedeclForConst?.evaluationScopeId ?? pkgRedeclForConst?.ownerClassId ?? scopeId;
          let constRes = redeclJoined
            ? (lookupDbConstant(redeclJoined, db, redeclScopeId) ??
              (rootScopeId && rootScopeId !== redeclScopeId ? lookupDbConstant(redeclJoined, db, rootScopeId) : null))
            : ((pkgScopeId && pkgScopeId !== scopeId
                ? (lookupDbConstant(candidate, db, pkgScopeId) ?? lookupDbConstant(joined, db, pkgScopeId))
                : null) ??
              lookupDbConstant(candidate, db, scopeId) ??
              lookupDbConstant(joined, db, scopeId) ??
              (rootScopeId && rootScopeId !== scopeId
                ? (lookupDbConstant(candidate, db, rootScopeId) ?? lookupDbConstant(joined, db, rootScopeId))
                : null));
          if (constRes === null && flattener && dae.classKind !== "function") {
            const hDefPath = redeclJoined?.endsWith(".h_default")
              ? redeclJoined
              : candidate.endsWith(".h_default")
                ? candidate
                : joined.endsWith(".h_default")
                  ? joined
                  : null;
            if (hDefPath) {
              const pkgPath = stripLeadingDots(hDefPath.slice(0, -".h_default".length));
              const lookupSc = redeclJoined
                ? (redeclScopeId ?? rootScopeId ?? scopeId)
                : (pkgScopeId ?? scopeId ?? rootScopeId);
              const pkgSym =
                (lookupSc ? db.query<(n: string) => SymbolEntry | null>("resolveName", lookupSc)?.(pkgPath) : null) ??
                (rootScopeId && rootScopeId !== lookupSc
                  ? db.query<(n: string) => SymbolEntry | null>("resolveName", rootScopeId)?.(pkgPath)
                  : null);
              if (pkgSym && (pkgSym.kind === "Class" || pkgSym.kind === "Package")) {
                const hCache = ((
                  flattener as { _mediumHDefaultCache?: Map<SymbolId, { val: number | null; pSize: number }> }
                )._mediumHDefaultCache ??= new Map<SymbolId, { val: number | null; pSize: number }>());
                const curPSize =
                  (flattener as { _pkgConstCallCache?: Map<string, number | null> })._pkgConstCallCache?.size ?? 0;
                const cachedEntry = hCache.get(pkgSym.id);
                if (cachedEntry && (typeof cachedEntry.val === "number" || cachedEntry.pSize === curPSize)) {
                  if (typeof cachedEntry.val === "number") {
                    constRes = { value: cachedEntry.val, isInteger: false };
                  }
                } else {
                  hCache.set(pkgSym.id, { val: null, pSize: curPSize });
                  const queue: SymbolId[] = [pkgSym.id];
                  const seen = new Set<SymbolId>();
                  let fnSym: SymbolEntry | null = null;
                  let fnSymPtx: SymbolEntry | null = null;
                  while (queue.length > 0 && (!fnSym || !fnSymPtx)) {
                    const curId = queue.shift()!;
                    if (seen.has(curId)) continue;
                    seen.add(curId);
                    for (const ch of db.childrenOf(curId)) {
                      if (
                        (ch.name === "specificEnthalpy_pT" || ch.name === "specificEnthalpy_pTX") &&
                        (ch.kind === "Function" || ch.kind === "Class") &&
                        flattener.isFunctionSym?.(ch)
                      ) {
                        const txt = (db.cstNode(ch.id) as { text?: string } | null)?.text ?? "";
                        if (!/^\s*(?:redeclare\s+)?(?:replaceable\s+)?partial\b/.test(txt)) {
                          if (ch.name === "specificEnthalpy_pT" && !fnSym) {
                            fnSym = ch;
                          } else if (ch.name === "specificEnthalpy_pTX" && !fnSymPtx) {
                            fnSymPtx = ch;
                          }
                        }
                      }
                    }
                    if (fnSym && fnSymPtx) break;
                    const baseCls: SymbolEntry | null = db.query<SymbolEntry | null>("resolvedBaseClass", curId);
                    if (baseCls && !seen.has(baseCls.id)) queue.push(baseCls.id);
                    for (const ch of db.childrenOf(curId)) {
                      if (ch.kind === "Extends") {
                        const extBase: SymbolEntry | null = db.query<SymbolEntry | null>("resolvedBaseClass", ch.id);
                        if (extBase && !seen.has(extBase.id)) queue.push(extBase.id);
                      }
                    }
                  }
                  const candidateFns = [fnSym, fnSymPtx].filter((s): s is SymbolEntry => Boolean(s));
                  for (const targetFnSym of candidateFns) {
                    const pDefRes = lookupDbConstant("p_default", db, pkgSym.id);
                    const tDefRes = lookupDbConstant("T_default", db, pkgSym.id);
                    const pVal = typeof pDefRes?.value === "number" ? pDefRes.value : 101325;
                    const tVal = typeof tDefRes?.value === "number" ? tDefRes.value : 293.15;
                    const qualFnName =
                      targetFnSym.parentId !== pkgSym.id
                        ? `${getSymbolQualifiedName(db, pkgSym.id)}.${targetFnSym.name}`
                        : getSymbolQualifiedName(db, targetFnSym.id);
                    const flatFnCache = (flattener as { _flattenedFunctionCache?: Map<string, DAEBuilder> })
                      ._flattenedFunctionCache;
                    if (
                      ((flattener as { _pkgConstCallCache?: Map<string, number | null> })._pkgConstCallCache?.size ??
                        0) > 0
                    ) {
                      const pkgQual = getSymbolQualifiedName(db, pkgSym.id);
                      if (flatFnCache) {
                        for (const ck of Array.from(flatFnCache.keys())) {
                          if (
                            ck.includes(`:${pkgSym.id}:`) ||
                            ck.endsWith(`:${pkgSym.id}`) ||
                            (pkgQual && ck.includes(`:${pkgQual}.`))
                          ) {
                            flatFnCache.delete(ck);
                          }
                        }
                      }
                      if (pkgQual) {
                        for (const fnSuffix of ["specificEnthalpy", "specificEnthalpy_pTX", "specificEnthalpy_pT"]) {
                          dae.functions.delete(`${pkgQual}.${fnSuffix}`);
                        }
                      }
                    }
                    const flatFn = flattener.flattenFunction?.(targetFnSym.id, qualFnName, undefined, dae, pkgSym.id);
                    const hadFn = dae.functions.has(qualFnName);
                    if (flatFn && !hadFn) {
                      dae.addFunction(qualFnName, flatFn);
                    }
                    const callArgs: number[] = [dae.addRealLiteral(pVal), dae.addRealLiteral(tVal)];
                    if (targetFnSym.name === "specificEnthalpy_pTX" || targetFnSym.name === "h_pTX") {
                      const xDefRes =
                        lookupDbConstant("X_default", db, pkgSym.id) ?? lookupDbConstant("reference_X", db, pkgSym.id);
                      if (
                        xDefRes &&
                        Array.isArray(xDefRes.value) &&
                        xDefRes.value.every((v) => typeof v === "number")
                      ) {
                        callArgs.push(
                          dae.addArrayCtorExpr((xDefRes.value as number[]).map((v) => dae.addRealLiteral(v))),
                        );
                      } else {
                        callArgs.push(dae.addArrayCtorExpr([dae.addRealLiteral(1)]));
                      }
                    }
                    const callId = dae.addCallExpr(qualFnName, callArgs);
                    const val = evaluateConstantArenaExpression(dae, callId, undefined, undefined, 0, db, pkgSym.id);
                    if (flatFn && !hadFn) {
                      dae.functions.delete(qualFnName);
                    }
                    if (typeof val === "number" && Number.isFinite(val)) {
                      hCache.set(pkgSym.id, { val, pSize: curPSize });
                      constRes = { value: val, isInteger: false };
                      break;
                    }
                  }
                }
              }
            }
          }
          const effPkgConstScopeId =
            dae.classKind === "function"
              ? (asDaeExt(dae).enclosingScopeId ??
                (flattener as { currentFunctionEnclosingScope?: SymbolId | null }).currentFunctionEnclosingScope ??
                pkgScopeId)
              : pkgScopeId;
          if (constRes === null && flattener && parts.length === 1 && effPkgConstScopeId) {
            const rawPart0 = parts[0]!;
            const subMatch = rawPart0.match(/^([A-Za-z_][A-Za-z0-9_]*)\[([\s\S]+)\]$/);
            const pkgConstName = subMatch ? subMatch[1]! : rawPart0;
            const pkgConstSubText = subMatch ? subMatch[2]! : null;
            const resolvedConstSym =
              db.query<(n: string) => SymbolEntry | null>("resolveName", effPkgConstScopeId)?.(pkgConstName) ??
              db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", effPkgConstScopeId)?.(pkgConstName);
            const isPkgConstant =
              resolvedConstSym?.kind === "Component" &&
              db.query<string | null>("variability", resolvedConstSym.id) === "constant";
            if (isPkgConstant) {
              const extFlat = flattener as {
                _pkgConstCallCache?: Map<string, number | boolean | unknown[] | null>;
                _pkgConstCallDepth?: number;
              };
              const pCache = (extFlat._pkgConstCallCache ??= new Map<string, number | boolean | unknown[] | null>());
              let cachePkgId = effPkgConstScopeId;
              for (let step = 0; step < 5; step++) {
                const hasExtendsChild = db.childrenOf(cachePkgId).some((ch) => ch.kind === "Extends");
                if (hasExtendsChild) break;
                const b = db.query<SymbolEntry | null>("resolvedBaseClass", cachePkgId);
                const hasOwnMods = Boolean(
                  db.query<EffectiveModLike | null>("effectiveModification", cachePkgId)?.args?.length,
                );
                if (b && b.id !== cachePkgId && !hasOwnMods) {
                  cachePkgId = b.id;
                } else {
                  break;
                }
              }
              const cacheKey = `${cachePkgId}:${pkgConstName}`;
              const depth = extFlat._pkgConstCallDepth ?? 0;
              if (pCache.has(cacheKey) && !pkgConstSubText) {
                const cachedVal = pCache.get(cacheKey);
                if (typeof cachedVal === "number") {
                  constRes = { value: cachedVal, isInteger: false };
                } else if (typeof cachedVal === "boolean") {
                  constRes = { value: cachedVal ? 1 : 0, isInteger: false, isBoolean: true };
                } else if (Array.isArray(cachedVal) && cachedVal.length > 0) {
                  const is1DNum = cachedVal.every((x) => typeof x === "number");
                  if (is1DNum) {
                    constRes = { value: cachedVal as number[], isInteger: false };
                  } else {
                    const arrId = addArenaValueAsExpr(dae, cachedVal);
                    if (arrId >= 0) return arrId;
                  }
                }
              } else if (dae.classKind !== "function" && depth < 4 && (depth > 0 || !pCache.has(cacheKey))) {
                if (depth === 0 && !pkgConstSubText) pCache.set(cacheKey, null);
                let foundExprText: string | null = null;
                let foundOwnerScope: SymbolId = effPkgConstScopeId;
                const q: SymbolId[] = [effPkgConstScopeId];
                const seenPkg = new Set<SymbolId>();
                while (q.length > 0 && !foundExprText) {
                  const curId = q.shift()!;
                  if (seenPkg.has(curId)) continue;
                  seenPkg.add(curId);
                  for (const ch of db.childrenOf(curId)) {
                    if (ch.kind === "Extends") {
                      const extMod = db.query<{ args?: readonly ModArgLike[] } | readonly ModArgLike[] | null>(
                        "extendsModificationParsed",
                        ch.id,
                      );
                      const extArgs: readonly ModArgLike[] = Array.isArray(extMod)
                        ? extMod
                        : ((extMod as { args?: readonly ModArgLike[] } | null)?.args ?? []);
                      const matchArg = [...extArgs]
                        .reverse()
                        .find((a) => a && !a.isBreak && a.name === pkgConstName && (a.value || a.bindingExpression));
                      if (matchArg) {
                        const vObj = matchArg.value ?? matchArg.bindingExpression;
                        const rawTxt = (
                          typeof vObj === "string"
                            ? vObj
                            : (vObj?.text ?? (typeof vObj?.value === "number" ? String(vObj.value) : ""))
                        )
                          .replace(/^=\s*/, "")
                          .trim();
                        if (rawTxt.includes("(") || rawTxt.startsWith("[") || rawTxt.startsWith("{")) {
                          foundExprText = rawTxt;
                          foundOwnerScope = curId;
                          break;
                        }
                      }
                      const eb = db.query<SymbolEntry | null>("resolvedBaseClass", ch.id);
                      if (eb && !seenPkg.has(eb.id)) q.push(eb.id);
                    } else if (
                      ch.kind === "Component" &&
                      ch.name === pkgConstName &&
                      db.query<string | null>("variability", ch.id) === "constant"
                    ) {
                      const compMod = db.query<EffectiveModLike | null>("effectiveModification", ch.id);
                      const bTxt = (compMod?.bindingExpression?.text ?? "").replace(/^=\s*/, "").trim();
                      if (bTxt.includes("(") || bTxt.startsWith("[") || bTxt.startsWith("{")) {
                        foundExprText = bTxt;
                        foundOwnerScope = curId;
                        break;
                      }
                    }
                  }
                  const baseCls = db.query<SymbolEntry | null>("resolvedBaseClass", curId);
                  if (baseCls && !seenPkg.has(baseCls.id)) q.push(baseCls.id);
                }
                if (foundExprText) {
                  const exprCst = parseStandaloneExpressionCst(foundExprText);
                  if (exprCst) {
                    const evalDae = dae.classKind === "function" ? (flattener.currentRootDae ?? dae) : dae;
                    const savedDiagLen = evalDae.diagnostics.length;
                    const prevClsId = flattener.currentClassId;
                    const prevPMods = flattener.currentParentMods;
                    const prevFnEncScope = flattener.currentFunctionEnclosingScope;
                    const prevFlatFnId = flattener.currentFlatteningFunctionId;
                    const prevImports = flattener.currentImports;
                    flattener.currentClassId = foundOwnerScope;
                    flattener.currentParentMods = { packageScopeId: effPkgConstScopeId };
                    flattener.currentFunctionEnclosingScope = null;
                    flattener.currentFlatteningFunctionId = null;
                    const collectClassImports = (
                      flattener as { collectClassImports?: (id: SymbolId) => Map<string, string> }
                    ).collectClassImports?.bind(flattener);
                    if (collectClassImports) {
                      const ownerImports = collectClassImports(foundOwnerScope);
                      const effImports =
                        effPkgConstScopeId !== foundOwnerScope ? collectClassImports(effPkgConstScopeId) : null;
                      flattener.currentImports = new Map([
                        ...(prevImports ?? []),
                        ...(ownerImports ?? []),
                        ...(effImports ?? []),
                      ]);
                    }
                    extFlat._pkgConstCallDepth = depth + 1;
                    let loweredExprId = -1;
                    try {
                      loweredExprId = lowerExpr(exprCst, evalDae, {
                        ...ctx,
                        prefix: "",
                        noArrayExpand: true,
                        imports: flattener.currentImports ?? ctx.imports,
                      });
                    } finally {
                      extFlat._pkgConstCallDepth = depth;
                      flattener.currentClassId = prevClsId;
                      flattener.currentParentMods = prevPMods;
                      flattener.currentFunctionEnclosingScope = prevFnEncScope;
                      flattener.currentFlatteningFunctionId = prevFlatFnId;
                      flattener.currentImports = prevImports;
                      evalDae.diagnostics.length = savedDiagLen;
                    }
                    if (loweredExprId >= 0) {
                      if (pkgConstSubText) {
                        const subParts = pkgConstSubText.split(",").map((s) => s.trim());
                        const subIds: number[] = [];
                        for (const sp of subParts) {
                          if (sp === ":") {
                            subIds.push(evalDae.addColonExpr());
                          } else if (/^\d+$/.test(sp)) {
                            subIds.push(evalDae.addIntLiteral(parseInt(sp, 10)));
                          } else {
                            const spCst = parseStandaloneExpressionCst(sp);
                            const spId = spCst ? lowerExpr(spCst, evalDae, { ...ctx, prefix: "" }) : -1;
                            if (spId >= 0) subIds.push(spId);
                          }
                        }
                        if (subIds.length === subParts.length) {
                          loweredExprId = evalDae.addSubscriptExpr(loweredExprId, subIds);
                          const slicedVal = evaluateConstantArenaExpression(
                            evalDae,
                            loweredExprId,
                            undefined,
                            undefined,
                            0,
                            db,
                            effPkgConstScopeId,
                          );
                          if (slicedVal !== null) {
                            const matId = addArenaValueAsExpr(evalDae, slicedVal);
                            if (matId >= 0) loweredExprId = matId;
                          }
                        }
                      }
                      if (depth > 0) {
                        return loweredExprId;
                      }
                      const evalVal = evaluateConstantArenaExpression(
                        evalDae,
                        loweredExprId,
                        undefined,
                        undefined,
                        0,
                        db,
                        effPkgConstScopeId,
                      );
                      if (typeof evalVal === "number" && Number.isFinite(evalVal)) {
                        pCache.set(cacheKey, evalVal);
                        constRes = { value: evalVal, isInteger: false };
                      } else if (typeof evalVal === "boolean") {
                        pCache.set(cacheKey, evalVal);
                        constRes = { value: evalVal ? 1 : 0, isInteger: false, isBoolean: true };
                      } else if (Array.isArray(evalVal) && evalVal.length > 0) {
                        pCache.set(cacheKey, evalVal);
                        const is1DNum = evalVal.every((x) => typeof x === "number");
                        if (is1DNum) {
                          constRes = { value: evalVal as number[], isInteger: false };
                        } else {
                          const arrId = addArenaValueAsExpr(dae, evalVal);
                          if (arrId >= 0) return arrId;
                        }
                      } else if (dae.classKind === "function") {
                        pCache.delete(cacheKey);
                      }
                    } else if (dae.classKind === "function") {
                      pCache.delete(cacheKey);
                    }
                  }
                }
              }
            }
          }
          if (constRes !== null && !(Array.isArray(constRes.value) && constRes.value.length === 0)) {
            if (
              dae.extensionMetadata?.["isOldFrontend"] &&
              flattener &&
              (candidate.endsWith("Constants.pi") || joined.endsWith("Constants.pi")) &&
              !dae.functions.has("Modelica.Math.asin")
            ) {
              const asinSyms = db.byName("asin").filter((s) => s.kind === "Function" || flattener.isFunctionSym?.(s));
              for (const asinSym of asinSyms) {
                const cstText = (db.cstNode(asinSym.id) as SyntaxNode | null | undefined)?.text ?? "";
                if (cstText.includes('external "C"')) {
                  const fnDae = flattener.flattenFunction?.(asinSym.id, "Modelica.Math.asin", undefined, dae);
                  if (fnDae) {
                    asDaeExt(fnDae).wasCalled = true;
                    dae.addFunction("Modelica.Math.asin", fnDae);
                  }
                  break;
                }
              }
            }
            if (Array.isArray(constRes.value)) {
              const tailAnyBracket = candidate.match(/\[([^\]]+)\]$/);
              if (tailAnyBracket) {
                const subTexts = tailAnyBracket[1]!.split(",").map((s: string) => s.trim());
                const subIndices = subTexts.map((t) => {
                  const subVal = substitutions?.get(t);
                  if (typeof subVal === "number") return Math.trunc(subVal);
                  return /^\d+$/.test(t) ? parseInt(t, 10) : NaN;
                });
                if (subIndices.every((idx) => Number.isInteger(idx))) {
                  let indexed: unknown = constRes.value;
                  for (const idx of subIndices) {
                    if (Array.isArray(indexed) && idx >= 1 && idx <= indexed.length) {
                      indexed = indexed[idx - 1];
                    } else {
                      indexed = null;
                      break;
                    }
                  }
                  if (typeof indexed === "string") {
                    return dae.addStringLiteral(indexed);
                  }
                  if (typeof indexed === "number") {
                    if (constRes.isBoolean) return dae.addBoolLiteral(indexed !== 0);
                    return constRes.isInteger ? dae.addIntLiteral(Math.round(indexed)) : dae.addRealLiteral(indexed);
                  }
                } else {
                  const elemIds = constRes.value.map((v) =>
                    typeof v === "string"
                      ? dae.addStringLiteral(v)
                      : constRes.isBoolean
                        ? dae.addBoolLiteral(v !== 0)
                        : constRes.isInteger
                          ? dae.addIntLiteral(v)
                          : dae.addRealLiteral(v),
                  );
                  const arrCtorId = dae.addArrayCtorExpr(elemIds);
                  const subExprIds = subTexts.map((t) =>
                    /^\d+$/.test(t)
                      ? dae.addIntLiteral(parseInt(t, 10))
                      : dae.addExpression(ExprKind.Name, dae.interner.intern(t)),
                  );
                  return dae.addSubscriptExpr(arrCtorId, subExprIds);
                }
              }
              const elemIds = constRes.value.map((v) =>
                typeof v === "string"
                  ? dae.addStringLiteral(v)
                  : constRes.isBoolean
                    ? dae.addBoolLiteral(v !== 0)
                    : constRes.isInteger
                      ? dae.addIntLiteral(v)
                      : dae.addRealLiteral(v),
              );
              return dae.addArrayCtorExpr(elemIds);
            }
            if (typeof constRes.value === "string") {
              return dae.addStringLiteral(constRes.value);
            }
            if (constRes.isBoolean) {
              return dae.addBoolLiteral(constRes.value !== 0);
            }
            return constRes.isInteger
              ? dae.addIntLiteral(Math.round(constRes.value))
              : dae.addRealLiteral(constRes.value);
          }
        }
        if (vIdx < 0 && !isAssignmentLhs && !candidate.endsWith("]") && dae.classKind !== "function") {
          const reIdx = dae.getVarIdxByName(`${candidate}.re`);
          const imIdx = dae.getVarIdxByName(`${candidate}.im`);
          if (
            reIdx >= 0 &&
            imIdx >= 0 &&
            dae.getVarVariability(reIdx) === Variability.Constant &&
            dae.getVarVariability(imIdx) === Variability.Constant
          ) {
            const reExpr = dae.getVarExpression(reIdx);
            const imExpr = dae.getVarExpression(imIdx);
            if (reExpr !== undefined && reExpr >= 0 && imExpr !== undefined && imExpr >= 0) {
              const reVal = evalDaeExpr(reExpr, dae);
              const imVal = evalDaeExpr(imExpr, dae);
              if (typeof reVal === "number" && typeof imVal === "number") {
                return dae.addCallExpr("Complex", [dae.addRealLiteral(reVal), dae.addRealLiteral(imVal)]);
              }
            }
          }
        }
        const navParts =
          parts.length === 1 && !parts[0]!.includes("[") && joined.includes(".") ? joined.split(".") : parts;
        if (vIdx < 0 && navParts.length >= 2 && db) {
          const curClsId =
            flattener?.currentClassId ?? flattener?.currentFlatteningFunctionId ?? flattener?.currentRootClassId;
          const prefixSet = getVarPrefixSet(dae);
          if (prefixSet.has(candidate) && !dae.hasArrayElements(candidate)) {
            return dae.addExpression(ExprKind.Name, dae.interner.intern(candidate));
          }
          const isLocalComp = (() => {
            const pfx0Base = prefix ? `${prefix}.${parts[0]}` : parts[0]!;
            if (prefixSet.has(candidate) || (navParts === parts && prefixSet.has(pfx0Base))) return true;
            if (curClsId && db.childrenOf(curClsId).some((c) => c.kind === "Component" && c.name === parts[0])) {
              return true;
            }
            return false;
          })();
          const pkgRedeclForClass =
            !isLocalComp && navParts === parts
              ? findLastItem(
                  getModArgs(flattener?.currentParentMods),
                  (a) =>
                    !a.isBreak &&
                    a.name === parts[0] &&
                    Boolean(
                      (a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) && a.redeclaredTypeSpecifier,
                    ),
                )
              : null;
          const firstPart = pkgRedeclForClass?.redeclaredTypeSpecifier
            ? stripLeadingDots(String(pkgRedeclForClass.redeclaredTypeSpecifier))
            : navParts === parts && imports && imports.has(parts[0]!)
              ? imports.get(parts[0]!)!
              : navParts[0]!;
          const pkgLookupScopeId = pkgRedeclForClass?.evaluationScopeId ?? pkgRedeclForClass?.ownerClassId ?? curClsId;
          const isBuiltinTypePrefix =
            firstPart === "Boolean" || firstPart === "Real" || firstPart === "Integer" || firstPart === "String";
          if (!isLocalComp && isBuiltinTypePrefix) {
            const scopeName =
              (flattener?.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : "") ?? "";
            const rangeObj =
              node.startIndex != null && node.endIndex != null
                ? { startOffset: node.startIndex, endOffset: node.endIndex }
                : undefined;
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
              message: `Variable ${joined} not found in scope ${scopeName}.`,
              range: rangeObj,
            });
            return -1;
          }
          const pkgOrClass = isLocalComp
            ? undefined
            : ((pkgLookupScopeId
                ? (() => {
                    const res =
                      db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", pkgLookupScopeId)?.(firstPart) ??
                      db.query<(n: string) => SymbolEntry | null>("resolveName", pkgLookupScopeId)?.(firstPart);
                    return res && (res.kind === "Class" || res.kind === "Package") ? res : undefined;
                  })()
                : undefined) ??
              (flattener?.currentRootClassId
                ? (() => {
                    const res = db.query<(n: string) => SymbolEntry | null>(
                      "resolveName",
                      flattener.currentRootClassId,
                    )?.(firstPart);
                    return res && (res.kind === "Class" || res.kind === "Package") ? res : undefined;
                  })()
                : undefined) ??
              db.byName(firstPart.split(".").pop()!).find((e) => e.kind === "Class" || e.kind === "Package"));
          if (pkgOrClass) {
            const pkgEntry = db.symbol(pkgOrClass.id);
            const hasPkgRestrictionError = dae.diagnostics.some(
              (d) =>
                d.code === 4017 &&
                ((pkgEntry?.startOffset != null &&
                  pkgEntry?.endOffset != null &&
                  d.range?.startOffset != null &&
                  d.range.startOffset >= pkgEntry.startOffset &&
                  d.range.startOffset <= pkgEntry.endOffset) ||
                  d.message.includes(`in ${pkgOrClass.name}`)),
            );
            if (hasPkgRestrictionError) {
              const scopeName =
                (flattener?.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : "") ?? "";
              let refSite: typeof node = node;
              while (
                refSite.parent &&
                refSite.type !== "component_clause" &&
                refSite.type !== "simple_equation" &&
                refSite.type !== "equation" &&
                refSite.type !== "statement"
              ) {
                refSite = refSite.parent as typeof node;
              }
              const rangeNode =
                refSite.type === "component_clause" ||
                refSite.type === "simple_equation" ||
                refSite.type === "equation" ||
                refSite.type === "statement"
                  ? refSite
                  : node;
              const rangeObj =
                rangeNode.startIndex != null && rangeNode.endIndex != null
                  ? { startOffset: rangeNode.startIndex, endOffset: rangeNode.endIndex }
                  : undefined;
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                message: `Variable ${joined} not found in scope ${scopeName}.`,
                range: rangeObj,
              });
              return -1;
            }
            let currSym: SymbolEntry | null = pkgOrClass;
            for (let pi = 1; pi < navParts.length; pi++) {
              if (!currSym) break;
              let child: SymbolEntry | undefined = db.childrenOf(currSym.id).find((c) => c.name === navParts[pi]);
              if (!child) {
                const instComps = db.query<SymbolId[]>("instantiate", currSym.id);
                if (instComps) {
                  for (const cid of instComps) {
                    const cEntry = db.symbol(cid);
                    if (cEntry && cEntry.name === navParts[pi]) {
                      child = cEntry;
                      break;
                    }
                  }
                }
              }
              if (child) {
                const isOldFE = Boolean(flattener?.isOldFrontend || dae.extensionMetadata?.["isOldFrontend"]);
                const pkgCst = db.cstNode(pkgOrClass.id) as SyntaxNode | null | undefined;
                const pkgHeaderText = (pkgCst?.text ?? "").trimStart();
                const pkgMetaPfx = String(
                  pkgOrClass.metadata?.["classPrefixes"] ?? pkgOrClass.metadata?.["classKind"] ?? "",
                ).toLowerCase();
                const isPkgClass =
                  pkgOrClass.kind === "Package" ||
                  pkgMetaPfx.includes("package") ||
                  /^(?:encapsulated\s+)?(?:partial\s+)?(?:replaceable\s+)?package\b/.test(pkgHeaderText);
                const isEnumClass =
                  child.kind === "EnumerationLiteral" ||
                  pkgOrClass.name === "AssertionLevel" ||
                  pkgOrClass.name === "StateSelect" ||
                  pkgMetaPfx.includes("enum") ||
                  /\benumeration\s*\(/.test(pkgHeaderText);
                const childCstForEncap = db.cstNode(child.id) as SyntaxNode | null | undefined;
                const isChildEncapsulated = /\bencapsulated\b/.test(childCstForEncap?.parent?.text ?? "");
                let satisfiesConstantPkgReqs = false;
                if (
                  !isOldFE &&
                  !isPkgClass &&
                  !isEnumClass &&
                  !isChildEncapsulated &&
                  child.kind === "Component" &&
                  db.query<string | null>("variability", child.id) === "constant"
                ) {
                  const instComps = db.query<SymbolId[]>("instantiate", pkgOrClass.id);
                  const pkgKids =
                    instComps && instComps.length > 0
                      ? instComps.map((id) => db.symbol(id))
                      : db.childrenOf(pkgOrClass.id);
                  const hasNonConstComp = pkgKids.some(
                    (k) => k && k.kind === "Component" && db.query<string | null>("variability", k.id) !== "constant",
                  );
                  const hasEqOrAlg = /\b(?:initial\s+)?(?:equation|algorithm)\b/.test(pkgCst?.text ?? "");
                  if (!hasNonConstComp && !hasEqOrAlg) {
                    satisfiesConstantPkgReqs = true;
                  }
                }
                if (!isOldFE && !isPkgClass && !isEnumClass && !isChildEncapsulated && !satisfiesConstantPkgReqs) {
                  let stmtOrClause: SyntaxNode | null | undefined = node;
                  while (
                    stmtOrClause?.parent &&
                    stmtOrClause.type !== "component_clause" &&
                    stmtOrClause.type !== "simple_equation" &&
                    stmtOrClause.type !== "some_equation" &&
                    stmtOrClause.type !== "statement"
                  ) {
                    stmtOrClause = stmtOrClause.parent;
                  }
                  const errNode = stmtOrClause ?? node;
                  const childRange = childCstForEncap
                    ? {
                        startOffset: childCstForEncap.startIndex ?? childCstForEncap.startOffset,
                        endOffset: childCstForEncap.endIndex ?? childCstForEncap.endOffset,
                        startPosition: childCstForEncap.startPosition,
                        endPosition: childCstForEncap.endPosition,
                      }
                    : undefined;
                  dae.diagnostics.push({
                    severity: "notification",
                    code: ModelicaErrorCode.NOTIFICATION_FROM_HERE.code,
                    message: "From here:",
                    range: childRange,
                  });
                  dae.diagnostics.push({
                    severity: "error",
                    code: ModelicaErrorCode.CLASS_NOT_FOUND_IN_SCOPE.code,
                    message: `Class ${pkgOrClass.name} does not satisfy the requirements for a package. Lookup is therefore restricted to encapsulated elements, but ${child.name} is not encapsulated.`,
                    range:
                      errNode.startIndex != null && errNode.endIndex != null
                        ? {
                            startOffset: errNode.startIndex,
                            endOffset: errNode.endIndex,
                            startPosition: errNode.startPosition,
                            endPosition: errNode.endPosition,
                          }
                        : undefined,
                  });
                  return -1;
                }
                if (child.kind === "Component") {
                  const variability = db.query<string | null>("variability", child.id);
                  if (variability !== "constant") {
                    if (
                      navParts.length > pi + 1 &&
                      dae.diagnostics.some((d) => d.code === ModelicaErrorCode.PACKAGE_VARIABLE_NOT_CONSTANT.code)
                    ) {
                      return -1;
                    }
                    const basePkgName = navParts.slice(0, pi).join(".");
                    let pkgName = basePkgName;
                    if (flattener?.currentRootClassId) {
                      const rootSym = db.symbol(flattener.currentRootClassId);
                      if (
                        rootSym &&
                        pkgOrClass.parentId != null &&
                        db.symbol(pkgOrClass.parentId)?.kind !== "Package"
                      ) {
                        pkgName = `${rootSym.name}.${basePkgName}`;
                      }
                    }
                    const hasPkgDiag = dae.diagnostics.some(
                      (d) =>
                        (d.code === 4036 || d.code === 4073 || d.message.includes("is not constant")) &&
                        d.message.includes(`in package ${pkgName}`),
                    );
                    if (!hasPkgDiag) {
                      const repeatCount = navParts.length > pi + 1 ? 2 : 1;
                      for (let rep = 0; rep < repeatCount; rep++) {
                        dae.diagnostics.push({
                          severity: "error",
                          code: ModelicaErrorCode.PACKAGE_VARIABLE_NOT_CONSTANT.code,
                          message: `Variable ${navParts.slice(0, pi + 1).join(".")} in package ${pkgName} is not constant.`,
                        });
                        for (let rem = pi + 1; rem < navParts.length; rem++) {
                          dae.diagnostics.push({
                            severity: "error",
                            code: ModelicaErrorCode.PACKAGE_VARIABLE_NOT_CONSTANT.code,
                            message: `Variable ${navParts.slice(0, rem + 1).join(".")} in package ${pkgName} is not constant.`,
                          });
                        }
                      }
                    }
                    const scopeName =
                      (flattener?.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : "") ?? "";
                    const rangeObj =
                      node.startIndex != null && node.endIndex != null
                        ? { startOffset: node.startIndex, endOffset: node.endIndex }
                        : undefined;
                    dae.diagnostics.push({
                      severity: "error",
                      code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                      message: `Variable ${joined} not found in scope ${scopeName}.`,
                      range: rangeObj,
                    });
                    return -1;
                  }
                  if (pi === navParts.length - 1) {
                    const typeSpec = db.query<string | null>("typeSpecifier", child.id);
                    if (typeSpec) {
                      const recSym = db
                        .byName(typeSpec)
                        .find(
                          (e) =>
                            e.kind === "Class" && (flattener?.isRecordSym?.(e) || flattener?.isOperatorRecordSym?.(e)),
                        );
                      if (recSym) {
                        const compInst = db.query<ComponentInstanceData>("componentInstance", child.id);
                        const bExpr = compInst?.modification?.bindingExpression;
                        let bText = bExpr?.text?.trim();
                        if (!bText) {
                          const childCst = db.cstNode(child.id) as SyntaxNode | null | undefined;
                          const bindingNode = extractBindingExprFromDeclCst(childCst, child.name);
                          const bindingText = bindingNode?.text?.trim();
                          if (bindingText && bindingText !== "break") bText = bindingText;
                        }
                        if (bText && bText.startsWith(recSym.name) && bText.includes("(") && bText.endsWith(")")) {
                          const inside = bText.slice(bText.indexOf("(") + 1, -1).trim();
                          const rawArgs = inside.length > 0 ? inside.split(",").map((s) => s.trim()) : [];
                          const callArgs: number[] = [];
                          for (const a of rawArgs) {
                            const num = Number(a);
                            if (!isNaN(num)) {
                              callArgs.push(dae.addRealLiteral(num));
                            } else if (a === "true" || a === "false") {
                              callArgs.push(dae.addBoolLiteral(a === "true"));
                            }
                          }
                          return dae.addCallExpr(recSym.name, callArgs);
                        }
                      }
                    }
                    const childCst = db.cstNode(child.id) as SyntaxNode | null | undefined;
                    const findBindingExpr = (n: SyntaxNode | null | undefined): SyntaxNode | null => {
                      if (!n) return null;
                      if (n.type === "array_subscripts" || n.type === "class_modification") return null;
                      if (n.type === "expression") return n;
                      for (const c of n.children || []) {
                        const res = findBindingExpr(c);
                        if (res) return res;
                      }
                      return null;
                    };
                    let modArg: ModArgLike | null = null;
                    let modOwnerId: SymbolId | undefined = pkgOrClass.id;
                    let modFileSym: SymbolEntry | undefined;
                    const modQueue: SymbolId[] = [pkgOrClass.id];
                    const seenModClasses = new Set<SymbolId>();
                    while (modQueue.length > 0 && !modArg) {
                      const cid = modQueue.shift()!;
                      if (seenModClasses.has(cid)) continue;
                      seenModClasses.add(cid);
                      const cMod = db.query<EffectiveModLike | null>("effectiveModification", cid);
                      const foundDirect = cMod?.args?.find(
                        (a) => a.name === child.name && a.value && a.value.text?.trim() !== child.name,
                      );
                      if (foundDirect) {
                        modArg = foundDirect;
                        modOwnerId = cid;
                        modFileSym = db.symbol(foundDirect.sourceSymbolId ?? cid);
                        break;
                      }
                      for (const ch of db.childrenOf(cid)) {
                        if (ch.kind === "Extends") {
                          const extMod = db.query<EffectiveModLike | null>("extendsModificationParsed", ch.id);
                          const foundExt = extMod?.args?.find(
                            (a) => a.name === child.name && a.value && a.value.text?.trim() !== child.name,
                          );
                          if (foundExt) {
                            modArg = foundExt;
                            modOwnerId = cid;
                            modFileSym = ch;
                            break;
                          }
                          const extBase = db.query<SymbolEntry | null>("resolvedBaseClass", ch.id);
                          if (extBase && !seenModClasses.has(extBase.id)) {
                            modQueue.push(extBase.id);
                          }
                        }
                      }
                      if (modArg) break;
                      const shortBase = db.query<SymbolEntry | null>("resolvedBaseClass", cid);
                      if (shortBase && !seenModClasses.has(shortBase.id)) {
                        modQueue.push(shortBase.id);
                      }
                    }
                    let modExprNode: SyntaxNode | null = null;
                    if (modArg?.value) {
                      modExprNode = findBindingExpr(modArg.value as unknown as SyntaxNode | null | undefined);
                      if (!modExprNode && Array.isArray(modArg.value.cstBytes)) {
                        const scopeSym =
                          modFileSym ?? db.symbol(modArg.evaluationScopeId ?? modOwnerId ?? pkgOrClass.id);
                        const rangeNode = db.cstNodeRange(
                          modArg.value.cstBytes[0],
                          modArg.value.cstBytes[1],
                          scopeSym,
                        ) as SyntaxNode | null;
                        modExprNode = findBindingExpr(rangeNode) ?? rangeNode;
                      }
                    }
                    const exprNode = modExprNode ?? findBindingExpr(childCst);
                    if (exprNode && flattener) {
                      const activeSet: Set<string> = (asFlattenerExt(flattener)!._activeConstLowering ??=
                        new Set<string>());
                      const constKey = `${pkgOrClass.id}:${child.id}`;
                      if (!activeSet.has(constKey)) {
                        activeSet.add(constKey);
                        const prevClassId = flattener.currentClassId;
                        flattener.currentClassId =
                          modArg?.evaluationScopeId ??
                          modOwnerId ??
                          pkgOrClass.id ??
                          child.parentId ??
                          flattener.currentClassId;
                        try {
                          const lowered = flattener.lowerExpr?.(exprNode, dae, "", substitutions) ?? -1;
                          if (lowered >= 0) return lowered;
                        } finally {
                          flattener.currentClassId = prevClassId;
                          activeSet.delete(constKey);
                        }
                      }
                    }
                  }
                }
                currSym = child;
              } else {
                const curScope = db.query<ScopeDataLike | null>("scopeData", db.baseOf(currSym.id) ?? currSym.id);
                const part = navParts[pi]!;
                const isImportedInCur =
                  Boolean(curScope?.qualifiedImports?.[part]) ||
                  Boolean(curScope?.compoundImports?.some((ci) => ci.names.includes(part))) ||
                  Boolean(
                    curScope?.unqualifiedImportPkgs?.some((pkg: string) => {
                      const pkgSym = db
                        .byName(pkg.split(".").pop()!)
                        ?.find((s) => s.kind === "Package" || s.kind === "Class");
                      return pkgSym ? db.childrenOf(pkgSym.id).some((c) => c.name === part) : false;
                    }),
                  );
                if (isImportedInCur && !flattener?.isOldFrontend && !dae.extensionMetadata?.["isOldFrontend"]) {
                  let stmtOrEqNode: SyntaxNode | null | undefined = node;
                  while (
                    stmtOrEqNode?.parent &&
                    stmtOrEqNode.type !== "component_clause" &&
                    stmtOrEqNode.type !== "some_equation" &&
                    stmtOrEqNode.type !== "simple_equation" &&
                    stmtOrEqNode.type !== "statement"
                  ) {
                    stmtOrEqNode = stmtOrEqNode.parent;
                  }
                  const errNode = stmtOrEqNode ?? node;
                  const rangeObj =
                    errNode.startIndex != null && errNode.endIndex != null
                      ? {
                          startOffset: errNode.startIndex,
                          endOffset: errNode.endIndex,
                          startPosition: errNode.startPosition,
                          endPosition: errNode.endPosition,
                        }
                      : undefined;
                  dae.diagnostics.push({
                    severity: "error",
                    code: ModelicaErrorCode.CLASS_NOT_FOUND_IN_SCOPE.code,
                    message: `Found imported name '${part}' while looking up composite name '${joined}'.`,
                    range: rangeObj,
                  });
                  return -1;
                }
                break;
              }
            }
          }
        }
        rawName = candidate;
        alreadyScoped = true;
      }
    }

    const ensureOldFrontendPiAsin = (constName: string) => {
      if (
        dae.extensionMetadata?.["isOldFrontend"] &&
        flattener &&
        db &&
        constName.endsWith("Constants.pi") &&
        !dae.functions.has("Modelica.Math.asin")
      ) {
        const asinSyms = db.byName("asin").filter((s) => s.kind === "Function" || flattener.isFunctionSym?.(s));
        for (const asinSym of asinSyms) {
          const cstText = (db.cstNode(asinSym.id) as SyntaxNode | null | undefined)?.text ?? "";
          if (cstText.includes('external "C"')) {
            const fnDae = flattener.flattenFunction?.(asinSym.id, "Modelica.Math.asin", undefined, dae);
            if (fnDae) {
              asDaeExt(fnDae).wasCalled = true;
              dae.addFunction("Modelica.Math.asin", fnDae);
            }
            break;
          }
        }
      }
    };

    if (imports && rawName.includes(".")) {
      const p = rawName.split(".");
      if (imports.has(p[0]!) && !isLocalComponentIdent(p[0]!)) {
        const mapped = [imports.get(p[0]!)!, ...p.slice(1)].join(".");
        if (db) {
          const scopeId = flattener?.currentClassId ?? flattener?.currentRootClassId;
          const constRes = lookupDbConstant(mapped, db, scopeId);
          if (constRes !== null) {
            ensureOldFrontendPiAsin(mapped);
            if (Array.isArray(constRes.value)) {
              const tailBracket = mapped.match(/\[(\d+(?:\s*,\s*\d+)*)\]$/);
              if (tailBracket) {
                const subIndices = tailBracket[1]!.split(",").map((s: string) => parseInt(s.trim(), 10));
                let indexed: unknown = constRes.value;
                for (const idx of subIndices) {
                  if (Array.isArray(indexed) && idx >= 1 && idx <= indexed.length) {
                    indexed = indexed[idx - 1];
                  } else {
                    indexed = null;
                    break;
                  }
                }
                if (typeof indexed === "string") {
                  return dae.addStringLiteral(indexed);
                }
                if (typeof indexed === "number") {
                  if (constRes.isBoolean) return dae.addBoolLiteral(indexed !== 0);
                  return constRes.isInteger ? dae.addIntLiteral(Math.round(indexed)) : dae.addRealLiteral(indexed);
                }
              }
              const elemIds = constRes.value.map((v) =>
                typeof v === "string"
                  ? dae.addStringLiteral(v)
                  : constRes.isBoolean
                    ? dae.addBoolLiteral(v !== 0)
                    : constRes.isInteger
                      ? dae.addIntLiteral(v)
                      : dae.addRealLiteral(v),
              );
              return dae.addArrayCtorExpr(elemIds);
            }
            if (typeof constRes.value === "string") {
              return dae.addStringLiteral(constRes.value);
            }
            if (constRes.isBoolean) {
              return dae.addBoolLiteral(constRes.value !== 0);
            }
            return constRes.isInteger
              ? dae.addIntLiteral(Math.round(constRes.value))
              : dae.addRealLiteral(constRes.value);
          }
        }
        rawName = mapped;
      }
    }
    if (db && flattener && dae.classKind === "function" && !rawName.includes(".") && dae.getVarIdxByName(rawName) < 0) {
      const extFlat = flattener as { _pkgConstCallCache?: Map<string, number | null> };
      const fnEncId =
        asDaeExt(dae).enclosingScopeId ??
        (flattener as { currentFunctionEnclosingScope?: SymbolId | null }).currentFunctionEnclosingScope ??
        undefined;
      if (fnEncId && extFlat._pkgConstCallCache && extFlat._pkgConstCallCache.size > 0) {
        let cPkgId = fnEncId;
        for (let step = 0; step < 5; step++) {
          const hasExtendsChild = db.childrenOf(cPkgId).some((ch) => ch.kind === "Extends");
          if (hasExtendsChild) break;
          const b = db.query<SymbolEntry | null>("resolvedBaseClass", cPkgId);
          const hasOwnMods = Boolean(db.query<EffectiveModLike | null>("effectiveModification", cPkgId)?.args?.length);
          if (b && b.id !== cPkgId && !hasOwnMods) cPkgId = b.id;
          else break;
        }
        const cachedVal = extFlat._pkgConstCallCache.get(`${cPkgId}:${rawName}`);
        if (typeof cachedVal === "number" && Number.isFinite(cachedVal)) {
          return dae.addRealLiteral(cachedVal);
        }
      }
    }
    if (db && rawName.includes(".") && dae.getVarIdxByName(rawName.split(".")[0]!) < 0) {
      const pkgScopeId = flattener?.currentParentMods?.packageScopeId;
      const scopeId = flattener?.currentClassId ?? flattener?.currentRootClassId;
      const constRes =
        (pkgScopeId && pkgScopeId !== scopeId ? lookupDbConstant(rawName, db, pkgScopeId) : null) ??
        lookupDbConstant(rawName, db, scopeId);
      if (constRes !== null) {
        ensureOldFrontendPiAsin(rawName);
        if (Array.isArray(constRes.value)) {
          const tailBracket = rawName.match(/\[([^\]]+)\]$/);
          if (tailBracket) {
            const subIndices = tailBracket[1]!.split(",").map((s: string) => {
              const t = s.trim();
              const subVal = substitutions?.get(t);
              if (typeof subVal === "number") return Math.trunc(subVal);
              const n = parseInt(t, 10);
              return Number.isFinite(n) ? n : NaN;
            });
            if (subIndices.every((idx) => Number.isInteger(idx))) {
              let indexed: unknown = constRes.value;
              for (const idx of subIndices) {
                if (Array.isArray(indexed) && idx >= 1 && idx <= indexed.length) {
                  indexed = indexed[idx - 1];
                } else {
                  indexed = null;
                  break;
                }
              }
              if (typeof indexed === "string") {
                return dae.addStringLiteral(indexed);
              }
              if (typeof indexed === "number") {
                if (constRes.isBoolean) return dae.addBoolLiteral(indexed !== 0);
                return constRes.isInteger ? dae.addIntLiteral(Math.round(indexed)) : dae.addRealLiteral(indexed);
              }
            }
          }
          const elemIds = constRes.value.map((v) =>
            typeof v === "string"
              ? dae.addStringLiteral(v)
              : constRes.isBoolean
                ? dae.addBoolLiteral(v !== 0)
                : constRes.isInteger
                  ? dae.addIntLiteral(v)
                  : dae.addRealLiteral(v),
          );
          return dae.addArrayCtorExpr(elemIds);
        }
        if (typeof constRes.value === "string") {
          return dae.addStringLiteral(constRes.value);
        }
        if (constRes.isBoolean) {
          return dae.addBoolLiteral(constRes.value !== 0);
        }
        return constRes.isInteger ? dae.addIntLiteral(Math.round(constRes.value)) : dae.addRealLiteral(constRes.value);
      }
    }

    if (db && rawName.includes(".") && dae.getVarIdxByName(rawName.split(".")[0]!) < 0) {
      const dotIdx = rawName.lastIndexOf(".");
      const enumTypeName = rawName.slice(0, dotIdx);
      const litName = rawName.slice(dotIdx + 1);
      if (dae.extensionMetadata?.["isOldFrontend"] && flattener?.currentParentMods?.args) {
        const redeclArg = getModArgs(flattener.currentParentMods)?.find(
          (a) =>
            a.redeclare &&
            a.name === enumTypeName &&
            typeof a.redeclaredTypeSpecifier === "string" &&
            a.redeclaredTypeSpecifier.startsWith("enumeration("),
        );
        if (redeclArg?.redeclaredTypeSpecifier) {
          const redeclLits = parseEnumLiteralsText(redeclArg.redeclaredTypeSpecifier)?.map(stripOuterSingleQuotes);
          if (redeclLits && redeclLits.length > 0) {
            if (!redeclLits.includes(litName)) {
              const classFqn = flattener.currentClassId
                ? (getSymbolQualifiedName(db, flattener.currentClassId) ?? "")
                : "";
              const cleanPrefix = prefix.endsWith(".") ? prefix.slice(0, -1) : prefix;
              const scopeName = cleanPrefix ? `${classFqn}$${cleanPrefix}` : classFqn;
              let eqNode: SyntaxNode | null | undefined = node;
              while (
                eqNode?.parent &&
                eqNode.type !== "simple_equation" &&
                eqNode.type !== "equation" &&
                eqNode.type !== "statement"
              ) {
                eqNode = eqNode.parent;
              }
              const errRange = {
                startOffset: eqNode?.startIndex ?? eqNode?.startOffset ?? node.startIndex,
                endOffset: eqNode?.endIndex ?? eqNode?.endOffset ?? node.endIndex,
                startPosition: eqNode?.startPosition ?? node.startPosition,
                endPosition: eqNode?.endPosition ?? node.endPosition,
              };
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                message: ModelicaErrorCode.VARIABLE_NOT_FOUND.message(rawName, scopeName),
                range: errRange,
              });
              let outerCompRef: SyntaxNode | null | undefined = node.parent;
              while (
                outerCompRef &&
                outerCompRef.type !== "component_reference" &&
                outerCompRef.type !== "primary" &&
                outerCompRef.type !== "simple_equation"
              ) {
                outerCompRef = outerCompRef.parent;
              }
              if (outerCompRef && (outerCompRef.type === "component_reference" || outerCompRef.type === "primary")) {
                const outerText = outerCompRef.text?.trim();
                if (outerText && outerText !== rawName) {
                  dae.diagnostics.push({
                    severity: "error",
                    code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
                    message: ModelicaErrorCode.VARIABLE_NOT_FOUND.message(outerText, scopeName),
                    range: errRange,
                  });
                }
              }
              return -1;
            }
          }
        }
      }
      const scopeId = flattener?.currentClassId ?? flattener?.currentRootClassId ?? undefined;
      const resolvedEnum = resolveEnumType(enumTypeName, scopeId, db);
      if (resolvedEnum) {
        const idx = resolvedEnum.literals.indexOf(litName);
        if (idx >= 0) {
          return dae.addEnumLiteral(idx + 1, `${resolvedEnum.qual}.${litName}`);
        }
      }
      const leafTypeName = enumTypeName.includes(".") ? enumTypeName.split(".").pop()! : enumTypeName;
      const typeTargets = db.byName(leafTypeName);
      for (const candidate of typeTargets) {
        const baseCandidate = getBaseEnumSymbol(db, candidate) ?? candidate;
        const literals = getSymbolEnumLiterals(db, baseCandidate);
        if (literals) {
          const idx = literals.indexOf(litName);
          if (idx >= 0) {
            const pathParts: string[] = [baseCandidate.name, litName];
            let curr: SymbolEntry | null | undefined = baseCandidate.parentId
              ? db.symbol(baseCandidate.parentId)
              : null;
            while (curr && curr.parentId !== null && curr.parentId !== 0) {
              pathParts.unshift(curr.name);
              curr = db.symbol(curr.parentId);
            }
            if (curr && curr.name) pathParts.unshift(curr.name);
            const enumPath = pathParts.join(".");
            return dae.addEnumLiteral(idx + 1, enumPath);
          }
        }
      }
    }

    rawName = resolveScopedName(rawName, alreadyScoped ? "" : prefix, dae, state.innerOuterComponents);

    // Check if rawName is an array variable like e, which has elements e[1] .. e[N] or multi-dim e[1,1] ..
    // Only expand if rawName is NOT already subscripted (does not contain '['), noArrayExpand is false, and not assignment LHS
    if (
      !isAssignmentLhs &&
      !noArrayExpand &&
      flattener?.options?.arrayMode !== "preserve" &&
      !rawName.includes("[") &&
      !(dae.classKind === "function" && flattener?.currentBindingCompName === rawName)
    ) {
      if (
        dae.hasArrayElements(rawName) ||
        (dae.getVarIdxByName(rawName) >= 0 && (dae.getVarShape(dae.getVarIdxByName(rawName))?.length ?? 0) > 0)
      ) {
        const ctor = expandVarToArrayCtor(rawName, dae);
        if (ctor !== null) return ctor;
      } else if (!dae.extensionMetadata?.["isOldFrontend"] && flattener?.options?.omcCompatibility) {
        const namedShape = getNamedArrayShape(dae, rawName);
        if (namedShape && namedShape.length > 0 && namedShape.some((d) => d === 0)) {
          return dae.addArrayCtorExpr([]);
        }
      }
    }

    const outerErr = state.outerNonConstantAccess?.find(
      (e) =>
        e.compName === prefix &&
        (e.varName === rawName || `${prefix}.${e.varName}` === rawName || e.target === rawName),
    );
    if (outerErr) {
      let clauseNode: SyntaxNode | null | undefined = node;
      while (clauseNode && clauseNode.type !== "component_clause") {
        clauseNode = clauseNode.parent;
      }
      const rangeObj = clauseNode
        ? {
            startOffset: clauseNode.startIndex ?? clauseNode.startOffset,
            endOffset: clauseNode.endIndex ?? clauseNode.endOffset,
            startPosition: clauseNode.startPosition,
            endPosition: clauseNode.endPosition,
          }
        : node.startIndex != null && node.endIndex != null
          ? {
              startOffset: node.startIndex,
              endOffset: node.endIndex,
              startPosition: node.startPosition,
              endPosition: node.endPosition,
            }
          : undefined;

      let clsNode: SyntaxNode | null | undefined = clauseNode;
      while (clsNode && clsNode.type !== "class_definition") {
        clsNode = clsNode.parent;
      }

      const getQualifiedClassName = (cNode: SyntaxNode | null | undefined): string => {
        if (!cNode) return "";
        const names: string[] = [];
        let curr: SyntaxNode | null | undefined = cNode;
        while (curr) {
          if (curr.type === "class_definition") {
            let idName = "";
            for (const ch of curr.children || []) {
              if (ch.type === "class_specifier" || ch.type === "long_class_specifier") {
                const id = ch.children?.find((c) => c.type === "identifier");
                if (id) {
                  idName = id.text?.trim();
                  break;
                }
              }
            }
            if (!idName) {
              const id = curr.children?.find((c) => c.type === "identifier");
              if (id) idName = id.text?.trim();
            }
            if (idName) names.unshift(idName);
          }
          curr = curr.parent;
        }
        return names.join(".");
      };

      const currClassSym = flattener?.currentClassId && db ? db.symbol(flattener.currentClassId) : null;
      const rootClassSym = flattener?.currentRootClassId && db ? db.symbol(flattener.currentRootClassId) : null;
      const rootClassName = rootClassSym?.name ?? "";
      const scopeName =
        currClassSym && db ? getSymbolQualifiedName(db, currClassSym.id) : getQualifiedClassName(clsNode) || "A";

      const isOldFrontend = Boolean(dae.extensionMetadata?.["isOldFrontend"]);
      if (!isOldFrontend) {
        const targetSym = db?.byName(outerErr.varName).find((s) => s.kind === "Component");
        const notifRange =
          targetSym && db
            ? getElementDiagRange(db.cstNode(targetSym.id) as FlattenerCstNode | null | undefined)
            : undefined;
        if (notifRange) {
          dae.diagnostics.push({
            severity: "notification",
            code: ModelicaErrorCode.NOTIFICATION_FROM_HERE.code,
            message: "From here:",
            range: notifRange,
          });
        }
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.PACKAGE_VARIABLE_NOT_CONSTANT.code,
          message: `Component '${outerErr.varName}' was found in an enclosing scope but is not a constant.`,
          range: getElementDiagRange(clauseNode ?? node),
        });
        return -1;
      }

      if (currClassSym && currClassSym.parentId != null) {
        const compRange = toDiagnosticRange(state.currentCompClauseRange);
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.PACKAGE_VARIABLE_NOT_CONSTANT.code,
          message: `Variable ${outerErr.compName}: Variable ${outerErr.varName} in package ${rootClassName} is not constant.`,
          range: compRange,
        });
      }

      dae.diagnostics.push({
        severity: "error",
        code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
        message: `Variable ${outerErr.varName} not found in scope ${scopeName}.`,
        range: rangeObj,
      });
      return -1;
    }
    return dae.addExpression(ExprKind.Name, dae.interner.intern(rawName));
  }

  return null;
}
