// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  DaeBuilder,
  VarType,
  Variability,
  ExprKind,
  BinOp,
  UnaryOp,
  VarAttrKind,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  EXPR_LEFT,
  EXPR_RIGHT,
  VarAccessor,
  ExprAccessor,
} from "../dae";
import { atomicChunkAlloc } from "../arena";
import { ChunkedUint32Array, createChunkedUint32Array, createChunkedInt32Array } from "../array";
import { UnmanagedMap64, createMap64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { WasmBailReason, FLAG_VAR_FINAL, FLAG_VAR_EVALUATE } from "./constants";
import { isOmcNewInst, isActiveUtf16 } from "./state";
import {
  locMake,
  locPtr,
  locOffset,
  locIsNull,
  locType,
  locLen,
  locByteLen,
  locBytes,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locLastNonEmptyChild,
  locNextNonEmptySibling,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locParseInt,
  locParseReal,
  locHasDotOrExp,
  locChildCount,
  locNonEmptyChildCount,
  CstNodeView,
} from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  stripTrailingSubscriptsId,
  findDotInStringPool,
  findLastDotInStringPool,
  getPathLastPart,
  stripPathPrefix,
  internPoolSlice,
  hashBytes64Chunked,
  chunkSliceEquals,
} from "./strings";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  isRank2ArrayCtor,
  isRank1ArrayCtor,
  getArrayCtorRank,
  sliceAttrCallExpr,
  sliceAttrExpr1D,
  sliceAttrExpr2D,
  sliceAttrExpr3D,
  collectAllArrayCtorLeaves,
  addArrayCtorFromChunked,
  addArrayCtorFromStatic,
  expandColonToArrayCtor,
  resolveVarToArrayCtor,
  mapDerOverArrayCtor,
  evalNumberOfSymmetricBaseSystems,
  evalSymmetricOrientation,
  evalSymmetricOrientationMatrix,
  collectVectorElements,
  tryExpandPartialSubscript,
} from "./arrays";
import {
  findClassDefinitionLoc,
  findClassByPtr,
  findEnclosingClassDefinitionLoc,
  getClassNameIdLoc,
  findCompositionLoc,
  findComponentDeclInClass,
  findComponentSubscriptsInClass,
  findConstantDeclInClass,
  findConstantBindingLocInPackage,
  findFunctionOutputCompClause,
  findFunctionOutputCompDecl,
  isRecordClassLoc,
  isOperatorRecordClassLoc,
  isPackageClassLoc,
  isFunctionClassLoc,
  functionDeclHasArrayInput,
  getExprDimensions,
  findSubscriptedArrayForVar,
  findDirectNestedClassByName,
} from "./cst-lookup";
import { parseArrayDimensionsLoc, parseForIndexRange, countEnumLiterals } from "./dimensions";
import {
  locMatchesTrimmed,
  findBindingExpressionLoc,
  findClassModificationLoc,
  extractModAttrById,
  findExtendsNestedModValue,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";
import { et_isRealExpr, et_isRealArrayName, et_isConstIndexExpr, et_tryLowerSymbolicRef, et_symbolicRefBaseName, et_nameExistsAsVarOrArray, et_exprContainsDer, et_lookupVarIdxFlexible, et_tryResolveConstEnumExpr, et_collectSymbolicSubscripts, et_castToReal, et_isIntExpr, et_wrapRealCast, et_castToInt, et_tryEvalConstInt, et_evalConstIntArg, et_areExprsEqual, et_isComplexTypeIdInPool, et_inferComplexTypeId, et_wrapComplexFromReal } from "./expr-types";
import { eo_matrixPower, eo_matrixMul, eo_matrixVectorMul, eo_vectorMatrixMul, eo_vectorDotMul, eo_lowerBinary, eo_lowerUnary, eo_catArrays, eo_catRecursive } from "./expr-ops";
import { ec_collectFunctionArguments, ec_collectPosAndNamedArgs, ec_collectFunctionArgumentsWithDefaults, ec_exprReferencesEarlierParam, ec_lowerFunctionCall } from "./expr-calls";
import { ea_collectArrayElements, ea_collectRowElements, ea_collectMatrixRows, ea_findDirectForIndices, ea_lowerArrayComprehension, ea_lowerReduction, ea_collectTupleExprs } from "./expr-arrays";
import { ea_collectSubscripts, ea_appendComponentRefParts, ea_collectSubscriptLocs, ea_hasSliceSubscript, ea_findSliceSubscript, ea_extractBaseRefName, ea_evalIntSubscript, ea_collectIntSubscriptElements, ea_parseSubscriptIndices, ea_extractTrailingRefSuffix, ea_lowerArraySlice } from "./expr-slicing";

/**
 * In-WASM Abstract Syntax Tree Expression Visitor.
 *
 * Lowers green CST expression nodes directly into `DaeBuilder` arena expression IDs (`ExprId`),
 * performing constant folding, loop-index substitution, and hierarchical prefix qualification.
 */
@unmanaged
export class WasmExprVisitor {
  /** Linear memory pointer (`u32`) to the target `DaeBuilder` arena. */
  daePtr: u32;
  /** Interned string pool ID (`u32`) of the current component hierarchy prefix (`0` at top level). */
  prefixHash: u32;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64` mapping active `for`-loop variable string IDs to integer values. */
  loopVarsPtr: usize;
  /** Linear memory pointer (`u32`) to the active `ModificationEnvironment`. */
  envPtr: u32;
  /** Linear memory pointer (`u32`) to the active `ScopeStack`. */
  scopeStackPtr: u32;
  /** Linear memory pointer (`usize`) to a 4 KB scratch buffer for formatting qualified names. */
  tempBufferPtr: usize;
  /** Linear memory pointer (`usize`) to a secondary scratch buffer for intermediate string operations. */
  scratchBufferPtr: usize;
  /** Linear memory pointer (`u32`) to the parent `ModelicaFlattener` instance. */
  flattenerPtr: u32;
  /** Upper bound (`end`) of the current array dimension when evaluating subscript expressions (`:` / `end`). */
  currentDimEnd: i32;
  /** Packed 64-bit CST location of the 1st pending subscript expression during multi-dimensional component indexing. */
  subLoc1: u64;
  /** Packed 64-bit CST location of the 2nd pending subscript expression. */
  subLoc2: u64;
  /** Packed 64-bit CST location of the 3rd pending subscript expression. */
  subLoc3: u64;
  /** Algorithm-section mode: keep non-constant subscripts symbolic (`x[i]`) rather than constant-folding them to a scalar element name. */
  symbolicSubscripts: boolean;
  /** Equation/algorithm section context flag for guarded conditional folding under newInst. */
  inEquationContext: boolean;
  /** True while lowering arguments of a user/package function call (preserves symbolic `[:, k]` slices in newInst). */
  inUserCallArg: boolean;
  /** True while lowering connector references in `connect(a, b)` (never constant-fold constant connectors). */
  inConnectRef: boolean;
  /** Keep `a:b` / `a:s:b` as `Range` nodes instead of expanding them to array constructors (used for `for`-statement ranges, which OMC prints verbatim). */
  keepRanges: boolean;
  /** Internal traversal flag set when a bounded CST walk reaches `stopLoc`. */
  stopLocReached: bool;
  /** Recursion depth counter for `visitLoc` to prevent stack overflow on cyclic bindings. */
  visitDepth: u32;

  /** Returns the target `DaeBuilder` instance. */
  @inline get dae(): DaeBuilder {
    return changetype<DaeBuilder>(this.daePtr);
  }

  /** Returns the active `for`-loop variable binding map (`UnmanagedMap64`). */
  @inline get loopVars(): UnmanagedMap64 {
    return changetype<UnmanagedMap64>(this.loopVarsPtr);
  }

  @inline get tempBuffer(): ChunkedUint32Array {
    return changetype<ChunkedUint32Array>(this.tempBufferPtr);
  }

  @inline get scratchBuffer(): ChunkedUint32Array {
    return changetype<ChunkedUint32Array>(this.scratchBufferPtr);
  }

  @inline static create(dae: DaeBuilder, prefixHash: u32 = 0, envPtr: u32 = 0, scopeStackPtr: u32 = 0, flattenerPtr: u32 = 0): WasmExprVisitor {
    let ptr = atomicChunkAlloc(offsetof<WasmExprVisitor>());
    let obj = changetype<WasmExprVisitor>(ptr);
    obj.init(dae, prefixHash, envPtr, scopeStackPtr, flattenerPtr);
    return obj;
  }

  init(dae: DaeBuilder, prefixHash: u32 = 0, envPtr: u32 = 0, scopeStackPtr: u32 = 0, flattenerPtr: u32 = 0): void {
    this.daePtr = changetype<usize>(dae) as u32;
    this.prefixHash = prefixHash;
    this.loopVarsPtr = createMap64(64);
    this.envPtr = envPtr;
    this.scopeStackPtr = scopeStackPtr;
    this.tempBufferPtr = changetype<usize>(createChunkedUint32Array(64)) as u32;
    this.scratchBufferPtr = changetype<usize>(createChunkedUint32Array(64)) as u32;
    this.flattenerPtr = flattenerPtr;
    this.currentDimEnd = 0;
    this.subLoc1 = 0;
    this.subLoc2 = 0;
    this.subLoc3 = 0;
    this.symbolicSubscripts = false;
    this.inEquationContext = false;
    this.inUserCallArg = false;
    this.inConnectRef = false;
    this.keepRanges = false;
    this.stopLocReached = false;
    this.visitDepth = 0;
  }

  reset(dae: DaeBuilder, prefixHash: u32 = 0, envPtr: u32 = 0, scopeStackPtr: u32 = 0, flattenerPtr: u32 = 0): void {
    this.daePtr = changetype<usize>(dae) as u32;
    this.prefixHash = prefixHash;
    if (this.loopVarsPtr != 0) {
      changetype<UnmanagedMap64>(this.loopVarsPtr).clear();
    } else {
      this.loopVarsPtr = createMap64(64);
    }
    this.envPtr = envPtr;
    this.scopeStackPtr = scopeStackPtr;
    if (this.tempBufferPtr != 0) {
      changetype<ChunkedUint32Array>(this.tempBufferPtr).clear();
    } else {
      this.tempBufferPtr = changetype<usize>(createChunkedUint32Array(64)) as u32;
    }
    if (this.scratchBufferPtr != 0) {
      changetype<ChunkedUint32Array>(this.scratchBufferPtr).clear();
    } else {
      this.scratchBufferPtr = changetype<usize>(createChunkedUint32Array(64)) as u32;
    }
    this.flattenerPtr = flattenerPtr;
    this.currentDimEnd = 0;
    this.subLoc1 = 0;
    this.subLoc2 = 0;
    this.subLoc3 = 0;
    this.symbolicSubscripts = false;
    this.inEquationContext = false;
    this.inUserCallArg = false;
    this.inConnectRef = false;
    this.keepRanges = false;
    this.stopLocReached = false;
  }

  @inline resolveVarName(nameId: u32): u32 {
    if (this.flattenerPtr != 0) {
      return changetype<ModelicaFlattener>(this.flattenerPtr).resolveOuterToInner(this.dae.getStringPool(), nameId);
    }
    return nameId;
  }

  @inline getArrayShapeDim(nameId: u32, dim: u32): u32 {
    if (this.flattenerPtr != 0) {
      return changetype<ModelicaFlattener>(this.flattenerPtr).getArrayShapeDim(nameId, dim);
    }
    return 0;
  }

  @inline getArrayNDims(nameId: u32): u32 {
    if (this.flattenerPtr != 0) {
      return changetype<ModelicaFlattener>(this.flattenerPtr).getArrayNDims(nameId);
    }
    return 0;
  }

  @inline hasArrayShape(nameId: u32): boolean {
    if (this.flattenerPtr != 0) {
      return changetype<ModelicaFlattener>(this.flattenerPtr).hasArrayShape(nameId);
    }
    return false;
  }

  @inline isArrayExplicitZero(nameId: u32): boolean {
    if (this.flattenerPtr != 0) {
      return changetype<ModelicaFlattener>(this.flattenerPtr).isArrayExplicitZero(nameId);
    }
    return false;
  }

  setLoopVar(nameHash: u32, exprId: u32): void {
    this.loopVars.set(nameHash as u64, (exprId + 1) as u32);
  }

  getLoopVar(nameHash: u32): u32 {
    let v = this.loopVars.get(nameHash as u64);
    if (v != 0) return v - 1;
    return 0xffffffff;
  }

  removeLoopVar(nameHash: u32): void {
    this.loopVars.set(nameHash as u64, 0);
  }

  // ── Delegated Type Inference, Casting & Symbolic Ref Methods ──
  isRealExpr(exprId: u32, depth: i32 = 0): boolean { return et_isRealExpr(this, exprId, depth); }
  isRealArrayName(nameExprId: u32): boolean { return et_isRealArrayName(this, nameExprId); }
  isConstIndexExpr(exprId: u32): boolean { return et_isConstIndexExpr(this, exprId); }
  tryLowerSymbolicRef(refLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 { return et_tryLowerSymbolicRef(this, refLoc, subLoc, pool); }
  symbolicRefBaseName(nodeLoc: u64, targetSubLoc: u64, pool: ArenaStringPool, acc: u32): u32 { return et_symbolicRefBaseName(this, nodeLoc, targetSubLoc, pool, acc); }
  nameExistsAsVarOrArray(nameId: u32): boolean { return et_nameExistsAsVarOrArray(this, nameId); }
  exprContainsDer(eid: u32, depth: i32 = 0): boolean { return et_exprContainsDer(this, eid, depth); }
  lookupVarIdxFlexible(nameId: u32): i32 { return et_lookupVarIdxFlexible(this, nameId); }
  tryResolveConstEnumExpr(sid: u32): u32 { return et_tryResolveConstEnumExpr(this, sid); }
  collectSymbolicSubscripts(nodeLoc: u64, baseNameId: u32, subStart: u32): void { et_collectSymbolicSubscripts(this, nodeLoc, baseNameId, subStart); }
  castToReal(exprId: u32): u32 { return et_castToReal(this, exprId); }
  isIntExpr(exprId: u32): boolean { return et_isIntExpr(this, exprId); }
  wrapRealCast(exprId: u32): u32 { return et_wrapRealCast(this, exprId); }
  castToInt(exprId: u32): u32 { return et_castToInt(this, exprId); }
  tryEvalConstInt(exprId: u32, depth: i32 = 0): i64 { return et_tryEvalConstInt(this, exprId, depth); }
  evalConstIntArg(exprId: u32): i32 { return et_evalConstIntArg(this, exprId); }
  areExprsEqual(id1: u32, id2: u32): boolean { return et_areExprsEqual(this, id1, id2); }
  isComplexTypeIdInPool(typeId: u32): boolean { return et_isComplexTypeIdInPool(this, typeId); }
  inferComplexTypeId(exprId: u32, depth: i32 = 0): u32 { return et_inferComplexTypeId(this, exprId, depth); }
  wrapComplexFromReal(exprId: u32): u32 { return et_wrapComplexFromReal(this, exprId); }


  // ── Delegated Binary, Unary & Matrix Operation Methods ──
  matrixPower(left: u32, powVal: i64): u32 { return eo_matrixPower(this, left, powVal); }
  matrixMul(left: u32, right: u32): u32 { return eo_matrixMul(this, left, right); }
  matrixVectorMul(left: u32, right: u32): u32 { return eo_matrixVectorMul(this, left, right); }
  vectorMatrixMul(left: u32, right: u32): u32 { return eo_vectorMatrixMul(this, left, right); }
  vectorDotMul(left: u32, right: u32): u32 { return eo_vectorDotMul(this, left, right); }
  lowerBinary(op: u16, left: u32, right: u32): u32 { return eo_lowerBinary(this, op, left, right); }
  lowerUnary(op: u16, operand: u32): u32 { return eo_lowerUnary(this, op, operand); }
  catArrays(catDim: u32, argsStart: u32, numArrs: u32): u32 { return eo_catArrays(this, catDim, argsStart, numArrs); }
  catRecursive(dim: u32, arrsStart: u32, numArrs: u32): u32 { return eo_catRecursive(this, dim, arrsStart, numArrs); }


  // ── Delegated Array, Comprehension, Reduction & Slicing Methods ──
  collectArrayElements(argLoc: u64, out: ChunkedUint32Array): void { ea_collectArrayElements(this, argLoc, out); }
  collectRowElements(rowLoc: u64, out: ChunkedUint32Array): void { ea_collectRowElements(this, rowLoc, out); }
  collectMatrixRows(matLoc: u64, rowOut: ChunkedUint32Array): void { ea_collectMatrixRows(this, matLoc, rowOut); }
  findDirectForIndices(nodeLoc: u64, isRoot: boolean = true): u64 { return ea_findDirectForIndices(this, nodeLoc, isRoot); }
  lowerArrayComprehension(loc: u64, forInd: u64): u32 { return ea_lowerArrayComprehension(this, loc, forInd); }
  lowerReduction(fnNameId: u32, callArgsLoc: u64, forInd: u64): u32 { return ea_lowerReduction(this, fnNameId, callArgsLoc, forInd); }
  collectSubscripts(nodeLoc: u64, baseNameId: u32 = 0, subStart: u32 = 0): void { ea_collectSubscripts(this, nodeLoc, baseNameId, subStart); }
  appendComponentRefParts(nodeLoc: u64, pool: ArenaStringPool, currentNameId: u32, stopLoc: u64 = 0): u32 { return ea_appendComponentRefParts(this, nodeLoc, pool, currentNameId, stopLoc); }
  collectSubscriptLocs(nodeLoc: u64): void { ea_collectSubscriptLocs(this, nodeLoc); }
  hasSliceSubscript(subLoc: u64): bool { return ea_hasSliceSubscript(this, subLoc); }
  findSliceSubscript(loc: u64): u64 { return ea_findSliceSubscript(this, loc); }
  extractBaseRefName(compRefLoc: u64, targetSubLoc: u64, pool: ArenaStringPool): u32 { return ea_extractBaseRefName(this, compRefLoc, targetSubLoc, pool); }
  evalIntSubscript(nodeLoc: u64, dSize: u32, allowZero: boolean = false): i32 { return ea_evalIntSubscript(this, nodeLoc, dSize, allowZero); }
  collectIntSubscriptElements(argLoc: u64, out: ChunkedUint32Array, dSize: u32): void { ea_collectIntSubscriptElements(this, argLoc, out, dSize); }
  parseSubscriptIndices(subLoc: u64, outBuffer: ChunkedUint32Array, dSize: u32): bool { return ea_parseSubscriptIndices(this, subLoc, outBuffer, dSize); }
  extractTrailingRefSuffix(nodeLoc: u64, subEnd: u32, pool: ArenaStringPool): u32 { return ea_extractTrailingRefSuffix(this, nodeLoc, subEnd, pool); }
  lowerArraySlice(compRefLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 { return ea_lowerArraySlice(this, compRefLoc, subLoc, pool); }
  collectTupleExprs(loc: u64, out: ChunkedUint32Array): boolean { return ea_collectTupleExprs(this, loc, out); }


  // ── Delegated Function Call & Argument Collection Methods ──
  collectFunctionArguments(argLoc: u64, out: ChunkedUint32Array): void { ec_collectFunctionArguments(this, argLoc, out); }
  collectPosAndNamedArgs(argLoc: u64, posArgs: Array<u32>, namedKeys: Array<u32>, namedVals: Array<u32>, pool: ArenaStringPool): void { ec_collectPosAndNamedArgs(this, argLoc, posArgs, namedKeys, namedVals, pool); }
  collectFunctionArgumentsWithDefaults(fnNameId: u32, callArgsLoc: u64, out: ChunkedUint32Array): void { ec_collectFunctionArgumentsWithDefaults(this, fnNameId, callArgsLoc, out); }
  exprReferencesEarlierParam(exprId: u32, paramNames: Array<u32>, limit: i32, depth: i32): boolean { return ec_exprReferencesEarlierParam(this, exprId, paramNames, limit, depth); }
  lowerFunctionCall(fnNameId: u32, argStart: u32, argCount: u32): u32 { return ec_lowerFunctionCall(this, fnNameId, argStart, argCount); }


  private collectElseIfBranches(nodeLoc: u64): void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (locMatches(ch, "elseif")) {
          let condNode = locNextNonEmptySibling(ch);
          let thenTok = !locIsNull(condNode) ? locNextNonEmptySibling(condNode) : 0;
          let thenNode = !locIsNull(thenTok) ? locNextNonEmptySibling(thenTok) : 0;
          if (!locIsNull(condNode) && !locIsNull(thenNode)) {
            this.tempBuffer.push(this.visitLoc(condNode));
            this.tempBuffer.push(this.visitLoc(thenNode));
            ch = locNextSibling(thenNode);
            continue;
          }
        } else if (locChildCount(ch) > 0) {
          this.collectElseIfBranches(ch);
        }
      }
      ch = locNextSibling(ch);
    }
  }


  visitLoc(loc: u64): u32 {
    if (locIsNull(loc)) return 0xffffffff;
    if (this.visitDepth > 64) return 0xffffffff;
    this.visitDepth++;
    let res = this.visitLocInner(loc);
    this.visitDepth--;
    return res;
  }

  private visitLocInner(loc: u64): u32 {

    // 1. Unwrap single-child wrapper nodes, ignoring zero-length epsilon nodes
    while (true) {
      let t = locType(loc);
      if (t == SyntaxType.IDENTIFIER || t == SyntaxType.TOKEN_IDENTIFIER_ALT ||
          t == SyntaxType.NAME || t == SyntaxType.COMPONENT_REFERENCE ||
          t == SyntaxType.UNSIGNED_INTEGER || t == SyntaxType.TOKEN_UNSIGNED_INT_ALT ||
          t == SyntaxType.UNSIGNED_REAL || t == SyntaxType.STRING_LITERAL ||
          t == SyntaxType.TRUE || t == SyntaxType.FALSE || t == SyntaxType.TIME ||
          t == SyntaxType.OUTPUT_EXPRESSION_LIST ||
          (locType(loc) as u32) == 23 || locMatches(loc, "end")) {
        break;
      }
      let nonZeroCount: u32 = 0;
      let onlyChild: u64 = 0;
      let ch = locFirstChild(loc);
      while (!locIsNull(ch)) {
        if (locLen(ch) > 0) {
          nonZeroCount++;
          onlyChild = ch;
        }
        ch = locNextSibling(ch);
      }
      if (nonZeroCount == 1) {
        loc = onlyChild;
      } else {
        break;
      }
    }

    let t = locType(loc);

    // 2. Standalone colon
    if (locMatches(loc, ":")) {
      return this.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff);
    }

    // 3. Array & Matrix Constructors
    let firstCh = locFirstNonEmptyChild(loc);
    let lastCh = locLastNonEmptyChild(loc);
    if (!locIsNull(firstCh) && !locIsNull(lastCh)) {
      if (locMatches(firstCh, "{") && locMatches(lastCh, "}")) {
        let forInd = this.findDirectForIndices(loc, true);
        if (!locIsNull(forInd)) {
          return this.lowerArrayComprehension(loc, forInd);
        }
        let arrStart = this.tempBuffer.length;
        this.collectArrayElements(loc, this.tempBuffer);
        let arrCount = this.tempBuffer.length - arrStart;
        let hasReal = false;
        for (let i: u32 = 0; i < arrCount; i++) {
          if (this.isRealExpr(this.tempBuffer.get(arrStart + i))) {
            hasReal = true;
            break;
          }
        }
        if (hasReal) {
          for (let i: u32 = 0; i < arrCount; i++) {
            let eid = this.tempBuffer.get(arrStart + i);
            if (!this.isRealExpr(eid)) {
              this.tempBuffer.set(arrStart + i, this.castToReal(eid));
            }
          }
        }
        let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, arrStart, arrCount);
        this.tempBuffer.length = arrStart;
        return ctorId;
      }

      if (locMatches(firstCh, "[") && locMatches(lastCh, "]") && (locType(loc) as u32) != (SyntaxType.ARRAY_SUBSCRIPTS as u32)) {
        let hasSemicolon = false;
        let c = locFirstChild(loc);
        while (!locIsNull(c)) {
          if (locMatches(c, ";")) { hasSemicolon = true; break; }
          c = locNextSibling(c);
        }
        let matStart = this.tempBuffer.length;
        this.collectMatrixRows(loc, this.tempBuffer);
        let rowCount = this.tempBuffer.length - matStart;
        let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, rowCount);
        this.tempBuffer.length = matStart;
        return matCtorId;
      }
    }

    // 4. Parenthesized expression & Tuple (e1, e2, ...)
    let nonZeroCount = locNonEmptyChildCount(loc);
    if (nonZeroCount == 3 && !locIsNull(firstCh) && !locIsNull(lastCh) &&
        locMatches(firstCh, "(") && locMatches(lastCh, ")")) {
      let middle = locNextNonEmptySibling(firstCh);
      if (!locIsNull(middle) && middle != lastCh) {
        return this.visitLoc(middle);
      }
    }
    if (nonZeroCount == 2 && !locIsNull(firstCh) && !locIsNull(lastCh) &&
        locType(lastCh) == SyntaxType.ARRAY_SUBSCRIPTS &&
        locType(firstCh) != SyntaxType.COMPONENT_REFERENCE &&
        locType(firstCh) != SyntaxType.IDENTIFIER &&
        locType(firstCh) != SyntaxType.TOKEN_IDENTIFIER_ALT) {
      let baseExpr = this.visitLoc(firstCh);
      if (baseExpr != 0xffffffff) {
        if (this.dae.getExprKind(baseExpr) == ExprKind.ArrayCtor) {
          let subStart = this.tempBuffer.length;
          this.collectSubscripts(lastCh, 0);
          let subCount = this.tempBuffer.length - subStart;
          let cur = baseExpr;
          let okSub = subCount > 0;
          for (let si: u32 = 0; si < subCount; si++) {
            let sv = this.tempBuffer.get(subStart + si) as i32;
            if (sv >= 1 && this.dae.getExprKind(cur) == ExprKind.ArrayCtor && (sv as u32) <= getArrayCtorCount(this.dae, cur)) {
              cur = getArrayCtorElement(this.dae, cur, (sv - 1) as u32);
            } else {
              okSub = false;
              break;
            }
          }
          this.tempBuffer.length = subStart;
          if (okSub) return cur;
        }
        let dynSub = locFindDescendant(lastCh, SyntaxType.SUBSCRIPT);
        if (!locIsNull(dynSub)) {
          let subExprId = this.visitLoc(dynSub);
          if (subExprId != 0xffffffff) {
            return this.dae.addExpression(ExprKind.Subscript, 0, baseExpr, subExprId);
          }
        }
      }
    }
    if (nonZeroCount == 4 && !locIsNull(firstCh) && !locIsNull(lastCh) && locMatches(firstCh, "(")) {
      let arrSubLoc: u64 = locType(lastCh) == SyntaxType.ARRAY_SUBSCRIPTS
        ? lastCh
        : locFindDescendant(lastCh, SyntaxType.ARRAY_SUBSCRIPTS);
      let middle = locNextNonEmptySibling(firstCh);
      let closeP = !locIsNull(middle) ? locNextNonEmptySibling(middle) : 0;
      if (!locIsNull(arrSubLoc) && !locIsNull(middle) && !locIsNull(closeP) && locMatches(closeP, ")")) {
        let baseExpr = this.visitLoc(middle);
        if (baseExpr != 0xffffffff) {
          if (this.dae.getExprKind(baseExpr) == ExprKind.ArrayCtor) {
            let subStart = this.tempBuffer.length;
            this.collectSubscripts(arrSubLoc, 0);
            let subCount = this.tempBuffer.length - subStart;
            let cur = baseExpr;
            let okSub = subCount > 0;
            for (let si: u32 = 0; si < subCount; si++) {
              let sv = this.tempBuffer.get(subStart + si) as i32;
              if (sv >= 1 && this.dae.getExprKind(cur) == ExprKind.ArrayCtor && (sv as u32) <= getArrayCtorCount(this.dae, cur)) {
                cur = getArrayCtorElement(this.dae, cur, (sv - 1) as u32);
              } else {
                okSub = false;
                break;
              }
            }
            this.tempBuffer.length = subStart;
            if (okSub) return cur;
          }
          let dynSub = locFindDescendant(arrSubLoc, SyntaxType.SUBSCRIPT);
          if (!locIsNull(dynSub)) {
            let subExprId = this.visitLoc(dynSub);
            if (subExprId != 0xffffffff) {
              return this.dae.addExpression(ExprKind.Subscript, 0, baseExpr, subExprId);
            }
          }
        }
      }
    }
    if (t == SyntaxType.OUTPUT_EXPRESSION_LIST ||
        (nonZeroCount > 3 && !locIsNull(firstCh) && !locIsNull(lastCh) &&
         locMatches(firstCh, "(") && locMatches(lastCh, ")"))) {
      let tupStart = this.tempBuffer.length;
      let okTup = this.collectTupleExprs(loc, this.tempBuffer);
      let tupCount = this.tempBuffer.length - tupStart;
      if (okTup && tupCount == 1) {
        let single = this.tempBuffer.get(tupStart);
        this.tempBuffer.length = tupStart;
        return single;
      }
      if (okTup && tupCount > 1) {
        let tupId = this.dae.addExpression(ExprKind.Tuple, tupCount, this.tempBuffer.get(tupStart), 0xffffffff);
        for (let i: u32 = 1; i < tupCount; i++) {
          this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(tupStart + i), 0);
        }
        this.tempBuffer.length = tupStart;
        return tupId;
      }
      this.tempBuffer.length = tupStart;
    }

    // 5. If-Else expression: if cond then e1 [elseif cond2 then e2 ...] else e_last
    if (!locIsNull(firstCh) && (locMatches(firstCh, "if") || (locType(firstCh) as u32) == (SyntaxType.TOKEN_IF as u32))) {
      let branchStart = this.tempBuffer.length;
      let elseExprId: u32 = 0xffffffff;
      let stk = new Array<u64>();
      stk.push(loc);
      while (stk.length > 0) {
        let curParent = stk.pop();
        let curr = locFirstChild(curParent);
        while (!locIsNull(curr)) {
          if (locLen(curr) > 0) {
            if (locMatches(curr, "if") || locMatches(curr, "elseif")) {
              let condNode = locNextNonEmptySibling(curr);
              if (!locIsNull(condNode)) {
                let thenTok = locNextNonEmptySibling(condNode);
                if (!locIsNull(thenTok)) {
                  let thenNode = locNextNonEmptySibling(thenTok);
                  if (!locIsNull(thenNode)) {
                    let condId = this.visitLoc(condNode);
                    let thenId = this.visitLoc(thenNode);
                    this.tempBuffer.push(condId);
                    this.tempBuffer.push(thenId);
                    curr = locNextSibling(thenNode);
                    continue;
                  }
                }
              }
            } else if (locMatches(curr, "else")) {
              let elseNode = locNextNonEmptySibling(curr);
              if (!locIsNull(elseNode)) {
                elseExprId = this.visitLoc(elseNode);
              }
              break;
            } else if (locType(curr) != SyntaxType.EXPRESSION && locChildCount(curr) > 0) {
              // Descend into grammar repeat/list wrappers containing `elseif ... then ...` clauses
              let inner = locFirstChild(curr);
              let hasElseIf = false;
              while (!locIsNull(inner)) {
                if (locMatches(inner, "elseif") || !locIsNull(locFindMatchingDescendant(inner, "elseif"))) {
                  hasElseIf = true;
                  break;
                }
                inner = locNextSibling(inner);
              }
              if (hasElseIf) {
                this.collectElseIfBranches(curr);
              }
            }
          }
          curr = locNextSibling(curr);
        }
      }
      let branchCount = (this.tempBuffer.length - branchStart) / 2;
      let currElseId = elseExprId;
      for (let b: i32 = (branchCount as i32) - 1; b >= 0; b--) {
        let condId = this.tempBuffer.get(branchStart + (b as u32) * 2);
        let thenId = this.tempBuffer.get(branchStart + (b as u32) * 2 + 1);
        let isEvaluated = false;
        if (this.dae.getExprKind(condId) == ExprKind.BoolLiteral) {
          let condVal = this.dae.getExprData1(condId);
          if (condVal != 0) {
            currElseId = thenId;
          }
          isEvaluated = true;
        } else if (this.flattenerPtr != 0) {
          let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
          let pool = this.dae.getStringPool();
          let thenArr = this.dae.getExprKind(thenId) == ExprKind.ArrayCtor;
          let elseArr = this.dae.getExprKind(currElseId) == ExprKind.ArrayCtor;
          let dThen = getExprDimensions(this.dae, thenId, pool, this.flattenerPtr);
          let dElse = getExprDimensions(this.dae, currElseId, pool, this.flattenerPtr);
          let hasShapeDiff = thenArr != elseArr || dThen != dElse;
          let noMutable = !hasShapeDiff && !(this.inEquationContext && (this.exprContainsDer(thenId) || this.exprContainsDer(currElseId)));
          let st = flattener.evalCondExpr(condId, 0, false, false, noMutable);
          if (st == 1 || st == 0) flattener.evalCondExpr(condId, 0, true, false, noMutable);
          if (st == 1) {
            currElseId = thenId;
            isEvaluated = true;
          } else if (st == 0) {
            isEvaluated = true;
          }
        }
        if (isEvaluated) continue;
        if (this.isRealExpr(thenId) && !this.isRealExpr(currElseId)) {
          currElseId = this.wrapRealCast(currElseId);
        } else if (!this.isRealExpr(thenId) && this.isRealExpr(currElseId)) {
          thenId = this.wrapRealCast(thenId);
        }
        currElseId = this.dae.addIfElse(condId, thenId, currElseId);
      }
      this.tempBuffer.length = branchStart;
      return currElseId;
    }

    // 5b. Builtin initial() and terminal() (parsed as keyword + "(" + ")" without FUNCTION_CALL_ARGS)
    if (
      !locIsNull(firstCh) &&
      !locIsNull(lastCh) &&
      locMatches(lastCh, ")") &&
      (locMatches(firstCh, "initial") || locMatches(firstCh, "terminal"))
    ) {
      let pool = this.dae.getStringPool();
      let fnNameId = locIntern(pool, firstCh);
      return this.dae.addExpression(ExprKind.Call, fnNameId, 0xffffffff, 0);
    }

    // 6. Function calls (when FUNCTION_CALL_ARGS is present)
    let callArgsLoc = locFindChild(loc, SyntaxType.FUNCTION_CALL_ARGS);
    if (!locIsNull(callArgsLoc)) {
      if (locIsNull(firstCh) || (locType(firstCh) != SyntaxType.DER && !locMatches(firstCh, "der"))) {
        let compRef = locFindChild(loc, SyntaxType.COMPONENT_REFERENCE);
        if (locIsNull(compRef)) compRef = locFirstNonEmptyChild(loc);
        let pool = this.dae.getStringPool();
        let fnNameId = locIntern(pool, compRef);
        if (this.flattenerPtr != 0) {
          let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
          let aliasedFn = fl.resolveImportAlias(fl.currentClassLoc, fnNameId, pool);
          if (aliasedFn != 0) fnNameId = aliasedFn;
          if (pool.hasDot(fnNameId)) {
            let pkgPrefix = pool.getParentPrefix(fnNameId);
            if (isOmcNewInst()) {
              let walkLoc = fl.currentClassLoc;
              while (!locIsNull(walkLoc)) {
                let wComp = findCompositionLoc(walkLoc);
                if (!locIsNull(wComp)) {
                  let localPkg = findDirectNestedClassByName(wComp, pkgPrefix, 0, pool, 24);
                  if (!locIsNull(localPkg)) {
                    let walkCanon = fl.getCanonicalClassName(walkLoc, pool);
                    if (walkCanon != 0) {
                      fnNameId = pool.concatIds(walkCanon, fnNameId);
                      pkgPrefix = 0;
                    }
                    break;
                  }
                }
                walkLoc = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, walkLoc);
              }
            }
            if (pkgPrefix != 0) {
              let pkgLoc = fl.findClassLoc(fl.currentClassLoc, pkgPrefix, pool);
              if (locIsNull(pkgLoc)) {
                let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
                if (!locIsNull(fnLoc)) {
                  let canonId = fl.getCanonicalClassName(fnLoc, pool);
                  if (canonId != 0) fnNameId = canonId;
                }
              } else {
                let pkgCanon = fl.getCanonicalClassName(pkgLoc, pool);
                if (pkgCanon != 0 && pkgCanon != pkgPrefix) {
                  let tailId = getPathLastPart(pool, fnNameId);
                  fnNameId = pool.concatIds(pkgCanon, tailId);
                }
              }
            }
          } else if (
            !poolMatchesSimple(pool, fnNameId, "sin") && !poolMatchesSimple(pool, fnNameId, "cos") &&
            !poolMatchesSimple(pool, fnNameId, "tan") && !poolMatchesSimple(pool, fnNameId, "asin") &&
            !poolMatchesSimple(pool, fnNameId, "acos") && !poolMatchesSimple(pool, fnNameId, "atan") &&
            !poolMatchesSimple(pool, fnNameId, "atan2") && !poolMatchesSimple(pool, fnNameId, "sinh") &&
            !poolMatchesSimple(pool, fnNameId, "cosh") && !poolMatchesSimple(pool, fnNameId, "tanh") &&
            !poolMatchesSimple(pool, fnNameId, "exp") && !poolMatchesSimple(pool, fnNameId, "log") &&
            !poolMatchesSimple(pool, fnNameId, "log10") && !poolMatchesSimple(pool, fnNameId, "sqrt") &&
            !poolMatchesSimple(pool, fnNameId, "abs") && !poolMatchesSimple(pool, fnNameId, "sign") &&
            !poolMatchesSimple(pool, fnNameId, "floor") && !poolMatchesSimple(pool, fnNameId, "ceil") &&
            !poolMatchesSimple(pool, fnNameId, "div") && !poolMatchesSimple(pool, fnNameId, "mod") &&
            !poolMatchesSimple(pool, fnNameId, "rem") && !poolMatchesSimple(pool, fnNameId, "min") &&
            !poolMatchesSimple(pool, fnNameId, "max") && !poolMatchesSimple(pool, fnNameId, "sum") &&
            !poolMatchesSimple(pool, fnNameId, "product") && !poolMatchesSimple(pool, fnNameId, "integer") &&
            !poolMatchesSimple(pool, fnNameId, "Integer") && !poolMatchesSimple(pool, fnNameId, "String") &&
            !poolMatchesSimple(pool, fnNameId, "fill") && !poolMatchesSimple(pool, fnNameId, "zeros") &&
            !poolMatchesSimple(pool, fnNameId, "ones") && !poolMatchesSimple(pool, fnNameId, "identity") &&
            !poolMatchesSimple(pool, fnNameId, "diagonal") && !poolMatchesSimple(pool, fnNameId, "linspace") &&
            !poolMatchesSimple(pool, fnNameId, "cat") && !poolMatchesSimple(pool, fnNameId, "size") &&
            !poolMatchesSimple(pool, fnNameId, "ndims") && !poolMatchesSimple(pool, fnNameId, "transpose") &&
            !poolMatchesSimple(pool, fnNameId, "vector") && !poolMatchesSimple(pool, fnNameId, "matrix") &&
            !poolMatchesSimple(pool, fnNameId, "scalar") && !poolMatchesSimple(pool, fnNameId, "symmetric") &&
            !poolMatchesSimple(pool, fnNameId, "cross") && !poolMatchesSimple(pool, fnNameId, "skew") &&
            !poolMatchesSimple(pool, fnNameId, "pre") && !poolMatchesSimple(pool, fnNameId, "previous") &&
            !poolMatchesSimple(pool, fnNameId, "hold") && !poolMatchesSimple(pool, fnNameId, "noEvent") &&
            !poolMatchesSimple(pool, fnNameId, "smooth") && !poolMatchesSimple(pool, fnNameId, "sample") &&
            !poolMatchesSimple(pool, fnNameId, "superSample") && !poolMatchesSimple(pool, fnNameId, "subSample") &&
            !poolMatchesSimple(pool, fnNameId, "shiftSample") && !poolMatchesSimple(pool, fnNameId, "backSample") &&
            !poolMatchesSimple(pool, fnNameId, "interval") && !poolMatchesSimple(pool, fnNameId, "noClock") &&
            !poolMatchesSimple(pool, fnNameId, "Clock") && !poolMatchesSimple(pool, fnNameId, "change") &&
            !poolMatchesSimple(pool, fnNameId, "edge") && !poolMatchesSimple(pool, fnNameId, "initial") &&
            !poolMatchesSimple(pool, fnNameId, "terminal") && !poolMatchesSimple(pool, fnNameId, "assert") &&
            !poolMatchesSimple(pool, fnNameId, "terminate") && !poolMatchesSimple(pool, fnNameId, "reinit") &&
            !poolMatchesSimple(pool, fnNameId, "delay") && !poolMatchesSimple(pool, fnNameId, "spatialDistribution") &&
            !poolMatchesSimple(pool, fnNameId, "semiLinear") && !poolMatchesSimple(pool, fnNameId, "getInstanceName") &&
            !poolMatchesSimple(pool, fnNameId, "cardinality") && !poolMatchesSimple(pool, fnNameId, "homotopy") &&
            !poolMatchesSimple(pool, fnNameId, "inStream") && !poolMatchesSimple(pool, fnNameId, "actualStream") &&
            !poolMatchesSimple(pool, fnNameId, "firstTick")
          ) {
            let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
            if (!locIsNull(fnLoc)) {
              let encLoc = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, fnLoc);
              if (locIsNull(encLoc) && !locIsNull(fl.currentClassLoc) && locPtr(fnLoc) != locPtr(fl.currentClassLoc)) {
                if (!locIsNull(findClassByPtr(fl.currentClassLoc, locPtr(fnLoc)))) {
                  let curEnc = findEnclosingClassDefinitionLoc(fl.currentClassLoc, fnLoc);
                  encLoc = !locIsNull(curEnc) ? curEnc : fl.currentClassLoc;
                }
              }
              if (locIsNull(encLoc)) {
                let canonId = fl.getCanonicalClassName(fnLoc, pool);
                if (canonId != 0 && pool.hasDot(canonId)) fnNameId = canonId;
              } else if (isPackageClassLoc(encLoc)) {
                let canonId = fl.getCanonicalClassName(fnLoc, pool);
                if (canonId != 0) fnNameId = canonId;
              } else if (isOmcNewInst()) {
                let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
                let hasBody = !locIsNull(locFindDescendant(fnLoc, SyntaxType.ALGORITHM_SECTION)) ||
                  !locIsNull(locFindDescendant(fnLoc, SyntaxType.EXTERNAL_FUNCTION_CALL));
                let isOuterFn = !locIsNull(locFindDescendant(fnLoc, SyntaxType.TOKEN_OUTER));
                if (prefixId != 0 && isFunctionClassLoc(fnLoc) && hasBody && !isOuterFn && !locIsNull(fl.rootClassLoc)) {
                  let rootCanon = fl.getCanonicalClassName(fl.rootClassLoc, pool);
                  if (rootCanon != 0) {
                    fnNameId = pool.concatIds(pool.concatIds(rootCanon, prefixId), fnNameId);
                  }
                }
              } else {
                let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
                if (prefixId == 0 && !locIsNull(fl.rootClassLoc) && isFunctionClassLoc(fnLoc)) {
                  let rootCanon = fl.getCanonicalClassName(fl.rootClassLoc, pool);
                  if (rootCanon != 0) {
                    fnNameId = pool.concatIds(rootCanon, fnNameId);
                  } else {
                    let canonId = fl.getCanonicalClassName(fnLoc, pool);
                    if (canonId != 0) fnNameId = canonId;
                  }
                } else {
                  let canonId = fl.getCanonicalClassName(fnLoc, pool);
                  if (canonId != 0) fnNameId = canonId;
                }
              }
            }
          }
        }
        if (poolMatchesSimple(pool, fnNameId, "Clock") && pool.getLength(fnNameId) == 6) {
          fnNameId = internStaticString(pool, "Clock");
        }
        let forInd = this.findDirectForIndices(callArgsLoc, true);
        if (!locIsNull(forInd)) {
          if (
            poolMatchesSimple(pool, fnNameId, "array") ||
            poolMatchesSimple(pool, fnNameId, ".array")
          ) {
            return this.lowerArrayComprehension(callArgsLoc, forInd);
          }
          return this.lowerReduction(fnNameId, callArgsLoc, forInd);
        }
        let isUserFnArg = pool.hasDot(fnNameId);
        if (!isUserFnArg && this.flattenerPtr != 0) {
          let flArg = changetype<ModelicaFlattener>(this.flattenerPtr);
          let argFnLoc = flArg.findClassLoc(flArg.currentClassLoc, fnNameId, pool);
          if (locIsNull(argFnLoc)) argFnLoc = flArg.findClassLoc(flArg.rootProgramLoc, fnNameId, pool);
          if (!locIsNull(argFnLoc) && isFunctionClassLoc(argFnLoc)) isUserFnArg = true;
        }
        let prevInUserCallArg = this.inUserCallArg;
        this.inUserCallArg = isUserFnArg;
        let flCompArg = this.flattenerPtr != 0 ? changetype<ModelicaFlattener>(this.flattenerPtr) : null;
        let prevDeferArg = flCompArg != null ? flCompArg.allowDeferredComprehension : false;
        if (flCompArg != null) flCompArg.allowDeferredComprehension = false;
        let argStart = this.tempBuffer.length;
        this.collectFunctionArgumentsWithDefaults(fnNameId, callArgsLoc, this.tempBuffer);
        if (flCompArg != null) flCompArg.allowDeferredComprehension = prevDeferArg;
        this.inUserCallArg = prevInUserCallArg;
        let argCount = this.tempBuffer.length - argStart;
        let resCall = this.lowerFunctionCall(fnNameId, argStart, argCount);
        if (resCall != 0xffffffff) {
          this.tempBuffer.length = argStart;
          return resCall;
        }
        if (isOmcNewInst() && !poolMatchesSimple(pool, fnNameId, "size") && !poolMatchesSimple(pool, fnNameId, "ndims")) {
          for (let i: u32 = 0; i < argCount; i++) {
            let aId = this.tempBuffer.get(argStart + i);
            if (aId < this.dae.exprCount && this.dae.getExprKind(aId) == ExprKind.Name) {
              let vNameId = this.resolveVarName(this.dae.getExprData1(aId));
              if (this.hasArrayShape(vNameId)) {
                let nd = this.getArrayNDims(vNameId);
                let isZeroArr = false;
                for (let d: u32 = 1; d <= nd; d++) {
                  if (this.getArrayShapeDim(vNameId, d) == 0) { isZeroArr = true; break; }
                }
                if (isZeroArr) {
                  this.tempBuffer.set(argStart + i, this.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff));
                }
              }
            }
          }
        }
        if (this.flattenerPtr != 0 && isOmcNewInst()) {
          changetype<ModelicaFlattener>(this.flattenerPtr).accountFunctionBodyVecIters(fnNameId, pool);
        }
        let callId = this.dae.addExpression(ExprKind.Call, fnNameId, argCount > 0 ? this.tempBuffer.get(argStart) : 0xffffffff, argCount);
        for (let i: u32 = 1; i < argCount; i++) {
          this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(argStart + i), 0);
        }
        if (this.flattenerPtr != 0) {
          changetype<ModelicaFlattener>(this.flattenerPtr).registerCallArgsLoc(callId, callArgsLoc);
        }
        this.tempBuffer.length = argStart;
        return callId;
      }
    }

    // 7. Numbers
    if (t == SyntaxType.UNSIGNED_INTEGER || t == SyntaxType.TOKEN_UNSIGNED_INT_ALT) {
      let val = locParseInt(loc);
      return this.dae.addIntLiteral(val);
    }
    if (t == SyntaxType.UNSIGNED_REAL) {
      let val = locParseReal(loc);
      return this.dae.addRealLiteral(val);
    }
    if (t == SyntaxType.UNSIGNED_NUMBER) {
      if (locHasDotOrExp(loc)) {
        let val = locParseReal(loc);
        return this.dae.addRealLiteral(val);
      } else {
        let val = locParseInt(loc);
        return this.dae.addIntLiteral(val);
      }
    }

    // 8. Literals & Keywords
    if (t == SyntaxType.TRUE || locMatches(loc, "true")) {
      return this.dae.addExpression(ExprKind.BoolLiteral, 1);
    }
    if (t == SyntaxType.FALSE || locMatches(loc, "false")) {
      return this.dae.addExpression(ExprKind.BoolLiteral, 0);
    }
    if (t == SyntaxType.TIME || locMatches(loc, "time")) {
      let pool = this.dae.getStringPool();
      let timeId = locIntern(pool, loc);
      return this.dae.addExpression(ExprKind.Name, timeId);
    }
    if (((locType(loc) as u32) == 23 || locMatches(loc, "end")) && this.currentDimEnd > 0) {
      return this.dae.addIntLiteral(this.currentDimEnd);
    }
    if (t == SyntaxType.STRING_LITERAL) {
      let pool = this.dae.getStringPool();
      let len = locByteLen(loc);
      let bytes = locBytes(loc);
      if (isActiveUtf16()) {
        if (len >= 4 && load<u16>(bytes) == 34 && load<u16>(bytes + (len as usize) - 2) == 34) {
          let strId = pool.internUtf16(bytes + 2, len - 4);
          return this.dae.addExpression(ExprKind.StringLiteral, strId);
        }
        let strId = pool.internUtf16(bytes, len);
        return this.dae.addExpression(ExprKind.StringLiteral, strId);
      }
      if (len >= 2 && load<u8>(bytes) == 34 && load<u8>(bytes + (len as usize) - 1) == 34) {
        let strId = pool.intern(bytes + 1, len - 2);
        return this.dae.addExpression(ExprKind.StringLiteral, strId);
      }
      let strId = locIntern(pool, loc);
      return this.dae.addExpression(ExprKind.StringLiteral, strId);
    }

    // 9. Identifiers & Component References (with 1D, 2D and 3D subscripts)
    if (t == SyntaxType.IDENTIFIER || t == SyntaxType.TOKEN_IDENTIFIER_ALT || t == SyntaxType.NAME || t == SyntaxType.COMPONENT_REFERENCE) {
      let pool = this.dae.getStringPool();
      let nameId = locInternCompact(pool, loc);
      let loopVal = this.getLoopVar(nameId);
      if (loopVal != 0xffffffff) return loopVal;
      if (this.flattenerPtr != 0) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        if (isOmcNewInst() && flattener.isOmcCompatibility) {
          let resolvedJ = flattener.resolveImportAlias(flattener.currentClassLoc, nameId, pool);
          let effJ = resolvedJ != 0 ? resolvedJ : nameId;
          if (
            effJ == internStaticString(pool, "Modelica.ComplexMath.j") ||
            effJ == internStaticString(pool, "ComplexMath.j")
          ) {
            let zeroLit = this.dae.addRealLiteral(0.0);
            let oneLit = this.dae.addRealLiteral(1.0);
            let complexId = internStaticString(pool, "Complex");
            let callId = this.dae.addExpression(ExprKind.Call, complexId, zeroLit, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, oneLit, 0);
            return callId;
          }
        }
        let enumVal = flattener.lookupEnumLiteral(nameId);
        let aliasedEnumId: u32 = 0;
        if (enumVal == 0 && pool.hasDot(nameId)) {
          aliasedEnumId = flattener.resolveImportAlias(flattener.currentClassLoc, nameId, pool);
          if (aliasedEnumId != 0 && aliasedEnumId != nameId) {
            enumVal = flattener.lookupEnumLiteral(aliasedEnumId);
          }
        }
        if (enumVal == 0 && this.scopeStackPtr != 0) {
          let prefixId = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
          if (prefixId != 0) {
            let prefixedId = pool.concatIds(prefixId, nameId);
            enumVal = flattener.lookupEnumLiteral(prefixedId);
          }
        }
        if (enumVal != 0) {
          let ordinal = (enumVal >> 32) as u32;
          let fullPathId = (enumVal & 0xffffffff) as u32;
          return this.dae.addExpression(ExprKind.EnumLiteral, ordinal, fullPathId);
        }
        if (aliasedEnumId != 0 && pool.hasDot(aliasedEnumId)) {
          let enumTypeId = pool.getParentPrefix(aliasedEnumId);
          let targetLitId = getPathLastPart(pool, aliasedEnumId);
          let enumLoc = flattener.findClassLoc(flattener.currentClassLoc, enumTypeId, pool);
          if (locIsNull(enumLoc)) enumLoc = flattener.findClassLoc(flattener.rootProgramLoc, enumTypeId, pool);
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
                    return this.dae.addExpression(ExprKind.EnumLiteral, curOrd, aliasedEnumId);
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
      if (this.envPtr != 0) {
        let modExpr = changetype<ModificationEnvironment>(this.envPtr).lookupPath(pool, nameId);
        if (modExpr != 0xffffffff) return modExpr;
      }
      if (this.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(this.scopeStackPtr);
        let prefixId = ss.currentPrefixPathId;
        if (prefixId != 0) {
          let prefixedId = pool.concatIds(prefixId, nameId);
          prefixedId = this.resolveVarName(prefixedId);
          let varIdx = this.dae.lookupVariableByName(prefixedId);
          if (varIdx >= 0) {
            let varAcc = VarAccessor.at(this.dae.getVarData(), varIdx as u32);
            if (varAcc.variability == Variability.Constant && !this.inConnectRef) {
              let bExpr = this.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
              if (bExpr != 0xffffffff) {
                let bk = this.dae.getExprKind(bExpr);
                if (bk == ExprKind.RealLiteral || bk == ExprKind.IntLiteral || bk == ExprKind.BoolLiteral || bk == ExprKind.EnumLiteral) {
                  return bExpr;
                }
                return this.dae.addExpression(ExprKind.Name, prefixedId);
              }
              return this.dae.addExpression(ExprKind.Name, prefixedId);
            }
            return this.dae.addExpression(ExprKind.Name, prefixedId);
          }
          if (this.flattenerPtr != 0) {
            let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
            if (
              (flattener.componentTypesPtr != 0 && flattener.componentTypes.has(prefixedId)) ||
              flattener.hasArrayShape(prefixedId)
            ) {
              return this.dae.addExpression(ExprKind.Name, prefixedId);
            }
            let nameLen10160 = pool.getLength(nameId);
            let nameStartsDot = nameLen10160 > 0 && pool.charBuffer.get(pool.getOffset(nameId)) == 46;
            if (!nameStartsDot && pool.hasDot(nameId) && locIsNull(locFindDescendant(loc, SyntaxType.ARRAY_SUBSCRIPTS))) {
              let firstSegId = nameId;
              while (pool.hasDot(firstSegId)) firstSegId = pool.getParentPrefix(firstSegId);
              if (firstSegId != 0 && pool.getLength(firstSegId) > 0) {
                let prefixedFirstId = pool.concatIds(prefixId, firstSegId);
                if (
                  flattener.hasArrayShape(prefixedFirstId) ||
                  (flattener.componentTypesPtr != 0 && flattener.componentTypes.has(prefixedFirstId))
                ) {
                  return this.dae.addExpression(ExprKind.Name, prefixedId);
                }
              }
            }
            if (!pool.hasDot(nameId)) {
              if (!this.inConnectRef) {
                let localMod = ss.lookupCurrentPrefix(nameId, prefixId);
                if (localMod != 0xffffffff) {
                  return localMod;
                }
              }
              let directPrefixedId = pool.concatIds(prefixId, nameId);
              if (prefixedId == directPrefixedId && !locIsNull(flattener.currentClassLoc)) {
                let hasLocalDecl = !locIsNull(findComponentDeclInClass(flattener.currentClassLoc, nameId, pool, 4)) ||
                  !locIsNull(flattener.findComponentDeclInClassOrExtends(flattener.currentClassLoc, nameId, pool, 4));
                if (!hasLocalDecl) {
                  let derLen = flattener.derivedClassLocStackLo.length;
                  for (let di: i32 = (derLen as i32) - 1; di >= 0; di--) {
                    let dLoc: u64 = ((flattener.derivedClassLocStackHi.get(di as u32) as u64) << 32) | (flattener.derivedClassLocStackLo.get(di as u32) as u64);
                    if (!locIsNull(dLoc) && !locIsNull(findComponentDeclInClass(dLoc, nameId, pool, 4))) {
                      hasLocalDecl = true;
                      break;
                    }
                  }
                }
                if (hasLocalDecl && locIsNull(flattener.findConstantDeclInClassOrExtends(flattener.currentClassLoc, nameId, pool, 4))) {
                  return this.dae.addExpression(ExprKind.Name, prefixedId);
                }
              }
            }
          }
        }

        let topVarIdx = prefixId == 0 ? this.dae.lookupVariableByName(nameId) : -1;
        let isTopNonParamVar = false;
        if (topVarIdx >= 0) {
          let topVarAcc = VarAccessor.at(this.dae.getVarData(), topVarIdx as u32);
          isTopNonParamVar =
            topVarAcc.variability != Variability.Constant &&
            topVarAcc.variability != Variability.Parameter;
        }
        if (!isTopNonParamVar && !this.inConnectRef) {
          let modExpr = ss.lookup(nameId);
          if (modExpr != 0xffffffff) {
            return modExpr;
          }
        }
      }
      let resolvedSimpleId = this.resolveVarName(nameId);
      let varIdx = this.dae.lookupVariableByName(resolvedSimpleId);
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(this.dae.getVarData(), varIdx as u32);
        if (varAcc.variability == Variability.Constant && !this.inConnectRef) {
          let bExpr = this.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff) {
            let bk = this.dae.getExprKind(bExpr);
            if (bk == ExprKind.RealLiteral || bk == ExprKind.IntLiteral || bk == ExprKind.BoolLiteral || bk == ExprKind.EnumLiteral) {
              return bExpr;
            }
            return this.dae.addExpression(ExprKind.Name, resolvedSimpleId);
          }
          return this.dae.addExpression(ExprKind.Name, resolvedSimpleId);
        }
        return this.dae.addExpression(ExprKind.Name, resolvedSimpleId);
      }
      if (this.flattenerPtr != 0) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        let constLookupId = !pool.hasDot(nameId) ? nameId : resolvedSimpleId;
        if (!locIsNull(flattener.currentClassLoc)) {
          let constDecl = flattener.findConstantDeclInClassOrExtends(flattener.currentClassLoc, constLookupId, pool);
          let hasDirectConstBinding = false;
          if (!locIsNull(constDecl)) {
            let cModLoc = locFindDescendant(constDecl, SyntaxType.MODIFICATION);
            let cBinding = findBindingExpressionLoc(cModLoc);
            if (!locIsNull(cBinding)) {
              hasDirectConstBinding = true;
              let cVal = this.visitLoc(cBinding);
              if (cVal != 0xffffffff) return cVal;
            }
          }
          if (!hasDirectConstBinding && flattener.evalConstPkgDepth < 8) {
            let curConstExpr = flattener.resolvePackageConstantExprId(flattener.currentClassLoc, constLookupId, pool);
            if (curConstExpr != 0xffffffff) return curConstExpr;
          }
        }
        if (!pool.hasDot(constLookupId) && flattener.evalConstPkgDepth == 0) {
          if (this.scopeStackPtr != 0 || !locIsNull(flattener.rootClassLoc)) {
            let ss = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr) : null;
            for (let mk: i32 = 0; mk < 5; mk++) {
              let mKey = internStaticString(pool, mk == 0 ? "Medium" : (mk == 1 ? "Medium1" : (mk == 2 ? "Medium2" : (mk == 3 ? "MediumA" : "MediumB"))));
              let mTargetId: u32 = ss != null ? ss.lookupRedeclare(mKey) : 0;
              let medLoc: u64 = 0;
              if (mTargetId != 0) {
                medLoc = flattener.findClassLoc(flattener.currentClassLoc, mTargetId, pool);
                if (locIsNull(medLoc)) medLoc = flattener.findClassLoc(flattener.rootProgramLoc, mTargetId, pool);
              } else if (!locIsNull(flattener.rootClassLoc)) {
                medLoc = flattener.findClassLoc(flattener.rootClassLoc, mKey, pool);
                if (locIsNull(medLoc)) {
                  let rootComp = findCompositionLoc(flattener.rootClassLoc);
                  if (!locIsNull(rootComp)) medLoc = findDirectNestedClassByName(rootComp, mKey, 0, pool, 16);
                }
              }
              if (!locIsNull(medLoc)) {
                let medExpr = flattener.resolvePackageConstantExprId(medLoc, constLookupId, pool);
                if (medExpr != 0xffffffff) return medExpr;
              }
            }
          }
          if (!locIsNull(flattener.rootProgramLoc) && !locIsNull(flattener.currentClassLoc)) {
            let encLoc = findEnclosingClassDefinitionLoc(flattener.rootProgramLoc, flattener.currentClassLoc);
            let encHops: i32 = 0;
            while (!locIsNull(encLoc) && encLoc != flattener.rootProgramLoc && encHops < 5) {
              let encName = getClassNameIdLoc(pool, encLoc);
              if (poolMatchesSimple(pool, encName, "Modelica")) break;
              let encExpr = flattener.resolvePackageConstantExprId(encLoc, constLookupId, pool);
              if (encExpr != 0xffffffff) return encExpr;
              encLoc = findEnclosingClassDefinitionLoc(flattener.rootProgramLoc, encLoc);
              encHops++;
            }
          }
        }
        if (flattener.componentTypesPtr != 0 && flattener.componentTypes.has(resolvedSimpleId)) {
          return this.dae.addExpression(ExprKind.Name, resolvedSimpleId);
        }
      }

      let subLoc = locFindDescendant(loc, SyntaxType.ARRAY_SUBSCRIPTS);
      if (this.symbolicSubscripts && !locIsNull(subLoc)) {
        let symId = this.tryLowerSymbolicRef(loc, subLoc, pool);
        if (symId != 0xffffffff) return symId;
      }

      let sliceSubLoc = this.findSliceSubscript(loc);
      if (sliceSubLoc != 0) {
        let sliceExprId = this.lowerArraySlice(loc, sliceSubLoc, pool);
        if (sliceExprId != 0xffffffff) return sliceExprId;
      }

      if (!locIsNull(subLoc)) {
        if (!this.symbolicSubscripts) {
          let symId = this.tryLowerSymbolicRef(loc, subLoc, pool);
          if (symId != 0xffffffff) return symId;
        }
        let resolvedNameId = this.appendComponentRefParts(loc, pool, 0);
        if (resolvedNameId != 0) {
          if (this.scopeStackPtr != 0) {
            let modExpr = changetype<ScopeStack>(this.scopeStackPtr).lookup(resolvedNameId);
            if (modExpr != 0xffffffff) return modExpr;
          }
          let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
          let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, resolvedNameId) : resolvedNameId;
          fullBaseId = this.resolveVarName(fullBaseId);
          if (prefixId != 0 && !this.nameExistsAsVarOrArray(fullBaseId)) {
            let unprefixed = this.resolveVarName(resolvedNameId);
            if (this.nameExistsAsVarOrArray(unprefixed)) {
              fullBaseId = unprefixed;
            } else if (pool.hasDot(unprefixed) && this.flattenerPtr != 0) {
              let pkgId = pool.getParentPrefix(unprefixed);
              let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
              if (
                !locIsNull(fl.findClassLoc(fl.currentClassLoc, pkgId, pool)) ||
                !locIsNull(fl.findClassLoc(fl.rootProgramLoc, pkgId, pool)) ||
                pool.hasPrefix(unprefixed, internStaticString(pool, "Modelica")) ||
                pool.hasPrefix(unprefixed, internStaticString(pool, "ModelicaServices"))
              ) {
                fullBaseId = unprefixed;
              }
            }
          }
          if (this.dae.lookupVariableByName(fullBaseId) < 0 &&
              (this.flattenerPtr == 0 || changetype<ModelicaFlattener>(this.flattenerPtr).componentTypesPtr == 0 || !changetype<ModelicaFlattener>(this.flattenerPtr).componentTypes.has(fullBaseId))) {
            let expandedId = tryExpandPartialSubscript(this.dae, pool, fullBaseId, this.tempBuffer);
            if (expandedId != 0xffffffff) return expandedId;
          }
          return this.dae.addExpression(ExprKind.Name, fullBaseId);
        }
      }

      if (this.flattenerPtr != 0 && !pool.hasDot(nameId)) {
        let aliasedId = changetype<ModelicaFlattener>(this.flattenerPtr).resolveImportAlias(
          changetype<ModelicaFlattener>(this.flattenerPtr).currentClassLoc,
          nameId,
          pool,
        );
        if (aliasedId != 0) nameId = aliasedId;
      }

      if (this.flattenerPtr != 0 && pool.hasDot(nameId)) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        let dotIdx = findLastDotInStringPool(pool, nameId);
        if (dotIdx > 0) {
          let off = pool.getOffset(nameId);
          let len = pool.getLength(nameId);
          let pkgId = pool.internChunk(off, dotIdx as u32);
          let compId = pool.internChunk(off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
          if (this.scopeStackPtr != 0) {
            let nestedPkgEnv = changetype<ScopeStack>(this.scopeStackPtr).lookupNested(pkgId);
            if (nestedPkgEnv != 0) {
              let modConst = changetype<ModificationEnvironment>(nestedPkgEnv).lookup(compId);
              if (modConst != 0xffffffff) return modConst;
            }
          }
          if (!locIsNull(flattener.currentClassLoc)) {
            let extModVal = findExtendsNestedModValue(flattener.currentClassLoc, pkgId, compId, pool, this);
            if (extModVal != 0xffffffff) return extModVal;
          }
          let pkgLoc: u64 = flattener.findClassLoc(flattener.currentClassLoc, pkgId, pool);
          if (locIsNull(pkgLoc) && this.scopeStackPtr != 0) {
            let redeclPkgId = changetype<ScopeStack>(this.scopeStackPtr).lookupRedeclare(pkgId);
            if (redeclPkgId == 0) redeclPkgId = changetype<ScopeStack>(this.scopeStackPtr).lookupRedeclarePath(pool, pkgId);
            if (redeclPkgId != 0) {
              pkgLoc = flattener.findClassLoc(flattener.currentClassLoc, redeclPkgId, pool);
              if (locIsNull(pkgLoc)) pkgLoc = flattener.findClassLoc(flattener.rootProgramLoc, redeclPkgId, pool);
            }
          }
          if (locIsNull(pkgLoc) && pool.hasDot(pkgId)) {
            pkgLoc = flattener.findClassLoc(flattener.currentClassLoc, getPathLastPart(pool, pkgId), pool);
          }
          if (!locIsNull(pkgLoc)) {
            let shortPkgSpec = flattener.findShortClassSpecifier(pkgLoc);
            if (!locIsNull(shortPkgSpec)) {
              let shortModLoc = findClassModificationLoc(shortPkgSpec);
              if (!locIsNull(shortModLoc)) {
                let savedScope = this.scopeStackPtr;
                this.scopeStackPtr = 0;
                let modVal = extractModAttrById(shortModLoc, compId, pool, this);
                this.scopeStackPtr = savedScope;
                if (modVal != 0xffffffff) return modVal;
              }
            }
            let compDecl = findComponentDeclInClass(pkgLoc, compId, pool);
            if (!locIsNull(compDecl)) {
              let modLoc = locFindDescendant(compDecl, SyntaxType.MODIFICATION);
              let bExpr = findBindingExpressionLoc(modLoc);
              if (!locIsNull(bExpr)) {
                let savedScope = this.scopeStackPtr;
                let savedClass = flattener.currentClassLoc;
                this.scopeStackPtr = 0;
                flattener.currentClassLoc = pkgLoc;
                let constVal = this.visitLoc(bExpr);
                flattener.currentClassLoc = savedClass;
                this.scopeStackPtr = savedScope;
                if (constVal != 0xffffffff) return constVal;
              }
            }
            let savedClassPkg = flattener.currentClassLoc;
            let hierVal = flattener.resolvePackageConstantExprId(pkgLoc, compId, pool);
            flattener.currentClassLoc = savedClassPkg;
            if (hierVal != 0xffffffff) return hierVal;
          }
        }
        if (flattener.lookupScopeConstReal(flattener.currentClassLoc, nameId)) {
          return this.dae.addRealLiteral(flattener.scalarOutVal);
        }
      }

      if (this.flattenerPtr != 0 && !pool.hasDot(nameId)) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        let encClassLoc = flattener.currentClassLoc;
        while (!locIsNull(encClassLoc)) {
          encClassLoc = findEnclosingClassDefinitionLoc(flattener.rootProgramLoc, encClassLoc);
          if (locIsNull(encClassLoc)) break;
          let compDecl = flattener.findComponentDeclInClassOrExtends(encClassLoc, nameId, pool);
          if (!locIsNull(compDecl)) {
            let modLoc = locFindDescendant(compDecl, SyntaxType.MODIFICATION);
            let bExpr = findBindingExpressionLoc(modLoc);
            if (!locIsNull(bExpr)) {
              let savedScope = this.scopeStackPtr;
              let savedClass = flattener.currentClassLoc;
              this.scopeStackPtr = 0;
              flattener.currentClassLoc = encClassLoc;
              let constVal = this.visitLoc(bExpr);
              flattener.currentClassLoc = savedClass;
              this.scopeStackPtr = savedScope;
              if (constVal != 0xffffffff) {
                let typeSpecLoc = locFindDescendant(compDecl, SyntaxType.TYPE_SPECIFIER);
                if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !this.isRealExpr(constVal)) {
                  constVal = this.castToReal(constVal);
                }
                return constVal;
              }
            }
          }
        }
        if (flattener.lookupScopeConstReal(flattener.currentClassLoc, nameId)) {
          return this.dae.addRealLiteral(flattener.scalarOutVal);
        }
      }

      let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
      let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, nameId) : nameId;
      fullBaseId = this.resolveVarName(fullBaseId);
      return this.dae.addExpression(ExprKind.Name, fullBaseId);
    }

    // 10. Binary expressions (child count == 3)
    if (nonZeroCount == 3) {
      let c0: u64 = 0;
      let c1: u64 = 0;
      let c2: u64 = 0;
      let ch = locFirstChild(loc);
      while (!locIsNull(ch)) {
        if (locLen(ch) > 0) {
          if (c0 == 0) c0 = ch;
          else if (c1 == 0) c1 = ch;
          else if (c2 == 0) { c2 = ch; break; }
        }
        ch = locNextSibling(ch);
      }

      let left = this.visitLoc(c0);
      let right = this.visitLoc(c2);
      if (left != 0xffffffff && right != 0xffffffff) {
        let opNode = c1;
        while (locChildCount(opNode) > 0) {
          let inner = locFirstNonEmptyChild(opNode);
          if (locIsNull(inner)) break;
          opNode = inner;
        }
        let opType = locType(opNode);
        if (opType == SyntaxType.OP_ADD || locMatches(opNode, "+")) return this.lowerBinary(BinOp.Add as u16, left, right);
        if (opType == SyntaxType.OP_SUB || locMatches(opNode, "-")) return this.lowerBinary(BinOp.Sub as u16, left, right);
        if (opType == SyntaxType.OP_MUL || locMatches(opNode, "*")) return this.lowerBinary(BinOp.Mul as u16, left, right);
        if (opType == SyntaxType.OP_DIV || locMatches(opNode, "/")) return this.lowerBinary(BinOp.Div as u16, left, right);
        if (opType == SyntaxType.OP_POW || locMatches(opNode, "^")) return this.lowerBinary(BinOp.Pow as u16, left, right);
        if (locMatches(opNode, ".+")) return this.lowerBinary(BinOp.ElemAdd as u16, left, right);
        if (locMatches(opNode, ".-")) return this.lowerBinary(BinOp.ElemSub as u16, left, right);
        if (locMatches(opNode, ".*")) return this.lowerBinary(BinOp.ElemMul as u16, left, right);
        if (locMatches(opNode, "./")) return this.lowerBinary(BinOp.ElemDiv as u16, left, right);
        if (locMatches(opNode, ".^")) return this.lowerBinary(BinOp.ElemPow as u16, left, right);
        if (locMatches(opNode, ":")) {
          let u0 = c0;
          while (true) {
            let t0 = locType(u0);
            if (t0 == SyntaxType.IDENTIFIER || t0 == SyntaxType.TOKEN_IDENTIFIER_ALT ||
                t0 == SyntaxType.NAME || t0 == SyntaxType.COMPONENT_REFERENCE ||
                t0 == SyntaxType.UNSIGNED_INTEGER || t0 == SyntaxType.TOKEN_UNSIGNED_INT_ALT ||
                t0 == SyntaxType.UNSIGNED_REAL || t0 == SyntaxType.STRING_LITERAL ||
                t0 == SyntaxType.TRUE || t0 == SyntaxType.FALSE || t0 == SyntaxType.TIME) {
              break;
            }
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
          let c0nonZero = locNonEmptyChildCount(u0);
          if (c0nonZero == 3) {
            let u0_0: u64 = 0;
            let u0_1: u64 = 0;
            let u0_2: u64 = 0;
            let ch0 = locFirstChild(u0);
            while (!locIsNull(ch0)) {
              if (locLen(ch0) > 0) {
                if (u0_0 == 0) u0_0 = ch0;
                else if (u0_1 == 0) u0_1 = ch0;
                else if (u0_2 == 0) { u0_2 = ch0; break; }
              }
              ch0 = locNextSibling(ch0);
            }
            let leftOpNode = u0_1;
            while (locChildCount(leftOpNode) > 0) {
              let inner = locFirstNonEmptyChild(leftOpNode);
              if (locIsNull(inner)) break;
              leftOpNode = inner;
            }
            if (!locIsNull(leftOpNode) && locMatches(leftOpNode, ":")) {
              let startId = this.visitLoc(u0_0);
              let stepId = this.visitLoc(u0_2);
              let stopId = right;
              let rangeId = this.dae.addExpression(ExprKind.Range, startId, stepId, stopId);
              if (this.keepRanges) return rangeId;
              let expId = expandColonToArrayCtor(this.dae, rangeId, this.tempBuffer);
              return expId != 0xffffffff ? expId : rangeId;
            }
          }
          let rangeId = this.dae.addExpression(ExprKind.Range, left, 0xffffffff, right);
          if (this.keepRanges) return rangeId;
          let expId = expandColonToArrayCtor(this.dae, rangeId, this.tempBuffer);
          return expId != 0xffffffff ? expId : rangeId;
        }
        if (opType == SyntaxType.OP_LT || locMatches(opNode, "<")) return this.lowerBinary(BinOp.Lt as u16, left, right);
        if (opType == SyntaxType.OP_LE || locMatches(opNode, "<=")) return this.lowerBinary(BinOp.Lte as u16, left, right);
        if (opType == SyntaxType.OP_GT || locMatches(opNode, ">")) return this.lowerBinary(BinOp.Gt as u16, left, right);
        if (opType == SyntaxType.OP_GE || locMatches(opNode, ">=")) return this.lowerBinary(BinOp.Gte as u16, left, right);
        if (opType == SyntaxType.OP_EQ || locMatches(opNode, "==")) return this.lowerBinary(BinOp.Eq as u16, left, right);
        if (opType == SyntaxType.OP_NEQ || locMatches(opNode, "<>")) return this.lowerBinary(BinOp.Neq as u16, left, right);
        if (opType == SyntaxType.OP_AND || locMatches(opNode, "and")) return this.lowerBinary(BinOp.And as u16, left, right);
        if (opType == SyntaxType.OP_OR || locMatches(opNode, "or")) return this.lowerBinary(BinOp.Or as u16, left, right);
      }
    }

    // 11. Unary expressions (child count == 2)
    if (nonZeroCount == 2) {
      let c0: u64 = 0;
      let c1: u64 = 0;
      let ch = locFirstChild(loc);
      while (!locIsNull(ch)) {
        if (locLen(ch) > 0) {
          if (c0 == 0) c0 = ch;
          else if (c1 == 0) { c1 = ch; break; }
        }
        ch = locNextSibling(ch);
      }
      let opNode = c0;
      while (locChildCount(opNode) > 0) {
        let inner = locFirstNonEmptyChild(opNode);
        if (locIsNull(inner)) break;
        opNode = inner;
      }
      let opType = locType(opNode);
      if (opType == SyntaxType.OP_SUB || locMatches(opNode, "-")) {
        let operand = this.visitLoc(c1);
        if (operand == 0xffffffff) return 0xffffffff;
        return this.lowerUnary(UnaryOp.Negate as u16, operand);
      }
      if (opType == SyntaxType.OP_ADD || locMatches(opNode, "+")) {
        return this.visitLoc(c1);
      }
      if (opType == SyntaxType.OP_NOT || locMatches(opNode, "not")) {
        let operand = this.visitLoc(c1);
        if (operand == 0xffffffff) return 0xffffffff;
        return this.lowerUnary(UnaryOp.Not as u16, operand);
      }
    }

    // 12. der(...) call
    let firstChDer = locFirstNonEmptyChild(loc);
    if (!locIsNull(firstChDer) && (locType(firstChDer) == SyntaxType.DER || locMatches(firstChDer, "der"))) {
      let argChild = locFindDescendant(loc, SyntaxType.EXPRESSION);
      if (locIsNull(argChild)) argChild = locFindDescendant(loc, SyntaxType.COMPONENT_REFERENCE);
      if (!locIsNull(argChild)) {
        let argExpr = this.visitLoc(argChild);
        if (argExpr != 0xffffffff) {
          let argKind = this.dae.getExprKind(argExpr);
          if (
            argKind == ExprKind.IntLiteral ||
            argKind == ExprKind.RealLiteral ||
            argKind == ExprKind.Name ||
            argKind == ExprKind.Subscript ||
            argKind == ExprKind.ArrayCtor ||
            argKind == ExprKind.Binary ||
            argKind == ExprKind.Unary ||
            argKind == ExprKind.Negate ||
            argKind == ExprKind.Call ||
            argKind == ExprKind.IfElse
          ) {
            let isOmcCompat = this.flattenerPtr != 0 && changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility;
            return this.distributeDerExpr(argExpr, isOmcCompat);
          }
          return 0xffffffff;
        }
      }
    }

    return 0xffffffff;
  }

  private isZeroRealExpr(id: u32): boolean {
    return id < this.dae.exprCount &&
      this.dae.getExprKind(id) == ExprKind.RealLiteral &&
      this.dae.getExprRealValue(id) == 0.0;
  }

  private distributeDerExpr(exprId: u32, isOmcCompat: boolean, depth: i32 = 0): u32 {
    if (exprId >= this.dae.exprCount || depth > 24) return this.dae.addDer(exprId);
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral) {
      return this.dae.addRealLiteral(0.0);
    }
    if (k == ExprKind.Name) {
      let nameId = this.dae.getExprData1(exprId);
      let vi = this.dae.lookupVariableByName(nameId);
      if (vi >= 0) {
        let vari = VarAccessor.at(this.dae.getVarData(), vi as u32).variability;
        if (vari == Variability.Constant || vari == Variability.Parameter) {
          return this.dae.addRealLiteral(0.0);
        }
      } else if (this.hasArrayShape(nameId)) {
        let ndims = this.getArrayNDims(nameId);
        if (ndims >= 1 && this.isArrayConstOrParam(nameId)) {
          let zeroArr = this.buildZeroArrayForShape(nameId, 1, ndims);
          if (zeroArr != 0xffffffff) return zeroArr;
        }
      }
      return this.dae.addDer(exprId);
    }
    if (k == ExprKind.ArrayCtor) {
      let n = getArrayCtorCount(this.dae, exprId);
      let elems = new StaticArray<u32>(n as i32);
      for (let i: u32 = 0; i < n; i++) {
        unchecked(elems[i as i32] = this.distributeDerExpr(getArrayCtorElement(this.dae, exprId, i), isOmcCompat, depth + 1));
      }
      let start = this.tempBuffer.length;
      for (let i: u32 = 0; i < n; i++) {
        this.tempBuffer.push(unchecked(elems[i as i32]));
      }
      let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, n);
      this.tempBuffer.length = start;
      return res;
    }
    if (k == ExprKind.Negate) {
      let innerDer = this.distributeDerExpr(this.dae.getExprLeft(exprId), isOmcCompat, depth + 1);
      if (this.isZeroRealExpr(innerDer)) return innerDer;
      return this.dae.addExpression(ExprKind.Negate, 0, innerDer);
    }
    if (k == ExprKind.Unary && this.dae.getExprData1(exprId) == (UnaryOp.Negate as u32)) {
      let innerDer = this.distributeDerExpr(this.dae.getExprLeft(exprId), isOmcCompat, depth + 1);
      if (this.isZeroRealExpr(innerDer)) return innerDer;
      return this.dae.addExpression(ExprKind.Unary, UnaryOp.Negate as u32, innerDer);
    }
    if (k == ExprKind.IfElse && !isOmcCompat) {
      let condId = this.dae.getExprData1(exprId);
      let dThen = this.distributeDerExpr(this.dae.getExprLeft(exprId), isOmcCompat, depth + 1);
      let dElse = this.distributeDerExpr(this.dae.getExprRight(exprId), isOmcCompat, depth + 1);
      return this.dae.addIfElse(condId, dThen, dElse);
    }
    if (k == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let leftId = this.dae.getExprLeft(exprId);
      let rightId = this.dae.getExprRight(exprId);
      if (op == (BinOp.Add as u16) || op == (BinOp.Sub as u16)) {
        let dLeft = this.distributeDerExpr(leftId, isOmcCompat, depth + 1);
        let dRight = this.distributeDerExpr(rightId, isOmcCompat, depth + 1);
        if (!isOmcCompat) {
          let lZero = this.isZeroRealExpr(dLeft);
          let rZero = this.isZeroRealExpr(dRight);
          if (lZero && rZero) return dLeft;
          if (rZero) return dLeft;
          if (lZero) {
            return op == (BinOp.Add as u16) ? dRight : this.dae.addExpression(ExprKind.Negate, 0, dRight);
          }
        }
        return this.dae.addBinaryExpr(op, dLeft, dRight);
      }
      if (!isOmcCompat) {
        if (op == (BinOp.Mul as u16)) {
          let dLeft = this.distributeDerExpr(leftId, isOmcCompat, depth + 1);
          let dRight = this.distributeDerExpr(rightId, isOmcCompat, depth + 1);
          let lZero = this.isZeroRealExpr(dLeft);
          let rZero = this.isZeroRealExpr(dRight);
          if (lZero && rZero) return dLeft;
          if (lZero) return this.dae.addBinaryExpr(BinOp.Mul as u16, leftId, dRight);
          if (rZero) return this.dae.addBinaryExpr(BinOp.Mul as u16, dLeft, rightId);
          return this.dae.addBinaryExpr(
            BinOp.Add as u16,
            this.dae.addBinaryExpr(BinOp.Mul as u16, dLeft, rightId),
            this.dae.addBinaryExpr(BinOp.Mul as u16, leftId, dRight),
          );
        }
        if (op == (BinOp.Div as u16)) {
          let dLeft = this.distributeDerExpr(leftId, isOmcCompat, depth + 1);
          let dRight = this.distributeDerExpr(rightId, isOmcCompat, depth + 1);
          let lZero = this.isZeroRealExpr(dLeft);
          let rZero = this.isZeroRealExpr(dRight);
          if (lZero && rZero) return dLeft;
          if (rZero) return this.dae.addBinaryExpr(BinOp.Div as u16, dLeft, rightId);
          let prodR = this.dae.addBinaryExpr(BinOp.Mul as u16, leftId, dRight);
          let num = lZero
            ? this.dae.addExpression(ExprKind.Negate, 0, prodR)
            : this.dae.addBinaryExpr(BinOp.Sub as u16, this.dae.addBinaryExpr(BinOp.Mul as u16, dLeft, rightId), prodR);
          let den = this.dae.addBinaryExpr(BinOp.Pow as u16, rightId, this.dae.addRealLiteral(2.0));
          return this.dae.addBinaryExpr(BinOp.Div as u16, num, den);
        }
        if (op == (BinOp.Pow as u16) && rightId < this.dae.exprCount) {
          let rk = this.dae.getExprKind(rightId);
          let hasExp = rk == ExprKind.RealLiteral || rk == ExprKind.IntLiteral;
          if (hasExp) {
            let expVal: f64 = rk == ExprKind.RealLiteral
              ? this.dae.getExprRealValue(rightId)
              : (this.dae.getExprData1(rightId) as i32) as f64;
            if (expVal == 0.0) return this.dae.addRealLiteral(0.0);
            let dLeft = this.distributeDerExpr(leftId, isOmcCompat, depth + 1);
            if (this.isZeroRealExpr(dLeft)) return dLeft;
            if (expVal == 1.0) return dLeft;
            let coeff = this.dae.addRealLiteral(expVal);
            let basePow = expVal == 2.0
              ? leftId
              : this.dae.addBinaryExpr(BinOp.Pow as u16, leftId, this.dae.addRealLiteral(expVal - 1.0));
            return this.dae.addBinaryExpr(
              BinOp.Mul as u16,
              this.dae.addBinaryExpr(BinOp.Mul as u16, coeff, basePow),
              dLeft,
            );
          }
        }
      }
    }
    return this.dae.addDer(exprId);
  }

  private isArrayConstOrParam(baseNameId: u32): boolean {
    let pool = this.dae.getStringPool();
    let baseLen = pool.stringLengths.get(baseNameId);
    let baseOff = pool.stringOffsets.get(baseNameId);
    for (let i: u32 = 0; i < this.dae.varCount; i++) {
      let varAcc = VarAccessor.at(this.dae.getVarData(), i);
      let vNameId = varAcc.nameId;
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
            return varAcc.variability == Variability.Constant || varAcc.variability == Variability.Parameter;
          }
        }
      }
    }
    return false;
  }

  private buildZeroArrayForShape(nameId: u32, dimIdx: u32, ndims: u32): u32 {
    let d = this.getArrayShapeDim(nameId, dimIdx);
    if (d == 0 || d > 10000) return 0xffffffff;
    let start = this.tempBuffer.length;
    for (let i: u32 = 0; i < d; i++) {
      let elemId = dimIdx < ndims ? this.buildZeroArrayForShape(nameId, dimIdx + 1, ndims) : this.dae.addRealLiteral(0.0);
      if (elemId == 0xffffffff) {
        this.tempBuffer.length = start;
        return 0xffffffff;
      }
      this.tempBuffer.push(elemId);
    }
    let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, d);
    this.tempBuffer.length = start;
    return ctorId;
  }

  visit(nodePtr: u32): u32 {
    if (nodePtr == 0) return 0xffffffff;
    return this.visitLoc(locMake(nodePtr, 0));
  }
}

