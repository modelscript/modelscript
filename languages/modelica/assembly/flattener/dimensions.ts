// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { DaeBuilder, ExprKind, Variability, VarAttrKind, VarAccessor } from "../dae";
import { ChunkedInt32Array, SourceTextView } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { FLAG_VAR_FINAL, FLAG_VAR_EVALUATE } from "./constants";
import {
  isActiveUtf16,
  getActiveFlattenerPtr,
  isOmcNewInst,
  setLastParsedDim3,
  setLastParsedDim4,
  setLastParsedNDims,
  setHasExplicitZeroDim,
  setFindSubCounter,
  incFindSubCounter,
} from "./state";
import {
  locIsNull,
  locType,
  locBytes,
  locByteLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locChild,
  locFindChild,
  locFindDescendant,
  locIntern,
  locMatches,
  locChildCount,
} from "./cst";
import { poolMatchesSimple, internStaticString, getPathLastPart, parseIntBytes, concatArrayIndex1D, concatArrayIndex2D, concatArrayIndex3D } from "./strings";
import { getArrayCtorCount, getArrayCtorElement } from "./arrays";
import {
  findClassDefinitionLoc,
  findCompositionLoc,
  findConstantDeclInClass,
  findComponentDeclInClass,
  findConstantBindingLocInPackage,
  findEnclosingClassDefinitionLoc,
  getClassNameIdLoc,
  isPackageClassLoc,
  getExprDimensions,
} from "./cst-lookup";
import { findBindingExpressionLoc, findClassModificationLoc, findFieldBindingInClassMod, ModificationEnvironment, ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";

export function parseIntSlice(text: SourceTextView, startChar: u32, endChar: u32): i32 {
  while (startChar < endChar) {
    let b = text.charAt(startChar);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    startChar++;
  }
  while (endChar > startChar) {
    let b = text.charAt(endChar - 1);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    endChar--;
  }
  if (startChar >= endChar) return -1;
  let val: i32 = 0;
  let hasDigits = false;
  for (let i = startChar; i < endChar; i++) {
    let b = text.charAt(i);
    if (b >= 48 && b <= 57) {
      val = val * 10 + ((b - 48) as i32);
      hasDigits = true;
    } else {
      return -1;
    }
  }
  return hasDigits ? val : -1;
}

export function evalDimExpr(dae: DaeBuilder, pool: ArenaStringPool, text: SourceTextView, startChar: u32, endChar: u32, prefixPathId: u32 = 0, scopeStackPtr: usize = 0): i32 {
  while (startChar < endChar) {
    let b = text.charAt(startChar);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    startChar++;
  }
  while (endChar > startChar) {
    let b = text.charAt(endChar - 1);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    endChar--;
  }
  if (startChar >= endChar) return -1;

  // Strip fully enclosing parentheses: (expr)
  if (text.charAt(startChar) == 40 && text.charAt(endChar - 1) == 41) { // '(' and ')'
    let depth = 0;
    let fullyWrapped = true;
    for (let i = startChar; i < endChar - 1; i++) {
      let b = text.charAt(i);
      if (b == 40) depth++;
      else if (b == 41) {
        depth--;
        if (depth == 0) { fullyWrapped = false; break; }
      }
    }
    if (fullyWrapped) {
      return evalDimExpr(dae, pool, text, startChar + 1, endChar - 1, prefixPathId, scopeStackPtr);
    }
  }

  // Scan for + and - at paren/bracket depth 0 (right-to-left)
  let parenDepth = 0;
  for (let i: i32 = (endChar - 1) as i32; i > (startChar as i32); i--) {
    let b = text.charAt(i as u32);
    if (b == 41 || b == 93) parenDepth++;
    else if (b == 40 || b == 91) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth == 0) {
      if (b == 43 || b == 45) { // '+' or '-'
        let prevChar = text.charAt((i - 1) as u32);
        if (prevChar != 43 && prevChar != 45 && prevChar != 42 && prevChar != 47 && prevChar != 40 && prevChar != 91) {
          let leftVal = evalDimExpr(dae, pool, text, startChar, i as u32, prefixPathId, scopeStackPtr);
          let rightVal = evalDimExpr(dae, pool, text, (i + 1) as u32, endChar, prefixPathId, scopeStackPtr);
          if (leftVal < 0 || rightVal < 0) return -1;
          return b == 43 ? leftVal + rightVal : leftVal - rightVal;
        }
      }
    }
  }

  // Scan for * and / at paren/bracket depth 0 (right-to-left)
  parenDepth = 0;
  for (let i: i32 = (endChar - 1) as i32; i > (startChar as i32); i--) {
    let b = text.charAt(i as u32);
    if (b == 41 || b == 93) parenDepth++;
    else if (b == 40 || b == 91) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth == 0) {
      if (b == 42 || b == 47) { // '*' or '/'
        let leftVal = evalDimExpr(dae, pool, text, startChar, i as u32, prefixPathId, scopeStackPtr);
        let rightVal = evalDimExpr(dae, pool, text, (i + 1) as u32, endChar, prefixPathId, scopeStackPtr);
        if (leftVal < 0 || rightVal < 0) return -1;
        return b == 42 ? leftVal * rightVal : (rightVal != 0 ? leftVal / rightVal : -1);
      }
    }
  }

  // Scan for ^ at paren/bracket depth 0 (left-to-right for integer exponentiation e.g. 2^n_addr)
  parenDepth = 0;
  for (let i: u32 = startChar + 1; i < endChar; i++) {
    let b = text.charAt(i);
    if (b == 40 || b == 91) parenDepth++;
    else if (b == 41 || b == 93) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth == 0 && b == 94) { // '^'
      let baseVal = evalDimExpr(dae, pool, text, startChar, i, prefixPathId, scopeStackPtr);
      let expVal = evalDimExpr(dae, pool, text, i + 1, endChar, prefixPathId, scopeStackPtr);
      if (baseVal >= 0 && expVal >= 0) {
        return Math.round(Math.pow(baseVal as f64, expVal as f64)) as i32;
      }
      return -1;
    }
  }

  // Check for size(...) call
  if (endChar - startChar > 5 &&
      text.charAt(startChar) == 115 && // 's'
      text.charAt(startChar + 1) == 105 && // 'i'
      text.charAt(startChar + 2) == 122 && // 'z'
      text.charAt(startChar + 3) == 101 && // 'e'
      text.charAt(endChar - 1) == 41) { // ')'
    let pOpen = startChar + 4;
    while (pOpen < endChar && (text.charAt(pOpen) == 32 || text.charAt(pOpen) == 9)) pOpen++;
    if (pOpen < endChar && text.charAt(pOpen) == 40) { // '('
      let argParenDepth = 0;
      let commaIdx: i32 = -1;
      for (let i = pOpen + 1; i < endChar - 1; i++) {
        let b = text.charAt(i);
        if (b == 40 || b == 91) argParenDepth++;
        else if (b == 41 || b == 93) { if (argParenDepth > 0) argParenDepth--; }
        else if (argParenDepth == 0 && b == 44) { // ','
          commaIdx = i as i32;
          break;
        }
      }
      let arrStart = pOpen + 1;
      let arrEnd = commaIdx >= 0 ? (commaIdx as u32) : (endChar - 1);
      let dimVal: i32 = 1;
      if (commaIdx >= 0) {
        dimVal = evalDimExpr(dae, pool, text, (commaIdx + 1) as u32, endChar - 1, prefixPathId, scopeStackPtr);
        if (dimVal < 0) return -1;
      }
      while (arrStart < arrEnd && (text.charAt(arrStart) == 32 || text.charAt(arrStart) == 9)) arrStart++;
      while (arrEnd > arrStart && (text.charAt(arrEnd - 1) == 32 || text.charAt(arrEnd - 1) == 9)) arrEnd--;
      if (arrStart < arrEnd) {
        let aBytes = text.byteOffset(arrStart);
        let aLen = text.byteLength(arrEnd - arrStart);
        let arrNameId = text.isUtf16 ? pool.internUtf16(aBytes, aLen) : pool.intern(aBytes, aLen);
        if (scopeStackPtr != 0) {
          let modVal = changetype<ScopeStack>(scopeStackPtr).lookup(arrNameId);
          if (modVal != 0xffffffff) {
            let mk = dae.getExprKind(modVal);
            if (mk == ExprKind.ArrayCtor) {
              let ctorCount = getArrayCtorCount(dae, modVal);
              if (dimVal == 1) return ctorCount as i32;
              if (dimVal == 2) {
                if (ctorCount > 0) {
                  let fElem = getArrayCtorElement(dae, modVal, 0);
                  if (dae.getExprKind(fElem) == ExprKind.ArrayCtor) {
                    return getArrayCtorCount(dae, fElem) as i32;
                  }
                }
                return 0;
              }
            } else if (mk == ExprKind.Call) {
              let fnId = dae.getExprData1(modVal);
              if (poolMatchesSimple(pool, fnId, "zeros") || poolMatchesSimple(pool, fnId, "ones")) {
                let callArgCount = dae.getExprRight(modVal);
                if (dimVal >= 1 && (dimVal as u32) <= callArgCount) {
                  let dExpr = dae.getCallArgExprId(modVal, (dimVal - 1) as u32);
                  if (dExpr < dae.exprCount && dae.getExprKind(dExpr) == ExprKind.IntLiteral) {
                    return dae.getExprData1(dExpr) as i32;
                  }
                }
              } else if (poolMatchesSimple(pool, fnId, "fill")) {
                let callArgCount = dae.getExprRight(modVal);
                if (dimVal >= 1 && (dimVal as u32) < callArgCount) {
                  let dExpr = dae.getCallArgExprId(modVal, dimVal as u32);
                  if (dExpr < dae.exprCount && dae.getExprKind(dExpr) == ExprKind.IntLiteral) {
                    return dae.getExprData1(dExpr) as i32;
                  }
                }
              }
              if (dimVal == 1 || dimVal == 2) {
                let cDims = getExprDimensions(dae, modVal, pool, getActiveFlattenerPtr());
                if (cDims != 0) {
                  let d = dimVal == 1 ? ((cDims >> 32) as i32) : ((cDims & 0xffffffff) as i32);
                  if (d > 0) return d;
                }
              }
            } else if (mk == ExprKind.Name) {
              let srcNameId = dae.getExprData1(modVal);
              let d1: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex1D(pool, srcNameId, d1 + 1)) >= 0) d1++;
              if (d1 > 0 && dimVal == 1) return d1 as i32;
            }
          }
        }
        if (prefixPathId != 0) {
          let pNameId = pool.concatIds(prefixPathId, arrNameId);
          let d1: u32 = 0;
          while (dae.lookupVariableByName(concatArrayIndex1D(pool, pNameId, d1 + 1)) >= 0) d1++;
          if (d1 > 0 && dimVal == 1) return d1 as i32;
          if (dae.lookupVariableByName(concatArrayIndex2D(pool, pNameId, 1, 1)) >= 0) {
            if (dimVal == 1) {
              let r: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex2D(pool, pNameId, r + 1, 1)) >= 0) r++;
              return r as i32;
            }
            if (dimVal == 2) {
              let c: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex2D(pool, pNameId, 1, c + 1)) >= 0) c++;
              return c as i32;
            }
          }
          if (dae.lookupVariableByName(concatArrayIndex3D(pool, pNameId, 1, 1, 1)) >= 0) {
            if (dimVal == 1) {
              let r: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex3D(pool, pNameId, r + 1, 1, 1)) >= 0) r++;
              return r as i32;
            }
            if (dimVal == 2) {
              let c: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex3D(pool, pNameId, 1, c + 1, 1)) >= 0) c++;
              return c as i32;
            }
            if (dimVal == 3) {
              let k: u32 = 0;
              while (dae.lookupVariableByName(concatArrayIndex3D(pool, pNameId, 1, 1, k + 1)) >= 0) k++;
              return k as i32;
            }
          }
        }
        let d1: u32 = 0;
        while (dae.lookupVariableByName(concatArrayIndex1D(pool, arrNameId, d1 + 1)) >= 0) d1++;
        if (d1 > 0 && dimVal == 1) return d1 as i32;
        if (dae.lookupVariableByName(concatArrayIndex2D(pool, arrNameId, 1, 1)) >= 0) {
          if (dimVal == 1) {
            let r: u32 = 0;
            while (dae.lookupVariableByName(concatArrayIndex2D(pool, arrNameId, r + 1, 1)) >= 0) r++;
            return r as i32;
          }
          if (dimVal == 2) {
            let c: u32 = 0;
            while (dae.lookupVariableByName(concatArrayIndex2D(pool, arrNameId, 1, c + 1)) >= 0) c++;
            return c as i32;
          }
        }
        if (dae.lookupVariableByName(concatArrayIndex3D(pool, arrNameId, 1, 1, 1)) >= 0) {
          if (dimVal == 1) {
            let r: u32 = 0;
            while (dae.lookupVariableByName(concatArrayIndex3D(pool, arrNameId, r + 1, 1, 1)) >= 0) r++;
            return r as i32;
          }
          if (dimVal == 2) {
            let c: u32 = 0;
            while (dae.lookupVariableByName(concatArrayIndex3D(pool, arrNameId, 1, c + 1, 1)) >= 0) c++;
            return c as i32;
          }
          if (dimVal == 3) {
            let k: u32 = 0;
            while (dae.lookupVariableByName(concatArrayIndex3D(pool, arrNameId, 1, 1, k + 1)) >= 0) k++;
            return k as i32;
          }
        }
        return 0;
      }
    }
  }

  // Check for max(a,b), min(a,b), integer(x), abs(x), or user-defined constant functions
  if (endChar > startChar + 2 && text.charAt(endChar - 1) == 41) {
    let pOpen = startChar;
    while (pOpen < endChar && text.charAt(pOpen) != 40) pOpen++;
    if (pOpen > startChar && pOpen < endChar - 1) {
      let fnEnd = pOpen;
      while (fnEnd > startChar && (text.charAt(fnEnd - 1) == 32 || text.charAt(fnEnd - 1) == 9)) fnEnd--;
      let fnBytes = text.byteOffset(startChar);
      let fnLen = text.byteLength(fnEnd - startChar);
      let fnNameId = text.isUtf16 ? pool.internUtf16(fnBytes, fnLen) : pool.intern(fnBytes, fnLen);
      let isMax = poolMatchesSimple(pool, fnNameId, "max");
      let isMin = poolMatchesSimple(pool, fnNameId, "min");
      let isIntFn = poolMatchesSimple(pool, fnNameId, "integer") || poolMatchesSimple(pool, fnNameId, "abs");
      if (isMax || isMin) {
        let argDepth = 0;
        let commaIdx: i32 = -1;
        for (let i = pOpen + 1; i < endChar - 1; i++) {
          let ch = text.charAt(i);
          if (ch == 40 || ch == 91 || ch == 123) argDepth++;
          else if (ch == 41 || ch == 93 || ch == 125) { if (argDepth > 0) argDepth--; }
          else if (argDepth == 0 && ch == 44) { commaIdx = i as i32; break; }
        }
        if (commaIdx > (pOpen as i32)) {
          let aVal = evalDimExpr(dae, pool, text, pOpen + 1, commaIdx as u32, prefixPathId, scopeStackPtr);
          let bVal = evalDimExpr(dae, pool, text, (commaIdx + 1) as u32, endChar - 1, prefixPathId, scopeStackPtr);
          if (aVal >= 0 && bVal >= 0) return isMax ? (aVal > bVal ? aVal : bVal) : (aVal < bVal ? aVal : bVal);
        } else {
          // 1-arg max([...]) or max({...})
          let sIdx = pOpen + 1;
          let eIdx = endChar - 1;
          while (sIdx < eIdx && text.charAt(sIdx) == 32) sIdx++;
          while (eIdx > sIdx && text.charAt(eIdx - 1) == 32) eIdx--;
          if (eIdx - sIdx >= 2 && ((text.charAt(sIdx) == 91 && text.charAt(eIdx - 1) == 93) || (text.charAt(sIdx) == 123 && text.charAt(eIdx - 1) == 125))) {
            let best: i32 = -1;
            let elemStart = sIdx + 1;
            let d = 0;
            let okArr = true;
            for (let i = sIdx + 1; i <= eIdx - 1; i++) {
              let ch = i < eIdx - 1 ? text.charAt(i) : 44;
              if (i < eIdx - 1 && (ch == 40 || ch == 91 || ch == 123)) d++;
              else if (i < eIdx - 1 && (ch == 41 || ch == 93 || ch == 125)) { if (d > 0) d--; }
              else if (d == 0 && ch == 44) {
                let v = evalDimExpr(dae, pool, text, elemStart, i, prefixPathId, scopeStackPtr);
                if (v < 0) { okArr = false; break; }
                if (best < 0 || (isMax ? v > best : v < best)) best = v;
                elemStart = i + 1;
              }
            }
            if (okArr && best >= 0) return best;
          }
        }
      } else if (isIntFn) {
        let innerVal = evalDimExpr(dae, pool, text, pOpen + 1, endChar - 1, prefixPathId, scopeStackPtr);
        if (innerVal >= 0) return innerVal;
        // Handle integer(2.5) -> 2
        let sIdx = pOpen + 1;
        let eIdx = endChar - 1;
        while (sIdx < eIdx && text.charAt(sIdx) == 32) sIdx++;
        let dotIdx: i32 = -1;
        for (let i = sIdx; i < eIdx; i++) {
          if (text.charAt(i) == 46) { dotIdx = i as i32; break; }
        }
        if (dotIdx > (sIdx as i32)) {
          let intPart = evalDimExpr(dae, pool, text, sIdx, dotIdx as u32, prefixPathId, scopeStackPtr);
          if (intPart >= 0) return intPart;
        }
      } else if (getActiveFlattenerPtr() != 0) {
        let args = new Array<i32>();
        let argStart = pOpen + 1;
        let argEnd = endChar - 1;
        while (argStart < argEnd && text.charAt(argStart) == 32) argStart++;
        let okArgs = true;
        if (argStart < argEnd) {
          let d = 0;
          let elemStart = pOpen + 1;
          for (let i = pOpen + 1; i <= argEnd; i++) {
            let ch = i < argEnd ? text.charAt(i) : 44;
            if (i < argEnd && (ch == 40 || ch == 91 || ch == 123)) d++;
            else if (i < argEnd && (ch == 41 || ch == 93 || ch == 125)) { if (d > 0) d--; }
            else if (d == 0 && ch == 44) {
              let v = evalDimExpr(dae, pool, text, elemStart, i, prefixPathId, scopeStackPtr);
              if (v < 0) { okArgs = false; break; }
              args.push(v);
              elemStart = i + 1;
            }
          }
        }
        if (okArgs) {
          let fnRes = changetype<ModelicaFlattener>(getActiveFlattenerPtr()).evalUserIntFunction(fnNameId, args, pool);
          if (fnRes >= 0) return fnRes;
        }
      }
    }
  }

  // Check for arr[idx] or arr[end] subscripted parameter in dimension
  if (endChar > startChar + 3 && text.charAt(endChar - 1) == 93) { // ']'
    let bOpen = endChar - 1;
    let bDepth = 0;
    while (bOpen > startChar) {
      let ch = text.charAt(bOpen);
      if (ch == 93) bDepth++;
      else if (ch == 91) {
        bDepth--;
        if (bDepth == 0) break;
      }
      bOpen--;
    }
    if (text.charAt(bOpen) == 91 && bOpen > startChar) {
      let arrBytes = text.byteOffset(startChar);
      let arrLen = text.byteLength(bOpen - startChar);
      let arrNameId = text.isUtf16 ? pool.internUtf16(arrBytes, arrLen) : pool.intern(arrBytes, arrLen);
      let idxStart = bOpen + 1;
      let idxEnd = endChar - 1;
      while (idxStart < idxEnd && text.charAt(idxStart) == 32) idxStart++;
      while (idxEnd > idxStart && text.charAt(idxEnd - 1) == 32) idxEnd--;
      let idxVal: i32 = -1;
      if (idxEnd - idxStart == 3 && text.charAt(idxStart) == 101 && text.charAt(idxStart + 1) == 110 && text.charAt(idxStart + 2) == 100) { // "end"
        let d1: u32 = 0;
        while (dae.lookupVariableByName(concatArrayIndex1D(pool, arrNameId, d1 + 1)) >= 0) d1++;
        if (d1 > 0) idxVal = d1 as i32;
      } else {
        idxVal = evalDimExpr(dae, pool, text, idxStart, idxEnd, prefixPathId, scopeStackPtr);
      }
      if (idxVal > 0) {
        let elemNameId = concatArrayIndex1D(pool, arrNameId, idxVal as u32);
        let vi = dae.lookupVariableByName(elemNameId);
        if (vi >= 0) {
          return dae.getVarStartValue(vi as u32) as i32;
        }
      }
    }
  }

  // Check if pure integer literal (with optional sign)
  let isDigits = true;
  let s = startChar;
  let first = text.charAt(s);
  let isNeg = false;
  if (first == 43) { s++; }
  else if (first == 45) { isNeg = true; s++; }
  for (let i = s; i < endChar; i++) {
    let b = text.charAt(i);
    if (b < 48 || b > 57) { isDigits = false; break; }
  }
  if (isDigits && s < endChar) {
    let partBytes = text.byteOffset(s);
    let partLen = text.byteLength(endChar - s);
    let val = parseIntBytes(partBytes, partLen);
    return isNeg ? -val : val;
  }

  // Look up variable or identifier
  let partBytes = text.byteOffset(startChar);
  let partLen = text.byteLength(endChar - startChar);
  let nameId = text.isUtf16 ? pool.internUtf16(partBytes, partLen) : pool.intern(partBytes, partLen);

  if (poolMatchesSimple(pool, nameId, "Boolean")) {
    return 2;
  }

  if (scopeStackPtr != 0) {
    let modVal = changetype<ScopeStack>(scopeStackPtr).lookup(nameId);
    if (modVal != 0xffffffff) {
      if (prefixPathId != 0) {
        let pNameId = pool.concatIds(prefixPathId, nameId);
        let pvi = dae.lookupVariableByName(pNameId);
        if (pvi >= 0) {
          let varAcc = VarAccessor.at(dae.getVarData(), pvi as u32);
          if (isOmcNewInst() && varAcc.variability == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
        }
      }
      let vi = dae.lookupVariableByName(nameId);
      if (vi >= 0) {
        let varAcc = VarAccessor.at(dae.getVarData(), vi as u32);
        if (isOmcNewInst() && varAcc.variability == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
      }
      let ek = dae.getExprKind(modVal);
      if (ek == ExprKind.IntLiteral) return dae.getExprData1(modVal) as i32;
      if (ek == ExprKind.RealLiteral) return dae.getExprRealValue(modVal) as i32;
      if (getActiveFlattenerPtr() != 0) {
        let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
        if (fl.evalConstScalar(modVal, 0, true, false, false, true) || fl.evalConstScalar(modVal, 0, true)) {
          return fl.scalarOutVal as i32;
        }
      }
    }
  }

  if (prefixPathId != 0) {
    let prefixedNameId = pool.concatIds(prefixPathId, nameId);
    let pvIdx = dae.lookupVariableByName(prefixedNameId);
    if (pvIdx >= 0) {
      let varAcc = VarAccessor.at(dae.getVarData(), pvIdx as u32);
      if (isOmcNewInst() && varAcc.variability == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
      let bExprP = dae.getVarAttrExpr(pvIdx as u32, VarAttrKind.Binding as u32);
      if (getActiveFlattenerPtr() != 0 && bExprP != 0xffffffff) {
        let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
        if (fl.evalConstScalar(bExprP, 0, true) || fl.evalConstScalar(bExprP, 0, true, false, false, true)) {
          return fl.scalarOutVal as i32;
        }
      }
      let val = dae.getVarStartValue(pvIdx as u32);
      if (bExprP == 0xffffffff || val != 0.0) return val as i32;
    }
  }

  let vIdx = dae.lookupVariableByName(nameId);
  if (vIdx >= 0) {
    let varAcc = VarAccessor.at(dae.getVarData(), vIdx as u32);
    if (isOmcNewInst() && varAcc.variability == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
    let bExprV = dae.getVarAttrExpr(vIdx as u32, VarAttrKind.Binding as u32);
    if (getActiveFlattenerPtr() != 0 && bExprV != 0xffffffff) {
      let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
      if (fl.evalConstScalar(bExprV, 0, true) || fl.evalConstScalar(bExprV, 0, true, false, false, true)) {
        return fl.scalarOutVal as i32;
      }
    }
    let val = dae.getVarStartValue(vIdx as u32);
    if (bExprV == 0xffffffff || val != 0.0) return val as i32;
  }

  // Class/package-qualified constant dimension (e.g., Real x[P.i], Medium.nX, or record cellData.nRC)
  if (getActiveFlattenerPtr() != 0 && changetype<ModelicaFlattener>(getActiveFlattenerPtr()).evalDimDepth < 6 && pool.hasDot(nameId)) {
    let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
    let pkgId = pool.getParentPrefix(nameId);
    let compId = getPathLastPart(pool, nameId);
    let pkgLoc: u64 = 0;
    if (scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(scopeStackPtr);
      let redeclTarget = ss.lookupRedeclare(pkgId);
      if (redeclTarget != 0) {
        pkgLoc = fl.findClassLoc(fl.currentClassLoc, redeclTarget, pool);
        if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.rootProgramLoc, redeclTarget, pool);
      }
      if (locIsNull(pkgLoc)) {
        let childEnv = ss.lookupNestedCurrentPrefix(pkgId);
        if (childEnv != 0) {
          let modExpr = changetype<ModificationEnvironment>(childEnv).lookup(compId);
          if (modExpr != 0xffffffff) {
            fl.evalDimDepth++;
            let okMod = fl.evalConstScalar(modExpr, 0, true);
            fl.evalDimDepth--;
            if (okMod) return fl.scalarOutVal as i32;
          }
        }
      }
    }
    fl.evalDimDepth++;
    if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.currentClassLoc, pkgId, pool);
    if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.rootProgramLoc, pkgId, pool);
    if (locIsNull(pkgLoc)) {
      let compTypeId = fl.findComponentTypeIdInClass(fl.currentClassLoc, pkgId, pool);
      if (compTypeId == 0 && !locIsNull(fl.rootProgramLoc)) {
        let enc = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, fl.currentClassLoc);
        let encHops: i32 = 0;
        while (!locIsNull(enc) && compTypeId == 0 && encHops < 4) {
          compTypeId = fl.findComponentTypeIdInClass(enc, pkgId, pool);
          if (isPackageClassLoc(enc)) break;
          enc = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, enc);
          encHops++;
        }
      }
      if (compTypeId != 0) {
        pkgLoc = fl.findClassLoc(fl.currentClassLoc, compTypeId, pool);
        if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.rootProgramLoc, compTypeId, pool);
      }
    }
    let qualPkgVal: i32 = !locIsNull(pkgLoc) ? fl.evalConstantInPackageHierarchy(pkgLoc, compId, pool) : -1;
    fl.evalDimDepth--;
    if (qualPkgVal >= 0) return qualPkgVal;
  }

  // Enclosing class / redeclared package constant dimension (e.g., nXi in Media.Interfaces.PartialMedium.BaseProperties)
  if (getActiveFlattenerPtr() != 0 && changetype<ModelicaFlattener>(getActiveFlattenerPtr()).evalDimDepth < 6 && !pool.hasDot(nameId)) {
    let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
    fl.evalDimDepth++;
    let dimRes: i32 = -1;
    let foundDecl: u64 = 0;
    let foundScopeLoc: u64 = 0;
    if (scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(scopeStackPtr);
      for (let mk: i32 = 0; mk < 5; mk++) {
        let mKey = internStaticString(pool, mk == 0 ? "Medium" : (mk == 1 ? "Medium1" : (mk == 2 ? "Medium2" : (mk == 3 ? "MediumA" : "MediumB"))));
        let mTargetId = ss.lookupRedeclare(mKey);
        if (mTargetId != 0) {
          let medLoc = fl.findClassLoc(fl.currentClassLoc, mTargetId, pool);
          if (locIsNull(medLoc)) medLoc = fl.findClassLoc(fl.rootProgramLoc, mTargetId, pool);
          if (!locIsNull(medLoc)) {
            let mVal = fl.evalConstantInPackageHierarchy(medLoc, nameId, pool);
            if (mVal >= 0) {
              dimRes = mVal;
              break;
            }
            let d = fl.findConstantDeclInClassOrExtends(medLoc, nameId, pool, 4);
            if (!locIsNull(d)) {
              foundDecl = d;
              foundScopeLoc = medLoc;
              break;
            }
          }
        }
      }
    }
    if (dimRes < 0 && locIsNull(foundDecl) && !locIsNull(fl.currentClassLoc)) {
      let curPkgVal = fl.evalConstantInPackageHierarchy(fl.currentClassLoc, nameId, pool);
      if (curPkgVal >= 0) {
        dimRes = curPkgVal;
      } else {
        let encPkg = !locIsNull(fl.rootProgramLoc) ? findEnclosingClassDefinitionLoc(fl.rootProgramLoc, fl.currentClassLoc) : 0;
        let encSteps: i32 = 0;
        while (!locIsNull(encPkg) && encPkg != fl.rootProgramLoc && encSteps < 4) {
          let encNameId = getClassNameIdLoc(pool, encPkg);
          if (poolMatchesSimple(pool, encNameId, "Modelica")) break;
          let encVal = fl.evalConstantInPackageHierarchy(encPkg, nameId, pool);
          if (encVal >= 0) {
            dimRes = encVal;
            break;
          }
          let encComp = findComponentDeclInClass(encPkg, nameId, pool, 4);
          if (!locIsNull(encComp)) {
            foundDecl = encComp;
            foundScopeLoc = encPkg;
            break;
          }
          encPkg = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, encPkg);
          encSteps++;
        }
      }
    }
    if (dimRes < 0 && locIsNull(foundDecl) && !locIsNull(fl.currentClassLoc)) {
      let derB = fl.lookupDerivedClassParamBinding(nameId, pool);
      if (derB != 0xffffffff && fl.evalConstScalar(derB, 0, true)) {
        if (fl.scalarOutVal >= -1e-9) {
          dimRes = Math.floor(fl.scalarOutVal + 1e-9) as i32;
        }
      }
    }
    if (dimRes < 0 && locIsNull(foundDecl) && !locIsNull(fl.currentClassLoc)) {
      let compLoc = findCompositionLoc(fl.currentClassLoc);
      let curExtBind: u64 = 0;
      if (!locIsNull(compLoc)) {
        let extCh = locFirstChild(compLoc);
        while (!locIsNull(extCh)) {
          if (locType(extCh) == SyntaxType.EXTENDS_CLAUSE) {
            let extMod = findClassModificationLoc(extCh);
            if (!locIsNull(extMod)) {
              curExtBind = findFieldBindingInClassMod(extMod, nameId, pool);
              if (!locIsNull(curExtBind)) break;
            }
          } else if (locType(extCh) == SyntaxType.ELEMENT) {
            let extInner = locFindChild(extCh, SyntaxType.EXTENDS_CLAUSE);
            if (!locIsNull(extInner)) {
              let extMod = findClassModificationLoc(extInner);
              if (!locIsNull(extMod)) {
                curExtBind = findFieldBindingInClassMod(extMod, nameId, pool);
                if (!locIsNull(curExtBind)) break;
              }
            }
          }
          extCh = locNextSibling(extCh);
        }
      }
      if (!locIsNull(curExtBind)) {
        let prevErr = fl.hasError;
        let prevCode = fl.errorCode;
        let prevStart = fl.errorStartByte;
        let prevEnd = fl.errorEndByte;
        let bExpr = fl.exprVisitor.visitLoc(curExtBind);
        if (fl.hasError && !prevErr) {
          fl.hasError = false;
          fl.errorCode = prevCode;
          fl.errorStartByte = prevStart;
          fl.errorEndByte = prevEnd;
        }
        if (bExpr != 0xffffffff && fl.evalConstScalar(bExpr, 0, true)) {
          if (fl.scalarOutVal >= -1e-9) {
            dimRes = Math.floor(fl.scalarOutVal + 1e-9) as i32;
          }
        }
      }
      if (dimRes < 0) {
        let curParamDecl = fl.findParamOrConstDeclInClass(fl.currentClassLoc, nameId, pool, 4);
        if (!locIsNull(curParamDecl)) {
          foundDecl = curParamDecl;
          foundScopeLoc = fl.currentClassLoc;
        } else {
          let curDecl = fl.findConstantDeclInClassOrExtends(fl.currentClassLoc, nameId, pool, 4);
          if (!locIsNull(curDecl)) {
            foundDecl = curDecl;
            foundScopeLoc = fl.currentClassLoc;
          }
        }
      }
    }
    if (dimRes < 0 && !locIsNull(foundDecl)) {
      let dModLoc = locFindDescendant(foundDecl, SyntaxType.MODIFICATION);
      let dBindLoc = findBindingExpressionLoc(dModLoc);
      if (!locIsNull(dBindLoc)) {
        let prevClass = fl.currentClassLoc;
        let declOwner = !locIsNull(fl.rootProgramLoc) ? findEnclosingClassDefinitionLoc(fl.rootProgramLoc, foundDecl) : 0;
        fl.currentClassLoc = !locIsNull(foundScopeLoc) ? foundScopeLoc : (!locIsNull(declOwner) ? declOwner : prevClass);
        let prevErr = fl.hasError;
        let prevCode = fl.errorCode;
        let prevStart = fl.errorStartByte;
        let prevEnd = fl.errorEndByte;
        let bExpr = fl.exprVisitor.visitLoc(dBindLoc);
        if (fl.hasError && !prevErr) {
          fl.hasError = false;
          fl.errorCode = prevCode;
          fl.errorStartByte = prevStart;
          fl.errorEndByte = prevEnd;
        }
        fl.currentClassLoc = prevClass;
        if (bExpr != 0xffffffff && fl.evalConstScalar(bExpr, 0, true)) {
          if (fl.scalarOutVal >= -1e-9) {
            dimRes = Math.floor(fl.scalarOutVal + 1e-9) as i32;
            if (isOmcNewInst() && foundScopeLoc == fl.currentClassLoc) {
              fl.markDeferredFinal(prefixPathId != 0 ? pool.concatIds(prefixPathId, nameId) : nameId);
            }
          }
        }
      }
    }
    fl.evalDimDepth--;
    if (dimRes >= 0) return dimRes;
  }

  // Enumeration type dimension (e.g., Real x[Color] or Real x[Pkg.E])
  if (getActiveFlattenerPtr() != 0) {
    let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
    let enumLoc = fl.findClassLoc(fl.currentClassLoc, nameId, pool);
    if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, nameId, pool);
    if (locIsNull(enumLoc)) {
      let aliasedId = fl.resolveImportAlias(fl.currentClassLoc, nameId, pool);
      if (aliasedId != 0 && aliasedId != nameId) {
        enumLoc = fl.findClassLoc(fl.currentClassLoc, aliasedId, pool);
        if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, aliasedId, pool);
      }
    }
    if (!locIsNull(enumLoc)) {
      let enumListLoc = locFindDescendant(enumLoc, SyntaxType.ENUM_LIST);
      if (!locIsNull(enumListLoc)) {
        let litCount = countEnumLiterals(enumListLoc);
        if (litCount > 0) return litCount;
      }
    }
  }

  return -1;
}

export function countEnumLiterals(loc: u64): i32 {
  if (locIsNull(loc)) return 0;
  if (locType(loc) == SyntaxType.ENUMERATION_LITERAL) return 1;
  let total: i32 = 0;
  let cCount = locChildCount(loc);
  for (let ci: u32 = 0; ci < cCount; ci++) {
    total += countEnumLiterals(locChild(loc, ci));
  }
  return total;
}

export function parseRangePart(dae: DaeBuilder, pool: ArenaStringPool, text: SourceTextView, startChar: u32, endChar: u32, prefixPathId: u32 = 0, scopeStackPtr: usize = 0): i32 {
  return evalDimExpr(dae, pool, text, startChar, endChar, prefixPathId, scopeStackPtr);
}

export function isColonSubscript(text: SourceTextView, startChar: u32, endChar: u32): boolean {
  while (startChar < endChar) {
    let b = text.charAt(startChar);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    startChar++;
  }
  while (endChar > startChar) {
    let b = text.charAt(endChar - 1);
    if (b != 32 && b != 9 && b != 10 && b != 13) break;
    endChar--;
  }
  return startChar < endChar && startChar + 1 == endChar && text.charAt(startChar) == 58;
}


export function findNthSubscriptLoc(loc: u64, targetIdx: u32): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.SUBSCRIPT) {
      let idx = incFindSubCounter();
      if (idx == targetIdx) return ch;
    } else if (t != SyntaxType.EXPRESSION && locChildCount(ch) > 0) {
      let found = findNthSubscriptLoc(ch, targetIdx);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function evalSubscriptCstFallback(subscriptsLoc: u64, targetIdx: u32, prefixPathId: u32): i32 {
  if (getActiveFlattenerPtr() == 0) return -1;
  setFindSubCounter(0);
  let subLoc = findNthSubscriptLoc(subscriptsLoc, targetIdx);
  if (locIsNull(subLoc)) return -1;
  let fl = changetype<ModelicaFlattener>(getActiveFlattenerPtr());
  let prevPrefix = fl.exprVisitor.prefixHash;
  let prevErr = fl.hasError;
  let prevCode = fl.errorCode;
  let prevStart = fl.errorStartByte;
  let prevEnd = fl.errorEndByte;
  fl.exprVisitor.prefixHash = prefixPathId;
  let eid = fl.exprVisitor.visitLoc(subLoc);
  fl.exprVisitor.prefixHash = prevPrefix;
  if (fl.hasError && !prevErr) {
    fl.hasError = false;
    fl.errorCode = prevCode;
    fl.errorStartByte = prevStart;
    fl.errorEndByte = prevEnd;
    return -1;
  }
  if (eid != 0xffffffff && fl.evalConstScalar(eid, 0, true)) {
    if (fl.scalarOutVal >= -1e-9) {
      return Math.floor(fl.scalarOutVal + 1e-9) as i32;
    }
  }
  return -1;
}

export function parseArrayDimensionsLoc(subscriptsLoc: u64, dae: DaeBuilder | null = null, pool: ArenaStringPool | null = null, prefixPathId: u32 = 0, scopeStackPtr: usize = 0): u64 {
  setLastParsedDim3(0);
  setLastParsedDim4(0);
  setLastParsedNDims(0);
  setHasExplicitZeroDim(false);
  if (locIsNull(subscriptsLoc)) return 0;
  let src = locBytes(subscriptsLoc);
  let len = locByteLen(subscriptsLoc);
  let minBytes: u32 = (isActiveUtf16()) ? 2 : 1;
  if (len < minBytes || src == 0) return 0;

  let text = SourceTextView.at(src, len, isActiveUtf16());
  let charCount = text.charCount;
  if (charCount == 0) return 0;

  let d1: u32 = 0;
  let d2: u32 = 0;
  let d3: u32 = 0;
  let d4: u32 = 0;
  let commaCount: u32 = 0;
  let parenDepth: i32 = 0;

  let startIdx: u32 = 0;
  let endIdx: u32 = charCount;
  while (startIdx < endIdx && text.charAt(startIdx) != 91) startIdx++; // '['
  if (startIdx < endIdx && text.charAt(startIdx) == 91) startIdx++;
  while (endIdx > startIdx && text.charAt(endIdx - 1) != 93) endIdx--; // ']'
  if (endIdx > startIdx && text.charAt(endIdx - 1) == 93) endIdx--;

  let sliceStart = startIdx;
  for (let i = startIdx; i < endIdx; i++) {
    let b = text.charAt(i);
    if (b == 40 || b == 91) parenDepth++;
    else if (b == 41 || b == 93) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth == 0 && b == 44) { // ','
      let isColon = isColonSubscript(text, sliceStart, i);
      let val: i32 = 0;
      if (!isColon) {
        if (dae != null && pool != null) {
          val = evalDimExpr(dae, pool, text, sliceStart, i, prefixPathId, scopeStackPtr);
          if (val < 0) val = evalSubscriptCstFallback(subscriptsLoc, commaCount, prefixPathId);
        } else {
          val = parseIntSlice(text, sliceStart, i);
        }
        if (val < 0) return 0xffffffffffffffff;
        if (val == 0) setHasExplicitZeroDim(true);
      }
      if (commaCount == 0) d1 = val > 0 ? (val as u32) : 0;
      else if (commaCount == 1) d2 = val > 0 ? (val as u32) : 0;
      else if (commaCount == 2) d3 = val > 0 ? (val as u32) : 0;
      else if (commaCount == 3) d4 = val > 0 ? (val as u32) : 0;
      commaCount++;
      sliceStart = i + 1;
    }
  }
  if (sliceStart <= endIdx) {
    let isColon = isColonSubscript(text, sliceStart, endIdx);
    let val: i32 = 0;
    if (!isColon) {
      if (dae != null && pool != null) {
        val = evalDimExpr(dae, pool, text, sliceStart, endIdx, prefixPathId, scopeStackPtr);
        if (val < 0) val = evalSubscriptCstFallback(subscriptsLoc, commaCount, prefixPathId);
      } else {
        val = parseIntSlice(text, sliceStart, endIdx);
      }
      if (val < 0) return 0xffffffffffffffff;
      if (val == 0) setHasExplicitZeroDim(true);
    }
    if (commaCount == 0) d1 = val > 0 ? (val as u32) : 0;
    else if (commaCount == 1) d2 = val > 0 ? (val as u32) : 0;
    else if (commaCount == 2) d3 = val > 0 ? (val as u32) : 0;
    else if (commaCount == 3) d4 = val > 0 ? (val as u32) : 0;
  }

  let totalDims = commaCount + 1;
  if (totalDims > 4) {
    return 0xffffffffffffffff;
  }
  setLastParsedDim3(d3);
  setLastParsedDim4(d4);
  setLastParsedNDims(totalDims);
  return ((d1 as u64) << 32) | (d2 as u64);
}

export function parseForIndexRange(fiLoc: u64, dae: DaeBuilder, pool: ArenaStringPool, outVals: ChunkedInt32Array, prefixPathId: u32 = 0, scopeStackPtr: usize = 0): u32 {
  let src = locBytes(fiLoc);
  let len = locByteLen(fiLoc);
  let minBytes: u32 = (isActiveUtf16()) ? 2 : 1;
  if (len < minBytes || src == 0) return 0;
  let text = SourceTextView.at(src, len, isActiveUtf16());
  let charCount = text.charCount;
  if (charCount == 0) return 0;

  let inPos: u32 = 0;
  let inFound = false;
  for (let i: u32 = 0; i + 1 < charCount; i++) {
    let c1 = text.charAt(i);
    let c2 = text.charAt(i + 1);
    if (c1 == 105 && c2 == 110) { // 'i', 'n'
      let prevIsWord = false;
      if (i > 0) {
        let prev = text.charAt(i - 1);
        if ((prev >= 97 && prev <= 122) || (prev >= 65 && prev <= 90) || (prev >= 48 && prev <= 57) || prev == 95) {
          prevIsWord = true;
        }
      }
      let nextIsWord = false;
      if (i + 2 < charCount) {
        let next = text.charAt(i + 2);
        if ((next >= 97 && next <= 122) || (next >= 65 && next <= 90) || (next >= 48 && next <= 57) || next == 95) {
          nextIsWord = true;
        }
      }
      if (!prevIsWord && !nextIsWord) {
        inPos = i + 2;
        inFound = true;
        break;
      }
    }
  }

  let varNameId: u32 = 0;
  let idDesc = locFindDescendant(fiLoc, SyntaxType.IDENTIFIER);
  if (locIsNull(idDesc)) idDesc = locFindDescendant(fiLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
  if (locIsNull(idDesc)) idDesc = locFindDescendant(fiLoc, SyntaxType.NAME);
  if (!locIsNull(idDesc)) {
    varNameId = locIntern(pool, idDesc);
  } else {
    let varStart: u32 = 0;
    let varEnd = inFound ? inPos - 2 : charCount;
    while (varStart < varEnd) {
      let b = text.charAt(varStart);
      if (b != 32 && b != 9 && b != 10 && b != 13) break;
      varStart++;
    }
    while (varEnd > varStart) {
      let b = text.charAt(varEnd - 1);
      if (b != 32 && b != 9 && b != 10 && b != 13) break;
      varEnd--;
    }
    let pBytes = text.byteOffset(varStart);
    let pLen = text.byteLength(varEnd - varStart);
    varNameId = text.isUtf16 ? pool.internUtf16(pBytes, pLen) : pool.intern(pBytes, pLen);
  }

  if (!inFound) {
    if (varNameId != 0) {
      outVals.push(varNameId as i32);
      outVals.push(1);
      outVals.push(1);
      outVals.push(0);
      return 2;
    }
    return 0;
  }

  let colon1: u32 = 0;
  let colon2: u32 = 0;
  let colonCount: u32 = 0;
  let parenDepth: i32 = 0;
  for (let i = inPos; i < charCount; i++) {
    let b = text.charAt(i);
    if (b == 40) parenDepth++;
    else if (b == 41) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth == 0 && b == 58) { // ':'
      if (colonCount == 0) colon1 = i;
      else if (colonCount == 1) colon2 = i;
      colonCount++;
    }
  }
  if (colonCount == 0) return 0;

  let startVal: i32 = 0;
  let stepVal: i32 = 1;
  let endVal: i32 = 0;
  if (colonCount == 1) {
    startVal = parseRangePart(dae, pool, text, inPos, colon1, prefixPathId, scopeStackPtr);
    stepVal = 1;
    endVal = parseRangePart(dae, pool, text, colon1 + 1, charCount, prefixPathId, scopeStackPtr);
  } else if (colonCount >= 2) {
    startVal = parseRangePart(dae, pool, text, inPos, colon1, prefixPathId, scopeStackPtr);
    stepVal = parseRangePart(dae, pool, text, colon1 + 1, colon2, prefixPathId, scopeStackPtr);
    endVal = parseRangePart(dae, pool, text, colon2 + 1, charCount, prefixPathId, scopeStackPtr);
  }

  outVals.push(varNameId as i32);
  outVals.push(startVal);
  outVals.push(stepVal);
  outVals.push(endVal);
  return 1;
}

