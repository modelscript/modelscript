// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  ExprKind,
  BinOp,
  UnaryOp,
} from "../dae";
import { ChunkedUint32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { isOmcNewInst } from "./state";
import {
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
  locChildCount,
} from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  findLastDotInStringPool,
  getPathLastPart,
  hashBytes64Chunked,
  chunkSliceEquals,
} from "./strings";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  collectAllArrayCtorLeaves,
  addArrayCtorFromChunked,
  resolveVarToArrayCtor,
  evalNumberOfSymmetricBaseSystems,
  evalSymmetricOrientation,
  evalSymmetricOrientationMatrix,
  collectVectorElements,
} from "./arrays";
import { isRecordClassLoc, getExprDimensions } from "./cst-lookup";
import { findBindingExpressionLoc, ScopeStack } from "./modifications";
import { ModelicaFlattener } from "./kernel";
import { WasmExprVisitor } from "./expr-visitor";
import { ec_lowerArrayBuiltinCall } from "./expr-calls-builtins";

export function ec_collectFunctionArguments(self: WasmExprVisitor, argLoc: u64, out: ChunkedUint32Array): void {
  let ch = locFirstChild(argLoc);
  while (!locIsNull(ch)) {
    let len = locLen(ch);
    if (len > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.EXPRESSION || ct == SyntaxType.FUNCTION_ARGUMENT) {
        let exprLoc = ct == SyntaxType.EXPRESSION ? ch : locFindChild(ch, SyntaxType.EXPRESSION);
        if (locIsNull(exprLoc)) exprLoc = ch;
        let eid = self.visitLoc(exprLoc);
        if (eid != 0xffffffff) out.push(eid);
      } else if (ct == SyntaxType.FUNCTION_ARGUMENTS || ct == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST) {
        self.collectFunctionArguments(ch, out);
      } else if (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ",")) {
        self.collectFunctionArguments(ch, out);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ec_collectPosAndNamedArgs(self: WasmExprVisitor, argLoc: u64, posArgs: Array<u32>, namedKeys: Array<u32>, namedVals: Array<u32>, pool: ArenaStringPool): void {
  let ch = locFirstChild(argLoc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      let ct = locType(ch);
      if (ct == SyntaxType.NAMED_ARGUMENT) {
        let idLoc = locFirstNonEmptyChild(ch);
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let keyId = locIntern(pool, idLoc);
        let exprLoc = locFindChild(ch, SyntaxType.EXPRESSION);
        if (locIsNull(exprLoc)) exprLoc = locFindDescendant(ch, SyntaxType.EXPRESSION);
        if (!locIsNull(exprLoc) && keyId != 0) {
          let eid = self.visitLoc(exprLoc);
          if (eid != 0xffffffff) {
            namedKeys.push(keyId);
            namedVals.push(eid);
          }
        }
      } else if (ct == SyntaxType.EXPRESSION) {
        let eid = self.visitLoc(ch);
        if (eid != 0xffffffff) posArgs.push(eid);
      } else if (ct == SyntaxType.FUNCTION_ARGUMENT) {
        let namedCh = locFindChild(ch, SyntaxType.NAMED_ARGUMENT);
        if (!locIsNull(namedCh)) {
          self.collectPosAndNamedArgs(ch, posArgs, namedKeys, namedVals, pool);
        } else {
          let exprLoc = locFindChild(ch, SyntaxType.EXPRESSION);
          if (locIsNull(exprLoc)) exprLoc = ch;
          let eid = self.visitLoc(exprLoc);
          if (eid != 0xffffffff) posArgs.push(eid);
        }
      } else if (
        ct == SyntaxType.FUNCTION_ARGUMENTS ||
        ct == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST ||
        ct == SyntaxType.NAMED_ARGUMENTS ||
        (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ","))
      ) {
        self.collectPosAndNamedArgs(ch, posArgs, namedKeys, namedVals, pool);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function ec_collectFunctionArgumentsWithDefaults(self: WasmExprVisitor, fnNameId: u32, callArgsLoc: u64, out: ChunkedUint32Array): void {
  if (self.flattenerPtr == 0 || locIsNull(callArgsLoc)) {
    self.collectFunctionArguments(callArgsLoc, out);
    return;
  }
  let pool = self.dae.getStringPool();
  if (poolMatchesSimple(pool, fnNameId, "String")) {
    let posArgs = new Array<u32>();
    let namedKeys = new Array<u32>();
    let namedVals = new Array<u32>();
    self.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);
    if (posArgs.length >= 1) {
      let a0 = unchecked(posArgs[0]);
      let hasFormat = false;
      for (let k = 0; k < namedKeys.length; k++) {
        if (poolMatchesSimple(pool, unchecked(namedKeys[k]), "format")) { hasFormat = true; break; }
      }
      if (!hasFormat) {
        let isReal = self.dae.getExprKind(a0) != ExprKind.EnumLiteral && self.isRealExpr(a0);
        if (isReal) {
          let sigDigits: u32 = posArgs.length >= 2 ? unchecked(posArgs[1]) : 0xffffffff;
          let minLen: u32 = posArgs.length >= 3 ? unchecked(posArgs[2]) : 0xffffffff;
          let leftJust: u32 = posArgs.length >= 4 ? unchecked(posArgs[3]) : 0xffffffff;
          for (let k = 0; k < namedKeys.length; k++) {
            let nk = unchecked(namedKeys[k]);
            if (poolMatchesSimple(pool, nk, "significantDigits")) sigDigits = unchecked(namedVals[k]);
            else if (poolMatchesSimple(pool, nk, "minimumLength")) minLen = unchecked(namedVals[k]);
            else if (poolMatchesSimple(pool, nk, "leftJustified")) leftJust = unchecked(namedVals[k]);
          }
          if (sigDigits == 0xffffffff) sigDigits = self.dae.addIntLiteral(6);
          if (minLen == 0xffffffff) minLen = self.dae.addIntLiteral(0);
          if (leftJust == 0xffffffff) leftJust = self.dae.addExpression(ExprKind.BoolLiteral, 1);
          out.push(a0);
          out.push(sigDigits);
          out.push(minLen);
          out.push(leftJust);
          return;
        } else {
          let minLen: u32 = posArgs.length >= 2 ? unchecked(posArgs[1]) : 0xffffffff;
          let leftJust: u32 = posArgs.length >= 3 ? unchecked(posArgs[2]) : 0xffffffff;
          for (let k = 0; k < namedKeys.length; k++) {
            let nk = unchecked(namedKeys[k]);
            if (poolMatchesSimple(pool, nk, "minimumLength")) minLen = unchecked(namedVals[k]);
            else if (poolMatchesSimple(pool, nk, "leftJustified")) leftJust = unchecked(namedVals[k]);
          }
          if (minLen == 0xffffffff) minLen = self.dae.addIntLiteral(0);
          if (leftJust == 0xffffffff) leftJust = self.dae.addExpression(ExprKind.BoolLiteral, 1);
          out.push(a0);
          out.push(minLen);
          out.push(leftJust);
          return;
        }
      }
    }
    for (let i = 0; i < posArgs.length; i++) out.push(unchecked(posArgs[i]));
    for (let i = 0; i < namedVals.length; i++) out.push(unchecked(namedVals[i]));
    return;
  }
  if (poolMatchesSimple(pool, fnNameId, "homotopy")) {
    let posArgs = new Array<u32>();
    let namedKeys = new Array<u32>();
    let namedVals = new Array<u32>();
    self.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);
    if (namedKeys.length > 0) {
      let actualExpr: u32 = posArgs.length >= 1 ? unchecked(posArgs[0]) : 0xffffffff;
      let simplifiedExpr: u32 = posArgs.length >= 2 ? unchecked(posArgs[1]) : 0xffffffff;
      for (let k = 0; k < namedKeys.length; k++) {
        let nk = unchecked(namedKeys[k]);
        if (poolMatchesSimple(pool, nk, "actual")) actualExpr = unchecked(namedVals[k]);
        else if (poolMatchesSimple(pool, nk, "simplified")) simplifiedExpr = unchecked(namedVals[k]);
      }
      if (actualExpr != 0xffffffff && simplifiedExpr != 0xffffffff) {
        out.push(actualExpr);
        out.push(simplifiedExpr);
        return;
      }
    }
    for (let i = 0; i < posArgs.length; i++) out.push(unchecked(posArgs[i]));
    for (let i = 0; i < namedVals.length; i++) out.push(unchecked(namedVals[i]));
    return;
  }
  let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
  let fnLoc = flattener.findClassLoc(flattener.currentClassLoc, fnNameId, pool);
  if (locIsNull(fnLoc)) fnLoc = flattener.findClassLoc(flattener.rootProgramLoc, fnNameId, pool);
  if (locIsNull(fnLoc) || isRecordClassLoc(fnLoc)) {
    self.collectFunctionArguments(callArgsLoc, out);
    return;
  }
  let prefixes = locFindChild(fnLoc, SyntaxType.CLASS_PREFIXES);
  if (locIsNull(prefixes)) prefixes = locFindDescendant(fnLoc, SyntaxType.CLASS_PREFIXES);
  let isFn = !locIsNull(prefixes) && !locIsNull(locFindMatchingDescendant(prefixes, "function"));
  if (!isFn) {
    self.collectFunctionArguments(callArgsLoc, out);
    return;
  }

  // Collect formal input parameters (nameId + optional default binding expression CST loc + isReal flag)
  let paramNames = new Array<u32>();
  let paramDefaults = new Array<u64>();
  let paramIsReal = new Array<u8>();
  let comp = locFindDescendant(fnLoc, SyntaxType.COMPOSITION);
  if (locIsNull(comp)) comp = locFindDescendant(fnLoc, SyntaxType.ELEMENT_LIST);
  if (!locIsNull(comp)) {
    let stk = new Array<u64>();
    stk.push(comp);
    while (stk.length > 0) {
      let cur = stk.pop();
      let ct = locType(cur);
      if (ct == SyntaxType.COMPONENT_CLAUSE) {
        let isIn = !locIsNull(locFindDescendant(cur, SyntaxType.TOKEN_INPUT)) || !locIsNull(locFindMatchingDescendant(cur, "input"));
        if (isIn) {
          let typeSpec = locFindDescendant(cur, SyntaxType.TYPE_SPECIFIER);
          let isRealParam: u8 = !locIsNull(typeSpec) && locMatches(typeSpec, "Real") ? 1 : 0;
          let decl = locFindDescendant(cur, SyntaxType.COMPONENT_DECLARATION);
          while (!locIsNull(decl)) {
            let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
            if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
            if (!locIsNull(idLoc)) {
              paramNames.push(locIntern(pool, idLoc));
              let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
              let bExprLoc = !locIsNull(modLoc) ? findBindingExpressionLoc(modLoc) : 0;
              paramDefaults.push(bExprLoc);
              paramIsReal.push(isRealParam);
            }
            decl = locNextSibling(decl);
          }
        }
        continue;
      }
      if (ct == SyntaxType.CLASS_DEFINITION || ct == SyntaxType.EQUATION_SECTION ||
          ct == SyntaxType.ALGORITHM_SECTION || ct == SyntaxType.ANNOTATION_CLAUSE) {
        continue;
      }
      let sibs = new Array<u64>();
      let ch = locFirstChild(cur);
      while (!locIsNull(ch)) {
        sibs.push(ch);
        ch = locNextSibling(ch);
      }
      for (let si = sibs.length - 1; si >= 0; si--) {
        stk.push(unchecked(sibs[si]));
      }
    }
  }

  if (paramNames.length == 0) {
    self.collectFunctionArguments(callArgsLoc, out);
    return;
  }

  let posArgs = new Array<u32>();
  let namedKeys = new Array<u32>();
  let namedVals = new Array<u32>();
  self.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);

  if (namedKeys.length == 0 && posArgs.length >= paramNames.length) {
    for (let i = 0; i < posArgs.length; i++) {
      let aExpr = unchecked(posArgs[i]);
      if (i < paramIsReal.length && unchecked(paramIsReal[i]) != 0 && !self.isRealExpr(aExpr)) {
        aExpr = self.wrapRealCast(aExpr);
      }
      out.push(aExpr);
    }
    return;
  }

  let nParams = paramNames.length;
  let resolved = new Array<u32>(nParams);
  for (let i = 0; i < nParams; i++) unchecked(resolved[i] = 0xffffffff);
  let posLimit = posArgs.length < nParams ? posArgs.length : nParams;
  for (let i = 0; i < posLimit; i++) unchecked(resolved[i] = unchecked(posArgs[i]));
  for (let k = 0; k < namedKeys.length; k++) {
    let keyId = unchecked(namedKeys[k]);
    for (let i = 0; i < nParams; i++) {
      if (unchecked(paramNames[i]) == keyId) {
        unchecked(resolved[i] = unchecked(namedVals[k]));
        break;
      }
    }
  }

  // Fill omitted arguments from formal parameter defaults (with earlier args bound in loopVars)
  for (let i = 0; i < nParams; i++) {
    if (unchecked(resolved[i]) == 0xffffffff && unchecked(paramDefaults[i]) != 0) {
      let saved = new Array<u32>(i);
      for (let j = 0; j < i; j++) {
        let pName = unchecked(paramNames[j]);
        unchecked(saved[j] = self.getLoopVar(pName));
        let pVal = unchecked(resolved[j]);
        if (pVal != 0xffffffff) self.setLoopVar(pName, pVal);
      }
      let defExpr = self.visitLoc(unchecked(paramDefaults[i]));
      for (let j = 0; j < i; j++) {
        let pName = unchecked(paramNames[j]);
        let prevVal = unchecked(saved[j]);
        if (prevVal != 0xffffffff) self.setLoopVar(pName, prevVal);
        else self.removeLoopVar(pName);
      }
      if (defExpr != 0xffffffff) {
        let skipRef = namedVals.length == 0 && i > 0 && self.exprReferencesEarlierParam(defExpr, paramNames, i, 0);
        if (!skipRef) {
          unchecked(resolved[i] = defExpr);
        }
      }
    }
  }

  let allFilled = true;
  for (let i = 0; i < nParams; i++) {
    if (unchecked(resolved[i]) == 0xffffffff) { allFilled = false; break; }
  }
  if (allFilled) {
    for (let i = 0; i < nParams; i++) {
      let aExpr = unchecked(resolved[i]);
      if (unchecked(paramIsReal[i]) != 0 && !self.isRealExpr(aExpr)) {
        aExpr = self.wrapRealCast(aExpr);
      }
      out.push(aExpr);
    }
    return;
  }

  // Fallback: emit positional then named args in original order
  for (let i = 0; i < posArgs.length; i++) out.push(unchecked(posArgs[i]));
  for (let i = 0; i < namedVals.length; i++) out.push(unchecked(namedVals[i]));
}

export function ec_exprReferencesEarlierParam(self: WasmExprVisitor, exprId: u32, paramNames: Array<u32>, limit: i32, depth: i32): boolean {
  if (exprId == 0xffffffff || exprId >= self.dae.exprCount || depth > 12) return false;
  let k = self.dae.getExprKind(exprId);
  if (k == (ExprKind.Name as i32)) {
    let nameId = self.dae.getExprData1(exprId);
    let pool = self.dae.getStringPool();
    let off = pool.stringOffsets.get(nameId);
    let len = pool.stringLengths.get(nameId);
    let sepIdx: i32 = -1;
    for (let ci: u32 = 0; ci < len; ci++) {
      let ch = pool.charBuffer.get(off + ci);
      if (ch == 46 || ch == 91) { // '.' or '['
        sepIdx = ci as i32;
        break;
      }
    }
    let rootId: u32 = sepIdx > 0 ? pool.internChunk(off, sepIdx) : 0;
    for (let j = 0; j < limit; j++) {
      let pName = unchecked(paramNames[j]);
      if (nameId == pName || (rootId != 0 && rootId == pName)) return true;
    }
    return false;
  }
  if (k == (ExprKind.Unary as i32)) {
    return self.exprReferencesEarlierParam(self.dae.getExprLeft(exprId), paramNames, limit, depth + 1);
  }
  if (k == (ExprKind.Binary as i32)) {
    return (
      self.exprReferencesEarlierParam(self.dae.getExprLeft(exprId), paramNames, limit, depth + 1) ||
      self.exprReferencesEarlierParam(self.dae.getExprRight(exprId), paramNames, limit, depth + 1)
    );
  }
  if (k == (ExprKind.Subscript as i32)) {
    if (self.exprReferencesEarlierParam(self.dae.getExprData1(exprId), paramNames, limit, depth + 1)) return true;
    let subCnt = self.dae.getExprRight(exprId);
    for (let s: u32 = 0; s < subCnt; s++) {
      let subExpr = s == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + s);
      if (self.exprReferencesEarlierParam(subExpr, paramNames, limit, depth + 1)) return true;
    }
    return false;
  }
  if (k == (ExprKind.Call as i32)) {
    let argCnt = self.dae.getExprRight(exprId);
    for (let a: u32 = 0; a < argCnt; a++) {
      if (self.exprReferencesEarlierParam(self.dae.getCallArgExprId(exprId, a), paramNames, limit, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  if (k == (ExprKind.IfElse as i32)) {
    return (
      self.exprReferencesEarlierParam(self.dae.getExprData1(exprId), paramNames, limit, depth + 1) ||
      self.exprReferencesEarlierParam(self.dae.getExprLeft(exprId), paramNames, limit, depth + 1) ||
      self.exprReferencesEarlierParam(self.dae.getExprRight(exprId), paramNames, limit, depth + 1)
    );
  }
  return false;
}

/**
 * Lowers a Modelica function call expression into the WASM DAE arena, performing
 * constant folding, reduction expansion, array vectorization, and structural builtin synthesis.
 *
 * Supported lowering passes:
 * 1. **Scalar Function Vectorization (MLS §12.4.6)**: Automatically broadcasts scalar math functions
 *    (`sin`, `cos`, `exp`, `sqrt`, `abs`, `div`, `mod`, `rem`, etc.) element-wise over `ExprKind.ArrayCtor` arguments.
 * 2. **Unary Reductions & Math Folding**: Expands `sum`, `product`, `min`, and `max` over array constructors
 *    (checking for empty dimensions) and folds unary math intrinsics on numeric literals.
 * 3. **Binary Math Folding & Type Coercion**: Folds `atan2`, `div`, `mod`, and `rem` on literal operands
 *    and inserts `castToReal` coercions for mixed Integer/Real operands.
 * 4. **Structural & Array Builtins**: Synthesizes arena `ArrayCtor` trees or integer literals for
 *    `size`, `ndims`, `zeros`, `ones`, `fill`, `identity`, `linspace`, `scalar`, `vector`, `matrix`,
 *    `cross`, `skew`, `cat`, `array`, and `noEvent`.
 *
 * @param fnNameId - Interned string ID of the function name in the DAE string pool.
 * @param argStart - Start index of the lowered argument `ExprId`s in `self.tempBuffer`.
 * @param argCount - Number of arguments passed to the function call.
 * @returns The lowered `ExprId` in `self.dae`, or `0xffffffff` if the call requires TypeScript fallback.
 */
export function ec_lowerFunctionCall(self: WasmExprVisitor, fnNameId: u32, argStart: u32, argCount: u32): u32 {
  let pool = self.dae.getStringPool();

  // --- 1. Automatic Vectorization of Scalar Builtins over Array Constructors (MLS §12.4.6) ---
  // If any argument is an `ArrayCtor` (or scalarizable array Name) and the function is an element-wise operator,
  // recursively invoke `lowerFunctionCall` for each element index `0 .. arrayLen - 1` and wrap the results.
  if (isOmcNewInst() && argCount == 1 && poolMatchesSimple(pool, fnNameId, "previous")) {
    let origA0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(origA0) == ExprKind.Name) {
      let resolvedArr = resolveVarToArrayCtor(self.dae, pool, origA0, self.tempBuffer);
      if (self.dae.getExprKind(resolvedArr) == ExprKind.ArrayCtor) {
        let n = self.dae.getExprData1(resolvedArr);
        if (n > 0 && self.dae.getExprKind(getArrayCtorElement(self.dae, resolvedArr, 0)) != ExprKind.ArrayCtor) {
          let i0Id = internStaticString(pool, "$i0");
          let i0Expr = self.dae.addExpression(ExprKind.Name, i0Id);
          let subExpr = self.dae.addExpression(ExprKind.Subscript, origA0, i0Expr, 1);
          let bodyExpr = self.dae.addExpression(ExprKind.Call, fnNameId, subExpr, 1);
          let oneExpr = self.dae.addIntLiteral(1);
          let stopExpr = self.dae.addIntLiteral(n as i32);
          let rangeExpr = self.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
          let arrKwId = internStaticString(pool, "array");
          let compId = self.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyExpr, 1);
          self.dae.addExpression(ExprKind.Tuple, i0Id, rangeExpr, 0);
          return compId;
        }
      }
    }
  }

  let isSampleVectorClock =
    isOmcNewInst() &&
    argCount == 2 &&
    poolMatchesSimple(pool, fnNameId, "sample") &&
    self.dae.getExprKind(self.tempBuffer.get(argStart)) == ExprKind.Name &&
    self.dae.getExprKind(self.tempBuffer.get(argStart + 1)) != ExprKind.ArrayCtor;

  let isPreInUserCall =
    isOmcNewInst() && self.inUserCallArg && poolMatchesSimple(pool, fnNameId, "pre");

  let isQualifiedFn = pool.hasDot(fnNameId) && pool.charBuffer.get(pool.getOffset(fnNameId)) != 46;
  let isVectorizableBuiltin =
    !isSampleVectorClock &&
    !isPreInUserCall &&
    !isQualifiedFn &&
    (poolMatchesSimple(pool, fnNameId, "sin") || poolMatchesSimple(pool, fnNameId, "cos") ||
    poolMatchesSimple(pool, fnNameId, "tan") || poolMatchesSimple(pool, fnNameId, "asin") ||
    poolMatchesSimple(pool, fnNameId, "acos") || poolMatchesSimple(pool, fnNameId, "atan") ||
    poolMatchesSimple(pool, fnNameId, "atan2") || poolMatchesSimple(pool, fnNameId, "sinh") ||
    poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
    poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
    poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "sqrt") ||
    poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
    poolMatchesSimple(pool, fnNameId, "floor") || poolMatchesSimple(pool, fnNameId, "ceil") ||
    poolMatchesSimple(pool, fnNameId, "div") || poolMatchesSimple(pool, fnNameId, "mod") ||
    poolMatchesSimple(pool, fnNameId, "rem") ||
    poolMatchesSimple(pool, fnNameId, "previous") || poolMatchesSimple(pool, fnNameId, "pre") ||
    poolMatchesSimple(pool, fnNameId, "hold") || poolMatchesSimple(pool, fnNameId, "noEvent") ||
    poolMatchesSimple(pool, fnNameId, "interval") || poolMatchesSimple(pool, fnNameId, "noClock") ||
    poolMatchesSimple(pool, fnNameId, "sample") ||
    poolMatchesSimple(pool, fnNameId, "shiftSample") ||
    poolMatchesSimple(pool, fnNameId, "backSample") ||
    poolMatchesSimple(pool, fnNameId, "homotopy") ||
    poolMatchesSimple(pool, fnNameId, "semiLinear"));
  if (isVectorizableBuiltin) {
    let hasArrayArg = false;
    let arrayLen: u32 = 0;
    for (let i: u32 = 0; i < argCount; i++) {
      let aid = self.tempBuffer.get(argStart + i);
      if (self.dae.getExprKind(aid) == ExprKind.Name) {
        let rAid = resolveVarToArrayCtor(self.dae, pool, aid, self.tempBuffer);
        if (rAid != aid) {
          aid = rAid;
          self.tempBuffer.set(argStart + i, aid);
        }
      }
      if (self.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
        hasArrayArg = true;
        let c = self.dae.getExprData1(aid);
        if (arrayLen == 0 || c == arrayLen) arrayLen = c;
      }
    }
    if (hasArrayArg && arrayLen == 0 && argCount == 1 && (
        poolMatchesSimple(pool, fnNameId, "previous") || poolMatchesSimple(pool, fnNameId, "pre") ||
        poolMatchesSimple(pool, fnNameId, "hold") || poolMatchesSimple(pool, fnNameId, "noEvent") ||
        poolMatchesSimple(pool, fnNameId, "interval") || poolMatchesSimple(pool, fnNameId, "noClock"))) {
      return self.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
    }
    if (hasArrayArg && arrayLen > 0) {
      if (isOmcNewInst() && self.flattenerPtr != 0 && changetype<ModelicaFlattener>(self.flattenerPtr).isOmcCompatibility && argCount == 1 && arrayLen > 1) {
        let flVec = changetype<ModelicaFlattener>(self.flattenerPtr);
        let a0Vec = self.tempBuffer.get(argStart);
        if (self.dae.getExprKind(a0Vec) == ExprKind.ArrayCtor && getArrayCtorCount(self.dae, a0Vec) == arrayLen) {
          let is1DNonArr = true;
          let allNumLit = true;
          for (let ei: u32 = 0; ei < arrayLen; ei++) {
            let ek = self.dae.getExprKind(getArrayCtorElement(self.dae, a0Vec, ei));
            if (ek == ExprKind.ArrayCtor) { is1DNonArr = false; break; }
            if (ek != ExprKind.RealLiteral && ek != ExprKind.IntLiteral && ek != ExprKind.BoolLiteral) {
              allNumLit = false;
            }
          }
          if (is1DNonArr && !allNumLit) {
            let iterIdx = flVec.vecIterCounter++;
            if (flVec.allowDeferredComprehension && !self.inUserCallArg) {
              let iterStr = "$i" + iterIdx.toString();
              let iterSymId = internStaticString(pool, iterStr);
              let iterExpr = self.dae.addExpression(ExprKind.Name, iterSymId);
              let subExpr = self.dae.addExpression(ExprKind.Subscript, a0Vec, iterExpr, 1);
              let bodyExpr = self.dae.addExpression(ExprKind.Call, fnNameId, subExpr, 1);
              let oneExpr = self.dae.addIntLiteral(1);
              let stopExpr = self.dae.addIntLiteral(arrayLen as i32);
              let rangeExpr = self.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
              let arrKwId = internStaticString(pool, "array");
              let compId = self.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyExpr, 1);
              self.dae.addExpression(ExprKind.Tuple, iterSymId, rangeExpr, 0);
              return compId;
            }
          }
        }
      }
      let vecStart = self.tempBuffer.length;
      for (let elemIdx: u32 = 0; elemIdx < arrayLen; elemIdx++) {
        let callArgStart = self.tempBuffer.length;
        for (let a: u32 = 0; a < argCount; a++) {
          let aid = self.tempBuffer.get(argStart + a);
          if (self.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
            self.tempBuffer.push(getArrayCtorElement(self.dae, aid, elemIdx));
          } else {
            self.tempBuffer.push(aid);
          }
        }
        let res = self.lowerFunctionCall(fnNameId, callArgStart, argCount);
        if (res == 0xffffffff) {
          res = self.dae.addExpression(
            ExprKind.Call,
            fnNameId,
            argCount > 0 ? self.tempBuffer.get(callArgStart) : 0xffffffff,
            argCount
          );
          for (let a: u32 = 1; a < argCount; a++) {
            self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(callArgStart + a), 0);
          }
        }
        self.tempBuffer.length = callArgStart;
        self.tempBuffer.push(res);
      }
      let vecCtorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, vecStart, arrayLen);
      self.tempBuffer.length = vecStart;
      return vecCtorId;
    }
  }

  // --- 1b. Enumeration conversion builtins (`Integer(E.x)` -> ordinal, `String(E.x)` -> `"x"`) ---
  if (poolMatchesSimple(pool, fnNameId, "Integer") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
      return self.dae.addIntLiteral(self.dae.getExprData1(a0) as i32);
    }
  }
  if (poolMatchesSimple(pool, fnNameId, "String") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
      let fullPathId = self.dae.getExprLeft(a0);
      if (fullPathId != 0 && fullPathId < pool.stringCount) {
        let storedLen = pool.getLength(fullPathId);
        let off = pool.getOffset(fullPathId);
        let dotIdx = findLastDotInStringPool(pool, fullPathId);
        let litStart = dotIdx >= 0 ? off + (dotIdx as u32) + 1 : off;
        let litLen = dotIdx >= 0 ? storedLen - (dotIdx as u32) - 1 : storedLen;
        if (litLen > 0) {
          let h = hashBytes64Chunked(pool.charBuffer, litStart, litLen);
          let existingId = pool.getStringMap().get(h);
          let litId: u32 = 0;
          if (existingId != 0 && chunkSliceEquals(pool, existingId, litStart, litLen)) {
            litId = existingId;
          } else {
            litId = pool.stringCount++;
            pool.stringOffsets.set(litId, litStart);
            pool.stringLengths.set(litId, litLen);
            pool.getStringMap().set(h, litId);
          }
          return self.dae.addExpression(ExprKind.StringLiteral, litId);
        }
      }
    }
  }
  if (poolMatchesSimple(pool, fnNameId, "Integer") && argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    if (self.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
      let ord = self.dae.getExprData1(a0) as i32;
      if (ord >= 1) return self.dae.addIntLiteral(ord);
    } else if (self.dae.getExprKind(a0) == ExprKind.Name && self.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      let a0NameId = self.dae.getExprData1(a0);
      let enumVal = fl.lookupEnumLiteral(a0NameId);
      if (enumVal != 0) {
        let ord = (enumVal >> 32) as i32;
        if (ord >= 1) return self.dae.addIntLiteral(ord);
      }
      if (pool.hasDot(a0NameId)) {
        let enumTypeId = pool.getParentPrefix(a0NameId);
        let targetLitId = getPathLastPart(pool, a0NameId);
        let enumLoc = fl.findClassLoc(fl.currentClassLoc, enumTypeId, pool);
        if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, enumTypeId, pool);
        if (!locIsNull(enumLoc)) {
          let enumListLoc = locFindDescendant(enumLoc, SyntaxType.ENUM_LIST);
          if (!locIsNull(enumListLoc)) {
            let stk = new Array<u64>();
            stk.push(enumListLoc);
            let curOrd: i32 = 0;
            while (stk.length > 0) {
              let cur = stk.pop();
              if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
                curOrd++;
                let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
                if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
                if (!locIsNull(idLoc) && locIntern(pool, idLoc) == targetLitId) {
                  return self.dae.addIntLiteral(curOrd);
                }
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
          }
        }
      }
    }
  }
  if (argCount == 1 && self.flattenerPtr != 0) {
    let a0 = self.tempBuffer.get(argStart);
    let ord = self.evalConstIntArg(a0);
    if (ord >= 1) {
      let fl = changetype<ModelicaFlattener>(self.flattenerPtr);
      let effectiveEnumNameId = fnNameId;
      if (self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let redeclId = ss.lookupRedeclare(fnNameId);
        if (redeclId == 0) redeclId = ss.lookupRedeclarePath(pool, fnNameId);
        if (redeclId != 0) effectiveEnumNameId = redeclId;
      }
      let enumLoc = fl.findClassLoc(fl.currentClassLoc, effectiveEnumNameId, pool);
      if (locIsNull(enumLoc)) enumLoc = fl.findClassLoc(fl.rootProgramLoc, effectiveEnumNameId, pool);
      if (!locIsNull(enumLoc)) {
        let enumListLoc = locFindDescendant(enumLoc, SyntaxType.ENUM_LIST);
        if (!locIsNull(enumListLoc)) {
          let stk = new Array<u64>();
          stk.push(enumListLoc);
          let curOrd: i32 = 0;
          let foundLitId: u32 = 0;
          while (stk.length > 0 && foundLitId == 0) {
            let cur = stk.pop();
            if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
              curOrd++;
              if (curOrd == ord) {
                let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
                if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
                if (!locIsNull(idLoc)) foundLitId = locIntern(pool, idLoc);
                break;
              }
              continue;
            }
            let sibs = new Array<u64>();
            let ch = locFirstChild(cur);
            while (!locIsNull(ch)) {
              sibs.push(ch);
              ch = locNextSibling(ch);
            }
            for (let si = sibs.length - 1; si >= 0; si--) stk.push(unchecked(sibs[si]));
          }
          if (foundLitId != 0) {
            let refId = pool.concatIds(effectiveEnumNameId, foundLitId);
            let enumVal = fl.lookupEnumLiteral(refId);
            let fullPathId = enumVal != 0 ? ((enumVal & 0xffffffff) as u32) : refId;
            return self.dae.addExpression(ExprKind.EnumLiteral, ord as u32, fullPathId);
          }
        }
      }
    }
  }

  // --- 2. Unary Array Reductions (`sum`, `product`, `min`, `max`) & Arity-1 Math Constant Folding ---
  // Expands reductions over symbolic/literal `ArrayCtor` leaves into binary addition/multiplication chains
  // or literal extrema, and folds elementary transcendental functions (`sin`, `cos`, `exp`, `log`, `sqrt`, etc.).
  if (argCount == 1) {
    let a0 = self.tempBuffer.get(argStart);
    let isSum = poolMatchesSimple(pool, fnNameId, "sum") || poolMatchesSimple(pool, fnNameId, ".sum");
    let isProd = poolMatchesSimple(pool, fnNameId, "product") || poolMatchesSimple(pool, fnNameId, ".product");
    let isMin = poolMatchesSimple(pool, fnNameId, "min") || poolMatchesSimple(pool, fnNameId, ".min");
    let isMax = poolMatchesSimple(pool, fnNameId, "max") || poolMatchesSimple(pool, fnNameId, ".max");
    if ((isSum || isProd || isMin || isMax) && self.dae.getExprKind(a0) == ExprKind.Name) {
      let nameId = self.resolveVarName(self.dae.getExprData1(a0));
      if (self.isArrayExplicitZero(nameId)) {
        if (isSum) return self.dae.addRealLiteral(0.0);
        if (isProd) return self.dae.addRealLiteral(1.0);
        return self.dae.addExpression(ExprKind.Call, fnNameId, a0, 1);
      }
      if (self.hasArrayShape(nameId)) {
        let nd = self.getArrayNDims(nameId);
        for (let d: u32 = 1; d <= nd; d++) {
          if (self.getArrayShapeDim(nameId, d) == 0) {
            if (isSum) return self.dae.addRealLiteral(0.0);
            if (isProd) return self.dae.addRealLiteral(1.0);
            return self.dae.addExpression(ExprKind.Call, fnNameId, a0, 1);
          }
        }
      }
      if (isSum || isProd) {
        a0 = resolveVarToArrayCtor(self.dae, pool, a0, self.tempBuffer);
      }
    }
    if (self.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
      if (isSum || isProd || isMin || isMax) {
        let leafStart = self.tempBuffer.length;
        collectAllArrayCtorLeaves(self.dae, a0, self.tempBuffer);
        let leafCount = self.tempBuffer.length - leafStart;
        if (leafCount == 0) {
          self.tempBuffer.length = leafStart;
          if (isSum) return self.dae.addRealLiteral(0.0);
          if (isProd) return self.dae.addRealLiteral(1.0);
          if (isMin || isMax) {
            let elemHint = self.dae.getExprLeft(a0);
            if (elemHint != 0xffffffff && elemHint < self.dae.exprCount &&
                self.dae.getExprKind(elemHint) == ExprKind.BoolLiteral) {
              return self.dae.addExpression(ExprKind.BoolLiteral, isMin ? 1 : 0);
            }
          }
          return 0xffffffff;
        }
        let acc = self.tempBuffer.get(leafStart);
        if (isSum) {
          for (let i: u32 = 1; i < leafCount; i++) {
            acc = self.lowerBinary(BinOp.Add as u16, acc, self.tempBuffer.get(leafStart + i));
          }
        } else if (isProd) {
          for (let i: u32 = 1; i < leafCount; i++) {
            acc = self.lowerBinary(BinOp.Mul as u16, acc, self.tempBuffer.get(leafStart + i));
          }
        } else if (isMin || isMax) {
          if (leafCount == 1) {
            self.tempBuffer.length = leafStart;
            return acc;
          }
          let kFirst = self.dae.getExprKind(acc);
          if (kFirst == ExprKind.BoolLiteral) {
            let allBool = true;
            let bAcc = self.dae.getExprData1(acc) != 0;
            for (let i: u32 = 1; i < leafCount; i++) {
              let elem = self.tempBuffer.get(leafStart + i);
              if (self.dae.getExprKind(elem) != ExprKind.BoolLiteral) {
                allBool = false;
                break;
              }
              let bElem = self.dae.getExprData1(elem) != 0;
              bAcc = isMin ? (bAcc && bElem) : (bAcc || bElem);
            }
            if (allBool) {
              self.tempBuffer.length = leafStart;
              return self.dae.addExpression(ExprKind.BoolLiteral, bAcc ? 1 : 0);
            }
          } else if (kFirst == ExprKind.EnumLiteral) {
            let allEnum = true;
            let bestOrd = self.dae.getExprData1(acc) as i32;
            for (let i: u32 = 1; i < leafCount; i++) {
              let elem = self.tempBuffer.get(leafStart + i);
              if (self.dae.getExprKind(elem) != ExprKind.EnumLiteral) {
                allEnum = false;
                break;
              }
              let ord = self.dae.getExprData1(elem) as i32;
              if (isMin ? (ord < bestOrd) : (ord > bestOrd)) {
                bestOrd = ord;
                acc = elem;
              }
            }
            if (allEnum) {
              self.tempBuffer.length = leafStart;
              return acc;
            }
          } else if (kFirst == ExprKind.RealLiteral || kFirst == ExprKind.IntLiteral) {
            let allNum = true;
            for (let i: u32 = 1; i < leafCount; i++) {
              let elem = self.tempBuffer.get(leafStart + i);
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
              } else {
                allNum = false;
                break;
              }
            }
            if (allNum) {
              self.tempBuffer.length = leafStart;
              return acc;
            }
          }
          // Fallback for symbolic elements (e.g. max({2*time, time}) -> max(2*time, time))
          acc = self.tempBuffer.get(leafStart);
          for (let i: u32 = 1; i < leafCount; i++) {
            let elem = self.tempBuffer.get(leafStart + i);
            acc = self.dae.addExpression(ExprKind.Call, fnNameId, acc, 2);
            self.dae.addExpression(ExprKind.Tuple, 0, elem, 0);
          }
        }
        self.tempBuffer.length = leafStart;
        return acc;
      }
    }

    let k0 = self.dae.getExprKind(a0);
    let isLit = (k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) && (isOmcNewInst() || !pool.hasDot(fnNameId));
    let v0: f64 = 0.0;
    if (k0 == ExprKind.RealLiteral) v0 = self.dae.getExprRealValue(a0);
    else if (k0 == ExprKind.IntLiteral) v0 = (self.dae.getExprData1(a0) as i32) as f64;

    if (poolMatchesSimple(pool, fnNameId, "sin")) {
      if (isLit) return self.dae.addRealLiteral(Math.sin(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "cos")) {
      if (isLit) return self.dae.addRealLiteral(Math.cos(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "tan")) {
      if (isLit) return self.dae.addRealLiteral(Math.tan(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "asin")) {
      if (isLit) return self.dae.addRealLiteral(Math.asin(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "acos")) {
      if (isLit) return self.dae.addRealLiteral(Math.acos(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "atan")) {
      if (isLit) return self.dae.addRealLiteral(Math.atan(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "sinh")) {
      // Defer sinh to JS Math.sinh in foldArenaConstants for exact glibc/V8 ULP parity (FuncBuiltinMath)
    } else if (poolMatchesSimple(pool, fnNameId, "cosh")) {
      if (isLit) return self.dae.addRealLiteral(Math.cosh(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "tanh")) {
      if (isLit) return self.dae.addRealLiteral(Math.tanh(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "exp")) {
      if (isLit) return self.dae.addRealLiteral(Math.exp(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "log")) {
      if (isLit) return self.dae.addRealLiteral(Math.log(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "log10")) {
      if (isLit) return self.dae.addRealLiteral(Math.log10(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "sqrt")) {
      if (isLit) return self.dae.addRealLiteral(Math.sqrt(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "abs")) {
      if (k0 == ExprKind.IntLiteral) {
        let iv = self.dae.getExprData1(a0) as i32;
        return self.dae.addIntLiteral(iv >= 0 ? iv : -iv);
      }
      if (k0 == ExprKind.RealLiteral) return self.dae.addRealLiteral(Math.abs(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "sign")) {
      if (k0 == ExprKind.IntLiteral) {
        let iv = self.dae.getExprData1(a0) as i32;
        return self.dae.addIntLiteral(iv > 0 ? 1 : (iv < 0 ? -1 : 0));
      }
      if (k0 == ExprKind.RealLiteral) return self.dae.addRealLiteral(v0 > 0.0 ? 1.0 : (v0 < 0.0 ? -1.0 : 0.0));
    } else if (poolMatchesSimple(pool, fnNameId, "floor")) {
      if (isLit) return self.dae.addRealLiteral(Math.floor(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "ceil")) {
      if (isLit) return self.dae.addRealLiteral(Math.ceil(v0));
    } else if (poolMatchesSimple(pool, fnNameId, "integer")) {
      if (isLit) return self.dae.addIntLiteral(Math.floor(v0) as i32);
    }
  }

  // --- 3. Arity-2 Math Constant Folding & Mixed Integer/Real Promotion ---
  // Evaluates `atan2`, `div`, `mod`, and `rem` when both arguments are constant literals,
  // or promotes the Integer operand to Real when paired with a Real expression.
  if (argCount == 2) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let k0 = self.dae.getExprKind(a0);
    let k1 = self.dae.getExprKind(a1);

    if (poolMatchesSimple(pool, fnNameId, "atan2")) {
      if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
          (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
        let v0 = k0 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a0) : ((self.dae.getExprData1(a0) as i32) as f64);
        let v1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a1) : ((self.dae.getExprData1(a1) as i32) as f64);
        return self.dae.addRealLiteral(Math.atan2(v0, v1));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "div")) {
      if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
        let v0 = self.dae.getExprData1(a0) as i32;
        let v1 = self.dae.getExprData1(a1) as i32;
        if (v1 != 0) return self.dae.addIntLiteral(v0 / v1);
      } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                 (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
        let r0 = k0 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a0) : ((self.dae.getExprData1(a0) as i32) as f64);
        let r1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a1) : ((self.dae.getExprData1(a1) as i32) as f64);
        if (r1 != 0.0) {
          let q = r0 / r1;
          return self.dae.addRealLiteral(q >= 0.0 ? Math.floor(q) : Math.ceil(q));
        }
      } else if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      } else if (!self.isRealExpr(a0) && self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart, self.castToReal(a0));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "mod")) {
      if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
        let v0 = self.dae.getExprData1(a0) as i32;
        let v1 = self.dae.getExprData1(a1) as i32;
        if (v1 != 0) {
          let q = Math.floor((v0 as f64) / (v1 as f64)) as i32;
          return self.dae.addIntLiteral(v0 - q * v1);
        }
      } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                 (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
        let r0 = k0 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a0) : ((self.dae.getExprData1(a0) as i32) as f64);
        let r1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a1) : ((self.dae.getExprData1(a1) as i32) as f64);
        if (r1 != 0.0) {
          let q = Math.floor(r0 / r1);
          return self.dae.addRealLiteral(r0 - q * r1);
        }
      } else if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      } else if (!self.isRealExpr(a0) && self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart, self.castToReal(a0));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "rem")) {
      if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
        let v0 = self.dae.getExprData1(a0) as i32;
        let v1 = self.dae.getExprData1(a1) as i32;
        if (v1 != 0) return self.dae.addIntLiteral(v0 % v1);
      } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                 (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
        let r0 = k0 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a0) : ((self.dae.getExprData1(a0) as i32) as f64);
        let r1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a1) : ((self.dae.getExprData1(a1) as i32) as f64);
        if (r1 != 0.0) {
          let q = r0 / r1;
          let tq = q >= 0.0 ? Math.floor(q) : Math.ceil(q);
          return self.dae.addRealLiteral(r0 - tq * r1);
        }
      } else if (isOmcNewInst() && self.inEquationContext && (self.isRealExpr(a0) || self.isRealExpr(a1))) {
        let ra0 = self.isRealExpr(a0) ? a0 : self.wrapRealCast(a0);
        let ra1 = self.isRealExpr(a1) ? a1 : self.wrapRealCast(a1);
        let divId = internStaticString(pool, "div");
        let divCall = self.dae.addExpression(ExprKind.Call, divId, ra0, 2);
        self.dae.addExpression(ExprKind.Tuple, 0, ra1, 0);
        let prod = self.dae.addBinaryExpr(BinOp.Mul as u16, divCall, ra1);
        return self.dae.addBinaryExpr(BinOp.Sub as u16, ra0, prod);
      } else if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      } else if (!self.isRealExpr(a0) && self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart, self.castToReal(a0));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "reinit")) {
      if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "min") || poolMatchesSimple(pool, fnNameId, "max")) {
      let isMin = poolMatchesSimple(pool, fnNameId, "min");
      if (k0 == ExprKind.BoolLiteral && k1 == ExprKind.BoolLiteral) {
        let b0 = self.dae.getExprData1(a0) != 0;
        let b1 = self.dae.getExprData1(a1) != 0;
        let res = isMin ? (b0 && b1) : (b0 || b1);
        return self.dae.addExpression(ExprKind.BoolLiteral, res ? 1 : 0);
      } else if (k0 == ExprKind.EnumLiteral && k1 == ExprKind.EnumLiteral) {
        let o0 = self.dae.getExprData1(a0) as i32;
        let o1 = self.dae.getExprData1(a1) as i32;
        return isMin ? (o0 <= o1 ? a0 : a1) : (o0 >= o1 ? a0 : a1);
      } else if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
        let i0 = self.dae.getExprData1(a0) as i32;
        let i1 = self.dae.getExprData1(a1) as i32;
        return self.dae.addIntLiteral(isMin ? (i0 < i1 ? i0 : i1) : (i0 > i1 ? i0 : i1));
      } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                 (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
        let r0 = k0 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a0) : ((self.dae.getExprData1(a0) as i32) as f64);
        let r1 = k1 == ExprKind.RealLiteral ? self.dae.getExprRealValue(a1) : ((self.dae.getExprData1(a1) as i32) as f64);
        return self.dae.addRealLiteral(isMin ? (r0 < r1 ? r0 : r1) : (r0 > r1 ? r0 : r1));
      } else if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      } else if (!self.isRealExpr(a0) && self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart, self.castToReal(a0));
      }
    } else if (poolMatchesSimple(pool, fnNameId, "homotopy")) {
      if (self.isRealExpr(a0) && !self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      } else if (!self.isRealExpr(a0) && self.isRealExpr(a1)) {
        self.tempBuffer.set(argStart, self.castToReal(a0));
      }
    }
  }
  if (argCount == 3 && poolMatchesSimple(pool, fnNameId, "semiLinear")) {
    let a0 = self.tempBuffer.get(argStart);
    let a1 = self.tempBuffer.get(argStart + 1);
    let a2 = self.tempBuffer.get(argStart + 2);
    if (self.isRealExpr(a0) || self.isRealExpr(a1) || self.isRealExpr(a2)) {
      if (!self.isRealExpr(a0)) self.tempBuffer.set(argStart, self.castToReal(a0));
      if (!self.isRealExpr(a1)) self.tempBuffer.set(argStart + 1, self.castToReal(a1));
      if (!self.isRealExpr(a2)) self.tempBuffer.set(argStart + 2, self.castToReal(a2));
    }
  }

  let arrBuiltinRes = ec_lowerArrayBuiltinCall(self, pool, fnNameId, argStart, argCount);
  if (arrBuiltinRes != 0xfffffffe) return arrBuiltinRes;

  // --- 4b. Vectorized user function call: fn({a, b, c}) -> {fn(a), fn(b), fn(c)} ---
  if (argCount >= 1 && self.flattenerPtr != 0) {
    let vecLen: u32 = 0;
    let vecValid = true;
    let hasVecArg = false;
    let resolvedStart = self.tempBuffer.length;
    for (let i: u32 = 0; i < argCount; i++) {
      let aid = self.tempBuffer.get(argStart + i);
      if (self.dae.getExprKind(aid) == ExprKind.Name) {
        let resolved = resolveVarToArrayCtor(self.dae, pool, aid, self.tempBuffer);
        if (resolved != aid) {
          let argNameId = self.dae.getExprData1(aid);
          let isArrCompField =
            pool.hasDot(argNameId) &&
            self.dae.lookupVariableByName(argNameId) == -1 &&
            self.dae.lookupVariableByName(concatArrayIndex1D(pool, argNameId, 1)) == -1 &&
            self.dae.lookupVariableByName(concatArrayIndex2D(pool, argNameId, 1, 1)) == -1 &&
            self.dae.lookupVariableByName(concatArrayIndex3D(pool, argNameId, 1, 1, 1)) == -1;
          let flPre = changetype<ModelicaFlattener>(self.flattenerPtr);
          if ((flPre.isOmcCompatibility && !isOmcNewInst()) || (isArrCompField && !(flPre.isOmcCompatibility && isOmcNewInst() && flPre.allowDeferredComprehension))) {
            self.tempBuffer.set(argStart + i, resolved);
          }
          aid = resolved;
        } else if (self.flattenerPtr != 0) {
          let flPre2 = changetype<ModelicaFlattener>(self.flattenerPtr);
          if (flPre2.allowDeferredComprehension && isOmcNewInst() && flPre2.isOmcCompatibility) {
            let aidDims = getExprDimensions(self.dae, aid, pool, self.flattenerPtr);
            let ad1 = (aidDims >> 32) as u32;
            let ad2 = (aidDims & 0xffffffff) as u32;
            if (ad1 > 1 && ad2 == 0) {
              hasVecArg = true;
              if (vecLen == 0) vecLen = ad1;
              else if (ad1 != vecLen) { vecValid = false; }
            }
          }
        }
      }
      self.tempBuffer.push(aid);
      if (self.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
        hasVecArg = true;
        let cnt = getArrayCtorCount(self.dae, aid);
        if (vecLen == 0) vecLen = cnt;
        else if (cnt != vecLen) { vecValid = false; }
      }
    }
    if (hasVecArg && vecValid && vecLen > 0 && vecLen <= 256) {
      let flattener = changetype<ModelicaFlattener>(self.flattenerPtr);
      let fnLoc = flattener.findClassLoc(flattener.currentClassLoc, fnNameId, pool);
      if (locIsNull(fnLoc)) fnLoc = flattener.findClassLoc(flattener.rootProgramLoc, fnNameId, pool);
      if (!locIsNull(fnLoc)) {
        // Verify function inputs & outputs are scalar (no ARRAY_SUBSCRIPTS on input/output clauses)
        let allScalarParams = true;
        let seenInput: u32 = 0;
        let seenOutput: u32 = 0;
        let comp = locFindDescendant(fnLoc, SyntaxType.COMPOSITION);
        if (locIsNull(comp)) comp = locFindDescendant(fnLoc, SyntaxType.ELEMENT_LIST);
        if (!locIsNull(comp)) {
          // Iterative DFS over COMPOSITION/ELEMENT_LIST using tempBuffer as stack
          let stkStart = self.tempBuffer.length;
          self.tempBuffer.push((comp & 0xffffffff) as u32);
          self.tempBuffer.push((comp >> 32) as u32);
          while (self.tempBuffer.length > stkStart) {
            let top = self.tempBuffer.length;
            let hi = self.tempBuffer.get(top - 1) as u64;
            let lo = self.tempBuffer.get(top - 2) as u64;
            self.tempBuffer.length = top - 2;
            let cur = lo | (hi << 32);
            let ch = locFirstChild(cur);
            while (!locIsNull(ch)) {
              let ct = locType(ch);
              if (ct == SyntaxType.COMPONENT_CLAUSE) {
                let isIn = !locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_INPUT)) || !locIsNull(locFindMatchingDescendant(ch, "input"));
                let isOut = !locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_OUTPUT)) || !locIsNull(locFindMatchingDescendant(ch, "output"));
                if (isIn || isOut) {
                  if (isIn) seenInput++;
                  if (isOut) seenOutput++;
                  if (!locIsNull(locFindDescendant(ch, SyntaxType.ARRAY_SUBSCRIPTS)) || !locIsNull(locFindMatchingDescendant(ch, "["))) {
                    allScalarParams = false;
                    break;
                  }
                  let tsLocVec = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
                  if (!locIsNull(tsLocVec) &&
                      !locMatches(tsLocVec, "Real") && !locMatches(tsLocVec, "Integer") &&
                      !locMatches(tsLocVec, "Boolean") && !locMatches(tsLocVec, "String")) {
                    let tsIdVec = locIntern(pool, tsLocVec);
                    let typeClsVec = flattener.findClassLoc(fnLoc, tsIdVec, pool);
                    if (locIsNull(typeClsVec)) typeClsVec = flattener.findClassLoc(flattener.rootProgramLoc, tsIdVec, pool);
                    if (!locIsNull(typeClsVec) && !locIsNull(flattener.findTypeArraySubscriptsLoc(typeClsVec, pool, 6))) {
                      allScalarParams = false;
                      break;
                    }
                  }
                }
              } else if (ct != SyntaxType.CLASS_DEFINITION && ct != SyntaxType.EQUATION_SECTION &&
                         ct != SyntaxType.ALGORITHM_SECTION && ct != SyntaxType.ANNOTATION_CLAUSE) {
                self.tempBuffer.push((ch & 0xffffffff) as u32);
                self.tempBuffer.push((ch >> 32) as u32);
              }
              ch = locNextSibling(ch);
            }
            if (!allScalarParams) break;
          }
          self.tempBuffer.length = stkStart;
        }
        if (allScalarParams && seenInput >= argCount && seenOutput == 1) {
          if (isOmcNewInst() && flattener.isOmcCompatibility && flattener.allowDeferredComprehension && vecLen > 1) {
            let allVecFromNames = true;
            for (let i: u32 = 0; i < argCount; i++) {
              let resArg = self.tempBuffer.get(resolvedStart + i);
              let origArg = self.tempBuffer.get(argStart + i);
              let isVecDimName =
                self.dae.getExprKind(origArg) == ExprKind.Name &&
                ((getExprDimensions(self.dae, origArg, pool, self.flattenerPtr) >> 32) as u32) == vecLen &&
                ((getExprDimensions(self.dae, origArg, pool, self.flattenerPtr) & 0xffffffff) as u32) == 0;
              if (self.dae.getExprKind(resArg) == ExprKind.ArrayCtor || isVecDimName) {
                if (self.dae.getExprKind(origArg) != ExprKind.Name) {
                  allVecFromNames = false;
                  break;
                }
              }
            }
            if (allVecFromNames) {
              let iterStr = "$i" + flattener.vecIterCounter.toString();
              flattener.vecIterCounter++;
              let iterSymId = internStaticString(pool, iterStr);
              let iterExpr = self.dae.addExpression(ExprKind.Name, iterSymId);
              let cArgStart = self.tempBuffer.length;
              for (let i: u32 = 0; i < argCount; i++) {
                let resArg = self.tempBuffer.get(resolvedStart + i);
                let origArg = self.tempBuffer.get(argStart + i);
                let isVecDimName =
                  self.dae.getExprKind(origArg) == ExprKind.Name &&
                  ((getExprDimensions(self.dae, origArg, pool, self.flattenerPtr) >> 32) as u32) == vecLen &&
                  ((getExprDimensions(self.dae, origArg, pool, self.flattenerPtr) & 0xffffffff) as u32) == 0;
                if (self.dae.getExprKind(resArg) == ExprKind.ArrayCtor || isVecDimName) {
                  self.tempBuffer.push(self.dae.addExpression(ExprKind.Subscript, origArg, iterExpr, 1));
                } else {
                  self.tempBuffer.push(origArg);
                }
              }
              let bodyCall = self.dae.addExpression(ExprKind.Call, fnNameId, self.tempBuffer.get(cArgStart), argCount);
              for (let i: u32 = 1; i < argCount; i++) {
                self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(cArgStart + i), 0);
              }
              self.tempBuffer.length = resolvedStart;
              let oneExpr = self.dae.addIntLiteral(1);
              let stopExpr = self.dae.addIntLiteral(vecLen as i32);
              let rangeExpr = self.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
              let arrKwId = internStaticString(pool, "array");
              let compId = self.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyCall, 1);
              self.dae.addExpression(ExprKind.Tuple, iterSymId, rangeExpr, 0);
              return compId;
            }
          }
          let resStart = self.tempBuffer.length;
          for (let k: u32 = 0; k < vecLen; k++) {
            let callArgStart = self.tempBuffer.length;
            for (let i: u32 = 0; i < argCount; i++) {
              let aid = self.tempBuffer.get(resolvedStart + i);
              if (self.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
                self.tempBuffer.push(getArrayCtorElement(self.dae, aid, k));
              } else {
                self.tempBuffer.push(aid);
              }
            }
            let elemCall = self.lowerFunctionCall(fnNameId, callArgStart, argCount);
            if (elemCall == 0xffffffff) {
              elemCall = self.dae.addExpression(ExprKind.Call, fnNameId, self.tempBuffer.get(callArgStart), argCount);
              for (let i: u32 = 1; i < argCount; i++) {
                self.dae.addExpression(ExprKind.Tuple, 0, self.tempBuffer.get(callArgStart + i), 0);
              }
            }
            self.tempBuffer.length = callArgStart;
            self.tempBuffer.push(elemCall);
          }
          let ctorId = addArrayCtorFromChunked(self.dae, self.tempBuffer, resStart, vecLen);
          self.tempBuffer.length = resolvedStart;
          return ctorId;
        }
      }
    }
    for (let ri: u32 = 0; ri < argCount; ri++) {
      let origAid = self.tempBuffer.get(argStart + ri);
      let resAid = self.tempBuffer.get(resolvedStart + ri);
      if (resAid != origAid && self.dae.getExprKind(origAid) == ExprKind.Name) {
        let argNameId = self.dae.getExprData1(origAid);
        let isArrCompField =
          pool.hasDot(argNameId) &&
          self.dae.lookupVariableByName(argNameId) == -1 &&
          self.dae.lookupVariableByName(concatArrayIndex1D(pool, argNameId, 1)) == -1 &&
          self.dae.lookupVariableByName(concatArrayIndex2D(pool, argNameId, 1, 1)) == -1 &&
          self.dae.lookupVariableByName(concatArrayIndex3D(pool, argNameId, 1, 1, 1)) == -1;
        if (isArrCompField) {
          self.tempBuffer.set(argStart + ri, resAid);
        }
      }
    }
    self.tempBuffer.length = resolvedStart;
  }

  // --- 5. Fallback Bailout ---
  // Functions not recognized or requiring full user-defined function inlining return `0xffffffff`.
  return 0xffffffff;
}
