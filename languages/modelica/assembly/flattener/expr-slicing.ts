// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { ExprKind } from "../dae";
import { ChunkedUint32Array } from "../array";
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
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  getPathLastPart,
} from "./strings";
import { getArrayCtorElement, getArrayCtorCount, addArrayCtorFromChunked } from "./arrays";
import { findComponentDeclInClass } from "./cst-lookup";
import { parseArrayDimensionsLoc } from "./dimensions";
import { locMatchesTrimmed, findBindingExpressionLoc, ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";

export function ea_collectSubscripts(self: WasmExprVisitor, nodeLoc: u64, baseNameId: u32 = 0, subStart: u32 = 0): void {
  if (locIsNull(nodeLoc)) return;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.SUBSCRIPT) {
      let dimIdx: u32 = (self.tempBuffer.length - subStart) + 1;
      let dSize: u32 = 0;
      if (baseNameId != 0) {
        dSize = self.getArrayShapeDim(baseNameId, dimIdx);
        if (dSize == 0) {
          let pool = self.dae.getStringPool();
          if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, 1)) >= 0) {
            if (dimIdx == 1) {
              while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, dSize + 1, 1)) >= 0) dSize++;
            } else if (dimIdx == 2) {
              while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, dSize + 1)) >= 0) dSize++;
            }
          } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, 1)) >= 0) {
            while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, dSize + 1)) >= 0) dSize++;
          }
        }
      }
      let subVal = self.evalIntSubscript(ch, dSize > 0 ? dSize : 1);
      self.tempBuffer.push(subVal as u32);
    } else {
      self.collectSubscripts(ch, baseNameId, subStart);
    }
    ch = locNextSibling(ch);
  }
}

export function ea_appendComponentRefParts(self: WasmExprVisitor, nodeLoc: u64, pool: ArenaStringPool, currentNameId: u32, stopLoc: u64 = 0): u32 {
  if (locIsNull(nodeLoc) || self.stopLocReached) return currentNameId;
  if (stopLoc != 0 && nodeLoc == stopLoc) {
    self.stopLocReached = true;
    return currentNameId;
  }
  let ct = locType(nodeLoc);

  // 1. Identifier
  if (ct == SyntaxType.IDENTIFIER || ct == SyntaxType.TOKEN_IDENTIFIER_ALT || ct == SyntaxType.NAME) {
    let partId = locIntern(pool, nodeLoc);
    if (currentNameId == 0) {
      return partId;
    } else {
      return pool.concatIds(currentNameId, partId);
    }
  }

  // 2. Array Subscripts
  if (ct == SyntaxType.ARRAY_SUBSCRIPTS) {
    let subStart = self.tempBuffer.length;
    self.collectSubscripts(nodeLoc, currentNameId, subStart);
    let subCount = self.tempBuffer.length - subStart;
    let sub1: i32 = subCount >= 1 ? (self.tempBuffer.get(subStart) as i32) : 0;
    let sub2: i32 = subCount >= 2 ? (self.tempBuffer.get(subStart + 1) as i32) : 0;
    let sub3: i32 = subCount >= 3 ? (self.tempBuffer.get(subStart + 2) as i32) : 0;
    self.tempBuffer.length = subStart;

    if (currentNameId != 0) {
      let expectedNDims: u32 = 0;
      let targetId = currentNameId;
      let d1 = self.getArrayShapeDim(targetId, 1);
      if (d1 == 0 && self.scopeStackPtr != 0) {
        let prefixId = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
        if (prefixId != 0) {
          let prefixedId = pool.concatIds(prefixId, currentNameId);
          d1 = self.getArrayShapeDim(prefixedId, 1);
          if (d1 > 0) targetId = prefixedId;
        }
      }
      if (d1 > 0) {
        let d2 = self.getArrayShapeDim(targetId, 2);
        let d3 = self.getArrayShapeDim(targetId, 3);
        expectedNDims = d3 > 0 ? 3 : (d2 > 0 ? 2 : 1);
      }
      if (expectedNDims > 0 && (subCount as u32) > expectedNDims) {
        if (self.flattenerPtr != 0) {
          changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
        }
        return 0;
      }
      if (subCount >= 3 && sub1 > 0 && sub2 > 0 && sub3 > 0) {
        return concatArrayIndex3D(pool, currentNameId, sub1 as u32, sub2 as u32, sub3 as u32);
      } else if (subCount >= 2 && sub1 > 0 && sub2 > 0) {
        return concatArrayIndex2D(pool, currentNameId, sub1 as u32, sub2 as u32);
      } else if (subCount >= 1 && sub1 > 0) {
        return concatArrayIndex1D(pool, currentNameId, sub1 as u32);
      }
    }
    return currentNameId;
  }

  // 3. Skip punctuation
  if (locMatches(nodeLoc, ".") || locMatches(nodeLoc, ",") || locMatches(nodeLoc, "[") || locMatches(nodeLoc, "]")) {
    return currentNameId;
  }

  // 4. Any intermediate compound node (such as rule 321 or component_reference itself):
  let child = locFirstChild(nodeLoc);
  while (!locIsNull(child)) {
    if (stopLoc != 0 && child == stopLoc) {
      self.stopLocReached = true;
      break;
    }
    currentNameId = self.appendComponentRefParts(child, pool, currentNameId, stopLoc);
    if (self.stopLocReached) break;
    child = locNextSibling(child);
  }
  return currentNameId;
}

export function ea_collectSubscriptLocs(self: WasmExprVisitor, nodeLoc: u64): void {
  if (locIsNull(nodeLoc)) return;
  let ch = locFirstChild(nodeLoc);
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.SUBSCRIPT) {
      if (self.subLoc1 == 0) self.subLoc1 = ch;
      else if (self.subLoc2 == 0) self.subLoc2 = ch;
      else if (self.subLoc3 == 0) self.subLoc3 = ch;
    } else if (!locMatches(ch, "[") && !locMatches(ch, "]") && !locMatches(ch, ",")) {
      self.collectSubscriptLocs(ch);
    }
    ch = locNextSibling(ch);
  }
}

export function ea_hasSliceSubscript(self: WasmExprVisitor, subLoc: u64): bool {
  if (locIsNull(subLoc)) return false;
  if (!locIsNull(locFindMatchingDescendant(subLoc, ":"))) return true;
  if (!locIsNull(locFindMatchingDescendant(subLoc, "{"))) return true;
  return false;
}

export function ea_findSliceSubscript(self: WasmExprVisitor, loc: u64): u64 {
  if (locIsNull(loc)) return 0;
  let ch = locFirstChild(loc);
  let found: u64 = 0;
  while (!locIsNull(ch)) {
    if (locType(ch) == SyntaxType.ARRAY_SUBSCRIPTS && self.hasSliceSubscript(ch)) {
      found = ch;
    } else {
      let nested = self.findSliceSubscript(ch);
      if (!locIsNull(nested)) found = nested;
    }
    ch = locNextSibling(ch);
  }
  return found;
}

export function ea_extractBaseRefName(self: WasmExprVisitor, compRefLoc: u64, targetSubLoc: u64, pool: ArenaStringPool): u32 {
  self.stopLocReached = false;
  let baseId = self.appendComponentRefParts(compRefLoc, pool, 0, targetSubLoc);
  self.stopLocReached = false;
  if (baseId == 0) {
    let idLoc = locFindDescendant(compRefLoc, SyntaxType.IDENTIFIER);
    if (!locIsNull(idLoc)) baseId = locIntern(pool, idLoc);
  }
  return baseId;
}

export function ea_evalIntSubscript(self: WasmExprVisitor, nodeLoc: u64, dSize: u32, allowZero: boolean = false): i32 {
  let prevEnd = self.currentDimEnd;
  self.currentDimEnd = dSize as i32;

  if (locType(nodeLoc) == SyntaxType.SUBSCRIPT) {
    let subExpr = locFindDescendant(nodeLoc, SyntaxType.EXPRESSION);
    if (!locIsNull(subExpr)) nodeLoc = subExpr;
  }

  if (locMatches(nodeLoc, "end") || (locType(nodeLoc) as u32) == 23) {
    self.currentDimEnd = prevEnd;
    return dSize as i32;
  }
  let singleCh = locFirstChild(nodeLoc);
  if (!locIsNull(singleCh) && (locMatches(singleCh, "end") || (locType(singleCh) as u32) == 23) && locIsNull(locNextSibling(singleCh))) {
    self.currentDimEnd = prevEnd;
    return dSize as i32;
  }
  if (!locIsNull(locFindMatchingDescendant(nodeLoc, "end")) && locIsNull(locFindMatchingDescendant(nodeLoc, "+")) && locIsNull(locFindMatchingDescendant(nodeLoc, "-"))) {
    self.currentDimEnd = prevEnd;
    return dSize as i32;
  }

  let p = 0;
  let nt = locType(nodeLoc);
  if (nt == SyntaxType.UNSIGNED_INTEGER || nt == SyntaxType.TOKEN_UNSIGNED_INT_ALT) {
    p = locParseInt(nodeLoc);
  }
  if (p > 0 && locIsNull(locFindMatchingDescendant(nodeLoc, "end")) && locIsNull(locFindMatchingDescendant(nodeLoc, "-")) && locIsNull(locFindMatchingDescendant(nodeLoc, "+"))) {
    self.currentDimEnd = prevEnd;
    return p;
  }

  let eid = self.visitLoc(nodeLoc);
  self.currentDimEnd = prevEnd;
  if (eid != 0xffffffff) {
    let k = self.dae.getExprKind(eid);
    if (k == ExprKind.IntLiteral) return self.dae.getExprData1(eid) as i32;
    if (k == ExprKind.RealLiteral) {
      if (self.flattenerPtr != 0) {
        changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
      }
      return -1;
    }
    if (k == ExprKind.BoolLiteral) return (self.dae.getExprData1(eid) as i32) + 1;
    if (k == ExprKind.EnumLiteral) return self.dae.getExprData1(eid) as i32;
    let cVal = self.evalConstIntArg(eid);
    if (cVal > 0 || (allowZero && cVal == 0)) return cVal;
  }
  if (p > 0) return p;
  if (!self.symbolicSubscripts && self.flattenerPtr != 0) {
    changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
  }
  return -1;
}

export function ea_collectIntSubscriptElements(self: WasmExprVisitor, argLoc: u64, out: ChunkedUint32Array, dSize: u32): void {
  let ch = locFirstChild(argLoc);
  while (!locIsNull(ch)) {
    let len = locLen(ch);
    if (len > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.EXPRESSION) {
        let val = self.evalIntSubscript(ch, dSize);
        out.push(val as u32);
      } else if (ct == SyntaxType.ARRAY_ARGUMENTS || ct == SyntaxType.ARRAY_ARGUMENTS_NON_FIRST) {
        self.collectIntSubscriptElements(ch, out, dSize);
      } else if (locChildCount(ch) > 0 && !locMatches(ch, "{") && !locMatches(ch, "}") && !locMatches(ch, ",")) {
        self.collectIntSubscriptElements(ch, out, dSize);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ea_parseSubscriptIndices(self: WasmExprVisitor, subLoc: u64, outBuffer: ChunkedUint32Array, dSize: u32): bool {
  let prevEnd = self.currentDimEnd;
  self.currentDimEnd = dSize as i32;

  // 1. Colon ":" (whole dimension)
  if (locMatches(subLoc, ":")) {
    self.currentDimEnd = prevEnd;
    let limit: u32 = dSize > 0 ? dSize : 1;
    for (let i: u32 = 1; i <= limit; i++) {
      outBuffer.push(i);
    }
    return true;
  }
  let onlyChild = locFirstChild(subLoc);
  if (!locIsNull(onlyChild) && locMatches(onlyChild, ":") && locIsNull(locNextSibling(onlyChild))) {
    self.currentDimEnd = prevEnd;
    let limit: u32 = dSize > 0 ? dSize : 1;
    for (let i: u32 = 1; i <= limit; i++) {
      outBuffer.push(i);
    }
    return true;
  }

  // 2. Array constructor "{ ... }"
  let openBrace = locFindMatchingDescendant(subLoc, "{");
  if (!locIsNull(openBrace) || locMatches(subLoc, "{")) {
    let arrArgs = locFindDescendant(subLoc, SyntaxType.ARRAY_ARGUMENTS);
    if (!locIsNull(arrArgs)) {
      self.collectIntSubscriptElements(arrArgs, outBuffer, dSize);
    } else {
      let exprList = locFindDescendant(subLoc, SyntaxType.EXPRESSION_LIST);
      let startLoc = !locIsNull(exprList) ? exprList : subLoc;
      self.collectIntSubscriptElements(startLoc, outBuffer, dSize);
    }
    self.currentDimEnd = prevEnd;
    return true;
  }

  // 3. Colon range "start:stop" or "start:step:stop"
  let colonLoc = locFindMatchingDescendant(subLoc, ":");
  if (locIsNull(colonLoc)) {
    let cur = locFirstChild(subLoc);
    while (!locIsNull(cur)) {
      if (locMatches(cur, ":")) { colonLoc = cur; break; }
      cur = locNextSibling(cur);
    }
  }

  if (!locIsNull(colonLoc)) {
    let exprNode = locFindDescendant(subLoc, SyntaxType.EXPRESSION);
    if (locIsNull(exprNode)) exprNode = subLoc;

    while (true) {
      let nzCount: u32 = 0;
      let onlyCh: u64 = 0;
      let ch = locFirstChild(exprNode);
      while (!locIsNull(ch)) {
        if (locLen(ch) > 0) {
          nzCount++;
          onlyCh = ch;
        }
        ch = locNextSibling(ch);
      }
      if (nzCount == 1) {
        exprNode = onlyCh;
      } else {
        break;
      }
    }

    let c0: u64 = 0;
    let c1: u64 = 0;
    let c2: u64 = 0;
    let ch = locFirstChild(exprNode);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (c0 == 0) c0 = ch;
        else if (c1 == 0) c1 = ch;
        else if (c2 == 0) { c2 = ch; break; }
      }
      ch = locNextSibling(ch);
    }

    let startVal: i32 = 1;
    let stepVal: i32 = 1;
    let stopVal: i32 = dSize as i32;

    let opNode = c1;
    while (locChildCount(opNode) > 0) {
      let inner = locFirstNonEmptyChild(opNode);
      if (locIsNull(inner)) break;
      opNode = inner;
    }

    if (!locIsNull(c0) && !locIsNull(c1) && !locIsNull(c2) && locMatches(opNode, ":")) {
      let u0 = c0;
      while (true) {
        let nzCount: u32 = 0;
        let onlyCh: u64 = 0;
        let ch0 = locFirstChild(u0);
        while (!locIsNull(ch0)) {
          if (locLen(ch0) > 0) {
            nzCount++;
            onlyCh = ch0;
          }
          ch0 = locNextSibling(ch0);
        }
        if (nzCount == 1) {
          u0 = onlyCh;
        } else {
          break;
        }
      }

      let subC0: u64 = 0;
      let subC1: u64 = 0;
      let subC2: u64 = 0;
      let ch0 = locFirstChild(u0);
      while (!locIsNull(ch0)) {
        if (locLen(ch0) > 0) {
          if (subC0 == 0) subC0 = ch0;
          else if (subC1 == 0) subC1 = ch0;
          else if (subC2 == 0) { subC2 = ch0; break; }
        }
        ch0 = locNextSibling(ch0);
      }

      let subOpNode = subC1;
      while (locChildCount(subOpNode) > 0) {
        let inner = locFirstNonEmptyChild(subOpNode);
        if (locIsNull(inner)) break;
        subOpNode = inner;
      }

      if (!locIsNull(subC0) && !locIsNull(subC1) && !locIsNull(subC2) && locMatches(subOpNode, ":")) {
        startVal = self.evalIntSubscript(subC0, dSize, true);
        stepVal = self.evalIntSubscript(subC2, dSize);
        stopVal = self.evalIntSubscript(c2, dSize, true);
      } else {
        startVal = self.evalIntSubscript(c0, dSize, true);
        stepVal = 1;
        stopVal = self.evalIntSubscript(c2, dSize, true);
      }
    }

    self.currentDimEnd = prevEnd;
    if (stepVal > 0 && startVal >= 0 && stopVal >= 0) {
      for (let k: i32 = startVal; k <= stopVal; k += stepVal) {
        outBuffer.push(k as u32);
      }
    } else if (stepVal < 0 && startVal >= 0 && stopVal >= 0) {
      for (let k: i32 = startVal; k >= stopVal; k += stepVal) {
        outBuffer.push(k as u32);
      }
    }
    return true;
  }

  // 4. Scalar integer
  let val = self.evalIntSubscript(subLoc, dSize);
  self.currentDimEnd = prevEnd;
  outBuffer.push(val as u32);
  return false;
}

export function ea_extractTrailingRefSuffix(self: WasmExprVisitor, nodeLoc: u64, subEnd: u32, pool: ArenaStringPool): u32 {
  let ch = locFirstChild(nodeLoc);
  let acc: u32 = 0;
  while (!locIsNull(ch)) {
    let cStart = locOffset(ch);
    let cLen = locLen(ch);
    if (cStart + cLen > subEnd) {
      let t = locType(ch);
      if (cStart >= subEnd && (t == SyntaxType.IDENTIFIER || t == SyntaxType.TOKEN_IDENTIFIER_ALT)) {
        let partId = locIntern(pool, ch);
        acc = acc == 0 ? partId : pool.concatIds(acc, partId);
      } else if (locChildCount(ch) > 0) {
        let sub = self.extractTrailingRefSuffix(ch, subEnd, pool);
        if (sub != 0) acc = acc == 0 ? sub : pool.concatIds(acc, sub);
      }
    }
    ch = locNextSibling(ch);
  }
  return acc;
}

export function ea_lowerArraySlice(self: WasmExprVisitor, compRefLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 {
  let baseNameId = self.extractBaseRefName(compRefLoc, subLoc, pool);
  if (baseNameId == 0) return 0xffffffff;
  let trailingSuffixId = self.extractTrailingRefSuffix(compRefLoc, locOffset(subLoc) + locLen(subLoc), pool);

  let prefixId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
  let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, baseNameId) : baseNameId;
  fullBaseId = self.resolveVarName(fullBaseId);

  // Determine dimensions of base array
  let d1: u32 = 0;
  let d2: u32 = 0;
  let d3: u32 = 0;
  if (self.flattenerPtr != 0) {
    d1 = self.getArrayShapeDim(fullBaseId, 1);
    d2 = self.getArrayShapeDim(fullBaseId, 2);
    d3 = self.getArrayShapeDim(fullBaseId, 3);
    if (d1 == 0 && prefixId != 0) {
      d1 = self.getArrayShapeDim(baseNameId, 1);
      d2 = self.getArrayShapeDim(baseNameId, 2);
      d3 = self.getArrayShapeDim(baseNameId, 3);
    }
  }
  let constArrayCtor: u32 = 0xffffffff;
  let loopBound = self.getLoopVar(baseNameId);
  if (loopBound != 0xffffffff && self.dae.getExprKind(loopBound) == ExprKind.ArrayCtor) {
    constArrayCtor = loopBound;
    d1 = getArrayCtorCount(self.dae, loopBound);
  }
  if (d1 == 0 && trailingSuffixId != 0) {
    if (self.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, 1), trailingSuffixId)) >= 0) {
      while (self.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, d1 + 1), trailingSuffixId)) >= 0) d1++;
    } else if (self.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, baseNameId, 1), trailingSuffixId)) >= 0) {
      fullBaseId = baseNameId;
      while (self.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, d1 + 1), trailingSuffixId)) >= 0) d1++;
    }
  }
  if (d1 == 0) {
    if (self.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, 1, 1)) >= 0) {
      while (self.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, d1 + 1, 1, 1)) >= 0) d1++;
      while (self.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, d2 + 1, 1)) >= 0) d2++;
      while (self.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, 1, d3 + 1)) >= 0) d3++;
    } else if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, 1, 1)) >= 0) {
      while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, d1 + 1, 1)) >= 0) d1++;
      while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, 1, d2 + 1)) >= 0) d2++;
    } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, 1)) >= 0) {
      while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, d1 + 1)) >= 0) d1++;
    } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, 1)) >= 0) {
      fullBaseId = baseNameId;
      while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, d1 + 1)) >= 0) d1++;
    } else if (self.flattenerPtr != 0 && pool.hasDot(baseNameId)) {
      let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
      let pkgId = pool.getParentPrefix(baseNameId);
      let compId = getPathLastPart(pool, baseNameId);
      let pkgLoc: u64 = flattener.findClassLoc(flattener.currentClassLoc, pkgId, pool);
      if (!locIsNull(pkgLoc)) {
        let compDecl = findComponentDeclInClass(pkgLoc, compId, pool);
        if (!locIsNull(compDecl)) {
          let declSub = locFindChild(compDecl, SyntaxType.ARRAY_SUBSCRIPTS);
          if (!locIsNull(declSub)) {
            let dims = parseArrayDimensionsLoc(declSub, self.dae, pool);
            d1 = (dims >> 32) as u32;
          }
          let modLoc = locFindDescendant(compDecl, SyntaxType.MODIFICATION);
          let bExpr = findBindingExpressionLoc(modLoc);
          if (!locIsNull(bExpr)) {
            constArrayCtor = self.visitLoc(bExpr);
            let typeSpecLoc = locFindDescendant(compDecl, SyntaxType.TYPE_SPECIFIER);
            if (locIsNull(typeSpecLoc)) typeSpecLoc = locFindDescendant(pkgLoc, SyntaxType.TYPE_SPECIFIER);
            let isReal = !locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real");
            if (isReal && constArrayCtor != 0xffffffff && !self.isRealExpr(constArrayCtor)) {
              constArrayCtor = self.castToReal(constArrayCtor);
            }
            if (d1 == 0 && constArrayCtor != 0xffffffff && self.dae.getExprKind(constArrayCtor) == ExprKind.ArrayCtor) {
              d1 = getArrayCtorCount(self.dae, constArrayCtor);
            }
          }
        }
      }
    }
  }

  self.subLoc1 = 0;
  self.subLoc2 = 0;
  self.subLoc3 = 0;
  self.collectSubscriptLocs(subLoc);

  if (self.subLoc1 == 0) return 0xffffffff;

  let subCount: u32 = self.subLoc3 != 0 ? 3 : (self.subLoc2 != 0 ? 2 : 1);

  // Parse dim 1
  let prevSymSub = self.symbolicSubscripts;
  self.symbolicSubscripts = true;
  let dim1Start = self.tempBuffer.length;
  let isSlice1 = self.parseSubscriptIndices(self.subLoc1, self.tempBuffer, d1 > 0 ? d1 : 1);
  let count1 = self.tempBuffer.length - dim1Start;

  // Parse dim 2 (if present)
  let dim2Start = self.tempBuffer.length;
  let isSlice2 = false;
  let count2: u32 = 0;
  if (subCount >= 2 && self.subLoc2 != 0) {
    isSlice2 = self.parseSubscriptIndices(self.subLoc2, self.tempBuffer, d2 > 0 ? d2 : 1);
    count2 = self.tempBuffer.length - dim2Start;
  }

  // Parse dim 3 (if present)
  let dim3Start = self.tempBuffer.length;
  let isSlice3 = false;
  let count3: u32 = 0;
  if (subCount >= 3 && self.subLoc3 != 0) {
    isSlice3 = self.parseSubscriptIndices(self.subLoc3, self.tempBuffer, d3 > 0 ? d3 : 1);
    count3 = self.tempBuffer.length - dim3Start;
  }
  self.symbolicSubscripts = prevSymSub;

  let numSlices: u32 = (isSlice1 ? 1 : 0) + (isSlice2 ? 1 : 0) + (isSlice3 ? 1 : 0);
  if (numSlices == 0) {
    self.tempBuffer.length = dim1Start;
    return 0xffffffff;
  }

  // Case 1: 1D slice output (numSlices == 1)
  if (numSlices == 1) {
    if (
      isOmcNewInst() &&
      self.inUserCallArg &&
      constArrayCtor == 0xffffffff &&
      trailingSuffixId == 0 &&
      subCount == 2 &&
      d1 >= 1 &&
      d2 >= 1
    ) {
      if (isSlice1 && !isSlice2 && count2 == 1 && (self.tempBuffer.get(dim2Start) as i32) >= 0 && locMatchesTrimmed(self.subLoc1, ":")) {
        let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
        let colonExpr = self.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff);
        let colIdxExpr = self.dae.addIntLiteral(self.tempBuffer.get(dim2Start) as i32);
        let subExpr = self.dae.addExpression(ExprKind.Subscript, baseExpr, colonExpr, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, colIdxExpr, 0);
        self.tempBuffer.length = dim1Start;
        return subExpr;
      }
      if (isSlice2 && !isSlice1 && count1 == 1 && (self.tempBuffer.get(dim1Start) as i32) >= 0 && locMatchesTrimmed(self.subLoc2, ":")) {
        let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
        let rowIdxExpr = self.dae.addIntLiteral(self.tempBuffer.get(dim1Start) as i32);
        let colonExpr = self.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff);
        let subExpr = self.dae.addExpression(ExprKind.Subscript, baseExpr, rowIdxExpr, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, colonExpr, 0);
        self.tempBuffer.length = dim1Start;
        return subExpr;
      }
    }
    let resStart = self.tempBuffer.length;
    if (isSlice1) {
      let fixedColSigned: i32 = count2 > 0 ? (self.tempBuffer.get(dim2Start) as i32) : 1;
      let fixedKSigned: i32 = count3 > 0 ? (self.tempBuffer.get(dim3Start) as i32) : 1;
      if (subCount == 2 && fixedColSigned < 0 && trailingSuffixId == 0 && constArrayCtor == 0xffffffff && self.subLoc2 != 0) {
        let dynColExpr = self.visitLoc(self.subLoc2);
        if (dynColExpr == 0xffffffff) {
          if (!prevSymSub && self.flattenerPtr != 0) {
            changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
          }
          self.tempBuffer.length = dim1Start;
          return 0xffffffff;
        }
        for (let i: u32 = 0; i < count1; i++) {
          let row = self.tempBuffer.get(dim1Start + i);
          let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
          let rowExpr = self.dae.addIntLiteral(row as i32);
          let elemExpr = self.dae.addExpression(ExprKind.Subscript, baseExpr, rowExpr, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, dynColExpr, 0);
          self.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count1);
        self.tempBuffer.length = dim1Start;
        return ctorId;
      }
      if (fixedColSigned < 0 || fixedKSigned < 0) {
        if (!prevSymSub && self.flattenerPtr != 0) {
          changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
        }
        self.tempBuffer.length = dim1Start;
        return 0xffffffff;
      }
      let fixedCol = fixedColSigned as u32;
      let fixedK = fixedKSigned as u32;
      for (let i: u32 = 0; i < count1; i++) {
        let row = self.tempBuffer.get(dim1Start + i);
        let elemExpr: u32 = 0xffffffff;
        if (constArrayCtor != 0xffffffff && self.dae.getExprKind(constArrayCtor) == ExprKind.ArrayCtor) {
          let cCount = getArrayCtorCount(self.dae, constArrayCtor);
          if (row >= 1 && (row - 1) < cCount) {
            elemExpr = getArrayCtorElement(self.dae, constArrayCtor, row - 1);
          }
        }
        if (elemExpr == 0xffffffff) {
          let elemNameId: u32 = 0;
          if (subCount >= 3) elemNameId = concatArrayIndex3D(pool, fullBaseId, row, fixedCol, fixedK);
          else if (subCount >= 2) elemNameId = concatArrayIndex2D(pool, fullBaseId, row, fixedCol);
          else elemNameId = concatArrayIndex1D(pool, fullBaseId, row);
          if (trailingSuffixId != 0) elemNameId = pool.concatIds(elemNameId, trailingSuffixId);
          elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        }
        self.tempBuffer.push(elemExpr);
      }
      let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count1);
      self.tempBuffer.length = dim1Start;
      return ctorId;
    } else if (isSlice2) {
      let fixedRowSigned: i32 = self.tempBuffer.get(dim1Start) as i32;
      let fixedKSigned: i32 = count3 > 0 ? (self.tempBuffer.get(dim3Start) as i32) : 1;
      if (subCount == 2 && fixedRowSigned < 0 && trailingSuffixId == 0 && self.subLoc1 != 0) {
        let dynRowExpr = self.visitLoc(self.subLoc1);
        if (dynRowExpr == 0xffffffff) {
          if (!prevSymSub && self.flattenerPtr != 0) {
            changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
          }
          self.tempBuffer.length = dim1Start;
          return 0xffffffff;
        }
        for (let j: u32 = 0; j < count2; j++) {
          let col = self.tempBuffer.get(dim2Start + j);
          let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
          let colExpr = self.dae.addIntLiteral(col as i32);
          let elemExpr = self.dae.addExpression(ExprKind.Subscript, baseExpr, dynRowExpr, 2);
          self.dae.addExpression(ExprKind.Tuple, 0, colExpr, 0);
          self.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count2);
        self.tempBuffer.length = dim1Start;
        return ctorId;
      }
      if (fixedRowSigned < 0 || fixedKSigned < 0) {
        if (!prevSymSub && self.flattenerPtr != 0) {
          changetype<ModelicaFlattener>(self.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
        }
        self.tempBuffer.length = dim1Start;
        return 0xffffffff;
      }
      let fixedRow = fixedRowSigned as u32;
      let fixedK = fixedKSigned as u32;
      for (let j: u32 = 0; j < count2; j++) {
        let col = self.tempBuffer.get(dim2Start + j);
        let elemNameId: u32 = 0;
        if (subCount >= 3) elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedRow, col, fixedK);
        else elemNameId = concatArrayIndex2D(pool, fullBaseId, fixedRow, col);
        if (trailingSuffixId != 0) elemNameId = pool.concatIds(elemNameId, trailingSuffixId);
        let elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        self.tempBuffer.push(elemExpr);
      }
      let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count2);
      self.tempBuffer.length = dim1Start;
      return ctorId;
    } else if (isSlice3) {
      let fixedRowSigned: i32 = count1 > 0 ? (self.tempBuffer.get(dim1Start) as i32) : 1;
      let fixedColSigned: i32 = count2 > 0 ? (self.tempBuffer.get(dim2Start) as i32) : 1;
      if ((fixedRowSigned < 0 || fixedColSigned < 0) && trailingSuffixId == 0 && constArrayCtor == 0xffffffff) {
        let rowExpr = fixedRowSigned < 0 && self.subLoc1 != 0 ? self.visitLoc(self.subLoc1) : self.dae.addIntLiteral(fixedRowSigned);
        let colExpr = fixedColSigned < 0 && self.subLoc2 != 0 ? self.visitLoc(self.subLoc2) : self.dae.addIntLiteral(fixedColSigned);
        if (rowExpr == 0xffffffff || colExpr == 0xffffffff) {
          self.tempBuffer.length = dim1Start;
          return 0xffffffff;
        }
        for (let k: u32 = 0; k < count3; k++) {
          let idx3 = self.tempBuffer.get(dim3Start + k);
          let baseExpr = self.dae.addExpression(ExprKind.Name, fullBaseId);
          let idx3Expr = self.dae.addIntLiteral(idx3 as i32);
          let elemExpr = self.dae.addExpression(ExprKind.Subscript, baseExpr, rowExpr, 3);
          self.dae.addExpression(ExprKind.Tuple, 0, colExpr, 0);
          self.dae.addExpression(ExprKind.Tuple, 0, idx3Expr, 0);
          self.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count3);
        self.tempBuffer.length = dim1Start;
        return ctorId;
      }
      let fixedRow = fixedRowSigned as u32;
      let fixedCol = fixedColSigned as u32;
      for (let k: u32 = 0; k < count3; k++) {
        let idx3 = self.tempBuffer.get(dim3Start + k);
        let elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedRow, fixedCol, idx3);
        let elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        self.tempBuffer.push(elemExpr);
      }
      let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, count3);
      self.tempBuffer.length = dim1Start;
      return ctorId;
    }
  }

  // Case 2: 2D matrix slice output (numSlices == 2)
  if (numSlices == 2 && isSlice1 && isSlice2) {
    let fixedK = count3 > 0 ? self.tempBuffer.get(dim3Start) : 1;
    let matStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < count1; i++) {
      let row = self.tempBuffer.get(dim1Start + i);
      let rowStart = self.tempBuffer.length;
      for (let j: u32 = 0; j < count2; j++) {
        let col = self.tempBuffer.get(dim2Start + j);
        let elemNameId = subCount >= 3
          ? concatArrayIndex3D(pool, fullBaseId, row, col, fixedK)
          : concatArrayIndex2D(pool, fullBaseId, row, col);
        let elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        self.tempBuffer.push(elemExpr);
      }
      let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, count2);
      self.tempBuffer.length = rowStart;
      self.tempBuffer.push(rowCtor);
    }
    let matCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, count1);
    self.tempBuffer.length = dim1Start;
    return matCtor;
  }

  if (numSlices == 2 && isSlice2 && isSlice3) {
    let fixedI = count1 > 0 ? self.tempBuffer.get(dim1Start) : 1;
    let matStart = self.tempBuffer.length;
    for (let j: u32 = 0; j < count2; j++) {
      let idx2 = self.tempBuffer.get(dim2Start + j);
      let rowStart = self.tempBuffer.length;
      for (let k: u32 = 0; k < count3; k++) {
        let idx3 = self.tempBuffer.get(dim3Start + k);
        let elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedI, idx2, idx3);
        let elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        self.tempBuffer.push(elemExpr);
      }
      let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, count3);
      self.tempBuffer.length = rowStart;
      self.tempBuffer.push(rowCtor);
    }
    let matCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, count2);
    self.tempBuffer.length = dim1Start;
    return matCtor;
  }

  if (numSlices == 2 && isSlice1 && isSlice3) {
    let fixedJ = count2 > 0 ? self.tempBuffer.get(dim2Start) : 1;
    let matStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < count1; i++) {
      let idx1 = self.tempBuffer.get(dim1Start + i);
      let rowStart = self.tempBuffer.length;
      for (let k: u32 = 0; k < count3; k++) {
        let idx3 = self.tempBuffer.get(dim3Start + k);
        let elemNameId = concatArrayIndex3D(pool, fullBaseId, idx1, fixedJ, idx3);
        let elemExpr = self.dae.addExpression(ExprKind.Name, elemNameId);
        self.tempBuffer.push(elemExpr);
      }
      let rowCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, rowStart, count3);
      self.tempBuffer.length = rowStart;
      self.tempBuffer.push(rowCtor);
    }
    let matCtor = addArrayCtorFromChunked(self.dae, self.tempBuffer, matStart, count1);
    self.tempBuffer.length = dim1Start;
    return matCtor;
  }

  self.tempBuffer.length = dim1Start;
  return 0xffffffff;
}
