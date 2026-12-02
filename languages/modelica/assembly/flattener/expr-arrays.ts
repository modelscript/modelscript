// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  ExprKind,
  BinOp,
  VarAttrKind,
  VarAccessor,
} from "../dae";
import { ChunkedUint32Array, createChunkedInt32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { WasmBailReason } from "./constants";
import { isOmcNewInst } from "./state";
import {
  locOffset,
  locIsNull,
  locType,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locMatches,
  locParseInt,
  locChildCount,
} from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  getPathLastPart,
} from "./strings";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  addArrayCtorFromChunked,
  resolveVarToArrayCtor,
} from "./arrays";
import { findComponentDeclInClass, findSubscriptedArrayForVar } from "./cst-lookup";
import { parseArrayDimensionsLoc, parseForIndexRange } from "./dimensions";
import { locMatchesTrimmed, findBindingExpressionLoc, ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";

export function ea_collectArrayElements(self: WasmExprVisitor, argLoc: u64, out: ChunkedUint32Array): void {
  let ch = locFirstChild(argLoc);
  while (!locIsNull(ch)) {
    let len = locLen(ch);
    if (len > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.EXPRESSION) {
        let eid = self.visitLoc(ch);
        if (eid != 0xffffffff) out.push(eid);
      } else if (ct == SyntaxType.ARRAY_ARGUMENTS || ct == SyntaxType.ARRAY_ARGUMENTS_NON_FIRST) {
        self.collectArrayElements(ch, out);
      } else if (locChildCount(ch) > 0) {
        self.collectArrayElements(ch, out);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ea_collectRowElements(self: WasmExprVisitor, rowLoc: u64, out: ChunkedUint32Array): void {
  let ch = locFirstChild(rowLoc);
  while (!locIsNull(ch)) {
    let len = locLen(ch);
    if (len > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.EXPRESSION) {
        let eid = self.visitLoc(ch);
        if (eid != 0xffffffff) out.push(eid);
      } else if (locChildCount(ch) > 0 && !locMatches(ch, ",")) {
        self.collectRowElements(ch, out);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ea_collectMatrixRows(self: WasmExprVisitor, matLoc: u64, rowOut: ChunkedUint32Array): void {
  let matStart = rowOut.length;
  let rowsAdded: u32 = 0;
  let ch = locFirstChild(matLoc);
  while (!locIsNull(ch)) {
    let len = locLen(ch);
    if (len > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.EXPRESSION_LIST) {
        let itemStart = self.scratchBuffer.length;
        self.collectRowElements(ch, self.scratchBuffer);
        let itemCount = self.scratchBuffer.length - itemStart;

        let pool = self.dae.getStringPool();
        for (let i: u32 = 0; i < itemCount; i++) {
          let itemEid = self.scratchBuffer.get(itemStart + i);
          itemEid = resolveVarToArrayCtor(self.dae, pool, itemEid, self.scratchBuffer);
          self.scratchBuffer.set(itemStart + i, itemEid);
        }

        let maxRows: u32 = 1;
        let any2D: bool = false;
        let any1DCol: bool = false;
        for (let i: u32 = 0; i < itemCount; i++) {
          let item = self.scratchBuffer.get(itemStart + i);
          if (self.dae.getExprKind(item) == ExprKind.ArrayCtor) {
            let cnt = getArrayCtorCount(self.dae, item);
            if (cnt > 0 && self.dae.getExprKind(getArrayCtorElement(self.dae, item, 0)) == ExprKind.ArrayCtor) {
              any2D = true;
              if (cnt > maxRows) maxRows = cnt;
            } else if (cnt > 0 && itemCount > 1) {
              any1DCol = true;
              if (cnt > maxRows) maxRows = cnt;
            }
          }
        }

        if (itemCount == 1 && !any2D) {
          let singleEid = self.scratchBuffer.get(itemStart);
          if (self.dae.getExprKind(singleEid) == ExprKind.ArrayCtor) {
            let eCount = getArrayCtorCount(self.dae, singleEid);
            let hasSemicolon = false;
            let sib = locNextSibling(ch);
            while (!locIsNull(sib)) {
              if (locMatches(sib, ";")) { hasSemicolon = true; break; }
              sib = locNextSibling(sib);
            }
            if (!hasSemicolon && rowsAdded == 0) {
              self.scratchBuffer.length = itemStart;
              for (let i: u32 = 0; i < eCount; i++) {
                let elem = getArrayCtorElement(self.dae, singleEid, i);
                let rStart = self.scratchBuffer.length;
                self.scratchBuffer.push(elem);
                let rowCtorId = addArrayCtorFromChunked(self.dae, self.scratchBuffer, rStart, 1);
                self.scratchBuffer.length = rStart;
                rowOut.push(rowCtorId);
                rowsAdded++;
              }
              ch = locNextSibling(ch);
              continue;
            } else {
              self.scratchBuffer.length = itemStart;
              rowOut.push(singleEid);
              rowsAdded++;
              ch = locNextSibling(ch);
              continue;
            }
          }
        }

        if (any2D || (any1DCol && itemCount > 1)) {
          for (let r: u32 = 0; r < maxRows; r++) {
            let rowElementsStart = self.scratchBuffer.length;
            for (let k: u32 = 0; k < itemCount; k++) {
              let item = self.scratchBuffer.get(itemStart + k);
              if (self.dae.getExprKind(item) == ExprKind.ArrayCtor) {
                let cnt = getArrayCtorCount(self.dae, item);
                let isSub2D = cnt > 0 && self.dae.getExprKind(getArrayCtorElement(self.dae, item, 0)) == ExprKind.ArrayCtor;
                if (isSub2D) {
                  let subRowIdx = r < cnt ? r : (cnt == 1 ? 0 : r);
                  let subRowCtor = getArrayCtorElement(self.dae, item, subRowIdx);
                  let subColCount = getArrayCtorCount(self.dae, subRowCtor);
                  for (let c: u32 = 0; c < subColCount; c++) {
                    let colElem = getArrayCtorElement(self.dae, subRowCtor, c);
                    self.scratchBuffer.push(colElem);
                  }
                } else if (cnt == maxRows) {
                  let colElem = getArrayCtorElement(self.dae, item, r);
                  self.scratchBuffer.push(colElem);
                } else {
                  for (let c: u32 = 0; c < cnt; c++) {
                    let colElem = getArrayCtorElement(self.dae, item, c);
                    self.scratchBuffer.push(colElem);
                  }
                }
              } else {
                self.scratchBuffer.push(item);
              }
            }
            let rowElemCount = self.scratchBuffer.length - rowElementsStart;
            let hasReal = false;
            for (let c: u32 = 0; c < rowElemCount; c++) {
              if (self.isRealExpr(self.scratchBuffer.get(rowElementsStart + c))) {
                hasReal = true;
                break;
              }
            }
            if (hasReal) {
              for (let c: u32 = 0; c < rowElemCount; c++) {
                let eid = self.scratchBuffer.get(rowElementsStart + c);
                if (!self.isRealExpr(eid)) {
                  self.scratchBuffer.set(rowElementsStart + c, self.castToReal(eid));
                }
              }
            }
            let rowCtorId = addArrayCtorFromChunked(self.dae, self.scratchBuffer, rowElementsStart, rowElemCount);
            self.scratchBuffer.length = rowElementsStart;
            rowOut.push(rowCtorId);
            rowsAdded++;
          }
          self.scratchBuffer.length = itemStart;
          ch = locNextSibling(ch);
          continue;
        }

        if (itemCount > 0) {
          let hasReal = false;
          for (let i: u32 = 0; i < itemCount; i++) {
            if (self.isRealExpr(self.scratchBuffer.get(itemStart + i))) {
              hasReal = true;
              break;
            }
          }
          if (hasReal) {
            for (let i: u32 = 0; i < itemCount; i++) {
              let eid = self.scratchBuffer.get(itemStart + i);
              if (!self.isRealExpr(eid)) {
                self.scratchBuffer.set(itemStart + i, self.castToReal(eid));
              }
            }
          }
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.scratchBuffer, itemStart, itemCount);
          self.scratchBuffer.length = itemStart;
          rowOut.push(rowCtorId);
          rowsAdded++;
        }
      } else if (ct == SyntaxType.EXPRESSION) {
        let eid = self.visitLoc(ch);
        if (eid != 0xffffffff) {
          let pool = self.dae.getStringPool();
          eid = resolveVarToArrayCtor(self.dae, pool, eid, self.scratchBuffer);
          if (self.dae.getExprKind(eid) == ExprKind.ArrayCtor) {
            let eCount = getArrayCtorCount(self.dae, eid);
            let is1D = true;
            if (eCount > 0 && self.dae.getExprKind(getArrayCtorElement(self.dae, eid, 0)) == ExprKind.ArrayCtor) {
              is1D = false;
            }
            if (!is1D) {
              for (let i: u32 = 0; i < eCount; i++) {
                let rowCtor = getArrayCtorElement(self.dae, eid, i);
                rowOut.push(rowCtor);
                rowsAdded++;
              }
              ch = locNextSibling(ch);
              continue;
            }
            if (is1D) {
              for (let i: u32 = 0; i < eCount; i++) {
                let elem = getArrayCtorElement(self.dae, eid, i);
                let rStart = self.scratchBuffer.length;
                self.scratchBuffer.push(elem);
                let rowCtorId = addArrayCtorFromChunked(self.dae, self.scratchBuffer, rStart, 1);
                self.scratchBuffer.length = rStart;
                rowOut.push(rowCtorId);
                rowsAdded++;
              }
              ch = locNextSibling(ch);
              continue;
            }
          }
          let rowStart = self.scratchBuffer.length;
          self.scratchBuffer.push(eid);
          let rowCtorId = addArrayCtorFromChunked(self.dae, self.scratchBuffer, rowStart, 1);
          self.scratchBuffer.length = rowStart;
          rowOut.push(rowCtorId);
          rowsAdded++;
        }
      } else if (locChildCount(ch) > 0 && !locMatches(ch, ";") && !locMatches(ch, "[") && !locMatches(ch, "]")) {
        self.collectMatrixRows(ch, rowOut);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ea_findDirectForIndices(self: WasmExprVisitor, nodeLoc: u64, isRoot: boolean = true): u64 {
  if (locIsNull(nodeLoc)) return 0;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    let ct = locType(ch);
    if (ct == SyntaxType.FOR_INDICES) return ch;
    if (
      ct != SyntaxType.EXPRESSION &&
      ct != SyntaxType.PRIMARY &&
      ct != SyntaxType.LHS_EXPRESSION &&
      ct != SyntaxType.LHS_PRIMARY &&
      ct != SyntaxType.FUNCTION_ARGUMENT &&
      ct != SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST &&
      ct != SyntaxType.ARRAY_ARGUMENTS_NON_FIRST &&
      ct != SyntaxType.NAMED_ARGUMENT &&
      ct != SyntaxType.NAMED_ARGUMENTS &&
      ct != SyntaxType.COMPONENT_REFERENCE &&
      ct != SyntaxType.ARRAY_SUBSCRIPTS &&
      ct != SyntaxType.SUBSCRIPT &&
      ct != SyntaxType.MODIFICATION &&
      (isRoot || ct != SyntaxType.FUNCTION_CALL_ARGS)
    ) {
      let nested = self.findDirectForIndices(ch, false);
      if (!locIsNull(nested)) return nested;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function ea_lowerArrayComprehension(self: WasmExprVisitor, loc: u64, forInd: u64): u32 {
  let pool = self.dae.getStringPool();
  let bodyLoc: u64 = 0;
  let searchLoc: u64 = loc;
  while (!locIsNull(searchLoc)) {
    let ch = locFirstChild(searchLoc);
    let nestedArrArgs: u64 = 0;
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (locMatches(ch, "for") || locType(ch) == SyntaxType.FOR_INDICES) break;
        if (!locMatches(ch, "{") && !locMatches(ch, "(") && !locMatches(ch, ")")) {
          if (locType(ch) != SyntaxType.EXPRESSION && !locIsNull(self.findDirectForIndices(ch, false))) {
            nestedArrArgs = ch;
            break;
          }
          bodyLoc = ch;
        }
      }
      ch = locNextSibling(ch);
    }
    if (!locIsNull(nestedArrArgs) && locIsNull(bodyLoc)) {
      searchLoc = nestedArrArgs;
    } else {
      break;
    }
  }
  if (locIsNull(bodyLoc)) return 0xffffffff;

  let rangeInfo = createChunkedInt32Array(16);
  let fi1: u64 = 0;
  let fi2: u64 = 0;
  let fi3: u64 = 0;
  let fc = locFirstChild(forInd);
  while (!locIsNull(fc)) {
    let t = locType(fc);
    if (t == SyntaxType.FOR_INDEX) {
      if (fi1 == 0) fi1 = fc;
      else if (fi2 == 0) fi2 = fc;
      else if (fi3 == 0) fi3 = fc;
    } else {
      let fsub = locFirstChild(fc);
      while (!locIsNull(fsub)) {
        if (locType(fsub) == SyntaxType.FOR_INDEX) {
          if (fi1 == 0) fi1 = fsub;
          else if (fi2 == 0) fi2 = fsub;
          else if (fi3 == 0) fi3 = fsub;
        }
        fsub = locNextSibling(fsub);
      }
    }
    fc = locNextSibling(fc);
  }
  if (locIsNull(fi1)) return 0xffffffff;

  let rangePrefixPathId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
  let ok1 = parseForIndexRange(fi1, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
  if (ok1 == 0) return 0xffffffff;
  let var1 = rangeInfo.get(0) as u32;
  let s1 = rangeInfo.get(1);
  let st1 = rangeInfo.get(2);
  let e1 = rangeInfo.get(3);

  if (locIsNull(fi2)) {
    // 1D comprehension
    if (self.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      if (fl.allowDeferredComprehension && isOmcNewInst() && fl.isOmcCompatibility && s1 == 1 && st1 == 1 && e1 > 1 && e1 <= 256) {
        let prevDefer = fl.allowDeferredComprehension;
        fl.allowDeferredComprehension = false;
        let symVarExpr = self.dae.addExpression(ExprKind.Name, var1);
        self.setLoopVar(var1, symVarExpr);
        let symBodyId = self.visitLoc(bodyLoc);
        self.removeLoopVar(var1);
        fl.allowDeferredComprehension = prevDefer;
        if (symBodyId != 0xffffffff && !fl.hasError && fl.exprContainsNonCastCall(symBodyId) && fl.exprReferencesVar(symBodyId, var1)) {
          let startExpr = self.dae.addIntLiteral(s1);
          let stopExpr = self.dae.addIntLiteral(e1);
          let rangeExpr = self.dae.addExpression(ExprKind.Range, startExpr, 0xffffffff, stopExpr);
          let arrKwId = internStaticString(pool, "array");
          let compId = self.dae.addExpression(ExprKind.Comprehension, arrKwId, symBodyId, 1);
          self.dae.addExpression(ExprKind.Tuple, var1, rangeExpr, 0);
          return compId;
        }
      }
    }
    let arrStart = self.tempBuffer.length;
    for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
      let litId = self.dae.addIntLiteral(v1);
      self.setLoopVar(var1, litId);
      let elemId = self.visitLoc(bodyLoc);
      if (elemId == 0xffffffff) {
        self.removeLoopVar(var1);
        self.tempBuffer.length = arrStart;
        return 0xffffffff;
      }
      self.tempBuffer.push(elemId);
    }
    self.removeLoopVar(var1);
    let arrCount = self.tempBuffer.length - arrStart;
    let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, arrStart, arrCount);
    self.tempBuffer.length = arrStart;
    return ctorId;
  } else if (locIsNull(fi3)) {
    // 2D comprehension: {expr for i in s1:e1, j in s2:e2}
    let ok2 = parseForIndexRange(fi2, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok2 == 0) return 0xffffffff;
    let var2 = rangeInfo.get(4) as u32;
    let s2 = rangeInfo.get(5);
    let st2 = rangeInfo.get(6);
    let e2 = rangeInfo.get(7);

    let matStart = self.tempBuffer.length;
    let rowCount: u32 = 0;
    for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
      let lit2 = self.dae.addIntLiteral(v2);
      self.setLoopVar(var2, lit2);
      let rowStart = self.tempBuffer.length;
      for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
        let lit1 = self.dae.addIntLiteral(v1);
        self.setLoopVar(var1, lit1);
        let elemId = self.visitLoc(bodyLoc);
        if (elemId == 0xffffffff) {
          self.removeLoopVar(var1);
          self.removeLoopVar(var2);
          self.tempBuffer.length = matStart;
          return 0xffffffff;
        }
        self.tempBuffer.push(elemId);
      }
      let colCount = self.tempBuffer.length - rowStart;
      let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, colCount);
      self.tempBuffer.length = rowStart;
      self.tempBuffer.push(rowCtorId);
      rowCount++;
    }
    self.removeLoopVar(var1);
    self.removeLoopVar(var2);
    let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, rowCount);
    self.tempBuffer.length = matStart;
    return matCtorId;
  } else {
    // 3D comprehension: {expr for i in s1:e1, j in s2:e2, k in s3:e3}
    let ok2 = parseForIndexRange(fi2, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok2 == 0) return 0xffffffff;
    let ok3 = parseForIndexRange(fi3, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok3 == 0) return 0xffffffff;
    let var2 = rangeInfo.get(4) as u32;
    let s2 = rangeInfo.get(5);
    let st2 = rangeInfo.get(6);
    let e2 = rangeInfo.get(7);
    let var3 = rangeInfo.get(8) as u32;
    let s3 = rangeInfo.get(9);
    let st3 = rangeInfo.get(10);
    let e3 = rangeInfo.get(11);

    let cubeStart = self.tempBuffer.length;
    let planeCount: u32 = 0;
    for (let v3: i32 = s3; st3 > 0 ? v3 <= e3 : v3 >= e3; v3 += st3) {
      let lit3 = self.dae.addIntLiteral(v3);
      self.setLoopVar(var3, lit3);
      let matStart = self.tempBuffer.length;
      let rowCount: u32 = 0;
      for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
        let lit2 = self.dae.addIntLiteral(v2);
        self.setLoopVar(var2, lit2);
        let rowStart = self.tempBuffer.length;
        for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
          let lit1 = self.dae.addIntLiteral(v1);
          self.setLoopVar(var1, lit1);
          let elemId = self.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            self.removeLoopVar(var1);
            self.removeLoopVar(var2);
            self.removeLoopVar(var3);
            self.tempBuffer.length = cubeStart;
            return 0xffffffff;
          }
          self.tempBuffer.push(elemId);
        }
        let colCount = self.tempBuffer.length - rowStart;
        let rowCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, colCount);
        self.tempBuffer.length = rowStart;
        self.tempBuffer.push(rowCtorId);
        rowCount++;
      }
      let matCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, rowCount);
      self.tempBuffer.length = matStart;
      self.tempBuffer.push(matCtorId);
      planeCount++;
    }
    self.removeLoopVar(var1);
    self.removeLoopVar(var2);
    self.removeLoopVar(var3);
    let cubeCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, cubeStart, planeCount);
    self.tempBuffer.length = cubeStart;
    return cubeCtorId;
  }
}

export function ea_lowerReduction(self: WasmExprVisitor, fnNameId: u32, callArgsLoc: u64, forInd: u64): u32 {
  let pool = self.dae.getStringPool();
  let isSum = poolMatchesSimple(pool, fnNameId, "sum") || poolMatchesSimple(pool, fnNameId, ".sum");
  let isProd = poolMatchesSimple(pool, fnNameId, "product") || poolMatchesSimple(pool, fnNameId, ".product");
  let isMin = poolMatchesSimple(pool, fnNameId, "min") || poolMatchesSimple(pool, fnNameId, ".min");
  let isMax = poolMatchesSimple(pool, fnNameId, "max") || poolMatchesSimple(pool, fnNameId, ".max");

  if (!isSum && !isProd && !isMin && !isMax) return 0xffffffff;

  let bodyLoc: u64 = 0;
  let searchLoc: u64 = callArgsLoc;
  while (!locIsNull(searchLoc)) {
    let ch = locFirstChild(searchLoc);
    let nestedArgs: u64 = 0;
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (locMatches(ch, "for") || locType(ch) == SyntaxType.FOR_INDICES) break;
        if (!locMatches(ch, "(") && !locMatches(ch, ")")) {
          if (locType(ch) != SyntaxType.EXPRESSION && !locIsNull(self.findDirectForIndices(ch, false))) {
            nestedArgs = ch;
            break;
          }
          bodyLoc = ch;
        }
      }
      ch = locNextSibling(ch);
    }
    if (!locIsNull(nestedArgs) && locIsNull(bodyLoc)) {
      searchLoc = nestedArgs;
    } else {
      break;
    }
  }
  if (locIsNull(bodyLoc)) return 0xffffffff;

  let rangeInfo = createChunkedInt32Array(16);
  let fi1: u64 = 0;
  let fi2: u64 = 0;
  let fi3: u64 = 0;
  let fc = locFirstChild(forInd);
  while (!locIsNull(fc)) {
    let t = locType(fc);
    if (t == SyntaxType.FOR_INDEX) {
      if (fi1 == 0) fi1 = fc;
      else if (fi2 == 0) fi2 = fc;
      else if (fi3 == 0) fi3 = fc;
    } else {
      let fsub = locFirstChild(fc);
      while (!locIsNull(fsub)) {
        if (locType(fsub) == SyntaxType.FOR_INDEX) {
          if (fi1 == 0) fi1 = fsub;
          else if (fi2 == 0) fi2 = fsub;
          else if (fi3 == 0) fi3 = fsub;
        }
        fsub = locNextSibling(fsub);
      }
    }
    fc = locNextSibling(fc);
  }
  if (locIsNull(fi1)) return 0xffffffff;

  let rangePrefixPathId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
  let elemStart = self.tempBuffer.length;
  let ok1: u32 = 0;
  if (self.loopVarsPtr != 0 && !locIsNull(locFindMatchingDescendant(fi1, ":"))) {
    let varIdLoc0 = locFindDescendant(fi1, SyntaxType.IDENTIFIER);
    if (locIsNull(varIdLoc0)) varIdLoc0 = locFindDescendant(fi1, SyntaxType.TOKEN_IDENTIFIER_ALT);
    let rangeLoc0 = locFindChild(fi1, SyntaxType.EXPRESSION);
    if (locIsNull(rangeLoc0)) rangeLoc0 = locFindDescendant(fi1, SyntaxType.EXPRESSION);
    if (!locIsNull(varIdLoc0) && !locIsNull(rangeLoc0)) {
      let prevKR = self.keepRanges;
      self.keepRanges = true;
      let rExpr = self.visitLoc(rangeLoc0);
      self.keepRanges = prevKR;
      if (rExpr != 0xffffffff && self.dae.getExprKind(rExpr) == ExprKind.Range) {
        let rStart = self.dae.getExprData1(rExpr);
        let rStep = self.dae.getExprLeft(rExpr);
        let rStop = self.dae.getExprRight(rExpr);
        if (
          self.dae.getExprKind(rStart) == ExprKind.IntLiteral &&
          self.dae.getExprKind(rStop) == ExprKind.IntLiteral
        ) {
          let sv = self.evalConstIntArg(rStart);
          let ev = self.evalConstIntArg(rStop);
          let stv: i32 = rStep != 0xffffffff ? self.evalConstIntArg(rStep) : 1;
          if (sv != I32.MIN_VALUE && ev != I32.MIN_VALUE && stv != I32.MIN_VALUE && stv != 0) {
            rangeInfo.push(locIntern(pool, varIdLoc0) as i32);
            rangeInfo.push(sv);
            rangeInfo.push(stv);
            rangeInfo.push(ev);
            ok1 = 1;
          }
        }
      }
    }
  }
  if (ok1 == 0) {
    ok1 = parseForIndexRange(fi1, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok1 == 2) {
      ok1 = 0;
      rangeInfo.length = 0;
    }
  }
  if (ok1 == 0 && locIsNull(fi2)) {
    let varIdLoc = locFindDescendant(fi1, SyntaxType.IDENTIFIER);
    if (locIsNull(varIdLoc)) varIdLoc = locFindDescendant(fi1, SyntaxType.TOKEN_IDENTIFIER_ALT);
    let var1 = !locIsNull(varIdLoc) ? locIntern(pool, varIdLoc) : 0;
    let rangeExprLoc: u64 = 0;
    let seenIn = false;
    let fch = locFirstChild(fi1);
    while (!locIsNull(fch)) {
      if (locLen(fch) > 0) {
        if (!seenIn && locMatches(fch, "in")) seenIn = true;
        else if (seenIn) { rangeExprLoc = fch; break; }
      }
      fch = locNextSibling(fch);
    }
    if (locIsNull(rangeExprLoc)) {
      rangeExprLoc = locFindDescendant(fi1, SyntaxType.EXPRESSION);
    }
    // Implicit range: `sum(x[i] for i)` — infer 1..size(x, 1) from subscripted array in bodyLoc
    if (locIsNull(rangeExprLoc) && var1 != 0) {
      let crLoc = locType(bodyLoc) == SyntaxType.COMPONENT_REFERENCE
        ? bodyLoc
        : locFindDescendant(bodyLoc, SyntaxType.COMPONENT_REFERENCE);
      if (!locIsNull(crLoc)) {
        let arrIdLoc = locFindDescendant(crLoc, SyntaxType.IDENTIFIER);
        if (locIsNull(arrIdLoc)) arrIdLoc = locFindDescendant(crLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (locIsNull(arrIdLoc)) arrIdLoc = locFirstNonEmptyChild(crLoc);
        if (!locIsNull(arrIdLoc)) {
          let arrNameId = self.resolveVarName(locIntern(pool, arrIdLoc));
          let d1: u32 = 0;
          if (self.hasArrayShape(arrNameId) && self.getArrayNDims(arrNameId) >= 1) {
            d1 = self.getArrayShapeDim(arrNameId, 1);
          }
          if (d1 == 0) {
            while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, arrNameId, d1 + 1)) >= 0) {
              d1++;
            }
          }
          if (d1 > 0) {
            for (let v1: i32 = 1; v1 <= (d1 as i32); v1++) {
              self.setLoopVar(var1, self.dae.addIntLiteral(v1));
              let elemId = self.visitLoc(bodyLoc);
              if (elemId == 0xffffffff) {
                self.removeLoopVar(var1);
                self.tempBuffer.length = elemStart;
                return 0xffffffff;
              }
              self.tempBuffer.push(elemId);
            }
            self.removeLoopVar(var1);
            ok1 = 1;
          }
        }
      }
    }
    if (ok1 == 0 && var1 != 0 && rangeExprLoc != 0) {
      let colId = self.visitLoc(rangeExprLoc);
      if (colId != 0xffffffff) {
        let ck = self.dae.getExprKind(colId);
        if (ck == ExprKind.ArrayCtor) {
          let cnt = getArrayCtorCount(self.dae, colId);
          for (let ci: u32 = 0; ci < cnt; ci++) {
            self.setLoopVar(var1, getArrayCtorElement(self.dae, colId, ci));
            let elemId = self.visitLoc(bodyLoc);
            if (elemId == 0xffffffff) {
              self.removeLoopVar(var1);
              self.tempBuffer.length = elemStart;
              return 0xffffffff;
            }
            self.tempBuffer.push(elemId);
          }
          self.removeLoopVar(var1);
        } else if (ck == ExprKind.Name) {
          let colNameId = self.dae.getExprData1(colId);
          if (self.hasArrayShape(colNameId) && self.getArrayNDims(colNameId) == 1) {
            let d1 = self.getArrayShapeDim(colNameId, 1);
            let usePrefixScan = d1 > 0 && self.dae.lookupVariableByName(concatArrayIndex1D(pool, colNameId, 1)) < 0;
            let scanStart = self.scratchBuffer.length;
            if (usePrefixScan) {
              let baseLen = pool.stringLengths.get(colNameId);
              let baseOff = pool.stringOffsets.get(colNameId);
              for (let k: u32 = 0; k < self.dae.varCount; k++) {
                let vNameId = VarAccessor.at(self.dae.getVarData(), k).nameId;
                if (pool.stringLengths.get(vNameId) > baseLen + 1) {
                  let vOff = pool.stringOffsets.get(vNameId);
                  if (pool.charBuffer.get(vOff + baseLen) == 91) { // '['
                    let match = true;
                    for (let j: u32 = 0; j < baseLen; j++) {
                      if (pool.charBuffer.get(vOff + j) != pool.charBuffer.get(baseOff + j)) {
                        match = false;
                        break;
                      }
                    }
                    if (match) {
                      self.scratchBuffer.push(k);
                      if (self.scratchBuffer.length - scanStart >= d1) break;
                    }
                  }
                }
              }
              if (self.scratchBuffer.length - scanStart != d1) {
                self.scratchBuffer.length = scanStart;
                return 0xffffffff;
              }
            }
            for (let ci: u32 = 1; ci <= d1; ci++) {
              let elemNameId: u32 = 0;
              let vi: i32 = -1;
              if (usePrefixScan) {
                vi = self.scratchBuffer.get(scanStart + ci - 1) as i32;
                elemNameId = VarAccessor.at(self.dae.getVarData(), vi as u32).nameId;
              } else {
                elemNameId = concatArrayIndex1D(pool, colNameId, ci);
                vi = self.dae.lookupVariableByName(elemNameId);
              }
              let itemExpr: u32 = 0xffffffff;
              if (vi >= 0) {
                let varAcc = VarAccessor.at(self.dae.getVarData(), vi as u32);
                if (varAcc.variability == Variability.Constant) {
                  let bExpr = self.dae.getVarAttrExpr(vi as u32, VarAttrKind.Binding as u32);
                  if (bExpr != 0xffffffff) {
                    itemExpr = bExpr;
                  } else if (varAcc.varType == VarType.Enumeration) {
                    itemExpr = self.dae.addExpression(ExprKind.EnumLiteral, varAcc.startValue as i32, 0);
                  } else if (varAcc.varType == VarType.Integer) {
                    itemExpr = self.dae.addIntLiteral(varAcc.startValue as i32);
                  } else if (varAcc.varType == VarType.Real) {
                    itemExpr = self.dae.addRealLiteral(varAcc.startValue);
                  }
                }
              }
              if (itemExpr == 0xffffffff) {
                itemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
              }
              self.setLoopVar(var1, itemExpr);
              let elemId = self.visitLoc(bodyLoc);
              if (elemId == 0xffffffff) {
                self.removeLoopVar(var1);
                self.scratchBuffer.length = scanStart;
                self.tempBuffer.length = elemStart;
                return 0xffffffff;
              }
              self.tempBuffer.push(elemId);
            }
            self.scratchBuffer.length = scanStart;
            self.removeLoopVar(var1);
          } else if (self.flattenerPtr != 0) {
            // Iteration over an enumeration type: e.g. `max(e for e in E)`
            let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
            let enumLoc = fl.findClassLoc(fl.currentClassLoc, colNameId, pool);
            if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, colNameId, pool);
            let enumListLoc: u64 = !locIsNull(enumLoc) ? locFindDescendant(enumLoc, SyntaxType.ENUM_LIST) : 0;
            if (!locIsNull(enumListLoc)) {
              let lits = new Array<u32>();
              let stk = new Array<u64>();
              stk.push(enumListLoc);
              while (stk.length > 0) {
                let cur = stk.pop();
                if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
                  let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
                  if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
                  if (!locIsNull(idLoc)) lits.push(locIntern(pool, idLoc));
                  continue;
                }
                let sibs = new Array<u64>();
                let ch = locFirstChild(cur);
                while (!locIsNull(ch)) {
                  sibs.push(ch);
                  ch = locNextSibling(ch);
                }
                for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
              }
              if (lits.length > 0) {
                for (let li: i32 = 0; li < lits.length; li++) {
                  let fullLitId = pool.concatIds(colNameId, lits[li]);
                  let itemExpr = self.dae.addExpression(ExprKind.EnumLiteral, li + 1, fullLitId);
                  self.setLoopVar(var1, itemExpr);
                  let elemId = self.visitLoc(bodyLoc);
                  if (elemId == 0xffffffff) {
                    self.removeLoopVar(var1);
                    self.tempBuffer.length = elemStart;
                    return 0xffffffff;
                  }
                  self.tempBuffer.push(elemId);
                }
                self.removeLoopVar(var1);
              } else {
                return 0xffffffff;
              }
            } else {
              return 0xffffffff;
            }
          } else {
            return 0xffffffff;
          }
        } else if (ck == ExprKind.Range) {
          let startId = self.dae.getExprData1(colId);
          let stepId = self.dae.getExprLeft(colId);
          let stopId = self.dae.getExprRight(colId);
          let kStart = self.dae.getExprKind(startId);
          let kStop = self.dae.getExprKind(stopId);
          if ((kStart == ExprKind.EnumLiteral && kStop == ExprKind.EnumLiteral) ||
              (kStart == ExprKind.IntLiteral && kStop == ExprKind.IntLiteral)) {
            let sOrd = self.dae.getExprData1(startId) as i32;
            let eOrd = self.dae.getExprData1(stopId) as i32;
            let stOrd: i32 = 1;
            if (stepId != 0xffffffff && self.dae.getExprKind(stepId) == ExprKind.IntLiteral) {
              stOrd = self.dae.getExprData1(stepId) as i32;
            }
            if (stOrd == 0) return 0xffffffff;
            for (let v1: i32 = sOrd; stOrd > 0 ? v1 <= eOrd : v1 >= eOrd; v1 += stOrd) {
              let itemExpr: u32;
              if (kStart == ExprKind.EnumLiteral) {
                itemExpr = v1 == sOrd ? startId : (v1 == eOrd ? stopId : self.dae.addExpression(ExprKind.EnumLiteral, v1, 0));
              } else {
                itemExpr = self.dae.addIntLiteral(v1);
              }
              self.setLoopVar(var1, itemExpr);
              let elemId = self.visitLoc(bodyLoc);
              if (elemId == 0xffffffff) {
                self.removeLoopVar(var1);
                self.tempBuffer.length = elemStart;
                return 0xffffffff;
              }
              self.tempBuffer.push(elemId);
            }
            self.removeLoopVar(var1);
          } else if (kStart == ExprKind.Name && kStop == ExprKind.Name && self.flattenerPtr != 0) {
            let startNameId = self.dae.getExprData1(startId);
            let stopNameId = self.dae.getExprData1(stopId);
            if (pool.hasDot(startNameId) && pool.hasDot(stopNameId)) {
              let enumTypeId = pool.getParentPrefix(startNameId);
              if (enumTypeId == pool.getParentPrefix(stopNameId)) {
                let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
                let enumLoc = fl.findClassLoc(fl.currentClassLoc, enumTypeId, pool);
                if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, enumTypeId, pool);
                let enumListLoc: u64 = !locIsNull(enumLoc) ? locFindDescendant(enumLoc, SyntaxType.ENUM_LIST) : 0;
                if (!locIsNull(enumListLoc)) {
                  let lits = new Array<u32>();
                  let stk = new Array<u64>();
                  stk.push(enumListLoc);
                  while (stk.length > 0) {
                    let cur = stk.pop();
                    if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
                      let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
                      if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
                      if (!locIsNull(idLoc)) lits.push(locIntern(pool, idLoc));
                      continue;
                    }
                    let sibs = new Array<u64>();
                    let ch = locFirstChild(cur);
                    while (!locIsNull(ch)) {
                      sibs.push(ch);
                      ch = locNextSibling(ch);
                    }
                    for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
                  }
                  let sLit = getPathLastPart(pool, startNameId);
                  let eLit = getPathLastPart(pool, stopNameId);
                  let sIdx: i32 = -1;
                  let eIdx: i32 = -1;
                  for (let li: i32 = 0; li < lits.length; li++) {
                    if (lits[li] == sLit) sIdx = li;
                    if (lits[li] == eLit) eIdx = li;
                  }
                  let stv: i32 = stepId != 0xffffffff ? self.evalConstIntArg(stepId) : 1;
                  if (sIdx >= 0 && eIdx >= 0 && stv != I32.MIN_VALUE && stv != 0) {
                    let qualPrefix = fl.getCanonicalClassName(enumLoc, pool);
                    if (qualPrefix == 0) qualPrefix = enumTypeId;
                    for (let li: i32 = sIdx; stv > 0 ? li <= eIdx : li >= eIdx; li += stv) {
                      let fullLitId = pool.concatIds(qualPrefix, lits[li]);
                      self.setLoopVar(var1, self.dae.addExpression(ExprKind.Name, fullLitId));
                      let elemId = self.visitLoc(bodyLoc);
                      if (elemId == 0xffffffff) {
                        self.removeLoopVar(var1);
                        self.tempBuffer.length = elemStart;
                        return 0xffffffff;
                      }
                      self.tempBuffer.push(elemId);
                    }
                    self.removeLoopVar(var1);
                  } else {
                    return 0xffffffff;
                  }
                } else {
                  return 0xffffffff;
                }
              } else {
                return 0xffffffff;
              }
            } else {
              return 0xffffffff;
            }
          } else {
            return 0xffffffff;
          }
        } else if (ck == ExprKind.Range) {
          let rStart = self.dae.getExprData1(colId);
          let rStep = self.dae.getExprLeft(colId);
          let rStop = self.dae.getExprRight(colId);
          let sv = self.evalConstIntArg(rStart);
          let ev = self.evalConstIntArg(rStop);
          let stv: i32 = rStep != 0xffffffff ? self.evalConstIntArg(rStep) : 1;
          if (sv != I32.MIN_VALUE && ev != I32.MIN_VALUE && stv != I32.MIN_VALUE && stv != 0) {
            for (let v1: i32 = sv; stv > 0 ? v1 <= ev : v1 >= ev; v1 += stv) {
              self.setLoopVar(var1, self.dae.addIntLiteral(v1));
              let elemId = self.visitLoc(bodyLoc);
              if (elemId == 0xffffffff) {
                self.removeLoopVar(var1);
                self.tempBuffer.length = elemStart;
                return 0xffffffff;
              }
              self.tempBuffer.push(elemId);
            }
            self.removeLoopVar(var1);
          } else {
            return 0xffffffff;
          }
        } else {
          return 0xffffffff;
        }
      } else {
        return 0xffffffff;
      }
    } else if (ok1 == 0 && var1 != 0 && rangeExprLoc == 0) {
      // Implicit range: e.g., `sum(x[i] for i)` — infer 1D size from subscripted array in `bodyLoc`.
      let arrBaseId: u32 = findSubscriptedArrayForVar(bodyLoc, var1, pool);
      if (arrBaseId == 0) return 0xffffffff;
      let fullArrId = self.prefixHash != 0 ? pool.concatIds(self.prefixHash, arrBaseId) : arrBaseId;
      let dim1: i32 = self.getArrayShapeDim(fullArrId, 1) as i32;
      if (dim1 <= 0 && fullArrId != arrBaseId) dim1 = self.getArrayShapeDim(arrBaseId, 1) as i32;
      let probeBase = fullArrId;
      if (dim1 <= 0) {
        let k: u32 = 1;
        while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, probeBase, k)) >= 0) {
          k++;
        }
        if (k == 1 && probeBase != arrBaseId) {
          probeBase = arrBaseId;
          while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, probeBase, k)) >= 0) {
            k++;
          }
        }
        dim1 = (k - 1) as i32;
      }
      if (dim1 <= 0) return 0xffffffff;
      for (let v1: i32 = 1; v1 <= dim1; v1++) {
        self.setLoopVar(var1, self.dae.addIntLiteral(v1));
        let elemId = self.visitLoc(bodyLoc);
        if (elemId == 0xffffffff) {
          self.removeLoopVar(var1);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        self.tempBuffer.push(elemId);
      }
      self.removeLoopVar(var1);
    } else if (ok1 == 0) {
      return 0xffffffff;
    }
  } else if (ok1 == 0) {
    if (!locIsNull(fi2) && locIsNull(fi3)) {
      // Dependent 2D reduction where `fi1` references `fi2`'s loop variable: e.g. `sum(j for j in 1:i, i in 1:4)`.
      let rangeInfo2 = createChunkedInt32Array(8);
      let ok2 = parseForIndexRange(fi2, self.dae, pool, rangeInfo2, rangePrefixPathId, self.scopeStackPtr);
      if (ok2 == 0) return 0xffffffff;
      let var2 = rangeInfo2.get(0) as u32;
      let s2 = rangeInfo2.get(1);
      let st2 = rangeInfo2.get(2);
      let e2 = rangeInfo2.get(3);
      let var1Loc = locFindDescendant(fi1, SyntaxType.IDENTIFIER);
      if (locIsNull(var1Loc)) var1Loc = locFindDescendant(fi1, SyntaxType.TOKEN_IDENTIFIER_ALT);
      let var1 = !locIsNull(var1Loc) ? locIntern(pool, var1Loc) : 0;
      let rangeExprLoc1: u64 = 0;
      let seenIn1 = false;
      let fch1 = locFirstChild(fi1);
      while (!locIsNull(fch1)) {
        if (locLen(fch1) > 0) {
          if (!seenIn1 && locMatches(fch1, "in")) seenIn1 = true;
          else if (seenIn1) { rangeExprLoc1 = fch1; break; }
        }
        fch1 = locNextSibling(fch1);
      }
      if (locIsNull(rangeExprLoc1)) {
        rangeExprLoc1 = locFindDescendant(fi1, SyntaxType.EXPRESSION);
      }
      if (var1 == 0 || rangeExprLoc1 == 0) return 0xffffffff;
      for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
        self.setLoopVar(var2, self.dae.addIntLiteral(v2));
        let col1 = self.visitLoc(rangeExprLoc1);
        if (col1 == 0xffffffff || self.dae.getExprKind(col1) != ExprKind.Range) {
          self.removeLoopVar(var2);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        let rStart = self.dae.getExprData1(col1);
        let rStep = self.dae.getExprLeft(col1);
        let rStop = self.dae.getExprRight(col1);
        if (self.dae.getExprKind(rStart) != ExprKind.IntLiteral || self.dae.getExprKind(rStop) != ExprKind.IntLiteral) {
          self.removeLoopVar(var2);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        let s1 = self.dae.getExprData1(rStart) as i32;
        let e1 = self.dae.getExprData1(rStop) as i32;
        let st1: i32 = 1;
        if (rStep != 0xffffffff && self.dae.getExprKind(rStep) == ExprKind.IntLiteral) {
          st1 = self.dae.getExprData1(rStep) as i32;
        }
        if (st1 == 0) {
          self.removeLoopVar(var2);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
          self.setLoopVar(var1, self.dae.addIntLiteral(v1));
          let elemId = self.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            self.removeLoopVar(var1);
            self.removeLoopVar(var2);
            self.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          self.tempBuffer.push(elemId);
        }
        self.removeLoopVar(var1);
      }
      self.removeLoopVar(var2);
    } else {
      return 0xffffffff;
    }
  } else {
    let var1 = rangeInfo.get(0) as u32;
    let s1 = rangeInfo.get(1);
    let st1 = rangeInfo.get(2);
    let e1 = rangeInfo.get(3);

    if (locIsNull(fi2)) {
      // 1D reduction
      for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
        let litId = self.dae.addIntLiteral(v1);
        self.setLoopVar(var1, litId);
        let elemId = self.visitLoc(bodyLoc);
        if (elemId == 0xffffffff) {
          self.removeLoopVar(var1);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        self.tempBuffer.push(elemId);
      }
      self.removeLoopVar(var1);
    } else if (locIsNull(fi3)) {
    // 2D reduction: e.g. sum((1/(i+j-1)) for i in 1:n, j in 1:n)
    let ok2 = parseForIndexRange(fi2, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok2 == 0) return 0xffffffff;
    let var2 = rangeInfo.get(4) as u32;
    let s2 = rangeInfo.get(5);
    let st2 = rangeInfo.get(6);
    let e2 = rangeInfo.get(7);

    for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
      let lit1 = self.dae.addIntLiteral(v1);
      self.setLoopVar(var1, lit1);
      for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
        let lit2 = self.dae.addIntLiteral(v2);
        self.setLoopVar(var2, lit2);
        let elemId = self.visitLoc(bodyLoc);
        if (elemId == 0xffffffff) {
          self.removeLoopVar(var1);
          self.removeLoopVar(var2);
          self.tempBuffer.length = elemStart;
          return 0xffffffff;
        }
        self.tempBuffer.push(elemId);
      }
    }
    self.removeLoopVar(var1);
    self.removeLoopVar(var2);
  } else {
    // 3D reduction
    let ok2 = parseForIndexRange(fi2, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok2 == 0) return 0xffffffff;
    let ok3 = parseForIndexRange(fi3, self.dae, pool, rangeInfo, rangePrefixPathId, self.scopeStackPtr);
    if (ok3 == 0) return 0xffffffff;
    let var2 = rangeInfo.get(4) as u32;
    let s2 = rangeInfo.get(5);
    let st2 = rangeInfo.get(6);
    let e2 = rangeInfo.get(7);
    let var3 = rangeInfo.get(8) as u32;
    let s3 = rangeInfo.get(9);
    let st3 = rangeInfo.get(10);
    let e3 = rangeInfo.get(11);

    for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
      let lit1 = self.dae.addIntLiteral(v1);
      self.setLoopVar(var1, lit1);
      for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
        let lit2 = self.dae.addIntLiteral(v2);
        self.setLoopVar(var2, lit2);
        for (let v3: i32 = s3; st3 > 0 ? v3 <= e3 : v3 >= e3; v3 += st3) {
          let lit3 = self.dae.addIntLiteral(v3);
          self.setLoopVar(var3, lit3);
          let elemId = self.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            self.removeLoopVar(var1);
            self.removeLoopVar(var2);
            self.removeLoopVar(var3);
            self.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          self.tempBuffer.push(elemId);
        }
      }
    }
    self.removeLoopVar(var1);
    self.removeLoopVar(var2);
    self.removeLoopVar(var3);
  }
  }

  let elemCount = self.tempBuffer.length - elemStart;
  if (elemCount == 0) {
    if (isSum) return self.dae.addRealLiteral(0.0);
    if (isProd) return self.dae.addRealLiteral(1.0);
    if (isMin || isMax) {
      let emptyArr = self.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0);
      return self.dae.addExpression(ExprKind.Call, fnNameId, emptyArr, 1);
    }
    return 0xffffffff;
  }

  let acc = self.tempBuffer.get(elemStart);
  if (isSum) {
    for (let i: u32 = 1; i < elemCount; i++) {
      acc = self.lowerBinary(BinOp.Add as u16, acc, self.tempBuffer.get(elemStart + i));
    }
  } else if (isProd) {
    for (let i: u32 = 1; i < elemCount; i++) {
      acc = self.lowerBinary(BinOp.Mul as u16, acc, self.tempBuffer.get(elemStart + i));
    }
  } else if (isMin || isMax) {
    for (let i: u32 = 1; i < elemCount; i++) {
      let elem = self.tempBuffer.get(elemStart + i);
      let kAcc = self.dae.getExprKind(acc);
      let kElem = self.dae.getExprKind(elem);
      if (kAcc == ExprKind.IntLiteral && kElem == ExprKind.IntLiteral) {
        let iAcc = self.dae.getExprData1(acc) as i32;
        let iElem = self.dae.getExprData1(elem) as i32;
        let resInt = isMin ? (iAcc < iElem ? iAcc : iElem) : (iAcc > iElem ? iAcc : iElem);
        acc = self.dae.addIntLiteral(resInt);
      } else if ((kAcc == ExprKind.RealLiteral || kAcc == ExprKind.IntLiteral) &&
                 (kElem == ExprKind.RealLiteral || kElem == ExprKind.IntLiteral)) {
        let vAcc = kAcc == ExprKind.RealLiteral ? self.dae.getExprRealValue(acc) : ((self.dae.getExprData1(acc) as i32) as f64);
        let vElem = kElem == ExprKind.RealLiteral ? self.dae.getExprRealValue(elem) : ((self.dae.getExprData1(elem) as i32) as f64);
        let resVal = isMin ? (vAcc < vElem ? vAcc : vElem) : (vAcc > vElem ? vAcc : vElem);
        acc = self.dae.addRealLiteral(resVal);
      } else if (kAcc == ExprKind.BoolLiteral && kElem == ExprKind.BoolLiteral) {
        let bAcc = self.dae.getExprData1(acc) != 0;
        let bElem = self.dae.getExprData1(elem) != 0;
        let resBool = isMin ? (bAcc && bElem) : (bAcc || bElem);
        acc = self.dae.addExpression(ExprKind.BoolLiteral, resBool ? 1 : 0);
      } else if (kAcc == ExprKind.EnumLiteral && kElem == ExprKind.EnumLiteral) {
        let oAcc = self.dae.getExprData1(acc) as i32;
        let oElem = self.dae.getExprData1(elem) as i32;
        if (isMin ? oElem < oAcc : oElem > oAcc) {
          acc = elem;
        }
      } else {
        let callNameId = internStaticString(pool, isMin ? "min" : "max");
        let cid = self.dae.addCall(callNameId as i32, acc, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, elem, 0);
        acc = cid;
      }
    }
  } else {
    self.tempBuffer.length = elemStart;
    return 0xffffffff;
  }

  self.tempBuffer.length = elemStart;
  return acc;
}


export function ea_collectTupleExprs(self: WasmExprVisitor, loc: u64, out: ChunkedUint32Array): boolean {
  let curr = locFirstChild(loc);
  while (!locIsNull(curr)) {
    if (locLen(curr) > 0 && !locMatches(curr, "(") && !locMatches(curr, ")") && !locMatches(curr, ",")) {
      let ct = locType(curr);
      if (ct == SyntaxType.EXPRESSION || ct == SyntaxType.COMPONENT_REFERENCE) {
        let eid = self.visitLoc(curr);
        if (eid == 0xffffffff) return false;
        out.push(eid);
      } else if (ct == SyntaxType.OUTPUT_EXPRESSION_LIST || locType(curr) == 0) {
        if (!self.collectTupleExprs(curr, out)) return false;
      } else {
        // If it's an auxiliary list wrapper with commas inside, recurse; otherwise lower as expr
        let hasComma = !locIsNull(locFindMatchingDescendant(curr, ","));
        if (hasComma && ct != SyntaxType.FUNCTION_CALL && ct != SyntaxType.ARRAY_SUBSCRIPTS) {
          if (!self.collectTupleExprs(curr, out)) return false;
        } else {
          let eid = self.visitLoc(curr);
          if (eid == 0xffffffff) return false;
          out.push(eid);
        }
      }
    }
    curr = locNextSibling(curr);
  }
  return true;
}
