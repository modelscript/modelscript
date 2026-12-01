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

  isRealExpr(exprId: u32, depth: i32 = 0): boolean {
    if (depth > 32 || exprId >= this.dae.exprCount) return false;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.RealLiteral || kind == ExprKind.Der) return true;
    if (kind == ExprKind.Name) {
      let rawNameId = this.dae.getExprData1(exprId);
      let pool = this.dae.getStringPool();
      if (poolMatchesSimple(pool, rawNameId, "time")) return true;
      let nameId = this.resolveVarName(rawNameId);
      if (poolMatchesSimple(pool, nameId, "time")) return true;
      let v = this.dae.lookupVariableByName(nameId);
      if (v >= 0) return this.dae.getVarType(v as u32) == (VarType.Real as i32);
    }
    if (kind == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      if (op == (BinOp.Div as u16) || op == (BinOp.ElemDiv as u16) ||
          op == (BinOp.Pow as u16) || op == (BinOp.ElemPow as u16)) return true;
      let left = this.dae.getExprLeft(exprId);
      let right = this.dae.getExprRight(exprId);
      return this.isRealExpr(left, depth + 1) || this.isRealExpr(right, depth + 1);
    }
    if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
      return this.isRealExpr(this.dae.getExprLeft(exprId), depth + 1);
    }
    if (kind == ExprKind.ArrayCtor) {
      let count = this.dae.getExprData1(exprId);
      if (count > 0) {
        return this.isRealExpr(getArrayCtorElement(this.dae, exprId, 0), depth + 1);
      }
    }
    if (kind == ExprKind.Comprehension) {
      return this.isRealExpr(this.dae.getExprLeft(exprId), depth + 1);
    }
    if (kind == ExprKind.Subscript) {
      return this.isRealArrayName(this.dae.getExprData1(exprId));
    }
    if (kind == ExprKind.IfElse) {
      return this.isRealExpr(this.dae.getExprLeft(exprId), depth + 1) || this.isRealExpr(this.dae.getExprRight(exprId), depth + 1);
    }
    if (kind == ExprKind.Call) {
      if (this.inferComplexTypeId(exprId, depth + 1) != 0) return false;
      let fnId = this.dae.getExprData1(exprId);
      let pool = this.dae.getStringPool();
      if (poolMatchesSimple(pool, fnId, "sin") || poolMatchesSimple(pool, fnId, "cos") ||
          poolMatchesSimple(pool, fnId, "tan") || poolMatchesSimple(pool, fnId, "asin") ||
          poolMatchesSimple(pool, fnId, "acos") || poolMatchesSimple(pool, fnId, "atan") ||
          poolMatchesSimple(pool, fnId, "atan2") || poolMatchesSimple(pool, fnId, "sinh") ||
          poolMatchesSimple(pool, fnId, "cosh") || poolMatchesSimple(pool, fnId, "tanh") ||
          poolMatchesSimple(pool, fnId, "exp") || poolMatchesSimple(pool, fnId, "log") ||
          poolMatchesSimple(pool, fnId, "log10") || poolMatchesSimple(pool, fnId, "sqrt") ||
          poolMatchesSimple(pool, fnId, "zeros") || poolMatchesSimple(pool, fnId, "/*Real*/") ||
          poolMatchesSimple(pool, fnId, "Real") || poolMatchesSimple(pool, fnId, "delay") ||
          poolMatchesSimple(pool, fnId, "semiLinear")) {
        return true;
      }
      if (poolMatchesSimple(pool, fnId, "smooth")) {
        if (this.dae.getExprRight(exprId) >= 2) {
          return this.isRealExpr(this.dae.getExprLeft(exprId + 1), depth + 1);
        }
        return false;
      }
      if (poolMatchesSimple(pool, fnId, "previous") || poolMatchesSimple(pool, fnId, "hold") ||
          poolMatchesSimple(pool, fnId, "noEvent") || poolMatchesSimple(pool, fnId, "noClock") ||
          poolMatchesSimple(pool, fnId, "sample") || poolMatchesSimple(pool, fnId, "homotopy") ||
          poolMatchesSimple(pool, fnId, "subSample") || poolMatchesSimple(pool, fnId, "superSample") ||
          poolMatchesSimple(pool, fnId, "shiftSample") || poolMatchesSimple(pool, fnId, "backSample")) {
        if (this.dae.getExprRight(exprId) > 0) {
          return this.isRealExpr(this.dae.getExprLeft(exprId), depth + 1);
        }
        return false;
      }
      if (poolMatchesSimple(pool, fnId, "abs") || poolMatchesSimple(pool, fnId, "min") ||
          poolMatchesSimple(pool, fnId, "max") || poolMatchesSimple(pool, fnId, "div") ||
          poolMatchesSimple(pool, fnId, "mod") || poolMatchesSimple(pool, fnId, "rem") ||
          poolMatchesSimple(pool, fnId, "pre")) {
        let argCount = this.dae.getExprRight(exprId);
        if (argCount > 0) {
          if (this.isRealExpr(this.dae.getExprLeft(exprId), depth + 1)) return true;
          for (let i: u32 = 1; i < argCount; i++) {
            if (this.isRealExpr(this.dae.getExprLeft(exprId + i), depth + 1)) return true;
          }
          return false;
        }
      }
      if (poolMatchesSimple(pool, fnId, "integer") || poolMatchesSimple(pool, fnId, "Integer") ||
          poolMatchesSimple(pool, fnId, "sign") || poolMatchesSimple(pool, fnId, "size") ||
          poolMatchesSimple(pool, fnId, "ndims") || poolMatchesSimple(pool, fnId, "cardinality") ||
          poolMatchesSimple(pool, fnId, "edge") || poolMatchesSimple(pool, fnId, "change") ||
          poolMatchesSimple(pool, fnId, "initial") || poolMatchesSimple(pool, fnId, "terminal") ||
          poolMatchesSimple(pool, fnId, "String") || poolMatchesSimple(pool, fnId, "Boolean") ||
          poolMatchesSimple(pool, fnId, "assert") || poolMatchesSimple(pool, fnId, "reinit") ||
          poolMatchesSimple(pool, fnId, "terminate") || poolMatchesSimple(pool, fnId, "fill") ||
          poolMatchesSimple(pool, fnId, "ones") || poolMatchesSimple(pool, fnId, "cat") ||
          poolMatchesSimple(pool, fnId, "sum") || poolMatchesSimple(pool, fnId, "product") ||
          poolMatchesSimple(pool, fnId, "transpose") || poolMatchesSimple(pool, fnId, "cross") ||
          poolMatchesSimple(pool, fnId, "skew") || poolMatchesSimple(pool, fnId, "identity") ||
          poolMatchesSimple(pool, fnId, "diagonal") || poolMatchesSimple(pool, fnId, "linspace") ||
          poolMatchesSimple(pool, fnId, "vector") || poolMatchesSimple(pool, fnId, "matrix") ||
          poolMatchesSimple(pool, fnId, "scalar") || poolMatchesSimple(pool, fnId, "inStream") ||
          poolMatchesSimple(pool, fnId, "actualStream") ||
          poolMatchesSimple(pool, fnId, "spatialDistribution")) {
        return false;
      }
      if (this.flattenerPtr != 0) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnId, pool);
        if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnId, pool);
        if (!locIsNull(fnLoc)) {
          let outClause = findFunctionOutputCompClause(fnLoc);
          if (!locIsNull(outClause)) {
            let ts = locFindDescendant(outClause, SyntaxType.TYPE_SPECIFIER);
            if (!locIsNull(ts) && locMatches(ts, "Real")) return true;
          }
        }
      }
    }
    return false;
  }

  /** True when `nameExprId` is a Name whose scalar or first array element is Real-typed. */
  isRealArrayName(nameExprId: u32): boolean {
    if (nameExprId >= this.dae.exprCount) return false;
    if (this.dae.getExprKind(nameExprId) != ExprKind.Name) return false;
    let pool = this.dae.getStringPool();
    let nameId = this.resolveVarName(this.dae.getExprData1(nameExprId));
    let v = this.dae.lookupVariableByName(nameId);
    if (v < 0) v = this.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, 1));
    if (v < 0) v = this.dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, 1));
    if (v < 0) return false;
    return this.dae.getVarType(v as u32) == (VarType.Real as i32);
  }

  /** Subscript expressions that the scalar-element path can evaluate on its own. */
  isConstIndexExpr(exprId: u32): boolean {
    if (exprId >= this.dae.exprCount) return false;
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.IntLiteral || k == ExprKind.Colon || k == ExprKind.BoolLiteral || k == ExprKind.EnumLiteral) {
      return true;
    }
    if (k == ExprKind.ArrayCtor) {
      let count = this.dae.getExprData1(exprId);
      for (let i: u32 = 0; i < count; i++) {
        if (!this.isConstIndexExpr(getArrayCtorElement(this.dae, exprId, i))) return false;
      }
      return true;
    }
    return false;
  }

  /**
   * Lowers `base[s1, ..., sn]` to an `ExprKind.Subscript` node when at least one
   * subscript is not a compile-time constant (e.g. a `for`-statement iterator).
   * Only a trailing subscript group is supported (`a.b[i]`, not `a[i].b`).
   * Returns 0xffffffff when the scalar-element path should handle the reference.
   */
  tryLowerSymbolicRef(refLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 {
    if (locOffset(subLoc) + locLen(subLoc) != locOffset(refLoc) + locLen(refLoc)) return 0xffffffff;
    let baseId = this.symbolicRefBaseName(refLoc, subLoc, pool, 0);
    if (baseId == 0 || baseId == 0xffffffff) return 0xffffffff;
    let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
    let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, baseId) : baseId;
    fullBaseId = this.resolveVarName(fullBaseId);
    if (prefixId != 0 && !this.nameExistsAsVarOrArray(fullBaseId)) {
      let unprefixed = this.resolveVarName(baseId);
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

    let subStart = this.tempBuffer.length;
    this.collectSymbolicSubscripts(subLoc, fullBaseId, subStart);
    let subCount = this.tempBuffer.length - subStart;
    let symbolic = false;
    for (let i: u32 = 0; i < subCount; i++) {
      let sid = this.tempBuffer.get(subStart + i);
      if (sid == 0xffffffff) {
        this.tempBuffer.length = subStart;
        return 0xffffffff;
      }
      if (!this.isConstIndexExpr(sid)) symbolic = true;
    }
    if (subCount == 0) {
      this.tempBuffer.length = subStart;
      return 0xffffffff;
    }
    if (!this.nameExistsAsVarOrArray(fullBaseId) && this.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
      let lookupNameId = baseId;
      let aliased = fl.resolveImportAlias(fl.currentClassLoc, lookupNameId, pool);
      if (aliased != 0) lookupNameId = aliased;
      let pkgLoc: u64 = 0;
      let constId: u32 = lookupNameId;
      if (pool.hasDot(lookupNameId)) {
        let pkgId = pool.getParentPrefix(lookupNameId);
        constId = getPathLastPart(pool, lookupNameId);
        pkgLoc = fl.findClassLoc(fl.currentClassLoc, pkgId, pool);
        if (locIsNull(pkgLoc)) pkgLoc = fl.findClassLoc(fl.rootProgramLoc, pkgId, pool);
      } else {
        let encPkg = fl.currentClassLoc;
        while (!locIsNull(encPkg)) {
          encPkg = findEnclosingClassDefinitionLoc(fl.rootProgramLoc, encPkg);
          if (!locIsNull(encPkg) && isPackageClassLoc(encPkg)) {
            if (!locIsNull(findConstantBindingLocInPackage(encPkg, constId, pool))) {
              pkgLoc = encPkg;
              break;
            }
          }
        }
      }
      if (!locIsNull(pkgLoc) && isPackageClassLoc(pkgLoc)) {
        let bindLoc = findConstantBindingLocInPackage(pkgLoc, constId, pool);
        if (!locIsNull(bindLoc)) {
          let prevClassLoc = fl.currentClassLoc;
          let prevScope = this.scopeStackPtr;
          let prevFlScope = fl.scopeStackPtr;
          fl.currentClassLoc = pkgLoc;
          this.scopeStackPtr = 0;
          fl.scopeStackPtr = 0;
          let constExprId = this.visitLoc(bindLoc);
          fl.currentClassLoc = prevClassLoc;
          this.scopeStackPtr = prevScope;
          fl.scopeStackPtr = prevFlScope;
          if (constExprId != 0xffffffff && this.dae.getExprKind(constExprId) == ExprKind.ArrayCtor) {
            if (getArrayCtorRank(this.dae, constExprId) == subCount + 1 && getArrayCtorCount(this.dae, constExprId) == 1) {
              constExprId = getArrayCtorElement(this.dae, constExprId, 0);
            }
            let remStart: u32 = 0;
            while (remStart < subCount && constExprId != 0xffffffff && this.dae.getExprKind(constExprId) == ExprKind.ArrayCtor) {
              let sId = this.tempBuffer.get(subStart + remStart);
              let sk = this.dae.getExprKind(sId);
              if (sk != ExprKind.IntLiteral && sk != ExprKind.EnumLiteral) break;
              let idx = this.dae.getExprData1(sId) as i32;
              let cnt = getArrayCtorCount(this.dae, constExprId) as i32;
              if (idx < 1 || idx > cnt) break;
              constExprId = getArrayCtorElement(this.dae, constExprId, (idx - 1) as u32);
              remStart++;
            }
            if (constExprId != 0xffffffff) {
              if (remStart == subCount) {
                this.tempBuffer.length = subStart;
                return constExprId;
              }
              if (symbolic) {
                let firstPkg = this.dae.addExpression(ExprKind.Subscript, constExprId, this.tempBuffer.get(subStart + remStart), subCount - remStart);
                for (let i: u32 = remStart + 1; i < subCount; i++) {
                  this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(subStart + i), 0);
                }
                this.tempBuffer.length = subStart;
                return firstPkg;
              }
            }
          }
        }
      }
    }
    if (!symbolic) {
      this.tempBuffer.length = subStart;
      return 0xffffffff;
    }
    let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
    let first = this.dae.addExpression(ExprKind.Subscript, baseExpr, this.tempBuffer.get(subStart), subCount);
    for (let i: u32 = 1; i < subCount; i++) {
      this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(subStart + i), 0);
    }
    this.tempBuffer.length = subStart;
    return first;
  }

  /**
   * Dotted name of `refLoc` excluding its trailing subscript group `targetSubLoc`.
   * Returns 0xffffffff when another (non-trailing) subscript group is present.
   */
  private symbolicRefBaseName(nodeLoc: u64, targetSubLoc: u64, pool: ArenaStringPool, acc: u32): u32 {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let ct = locType(ch);
      if (ct == SyntaxType.ARRAY_SUBSCRIPTS) {
        if (ch != targetSubLoc && locLen(ch) > 0) return 0xffffffff;
      } else if (ct == SyntaxType.IDENTIFIER || ct == SyntaxType.TOKEN_IDENTIFIER_ALT) {
        let partId = locIntern(pool, ch);
        acc = acc == 0 ? partId : pool.concatIds(acc, partId);
      } else if (locChildCount(ch) > 0) {
        acc = this.symbolicRefBaseName(ch, targetSubLoc, pool, acc);
        if (acc == 0xffffffff) return acc;
      }
      ch = locNextSibling(ch);
    }
    return acc;
  }

  private nameExistsAsVarOrArray(nameId: u32): boolean {
    if (this.dae.lookupVariableByName(nameId) >= 0) return true;
    if (this.flattenerPtr != 0 && changetype<ModelicaFlattener>(this.flattenerPtr).hasArrayShape(nameId)) return true;
    let pool = this.dae.getStringPool();
    if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, 1)) >= 0) return true;
    return this.dae.lookupVariableByName(concatArrayIndex2D(pool, nameId, 1, 1)) >= 0;
  }

  private exprContainsDer(eid: u32, depth: i32 = 0): boolean {
    if (eid >= this.dae.exprCount || depth > 24) return false;
    let k = this.dae.getExprKind(eid);
    let pool = this.dae.getStringPool();
    if (k == ExprKind.Der) return true;
    if (k == ExprKind.Call) {
      if (poolMatchesSimple(pool, this.dae.getExprData1(eid), "der")) return true;
      let argc = this.dae.getExprRight(eid);
      for (let i: u32 = 0; i < argc; i++) {
        if (this.exprContainsDer(this.dae.getCallArgExprId(eid, i), depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Pre) {
      return this.exprContainsDer(k == ExprKind.Pre ? this.dae.getExprData1(eid) : this.dae.getExprLeft(eid), depth + 1);
    }
    if (k == ExprKind.Binary || k == ExprKind.IfElse) {
      if (k == ExprKind.IfElse && this.exprContainsDer(this.dae.getExprData1(eid), depth + 1)) return true;
      return this.exprContainsDer(this.dae.getExprLeft(eid), depth + 1) ||
        this.exprContainsDer(this.dae.getExprRight(eid), depth + 1);
    }
    if (k == ExprKind.ArrayCtor) {
      let cnt = getArrayCtorCount(this.dae, eid);
      for (let i: u32 = 0; i < cnt; i++) {
        if (this.exprContainsDer(getArrayCtorElement(this.dae, eid, i), depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Subscript) {
      if (this.exprContainsDer(this.dae.getExprData1(eid), depth + 1)) return true;
      let sc = this.dae.getExprRight(eid);
      for (let i: u32 = 0; i < sc; i++) {
        let si = i == 0 ? this.dae.getExprLeft(eid) : this.dae.getExprLeft(eid + i);
        if (this.exprContainsDer(si, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

  private lookupVarIdxFlexible(nameId: u32): i32 {
    let resolved = this.resolveVarName(nameId);
    let v = this.dae.lookupVariableByName(resolved);
    if (v >= 0) return v;
    v = this.dae.lookupVariableByName(nameId);
    if (v >= 0) return v;
    if (this.scopeStackPtr != 0) {
      let pfx = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
      if (pfx != 0) {
        let pool = this.dae.getStringPool();
        v = this.dae.lookupVariableByName(this.resolveVarName(pool.concatIds(pfx, nameId)));
      }
    }
    return v;
  }

  private tryResolveConstEnumExpr(sid: u32): u32 {
    if (sid >= this.dae.exprCount || this.dae.getExprKind(sid) != ExprKind.Name) return 0xffffffff;
    let curV = this.lookupVarIdxFlexible(this.dae.getExprData1(sid));
    let resolvedEnum: u32 = 0xffffffff;
    for (let hops: i32 = 0; hops < 6 && curV >= 0; hops++) {
      let va = VarAccessor.at(this.dae.getVarData(), curV as u32);
      if (va.varType != VarType.Enumeration) break;
      if (va.variability != Variability.Constant && va.variability != Variability.Parameter) break;
      let bExpr = this.dae.getVarAttrExpr(curV as u32, VarAttrKind.Binding as u32);
      if (bExpr == 0xffffffff || bExpr >= this.dae.exprCount) break;
      let bk = this.dae.getExprKind(bExpr);
      if (bk == ExprKind.EnumLiteral) {
        resolvedEnum = bExpr;
        break;
      }
      if (bk == ExprKind.Name) {
        let nextV = this.lookupVarIdxFlexible(this.dae.getExprData1(bExpr));
        if (nextV < 0 || nextV == curV) break;
        curV = nextV;
        continue;
      }
      break;
    }
    if (resolvedEnum != 0xffffffff && isOmcNewInst()) {
      let markV = this.lookupVarIdxFlexible(this.dae.getExprData1(sid));
      for (let hops: i32 = 0; hops < 6 && markV >= 0; hops++) {
        let va = VarAccessor.at(this.dae.getVarData(), markV as u32);
        if (va.variability == Variability.Parameter) {
          va.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
        }
        let bExpr = this.dae.getVarAttrExpr(markV as u32, VarAttrKind.Binding as u32);
        if (bExpr == 0xffffffff || bExpr >= this.dae.exprCount || this.dae.getExprKind(bExpr) != ExprKind.Name) break;
        let nextV = this.lookupVarIdxFlexible(this.dae.getExprData1(bExpr));
        if (nextV < 0 || nextV == markV) break;
        markV = nextV;
      }
    }
    return resolvedEnum;
  }

  private collectSymbolicSubscripts(nodeLoc: u64, baseNameId: u32, subStart: u32): void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locType(ch) == SyntaxType.SUBSCRIPT) {
        let onlyCh = locFirstNonEmptyChild(ch);
        if (locMatches(ch, ":") || (!locIsNull(onlyCh) && locMatches(onlyCh, ":") && locIsNull(locNextNonEmptySibling(onlyCh)))) {
          this.tempBuffer.push(this.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff));
        } else {
          let dimIdx = this.tempBuffer.length - subStart + 1;
          let prevEnd = this.currentDimEnd;
          this.currentDimEnd = this.getArrayShapeDim(baseNameId, dimIdx) as i32;
          let sid = this.visitLoc(ch);
          this.currentDimEnd = prevEnd;
          if (!this.isConstIndexExpr(sid)) {
            let enumSid = this.tryResolveConstEnumExpr(sid);
            if (enumSid != 0xffffffff) {
              sid = enumSid;
            } else {
              let cVal = this.evalConstIntArg(sid);
              if (cVal > 0) sid = this.dae.addIntLiteral(cVal);
            }
          }
          this.tempBuffer.push(sid);
        }
      } else if (locChildCount(ch) > 0) {
        this.collectSymbolicSubscripts(ch, baseNameId, subStart);
      }
      ch = locNextSibling(ch);
    }
  }

  castToReal(exprId: u32): u32 {
    if (exprId >= this.dae.exprCount) return exprId;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.IntLiteral) {
      let val = this.dae.getExprData1(exprId) as i32;
      return this.dae.addRealLiteral(val as f64);
    }
    if (kind == ExprKind.ArrayCtor) {
      let count = this.dae.getExprData1(exprId);
      if (count == 0) return exprId;
      let start = this.tempBuffer.length;
      for (let i: u32 = 0; i < count; i++) {
        this.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < count; i++) {
        this.tempBuffer.set(start + i, this.castToReal(getArrayCtorElement(this.dae, exprId, i)));
      }
      let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, count);
      this.tempBuffer.length = start;
      return res;
    }
    if (kind == ExprKind.IfElse) {
      let cond = this.dae.getExprData1(exprId);
      let thenExpr = this.castToReal(this.dae.getExprLeft(exprId));
      let elseExpr = this.castToReal(this.dae.getExprRight(exprId));
      return this.dae.addIfElse(cond, thenExpr, elseExpr);
    }
    return exprId;
  }

  isIntExpr(exprId: u32): boolean {
    if (exprId >= this.dae.exprCount) return false;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.IntLiteral) return true;
    if (kind == ExprKind.Name) {
      let rawNameId = this.dae.getExprData1(exprId);
      let nameId = this.resolveVarName(rawNameId);
      let v = this.dae.lookupVariableByName(nameId);
      if (v >= 0) return this.dae.getVarType(v as u32) == (VarType.Integer as i32);
      let lv = this.getLoopVar(rawNameId);
      if (lv != 0xffffffff && this.dae.getExprKind(lv) == ExprKind.Name) return true;
      return false;
    }
    if (kind == ExprKind.Call) {
      let fnNameId = this.dae.getExprData1(exprId);
      let pool = this.dae.getStringPool();
      if (
        poolMatchesSimple(pool, fnNameId, "integer") ||
        poolMatchesSimple(pool, fnNameId, "Integer") ||
        poolMatchesSimple(pool, fnNameId, "sign") ||
        poolMatchesSimple(pool, fnNameId, "size") ||
        poolMatchesSimple(pool, fnNameId, "ndims") ||
        poolMatchesSimple(pool, fnNameId, "cardinality") ||
        poolMatchesSimple(pool, fnNameId, "div")
      ) {
        return true;
      }
      if (poolMatchesSimple(pool, fnNameId, "noEvent") && this.dae.getExprRight(exprId) == 1) {
        let a0 = this.dae.getExprLeft(exprId);
        return a0 != 0xffffffff && this.isIntExpr(a0);
      }
      if (
        poolMatchesSimple(pool, fnNameId, "pre") ||
        poolMatchesSimple(pool, fnNameId, "previous") ||
        poolMatchesSimple(pool, fnNameId, "hold") ||
        poolMatchesSimple(pool, fnNameId, "noClock") ||
        poolMatchesSimple(pool, fnNameId, "sample") ||
        poolMatchesSimple(pool, fnNameId, "subSample") ||
        poolMatchesSimple(pool, fnNameId, "superSample") ||
        poolMatchesSimple(pool, fnNameId, "shiftSample") ||
        poolMatchesSimple(pool, fnNameId, "backSample")
      ) {
        let a0 = this.dae.getExprLeft(exprId);
        return a0 != 0xffffffff && this.isIntExpr(a0);
      }
      if (this.flattenerPtr != 0) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
        if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnNameId, pool);
        if (!locIsNull(fnLoc)) {
          let outClause = findFunctionOutputCompClause(fnLoc);
          if (!locIsNull(outClause)) {
            let ts = locFindDescendant(outClause, SyntaxType.TYPE_SPECIFIER);
            if (!locIsNull(ts) && locMatches(ts, "Integer")) return true;
          }
        }
      }
      return false;
    }
    if (kind == ExprKind.Unary || kind == ExprKind.Negate || kind == ExprKind.Pre) {
      return this.isIntExpr(this.dae.getExprLeft(exprId));
    }
    if (kind == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      if (op == (BinOp.Add as u16) || op == (BinOp.Sub as u16) || op == (BinOp.Mul as u16) ||
          op == (BinOp.ElemAdd as u16) || op == (BinOp.ElemSub as u16) || op == (BinOp.ElemMul as u16)) {
        return this.isIntExpr(this.dae.getExprLeft(exprId)) && this.isIntExpr(this.dae.getExprRight(exprId));
      }
      return false;
    }
    if (kind == ExprKind.IfElse) {
      return this.isIntExpr(this.dae.getExprLeft(exprId)) && this.isIntExpr(this.dae.getExprRight(exprId));
    }
    return false;
  }

  wrapRealCast(exprId: u32): u32 {
    if (exprId >= this.dae.exprCount || this.isRealExpr(exprId)) return exprId;
    if (this.dae.getExprKind(exprId) == ExprKind.ArrayCtor) {
      let count = this.dae.getExprData1(exprId);
      if (count == 0) return exprId;
      let start = this.tempBuffer.length;
      for (let i: u32 = 0; i < count; i++) this.tempBuffer.push(0);
      let anyChanged = false;
      for (let i: u32 = 0; i < count; i++) {
        let origElem = getArrayCtorElement(this.dae, exprId, i);
        let wrappedElem = this.wrapRealCast(origElem);
        if (wrappedElem != origElem) anyChanged = true;
        this.tempBuffer.set(start + i, wrappedElem);
      }
      if (!anyChanged) {
        this.tempBuffer.length = start;
        return exprId;
      }
      let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, count);
      this.tempBuffer.length = start;
      return res;
    }
    let castExpr = this.castToReal(exprId);
    if (castExpr != exprId) return castExpr;
    if (this.isIntExpr(exprId)) {
      let castId = internStaticString(this.dae.getStringPool(), "/*Real*/");
      return this.dae.addExpression(ExprKind.Call, castId, exprId, 1);
    }
    return exprId;
  }

  castToInt(exprId: u32): u32 {
    if (exprId >= this.dae.exprCount) return exprId;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.RealLiteral) {
      let val = this.dae.getExprRealValue(exprId);
      if (Math.floor(val) == val) {
        return this.dae.addIntLiteral(val as i32);
      }
      return exprId;
    }
    if (kind == ExprKind.ArrayCtor) {
      let count = this.dae.getExprData1(exprId);
      if (count == 0) return exprId;
      let start = this.tempBuffer.length;
      for (let i: u32 = 0; i < count; i++) {
        this.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < count; i++) {
        this.tempBuffer.set(start + i, this.castToInt(getArrayCtorElement(this.dae, exprId, i)));
      }
      let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, count);
      this.tempBuffer.length = start;
      return res;
    }
    if (kind == ExprKind.IfElse) {
      let cond = this.dae.getExprData1(exprId);
      let thenExpr = this.castToInt(this.dae.getExprLeft(exprId));
      let elseExpr = this.castToInt(this.dae.getExprRight(exprId));
      return this.dae.addIfElse(cond, thenExpr, elseExpr);
    }
    return exprId;
  }

  tryEvalConstInt(exprId: u32, depth: i32 = 0): i64 {
    if (exprId >= this.dae.exprCount || depth > 20) return 0x7fffffffffffffff;
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.IntLiteral) {
      return (this.dae.getExprData1(exprId) as i32) as i64;
    }
    if (k == ExprKind.Name) {
      let rawNameId = this.dae.getExprData1(exprId);
      if (this.scopeStackPtr != 0) {
        let modVal = changetype<ScopeStack>(this.scopeStackPtr).lookup(rawNameId);
        if (modVal != 0xffffffff && modVal != exprId) {
          let mVal = this.tryEvalConstInt(modVal, depth + 1);
          if (mVal != 0x7fffffffffffffff) return mVal;
        }
      }
      let nameId = this.resolveVarName(rawNameId);
      let vIdx = this.dae.lookupVariableByName(nameId);
      if (vIdx >= 0) {
        let va = VarAccessor.at(this.dae.getVarData(), vIdx as u32);
        let vVar = va.variability;
        if ((vVar == Variability.Parameter || vVar == Variability.Constant) && va.varType == (VarType.Integer as i32)) {
          let bExpr = this.dae.getVarAttrExpr(vIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff) {
            let bVal = this.tryEvalConstInt(bExpr, depth + 1);
            if (bVal != 0x7fffffffffffffff) return bVal;
            if (this.flattenerPtr != 0) {
              let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
              if (fl.evalConstScalar(bExpr, depth + 1, false, false, false, true)) {
                let sv = fl.scalarOutVal;
                if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
                  return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
                }
              }
            }
            return 0x7fffffffffffffff;
          }
          return (va.startValue as i32) as i64;
        }
      }
      if (this.flattenerPtr != 0) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        if (fl.evalConstScalar(exprId, depth + 1)) {
          let sv = fl.scalarOutVal;
          if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
            return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
          }
        }
      }
      return 0x7fffffffffffffff;
    }
    if (k == ExprKind.Negate) {
      let v = this.tryEvalConstInt(this.dae.getExprLeft(exprId), depth + 1);
      return v != 0x7fffffffffffffff ? -v : 0x7fffffffffffffff;
    }
    if (k == ExprKind.Unary) {
      let op = this.dae.getExprData1(exprId) as u16;
      if (op == (UnaryOp.Negate as u16)) {
        let v = this.tryEvalConstInt(this.dae.getExprLeft(exprId), depth + 1);
        return v != 0x7fffffffffffffff ? -v : 0x7fffffffffffffff;
      }
      return 0x7fffffffffffffff;
    }
    if (k == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      if (op == (BinOp.Add as u16) || op == (BinOp.Sub as u16) || op == (BinOp.Mul as u16)) {
        let v0 = this.tryEvalConstInt(this.dae.getExprLeft(exprId), depth + 1);
        let v1 = this.tryEvalConstInt(this.dae.getExprRight(exprId), depth + 1);
        if (v0 != 0x7fffffffffffffff && v1 != 0x7fffffffffffffff) {
          if (op == (BinOp.Add as u16)) return v0 + v1;
          if (op == (BinOp.Sub as u16)) return v0 - v1;
          return v0 * v1;
        }
      }
      return 0x7fffffffffffffff;
    }
    if (k == ExprKind.Call) {
      let pool = this.dae.getStringPool();
      let fnId = this.dae.getExprData1(exprId);
      let argCount = this.dae.getExprRight(exprId);
      if (argCount == 2 && (poolMatchesSimple(pool, fnId, "min") || poolMatchesSimple(pool, fnId, "max"))) {
        let v0 = this.tryEvalConstInt(this.dae.getCallArgExprId(exprId, 0), depth + 1);
        let v1 = this.tryEvalConstInt(this.dae.getCallArgExprId(exprId, 1), depth + 1);
        if (v0 != 0x7fffffffffffffff && v1 != 0x7fffffffffffffff) {
          return poolMatchesSimple(pool, fnId, "min") ? (v0 < v1 ? v0 : v1) : (v0 > v1 ? v0 : v1);
        }
      }
    }
    if (this.flattenerPtr != 0) {
      let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
      if (fl.evalConstScalar(exprId, depth + 1)) {
        let sv = fl.scalarOutVal;
        if (isFinite<f64>(sv) && sv >= -2147483648.0 && sv <= 2147483647.0) {
          return Math.floor(sv + (sv >= 0.0 ? 1e-9 : -1e-9)) as i64;
        }
      }
    }
    return 0x7fffffffffffffff;
  }

  evalConstIntArg(exprId: u32): i32 {
    let v = this.tryEvalConstInt(exprId, 0);
    if (v == 0x7fffffffffffffff || v < 0) return -1;
    return v as i32;
  }

  areExprsEqual(id1: u32, id2: u32): boolean {
    if (id1 == id2) return true;
    if (id1 >= this.dae.exprCount || id2 >= this.dae.exprCount) return false;
    let k1 = this.dae.getExprKind(id1);
    let k2 = this.dae.getExprKind(id2);
    if (k1 != k2) {
      if ((k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral) &&
          (k2 == ExprKind.RealLiteral || k2 == ExprKind.IntLiteral)) {
        let v1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(id1) : ((this.dae.getExprData1(id1) as i32) as f64);
        let v2 = k2 == ExprKind.RealLiteral ? this.dae.getExprRealValue(id2) : ((this.dae.getExprData1(id2) as i32) as f64);
        return v1 == v2;
      }
      return false;
    }
    if (k1 == ExprKind.IntLiteral || k1 == ExprKind.BoolLiteral) {
      return this.dae.getExprData1(id1) == this.dae.getExprData1(id2);
    }
    if (k1 == ExprKind.RealLiteral) {
      return this.dae.getExprRealValue(id1) == this.dae.getExprRealValue(id2);
    }
    if (k1 == ExprKind.Name || k1 == ExprKind.StringLiteral) {
      return this.dae.getExprData1(id1) == this.dae.getExprData1(id2);
    }
    if (k1 == ExprKind.Unary || k1 == ExprKind.Negate || k1 == ExprKind.Der || k1 == ExprKind.Pre) {
      return this.dae.getExprData1(id1) == this.dae.getExprData1(id2) &&
        this.areExprsEqual(this.dae.getExprLeft(id1), this.dae.getExprLeft(id2));
    }
    if (k1 == ExprKind.Binary) {
      let op1 = this.dae.getExprData1(id1);
      let op2 = this.dae.getExprData1(id2);
      if (op1 != op2) return false;
      let l1 = this.dae.getExprLeft(id1);
      let r1 = this.dae.getExprRight(id1);
      let l2 = this.dae.getExprLeft(id2);
      let r2 = this.dae.getExprRight(id2);
      if (this.areExprsEqual(l1, l2) && this.areExprsEqual(r1, r2)) return true;
      if (op1 == (BinOp.Add as u32) || op1 == (BinOp.Mul as u32) ||
          op1 == (BinOp.ElemAdd as u32) || op1 == (BinOp.ElemMul as u32)) {
        return this.areExprsEqual(l1, r2) && this.areExprsEqual(r1, l2);
      }
      return false;
    }
    if (k1 == ExprKind.Call) {
      if (this.dae.getExprData1(id1) != this.dae.getExprData1(id2)) return false;
      let cnt1 = this.dae.getExprRight(id1);
      let cnt2 = this.dae.getExprRight(id2);
      if (cnt1 != cnt2) return false;
      for (let i: u32 = 0; i < cnt1; i++) {
        let a1 = i == 0 ? this.dae.getExprLeft(id1) : this.dae.getExprLeft(id1 + i);
        let a2 = i == 0 ? this.dae.getExprLeft(id2) : this.dae.getExprLeft(id2 + i);
        if (!this.areExprsEqual(a1, a2)) return false;
      }
      return true;
    }
    return false;
  }

  matrixPower(left: u32, powVal: i64): u32 {
    let N = this.dae.getExprData1(left);
    if (N == 0) return left;
    let firstRow = getArrayCtorElement(this.dae, left, 0);
    let M = this.dae.getExprData1(firstRow);
    if (N != M) return 0xffffffff;

    if (powVal == 0) {
      let rowsStart = this.tempBuffer.length;
      for (let i: u32 = 0; i < N; i++) {
        this.tempBuffer.push(0);
      }
      for (let i: u32 = 0; i < N; i++) {
        let colsStart = this.tempBuffer.length;
        for (let j: u32 = 0; j < N; j++) {
          this.tempBuffer.push(this.dae.addRealLiteral(i == j ? 1.0 : 0.0));
        }
        let rowId = addArrayCtorFromChunked(this.dae, this.tempBuffer, colsStart, N);
        this.tempBuffer.length = colsStart;
        this.tempBuffer.set(rowsStart + i, rowId);
      }
      let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowsStart, N);
      this.tempBuffer.length = rowsStart;
      return res;
    }
    if (powVal == 1) {
      return left;
    }
    if (powVal == 2) {
      return this.matrixMul(left, left);
    }
    let cur = left;
    for (let p: i64 = 2; p <= powVal; p++) {
      cur = this.matrixMul(cur, left);
    }
    return cur;
  }

  matrixMul(left: u32, right: u32): u32 {
    let N = this.dae.getExprData1(left);
    if (N == 0) return this.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
    let firstL = getArrayCtorElement(this.dae, left, 0);
    let K = this.dae.getExprData1(firstL);
    let rRows = this.dae.getExprData1(right);
    if (K != rRows) return 0xffffffff;
    let M: u32 = 0;
    if (rRows == 0) {
      let protoR = this.dae.getExprLeft(right);
      if (protoR != 0xffffffff && this.dae.getExprKind(protoR) == ExprKind.ArrayCtor) {
        M = this.dae.getExprData1(protoR);
      } else {
        return 0xffffffff;
      }
    } else {
      let firstR = getArrayCtorElement(this.dae, right, 0);
      M = this.dae.getExprData1(firstR);
    }

    let resRowsStart = this.tempBuffer.length;
    for (let i: u32 = 0; i < N; i++) {
      this.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < N; i++) {
      let lRowI = getArrayCtorElement(this.dae, left, i);
      let rowColsStart = this.tempBuffer.length;
      for (let j: u32 = 0; j < M; j++) {
        this.tempBuffer.push(0);
      }
      for (let j: u32 = 0; j < M; j++) {
        let sumExpr: u32 = 0xffffffff;
        for (let k: u32 = 0; k < K; k++) {
          let a_ik = getArrayCtorElement(this.dae, lRowI, k);
          let rRowK = getArrayCtorElement(this.dae, right, k);
          let b_kj = getArrayCtorElement(this.dae, rRowK, j);
          let term = this.lowerBinary(BinOp.Mul as u16, a_ik, b_kj);
          if (sumExpr == 0xffffffff) {
            sumExpr = term;
          } else {
            sumExpr = this.lowerBinary(BinOp.Add as u16, sumExpr, term);
          }
        }
        this.tempBuffer.set(rowColsStart + j, sumExpr != 0xffffffff ? sumExpr : this.dae.addRealLiteral(0.0));
      }
      let rowId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowColsStart, M);
      this.tempBuffer.length = rowColsStart;
      this.tempBuffer.set(resRowsStart + i, rowId);
    }
    let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, resRowsStart, N);
    this.tempBuffer.length = resRowsStart;
    return res;
  }

  matrixVectorMul(left: u32, right: u32): u32 {
    let N = this.dae.getExprData1(left);
    let firstL = getArrayCtorElement(this.dae, left, 0);
    let K = this.dae.getExprData1(firstL);
    let rLen = this.dae.getExprData1(right);
    if (K != rLen || N == 0) return 0xffffffff;

    let resStart = this.tempBuffer.length;
    for (let i: u32 = 0; i < N; i++) {
      this.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < N; i++) {
      let lRowI = getArrayCtorElement(this.dae, left, i);
      let sumExpr: u32 = 0xffffffff;
      for (let k: u32 = 0; k < K; k++) {
        let a_ik = getArrayCtorElement(this.dae, lRowI, k);
        let b_k = getArrayCtorElement(this.dae, right, k);
        let term = this.lowerBinary(BinOp.Mul as u16, a_ik, b_k);
        if (sumExpr == 0xffffffff) {
          sumExpr = term;
        } else {
          sumExpr = this.lowerBinary(BinOp.Add as u16, sumExpr, term);
        }
      }
      this.tempBuffer.set(resStart + i, sumExpr != 0xffffffff ? sumExpr : this.dae.addRealLiteral(0.0));
    }
    let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, N);
    this.tempBuffer.length = resStart;
    return res;
  }

  vectorMatrixMul(left: u32, right: u32): u32 {
    let K = this.dae.getExprData1(left);
    let rRows = this.dae.getExprData1(right);
    if (K != rRows || K == 0) return 0xffffffff;
    let firstR = getArrayCtorElement(this.dae, right, 0);
    let M = this.dae.getExprData1(firstR);

    let resStart = this.tempBuffer.length;
    for (let j: u32 = 0; j < M; j++) {
      this.tempBuffer.push(0);
    }
    for (let j: u32 = 0; j < M; j++) {
      let sumExpr: u32 = 0xffffffff;
      for (let k: u32 = 0; k < K; k++) {
        let a_k = getArrayCtorElement(this.dae, left, k);
        let rRowK = getArrayCtorElement(this.dae, right, k);
        let b_kj = getArrayCtorElement(this.dae, rRowK, j);
        let term = this.lowerBinary(BinOp.Mul as u16, a_k, b_kj);
        if (sumExpr == 0xffffffff) {
          sumExpr = term;
        } else {
          sumExpr = this.lowerBinary(BinOp.Add as u16, sumExpr, term);
        }
      }
      this.tempBuffer.set(resStart + j, sumExpr != 0xffffffff ? sumExpr : this.dae.addRealLiteral(0.0));
    }
    let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, M);
    this.tempBuffer.length = resStart;
    return res;
  }

  vectorDotMul(left: u32, right: u32): u32 {
    let K = this.dae.getExprData1(left);
    let rLen = this.dae.getExprData1(right);
    if (K != rLen) return 0xffffffff;

    let sumExpr: u32 = 0xffffffff;
    for (let k: u32 = 0; k < K; k++) {
      let a_k = getArrayCtorElement(this.dae, left, k);
      let b_k = getArrayCtorElement(this.dae, right, k);
      let term = this.lowerBinary(BinOp.Mul as u16, a_k, b_k);
      if (sumExpr == 0xffffffff) {
        sumExpr = term;
      } else {
        sumExpr = this.lowerBinary(BinOp.Add as u16, sumExpr, term);
      }
    }
    return sumExpr != 0xffffffff ? sumExpr : this.dae.addRealLiteral(0.0);
  }

  private isComplexTypeIdInPool(typeId: u32): boolean {
    if (typeId == 0 || this.flattenerPtr == 0) return false;
    return changetype<ModelicaFlattener>(this.flattenerPtr).isComplexTypeId(typeId);
  }

  inferComplexTypeId(exprId: u32, depth: i32 = 0): u32 {
    if (depth > 16 || exprId >= this.dae.exprCount || this.flattenerPtr == 0) return 0;
    let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
    let pool = this.dae.getStringPool();
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.Name) {
      let rawId = this.dae.getExprData1(exprId);
      let nameId = this.resolveVarName(rawId);
      if (flattener.componentTypesPtr != 0) {
        if (flattener.componentTypes.has(nameId)) {
          let tid = flattener.componentTypes.get(nameId) as u32;
          if (flattener.isComplexTypeId(tid)) return tid;
        }
        if (flattener.componentTypes.has(rawId)) {
          let tid = flattener.componentTypes.get(rawId) as u32;
          if (flattener.isComplexTypeId(tid)) return tid;
        }
        let baseId = stripTrailingSubscriptsId(pool, nameId);
        if (baseId != nameId && flattener.componentTypes.has(baseId)) {
          let tid = flattener.componentTypes.get(baseId) as u32;
          if (flattener.isComplexTypeId(tid)) return tid;
        }
      }
      if (!locIsNull(flattener.currentClassLoc)) {
        let cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, rawId, pool);
        if (cTid != 0) return cTid;
        if (this.scopeStackPtr != 0) {
          let curPfx = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
          if (curPfx != 0) {
            let strippedRaw = stripPathPrefix(pool, rawId, curPfx);
            if (strippedRaw != 0) {
              cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, strippedRaw, pool);
              if (cTid != 0) return cTid;
            }
            if (nameId != rawId) {
              let strippedName = stripPathPrefix(pool, nameId, curPfx);
              if (strippedName != 0) {
                cTid = flattener.resolveDottedComplexTypeId(flattener.currentClassLoc, strippedName, pool);
                if (cTid != 0) return cTid;
              }
            }
          }
        }
      }
      return 0;
    }
    if (kind == ExprKind.Subscript) {
      return this.inferComplexTypeId(this.dae.getExprData1(exprId), depth + 1);
    }
    if (kind == ExprKind.IfElse) {
      let tCT = this.inferComplexTypeId(this.dae.getExprLeft(exprId), depth + 1);
      if (tCT != 0) return tCT;
      return this.inferComplexTypeId(this.dae.getExprRight(exprId), depth + 1);
    }
    if (kind == ExprKind.Call) {
      let fnId = this.dae.getExprData1(exprId);
      if (
        poolMatchesSimple(pool, fnId, "Complex") ||
        poolMatchesSimple(pool, fnId, "fromReal") ||
        poolMatchesSimple(pool, fnId, "multiply") ||
        poolMatchesSimple(pool, fnId, "subtract") ||
        poolMatchesSimple(pool, fnId, "negate") ||
        poolMatchesSimple(pool, fnId, "integerPower") ||
        poolMatchesSimple(pool, fnId, "'+'") ||
        poolMatchesSimple(pool, fnId, "'-'") ||
        poolMatchesSimple(pool, fnId, "'*'") ||
        poolMatchesSimple(pool, fnId, "'/'") ||
        poolMatchesSimple(pool, fnId, "'^'") ||
        poolMatchesSimple(pool, fnId, "conj") ||
        poolMatchesSimple(pool, fnId, "fromPolar")
      ) {
        return internStaticString(pool, "Complex");
      }
      if ((poolMatchesSimple(pool, fnId, "exp") || poolMatchesSimple(pool, fnId, "sqrt")) && this.dae.getExprRight(exprId) >= 1) {
        let a0 = this.dae.getCallArgExprId(exprId, 0);
        if (this.inferComplexTypeId(a0, depth + 1) != 0) {
          return internStaticString(pool, "Complex");
        }
      }
    }
    return 0;
  }

  private wrapComplexFromReal(exprId: u32): u32 {
    let pool = this.dae.getStringPool();
    let k = this.dae.getExprKind(exprId);
    let realVal = this.isRealExpr(exprId) ? exprId : this.castToReal(exprId);
    let zeroLit = this.dae.addRealLiteral(0.0);
    let fnId = (k == ExprKind.RealLiteral || k == ExprKind.IntLiteral)
      ? internStaticString(pool, "Complex")
      : internStaticString(pool, "Complex.'constructor'.fromReal");
    let callId = this.dae.addExpression(ExprKind.Call, fnId, realVal, 2);
    this.dae.addExpression(ExprKind.Tuple, 0, zeroLit, 0);
    return callId;
  }

  lowerBinary(op: u16, left: u32, right: u32): u32 {
    let baseOp = op;
    if (op == (BinOp.ElemAdd as u16)) baseOp = BinOp.Add as u16;
    else if (op == (BinOp.ElemSub as u16)) baseOp = BinOp.Sub as u16;
    else if (op == (BinOp.ElemMul as u16)) baseOp = BinOp.Mul as u16;
    else if (op == (BinOp.ElemDiv as u16)) baseOp = BinOp.Div as u16;
    else if (op == (BinOp.ElemPow as u16)) baseOp = BinOp.Pow as u16;

    let origLeft = left;
    let origRight = right;
    let leftKind = this.dae.getExprKind(left);
    if (leftKind == ExprKind.Name || leftKind == ExprKind.Der || leftKind == ExprKind.Unary || leftKind == ExprKind.Negate) {
      left = resolveVarToArrayCtor(this.dae, this.dae.getStringPool(), left, this.tempBuffer);
    }
    let rightKind = this.dae.getExprKind(right);
    if (rightKind == ExprKind.Name || rightKind == ExprKind.Der || rightKind == ExprKind.Unary || rightKind == ExprKind.Negate) {
      right = resolveVarToArrayCtor(this.dae, this.dae.getStringPool(), right, this.tempBuffer);
    }

    let kLeft = this.dae.getExprKind(left);
    let kRight = this.dae.getExprKind(right);

    if (op == (BinOp.Mul as u16) && (kLeft == ExprKind.Name || kRight == ExprKind.Name)) {
      let lNd: u32 = 0; let lD1: u32 = 0; let lD2: u32 = 0;
      if (kLeft == ExprKind.Name) {
        let ln = this.dae.getExprData1(left);
        if (this.hasArrayShape(ln)) {
          lNd = this.getArrayNDims(ln);
          lD1 = this.getArrayShapeDim(ln, 1);
          lD2 = lNd >= 2 ? this.getArrayShapeDim(ln, 2) : 0;
        }
      } else if (kLeft == ExprKind.ArrayCtor) {
        lD1 = getArrayCtorCount(this.dae, left);
        if (isRank2ArrayCtor(this.dae, left)) {
          lNd = 2;
          lD2 = lD1 > 0 ? getArrayCtorCount(this.dae, getArrayCtorElement(this.dae, left, 0)) : 0;
        } else {
          lNd = 1;
        }
      }
      let rNd: u32 = 0; let rD1: u32 = 0; let rD2: u32 = 0;
      if (kRight == ExprKind.Name) {
        let rn = this.dae.getExprData1(right);
        if (this.hasArrayShape(rn)) {
          rNd = this.getArrayNDims(rn);
          rD1 = this.getArrayShapeDim(rn, 1);
          rD2 = rNd >= 2 ? this.getArrayShapeDim(rn, 2) : 0;
        }
      } else if (kRight == ExprKind.ArrayCtor) {
        rD1 = getArrayCtorCount(this.dae, right);
        if (isRank2ArrayCtor(this.dae, right)) {
          rNd = 2;
          rD2 = rD1 > 0 ? getArrayCtorCount(this.dae, getArrayCtorElement(this.dae, right, 0)) : 0;
        } else {
          rNd = 1;
        }
      }
      if (lNd > 0 && rNd > 0 && (lD1 == 0 || (lNd >= 2 && lD2 == 0) || rD1 == 0 || (rNd >= 2 && rD2 == 0))) {
        if (lNd == 2 && rNd == 2 && lD2 == rD1) {
          if (lD1 == 0 || rD2 == 0) {
            return addArrayCtorFromChunked(this.dae, this.tempBuffer, this.tempBuffer.length, 0);
          }
          let matStart = this.tempBuffer.length;
          for (let i: u32 = 0; i < lD1; i++) {
            let rowStart = this.tempBuffer.length;
            for (let j: u32 = 0; j < rD2; j++) {
              this.tempBuffer.push(this.dae.addRealLiteral(0.0));
            }
            let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, rD2);
            this.tempBuffer.length = rowStart;
            this.tempBuffer.push(rowCtor);
          }
          let resCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, lD1);
          this.tempBuffer.length = matStart;
          return resCtor;
        }
        if (lNd == 2 && rNd == 1 && lD2 == rD1) {
          if (lD1 == 0) {
            return addArrayCtorFromChunked(this.dae, this.tempBuffer, this.tempBuffer.length, 0);
          }
          let vecStart = this.tempBuffer.length;
          for (let i: u32 = 0; i < lD1; i++) {
            this.tempBuffer.push(this.dae.addRealLiteral(0.0));
          }
          let resVec = addArrayCtorFromChunked(this.dae, this.tempBuffer, vecStart, lD1);
          this.tempBuffer.length = vecStart;
          return resVec;
        }
        if (lNd == 1 && rNd == 1 && lD1 == 0 && rD1 == 0) {
          return this.dae.addRealLiteral(0.0);
        }
      }
    }

    if ((baseOp == (BinOp.And as u16) || baseOp == (BinOp.Or as u16)) && kLeft != ExprKind.ArrayCtor && kRight != ExprKind.ArrayCtor) {
      return this.dae.addBinaryExpr(baseOp, left, right);
    }

    // Matrix power: M ^ n (Modelica MLS §7.6)
    if (op == (BinOp.Pow as u16) && isRank2ArrayCtor(this.dae, left)) {
      let powVal: i64 = -1;
      if (kRight == ExprKind.IntLiteral) {
        powVal = <i64>this.dae.getExprData1(right);
      } else if (kRight == ExprKind.RealLiteral) {
        let rv = this.dae.getExprRealValue(right);
        if (rv == Math.floor(rv)) {
          powVal = <i64>rv;
        }
      }
      if (powVal >= 0) {
        return this.matrixPower(left, powVal);
      }
    }

    // Matrix / Vector multiplication: A * B (Modelica MLS §7.6)
    if (op == (BinOp.Mul as u16)) {
      let lIsM = isRank2ArrayCtor(this.dae, left);
      let lIsV = !lIsM && (kLeft == ExprKind.ArrayCtor);
      let rIsM = isRank2ArrayCtor(this.dae, right);
      let rIsV = !rIsM && (kRight == ExprKind.ArrayCtor);

      // Recognize empty 2D ArrayCtor(0, protoRow) as a rank-2 matrix (e.g. ones(0, 3))
      if (lIsV && this.dae.getExprData1(left) == 0) {
        let lp = this.dae.getExprLeft(left);
        if (lp != 0xffffffff && this.dae.getExprKind(lp) == ExprKind.ArrayCtor) {
          lIsM = true;
          lIsV = false;
        }
      }
      if (rIsV && this.dae.getExprData1(right) == 0) {
        let rp = this.dae.getExprLeft(right);
        if (rp != 0xffffffff && this.dae.getExprKind(rp) == ExprKind.ArrayCtor) {
          rIsM = true;
          rIsV = false;
        } else if (rightKind == ExprKind.Name) {
          let rNameId = this.dae.getExprData1(origRight);
          if (this.hasArrayShape(rNameId) && this.getArrayNDims(rNameId) == 2 && this.getArrayShapeDim(rNameId, 1) == 0) {
            let rCols = this.getArrayShapeDim(rNameId, 2);
            if (lIsV && this.dae.getExprData1(left) == 0) {
              // [0] * [0, M] -> 1D vector of M zeros (ArrayVectorMatrixMul5)
              let zStart = this.tempBuffer.length;
              let zLit = this.dae.addRealLiteral(0.0);
              for (let j: u32 = 0; j < rCols; j++) this.tempBuffer.push(zLit);
              let zRes = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, rCols);
              this.tempBuffer.length = zStart;
              return zRes;
            }
          }
        }
      }

      if (lIsM && rIsM) {
        return this.matrixMul(left, right);
      } else if (lIsM && rIsV) {
        return this.matrixVectorMul(left, right);
      } else if (lIsV && rIsM) {
        return this.vectorMatrixMul(left, right);
      } else if (lIsV && rIsV) {
        if (isOmcNewInst() && this.flattenerPtr != 0 && changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility && leftKind == ExprKind.Name && rightKind == ExprKind.Name) {
          let lCTVec = this.inferComplexTypeId(origLeft);
          let rCTVec = this.inferComplexTypeId(origRight);
          if (lCTVec != 0 || rCTVec != 0) {
            let spPool = this.dae.getStringPool();
            let opTypeVec = lCTVec != 0 ? lCTVec : rCTVec;
            let spFnId = spPool.concatIds(opTypeVec, internStaticString(spPool, "'*'.scalarProduct"));
            let spCall = this.dae.addExpression(ExprKind.Call, spFnId, origLeft, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, origRight, 0);
            return spCall;
          }
        }
        return this.vectorDotMul(left, right);
      }
      if ((lIsV || lIsM) && kRight != ExprKind.ArrayCtor) {
        let rDims = getExprDimensions(this.dae, right, this.dae.getStringPool(), this.flattenerPtr);
        if (rDims != 0) {
          return this.dae.addBinaryExpr(baseOp, left, right);
        }
      } else if ((rIsV || rIsM) && kLeft != ExprKind.ArrayCtor) {
        let lDims = getExprDimensions(this.dae, left, this.dae.getStringPool(), this.flattenerPtr);
        if (lDims != 0) {
          return this.dae.addBinaryExpr(baseOp, left, right);
        }
      }
    }

    // Vector broadcasting: ArrayCtor with ArrayCtor or scalar with ArrayCtor
    if (kLeft == ExprKind.ArrayCtor && kRight == ExprKind.ArrayCtor) {
      let countLeft = this.dae.getExprData1(left);
      let countRight = this.dae.getExprData1(right);
      if (countLeft == 0 && countRight == 0) {
        if (op == (BinOp.Mul as u16)) {
          return this.dae.addRealLiteral(0.0);
        }
        return left;
      }
      if (countLeft == countRight && countLeft > 0) {
        let start = this.tempBuffer.length;
        for (let i: u32 = 0; i < countLeft; i++) {
          this.tempBuffer.push(0);
        }
        for (let i: u32 = 0; i < countLeft; i++) {
          this.tempBuffer.set(start + i, this.lowerBinary(op, getArrayCtorElement(this.dae, left, i), getArrayCtorElement(this.dae, right, i)));
        }
        let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, countLeft);
        this.tempBuffer.length = start;
        return res;
      }
    } else if (kLeft == ExprKind.ArrayCtor && kRight != ExprKind.ArrayCtor) {
      if (kRight == ExprKind.Call || kRight == ExprKind.Name || kRight == ExprKind.Binary || kRight == ExprKind.Unary || kRight == ExprKind.Negate || kRight == ExprKind.IfElse) {
        if (getExprDimensions(this.dae, right, this.dae.getStringPool(), this.flattenerPtr) != 0) {
          return this.dae.addBinaryExpr(baseOp, left, right);
        }
      }
      let countLeft = this.dae.getExprData1(left);
      if (countLeft > 0) {
        let start = this.tempBuffer.length;
        for (let i: u32 = 0; i < countLeft; i++) {
          this.tempBuffer.push(0);
        }
        for (let i: u32 = 0; i < countLeft; i++) {
          this.tempBuffer.set(start + i, this.lowerBinary(op, getArrayCtorElement(this.dae, left, i), right));
        }
        let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, countLeft);
        this.tempBuffer.length = start;
        return res;
      }
    } else if (kLeft != ExprKind.ArrayCtor && kRight == ExprKind.ArrayCtor) {
      if (kLeft == ExprKind.Call || kLeft == ExprKind.Name || kLeft == ExprKind.Binary || kLeft == ExprKind.Unary || kLeft == ExprKind.Negate || kLeft == ExprKind.IfElse) {
        if (getExprDimensions(this.dae, left, this.dae.getStringPool(), this.flattenerPtr) != 0) {
          return this.dae.addBinaryExpr(baseOp, left, right);
        }
      }
      let countRight = this.dae.getExprData1(right);
      if (countRight > 0) {
        let start = this.tempBuffer.length;
        for (let i: u32 = 0; i < countRight; i++) {
          this.tempBuffer.push(0);
        }
        for (let i: u32 = 0; i < countRight; i++) {
          this.tempBuffer.set(start + i, this.lowerBinary(op, left, getArrayCtorElement(this.dae, right, i)));
        }
        let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, countRight);
        this.tempBuffer.length = start;
        return res;
      }
    }

    if (
      isOmcNewInst() &&
      this.flattenerPtr != 0 &&
      changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility &&
      kLeft != ExprKind.ArrayCtor &&
      kRight != ExprKind.ArrayCtor &&
      (baseOp == (BinOp.Add as u16) || baseOp == (BinOp.Sub as u16) || baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16) || baseOp == (BinOp.Pow as u16))
    ) {
      let lCT = this.inferComplexTypeId(left);
      let rCT = this.inferComplexTypeId(right);
      if (lCT != 0 || rCT != 0) {
        let cPool = this.dae.getStringPool();
        let opType = lCT != 0 ? lCT : rCT;
        if (baseOp == (BinOp.Pow as u16)) {
          let powSuffix = (!this.isRealExpr(right) && rCT == 0)
            ? internStaticString(cPool, "'^'.integerPower")
            : internStaticString(cPool, "'^'");
          let fnId = cPool.concatIds(opType, powSuffix);
          let callId = this.dae.addExpression(ExprKind.Call, fnId, left, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, right, 0);
          return callId;
        }
        let argL = lCT != 0 ? left : this.wrapComplexFromReal(left);
        let argR = rCT != 0 ? right : this.wrapComplexFromReal(right);
        if (baseOp == (BinOp.Mul as u16)) {
          let negSuffixId = internStaticString(cPool, "'-'.negate");
          let negOpFnId = cPool.concatIds(opType, negSuffixId);
          let negBaseFnId = internStaticString(cPool, "Complex.'-'.negate");
          let lFnId = this.dae.getExprKind(argL) == ExprKind.Call ? this.dae.getExprData1(argL) : 0;
          let rFnId = this.dae.getExprKind(argR) == ExprKind.Call ? this.dae.getExprData1(argR) : 0;
          let lIsNeg = lFnId != 0 && this.dae.getExprRight(argL) == 1 && (lFnId == negOpFnId || lFnId == negBaseFnId || (lCT != 0 && lFnId == cPool.concatIds(lCT, negSuffixId)));
          let rIsNeg = rFnId != 0 && this.dae.getExprRight(argR) == 1 && (rFnId == negOpFnId || rFnId == negBaseFnId || (rCT != 0 && rFnId == cPool.concatIds(rCT, negSuffixId)));
          if (lIsNeg || rIsNeg) {
            let innerL = lIsNeg ? this.dae.getExprLeft(argL) : argL;
            let innerR = rIsNeg ? this.dae.getExprLeft(argR) : argR;
            let mulFnId = cPool.concatIds(opType, internStaticString(cPool, "'*'.multiply"));
            let mulCall = this.dae.addExpression(ExprKind.Call, mulFnId, innerL, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, innerR, 0);
            if (lIsNeg && rIsNeg) {
              return mulCall;
            }
            return this.dae.addExpression(ExprKind.Call, negOpFnId, mulCall, 1);
          }
        }
        let opSuffixStr = "";
        if (baseOp == (BinOp.Add as u16)) opSuffixStr = "'+'";
        else if (baseOp == (BinOp.Sub as u16)) opSuffixStr = "'-'.subtract";
        else if (baseOp == (BinOp.Mul as u16)) opSuffixStr = "'*'.multiply";
        else opSuffixStr = "'/'";
        let fnId = cPool.concatIds(opType, internStaticString(cPool, opSuffixStr));
        let callId = this.dae.addExpression(ExprKind.Call, fnId, argL, 2);
        this.dae.addExpression(ExprKind.Tuple, 0, argR, 0);
        return callId;
      }
    }

    // In Modelica MLS §3.4, division and power are always Real operations!
    if (baseOp == (BinOp.Div as u16) || baseOp == (BinOp.Pow as u16)) {
      if (baseOp == (BinOp.Pow as u16) && kLeft == ExprKind.Binary && (this.dae.getExprData1(left) as u16) == (BinOp.Pow as u16)) {
        return 0xffffffff;
      }
      if (!this.isRealExpr(left)) {
        left = this.wrapRealCast(left);
        kLeft = this.dae.getExprKind(left);
      }
      if (!this.isRealExpr(right)) {
        right = this.wrapRealCast(right);
        kRight = this.dae.getExprKind(right);
      }
    } else {
      // General Integer -> Real promotion
      if (this.isRealExpr(left) && !this.isRealExpr(right)) {
        right = this.wrapRealCast(right);
        kRight = this.dae.getExprKind(right);
      } else if (!this.isRealExpr(left) && this.isRealExpr(right)) {
        left = this.wrapRealCast(left);
        kLeft = this.dae.getExprKind(left);
      }
    }

    // Constant folding
    if (kLeft == ExprKind.RealLiteral && kRight == ExprKind.RealLiteral) {
      let v1 = this.dae.getExprRealValue(left);
      let v2 = this.dae.getExprRealValue(right);
      if (baseOp == (BinOp.Add as u16)) return this.dae.addRealLiteral(v1 + v2);
      if (baseOp == (BinOp.Sub as u16)) return this.dae.addRealLiteral(v1 - v2);
      if (baseOp == (BinOp.Mul as u16)) return this.dae.addRealLiteral(v1 * v2);
      if (baseOp == (BinOp.Div as u16)) {
        if (v2 != 0.0) return this.dae.addRealLiteral(v1 / v2);
      }
      if (baseOp == (BinOp.Pow as u16)) {
        if (v1 < 0.0 && Math.floor(v2) != v2) return 0xffffffff;
        return this.dae.addRealLiteral(Math.pow(v1, v2));
      }
      if (baseOp == (BinOp.Lt as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 < v2 ? 1 : 0);
      if (baseOp == (BinOp.Lte as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 <= v2 ? 1 : 0);
      if (baseOp == (BinOp.Gt as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 > v2 ? 1 : 0);
      if (baseOp == (BinOp.Gte as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 >= v2 ? 1 : 0);
      if (baseOp == (BinOp.Eq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
      if (baseOp == (BinOp.Neq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
    } else if (kLeft == ExprKind.IntLiteral && kRight == ExprKind.IntLiteral) {
      let v1 = this.dae.getExprData1(left) as i32;
      let v2 = this.dae.getExprData1(right) as i32;
      if (baseOp == (BinOp.Add as u16)) return this.dae.addIntLiteral(v1 + v2);
      if (baseOp == (BinOp.Sub as u16)) return this.dae.addIntLiteral(v1 - v2);
      if (baseOp == (BinOp.Mul as u16)) return this.dae.addIntLiteral(v1 * v2);
      if (baseOp == (BinOp.Div as u16)) {
        if (v2 != 0) return this.dae.addRealLiteral((v1 as f64) / (v2 as f64));
      }
      if (baseOp == (BinOp.Pow as u16)) {
        let f1 = v1 as f64;
        let f2 = v2 as f64;
        if (f1 < 0.0 && Math.floor(f2) != f2) return 0xffffffff;
        return this.dae.addRealLiteral(Math.pow(f1, f2));
      }
      if (baseOp == (BinOp.Lt as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 < v2 ? 1 : 0);
      if (baseOp == (BinOp.Lte as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 <= v2 ? 1 : 0);
      if (baseOp == (BinOp.Gt as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 > v2 ? 1 : 0);
      if (baseOp == (BinOp.Gte as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 >= v2 ? 1 : 0);
      if (baseOp == (BinOp.Eq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
      if (baseOp == (BinOp.Neq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
    } else if (kLeft == ExprKind.BoolLiteral && kRight == ExprKind.BoolLiteral) {
      let v1 = this.dae.getExprData1(left) != 0;
      let v2 = this.dae.getExprData1(right) != 0;
      if (baseOp == (BinOp.And as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, (v1 && v2) ? 1 : 0);
      if (baseOp == (BinOp.Or as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, (v1 || v2) ? 1 : 0);
      if (baseOp == (BinOp.Eq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 == v2 ? 1 : 0);
      if (baseOp == (BinOp.Neq as u16)) return this.dae.addExpression(ExprKind.BoolLiteral, v1 != v2 ? 1 : 0);
    }

    // Algebraic zero & unit identities for scalar operands
    if (kLeft == ExprKind.RealLiteral && kRight != ExprKind.ArrayCtor) {
      let v1 = this.dae.getExprRealValue(left);
      if (v1 == 0.0) {
        if (baseOp == (BinOp.Add as u16)) return right;
        if (baseOp == (BinOp.Mul as u16)) return left;
      } else if (v1 == 1.0) {
        if (baseOp == (BinOp.Mul as u16)) return right;
      } else if (v1 == -1.0) {
        if (baseOp == (BinOp.Mul as u16)) return this.lowerUnary(UnaryOp.Negate as u16, right);
      }
    }
    if (kRight == ExprKind.RealLiteral && kLeft != ExprKind.ArrayCtor) {
      let v2 = this.dae.getExprRealValue(right);
      if (v2 == 0.0) {
        if (baseOp == (BinOp.Add as u16) || baseOp == (BinOp.Sub as u16)) return left;
        if (baseOp == (BinOp.Mul as u16)) return right;
      } else if (v2 == 1.0) {
        if (baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16)) return left;
      } else if (v2 == -1.0) {
        if (baseOp == (BinOp.Mul as u16) || baseOp == (BinOp.Div as u16)) return this.lowerUnary(UnaryOp.Negate as u16, left);
      }
    }
    if (kLeft == ExprKind.IntLiteral && kRight != ExprKind.ArrayCtor) {
      let iv1 = this.dae.getExprData1(left) as i32;
      if (iv1 == 1 && baseOp == (BinOp.Mul as u16)) return right;
      if (iv1 == -1 && baseOp == (BinOp.Mul as u16)) return this.lowerUnary(UnaryOp.Negate as u16, right);
    }
    if (kRight == ExprKind.IntLiteral && kLeft != ExprKind.ArrayCtor) {
      let iv2 = this.dae.getExprData1(right) as i32;
      if (iv2 == 1 && baseOp == (BinOp.Mul as u16)) return left;
      if (iv2 == -1 && baseOp == (BinOp.Mul as u16)) return this.lowerUnary(UnaryOp.Negate as u16, left);
    }

    // Fold associative numeric constants across multiplication: (c1 * x) * c2 or c1 * (c2 * x)
    if (baseOp == (BinOp.Mul as u16)) {
      let isLeftNum = kLeft == ExprKind.RealLiteral || kLeft == ExprKind.IntLiteral;
      let isRightNum = kRight == ExprKind.RealLiteral || kRight == ExprKind.IntLiteral;
      if (isRightNum && kLeft == ExprKind.Binary && (this.dae.getExprData1(left) as u16) == (BinOp.Mul as u16)) {
        let la = this.dae.getExprLeft(left);
        let lb = this.dae.getExprRight(left);
        let laK = this.dae.getExprKind(la);
        let lbK = this.dae.getExprKind(lb);
        if ((kRight == ExprKind.RealLiteral && (laK == ExprKind.RealLiteral || laK == ExprKind.IntLiteral)) ||
            (laK == ExprKind.RealLiteral && isRightNum)) {
          let c = this.lowerBinary(BinOp.Mul as u16, la, right);
          return this.lowerBinary(BinOp.Mul as u16, c, lb);
        }
        if ((kRight == ExprKind.RealLiteral && (lbK == ExprKind.RealLiteral || lbK == ExprKind.IntLiteral)) ||
            (lbK == ExprKind.RealLiteral && isRightNum)) {
          let c = this.lowerBinary(BinOp.Mul as u16, lb, right);
          return this.lowerBinary(BinOp.Mul as u16, c, la);
        }
      } else if (isLeftNum && kRight == ExprKind.Binary && (this.dae.getExprData1(right) as u16) == (BinOp.Mul as u16)) {
        let ra = this.dae.getExprLeft(right);
        let rb = this.dae.getExprRight(right);
        let raK = this.dae.getExprKind(ra);
        let rbK = this.dae.getExprKind(rb);
        if ((kLeft == ExprKind.RealLiteral && (raK == ExprKind.RealLiteral || raK == ExprKind.IntLiteral)) ||
            (raK == ExprKind.RealLiteral && isLeftNum)) {
          let c = this.lowerBinary(BinOp.Mul as u16, left, ra);
          return this.lowerBinary(BinOp.Mul as u16, c, rb);
        }
        if ((kLeft == ExprKind.RealLiteral && (rbK == ExprKind.RealLiteral || rbK == ExprKind.IntLiteral)) ||
            (rbK == ExprKind.RealLiteral && isLeftNum)) {
          let c = this.lowerBinary(BinOp.Mul as u16, left, rb);
          return this.lowerBinary(BinOp.Mul as u16, c, ra);
        }
      }
    }

    return this.dae.addBinaryExpr(baseOp, left, right);
  }

  lowerUnary(op: u16, operand: u32): u32 {
    let k = this.dae.getExprKind(operand);
    if (op == (UnaryOp.Negate as u16)) {
      if (k == ExprKind.Negate) {
        return this.dae.getExprLeft(operand);
      }
      if (k == ExprKind.Unary && (this.dae.getExprData1(operand) as u16) == (UnaryOp.Negate as u16)) {
        return this.dae.getExprLeft(operand);
      }
    }
    if (k == ExprKind.RealLiteral && op == (UnaryOp.Negate as u16)) {
      let val = this.dae.getExprRealValue(operand);
      return this.dae.addRealLiteral(-val);
    }
    if (k == ExprKind.IntLiteral && op == (UnaryOp.Negate as u16)) {
      let val = this.dae.getExprData1(operand) as i32;
      return this.dae.addIntLiteral(-val);
    }
    if (k == ExprKind.BoolLiteral && op == (UnaryOp.Not as u16)) {
      let val = this.dae.getExprData1(operand) != 0;
      return this.dae.addExpression(ExprKind.BoolLiteral, val ? 0 : 1);
    }
    if (k == ExprKind.Name) {
      operand = resolveVarToArrayCtor(this.dae, this.dae.getStringPool(), operand, this.tempBuffer);
      k = this.dae.getExprKind(operand);
    }
    if (k == ExprKind.ArrayCtor && op == (UnaryOp.Negate as u16)) {
      let count = this.dae.getExprData1(operand);
      if (count > 0) {
        let start = this.tempBuffer.length;
        for (let i: u32 = 0; i < count; i++) {
          this.tempBuffer.push(0);
        }
        for (let i: u32 = 0; i < count; i++) {
          this.tempBuffer.set(start + i, this.lowerUnary(op, getArrayCtorElement(this.dae, operand, i)));
        }
        let res = addArrayCtorFromChunked(this.dae, this.tempBuffer, start, count);
        this.tempBuffer.length = start;
        return res;
      }
    }
    if (
      op == (UnaryOp.Negate as u16) &&
      isOmcNewInst() &&
      this.flattenerPtr != 0 &&
      changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility
    ) {
      let cType = this.inferComplexTypeId(operand);
      if (cType != 0) {
        let uPool = this.dae.getStringPool();
        let fnId = uPool.concatIds(cType, internStaticString(uPool, "'-'.negate"));
        return this.dae.addExpression(ExprKind.Call, fnId, operand, 1);
      }
    }
    if (op == (UnaryOp.Negate as u16) && k == ExprKind.Binary) {
      let binOp = this.dae.getExprData1(operand) as u32;
      if (binOp == (BinOp.Mul as u32)) {
        let a = this.dae.getExprLeft(operand);
        let b = this.dae.getExprRight(operand);
        let negA = this.lowerUnary(UnaryOp.Negate as u16, a);
        return this.lowerBinary(BinOp.Mul as u16, negA, b);
      }
      if (binOp == (BinOp.Div as u32)) {
        let a = this.dae.getExprLeft(operand);
        let b = this.dae.getExprRight(operand);
        let negA = this.lowerUnary(UnaryOp.Negate as u16, a);
        return this.lowerBinary(BinOp.Div as u16, negA, b);
      }
    }
    return this.dae.addExpression(ExprKind.Unary, op as u32, operand);
  }

  catArrays(catDim: u32, argsStart: u32, numArrs: u32): u32 {
    let pool = this.dae.getStringPool();
    let arrsStart = this.scratchBuffer.length;
    for (let i: u32 = 0; i < numArrs; i++) {
      let aid = this.tempBuffer.get(argsStart + i);
      aid = resolveVarToArrayCtor(this.dae, pool, aid, this.scratchBuffer);
      this.scratchBuffer.push(aid);
    }
    let resultId = this.catRecursive(catDim, arrsStart, numArrs);
    this.scratchBuffer.length = arrsStart;
    return resultId;
  }

  catRecursive(dim: u32, arrsStart: u32, numArrs: u32): u32 {
    if (numArrs == 0) return 0xffffffff;
    if (numArrs == 1 && dim > 1) {
      return this.scratchBuffer.get(arrsStart);
    }
    if (dim == 1) {
      let resStart = this.tempBuffer.length;
      for (let i: u32 = 0; i < numArrs; i++) {
        let aid = this.scratchBuffer.get(arrsStart + i);
        if (this.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
          let count = this.dae.getExprData1(aid);
          for (let c: u32 = 0; c < count; c++) {
            this.tempBuffer.push(getArrayCtorElement(this.dae, aid, c));
          }
        } else {
          this.tempBuffer.push(aid);
        }
      }
      let totalCount = this.tempBuffer.length - resStart;
      let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, totalCount);
      this.tempBuffer.length = resStart;
      return ctorId;
    }

    let firstArr = this.scratchBuffer.get(arrsStart);
    if (this.dae.getExprKind(firstArr) != ExprKind.ArrayCtor) return 0xffffffff;
    let outerLen = this.dae.getExprData1(firstArr);
    for (let i: u32 = 1; i < numArrs; i++) {
      let aid = this.scratchBuffer.get(arrsStart + i);
      if (this.dae.getExprKind(aid) != ExprKind.ArrayCtor) return 0xffffffff;
      if (this.dae.getExprData1(aid) != outerLen) return 0xffffffff;
    }

    let resStart = this.tempBuffer.length;
    for (let i: u32 = 0; i < outerLen; i++) {
      let sliceStart = this.scratchBuffer.length;
      for (let a: u32 = 0; a < numArrs; a++) {
        let aid = this.scratchBuffer.get(arrsStart + a);
        let subElem = getArrayCtorElement(this.dae, aid, i);
        this.scratchBuffer.push(subElem);
      }
      let subCtorId = this.catRecursive(dim - 1, sliceStart, numArrs);
      this.scratchBuffer.length = sliceStart;
      if (subCtorId == 0xffffffff) {
        this.tempBuffer.length = resStart;
        return 0xffffffff;
      }
      this.tempBuffer.push(subCtorId);
    }
    let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, outerLen);
    this.tempBuffer.length = resStart;
    return ctorId;
  }

  collectArrayElements(argLoc: u64, out: ChunkedUint32Array): void {
    let ch = locFirstChild(argLoc);
    while (!locIsNull(ch)) {
      let len = locLen(ch);
      if (len > 0) {
        let ct = locType(ch);
        if (ct == SyntaxType.EXPRESSION) {
          let eid = this.visitLoc(ch);
          if (eid != 0xffffffff) out.push(eid);
        } else if (ct == SyntaxType.ARRAY_ARGUMENTS || ct == SyntaxType.ARRAY_ARGUMENTS_NON_FIRST) {
          this.collectArrayElements(ch, out);
        } else if (locChildCount(ch) > 0) {
          this.collectArrayElements(ch, out);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  collectRowElements(rowLoc: u64, out: ChunkedUint32Array): void {
    let ch = locFirstChild(rowLoc);
    while (!locIsNull(ch)) {
      let len = locLen(ch);
      if (len > 0) {
        let ct = locType(ch);
        if (ct == SyntaxType.EXPRESSION) {
          let eid = this.visitLoc(ch);
          if (eid != 0xffffffff) out.push(eid);
        } else if (locChildCount(ch) > 0 && !locMatches(ch, ",")) {
          this.collectRowElements(ch, out);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  collectMatrixRows(matLoc: u64, rowOut: ChunkedUint32Array): void {
    let matStart = rowOut.length;
    let rowsAdded: u32 = 0;
    let ch = locFirstChild(matLoc);
    while (!locIsNull(ch)) {
      let len = locLen(ch);
      if (len > 0) {
        let ct = locType(ch);
        if (ct == SyntaxType.EXPRESSION_LIST) {
          let itemStart = this.scratchBuffer.length;
          this.collectRowElements(ch, this.scratchBuffer);
          let itemCount = this.scratchBuffer.length - itemStart;

          let pool = this.dae.getStringPool();
          for (let i: u32 = 0; i < itemCount; i++) {
            let itemEid = this.scratchBuffer.get(itemStart + i);
            itemEid = resolveVarToArrayCtor(this.dae, pool, itemEid, this.scratchBuffer);
            this.scratchBuffer.set(itemStart + i, itemEid);
          }

          let maxRows: u32 = 1;
          let any2D: bool = false;
          let any1DCol: bool = false;
          for (let i: u32 = 0; i < itemCount; i++) {
            let item = this.scratchBuffer.get(itemStart + i);
            if (this.dae.getExprKind(item) == ExprKind.ArrayCtor) {
              let cnt = getArrayCtorCount(this.dae, item);
              if (cnt > 0 && this.dae.getExprKind(getArrayCtorElement(this.dae, item, 0)) == ExprKind.ArrayCtor) {
                any2D = true;
                if (cnt > maxRows) maxRows = cnt;
              } else if (cnt > 0 && itemCount > 1) {
                any1DCol = true;
                if (cnt > maxRows) maxRows = cnt;
              }
            }
          }

          if (itemCount == 1 && !any2D) {
            let singleEid = this.scratchBuffer.get(itemStart);
            if (this.dae.getExprKind(singleEid) == ExprKind.ArrayCtor) {
              let eCount = getArrayCtorCount(this.dae, singleEid);
              let hasSemicolon = false;
              let sib = locNextSibling(ch);
              while (!locIsNull(sib)) {
                if (locMatches(sib, ";")) { hasSemicolon = true; break; }
                sib = locNextSibling(sib);
              }
              if (!hasSemicolon && rowsAdded == 0) {
                this.scratchBuffer.length = itemStart;
                for (let i: u32 = 0; i < eCount; i++) {
                  let elem = getArrayCtorElement(this.dae, singleEid, i);
                  let rStart = this.scratchBuffer.length;
                  this.scratchBuffer.push(elem);
                  let rowCtorId = addArrayCtorFromChunked(this.dae, this.scratchBuffer, rStart, 1);
                  this.scratchBuffer.length = rStart;
                  rowOut.push(rowCtorId);
                  rowsAdded++;
                }
                ch = locNextSibling(ch);
                continue;
              } else {
                this.scratchBuffer.length = itemStart;
                rowOut.push(singleEid);
                rowsAdded++;
                ch = locNextSibling(ch);
                continue;
              }
            }
          }

          if (any2D || (any1DCol && itemCount > 1)) {
            for (let r: u32 = 0; r < maxRows; r++) {
              let rowElementsStart = this.scratchBuffer.length;
              for (let k: u32 = 0; k < itemCount; k++) {
                let item = this.scratchBuffer.get(itemStart + k);
                if (this.dae.getExprKind(item) == ExprKind.ArrayCtor) {
                  let cnt = getArrayCtorCount(this.dae, item);
                  let isSub2D = cnt > 0 && this.dae.getExprKind(getArrayCtorElement(this.dae, item, 0)) == ExprKind.ArrayCtor;
                  if (isSub2D) {
                    let subRowIdx = r < cnt ? r : (cnt == 1 ? 0 : r);
                    let subRowCtor = getArrayCtorElement(this.dae, item, subRowIdx);
                    let subColCount = getArrayCtorCount(this.dae, subRowCtor);
                    for (let c: u32 = 0; c < subColCount; c++) {
                      let colElem = getArrayCtorElement(this.dae, subRowCtor, c);
                      this.scratchBuffer.push(colElem);
                    }
                  } else if (cnt == maxRows) {
                    let colElem = getArrayCtorElement(this.dae, item, r);
                    this.scratchBuffer.push(colElem);
                  } else {
                    for (let c: u32 = 0; c < cnt; c++) {
                      let colElem = getArrayCtorElement(this.dae, item, c);
                      this.scratchBuffer.push(colElem);
                    }
                  }
                } else {
                  this.scratchBuffer.push(item);
                }
              }
              let rowElemCount = this.scratchBuffer.length - rowElementsStart;
              let hasReal = false;
              for (let c: u32 = 0; c < rowElemCount; c++) {
                if (this.isRealExpr(this.scratchBuffer.get(rowElementsStart + c))) {
                  hasReal = true;
                  break;
                }
              }
              if (hasReal) {
                for (let c: u32 = 0; c < rowElemCount; c++) {
                  let eid = this.scratchBuffer.get(rowElementsStart + c);
                  if (!this.isRealExpr(eid)) {
                    this.scratchBuffer.set(rowElementsStart + c, this.castToReal(eid));
                  }
                }
              }
              let rowCtorId = addArrayCtorFromChunked(this.dae, this.scratchBuffer, rowElementsStart, rowElemCount);
              this.scratchBuffer.length = rowElementsStart;
              rowOut.push(rowCtorId);
              rowsAdded++;
            }
            this.scratchBuffer.length = itemStart;
            ch = locNextSibling(ch);
            continue;
          }

          if (itemCount > 0) {
            let hasReal = false;
            for (let i: u32 = 0; i < itemCount; i++) {
              if (this.isRealExpr(this.scratchBuffer.get(itemStart + i))) {
                hasReal = true;
                break;
              }
            }
            if (hasReal) {
              for (let i: u32 = 0; i < itemCount; i++) {
                let eid = this.scratchBuffer.get(itemStart + i);
                if (!this.isRealExpr(eid)) {
                  this.scratchBuffer.set(itemStart + i, this.castToReal(eid));
                }
              }
            }
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.scratchBuffer, itemStart, itemCount);
            this.scratchBuffer.length = itemStart;
            rowOut.push(rowCtorId);
            rowsAdded++;
          }
        } else if (ct == SyntaxType.EXPRESSION) {
          let eid = this.visitLoc(ch);
          if (eid != 0xffffffff) {
            let pool = this.dae.getStringPool();
            eid = resolveVarToArrayCtor(this.dae, pool, eid, this.scratchBuffer);
            if (this.dae.getExprKind(eid) == ExprKind.ArrayCtor) {
              let eCount = getArrayCtorCount(this.dae, eid);
              let is1D = true;
              if (eCount > 0 && this.dae.getExprKind(getArrayCtorElement(this.dae, eid, 0)) == ExprKind.ArrayCtor) {
                is1D = false;
              }
              if (!is1D) {
                for (let i: u32 = 0; i < eCount; i++) {
                  let rowCtor = getArrayCtorElement(this.dae, eid, i);
                  rowOut.push(rowCtor);
                  rowsAdded++;
                }
                ch = locNextSibling(ch);
                continue;
              }
              if (is1D) {
                for (let i: u32 = 0; i < eCount; i++) {
                  let elem = getArrayCtorElement(this.dae, eid, i);
                  let rStart = this.scratchBuffer.length;
                  this.scratchBuffer.push(elem);
                  let rowCtorId = addArrayCtorFromChunked(this.dae, this.scratchBuffer, rStart, 1);
                  this.scratchBuffer.length = rStart;
                  rowOut.push(rowCtorId);
                  rowsAdded++;
                }
                ch = locNextSibling(ch);
                continue;
              }
            }
            let rowStart = this.scratchBuffer.length;
            this.scratchBuffer.push(eid);
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.scratchBuffer, rowStart, 1);
            this.scratchBuffer.length = rowStart;
            rowOut.push(rowCtorId);
            rowsAdded++;
          }
        } else if (locChildCount(ch) > 0 && !locMatches(ch, ";") && !locMatches(ch, "[") && !locMatches(ch, "]")) {
          this.collectMatrixRows(ch, rowOut);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  collectFunctionArguments(argLoc: u64, out: ChunkedUint32Array): void {
    let ch = locFirstChild(argLoc);
    while (!locIsNull(ch)) {
      let len = locLen(ch);
      if (len > 0) {
        let ct = locType(ch);
        if (ct == SyntaxType.EXPRESSION || ct == SyntaxType.FUNCTION_ARGUMENT) {
          let exprLoc = ct == SyntaxType.EXPRESSION ? ch : locFindChild(ch, SyntaxType.EXPRESSION);
          if (locIsNull(exprLoc)) exprLoc = ch;
          let eid = this.visitLoc(exprLoc);
          if (eid != 0xffffffff) out.push(eid);
        } else if (ct == SyntaxType.FUNCTION_ARGUMENTS || ct == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST) {
          this.collectFunctionArguments(ch, out);
        } else if (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ",")) {
          this.collectFunctionArguments(ch, out);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  collectPosAndNamedArgs(
    argLoc: u64,
    posArgs: Array<u32>,
    namedKeys: Array<u32>,
    namedVals: Array<u32>,
    pool: ArenaStringPool
  ): void {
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
            let eid = this.visitLoc(exprLoc);
            if (eid != 0xffffffff) {
              namedKeys.push(keyId);
              namedVals.push(eid);
            }
          }
        } else if (ct == SyntaxType.EXPRESSION) {
          let eid = this.visitLoc(ch);
          if (eid != 0xffffffff) posArgs.push(eid);
        } else if (ct == SyntaxType.FUNCTION_ARGUMENT) {
          let namedCh = locFindChild(ch, SyntaxType.NAMED_ARGUMENT);
          if (!locIsNull(namedCh)) {
            this.collectPosAndNamedArgs(ch, posArgs, namedKeys, namedVals, pool);
          } else {
            let exprLoc = locFindChild(ch, SyntaxType.EXPRESSION);
            if (locIsNull(exprLoc)) exprLoc = ch;
            let eid = this.visitLoc(exprLoc);
            if (eid != 0xffffffff) posArgs.push(eid);
          }
        } else if (
          ct == SyntaxType.FUNCTION_ARGUMENTS ||
          ct == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST ||
          ct == SyntaxType.NAMED_ARGUMENTS ||
          (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ","))
        ) {
          this.collectPosAndNamedArgs(ch, posArgs, namedKeys, namedVals, pool);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  collectFunctionArgumentsWithDefaults(fnNameId: u32, callArgsLoc: u64, out: ChunkedUint32Array): void {
    if (this.flattenerPtr == 0 || locIsNull(callArgsLoc)) {
      this.collectFunctionArguments(callArgsLoc, out);
      return;
    }
    let pool = this.dae.getStringPool();
    if (poolMatchesSimple(pool, fnNameId, "String")) {
      let posArgs = new Array<u32>();
      let namedKeys = new Array<u32>();
      let namedVals = new Array<u32>();
      this.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);
      if (posArgs.length >= 1) {
        let a0 = unchecked(posArgs[0]);
        let hasFormat = false;
        for (let k = 0; k < namedKeys.length; k++) {
          if (poolMatchesSimple(pool, unchecked(namedKeys[k]), "format")) { hasFormat = true; break; }
        }
        if (!hasFormat) {
          let isReal = this.dae.getExprKind(a0) != ExprKind.EnumLiteral && this.isRealExpr(a0);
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
            if (sigDigits == 0xffffffff) sigDigits = this.dae.addIntLiteral(6);
            if (minLen == 0xffffffff) minLen = this.dae.addIntLiteral(0);
            if (leftJust == 0xffffffff) leftJust = this.dae.addExpression(ExprKind.BoolLiteral, 1);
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
            if (minLen == 0xffffffff) minLen = this.dae.addIntLiteral(0);
            if (leftJust == 0xffffffff) leftJust = this.dae.addExpression(ExprKind.BoolLiteral, 1);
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
      this.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);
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
    let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
    let fnLoc = flattener.findClassLoc(flattener.currentClassLoc, fnNameId, pool);
    if (locIsNull(fnLoc)) fnLoc = flattener.findClassLoc(flattener.rootProgramLoc, fnNameId, pool);
    if (locIsNull(fnLoc) || isRecordClassLoc(fnLoc)) {
      this.collectFunctionArguments(callArgsLoc, out);
      return;
    }
    let prefixes = locFindChild(fnLoc, SyntaxType.CLASS_PREFIXES);
    if (locIsNull(prefixes)) prefixes = locFindDescendant(fnLoc, SyntaxType.CLASS_PREFIXES);
    let isFn = !locIsNull(prefixes) && !locIsNull(locFindMatchingDescendant(prefixes, "function"));
    if (!isFn) {
      this.collectFunctionArguments(callArgsLoc, out);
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
      this.collectFunctionArguments(callArgsLoc, out);
      return;
    }

    let posArgs = new Array<u32>();
    let namedKeys = new Array<u32>();
    let namedVals = new Array<u32>();
    this.collectPosAndNamedArgs(callArgsLoc, posArgs, namedKeys, namedVals, pool);

    if (namedKeys.length == 0 && posArgs.length >= paramNames.length) {
      for (let i = 0; i < posArgs.length; i++) {
        let aExpr = unchecked(posArgs[i]);
        if (i < paramIsReal.length && unchecked(paramIsReal[i]) != 0 && !this.isRealExpr(aExpr)) {
          aExpr = this.wrapRealCast(aExpr);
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
          unchecked(saved[j] = this.getLoopVar(pName));
          let pVal = unchecked(resolved[j]);
          if (pVal != 0xffffffff) this.setLoopVar(pName, pVal);
        }
        let defExpr = this.visitLoc(unchecked(paramDefaults[i]));
        for (let j = 0; j < i; j++) {
          let pName = unchecked(paramNames[j]);
          let prevVal = unchecked(saved[j]);
          if (prevVal != 0xffffffff) this.setLoopVar(pName, prevVal);
          else this.removeLoopVar(pName);
        }
        if (defExpr != 0xffffffff) {
          let skipRef = namedVals.length == 0 && i > 0 && this.exprReferencesEarlierParam(defExpr, paramNames, i, 0);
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
        if (unchecked(paramIsReal[i]) != 0 && !this.isRealExpr(aExpr)) {
          aExpr = this.wrapRealCast(aExpr);
        }
        out.push(aExpr);
      }
      return;
    }

    // Fallback: emit positional then named args in original order
    for (let i = 0; i < posArgs.length; i++) out.push(unchecked(posArgs[i]));
    for (let i = 0; i < namedVals.length; i++) out.push(unchecked(namedVals[i]));
  }

  private exprReferencesEarlierParam(exprId: u32, paramNames: Array<u32>, limit: i32, depth: i32): boolean {
    if (exprId == 0xffffffff || exprId >= this.dae.exprCount || depth > 12) return false;
    let k = this.dae.getExprKind(exprId);
    if (k == (ExprKind.Name as i32)) {
      let nameId = this.dae.getExprData1(exprId);
      let pool = this.dae.getStringPool();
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
      return this.exprReferencesEarlierParam(this.dae.getExprLeft(exprId), paramNames, limit, depth + 1);
    }
    if (k == (ExprKind.Binary as i32)) {
      return (
        this.exprReferencesEarlierParam(this.dae.getExprLeft(exprId), paramNames, limit, depth + 1) ||
        this.exprReferencesEarlierParam(this.dae.getExprRight(exprId), paramNames, limit, depth + 1)
      );
    }
    if (k == (ExprKind.Subscript as i32)) {
      if (this.exprReferencesEarlierParam(this.dae.getExprData1(exprId), paramNames, limit, depth + 1)) return true;
      let subCnt = this.dae.getExprRight(exprId);
      for (let s: u32 = 0; s < subCnt; s++) {
        let subExpr = s == 0 ? this.dae.getExprLeft(exprId) : this.dae.getExprLeft(exprId + s);
        if (this.exprReferencesEarlierParam(subExpr, paramNames, limit, depth + 1)) return true;
      }
      return false;
    }
    if (k == (ExprKind.Call as i32)) {
      let argCnt = this.dae.getExprRight(exprId);
      for (let a: u32 = 0; a < argCnt; a++) {
        if (this.exprReferencesEarlierParam(this.dae.getCallArgExprId(exprId, a), paramNames, limit, depth + 1)) {
          return true;
        }
      }
      return false;
    }
    if (k == (ExprKind.IfElse as i32)) {
      return (
        this.exprReferencesEarlierParam(this.dae.getExprData1(exprId), paramNames, limit, depth + 1) ||
        this.exprReferencesEarlierParam(this.dae.getExprLeft(exprId), paramNames, limit, depth + 1) ||
        this.exprReferencesEarlierParam(this.dae.getExprRight(exprId), paramNames, limit, depth + 1)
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
   * @param argStart - Start index of the lowered argument `ExprId`s in `this.tempBuffer`.
   * @param argCount - Number of arguments passed to the function call.
   * @returns The lowered `ExprId` in `this.dae`, or `0xffffffff` if the call requires TypeScript fallback.
   */
  lowerFunctionCall(fnNameId: u32, argStart: u32, argCount: u32): u32 {
    let pool = this.dae.getStringPool();

    // --- 1. Automatic Vectorization of Scalar Builtins over Array Constructors (MLS §12.4.6) ---
    // If any argument is an `ArrayCtor` (or scalarizable array Name) and the function is an element-wise operator,
    // recursively invoke `lowerFunctionCall` for each element index `0 .. arrayLen - 1` and wrap the results.
    if (isOmcNewInst() && argCount == 1 && poolMatchesSimple(pool, fnNameId, "previous")) {
      let origA0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(origA0) == ExprKind.Name) {
        let resolvedArr = resolveVarToArrayCtor(this.dae, pool, origA0, this.tempBuffer);
        if (this.dae.getExprKind(resolvedArr) == ExprKind.ArrayCtor) {
          let n = this.dae.getExprData1(resolvedArr);
          if (n > 0 && this.dae.getExprKind(getArrayCtorElement(this.dae, resolvedArr, 0)) != ExprKind.ArrayCtor) {
            let i0Id = internStaticString(pool, "$i0");
            let i0Expr = this.dae.addExpression(ExprKind.Name, i0Id);
            let subExpr = this.dae.addExpression(ExprKind.Subscript, origA0, i0Expr, 1);
            let bodyExpr = this.dae.addExpression(ExprKind.Call, fnNameId, subExpr, 1);
            let oneExpr = this.dae.addIntLiteral(1);
            let stopExpr = this.dae.addIntLiteral(n as i32);
            let rangeExpr = this.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
            let arrKwId = internStaticString(pool, "array");
            let compId = this.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyExpr, 1);
            this.dae.addExpression(ExprKind.Tuple, i0Id, rangeExpr, 0);
            return compId;
          }
        }
      }
    }

    let isSampleVectorClock =
      isOmcNewInst() &&
      argCount == 2 &&
      poolMatchesSimple(pool, fnNameId, "sample") &&
      this.dae.getExprKind(this.tempBuffer.get(argStart)) == ExprKind.Name &&
      this.dae.getExprKind(this.tempBuffer.get(argStart + 1)) != ExprKind.ArrayCtor;

    let isPreInUserCall =
      isOmcNewInst() && this.inUserCallArg && poolMatchesSimple(pool, fnNameId, "pre");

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
        let aid = this.tempBuffer.get(argStart + i);
        if (this.dae.getExprKind(aid) == ExprKind.Name) {
          let rAid = resolveVarToArrayCtor(this.dae, pool, aid, this.tempBuffer);
          if (rAid != aid) {
            aid = rAid;
            this.tempBuffer.set(argStart + i, aid);
          }
        }
        if (this.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
          hasArrayArg = true;
          let c = this.dae.getExprData1(aid);
          if (arrayLen == 0 || c == arrayLen) arrayLen = c;
        }
      }
      if (hasArrayArg && arrayLen == 0 && argCount == 1 && (
          poolMatchesSimple(pool, fnNameId, "previous") || poolMatchesSimple(pool, fnNameId, "pre") ||
          poolMatchesSimple(pool, fnNameId, "hold") || poolMatchesSimple(pool, fnNameId, "noEvent") ||
          poolMatchesSimple(pool, fnNameId, "interval") || poolMatchesSimple(pool, fnNameId, "noClock"))) {
        return this.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0xffffffff);
      }
      if (hasArrayArg && arrayLen > 0) {
        if (isOmcNewInst() && this.flattenerPtr != 0 && changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility && argCount == 1 && arrayLen > 1) {
          let flVec = changetype<ModelicaFlattener>(this.flattenerPtr);
          let a0Vec = this.tempBuffer.get(argStart);
          if (this.dae.getExprKind(a0Vec) == ExprKind.ArrayCtor && getArrayCtorCount(this.dae, a0Vec) == arrayLen) {
            let is1DNonArr = true;
            let allNumLit = true;
            for (let ei: u32 = 0; ei < arrayLen; ei++) {
              let ek = this.dae.getExprKind(getArrayCtorElement(this.dae, a0Vec, ei));
              if (ek == ExprKind.ArrayCtor) { is1DNonArr = false; break; }
              if (ek != ExprKind.RealLiteral && ek != ExprKind.IntLiteral && ek != ExprKind.BoolLiteral) {
                allNumLit = false;
              }
            }
            if (is1DNonArr && !allNumLit) {
              let iterIdx = flVec.vecIterCounter++;
              if (flVec.allowDeferredComprehension && !this.inUserCallArg) {
                let iterStr = "$i" + iterIdx.toString();
                let iterSymId = internStaticString(pool, iterStr);
                let iterExpr = this.dae.addExpression(ExprKind.Name, iterSymId);
                let subExpr = this.dae.addExpression(ExprKind.Subscript, a0Vec, iterExpr, 1);
                let bodyExpr = this.dae.addExpression(ExprKind.Call, fnNameId, subExpr, 1);
                let oneExpr = this.dae.addIntLiteral(1);
                let stopExpr = this.dae.addIntLiteral(arrayLen as i32);
                let rangeExpr = this.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
                let arrKwId = internStaticString(pool, "array");
                let compId = this.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyExpr, 1);
                this.dae.addExpression(ExprKind.Tuple, iterSymId, rangeExpr, 0);
                return compId;
              }
            }
          }
        }
        let vecStart = this.tempBuffer.length;
        for (let elemIdx: u32 = 0; elemIdx < arrayLen; elemIdx++) {
          let callArgStart = this.tempBuffer.length;
          for (let a: u32 = 0; a < argCount; a++) {
            let aid = this.tempBuffer.get(argStart + a);
            if (this.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
              this.tempBuffer.push(getArrayCtorElement(this.dae, aid, elemIdx));
            } else {
              this.tempBuffer.push(aid);
            }
          }
          let res = this.lowerFunctionCall(fnNameId, callArgStart, argCount);
          if (res == 0xffffffff) {
            res = this.dae.addExpression(
              ExprKind.Call,
              fnNameId,
              argCount > 0 ? this.tempBuffer.get(callArgStart) : 0xffffffff,
              argCount
            );
            for (let a: u32 = 1; a < argCount; a++) {
              this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(callArgStart + a), 0);
            }
          }
          this.tempBuffer.length = callArgStart;
          this.tempBuffer.push(res);
        }
        let vecCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, vecStart, arrayLen);
        this.tempBuffer.length = vecStart;
        return vecCtorId;
      }
    }

    // --- 1b. Enumeration conversion builtins (`Integer(E.x)` -> ordinal, `String(E.x)` -> `"x"`) ---
    if (poolMatchesSimple(pool, fnNameId, "Integer") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
        return this.dae.addIntLiteral(this.dae.getExprData1(a0) as i32);
      }
    }
    if (poolMatchesSimple(pool, fnNameId, "String") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
        let fullPathId = this.dae.getExprLeft(a0);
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
            return this.dae.addExpression(ExprKind.StringLiteral, litId);
          }
        }
      }
    }
    if (poolMatchesSimple(pool, fnNameId, "Integer") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.EnumLiteral) {
        let ord = this.dae.getExprData1(a0) as i32;
        if (ord >= 1) return this.dae.addIntLiteral(ord);
      } else if (this.dae.getExprKind(a0) == ExprKind.Name && this.flattenerPtr != 0) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        let a0NameId = this.dae.getExprData1(a0);
        let enumVal = fl.lookupEnumLiteral(a0NameId);
        if (enumVal != 0) {
          let ord = (enumVal >> 32) as i32;
          if (ord >= 1) return this.dae.addIntLiteral(ord);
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
                    return this.dae.addIntLiteral(curOrd);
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
    if (argCount == 1 && this.flattenerPtr != 0) {
      let a0 = this.tempBuffer.get(argStart);
      let ord = this.evalConstIntArg(a0);
      if (ord >= 1) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        let effectiveEnumNameId = fnNameId;
        if (this.scopeStackPtr != 0) {
          let ss = changetype<ScopeStack>(this.scopeStackPtr);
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
              return this.dae.addExpression(ExprKind.EnumLiteral, ord as u32, fullPathId);
            }
          }
        }
      }
    }

    // --- 2. Unary Array Reductions (`sum`, `product`, `min`, `max`) & Arity-1 Math Constant Folding ---
    // Expands reductions over symbolic/literal `ArrayCtor` leaves into binary addition/multiplication chains
    // or literal extrema, and folds elementary transcendental functions (`sin`, `cos`, `exp`, `log`, `sqrt`, etc.).
    if (argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let isSum = poolMatchesSimple(pool, fnNameId, "sum") || poolMatchesSimple(pool, fnNameId, ".sum");
      let isProd = poolMatchesSimple(pool, fnNameId, "product") || poolMatchesSimple(pool, fnNameId, ".product");
      let isMin = poolMatchesSimple(pool, fnNameId, "min") || poolMatchesSimple(pool, fnNameId, ".min");
      let isMax = poolMatchesSimple(pool, fnNameId, "max") || poolMatchesSimple(pool, fnNameId, ".max");
      if ((isSum || isProd || isMin || isMax) && this.dae.getExprKind(a0) == ExprKind.Name) {
        let nameId = this.resolveVarName(this.dae.getExprData1(a0));
        if (this.isArrayExplicitZero(nameId)) {
          if (isSum) return this.dae.addRealLiteral(0.0);
          if (isProd) return this.dae.addRealLiteral(1.0);
          return this.dae.addExpression(ExprKind.Call, fnNameId, a0, 1);
        }
        if (this.hasArrayShape(nameId)) {
          let nd = this.getArrayNDims(nameId);
          for (let d: u32 = 1; d <= nd; d++) {
            if (this.getArrayShapeDim(nameId, d) == 0) {
              if (isSum) return this.dae.addRealLiteral(0.0);
              if (isProd) return this.dae.addRealLiteral(1.0);
              return this.dae.addExpression(ExprKind.Call, fnNameId, a0, 1);
            }
          }
        }
        if (isSum || isProd) {
          a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
        }
      }
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
        if (isSum || isProd || isMin || isMax) {
          let leafStart = this.tempBuffer.length;
          collectAllArrayCtorLeaves(this.dae, a0, this.tempBuffer);
          let leafCount = this.tempBuffer.length - leafStart;
          if (leafCount == 0) {
            this.tempBuffer.length = leafStart;
            if (isSum) return this.dae.addRealLiteral(0.0);
            if (isProd) return this.dae.addRealLiteral(1.0);
            if (isMin || isMax) {
              let elemHint = this.dae.getExprLeft(a0);
              if (elemHint != 0xffffffff && elemHint < this.dae.exprCount &&
                  this.dae.getExprKind(elemHint) == ExprKind.BoolLiteral) {
                return this.dae.addExpression(ExprKind.BoolLiteral, isMin ? 1 : 0);
              }
            }
            return 0xffffffff;
          }
          let acc = this.tempBuffer.get(leafStart);
          if (isSum) {
            for (let i: u32 = 1; i < leafCount; i++) {
              acc = this.lowerBinary(BinOp.Add as u16, acc, this.tempBuffer.get(leafStart + i));
            }
          } else if (isProd) {
            for (let i: u32 = 1; i < leafCount; i++) {
              acc = this.lowerBinary(BinOp.Mul as u16, acc, this.tempBuffer.get(leafStart + i));
            }
          } else if (isMin || isMax) {
            if (leafCount == 1) {
              this.tempBuffer.length = leafStart;
              return acc;
            }
            let kFirst = this.dae.getExprKind(acc);
            if (kFirst == ExprKind.BoolLiteral) {
              let allBool = true;
              let bAcc = this.dae.getExprData1(acc) != 0;
              for (let i: u32 = 1; i < leafCount; i++) {
                let elem = this.tempBuffer.get(leafStart + i);
                if (this.dae.getExprKind(elem) != ExprKind.BoolLiteral) {
                  allBool = false;
                  break;
                }
                let bElem = this.dae.getExprData1(elem) != 0;
                bAcc = isMin ? (bAcc && bElem) : (bAcc || bElem);
              }
              if (allBool) {
                this.tempBuffer.length = leafStart;
                return this.dae.addExpression(ExprKind.BoolLiteral, bAcc ? 1 : 0);
              }
            } else if (kFirst == ExprKind.EnumLiteral) {
              let allEnum = true;
              let bestOrd = this.dae.getExprData1(acc) as i32;
              for (let i: u32 = 1; i < leafCount; i++) {
                let elem = this.tempBuffer.get(leafStart + i);
                if (this.dae.getExprKind(elem) != ExprKind.EnumLiteral) {
                  allEnum = false;
                  break;
                }
                let ord = this.dae.getExprData1(elem) as i32;
                if (isMin ? (ord < bestOrd) : (ord > bestOrd)) {
                  bestOrd = ord;
                  acc = elem;
                }
              }
              if (allEnum) {
                this.tempBuffer.length = leafStart;
                return acc;
              }
            } else if (kFirst == ExprKind.RealLiteral || kFirst == ExprKind.IntLiteral) {
              let allNum = true;
              for (let i: u32 = 1; i < leafCount; i++) {
                let elem = this.tempBuffer.get(leafStart + i);
                let kAcc = this.dae.getExprKind(acc);
                let kElem = this.dae.getExprKind(elem);
                if (kAcc == ExprKind.IntLiteral && kElem == ExprKind.IntLiteral) {
                  let iAcc = this.dae.getExprData1(acc) as i32;
                  let iElem = this.dae.getExprData1(elem) as i32;
                  let resInt = isMin ? (iAcc < iElem ? iAcc : iElem) : (iAcc > iElem ? iAcc : iElem);
                  acc = this.dae.addIntLiteral(resInt);
                } else if ((kAcc == ExprKind.RealLiteral || kAcc == ExprKind.IntLiteral) &&
                    (kElem == ExprKind.RealLiteral || kElem == ExprKind.IntLiteral)) {
                  let vAcc = kAcc == ExprKind.RealLiteral ? this.dae.getExprRealValue(acc) : ((this.dae.getExprData1(acc) as i32) as f64);
                  let vElem = kElem == ExprKind.RealLiteral ? this.dae.getExprRealValue(elem) : ((this.dae.getExprData1(elem) as i32) as f64);
                  let resVal = isMin ? (vAcc < vElem ? vAcc : vElem) : (vAcc > vElem ? vAcc : vElem);
                  acc = this.dae.addRealLiteral(resVal);
                } else {
                  allNum = false;
                  break;
                }
              }
              if (allNum) {
                this.tempBuffer.length = leafStart;
                return acc;
              }
            }
            // Fallback for symbolic elements (e.g. max({2*time, time}) -> max(2*time, time))
            acc = this.tempBuffer.get(leafStart);
            for (let i: u32 = 1; i < leafCount; i++) {
              let elem = this.tempBuffer.get(leafStart + i);
              acc = this.dae.addExpression(ExprKind.Call, fnNameId, acc, 2);
              this.dae.addExpression(ExprKind.Tuple, 0, elem, 0);
            }
          }
          this.tempBuffer.length = leafStart;
          return acc;
        }
      }

      let k0 = this.dae.getExprKind(a0);
      let isLit = (k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) && (isOmcNewInst() || !pool.hasDot(fnNameId));
      let v0: f64 = 0.0;
      if (k0 == ExprKind.RealLiteral) v0 = this.dae.getExprRealValue(a0);
      else if (k0 == ExprKind.IntLiteral) v0 = (this.dae.getExprData1(a0) as i32) as f64;

      if (poolMatchesSimple(pool, fnNameId, "sin")) {
        if (isLit) return this.dae.addRealLiteral(Math.sin(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "cos")) {
        if (isLit) return this.dae.addRealLiteral(Math.cos(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "tan")) {
        if (isLit) return this.dae.addRealLiteral(Math.tan(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "asin")) {
        if (isLit) return this.dae.addRealLiteral(Math.asin(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "acos")) {
        if (isLit) return this.dae.addRealLiteral(Math.acos(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "atan")) {
        if (isLit) return this.dae.addRealLiteral(Math.atan(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "sinh")) {
        // Defer sinh to JS Math.sinh in foldArenaConstants for exact glibc/V8 ULP parity (FuncBuiltinMath)
      } else if (poolMatchesSimple(pool, fnNameId, "cosh")) {
        if (isLit) return this.dae.addRealLiteral(Math.cosh(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "tanh")) {
        if (isLit) return this.dae.addRealLiteral(Math.tanh(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "exp")) {
        if (isLit) return this.dae.addRealLiteral(Math.exp(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "log")) {
        if (isLit) return this.dae.addRealLiteral(Math.log(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "log10")) {
        if (isLit) return this.dae.addRealLiteral(Math.log10(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "sqrt")) {
        if (isLit) return this.dae.addRealLiteral(Math.sqrt(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "abs")) {
        if (k0 == ExprKind.IntLiteral) {
          let iv = this.dae.getExprData1(a0) as i32;
          return this.dae.addIntLiteral(iv >= 0 ? iv : -iv);
        }
        if (k0 == ExprKind.RealLiteral) return this.dae.addRealLiteral(Math.abs(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "sign")) {
        if (k0 == ExprKind.IntLiteral) {
          let iv = this.dae.getExprData1(a0) as i32;
          return this.dae.addIntLiteral(iv > 0 ? 1 : (iv < 0 ? -1 : 0));
        }
        if (k0 == ExprKind.RealLiteral) return this.dae.addRealLiteral(v0 > 0.0 ? 1.0 : (v0 < 0.0 ? -1.0 : 0.0));
      } else if (poolMatchesSimple(pool, fnNameId, "floor")) {
        if (isLit) return this.dae.addRealLiteral(Math.floor(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "ceil")) {
        if (isLit) return this.dae.addRealLiteral(Math.ceil(v0));
      } else if (poolMatchesSimple(pool, fnNameId, "integer")) {
        if (isLit) return this.dae.addIntLiteral(Math.floor(v0) as i32);
      }
    }

    // --- 3. Arity-2 Math Constant Folding & Mixed Integer/Real Promotion ---
    // Evaluates `atan2`, `div`, `mod`, and `rem` when both arguments are constant literals,
    // or promotes the Integer operand to Real when paired with a Real expression.
    if (argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let k0 = this.dae.getExprKind(a0);
      let k1 = this.dae.getExprKind(a1);

      if (poolMatchesSimple(pool, fnNameId, "atan2")) {
        if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
            (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
          let v0 = k0 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a0) : ((this.dae.getExprData1(a0) as i32) as f64);
          let v1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a1) : ((this.dae.getExprData1(a1) as i32) as f64);
          return this.dae.addRealLiteral(Math.atan2(v0, v1));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "div")) {
        if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
          let v0 = this.dae.getExprData1(a0) as i32;
          let v1 = this.dae.getExprData1(a1) as i32;
          if (v1 != 0) return this.dae.addIntLiteral(v0 / v1);
        } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                   (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
          let r0 = k0 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a0) : ((this.dae.getExprData1(a0) as i32) as f64);
          let r1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a1) : ((this.dae.getExprData1(a1) as i32) as f64);
          if (r1 != 0.0) {
            let q = r0 / r1;
            return this.dae.addRealLiteral(q >= 0.0 ? Math.floor(q) : Math.ceil(q));
          }
        } else if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        } else if (!this.isRealExpr(a0) && this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart, this.castToReal(a0));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "mod")) {
        if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
          let v0 = this.dae.getExprData1(a0) as i32;
          let v1 = this.dae.getExprData1(a1) as i32;
          if (v1 != 0) {
            let q = Math.floor((v0 as f64) / (v1 as f64)) as i32;
            return this.dae.addIntLiteral(v0 - q * v1);
          }
        } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                   (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
          let r0 = k0 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a0) : ((this.dae.getExprData1(a0) as i32) as f64);
          let r1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a1) : ((this.dae.getExprData1(a1) as i32) as f64);
          if (r1 != 0.0) {
            let q = Math.floor(r0 / r1);
            return this.dae.addRealLiteral(r0 - q * r1);
          }
        } else if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        } else if (!this.isRealExpr(a0) && this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart, this.castToReal(a0));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "rem")) {
        if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
          let v0 = this.dae.getExprData1(a0) as i32;
          let v1 = this.dae.getExprData1(a1) as i32;
          if (v1 != 0) return this.dae.addIntLiteral(v0 % v1);
        } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                   (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
          let r0 = k0 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a0) : ((this.dae.getExprData1(a0) as i32) as f64);
          let r1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a1) : ((this.dae.getExprData1(a1) as i32) as f64);
          if (r1 != 0.0) {
            let q = r0 / r1;
            let tq = q >= 0.0 ? Math.floor(q) : Math.ceil(q);
            return this.dae.addRealLiteral(r0 - tq * r1);
          }
        } else if (isOmcNewInst() && this.inEquationContext && (this.isRealExpr(a0) || this.isRealExpr(a1))) {
          let ra0 = this.isRealExpr(a0) ? a0 : this.wrapRealCast(a0);
          let ra1 = this.isRealExpr(a1) ? a1 : this.wrapRealCast(a1);
          let divId = internStaticString(pool, "div");
          let divCall = this.dae.addExpression(ExprKind.Call, divId, ra0, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, ra1, 0);
          let prod = this.dae.addBinaryExpr(BinOp.Mul as u16, divCall, ra1);
          return this.dae.addBinaryExpr(BinOp.Sub as u16, ra0, prod);
        } else if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        } else if (!this.isRealExpr(a0) && this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart, this.castToReal(a0));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "reinit")) {
        if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "min") || poolMatchesSimple(pool, fnNameId, "max")) {
        let isMin = poolMatchesSimple(pool, fnNameId, "min");
        if (k0 == ExprKind.BoolLiteral && k1 == ExprKind.BoolLiteral) {
          let b0 = this.dae.getExprData1(a0) != 0;
          let b1 = this.dae.getExprData1(a1) != 0;
          let res = isMin ? (b0 && b1) : (b0 || b1);
          return this.dae.addExpression(ExprKind.BoolLiteral, res ? 1 : 0);
        } else if (k0 == ExprKind.EnumLiteral && k1 == ExprKind.EnumLiteral) {
          let o0 = this.dae.getExprData1(a0) as i32;
          let o1 = this.dae.getExprData1(a1) as i32;
          return isMin ? (o0 <= o1 ? a0 : a1) : (o0 >= o1 ? a0 : a1);
        } else if (k0 == ExprKind.IntLiteral && k1 == ExprKind.IntLiteral) {
          let i0 = this.dae.getExprData1(a0) as i32;
          let i1 = this.dae.getExprData1(a1) as i32;
          return this.dae.addIntLiteral(isMin ? (i0 < i1 ? i0 : i1) : (i0 > i1 ? i0 : i1));
        } else if ((k0 == ExprKind.RealLiteral || k0 == ExprKind.IntLiteral) &&
                   (k1 == ExprKind.RealLiteral || k1 == ExprKind.IntLiteral)) {
          let r0 = k0 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a0) : ((this.dae.getExprData1(a0) as i32) as f64);
          let r1 = k1 == ExprKind.RealLiteral ? this.dae.getExprRealValue(a1) : ((this.dae.getExprData1(a1) as i32) as f64);
          return this.dae.addRealLiteral(isMin ? (r0 < r1 ? r0 : r1) : (r0 > r1 ? r0 : r1));
        } else if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        } else if (!this.isRealExpr(a0) && this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart, this.castToReal(a0));
        }
      } else if (poolMatchesSimple(pool, fnNameId, "homotopy")) {
        if (this.isRealExpr(a0) && !this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        } else if (!this.isRealExpr(a0) && this.isRealExpr(a1)) {
          this.tempBuffer.set(argStart, this.castToReal(a0));
        }
      }
    }
    if (argCount == 3 && poolMatchesSimple(pool, fnNameId, "semiLinear")) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let a2 = this.tempBuffer.get(argStart + 2);
      if (this.isRealExpr(a0) || this.isRealExpr(a1) || this.isRealExpr(a2)) {
        if (!this.isRealExpr(a0)) this.tempBuffer.set(argStart, this.castToReal(a0));
        if (!this.isRealExpr(a1)) this.tempBuffer.set(argStart + 1, this.castToReal(a1));
        if (!this.isRealExpr(a2)) this.tempBuffer.set(argStart + 2, this.castToReal(a2));
      }
    }

    // --- 4. Structural Array Enquiry & Construction Builtins (MLS §10.3) ---
    // Handles `size(A, [dim])` and `ndims(A)` by inspecting nested `ArrayCtor` nodes or registered variable shapes.
    if (poolMatchesSimple(pool, fnNameId, "size") && argCount >= 1) {
      let arrId = this.tempBuffer.get(argStart);
      let dim: u32 = 1;
      let hasDimArg = false;
      if (argCount >= 2) {
        let dimArg = this.tempBuffer.get(argStart + 1);
        if (this.dae.getExprKind(dimArg) == ExprKind.IntLiteral) {
          dim = this.dae.getExprData1(dimArg);
          hasDimArg = true;
        }
      }
      if (hasDimArg) {
        if (this.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
          if (dim == 1) {
            return this.dae.addIntLiteral(this.dae.getExprData1(arrId) as i32);
          } else if (dim == 2) {
            let firstElem = getArrayCtorElement(this.dae, arrId, 0);
            if (this.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
              return this.dae.addIntLiteral(this.dae.getExprData1(firstElem) as i32);
            }
          } else if (dim == 3) {
            let firstElem = getArrayCtorElement(this.dae, arrId, 0);
            if (this.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
              let subElem = getArrayCtorElement(this.dae, firstElem, 0);
              if (this.dae.getExprKind(subElem) == ExprKind.ArrayCtor) {
                return this.dae.addIntLiteral(this.dae.getExprData1(subElem) as i32);
              }
            }
          }
        } else if (this.dae.getExprKind(arrId) == ExprKind.Name) {
          let nameId = this.resolveVarName(this.dae.getExprData1(arrId));
          if (this.hasArrayShape(nameId)) {
            let n = this.getArrayNDims(nameId);
            if (dim <= n) {
              let s = this.getArrayShapeDim(nameId, dim);
              return this.dae.addIntLiteral(s as i32);
            }
          }
          let s = this.getArrayShapeDim(nameId, dim);
          if (s == 0) {
            let vIdx = this.dae.lookupVariableByName(nameId);
            if (vIdx >= 0) {
              s = this.dae.getVarShapeDim(vIdx as u32, dim - 1) as u32;
            } else {
              let test1 = concatArrayIndex1D(pool, nameId, 1);
              if (this.dae.lookupVariableByName(test1) >= 0) {
                if (dim == 1) {
                  let count: u32 = 1;
                  while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, count + 1)) >= 0) {
                    count++;
                  }
                  s = count;
                }
              }
            }
          }
          if (s > 0) return this.dae.addIntLiteral(s as i32);
          if (this.flattenerPtr != 0) {
            let flSize = changetype<ModelicaFlattener>(this.flattenerPtr);
            if (!locIsNull(flSize.currentClassLoc)) {
              let rawNameId = this.dae.getExprData1(arrId);
              let clsDim = flSize.evalConstantDimInClass(flSize.currentClassLoc, rawNameId, dim as i32, pool);
              if (clsDim < 0 && nameId != rawNameId) {
                clsDim = flSize.evalConstantDimInClass(flSize.currentClassLoc, nameId, dim as i32, pool);
              }
              if (clsDim >= 0) return this.dae.addIntLiteral(clsDim);
            }
          }
        }
      } else {
        // size(A) without dim returns Integer[:] vector with all dimensions
        let d1: u32 = 0;
        let d2: u32 = 0;
        let d3: u32 = 0;
        if (this.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
          d1 = this.dae.getExprData1(arrId);
          if (d1 > 0) {
            let e0 = getArrayCtorElement(this.dae, arrId, 0);
            if (this.dae.getExprKind(e0) == ExprKind.ArrayCtor) {
              d2 = this.dae.getExprData1(e0);
              if (d2 > 0) {
                let e00 = getArrayCtorElement(this.dae, e0, 0);
                if (this.dae.getExprKind(e00) == ExprKind.ArrayCtor) {
                  d3 = this.dae.getExprData1(e00);
                }
              }
            }
          }
        } else if (this.dae.getExprKind(arrId) == ExprKind.Name) {
          let nameId = this.resolveVarName(this.dae.getExprData1(arrId));
          d1 = this.getArrayShapeDim(nameId, 1);
          d2 = this.getArrayShapeDim(nameId, 2);
          d3 = this.getArrayShapeDim(nameId, 3);
          if (d1 == 0) {
            let vIdx = this.dae.lookupVariableByName(nameId);
            if (vIdx >= 0) {
              d1 = this.dae.getVarShapeDim(vIdx as u32, 0) as u32;
              d2 = this.dae.getVarShapeDim(vIdx as u32, 1) as u32;
            } else {
              let test1 = concatArrayIndex1D(pool, nameId, 1);
              if (this.dae.lookupVariableByName(test1) >= 0) {
                let count: u32 = 1;
                while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, nameId, count + 1)) >= 0) {
                  count++;
                }
                d1 = count;
              }
            }
          }
        }
        if (d1 > 0) {
          let sStart = this.tempBuffer.length;
          this.tempBuffer.push(this.dae.addIntLiteral(d1 as i32));
          let totalDims: u32 = 1;
          if (d2 > 0) {
            this.tempBuffer.push(this.dae.addIntLiteral(d2 as i32));
            totalDims = 2;
            if (d3 > 0) {
              this.tempBuffer.push(this.dae.addIntLiteral(d3 as i32));
              totalDims = 3;
            }
          }
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, sStart, totalDims);
          this.tempBuffer.length = sStart;
          return ctorId;
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "ndims") && argCount == 1) {
      let arrId = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(arrId) == ExprKind.ArrayCtor) {
        let firstElem = getArrayCtorElement(this.dae, arrId, 0);
        if (this.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
          let subElem = getArrayCtorElement(this.dae, firstElem, 0);
          if (this.dae.getExprKind(subElem) == ExprKind.ArrayCtor) {
            return this.dae.addIntLiteral(3);
          }
          return this.dae.addIntLiteral(2);
        }
        return this.dae.addIntLiteral(1);
      } else if (this.dae.getExprKind(arrId) == ExprKind.Name) {
        let nameId = this.resolveVarName(this.dae.getExprData1(arrId));
        let nd = this.getArrayNDims(nameId);
        if (nd > 0) return this.dae.addIntLiteral(nd as i32);
      }
    }

    // --- 4b. Constant Array Generators (`zeros`, `ones`, `fill`, `identity`, `linspace`) ---
    // Materializes 1D, 2D, and 3D nested `ArrayCtor` trees directly in linear memory.
    if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount >= 1) {
      let a0 = this.tempBuffer.get(argStart);
      let d1Val = this.evalConstIntArg(a0);
      if (d1Val >= 0 && d1Val <= 65536) {
        let d1 = d1Val as u32;
        if (argCount == 1) {
          let zStart = this.tempBuffer.length;
          let zeroLit = this.dae.addIntLiteral(0);
          for (let i: u32 = 0; i < d1; i++) this.tempBuffer.push(zeroLit);
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d1);
          this.tempBuffer.length = zStart;
          return ctorId;
        } else if (argCount == 2) {
          let a1 = this.tempBuffer.get(argStart + 1);
          let d2Val = this.evalConstIntArg(a1);
          if (d2Val >= 0 && (d1 as u64) * (d2Val as u64) <= 65536) {
            let d2 = d2Val as u32;
            let zStart = this.tempBuffer.length;
            let zeroLit = this.dae.addIntLiteral(0);
            for (let j: u32 = 0; j < d2; j++) this.tempBuffer.push(zeroLit);
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d2);
            this.tempBuffer.length = zStart;
            for (let i: u32 = 0; i < d1; i++) this.tempBuffer.push(rowCtorId);
            let matCtorId = d1 == 0 ? this.dae.addExpression(ExprKind.ArrayCtor, 0, rowCtorId, 0xffffffff) : addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d1);
            this.tempBuffer.length = zStart;
            return matCtorId;
          }
        } else if (argCount == 3) {
          let a1 = this.tempBuffer.get(argStart + 1);
          let a2 = this.tempBuffer.get(argStart + 2);
          let d2Val = this.evalConstIntArg(a1);
          let d3Val = this.evalConstIntArg(a2);
          if (d2Val >= 0 && d3Val >= 0 && (d1 as u64) * (d2Val as u64) * (d3Val as u64) <= 65536) {
            let d2 = d2Val as u32;
            let d3 = d3Val as u32;
            let zStart = this.tempBuffer.length;
            let zeroLit = this.dae.addIntLiteral(0);
            for (let k: u32 = 0; k < d3; k++) this.tempBuffer.push(zeroLit);
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d3);
            this.tempBuffer.length = zStart;
            for (let j: u32 = 0; j < d2; j++) this.tempBuffer.push(rowCtorId);
            let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d2);
            this.tempBuffer.length = zStart;
            for (let i: u32 = 0; i < d1; i++) this.tempBuffer.push(matCtorId);
            let cubeCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, zStart, d1);
            this.tempBuffer.length = zStart;
            return cubeCtorId;
          }
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "ones") && argCount >= 1) {
      let a0 = this.tempBuffer.get(argStart);
      let d1Val = this.evalConstIntArg(a0);
      if (d1Val >= 0 && d1Val <= 65536) {
        let d1 = d1Val as u32;
        let oneLit = this.dae.addIntLiteral(1);
        if (argCount == 1) {
          let oStart = this.tempBuffer.length;
          for (let i: u32 = 0; i < d1; i++) this.tempBuffer.push(oneLit);
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, oStart, d1);
          this.tempBuffer.length = oStart;
          return ctorId;
        } else if (argCount == 2) {
          let a1 = this.tempBuffer.get(argStart + 1);
          let d2Val = this.evalConstIntArg(a1);
          if (d2Val >= 0 && (d1 as u64) * (d2Val as u64) <= 65536) {
            let d2 = d2Val as u32;
            let oStart = this.tempBuffer.length;
            for (let j: u32 = 0; j < d2; j++) this.tempBuffer.push(oneLit);
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, oStart, d2);
            this.tempBuffer.length = oStart;
            for (let i: u32 = 0; i < d1; i++) this.tempBuffer.push(rowCtorId);
            let matCtorId = d1 == 0 ? this.dae.addExpression(ExprKind.ArrayCtor, 0, rowCtorId, 0xffffffff) : addArrayCtorFromChunked(this.dae, this.tempBuffer, oStart, d1);
            this.tempBuffer.length = oStart;
            return matCtorId;
          }
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "fill") && argCount >= 2 && argCount <= 9) {
      let valId = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(valId) == ExprKind.Name) {
        valId = resolveVarToArrayCtor(this.dae, pool, valId, this.tempBuffer);
      }
      let nDims: u32 = argCount - 1;
      let dimsStart = this.tempBuffer.length;
      let prod: u64 = 1;
      let dimsValid = true;
      for (let k: u32 = 0; k < nDims; k++) {
        let a = this.tempBuffer.get(argStart + 1 + k);
        let dVal = this.evalConstIntArg(a);
        if (dVal < 0) {
          dimsValid = false;
          break;
        }
        let dU = dVal as u32;
        if (dU > 0) {
          prod *= (dU as u64);
          if (prod > 65536) {
            dimsValid = false;
            break;
          }
        }
        this.tempBuffer.push(dU);
      }
      if (dimsValid) {
        let curElem = valId;
        for (let k: i32 = (nDims as i32) - 1; k >= 0; k--) {
          let dim = this.tempBuffer.get(dimsStart + (k as u32));
          if (dim == 0) {
            curElem = this.dae.addExpression(ExprKind.ArrayCtor, 0, curElem, 0xffffffff);
          } else {
            let fStart = this.tempBuffer.length;
            for (let i: u32 = 0; i < dim; i++) this.tempBuffer.push(curElem);
            curElem = addArrayCtorFromChunked(this.dae, this.tempBuffer, fStart, dim);
            this.tempBuffer.length = fStart;
          }
        }
        this.tempBuffer.length = dimsStart;
        return curElem;
      }
      this.tempBuffer.length = dimsStart;
    }

    if (poolMatchesSimple(pool, fnNameId, "identity") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let nVal = this.evalConstIntArg(a0);
      if (nVal >= 0 && nVal <= 256) {
        let n = nVal as u32;
        let matStart = this.tempBuffer.length;
        let zeroLit = this.dae.addIntLiteral(0);
        let oneLit = this.dae.addIntLiteral(1);
        for (let i: u32 = 0; i < n; i++) {
          let rowStart = this.tempBuffer.length;
          for (let j: u32 = 0; j < n; j++) {
            this.tempBuffer.push(i == j ? oneLit : zeroLit);
          }
          let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, n);
          this.tempBuffer.length = rowStart;
          this.tempBuffer.push(rowCtorId);
        }
        let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, n);
        this.tempBuffer.length = matStart;
        return matCtorId;
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "linspace") && argCount == 3) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let a2 = this.tempBuffer.get(argStart + 2);
      let nVal = this.evalConstIntArg(a2);
      if (nVal >= 1 && nVal <= 65536) {
        let n = nVal as u32;
        let x1 = this.castToReal(a0);
        let x2 = this.castToReal(a1);
        let k0 = this.dae.getExprKind(x1);
        let k1 = this.dae.getExprKind(x2);
        if (k0 == ExprKind.RealLiteral && k1 == ExprKind.RealLiteral) {
          let v1 = this.dae.getExprRealValue(x1);
          let v2 = this.dae.getExprRealValue(x2);
          if (n == 1) {
            let lStart = this.tempBuffer.length;
            this.tempBuffer.push(this.dae.addRealLiteral(v1));
            let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, lStart, 1);
            this.tempBuffer.length = lStart;
            return ctorId;
          } else {
            let step = (v2 - v1) / ((n - 1) as f64);
            let lStart = this.tempBuffer.length;
            for (let i: u32 = 0; i < n; i++) {
              this.tempBuffer.push(this.dae.addRealLiteral(v1 + (i as f64) * step));
            }
            let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, lStart, n);
            this.tempBuffer.length = lStart;
            return ctorId;
          }
        } else {
          if (n == 1) {
            let lStart = this.tempBuffer.length;
            this.tempBuffer.push(x1);
            let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, lStart, 1);
            this.tempBuffer.length = lStart;
            return ctorId;
          } else {
            let isZeroStart = k0 == ExprKind.RealLiteral && this.dae.getExprRealValue(x1) == 0.0;
            let span = isZeroStart ? x2 : this.lowerBinary(BinOp.Sub as u16, x2, x1);
            let lStart = this.tempBuffer.length;
            for (let i: u32 = 0; i < n; i++) {
              let elemId: u32;
              if (i == 0) {
                elemId = x1;
              } else if (i == n - 1) {
                elemId = x2;
              } else {
                let frac = this.dae.addRealLiteral((i as f64) / ((n - 1) as f64));
                let scaled = this.lowerBinary(BinOp.Mul as u16, span, frac);
                elemId = isZeroStart ? scaled : this.lowerBinary(BinOp.Add as u16, x1, scaled);
              }
              this.tempBuffer.push(elemId);
            }
            let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, lStart, n);
            this.tempBuffer.length = lStart;
            return ctorId;
          }
        }
      }
    }

    // --- 4c. Array Reshaping, Linear Algebra & Concatenation (`scalar`, `vector`, `matrix`, `cross`, `skew`, `cat`, `array`) ---
    if (poolMatchesSimple(pool, fnNameId, "scalar") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let a0Arr = a0;
      if (this.dae.getExprKind(a0Arr) == ExprKind.Name) {
        a0Arr = resolveVarToArrayCtor(this.dae, pool, a0Arr, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0Arr) != ExprKind.ArrayCtor) return 0xffffffff;
      while (this.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
        if (this.dae.getExprData1(a0Arr) != 1) return 0xffffffff;
        a0Arr = getArrayCtorElement(this.dae, a0Arr, 0);
      }
      return a0Arr;
    }

    if (poolMatchesSimple(pool, fnNameId, "vector") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let a0Arr = a0;
      if (this.dae.getExprKind(a0Arr) == ExprKind.Name) {
        a0Arr = resolveVarToArrayCtor(this.dae, pool, a0Arr, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
        let vecStart = this.tempBuffer.length;
        if (collectVectorElements(this.dae, a0Arr, this.tempBuffer, false)) {
          let vecCount = this.tempBuffer.length - vecStart;
          let vecCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, vecStart, vecCount);
          this.tempBuffer.length = vecStart;
          return vecCtorId;
        }
        this.tempBuffer.length = vecStart;
        return 0xffffffff;
      }
      // Scalar argument: vector(1) -> {1}
      let vecStart = this.tempBuffer.length;
      this.tempBuffer.push(a0);
      let vecCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, vecStart, 1);
      this.tempBuffer.length = vecStart;
      return vecCtorId;
    }

    if (poolMatchesSimple(pool, fnNameId, "pure") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.Call) {
        return a0;
      }
      return 0xffffffff;
    }

    if (poolMatchesSimple(pool, fnNameId, "promote") && argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      if (this.dae.getExprKind(a0) == ExprKind.Name) {
        a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      }
      let targetRank: i32 = -1;
      if (this.dae.getExprKind(a1) == ExprKind.IntLiteral) {
        targetRank = this.dae.getExprData1(a1) as i32;
      }
      if (targetRank >= 0) {
        let curRank: i32 = 0;
        let probe = a0;
        while (this.dae.getExprKind(probe) == ExprKind.ArrayCtor) {
          curRank++;
          if (this.dae.getExprData1(probe) == 0) break;
          probe = getArrayCtorElement(this.dae, probe, 0);
        }
        let res = a0;
        while (curRank < targetRank) {
          let pStart = this.tempBuffer.length;
          this.tempBuffer.push(res);
          res = addArrayCtorFromChunked(this.dae, this.tempBuffer, pStart, 1);
          this.tempBuffer.length = pStart;
          curRank++;
        }
        return res;
      }
      return 0xffffffff;
    }

    if (
      (poolMatchesSimple(pool, fnNameId, "der") || poolMatchesSimple(pool, fnNameId, "edge")) &&
      argCount == 1
    ) {
      let a0 = this.tempBuffer.get(argStart);
      let a0Arr = a0;
      if (this.dae.getExprKind(a0Arr) == ExprKind.Name) {
        a0Arr = resolveVarToArrayCtor(this.dae, pool, a0Arr, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
        let isDer = poolMatchesSimple(pool, fnNameId, "der");
        let n = this.dae.getExprData1(a0Arr);
        let outStart = this.tempBuffer.length;
        for (let i: u32 = 0; i < n; i++) {
          let el = getArrayCtorElement(this.dae, a0Arr, i);
          let ek = this.dae.getExprKind(el);
          if (ek == ExprKind.ArrayCtor) {
            let m = this.dae.getExprData1(el);
            let rowStart = this.tempBuffer.length;
            for (let j: u32 = 0; j < m; j++) {
              let subEl = getArrayCtorElement(this.dae, el, j);
              let sek = this.dae.getExprKind(subEl);
              if (isDer && (sek == ExprKind.IntLiteral || sek == ExprKind.RealLiteral)) {
                this.tempBuffer.push(this.dae.addRealLiteral(0.0));
              } else {
                this.tempBuffer.push(this.dae.addCall(fnNameId as i32, subEl, 1));
              }
            }
            let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, m);
            this.tempBuffer.length = rowStart;
            this.tempBuffer.push(rowCtor);
          } else if (isDer && (ek == ExprKind.IntLiteral || ek == ExprKind.RealLiteral)) {
            this.tempBuffer.push(this.dae.addRealLiteral(0.0));
          } else {
            this.tempBuffer.push(this.dae.addCall(fnNameId as i32, el, 1));
          }
        }
        let resCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, outStart, n);
        this.tempBuffer.length = outStart;
        return resCtor;
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "symmetric") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.Name) {
        a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
        let n = this.dae.getExprData1(a0);
        if (n > 0) {
          let row0 = getArrayCtorElement(this.dae, a0, 0);
          if (this.dae.getExprKind(row0) == ExprKind.ArrayCtor && this.dae.getExprData1(row0) == n) {
            let valid = true;
            for (let i: u32 = 1; i < n; i++) {
              let r = getArrayCtorElement(this.dae, a0, i);
              if (this.dae.getExprKind(r) != ExprKind.ArrayCtor || this.dae.getExprData1(r) != n) {
                valid = false;
                break;
              }
            }
            if (valid) {
              let outerStart = this.tempBuffer.length;
              for (let i: u32 = 0; i < n; i++) {
                let rowI = getArrayCtorElement(this.dae, a0, i);
                let innerStart = this.tempBuffer.length;
                for (let j: u32 = 0; j < n; j++) {
                  if (i <= j) {
                    this.tempBuffer.push(getArrayCtorElement(this.dae, rowI, j));
                  } else {
                    let rowJ = getArrayCtorElement(this.dae, a0, j);
                    this.tempBuffer.push(getArrayCtorElement(this.dae, rowJ, i));
                  }
                }
                let newRowId = addArrayCtorFromChunked(this.dae, this.tempBuffer, innerStart, n);
                this.tempBuffer.length = innerStart;
                this.tempBuffer.push(newRowId);
              }
              let matId = addArrayCtorFromChunked(this.dae, this.tempBuffer, outerStart, n);
              this.tempBuffer.length = outerStart;
              return matId;
            }
          }
        }
      }
      return 0xffffffff;
    }

    if (poolMatchesSimple(pool, fnNameId, "outerProduct") && argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      if (this.dae.getExprKind(a0) == ExprKind.Name) {
        a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      }
      if (this.dae.getExprKind(a1) == ExprKind.Name) {
        a1 = resolveVarToArrayCtor(this.dae, pool, a1, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor && this.dae.getExprKind(a1) == ExprKind.ArrayCtor) {
        let m = this.dae.getExprData1(a0);
        let n = this.dae.getExprData1(a1);
        let outerStart = this.tempBuffer.length;
        for (let i: u32 = 0; i < m; i++) {
          let ui = getArrayCtorElement(this.dae, a0, i);
          let innerStart = this.tempBuffer.length;
          for (let j: u32 = 0; j < n; j++) {
            let vj = getArrayCtorElement(this.dae, a1, j);
            let prod = this.lowerBinary(BinOp.Mul as u16, ui, vj);
            this.tempBuffer.push(prod);
          }
          let rowId = addArrayCtorFromChunked(this.dae, this.tempBuffer, innerStart, n);
          this.tempBuffer.length = innerStart;
          this.tempBuffer.push(rowId);
        }
        let matId = addArrayCtorFromChunked(this.dae, this.tempBuffer, outerStart, m);
        this.tempBuffer.length = outerStart;
        return matId;
      }
      return 0xffffffff;
    }

    if (poolMatchesSimple(pool, fnNameId, "transpose") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.Name) {
        a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
        let rows = this.dae.getExprData1(a0);
        if (rows > 0) {
          let row0 = getArrayCtorElement(this.dae, a0, 0);
          if (this.dae.getExprKind(row0) == ExprKind.ArrayCtor) {
            let cols = this.dae.getExprData1(row0);
            if (cols > 0) {
              let valid = true;
              for (let i: u32 = 1; i < rows; i++) {
                let r = getArrayCtorElement(this.dae, a0, i);
                if (this.dae.getExprKind(r) != ExprKind.ArrayCtor || this.dae.getExprData1(r) != cols) {
                  valid = false;
                  break;
                }
              }
              if (valid) {
                let outerStart = this.tempBuffer.length;
                for (let j: u32 = 0; j < cols; j++) {
                  let innerStart = this.tempBuffer.length;
                  for (let i: u32 = 0; i < rows; i++) {
                    let rowI = getArrayCtorElement(this.dae, a0, i);
                    this.tempBuffer.push(getArrayCtorElement(this.dae, rowI, j));
                  }
                  let newRow = addArrayCtorFromChunked(this.dae, this.tempBuffer, innerStart, rows);
                  this.tempBuffer.length = innerStart;
                  this.tempBuffer.push(newRow);
                }
                let matId = addArrayCtorFromChunked(this.dae, this.tempBuffer, outerStart, cols);
                this.tempBuffer.length = outerStart;
                return matId;
              }
            }
          }
        }
      }
      return 0xffffffff;
    }

    if (poolMatchesSimple(pool, fnNameId, "diagonal") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.Name) {
        a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor) {
        let n = this.dae.getExprData1(a0);
        if (n > 0) {
          let firstElem = getArrayCtorElement(this.dae, a0, 0);
          let isReal = this.isRealExpr(firstElem);
          let zeroExpr = isReal ? this.dae.addRealLiteral(0.0) : this.dae.addIntLiteral(0);
          let outerStart = this.tempBuffer.length;
          for (let i: u32 = 0; i < n; i++) {
            let innerStart = this.tempBuffer.length;
            for (let j: u32 = 0; j < n; j++) {
              this.tempBuffer.push(i == j ? getArrayCtorElement(this.dae, a0, i) : zeroExpr);
            }
            let rowId = addArrayCtorFromChunked(this.dae, this.tempBuffer, innerStart, n);
            this.tempBuffer.length = innerStart;
            this.tempBuffer.push(rowId);
          }
          let matId = addArrayCtorFromChunked(this.dae, this.tempBuffer, outerStart, n);
          this.tempBuffer.length = outerStart;
          return matId;
        }
      }
      return 0xffffffff;
    }

    if (poolMatchesSimple(pool, fnNameId, "matrix") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let a0Arr = a0;
      if (this.dae.getExprKind(a0Arr) == ExprKind.Name) {
        a0Arr = resolveVarToArrayCtor(this.dae, pool, a0Arr, this.tempBuffer);
      }
      if (this.dae.getExprKind(a0Arr) == ExprKind.ArrayCtor) {
        let count = this.dae.getExprData1(a0Arr);
        if (count > 0) {
          let firstElem = getArrayCtorElement(this.dae, a0Arr, 0);
          if (this.dae.getExprKind(firstElem) == ExprKind.ArrayCtor) {
            let subCount = this.dae.getExprData1(firstElem);
            if (subCount > 0) {
              let subFirst = getArrayCtorElement(this.dae, firstElem, 0);
              if (this.dae.getExprKind(subFirst) == ExprKind.ArrayCtor) {
                if (this.dae.getExprData1(subFirst) == 1) {
                  let matStart = this.tempBuffer.length;
                  for (let i: u32 = 0; i < count; i++) {
                    let rowExpr = getArrayCtorElement(this.dae, a0Arr, i);
                    let rCount = this.dae.getExprData1(rowExpr);
                    let rStart = this.tempBuffer.length;
                    for (let j: u32 = 0; j < rCount; j++) {
                      let cellExpr = getArrayCtorElement(this.dae, rowExpr, j);
                      this.tempBuffer.push(getArrayCtorElement(this.dae, cellExpr, 0));
                    }
                    let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rStart, rCount);
                    this.tempBuffer.length = rStart;
                    this.tempBuffer.push(rowCtorId);
                  }
                  let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, count);
                  this.tempBuffer.length = matStart;
                  return matCtorId;
                }
                return 0xffffffff;
              }
            }
            return a0Arr;
          }
          let matStart = this.tempBuffer.length;
          for (let i: u32 = 0; i < count; i++) {
            let elem = getArrayCtorElement(this.dae, a0Arr, i);
            let rowStart = this.tempBuffer.length;
            this.tempBuffer.push(elem);
            let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, 1);
            this.tempBuffer.length = rowStart;
            this.tempBuffer.push(rowCtorId);
          }
          let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, count);
          this.tempBuffer.length = matStart;
          return matCtorId;
        }
      } else {
        // Scalar to 1x1 matrix {{a0}}
        let rowStart = this.tempBuffer.length;
        this.tempBuffer.push(a0);
        let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, 1);
        this.tempBuffer.length = rowStart;
        this.tempBuffer.push(rowCtorId);
        let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, 1);
        this.tempBuffer.length = rowStart;
        return matCtorId;
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "cross") && argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      if (this.dae.getExprKind(a0) == ExprKind.Name) a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      if (this.dae.getExprKind(a1) == ExprKind.Name) a1 = resolveVarToArrayCtor(this.dae, pool, a1, this.tempBuffer);
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor && this.dae.getExprKind(a1) == ExprKind.ArrayCtor) {
        if (this.dae.getExprData1(a0) == 3 && this.dae.getExprData1(a1) == 3) {
          let x0 = getArrayCtorElement(this.dae, a0, 0);
          let x1 = getArrayCtorElement(this.dae, a0, 1);
          let x2 = getArrayCtorElement(this.dae, a0, 2);
          let y0 = getArrayCtorElement(this.dae, a1, 0);
          let y1 = getArrayCtorElement(this.dae, a1, 1);
          let y2 = getArrayCtorElement(this.dae, a1, 2);
          if (!this.isRealExpr(x0)) x0 = this.wrapRealCast(x0);
          if (!this.isRealExpr(x1)) x1 = this.wrapRealCast(x1);
          if (!this.isRealExpr(x2)) x2 = this.wrapRealCast(x2);
          if (!this.isRealExpr(y0)) y0 = this.wrapRealCast(y0);
          if (!this.isRealExpr(y1)) y1 = this.wrapRealCast(y1);
          if (!this.isRealExpr(y2)) y2 = this.wrapRealCast(y2);
          let z0 = this.lowerBinary(BinOp.Sub as u16, this.lowerBinary(BinOp.Mul as u16, x1, y2), this.lowerBinary(BinOp.Mul as u16, x2, y1));
          let z1 = this.lowerBinary(BinOp.Sub as u16, this.lowerBinary(BinOp.Mul as u16, x2, y0), this.lowerBinary(BinOp.Mul as u16, x0, y2));
          let z2 = this.lowerBinary(BinOp.Sub as u16, this.lowerBinary(BinOp.Mul as u16, x0, y1), this.lowerBinary(BinOp.Mul as u16, x1, y0));
          let cStart = this.tempBuffer.length;
          this.tempBuffer.push(z0);
          this.tempBuffer.push(z1);
          this.tempBuffer.push(z2);
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, cStart, 3);
          this.tempBuffer.length = cStart;
          return ctorId;
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "delay") && (argCount == 2 || argCount == 3)) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let a2 = argCount == 3 ? this.tempBuffer.get(argStart + 2) : a1;
      if (!this.isRealExpr(a0)) a0 = this.wrapRealCast(a0);
      if (!this.isRealExpr(a1)) a1 = this.wrapRealCast(a1);
      if (!this.isRealExpr(a2)) a2 = this.wrapRealCast(a2);
      if (this.dae.getExprKind(a1) == ExprKind.RealLiteral && this.dae.getExprRealValue(a1) == 0.0) {
        return a0;
      }
      let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
      this.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
      this.dae.addExpression(ExprKind.Tuple, 0, a2, 0);
      return callId;
    }

    if (poolMatchesSimple(pool, fnNameId, "Clock") && argCount == 2 && this.flattenerPtr != 0) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      if (this.isIntExpr(a1) && this.dae.getExprKind(a1) != ExprKind.IntLiteral) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        if (flattener.evalConstScalar(a1, 0, true, false)) {
          a1 = this.dae.addIntLiteral(Math.round(flattener.scalarOutVal) as i32);
          let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
          return callId;
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "Clock") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.isIntExpr(a0)) {
        let oneInt = this.dae.addIntLiteral(1);
        let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
        this.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
        return callId;
      }
      let a0Kind = this.dae.getExprKind(a0);
      let isBoolArg = a0Kind == ExprKind.BoolLiteral;
      if (!isBoolArg && a0Kind == ExprKind.Binary) {
        let op = this.dae.getExprData1(a0) as u16;
        isBoolArg = op == (BinOp.Lt as u16) || op == (BinOp.Lte as u16) ||
                    op == (BinOp.Gt as u16) || op == (BinOp.Gte as u16) ||
                    op == (BinOp.Eq as u16) || op == (BinOp.Neq as u16) ||
                    op == (BinOp.And as u16) || op == (BinOp.Or as u16);
      } else if (!isBoolArg && a0Kind == ExprKind.Name) {
        let v = this.dae.lookupVariableByName(this.resolveVarName(this.dae.getExprData1(a0)));
        if (v >= 0 && this.dae.getVarType(v as u32) == (VarType.Boolean as i32)) isBoolArg = true;
      }
      if (isBoolArg) {
        let zeroReal = this.dae.addRealLiteral(0.0);
        let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
        this.dae.addExpression(ExprKind.Tuple, 0, zeroReal, 0);
        return callId;
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "backSample") && argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let oneInt = this.dae.addIntLiteral(1);
      let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
      this.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
      this.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
      return callId;
    }

    if (poolMatchesSimple(pool, fnNameId, "sample") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let clockId = internStaticString(pool, "Clock");
      let clockCall = this.dae.addExpression(ExprKind.Call, clockId, 0xffffffff, 0);
      let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
      this.dae.addExpression(ExprKind.Tuple, 0, clockCall, 0);
      return callId;
    }

    if (poolMatchesSimple(pool, fnNameId, "shiftSample") && argCount == 2) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = this.tempBuffer.get(argStart + 1);
      let oneInt = this.dae.addIntLiteral(1);
      let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 3);
      this.dae.addExpression(ExprKind.Tuple, 0, a1, 0);
      this.dae.addExpression(ExprKind.Tuple, 0, oneInt, 0);
      return callId;
    }

    if ((poolMatchesSimple(pool, fnNameId, "subSample") || poolMatchesSimple(pool, fnNameId, "superSample")) && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      let zeroInt = this.dae.addIntLiteral(0);
      let callId = this.dae.addExpression(ExprKind.Call, fnNameId, a0, 2);
      this.dae.addExpression(ExprKind.Tuple, 0, zeroInt, 0);
      return callId;
    }

    if (this.flattenerPtr != 0 && pool.hasDot(fnNameId)) {
      let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
      let fnLoc = fl.findClassLoc(fl.currentClassLoc, fnNameId, pool);
      if (locIsNull(fnLoc)) fnLoc = fl.findClassLoc(fl.rootProgramLoc, fnNameId, pool);
      if (
        !locIsNull(fnLoc) &&
        !locIsNull(locFindMatchingDescendant(fnLoc, "external")) &&
        !locIsNull(locFindMatchingDescendant(fnLoc, "\"builtin\""))
      ) {
        let shortFnId = getPathLastPart(pool, fnNameId);
        let callId = this.dae.addExpression(ExprKind.Call, shortFnId, argCount > 0 ? this.tempBuffer.get(argStart) : 0xffffffff, argCount);
        for (let i: u32 = 1; i < argCount; i++) {
          this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(argStart + i), 0);
        }
        return callId;
      }
    }

    if (
      argCount == 1 &&
      this.flattenerPtr != 0 &&
      (poolMatchesSimple(pool, fnNameId, "Connections.isRoot") ||
        poolMatchesSimple(pool, fnNameId, "isRoot") ||
        poolMatchesSimple(pool, fnNameId, "Connections.rooted") ||
        poolMatchesSimple(pool, fnNameId, "rooted"))
    ) {
      let flOc = changetype<ModelicaFlattener>(this.flattenerPtr);
      let a0Oc = this.tempBuffer.get(argStart);
      let qNameId = flOc.resolveOverconstrainedArgName(a0Oc);
      if (qNameId != 0) {
        flOc.ocQueriedRoots.push(qNameId);
        flOc.ocQueriedRootCount++;
      }
      return this.dae.addExpression(ExprKind.Call, fnNameId, a0Oc, 1);
    }

    if (
      isOmcNewInst() &&
      this.flattenerPtr != 0 &&
      changetype<ModelicaFlattener>(this.flattenerPtr).isOmcCompatibility &&
      (argCount == 1 || argCount == 2) &&
      poolMatchesSimple(pool, fnNameId, "Complex")
    ) {
      let a0 = this.tempBuffer.get(argStart);
      let a1 = argCount >= 2 ? this.tempBuffer.get(argStart + 1) : this.dae.addRealLiteral(0.0);
      let k0 = this.dae.getExprKind(a0);
      let k1 = this.dae.getExprKind(a1);
      let r0 = this.isRealExpr(a0) ? a0 : this.castToReal(a0);
      let r1 = this.isRealExpr(a1) ? a1 : this.castToReal(a1);
      let isLitPair =
        (k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) &&
        (k1 == ExprKind.IntLiteral || k1 == ExprKind.RealLiteral);
      if (isLitPair) {
        let complexId = internStaticString(pool, "Complex");
        let callId = this.dae.addExpression(ExprKind.Call, complexId, r0, 2);
        this.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
        return callId;
      }
      let fromRealId = internStaticString(pool, "Complex.'constructor'.fromReal");
      let callId = this.dae.addExpression(ExprKind.Call, fromRealId, r0, 2);
      this.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
      return callId;
    }

    if (argCount == 1 && this.flattenerPtr != 0) {
      let tailSymId = getPathLastPart(pool, fnNameId);
      let isSymOri = poolMatchesSimple(pool, tailSymId, "symmetricOrientation");
      let isSymMat = poolMatchesSimple(pool, tailSymId, "symmetricOrientationMatrix");
      let isSymTrans = poolMatchesSimple(pool, tailSymId, "symmetricTransformationMatrix");
      if (isSymOri || isSymMat || isSymTrans) {
        let flSym = changetype<ModelicaFlattener>(this.flattenerPtr);
        let symFnLoc = flSym.findClassLoc(flSym.currentClassLoc, fnNameId, pool);
        if (locIsNull(symFnLoc)) symFnLoc = flSym.findClassLoc(flSym.rootProgramLoc, fnNameId, pool);
        let symCheckId = !locIsNull(symFnLoc) ? flSym.getCanonicalClassName(symFnLoc, pool) : 0;
        if (symCheckId == 0) symCheckId = fnNameId;
        if (pool.hasPrefix(symCheckId, internStaticString(pool, "Modelica.Electrical.Polyphase.Functions."))) {
          let a0Sym = this.tempBuffer.get(argStart);
          if (flSym.evalConstScalar(a0Sym, 0, true)) {
            let mVal = Math.round(flSym.scalarOutVal) as i32;
            if (mVal >= 1 && mVal <= 64 && Math.abs(flSym.scalarOutVal - (mVal as f64)) < 1e-9) {
              if (isSymOri) {
                let oVec = evalSymmetricOrientation(mVal);
                let vecStart = this.tempBuffer.length;
                for (let ii: i32 = 0; ii < mVal; ii++) {
                  this.tempBuffer.push(this.dae.addRealLiteral(oVec[ii]));
                }
                let ctorVec = addArrayCtorFromChunked(this.dae, this.tempBuffer, vecStart, mVal as u32);
                this.tempBuffer.length = vecStart;
                return ctorVec;
              } else if (isSymMat) {
                let oMat = evalSymmetricOrientationMatrix(mVal);
                let matStart = this.tempBuffer.length;
                for (let ii: i32 = 0; ii < mVal; ii++) {
                  let rowStart = this.tempBuffer.length;
                  let rOff = ii * mVal;
                  for (let jj: i32 = 0; jj < mVal; jj++) {
                    this.tempBuffer.push(this.dae.addRealLiteral(oMat[rOff + jj]));
                  }
                  let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, mVal as u32);
                  this.tempBuffer.length = rowStart;
                  this.tempBuffer.push(rowCtor);
                }
                let matCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, mVal as u32);
                this.tempBuffer.length = matStart;
                return matCtor;
              } else {
                let oMat = evalSymmetricOrientationMatrix(mVal);
                let nBase = evalNumberOfSymmetricBaseSystems(mVal);
                let mBase = mVal / nBase;
                let factor = (nBase as f64) / (mVal as f64);
                let complexId = internStaticString(pool, "Complex");
                let matStart = this.tempBuffer.length;
                for (let ii: i32 = 0; ii < mVal; ii++) {
                  let rowStart = this.tempBuffer.length;
                  let rOff = ii * mVal;
                  let blkI = ii / mBase;
                  for (let jj: i32 = 0; jj < mVal; jj++) {
                    let blkJ = jj / mBase;
                    let re: f64 = 0.0;
                    let im: f64 = 0.0;
                    if (blkI == blkJ) {
                      let ang = oMat[rOff + jj];
                      re = factor * Math.cos(ang);
                      im = factor * Math.sin(ang);
                      if (re == 0.0) re = 0.0;
                      if (im == 0.0) im = 0.0;
                    }
                    let reLit = this.dae.addRealLiteral(re);
                    let imLit = this.dae.addRealLiteral(im);
                    let cCall = this.dae.addExpression(ExprKind.Call, complexId, reLit, 2);
                    this.dae.addExpression(ExprKind.Tuple, 0, imLit, 0);
                    this.tempBuffer.push(cCall);
                  }
                  let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, mVal as u32);
                  this.tempBuffer.length = rowStart;
                  this.tempBuffer.push(rowCtor);
                }
                let matCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, mVal as u32);
                this.tempBuffer.length = matStart;
                return matCtor;
              }
            }
          }
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "skew") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.Name) a0 = resolveVarToArrayCtor(this.dae, pool, a0, this.tempBuffer);
      if (this.dae.getExprKind(a0) == ExprKind.ArrayCtor && this.dae.getExprData1(a0) == 3) {
        let x0 = getArrayCtorElement(this.dae, a0, 0);
        let x1 = getArrayCtorElement(this.dae, a0, 1);
        let x2 = getArrayCtorElement(this.dae, a0, 2);
        let zeroLit = this.dae.addRealLiteral(0.0);
        let negX0 = this.lowerUnary(UnaryOp.Negate as u16, x0);
        let negX1 = this.lowerUnary(UnaryOp.Negate as u16, x1);
        let negX2 = this.lowerUnary(UnaryOp.Negate as u16, x2);
        let r0Start = this.tempBuffer.length;
        this.tempBuffer.push(zeroLit);
        this.tempBuffer.push(negX2);
        this.tempBuffer.push(x1);
        let r0 = addArrayCtorFromChunked(this.dae, this.tempBuffer, r0Start, 3);
        this.tempBuffer.length = r0Start;
        this.tempBuffer.push(x2);
        this.tempBuffer.push(zeroLit);
        this.tempBuffer.push(negX0);
        let r1 = addArrayCtorFromChunked(this.dae, this.tempBuffer, r0Start, 3);
        this.tempBuffer.length = r0Start;
        this.tempBuffer.push(negX1);
        this.tempBuffer.push(x0);
        this.tempBuffer.push(zeroLit);
        let r2 = addArrayCtorFromChunked(this.dae, this.tempBuffer, r0Start, 3);
        this.tempBuffer.length = r0Start;

        let matStart = this.tempBuffer.length;
        this.tempBuffer.push(r0);
        this.tempBuffer.push(r1);
        this.tempBuffer.push(r2);
        let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, 3);
        this.tempBuffer.length = matStart;
        return matCtorId;
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "cat") && argCount >= 2) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.dae.getExprKind(a0) == ExprKind.IntLiteral) {
        let catDim = this.dae.getExprData1(a0);
        let catCtorId = this.catArrays(catDim, argStart + 1, argCount - 1);
        if (catCtorId != 0xffffffff) {
          return catCtorId;
        }
      }
    }

    if (poolMatchesSimple(pool, fnNameId, "array")) {
      let hasReal = false;
      let hasInt = false;
      let allNumeric = true;
      for (let i: u32 = 0; i < argCount; i++) {
        let aid = this.tempBuffer.get(argStart + i);
        let k = this.dae.getExprKind(aid);
        if (k == ExprKind.RealLiteral || (isOmcNewInst() && this.isRealExpr(aid))) {
          hasReal = true;
        } else if (k == ExprKind.IntLiteral) {
          hasInt = true;
        } else {
          allNumeric = false;
        }
      }
      if (hasReal && hasInt && argCount > 0) {
        let shouldPromote =
          isOmcNewInst() ||
          (allNumeric &&
            this.dae.getExprKind(this.tempBuffer.get(argStart)) == ExprKind.IntLiteral &&
            this.dae.getExprKind(this.tempBuffer.get(argStart + argCount - 1)) == ExprKind.RealLiteral);
        if (shouldPromote) {
          for (let i: u32 = 0; i < argCount; i++) {
            let aid = this.tempBuffer.get(argStart + i);
            if (this.dae.getExprKind(aid) == ExprKind.IntLiteral) {
              this.tempBuffer.set(argStart + i, this.castToReal(aid));
            }
          }
        }
      }
      return addArrayCtorFromChunked(this.dae, this.tempBuffer, argStart, argCount);
    }

    // Unwrap `noEvent(expr)` only when `expr` is a compile-time constant/parameter expression.
    if (poolMatchesSimple(pool, fnNameId, "noEvent") && argCount == 1) {
      let a0 = this.tempBuffer.get(argStart);
      if (this.flattenerPtr != 0) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        if (flattener.evalCondExpr(a0, 0, false, true) != 2 || flattener.evalConstScalar(a0, 0, false, true)) {
          return a0;
        }
      } else {
        let k0 = this.dae.getExprKind(a0);
        if (k0 == ExprKind.BoolLiteral || k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) {
          return a0;
        }
      }
    }

    // --- 4b. Vectorized user function call: fn({a, b, c}) -> {fn(a), fn(b), fn(c)} ---
    if (argCount >= 1 && this.flattenerPtr != 0) {
      let vecLen: u32 = 0;
      let vecValid = true;
      let hasVecArg = false;
      let resolvedStart = this.tempBuffer.length;
      for (let i: u32 = 0; i < argCount; i++) {
        let aid = this.tempBuffer.get(argStart + i);
        if (this.dae.getExprKind(aid) == ExprKind.Name) {
          let resolved = resolveVarToArrayCtor(this.dae, pool, aid, this.tempBuffer);
          if (resolved != aid) {
            let argNameId = this.dae.getExprData1(aid);
            let isArrCompField =
              pool.hasDot(argNameId) &&
              this.dae.lookupVariableByName(argNameId) == -1 &&
              this.dae.lookupVariableByName(concatArrayIndex1D(pool, argNameId, 1)) == -1 &&
              this.dae.lookupVariableByName(concatArrayIndex2D(pool, argNameId, 1, 1)) == -1 &&
              this.dae.lookupVariableByName(concatArrayIndex3D(pool, argNameId, 1, 1, 1)) == -1;
            let flPre = changetype<ModelicaFlattener>(this.flattenerPtr);
            if ((flPre.isOmcCompatibility && !isOmcNewInst()) || (isArrCompField && !(flPre.isOmcCompatibility && isOmcNewInst() && flPre.allowDeferredComprehension))) {
              this.tempBuffer.set(argStart + i, resolved);
            }
            aid = resolved;
          } else if (this.flattenerPtr != 0) {
            let flPre2 = changetype<ModelicaFlattener>(this.flattenerPtr);
            if (flPre2.allowDeferredComprehension && isOmcNewInst() && flPre2.isOmcCompatibility) {
              let aidDims = getExprDimensions(this.dae, aid, pool, this.flattenerPtr);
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
        this.tempBuffer.push(aid);
        if (this.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
          hasVecArg = true;
          let cnt = getArrayCtorCount(this.dae, aid);
          if (vecLen == 0) vecLen = cnt;
          else if (cnt != vecLen) { vecValid = false; }
        }
      }
      if (hasVecArg && vecValid && vecLen > 0 && vecLen <= 256) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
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
            let stkStart = this.tempBuffer.length;
            this.tempBuffer.push((comp & 0xffffffff) as u32);
            this.tempBuffer.push((comp >> 32) as u32);
            while (this.tempBuffer.length > stkStart) {
              let top = this.tempBuffer.length;
              let hi = this.tempBuffer.get(top - 1) as u64;
              let lo = this.tempBuffer.get(top - 2) as u64;
              this.tempBuffer.length = top - 2;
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
                  this.tempBuffer.push((ch & 0xffffffff) as u32);
                  this.tempBuffer.push((ch >> 32) as u32);
                }
                ch = locNextSibling(ch);
              }
              if (!allScalarParams) break;
            }
            this.tempBuffer.length = stkStart;
          }
          if (allScalarParams && seenInput >= argCount && seenOutput == 1) {
            if (isOmcNewInst() && flattener.isOmcCompatibility && flattener.allowDeferredComprehension && vecLen > 1) {
              let allVecFromNames = true;
              for (let i: u32 = 0; i < argCount; i++) {
                let resArg = this.tempBuffer.get(resolvedStart + i);
                let origArg = this.tempBuffer.get(argStart + i);
                let isVecDimName =
                  this.dae.getExprKind(origArg) == ExprKind.Name &&
                  ((getExprDimensions(this.dae, origArg, pool, this.flattenerPtr) >> 32) as u32) == vecLen &&
                  ((getExprDimensions(this.dae, origArg, pool, this.flattenerPtr) & 0xffffffff) as u32) == 0;
                if (this.dae.getExprKind(resArg) == ExprKind.ArrayCtor || isVecDimName) {
                  if (this.dae.getExprKind(origArg) != ExprKind.Name) {
                    allVecFromNames = false;
                    break;
                  }
                }
              }
              if (allVecFromNames) {
                let iterStr = "$i" + flattener.vecIterCounter.toString();
                flattener.vecIterCounter++;
                let iterSymId = internStaticString(pool, iterStr);
                let iterExpr = this.dae.addExpression(ExprKind.Name, iterSymId);
                let cArgStart = this.tempBuffer.length;
                for (let i: u32 = 0; i < argCount; i++) {
                  let resArg = this.tempBuffer.get(resolvedStart + i);
                  let origArg = this.tempBuffer.get(argStart + i);
                  let isVecDimName =
                    this.dae.getExprKind(origArg) == ExprKind.Name &&
                    ((getExprDimensions(this.dae, origArg, pool, this.flattenerPtr) >> 32) as u32) == vecLen &&
                    ((getExprDimensions(this.dae, origArg, pool, this.flattenerPtr) & 0xffffffff) as u32) == 0;
                  if (this.dae.getExprKind(resArg) == ExprKind.ArrayCtor || isVecDimName) {
                    this.tempBuffer.push(this.dae.addExpression(ExprKind.Subscript, origArg, iterExpr, 1));
                  } else {
                    this.tempBuffer.push(origArg);
                  }
                }
                let bodyCall = this.dae.addExpression(ExprKind.Call, fnNameId, this.tempBuffer.get(cArgStart), argCount);
                for (let i: u32 = 1; i < argCount; i++) {
                  this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(cArgStart + i), 0);
                }
                this.tempBuffer.length = resolvedStart;
                let oneExpr = this.dae.addIntLiteral(1);
                let stopExpr = this.dae.addIntLiteral(vecLen as i32);
                let rangeExpr = this.dae.addExpression(ExprKind.Range, oneExpr, 0xffffffff, stopExpr);
                let arrKwId = internStaticString(pool, "array");
                let compId = this.dae.addExpression(ExprKind.Comprehension, arrKwId, bodyCall, 1);
                this.dae.addExpression(ExprKind.Tuple, iterSymId, rangeExpr, 0);
                return compId;
              }
            }
            let resStart = this.tempBuffer.length;
            for (let k: u32 = 0; k < vecLen; k++) {
              let callArgStart = this.tempBuffer.length;
              for (let i: u32 = 0; i < argCount; i++) {
                let aid = this.tempBuffer.get(resolvedStart + i);
                if (this.dae.getExprKind(aid) == ExprKind.ArrayCtor) {
                  this.tempBuffer.push(getArrayCtorElement(this.dae, aid, k));
                } else {
                  this.tempBuffer.push(aid);
                }
              }
              let elemCall = this.lowerFunctionCall(fnNameId, callArgStart, argCount);
              if (elemCall == 0xffffffff) {
                elemCall = this.dae.addExpression(ExprKind.Call, fnNameId, this.tempBuffer.get(callArgStart), argCount);
                for (let i: u32 = 1; i < argCount; i++) {
                  this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(callArgStart + i), 0);
                }
              }
              this.tempBuffer.length = callArgStart;
              this.tempBuffer.push(elemCall);
            }
            let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, vecLen);
            this.tempBuffer.length = resolvedStart;
            return ctorId;
          }
        }
      }
      for (let ri: u32 = 0; ri < argCount; ri++) {
        let origAid = this.tempBuffer.get(argStart + ri);
        let resAid = this.tempBuffer.get(resolvedStart + ri);
        if (resAid != origAid && this.dae.getExprKind(origAid) == ExprKind.Name) {
          let argNameId = this.dae.getExprData1(origAid);
          let isArrCompField =
            pool.hasDot(argNameId) &&
            this.dae.lookupVariableByName(argNameId) == -1 &&
            this.dae.lookupVariableByName(concatArrayIndex1D(pool, argNameId, 1)) == -1 &&
            this.dae.lookupVariableByName(concatArrayIndex2D(pool, argNameId, 1, 1)) == -1 &&
            this.dae.lookupVariableByName(concatArrayIndex3D(pool, argNameId, 1, 1, 1)) == -1;
          if (isArrCompField) {
            this.tempBuffer.set(argStart + ri, resAid);
          }
        }
      }
      this.tempBuffer.length = resolvedStart;
    }

    // --- 5. Fallback Bailout ---
    // Functions not recognized or requiring full user-defined function inlining return `0xffffffff`.
    return 0xffffffff;
  }

  private findDirectForIndices(nodeLoc: u64, isRoot: boolean = true): u64 {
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
        let nested = this.findDirectForIndices(ch, false);
        if (!locIsNull(nested)) return nested;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  lowerArrayComprehension(loc: u64, forInd: u64): u32 {
    let pool = this.dae.getStringPool();
    let bodyLoc: u64 = 0;
    let searchLoc: u64 = loc;
    while (!locIsNull(searchLoc)) {
      let ch = locFirstChild(searchLoc);
      let nestedArrArgs: u64 = 0;
      while (!locIsNull(ch)) {
        if (locLen(ch) > 0) {
          if (locMatches(ch, "for") || locType(ch) == SyntaxType.FOR_INDICES) break;
          if (!locMatches(ch, "{") && !locMatches(ch, "(") && !locMatches(ch, ")")) {
            if (locType(ch) != SyntaxType.EXPRESSION && !locIsNull(this.findDirectForIndices(ch, false))) {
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

    let rangePrefixPathId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
    let ok1 = parseForIndexRange(fi1, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
    if (ok1 == 0) return 0xffffffff;
    let var1 = rangeInfo.get(0) as u32;
    let s1 = rangeInfo.get(1);
    let st1 = rangeInfo.get(2);
    let e1 = rangeInfo.get(3);

    if (locIsNull(fi2)) {
      // 1D comprehension
      if (this.flattenerPtr != 0) {
        let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
        if (fl.allowDeferredComprehension && isOmcNewInst() && fl.isOmcCompatibility && s1 == 1 && st1 == 1 && e1 > 1 && e1 <= 256) {
          let prevDefer = fl.allowDeferredComprehension;
          fl.allowDeferredComprehension = false;
          let symVarExpr = this.dae.addExpression(ExprKind.Name, var1);
          this.setLoopVar(var1, symVarExpr);
          let symBodyId = this.visitLoc(bodyLoc);
          this.removeLoopVar(var1);
          fl.allowDeferredComprehension = prevDefer;
          if (symBodyId != 0xffffffff && !fl.hasError && fl.exprContainsNonCastCall(symBodyId) && fl.exprReferencesVar(symBodyId, var1)) {
            let startExpr = this.dae.addIntLiteral(s1);
            let stopExpr = this.dae.addIntLiteral(e1);
            let rangeExpr = this.dae.addExpression(ExprKind.Range, startExpr, 0xffffffff, stopExpr);
            let arrKwId = internStaticString(pool, "array");
            let compId = this.dae.addExpression(ExprKind.Comprehension, arrKwId, symBodyId, 1);
            this.dae.addExpression(ExprKind.Tuple, var1, rangeExpr, 0);
            return compId;
          }
        }
      }
      let arrStart = this.tempBuffer.length;
      for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
        let litId = this.dae.addIntLiteral(v1);
        this.setLoopVar(var1, litId);
        let elemId = this.visitLoc(bodyLoc);
        if (elemId == 0xffffffff) {
          this.removeLoopVar(var1);
          this.tempBuffer.length = arrStart;
          return 0xffffffff;
        }
        this.tempBuffer.push(elemId);
      }
      this.removeLoopVar(var1);
      let arrCount = this.tempBuffer.length - arrStart;
      let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, arrStart, arrCount);
      this.tempBuffer.length = arrStart;
      return ctorId;
    } else if (locIsNull(fi3)) {
      // 2D comprehension: {expr for i in s1:e1, j in s2:e2}
      let ok2 = parseForIndexRange(fi2, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
      if (ok2 == 0) return 0xffffffff;
      let var2 = rangeInfo.get(4) as u32;
      let s2 = rangeInfo.get(5);
      let st2 = rangeInfo.get(6);
      let e2 = rangeInfo.get(7);

      let matStart = this.tempBuffer.length;
      let rowCount: u32 = 0;
      for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
        let lit2 = this.dae.addIntLiteral(v2);
        this.setLoopVar(var2, lit2);
        let rowStart = this.tempBuffer.length;
        for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
          let lit1 = this.dae.addIntLiteral(v1);
          this.setLoopVar(var1, lit1);
          let elemId = this.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            this.removeLoopVar(var1);
            this.removeLoopVar(var2);
            this.tempBuffer.length = matStart;
            return 0xffffffff;
          }
          this.tempBuffer.push(elemId);
        }
        let colCount = this.tempBuffer.length - rowStart;
        let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, colCount);
        this.tempBuffer.length = rowStart;
        this.tempBuffer.push(rowCtorId);
        rowCount++;
      }
      this.removeLoopVar(var1);
      this.removeLoopVar(var2);
      let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, rowCount);
      this.tempBuffer.length = matStart;
      return matCtorId;
    } else {
      // 3D comprehension: {expr for i in s1:e1, j in s2:e2, k in s3:e3}
      let ok2 = parseForIndexRange(fi2, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
      if (ok2 == 0) return 0xffffffff;
      let ok3 = parseForIndexRange(fi3, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
      if (ok3 == 0) return 0xffffffff;
      let var2 = rangeInfo.get(4) as u32;
      let s2 = rangeInfo.get(5);
      let st2 = rangeInfo.get(6);
      let e2 = rangeInfo.get(7);
      let var3 = rangeInfo.get(8) as u32;
      let s3 = rangeInfo.get(9);
      let st3 = rangeInfo.get(10);
      let e3 = rangeInfo.get(11);

      let cubeStart = this.tempBuffer.length;
      let planeCount: u32 = 0;
      for (let v3: i32 = s3; st3 > 0 ? v3 <= e3 : v3 >= e3; v3 += st3) {
        let lit3 = this.dae.addIntLiteral(v3);
        this.setLoopVar(var3, lit3);
        let matStart = this.tempBuffer.length;
        let rowCount: u32 = 0;
        for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
          let lit2 = this.dae.addIntLiteral(v2);
          this.setLoopVar(var2, lit2);
          let rowStart = this.tempBuffer.length;
          for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
            let lit1 = this.dae.addIntLiteral(v1);
            this.setLoopVar(var1, lit1);
            let elemId = this.visitLoc(bodyLoc);
            if (elemId == 0xffffffff) {
              this.removeLoopVar(var1);
              this.removeLoopVar(var2);
              this.removeLoopVar(var3);
              this.tempBuffer.length = cubeStart;
              return 0xffffffff;
            }
            this.tempBuffer.push(elemId);
          }
          let colCount = this.tempBuffer.length - rowStart;
          let rowCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, colCount);
          this.tempBuffer.length = rowStart;
          this.tempBuffer.push(rowCtorId);
          rowCount++;
        }
        let matCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, rowCount);
        this.tempBuffer.length = matStart;
        this.tempBuffer.push(matCtorId);
        planeCount++;
      }
      this.removeLoopVar(var1);
      this.removeLoopVar(var2);
      this.removeLoopVar(var3);
      let cubeCtorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, cubeStart, planeCount);
      this.tempBuffer.length = cubeStart;
      return cubeCtorId;
    }
  }

  lowerReduction(fnNameId: u32, callArgsLoc: u64, forInd: u64): u32 {
    let pool = this.dae.getStringPool();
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
            if (locType(ch) != SyntaxType.EXPRESSION && !locIsNull(this.findDirectForIndices(ch, false))) {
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

    let rangePrefixPathId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
    let elemStart = this.tempBuffer.length;
    let ok1: u32 = 0;
    if (this.loopVarsPtr != 0 && !locIsNull(locFindMatchingDescendant(fi1, ":"))) {
      let varIdLoc0 = locFindDescendant(fi1, SyntaxType.IDENTIFIER);
      if (locIsNull(varIdLoc0)) varIdLoc0 = locFindDescendant(fi1, SyntaxType.TOKEN_IDENTIFIER_ALT);
      let rangeLoc0 = locFindChild(fi1, SyntaxType.EXPRESSION);
      if (locIsNull(rangeLoc0)) rangeLoc0 = locFindDescendant(fi1, SyntaxType.EXPRESSION);
      if (!locIsNull(varIdLoc0) && !locIsNull(rangeLoc0)) {
        let prevKR = this.keepRanges;
        this.keepRanges = true;
        let rExpr = this.visitLoc(rangeLoc0);
        this.keepRanges = prevKR;
        if (rExpr != 0xffffffff && this.dae.getExprKind(rExpr) == ExprKind.Range) {
          let rStart = this.dae.getExprData1(rExpr);
          let rStep = this.dae.getExprLeft(rExpr);
          let rStop = this.dae.getExprRight(rExpr);
          if (
            this.dae.getExprKind(rStart) == ExprKind.IntLiteral &&
            this.dae.getExprKind(rStop) == ExprKind.IntLiteral
          ) {
            let sv = this.evalConstIntArg(rStart);
            let ev = this.evalConstIntArg(rStop);
            let stv: i32 = rStep != 0xffffffff ? this.evalConstIntArg(rStep) : 1;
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
      ok1 = parseForIndexRange(fi1, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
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
            let arrNameId = this.resolveVarName(locIntern(pool, arrIdLoc));
            let d1: u32 = 0;
            if (this.hasArrayShape(arrNameId) && this.getArrayNDims(arrNameId) >= 1) {
              d1 = this.getArrayShapeDim(arrNameId, 1);
            }
            if (d1 == 0) {
              while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, arrNameId, d1 + 1)) >= 0) {
                d1++;
              }
            }
            if (d1 > 0) {
              for (let v1: i32 = 1; v1 <= (d1 as i32); v1++) {
                this.setLoopVar(var1, this.dae.addIntLiteral(v1));
                let elemId = this.visitLoc(bodyLoc);
                if (elemId == 0xffffffff) {
                  this.removeLoopVar(var1);
                  this.tempBuffer.length = elemStart;
                  return 0xffffffff;
                }
                this.tempBuffer.push(elemId);
              }
              this.removeLoopVar(var1);
              ok1 = 1;
            }
          }
        }
      }
      if (ok1 == 0 && var1 != 0 && rangeExprLoc != 0) {
        let colId = this.visitLoc(rangeExprLoc);
        if (colId != 0xffffffff) {
          let ck = this.dae.getExprKind(colId);
          if (ck == ExprKind.ArrayCtor) {
            let cnt = getArrayCtorCount(this.dae, colId);
            for (let ci: u32 = 0; ci < cnt; ci++) {
              this.setLoopVar(var1, getArrayCtorElement(this.dae, colId, ci));
              let elemId = this.visitLoc(bodyLoc);
              if (elemId == 0xffffffff) {
                this.removeLoopVar(var1);
                this.tempBuffer.length = elemStart;
                return 0xffffffff;
              }
              this.tempBuffer.push(elemId);
            }
            this.removeLoopVar(var1);
          } else if (ck == ExprKind.Name) {
            let colNameId = this.dae.getExprData1(colId);
            if (this.hasArrayShape(colNameId) && this.getArrayNDims(colNameId) == 1) {
              let d1 = this.getArrayShapeDim(colNameId, 1);
              let usePrefixScan = d1 > 0 && this.dae.lookupVariableByName(concatArrayIndex1D(pool, colNameId, 1)) < 0;
              let scanStart = this.scratchBuffer.length;
              if (usePrefixScan) {
                let baseLen = pool.stringLengths.get(colNameId);
                let baseOff = pool.stringOffsets.get(colNameId);
                for (let k: u32 = 0; k < this.dae.varCount; k++) {
                  let vNameId = VarAccessor.at(this.dae.getVarData(), k).nameId;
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
                        this.scratchBuffer.push(k);
                        if (this.scratchBuffer.length - scanStart >= d1) break;
                      }
                    }
                  }
                }
                if (this.scratchBuffer.length - scanStart != d1) {
                  this.scratchBuffer.length = scanStart;
                  return 0xffffffff;
                }
              }
              for (let ci: u32 = 1; ci <= d1; ci++) {
                let elemNameId: u32 = 0;
                let vi: i32 = -1;
                if (usePrefixScan) {
                  vi = this.scratchBuffer.get(scanStart + ci - 1) as i32;
                  elemNameId = VarAccessor.at(this.dae.getVarData(), vi as u32).nameId;
                } else {
                  elemNameId = concatArrayIndex1D(pool, colNameId, ci);
                  vi = this.dae.lookupVariableByName(elemNameId);
                }
                let itemExpr: u32 = 0xffffffff;
                if (vi >= 0) {
                  let varAcc = VarAccessor.at(this.dae.getVarData(), vi as u32);
                  if (varAcc.variability == Variability.Constant) {
                    let bExpr = this.dae.getVarAttrExpr(vi as u32, VarAttrKind.Binding as u32);
                    if (bExpr != 0xffffffff) {
                      itemExpr = bExpr;
                    } else if (varAcc.varType == VarType.Enumeration) {
                      itemExpr = this.dae.addExpression(ExprKind.EnumLiteral, varAcc.startValue as i32, 0);
                    } else if (varAcc.varType == VarType.Integer) {
                      itemExpr = this.dae.addIntLiteral(varAcc.startValue as i32);
                    } else if (varAcc.varType == VarType.Real) {
                      itemExpr = this.dae.addRealLiteral(varAcc.startValue);
                    }
                  }
                }
                if (itemExpr == 0xffffffff) {
                  itemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
                }
                this.setLoopVar(var1, itemExpr);
                let elemId = this.visitLoc(bodyLoc);
                if (elemId == 0xffffffff) {
                  this.removeLoopVar(var1);
                  this.scratchBuffer.length = scanStart;
                  this.tempBuffer.length = elemStart;
                  return 0xffffffff;
                }
                this.tempBuffer.push(elemId);
              }
              this.scratchBuffer.length = scanStart;
              this.removeLoopVar(var1);
            } else if (this.flattenerPtr != 0) {
              // Iteration over an enumeration type: e.g. `max(e for e in E)`
              let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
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
                    let itemExpr = this.dae.addExpression(ExprKind.EnumLiteral, li + 1, fullLitId);
                    this.setLoopVar(var1, itemExpr);
                    let elemId = this.visitLoc(bodyLoc);
                    if (elemId == 0xffffffff) {
                      this.removeLoopVar(var1);
                      this.tempBuffer.length = elemStart;
                      return 0xffffffff;
                    }
                    this.tempBuffer.push(elemId);
                  }
                  this.removeLoopVar(var1);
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
            let startId = this.dae.getExprData1(colId);
            let stepId = this.dae.getExprLeft(colId);
            let stopId = this.dae.getExprRight(colId);
            let kStart = this.dae.getExprKind(startId);
            let kStop = this.dae.getExprKind(stopId);
            if ((kStart == ExprKind.EnumLiteral && kStop == ExprKind.EnumLiteral) ||
                (kStart == ExprKind.IntLiteral && kStop == ExprKind.IntLiteral)) {
              let sOrd = this.dae.getExprData1(startId) as i32;
              let eOrd = this.dae.getExprData1(stopId) as i32;
              let stOrd: i32 = 1;
              if (stepId != 0xffffffff && this.dae.getExprKind(stepId) == ExprKind.IntLiteral) {
                stOrd = this.dae.getExprData1(stepId) as i32;
              }
              if (stOrd == 0) return 0xffffffff;
              for (let v1: i32 = sOrd; stOrd > 0 ? v1 <= eOrd : v1 >= eOrd; v1 += stOrd) {
                let itemExpr: u32;
                if (kStart == ExprKind.EnumLiteral) {
                  itemExpr = v1 == sOrd ? startId : (v1 == eOrd ? stopId : this.dae.addExpression(ExprKind.EnumLiteral, v1, 0));
                } else {
                  itemExpr = this.dae.addIntLiteral(v1);
                }
                this.setLoopVar(var1, itemExpr);
                let elemId = this.visitLoc(bodyLoc);
                if (elemId == 0xffffffff) {
                  this.removeLoopVar(var1);
                  this.tempBuffer.length = elemStart;
                  return 0xffffffff;
                }
                this.tempBuffer.push(elemId);
              }
              this.removeLoopVar(var1);
            } else if (kStart == ExprKind.Name && kStop == ExprKind.Name && this.flattenerPtr != 0) {
              let startNameId = this.dae.getExprData1(startId);
              let stopNameId = this.dae.getExprData1(stopId);
              if (pool.hasDot(startNameId) && pool.hasDot(stopNameId)) {
                let enumTypeId = pool.getParentPrefix(startNameId);
                if (enumTypeId == pool.getParentPrefix(stopNameId)) {
                  let fl = changetype<ModelicaFlattener>(this.flattenerPtr);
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
                    let stv: i32 = stepId != 0xffffffff ? this.evalConstIntArg(stepId) : 1;
                    if (sIdx >= 0 && eIdx >= 0 && stv != I32.MIN_VALUE && stv != 0) {
                      let qualPrefix = fl.getCanonicalClassName(enumLoc, pool);
                      if (qualPrefix == 0) qualPrefix = enumTypeId;
                      for (let li: i32 = sIdx; stv > 0 ? li <= eIdx : li >= eIdx; li += stv) {
                        let fullLitId = pool.concatIds(qualPrefix, lits[li]);
                        this.setLoopVar(var1, this.dae.addExpression(ExprKind.Name, fullLitId));
                        let elemId = this.visitLoc(bodyLoc);
                        if (elemId == 0xffffffff) {
                          this.removeLoopVar(var1);
                          this.tempBuffer.length = elemStart;
                          return 0xffffffff;
                        }
                        this.tempBuffer.push(elemId);
                      }
                      this.removeLoopVar(var1);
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
            let rStart = this.dae.getExprData1(colId);
            let rStep = this.dae.getExprLeft(colId);
            let rStop = this.dae.getExprRight(colId);
            let sv = this.evalConstIntArg(rStart);
            let ev = this.evalConstIntArg(rStop);
            let stv: i32 = rStep != 0xffffffff ? this.evalConstIntArg(rStep) : 1;
            if (sv != I32.MIN_VALUE && ev != I32.MIN_VALUE && stv != I32.MIN_VALUE && stv != 0) {
              for (let v1: i32 = sv; stv > 0 ? v1 <= ev : v1 >= ev; v1 += stv) {
                this.setLoopVar(var1, this.dae.addIntLiteral(v1));
                let elemId = this.visitLoc(bodyLoc);
                if (elemId == 0xffffffff) {
                  this.removeLoopVar(var1);
                  this.tempBuffer.length = elemStart;
                  return 0xffffffff;
                }
                this.tempBuffer.push(elemId);
              }
              this.removeLoopVar(var1);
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
        let fullArrId = this.prefixHash != 0 ? pool.concatIds(this.prefixHash, arrBaseId) : arrBaseId;
        let dim1: i32 = this.getArrayShapeDim(fullArrId, 1) as i32;
        if (dim1 <= 0 && fullArrId != arrBaseId) dim1 = this.getArrayShapeDim(arrBaseId, 1) as i32;
        let probeBase = fullArrId;
        if (dim1 <= 0) {
          let k: u32 = 1;
          while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, probeBase, k)) >= 0) {
            k++;
          }
          if (k == 1 && probeBase != arrBaseId) {
            probeBase = arrBaseId;
            while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, probeBase, k)) >= 0) {
              k++;
            }
          }
          dim1 = (k - 1) as i32;
        }
        if (dim1 <= 0) return 0xffffffff;
        for (let v1: i32 = 1; v1 <= dim1; v1++) {
          this.setLoopVar(var1, this.dae.addIntLiteral(v1));
          let elemId = this.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            this.removeLoopVar(var1);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          this.tempBuffer.push(elemId);
        }
        this.removeLoopVar(var1);
      } else if (ok1 == 0) {
        return 0xffffffff;
      }
    } else if (ok1 == 0) {
      if (!locIsNull(fi2) && locIsNull(fi3)) {
        // Dependent 2D reduction where `fi1` references `fi2`'s loop variable: e.g. `sum(j for j in 1:i, i in 1:4)`.
        let rangeInfo2 = createChunkedInt32Array(8);
        let ok2 = parseForIndexRange(fi2, this.dae, pool, rangeInfo2, rangePrefixPathId, this.scopeStackPtr);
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
          this.setLoopVar(var2, this.dae.addIntLiteral(v2));
          let col1 = this.visitLoc(rangeExprLoc1);
          if (col1 == 0xffffffff || this.dae.getExprKind(col1) != ExprKind.Range) {
            this.removeLoopVar(var2);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          let rStart = this.dae.getExprData1(col1);
          let rStep = this.dae.getExprLeft(col1);
          let rStop = this.dae.getExprRight(col1);
          if (this.dae.getExprKind(rStart) != ExprKind.IntLiteral || this.dae.getExprKind(rStop) != ExprKind.IntLiteral) {
            this.removeLoopVar(var2);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          let s1 = this.dae.getExprData1(rStart) as i32;
          let e1 = this.dae.getExprData1(rStop) as i32;
          let st1: i32 = 1;
          if (rStep != 0xffffffff && this.dae.getExprKind(rStep) == ExprKind.IntLiteral) {
            st1 = this.dae.getExprData1(rStep) as i32;
          }
          if (st1 == 0) {
            this.removeLoopVar(var2);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
            this.setLoopVar(var1, this.dae.addIntLiteral(v1));
            let elemId = this.visitLoc(bodyLoc);
            if (elemId == 0xffffffff) {
              this.removeLoopVar(var1);
              this.removeLoopVar(var2);
              this.tempBuffer.length = elemStart;
              return 0xffffffff;
            }
            this.tempBuffer.push(elemId);
          }
          this.removeLoopVar(var1);
        }
        this.removeLoopVar(var2);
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
          let litId = this.dae.addIntLiteral(v1);
          this.setLoopVar(var1, litId);
          let elemId = this.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            this.removeLoopVar(var1);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          this.tempBuffer.push(elemId);
        }
        this.removeLoopVar(var1);
      } else if (locIsNull(fi3)) {
      // 2D reduction: e.g. sum((1/(i+j-1)) for i in 1:n, j in 1:n)
      let ok2 = parseForIndexRange(fi2, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
      if (ok2 == 0) return 0xffffffff;
      let var2 = rangeInfo.get(4) as u32;
      let s2 = rangeInfo.get(5);
      let st2 = rangeInfo.get(6);
      let e2 = rangeInfo.get(7);

      for (let v1: i32 = s1; st1 > 0 ? v1 <= e1 : v1 >= e1; v1 += st1) {
        let lit1 = this.dae.addIntLiteral(v1);
        this.setLoopVar(var1, lit1);
        for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
          let lit2 = this.dae.addIntLiteral(v2);
          this.setLoopVar(var2, lit2);
          let elemId = this.visitLoc(bodyLoc);
          if (elemId == 0xffffffff) {
            this.removeLoopVar(var1);
            this.removeLoopVar(var2);
            this.tempBuffer.length = elemStart;
            return 0xffffffff;
          }
          this.tempBuffer.push(elemId);
        }
      }
      this.removeLoopVar(var1);
      this.removeLoopVar(var2);
    } else {
      // 3D reduction
      let ok2 = parseForIndexRange(fi2, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
      if (ok2 == 0) return 0xffffffff;
      let ok3 = parseForIndexRange(fi3, this.dae, pool, rangeInfo, rangePrefixPathId, this.scopeStackPtr);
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
        let lit1 = this.dae.addIntLiteral(v1);
        this.setLoopVar(var1, lit1);
        for (let v2: i32 = s2; st2 > 0 ? v2 <= e2 : v2 >= e2; v2 += st2) {
          let lit2 = this.dae.addIntLiteral(v2);
          this.setLoopVar(var2, lit2);
          for (let v3: i32 = s3; st3 > 0 ? v3 <= e3 : v3 >= e3; v3 += st3) {
            let lit3 = this.dae.addIntLiteral(v3);
            this.setLoopVar(var3, lit3);
            let elemId = this.visitLoc(bodyLoc);
            if (elemId == 0xffffffff) {
              this.removeLoopVar(var1);
              this.removeLoopVar(var2);
              this.removeLoopVar(var3);
              this.tempBuffer.length = elemStart;
              return 0xffffffff;
            }
            this.tempBuffer.push(elemId);
          }
        }
      }
      this.removeLoopVar(var1);
      this.removeLoopVar(var2);
      this.removeLoopVar(var3);
    }
    }

    let elemCount = this.tempBuffer.length - elemStart;
    if (elemCount == 0) {
      if (isSum) return this.dae.addRealLiteral(0.0);
      if (isProd) return this.dae.addRealLiteral(1.0);
      if (isMin || isMax) {
        let emptyArr = this.dae.addExpression(ExprKind.ArrayCtor, 0, 0xffffffff, 0);
        return this.dae.addExpression(ExprKind.Call, fnNameId, emptyArr, 1);
      }
      return 0xffffffff;
    }

    let acc = this.tempBuffer.get(elemStart);
    if (isSum) {
      for (let i: u32 = 1; i < elemCount; i++) {
        acc = this.lowerBinary(BinOp.Add as u16, acc, this.tempBuffer.get(elemStart + i));
      }
    } else if (isProd) {
      for (let i: u32 = 1; i < elemCount; i++) {
        acc = this.lowerBinary(BinOp.Mul as u16, acc, this.tempBuffer.get(elemStart + i));
      }
    } else if (isMin || isMax) {
      for (let i: u32 = 1; i < elemCount; i++) {
        let elem = this.tempBuffer.get(elemStart + i);
        let kAcc = this.dae.getExprKind(acc);
        let kElem = this.dae.getExprKind(elem);
        if (kAcc == ExprKind.IntLiteral && kElem == ExprKind.IntLiteral) {
          let iAcc = this.dae.getExprData1(acc) as i32;
          let iElem = this.dae.getExprData1(elem) as i32;
          let resInt = isMin ? (iAcc < iElem ? iAcc : iElem) : (iAcc > iElem ? iAcc : iElem);
          acc = this.dae.addIntLiteral(resInt);
        } else if ((kAcc == ExprKind.RealLiteral || kAcc == ExprKind.IntLiteral) &&
                   (kElem == ExprKind.RealLiteral || kElem == ExprKind.IntLiteral)) {
          let vAcc = kAcc == ExprKind.RealLiteral ? this.dae.getExprRealValue(acc) : ((this.dae.getExprData1(acc) as i32) as f64);
          let vElem = kElem == ExprKind.RealLiteral ? this.dae.getExprRealValue(elem) : ((this.dae.getExprData1(elem) as i32) as f64);
          let resVal = isMin ? (vAcc < vElem ? vAcc : vElem) : (vAcc > vElem ? vAcc : vElem);
          acc = this.dae.addRealLiteral(resVal);
        } else if (kAcc == ExprKind.BoolLiteral && kElem == ExprKind.BoolLiteral) {
          let bAcc = this.dae.getExprData1(acc) != 0;
          let bElem = this.dae.getExprData1(elem) != 0;
          let resBool = isMin ? (bAcc && bElem) : (bAcc || bElem);
          acc = this.dae.addExpression(ExprKind.BoolLiteral, resBool ? 1 : 0);
        } else if (kAcc == ExprKind.EnumLiteral && kElem == ExprKind.EnumLiteral) {
          let oAcc = this.dae.getExprData1(acc) as i32;
          let oElem = this.dae.getExprData1(elem) as i32;
          if (isMin ? oElem < oAcc : oElem > oAcc) {
            acc = elem;
          }
        } else {
          let callNameId = internStaticString(pool, isMin ? "min" : "max");
          let cid = this.dae.addCall(callNameId as i32, acc, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, elem, 0);
          acc = cid;
        }
      }
    } else {
      this.tempBuffer.length = elemStart;
      return 0xffffffff;
    }

    this.tempBuffer.length = elemStart;
    return acc;
  }

  private collectSubscripts(nodeLoc: u64, baseNameId: u32 = 0, subStart: u32 = 0): void {
    if (locIsNull(nodeLoc)) return;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locType(ch) == SyntaxType.SUBSCRIPT) {
        let dimIdx: u32 = (this.tempBuffer.length - subStart) + 1;
        let dSize: u32 = 0;
        if (baseNameId != 0) {
          dSize = this.getArrayShapeDim(baseNameId, dimIdx);
          if (dSize == 0) {
            let pool = this.dae.getStringPool();
            if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, 1)) >= 0) {
              if (dimIdx == 1) {
                while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, dSize + 1, 1)) >= 0) dSize++;
              } else if (dimIdx == 2) {
                while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, dSize + 1)) >= 0) dSize++;
              }
            } else if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, 1)) >= 0) {
              while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, dSize + 1)) >= 0) dSize++;
            }
          }
        }
        let subVal = this.evalIntSubscript(ch, dSize > 0 ? dSize : 1);
        this.tempBuffer.push(subVal as u32);
      } else {
        this.collectSubscripts(ch, baseNameId, subStart);
      }
      ch = locNextSibling(ch);
    }
  }

  private appendComponentRefParts(nodeLoc: u64, pool: ArenaStringPool, currentNameId: u32, stopLoc: u64 = 0): u32 {
    if (locIsNull(nodeLoc) || this.stopLocReached) return currentNameId;
    if (stopLoc != 0 && nodeLoc == stopLoc) {
      this.stopLocReached = true;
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
      let subStart = this.tempBuffer.length;
      this.collectSubscripts(nodeLoc, currentNameId, subStart);
      let subCount = this.tempBuffer.length - subStart;
      let sub1: i32 = subCount >= 1 ? (this.tempBuffer.get(subStart) as i32) : 0;
      let sub2: i32 = subCount >= 2 ? (this.tempBuffer.get(subStart + 1) as i32) : 0;
      let sub3: i32 = subCount >= 3 ? (this.tempBuffer.get(subStart + 2) as i32) : 0;
      this.tempBuffer.length = subStart;

      if (currentNameId != 0) {
        let expectedNDims: u32 = 0;
        let targetId = currentNameId;
        let d1 = this.getArrayShapeDim(targetId, 1);
        if (d1 == 0 && this.scopeStackPtr != 0) {
          let prefixId = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
          if (prefixId != 0) {
            let prefixedId = pool.concatIds(prefixId, currentNameId);
            d1 = this.getArrayShapeDim(prefixedId, 1);
            if (d1 > 0) targetId = prefixedId;
          }
        }
        if (d1 > 0) {
          let d2 = this.getArrayShapeDim(targetId, 2);
          let d3 = this.getArrayShapeDim(targetId, 3);
          expectedNDims = d3 > 0 ? 3 : (d2 > 0 ? 2 : 1);
        }
        if (expectedNDims > 0 && (subCount as u32) > expectedNDims) {
          if (this.flattenerPtr != 0) {
            changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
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
        this.stopLocReached = true;
        break;
      }
      currentNameId = this.appendComponentRefParts(child, pool, currentNameId, stopLoc);
      if (this.stopLocReached) break;
      child = locNextSibling(child);
    }
    return currentNameId;
  }

  private collectSubscriptLocs(nodeLoc: u64): void {
    if (locIsNull(nodeLoc)) return;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locType(ch) == SyntaxType.SUBSCRIPT) {
        if (this.subLoc1 == 0) this.subLoc1 = ch;
        else if (this.subLoc2 == 0) this.subLoc2 = ch;
        else if (this.subLoc3 == 0) this.subLoc3 = ch;
      } else if (!locMatches(ch, "[") && !locMatches(ch, "]") && !locMatches(ch, ",")) {
        this.collectSubscriptLocs(ch);
      }
      ch = locNextSibling(ch);
    }
  }

  hasSliceSubscript(subLoc: u64): bool {
    if (locIsNull(subLoc)) return false;
    if (!locIsNull(locFindMatchingDescendant(subLoc, ":"))) return true;
    if (!locIsNull(locFindMatchingDescendant(subLoc, "{"))) return true;
    return false;
  }

  findSliceSubscript(loc: u64): u64 {
    if (locIsNull(loc)) return 0;
    let ch = locFirstChild(loc);
    let found: u64 = 0;
    while (!locIsNull(ch)) {
      if (locType(ch) == SyntaxType.ARRAY_SUBSCRIPTS && this.hasSliceSubscript(ch)) {
        found = ch;
      } else {
        let nested = this.findSliceSubscript(ch);
        if (!locIsNull(nested)) found = nested;
      }
      ch = locNextSibling(ch);
    }
    return found;
  }

  extractBaseRefName(compRefLoc: u64, targetSubLoc: u64, pool: ArenaStringPool): u32 {
    this.stopLocReached = false;
    let baseId = this.appendComponentRefParts(compRefLoc, pool, 0, targetSubLoc);
    this.stopLocReached = false;
    if (baseId == 0) {
      let idLoc = locFindDescendant(compRefLoc, SyntaxType.IDENTIFIER);
      if (!locIsNull(idLoc)) baseId = locIntern(pool, idLoc);
    }
    return baseId;
  }

  evalIntSubscript(nodeLoc: u64, dSize: u32, allowZero: boolean = false): i32 {
    let prevEnd = this.currentDimEnd;
    this.currentDimEnd = dSize as i32;

    if (locType(nodeLoc) == SyntaxType.SUBSCRIPT) {
      let subExpr = locFindDescendant(nodeLoc, SyntaxType.EXPRESSION);
      if (!locIsNull(subExpr)) nodeLoc = subExpr;
    }

    if (locMatches(nodeLoc, "end") || (locType(nodeLoc) as u32) == 23) {
      this.currentDimEnd = prevEnd;
      return dSize as i32;
    }
    let singleCh = locFirstChild(nodeLoc);
    if (!locIsNull(singleCh) && (locMatches(singleCh, "end") || (locType(singleCh) as u32) == 23) && locIsNull(locNextSibling(singleCh))) {
      this.currentDimEnd = prevEnd;
      return dSize as i32;
    }
    if (!locIsNull(locFindMatchingDescendant(nodeLoc, "end")) && locIsNull(locFindMatchingDescendant(nodeLoc, "+")) && locIsNull(locFindMatchingDescendant(nodeLoc, "-"))) {
      this.currentDimEnd = prevEnd;
      return dSize as i32;
    }

    let p = 0;
    let nt = locType(nodeLoc);
    if (nt == SyntaxType.UNSIGNED_INTEGER || nt == SyntaxType.TOKEN_UNSIGNED_INT_ALT) {
      p = locParseInt(nodeLoc);
    }
    if (p > 0 && locIsNull(locFindMatchingDescendant(nodeLoc, "end")) && locIsNull(locFindMatchingDescendant(nodeLoc, "-")) && locIsNull(locFindMatchingDescendant(nodeLoc, "+"))) {
      this.currentDimEnd = prevEnd;
      return p;
    }

    let eid = this.visitLoc(nodeLoc);
    this.currentDimEnd = prevEnd;
    if (eid != 0xffffffff) {
      let k = this.dae.getExprKind(eid);
      if (k == ExprKind.IntLiteral) return this.dae.getExprData1(eid) as i32;
      if (k == ExprKind.RealLiteral) {
        if (this.flattenerPtr != 0) {
          changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
        }
        return -1;
      }
      if (k == ExprKind.BoolLiteral) return (this.dae.getExprData1(eid) as i32) + 1;
      if (k == ExprKind.EnumLiteral) return this.dae.getExprData1(eid) as i32;
      let cVal = this.evalConstIntArg(eid);
      if (cVal > 0 || (allowZero && cVal == 0)) return cVal;
    }
    if (p > 0) return p;
    if (!this.symbolicSubscripts && this.flattenerPtr != 0) {
      changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, nodeLoc);
    }
    return -1;
  }

  collectIntSubscriptElements(argLoc: u64, out: ChunkedUint32Array, dSize: u32): void {
    let ch = locFirstChild(argLoc);
    while (!locIsNull(ch)) {
      let len = locLen(ch);
      if (len > 0) {
        let ct = locType(ch);
        if (ct == SyntaxType.EXPRESSION) {
          let val = this.evalIntSubscript(ch, dSize);
          out.push(val as u32);
        } else if (ct == SyntaxType.ARRAY_ARGUMENTS || ct == SyntaxType.ARRAY_ARGUMENTS_NON_FIRST) {
          this.collectIntSubscriptElements(ch, out, dSize);
        } else if (locChildCount(ch) > 0 && !locMatches(ch, "{") && !locMatches(ch, "}") && !locMatches(ch, ",")) {
          this.collectIntSubscriptElements(ch, out, dSize);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  parseSubscriptIndices(subLoc: u64, outBuffer: ChunkedUint32Array, dSize: u32): bool {
    let prevEnd = this.currentDimEnd;
    this.currentDimEnd = dSize as i32;

    // 1. Colon ":" (whole dimension)
    if (locMatches(subLoc, ":")) {
      this.currentDimEnd = prevEnd;
      let limit: u32 = dSize > 0 ? dSize : 1;
      for (let i: u32 = 1; i <= limit; i++) {
        outBuffer.push(i);
      }
      return true;
    }
    let onlyChild = locFirstChild(subLoc);
    if (!locIsNull(onlyChild) && locMatches(onlyChild, ":") && locIsNull(locNextSibling(onlyChild))) {
      this.currentDimEnd = prevEnd;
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
        this.collectIntSubscriptElements(arrArgs, outBuffer, dSize);
      } else {
        let exprList = locFindDescendant(subLoc, SyntaxType.EXPRESSION_LIST);
        let startLoc = !locIsNull(exprList) ? exprList : subLoc;
        this.collectIntSubscriptElements(startLoc, outBuffer, dSize);
      }
      this.currentDimEnd = prevEnd;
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
          startVal = this.evalIntSubscript(subC0, dSize, true);
          stepVal = this.evalIntSubscript(subC2, dSize);
          stopVal = this.evalIntSubscript(c2, dSize, true);
        } else {
          startVal = this.evalIntSubscript(c0, dSize, true);
          stepVal = 1;
          stopVal = this.evalIntSubscript(c2, dSize, true);
        }
      }

      this.currentDimEnd = prevEnd;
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
    let val = this.evalIntSubscript(subLoc, dSize);
    this.currentDimEnd = prevEnd;
    outBuffer.push(val as u32);
    return false;
  }

  private extractTrailingRefSuffix(nodeLoc: u64, subEnd: u32, pool: ArenaStringPool): u32 {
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
          let sub = this.extractTrailingRefSuffix(ch, subEnd, pool);
          if (sub != 0) acc = acc == 0 ? sub : pool.concatIds(acc, sub);
        }
      }
      ch = locNextSibling(ch);
    }
    return acc;
  }

  lowerArraySlice(compRefLoc: u64, subLoc: u64, pool: ArenaStringPool): u32 {
    let baseNameId = this.extractBaseRefName(compRefLoc, subLoc, pool);
    if (baseNameId == 0) return 0xffffffff;
    let trailingSuffixId = this.extractTrailingRefSuffix(compRefLoc, locOffset(subLoc) + locLen(subLoc), pool);

    let prefixId = this.scopeStackPtr != 0 ? changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId : 0;
    let fullBaseId = prefixId != 0 ? pool.concatIds(prefixId, baseNameId) : baseNameId;
    fullBaseId = this.resolveVarName(fullBaseId);

    // Determine dimensions of base array
    let d1: u32 = 0;
    let d2: u32 = 0;
    let d3: u32 = 0;
    if (this.flattenerPtr != 0) {
      d1 = this.getArrayShapeDim(fullBaseId, 1);
      d2 = this.getArrayShapeDim(fullBaseId, 2);
      d3 = this.getArrayShapeDim(fullBaseId, 3);
      if (d1 == 0 && prefixId != 0) {
        d1 = this.getArrayShapeDim(baseNameId, 1);
        d2 = this.getArrayShapeDim(baseNameId, 2);
        d3 = this.getArrayShapeDim(baseNameId, 3);
      }
    }
    let constArrayCtor: u32 = 0xffffffff;
    let loopBound = this.getLoopVar(baseNameId);
    if (loopBound != 0xffffffff && this.dae.getExprKind(loopBound) == ExprKind.ArrayCtor) {
      constArrayCtor = loopBound;
      d1 = getArrayCtorCount(this.dae, loopBound);
    }
    if (d1 == 0 && trailingSuffixId != 0) {
      if (this.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, 1), trailingSuffixId)) >= 0) {
        while (this.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, d1 + 1), trailingSuffixId)) >= 0) d1++;
      } else if (this.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, baseNameId, 1), trailingSuffixId)) >= 0) {
        fullBaseId = baseNameId;
        while (this.dae.lookupVariableByName(pool.concatIds(concatArrayIndex1D(pool, fullBaseId, d1 + 1), trailingSuffixId)) >= 0) d1++;
      }
    }
    if (d1 == 0) {
      if (this.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, 1, 1)) >= 0) {
        while (this.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, d1 + 1, 1, 1)) >= 0) d1++;
        while (this.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, d2 + 1, 1)) >= 0) d2++;
        while (this.dae.lookupVariableByName(concatArrayIndex3D(pool, fullBaseId, 1, 1, d3 + 1)) >= 0) d3++;
      } else if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, 1, 1)) >= 0) {
        while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, d1 + 1, 1)) >= 0) d1++;
        while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, fullBaseId, 1, d2 + 1)) >= 0) d2++;
      } else if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, 1)) >= 0) {
        while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, d1 + 1)) >= 0) d1++;
      } else if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, 1)) >= 0) {
        fullBaseId = baseNameId;
        while (this.dae.lookupVariableByName(concatArrayIndex1D(pool, fullBaseId, d1 + 1)) >= 0) d1++;
      } else if (this.flattenerPtr != 0 && pool.hasDot(baseNameId)) {
        let flattener = changetype<ModelicaFlattener>(this.flattenerPtr);
        let pkgId = pool.getParentPrefix(baseNameId);
        let compId = getPathLastPart(pool, baseNameId);
        let pkgLoc: u64 = flattener.findClassLoc(flattener.currentClassLoc, pkgId, pool);
        if (!locIsNull(pkgLoc)) {
          let compDecl = findComponentDeclInClass(pkgLoc, compId, pool);
          if (!locIsNull(compDecl)) {
            let declSub = locFindChild(compDecl, SyntaxType.ARRAY_SUBSCRIPTS);
            if (!locIsNull(declSub)) {
              let dims = parseArrayDimensionsLoc(declSub, this.dae, pool);
              d1 = (dims >> 32) as u32;
            }
            let modLoc = locFindDescendant(compDecl, SyntaxType.MODIFICATION);
            let bExpr = findBindingExpressionLoc(modLoc);
            if (!locIsNull(bExpr)) {
              constArrayCtor = this.visitLoc(bExpr);
              let typeSpecLoc = locFindDescendant(compDecl, SyntaxType.TYPE_SPECIFIER);
              if (locIsNull(typeSpecLoc)) typeSpecLoc = locFindDescendant(pkgLoc, SyntaxType.TYPE_SPECIFIER);
              let isReal = !locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real");
              if (isReal && constArrayCtor != 0xffffffff && !this.isRealExpr(constArrayCtor)) {
                constArrayCtor = this.castToReal(constArrayCtor);
              }
              if (d1 == 0 && constArrayCtor != 0xffffffff && this.dae.getExprKind(constArrayCtor) == ExprKind.ArrayCtor) {
                d1 = getArrayCtorCount(this.dae, constArrayCtor);
              }
            }
          }
        }
      }
    }

    this.subLoc1 = 0;
    this.subLoc2 = 0;
    this.subLoc3 = 0;
    this.collectSubscriptLocs(subLoc);

    if (this.subLoc1 == 0) return 0xffffffff;

    let subCount: u32 = this.subLoc3 != 0 ? 3 : (this.subLoc2 != 0 ? 2 : 1);

    // Parse dim 1
    let prevSymSub = this.symbolicSubscripts;
    this.symbolicSubscripts = true;
    let dim1Start = this.tempBuffer.length;
    let isSlice1 = this.parseSubscriptIndices(this.subLoc1, this.tempBuffer, d1 > 0 ? d1 : 1);
    let count1 = this.tempBuffer.length - dim1Start;

    // Parse dim 2 (if present)
    let dim2Start = this.tempBuffer.length;
    let isSlice2 = false;
    let count2: u32 = 0;
    if (subCount >= 2 && this.subLoc2 != 0) {
      isSlice2 = this.parseSubscriptIndices(this.subLoc2, this.tempBuffer, d2 > 0 ? d2 : 1);
      count2 = this.tempBuffer.length - dim2Start;
    }

    // Parse dim 3 (if present)
    let dim3Start = this.tempBuffer.length;
    let isSlice3 = false;
    let count3: u32 = 0;
    if (subCount >= 3 && this.subLoc3 != 0) {
      isSlice3 = this.parseSubscriptIndices(this.subLoc3, this.tempBuffer, d3 > 0 ? d3 : 1);
      count3 = this.tempBuffer.length - dim3Start;
    }
    this.symbolicSubscripts = prevSymSub;

    let numSlices: u32 = (isSlice1 ? 1 : 0) + (isSlice2 ? 1 : 0) + (isSlice3 ? 1 : 0);
    if (numSlices == 0) {
      this.tempBuffer.length = dim1Start;
      return 0xffffffff;
    }

    // Case 1: 1D slice output (numSlices == 1)
    if (numSlices == 1) {
      if (
        isOmcNewInst() &&
        this.inUserCallArg &&
        constArrayCtor == 0xffffffff &&
        trailingSuffixId == 0 &&
        subCount == 2 &&
        d1 >= 1 &&
        d2 >= 1
      ) {
        if (isSlice1 && !isSlice2 && count2 == 1 && (this.tempBuffer.get(dim2Start) as i32) >= 0 && locMatchesTrimmed(this.subLoc1, ":")) {
          let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
          let colonExpr = this.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff);
          let colIdxExpr = this.dae.addIntLiteral(this.tempBuffer.get(dim2Start) as i32);
          let subExpr = this.dae.addExpression(ExprKind.Subscript, baseExpr, colonExpr, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, colIdxExpr, 0);
          this.tempBuffer.length = dim1Start;
          return subExpr;
        }
        if (isSlice2 && !isSlice1 && count1 == 1 && (this.tempBuffer.get(dim1Start) as i32) >= 0 && locMatchesTrimmed(this.subLoc2, ":")) {
          let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
          let rowIdxExpr = this.dae.addIntLiteral(this.tempBuffer.get(dim1Start) as i32);
          let colonExpr = this.dae.addExpression(ExprKind.Colon, 0, 0xffffffff, 0xffffffff);
          let subExpr = this.dae.addExpression(ExprKind.Subscript, baseExpr, rowIdxExpr, 2);
          this.dae.addExpression(ExprKind.Tuple, 0, colonExpr, 0);
          this.tempBuffer.length = dim1Start;
          return subExpr;
        }
      }
      let resStart = this.tempBuffer.length;
      if (isSlice1) {
        let fixedColSigned: i32 = count2 > 0 ? (this.tempBuffer.get(dim2Start) as i32) : 1;
        let fixedKSigned: i32 = count3 > 0 ? (this.tempBuffer.get(dim3Start) as i32) : 1;
        if (subCount == 2 && fixedColSigned < 0 && trailingSuffixId == 0 && constArrayCtor == 0xffffffff && this.subLoc2 != 0) {
          let dynColExpr = this.visitLoc(this.subLoc2);
          if (dynColExpr == 0xffffffff) {
            if (!prevSymSub && this.flattenerPtr != 0) {
              changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
            }
            this.tempBuffer.length = dim1Start;
            return 0xffffffff;
          }
          for (let i: u32 = 0; i < count1; i++) {
            let row = this.tempBuffer.get(dim1Start + i);
            let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
            let rowExpr = this.dae.addIntLiteral(row as i32);
            let elemExpr = this.dae.addExpression(ExprKind.Subscript, baseExpr, rowExpr, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, dynColExpr, 0);
            this.tempBuffer.push(elemExpr);
          }
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count1);
          this.tempBuffer.length = dim1Start;
          return ctorId;
        }
        if (fixedColSigned < 0 || fixedKSigned < 0) {
          if (!prevSymSub && this.flattenerPtr != 0) {
            changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
          }
          this.tempBuffer.length = dim1Start;
          return 0xffffffff;
        }
        let fixedCol = fixedColSigned as u32;
        let fixedK = fixedKSigned as u32;
        for (let i: u32 = 0; i < count1; i++) {
          let row = this.tempBuffer.get(dim1Start + i);
          let elemExpr: u32 = 0xffffffff;
          if (constArrayCtor != 0xffffffff && this.dae.getExprKind(constArrayCtor) == ExprKind.ArrayCtor) {
            let cCount = getArrayCtorCount(this.dae, constArrayCtor);
            if (row >= 1 && (row - 1) < cCount) {
              elemExpr = getArrayCtorElement(this.dae, constArrayCtor, row - 1);
            }
          }
          if (elemExpr == 0xffffffff) {
            let elemNameId: u32 = 0;
            if (subCount >= 3) elemNameId = concatArrayIndex3D(pool, fullBaseId, row, fixedCol, fixedK);
            else if (subCount >= 2) elemNameId = concatArrayIndex2D(pool, fullBaseId, row, fixedCol);
            else elemNameId = concatArrayIndex1D(pool, fullBaseId, row);
            if (trailingSuffixId != 0) elemNameId = pool.concatIds(elemNameId, trailingSuffixId);
            elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          }
          this.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count1);
        this.tempBuffer.length = dim1Start;
        return ctorId;
      } else if (isSlice2) {
        let fixedRowSigned: i32 = this.tempBuffer.get(dim1Start) as i32;
        let fixedKSigned: i32 = count3 > 0 ? (this.tempBuffer.get(dim3Start) as i32) : 1;
        if (subCount == 2 && fixedRowSigned < 0 && trailingSuffixId == 0 && this.subLoc1 != 0) {
          let dynRowExpr = this.visitLoc(this.subLoc1);
          if (dynRowExpr == 0xffffffff) {
            if (!prevSymSub && this.flattenerPtr != 0) {
              changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
            }
            this.tempBuffer.length = dim1Start;
            return 0xffffffff;
          }
          for (let j: u32 = 0; j < count2; j++) {
            let col = this.tempBuffer.get(dim2Start + j);
            let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
            let colExpr = this.dae.addIntLiteral(col as i32);
            let elemExpr = this.dae.addExpression(ExprKind.Subscript, baseExpr, dynRowExpr, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, colExpr, 0);
            this.tempBuffer.push(elemExpr);
          }
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count2);
          this.tempBuffer.length = dim1Start;
          return ctorId;
        }
        if (fixedRowSigned < 0 || fixedKSigned < 0) {
          if (!prevSymSub && this.flattenerPtr != 0) {
            changetype<ModelicaFlattener>(this.flattenerPtr).setErrorAt(WasmBailReason.SimpleEquationExpr, compRefLoc);
          }
          this.tempBuffer.length = dim1Start;
          return 0xffffffff;
        }
        let fixedRow = fixedRowSigned as u32;
        let fixedK = fixedKSigned as u32;
        for (let j: u32 = 0; j < count2; j++) {
          let col = this.tempBuffer.get(dim2Start + j);
          let elemNameId: u32 = 0;
          if (subCount >= 3) elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedRow, col, fixedK);
          else elemNameId = concatArrayIndex2D(pool, fullBaseId, fixedRow, col);
          if (trailingSuffixId != 0) elemNameId = pool.concatIds(elemNameId, trailingSuffixId);
          let elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          this.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count2);
        this.tempBuffer.length = dim1Start;
        return ctorId;
      } else if (isSlice3) {
        let fixedRowSigned: i32 = count1 > 0 ? (this.tempBuffer.get(dim1Start) as i32) : 1;
        let fixedColSigned: i32 = count2 > 0 ? (this.tempBuffer.get(dim2Start) as i32) : 1;
        if ((fixedRowSigned < 0 || fixedColSigned < 0) && trailingSuffixId == 0 && constArrayCtor == 0xffffffff) {
          let rowExpr = fixedRowSigned < 0 && this.subLoc1 != 0 ? this.visitLoc(this.subLoc1) : this.dae.addIntLiteral(fixedRowSigned);
          let colExpr = fixedColSigned < 0 && this.subLoc2 != 0 ? this.visitLoc(this.subLoc2) : this.dae.addIntLiteral(fixedColSigned);
          if (rowExpr == 0xffffffff || colExpr == 0xffffffff) {
            this.tempBuffer.length = dim1Start;
            return 0xffffffff;
          }
          for (let k: u32 = 0; k < count3; k++) {
            let idx3 = this.tempBuffer.get(dim3Start + k);
            let baseExpr = this.dae.addExpression(ExprKind.Name, fullBaseId);
            let idx3Expr = this.dae.addIntLiteral(idx3 as i32);
            let elemExpr = this.dae.addExpression(ExprKind.Subscript, baseExpr, rowExpr, 3);
            this.dae.addExpression(ExprKind.Tuple, 0, colExpr, 0);
            this.dae.addExpression(ExprKind.Tuple, 0, idx3Expr, 0);
            this.tempBuffer.push(elemExpr);
          }
          let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count3);
          this.tempBuffer.length = dim1Start;
          return ctorId;
        }
        let fixedRow = fixedRowSigned as u32;
        let fixedCol = fixedColSigned as u32;
        for (let k: u32 = 0; k < count3; k++) {
          let idx3 = this.tempBuffer.get(dim3Start + k);
          let elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedRow, fixedCol, idx3);
          let elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          this.tempBuffer.push(elemExpr);
        }
        let ctorId = addArrayCtorFromChunked(this.dae, this.tempBuffer, resStart, count3);
        this.tempBuffer.length = dim1Start;
        return ctorId;
      }
    }

    // Case 2: 2D matrix slice output (numSlices == 2)
    if (numSlices == 2 && isSlice1 && isSlice2) {
      let fixedK = count3 > 0 ? this.tempBuffer.get(dim3Start) : 1;
      let matStart = this.tempBuffer.length;
      for (let i: u32 = 0; i < count1; i++) {
        let row = this.tempBuffer.get(dim1Start + i);
        let rowStart = this.tempBuffer.length;
        for (let j: u32 = 0; j < count2; j++) {
          let col = this.tempBuffer.get(dim2Start + j);
          let elemNameId = subCount >= 3
            ? concatArrayIndex3D(pool, fullBaseId, row, col, fixedK)
            : concatArrayIndex2D(pool, fullBaseId, row, col);
          let elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          this.tempBuffer.push(elemExpr);
        }
        let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, count2);
        this.tempBuffer.length = rowStart;
        this.tempBuffer.push(rowCtor);
      }
      let matCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, count1);
      this.tempBuffer.length = dim1Start;
      return matCtor;
    }

    if (numSlices == 2 && isSlice2 && isSlice3) {
      let fixedI = count1 > 0 ? this.tempBuffer.get(dim1Start) : 1;
      let matStart = this.tempBuffer.length;
      for (let j: u32 = 0; j < count2; j++) {
        let idx2 = this.tempBuffer.get(dim2Start + j);
        let rowStart = this.tempBuffer.length;
        for (let k: u32 = 0; k < count3; k++) {
          let idx3 = this.tempBuffer.get(dim3Start + k);
          let elemNameId = concatArrayIndex3D(pool, fullBaseId, fixedI, idx2, idx3);
          let elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          this.tempBuffer.push(elemExpr);
        }
        let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, count3);
        this.tempBuffer.length = rowStart;
        this.tempBuffer.push(rowCtor);
      }
      let matCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, count2);
      this.tempBuffer.length = dim1Start;
      return matCtor;
    }

    if (numSlices == 2 && isSlice1 && isSlice3) {
      let fixedJ = count2 > 0 ? this.tempBuffer.get(dim2Start) : 1;
      let matStart = this.tempBuffer.length;
      for (let i: u32 = 0; i < count1; i++) {
        let idx1 = this.tempBuffer.get(dim1Start + i);
        let rowStart = this.tempBuffer.length;
        for (let k: u32 = 0; k < count3; k++) {
          let idx3 = this.tempBuffer.get(dim3Start + k);
          let elemNameId = concatArrayIndex3D(pool, fullBaseId, idx1, fixedJ, idx3);
          let elemExpr = this.dae.addExpression(ExprKind.Name, elemNameId);
          this.tempBuffer.push(elemExpr);
        }
        let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, count3);
        this.tempBuffer.length = rowStart;
        this.tempBuffer.push(rowCtor);
      }
      let matCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, matStart, count1);
      this.tempBuffer.length = dim1Start;
      return matCtor;
    }

    this.tempBuffer.length = dim1Start;
    return 0xffffffff;
  }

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

  collectTupleExprs(loc: u64, out: ChunkedUint32Array): boolean {
    let curr = locFirstChild(loc);
    while (!locIsNull(curr)) {
      if (locLen(curr) > 0 && !locMatches(curr, "(") && !locMatches(curr, ")") && !locMatches(curr, ",")) {
        let ct = locType(curr);
        if (ct == SyntaxType.EXPRESSION || ct == SyntaxType.COMPONENT_REFERENCE) {
          let eid = this.visitLoc(curr);
          if (eid == 0xffffffff) return false;
          out.push(eid);
        } else if (ct == SyntaxType.OUTPUT_EXPRESSION_LIST || locType(curr) == 0) {
          if (!this.collectTupleExprs(curr, out)) return false;
        } else {
          // If it's an auxiliary list wrapper with commas inside, recurse; otherwise lower as expr
          let hasComma = !locIsNull(locFindMatchingDescendant(curr, ","));
          if (hasComma && ct != SyntaxType.FUNCTION_CALL && ct != SyntaxType.ARRAY_SUBSCRIPTS) {
            if (!this.collectTupleExprs(curr, out)) return false;
          } else {
            let eid = this.visitLoc(curr);
            if (eid == 0xffffffff) return false;
            out.push(eid);
          }
        }
      }
      curr = locNextSibling(curr);
    }
    return true;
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

