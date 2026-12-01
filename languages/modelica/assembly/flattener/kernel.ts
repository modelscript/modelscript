// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  DaeBuilder,
  VarType,
  Variability,
  Causality,
  EqKind,
  ExprKind,
  BinOp,
  UnaryOp,
  VarAttrKind,
  FLAG_VAR_FLOW,
  FLAG_VAR_STREAM,
  FLAG_EQ_INITIAL,
  EXPR_STRIDE,
  EXPR_DATA1,
  VAR_STRIDE,
  VAR_TYPE,
  VarAccessor,
  ExprAccessor,
  EqAccessor,
} from "../dae";
import { atomicChunkAlloc, atomicChunkFree } from "../arena";
import {
  ChunkedUint32Array,
  createChunkedUint32Array,
  ChunkedInt32Array,
  createChunkedInt32Array,
  SourceTextView,
} from "../array";
import { UnmanagedMap64, createMap64, UnmanagedSet64, createSet64, UnmanagedMap64To64, createMap64To64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  FLAG_VAR_REMOVED,
  FLAG_VAR_PROTECTED,
  FLAG_VAR_FINAL,
  FLAG_VAR_VIRTUAL,
  FLAG_VAR_EVALUATE,
  WasmBailReason,
  EXPR_BREAK_SENTINEL,
  EXPR_BREAK_COMPONENT_SENTINEL,
} from "./constants";
import {
  isActiveUtf16,
  getActiveSourceBufPtr,
  setActiveSourceBufPtr,
  getActiveSourceEncoding,
  setActiveSourceEncoding,
  getMultiFileBufPtr,
  setMultiFileBufPtr,
  getMultiFileBufCap,
  setMultiFileBufCap,
  getClassByPtrCachePtr,
  getEnclosingClassCachePtr,
  getClassDefByNameCachePtr,
  getLastParsedDim3,
  setLastParsedDim3,
  getLastParsedDim4,
  setLastParsedDim4,
  getLastParsedNDims,
  setLastParsedNDims,
  getHasExplicitZeroDim,
  setHasExplicitZeroDim,
  isOmcNewInst,
  setOmcNewInst,
  isUseLocalDirection,
  setUseLocalDirection,
  setActiveFlattenerPtr,
} from "./state";
import {
  internStaticString,
  internPoolSlice,
  hashBytes64Chunked,
  chunkSliceEquals,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  stripTrailingSubscriptsId,
  extractTrailingSubscript1D,
  findDotInStringPool,
  findLastDotInStringPool,
  getPathLastPart,
  stripPathPrefix,
  connectNameMatches,
} from "./strings";
import {
  locMake,
  locMakeRoot,
  locPtr,
  locOffset,
  locIsNull,
  locLen,
  locByteLen,
  locBytes,
  locType,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locLastNonEmptyChild,
  locNextNonEmptySibling,
  locFindChild,
  locFindDescendant,
  locFindLastDescendant,
  locFindMatchingDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locStartsWith,
  locChildCount,
  CstNodeView,
  CstCursor,
  findOwnLongClassSpecifier,
  isClassExtendsLoc,
  findDirectCompClauseInElement,
  findFirstLeafLoc,
  findClassModBeforeComp,
  findDirectClassDefInElement,
  elementHasKeyword,
} from "./cst";
import {
  getArrayCtorElement,
  getArrayCtorCount,
  isRank1ArrayCtor,
  isRank2ArrayCtor,
  sliceAttrExpr1D,
  sliceAttrExpr2D,
  sliceAttrExpr3D,
  addArrayCtorFromChunked,
  expandColonToArrayCtor,
  resolveVarToArrayCtor,
} from "./arrays";
import {
  findCompositionLoc,
  getClassNameIdLoc,
  findClassDefinitionLoc,
  findComponentDeclInClass,
  findComponentSubscriptsInClass,
  findConstantDeclInClass,
  findFunctionOutputCompDecl,
  findClassByPtr,
  findEnclosingClassDefinitionLoc,
  isConnectorClassLoc,
  isRecordClassLoc,
  isOperatorRecordClassLoc,
  isPackageClassLoc,
  isFunctionClassLoc,
  isTypeClassLoc,
  isExpandableConnectorClassLoc,
  extractStoredDefWithinPrefix,
  findDirectNestedClassByName,
  getExprDimensions,
} from "./cst-lookup";
import { parseArrayDimensionsLoc, parseForIndexRange, evalDimExpr } from "./dimensions";
import {
  modHasEach,
  findFieldBindingInClassMod,
  hasEvaluateTrueAnnotation,
  findBindingExpressionLoc,
  findClassModificationLoc,
  populateEnvRecursive,
  populateEnvFromClassModLoc,
  extractModAttr,
  extractModAttrById,
  findElementModClassModLoc,
  extractModUnit,
  extractModStart,
  extractModFixed,
  extractModMin,
  extractModMax,
  extractModNominal,
  extractModDisplayUnit,
  extractModQuantity,
  ModificationEnvironment,
  ScopeStack,
} from "./modifications";
import { WasmExprVisitor } from "./expr-visitor";
import { DisjointSet } from "./connections";
import { kc_registerExpandableBus, kc_isInsideExpandableBus, kc_matchBus, kc_markBusSignalReferenced, kc_markSignalReferencedByName, kc_recordExprReferencedNames, kc_findBus, kc_unionBuses, kc_findBusIndex, kc_hasArrayPrefix, kc_isBusSignalReferenced, kc_augmentDynamicSignal, kc_poolSignalsBetweenBuses, kc_processExpandableConnectors, kc_getCardinality, kc_ensureUfCapacity, kc_findRoot, kc_unionSets, kc_addConnection, kc_addStreamConnection, kc_flattenArrayComponent, kc_connectPorts, kc_expandConnector, kc_isVarStream, kc_findConnectorFlowVar, kc_rewriteStreamExpr, kc_finalizeConnections, kc_isConnectionsOp, kc_resolveOverconstrainedArgName, kc_handleConnectionsOp, kc_matchOcEndpoint, kc_isBrokenOcPair, kc_resolveOverconstrainedGraph, kc_getEqualityConstraintResidueLen, kc_expandConnections } from "./kernel-connections";
import { ke_flattenEquationSection, ke_flattenInitialEquationSection, ke_lowerEquationSectionLoc, ke_lowerEquationsUnderSection, ke_extractSomeEqDescId, ke_recordEqDesc, ke_lowerEquationNode, ke_searchImplicitArrayDim, ke_findImplicitArrayDim, ke_collectForIndexLocs, ke_lowerForEquation, ke_lowerForIndexChain, ke_lowerSimpleEquation, ke_distributeIfElseOverArrays, ke_isEmptyArrayCtor, ke_emitExpandedEquation, ke_exprContainsCall, ke_exprContainsNonCastCall, ke_exprReferencesVar, ke_expandDerOverArray, ke_expandUnaryCallOverArray, ke_tryCollapseArrayCtorToWholeExpr, ke_evalConstScalar, ke_evalConstString, ke_evalCondExpr, ke_isEqAtom, ke_collectEqItems, ke_emitInlineSimplePair, ke_lowerInlineEquation, ke_lowerIfEquation, ke_lowerIfEquationInner, ke_lowerWhenEquation, ke_collectConnectRefs, ke_lowerConnectEquation, ke_emitExpandedConnect, ke_isConnectRefOutside, ke_lowerAllClassEquations, ke_lowerAllClassEquationsLoc, ke_lowerCompositionEquations, ke_lowerElementEquationsLoc, ke_lowerComponentEquationsLoc, ke_lowerComponentEquationsDeclarations } from "./kernel-equations";
import { ka_lowerAlgorithmSectionLoc, ka_stmtItemAt, ka_isStmtAtom, ka_collectStmtItems, ka_lowerStatementLoc, ka_lowerStmtItemRange, ka_patchStmt, ka_stmtTargetVar, ka_isNonAssignableTarget, ka_lowerAssignmentStmt, ka_algCastToReal, ka_isScalarIntExpr, ka_lowerCallStmt, ka_lowerTupleAssignmentStmt, ka_collectStmtBranches, ka_lowerIfStmt, ka_stmtCondState, ka_lowerWhileStmt, ka_markExprParamsEvaluated, ka_lowerForStmt, ka_collectWhenTargets, ka_whenTargetsMatch, ka_lowerWhenStmt } from "./kernel-algorithms";

/**
 * Modelica & Physical Semantic Flattening Engine in WebAssembly.
 *
 * Implements the in-WASM AssemblyScript flattening kernel: walks linear-memory green CST nodes,
 * resolves hierarchical modifications and `extends` clauses, scalarizes arrays, expands `connect(...)`
 * and `stream` connector sets via `DisjointSet`, and emits variables/equations/statements directly
 * into `DaeBuilder`.
 */
@unmanaged
export class ModelicaFlattener {
  /** Linear memory base address of the reusable `ModelicaFlattener` instance pool buffer. */
  static poolBuf: usize = 0;
  /** Number of idle `ModelicaFlattener` instances currently available in `poolBuf`. */
  static poolDepth: i32 = 0;

  /** Linear memory pointer (`u32`) to the target `DaeBuilder` arena. */
  daePtr: u32;
  /** Linear memory pointer (`u32`) to the associated `WasmExprVisitor` instance. */
  exprVisitorPtr: u32;

  /** Flat connection graph buffer (`[var1, var2, isFlow, isBoundary]`, stride = `4`). */
  connectionPairs: ChunkedUint32Array;
  /** Number of 4-word connection records stored in `connectionPairs`. */
  connectionCount: u32;

  /** Flat stream connection buffer (`[h1, mdot1, h2, mdot2]`, stride = `4`). */
  streamPairs: ChunkedUint32Array;
  /** Number of 4-word stream connection records stored in `streamPairs`. */
  streamCount: u32;

  /** Linear memory pointer (`u32`) to the encapsulated `DisjointSet` for connection set resolution. */
  disjointSetPtr: u32;

  /** Returns the `DisjointSet` instance managing connected components and connector cardinalities. */
  @inline get disjointSet(): DisjointSet {
    return changetype<DisjointSet>(this.disjointSetPtr);
  }

  /** Backwards-compatible getter for `this.disjointSet.parent`. */
  @inline get ufParent(): ChunkedUint32Array { return this.disjointSet.parent; }
  /** Backwards-compatible getter for `this.disjointSet.rank`. */
  @inline get ufRank(): ChunkedUint32Array { return this.disjointSet.rank; }
  /** Backwards-compatible getter for `this.disjointSet.cardinality`. */
  @inline get cardinalityMap(): ChunkedUint32Array { return this.disjointSet.cardinality; }

  /** Parallel column: interned string pool IDs of `inner` variable names. */
  innerKeys: ChunkedUint32Array;
  /** Parallel column: `VarId` indices corresponding to `innerKeys`. */
  innerVars: ChunkedUint32Array;
  /** Number of registered scalar `inner` variable mappings. */
  innerCount: u32;

  /** Parallel column: interned string IDs of enclosing scope prefixes for `inner` components. */
  innerScopePrefixes: ChunkedUint32Array;
  /** Parallel column: interned string IDs of unqualified `inner` component names. */
  innerNames: ChunkedUint32Array;
  /** Parallel column: interned string IDs of fully qualified `inner` component paths. */
  innerFullPaths: ChunkedUint32Array;
  /** Number of registered `inner` component declarations. */
  innerRegCount: u32;

  /** Parallel column: interned string IDs of `outer` component paths. */
  outerPaths: ChunkedUint32Array;
  /** Parallel column: interned string IDs of the resolved target `inner` component paths. */
  targetInnerPaths: ChunkedUint32Array;
  /** Number of registered `outer`-to-`inner` prefix redirections. */
  outerMapCount: u32;
  /** Parallel column: enclosing owner prefix IDs for simultaneous `inner outer` declarations. */
  simInnerOuterOwners: ChunkedUint32Array;
  /** Parallel column: declared component full path IDs for simultaneous `inner outer` declarations. */
  simInnerOuterDecls: ChunkedUint32Array;
  /** Parallel column: resolved enclosing `inner` target path IDs for simultaneous `inner outer` declarations. */
  simInnerOuterTargets: ChunkedUint32Array;
  /** Number of registered simultaneous `inner outer` entries. */
  simInnerOuterCount: u32;
  redeclBaseVarNames: ChunkedUint32Array;
  redeclBaseVarKinds: ChunkedUint32Array;
  redeclBaseVarCount: u32;

  /** Interned string IDs of component prefixes declared with `expandable connector`. */
  expandableBuses: ChunkedUint32Array;
  /** Number of registered expandable connector instances. */
  expandableBusCount: u32;
  /** Disjoint-set parent array linking connected expandable connector buses. */
  busParent: ChunkedUint32Array;
  /** Parallel column: expandable bus index (`0..expandableBusCount`) for each virtual signal reference. */
  busRefSignalsBusIdx: ChunkedUint32Array;
  /** Parallel column: interned string ID of the relative signal path referenced on the expandable bus. */
  busRefSignalsRelId: ChunkedUint32Array;
  /** Number of virtual signal references collected across expandable connector buses. */
  busRefSignalCount: u32;
  /** Scratch output: interned string ID of the expandable bus prefix matched by `matchExpandableBus`. */
  matchedBusPrefix: u32;
  /** Scratch output: interned string ID of the relative member path after `matchedBusPrefix`. */
  matchedRelPath: u32;

  /** Parallel column: interned string IDs of named array components/variables. */
  arrayNames: ChunkedUint32Array;
  /** Parallel column: 1st dimension size (`dim1`) for each entry in `arrayNames`. */
  arrayDim1: ChunkedUint32Array;
  /** Parallel column: 2nd dimension size (`dim2`, `0` if 1-D) for each entry in `arrayNames`. */
  arrayDim2: ChunkedUint32Array;
  /** Parallel column: 3rd dimension size (`dim3`, `0` if <= 2-D) for each entry in `arrayNames`. */
  arrayDim3: ChunkedUint32Array;
  /** Parallel column: 4th dimension size (`dim4`, `0` if <= 3-D) for each entry in `arrayNames`. */
  arrayDim4: ChunkedUint32Array;
  /** Parallel column: explicit rank (`1..4`) for each entry in `arrayNames`. */
  arrayNDims: ChunkedUint32Array;
  /** Number of named array shape records stored in `arrayNames`. */
  arrayCount: u32;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64` indexing `arrayNames` string IDs to row indices. */
  arrayNameIndexPtr: usize;

  /** Parallel column: left-hand side `ExprId` for deferred array equations. */
  pendingArrayLhs: ChunkedUint32Array;
  /** Parallel column: right-hand side `ExprId` for deferred array equations. */
  pendingArrayRhs: ChunkedUint32Array;
  /** Number of deferred array equations waiting for post-instantiation scalarization. */
  pendingArrayCount: u32;

  /** Scratch output: packed 64-bit CST location of the 1st argument in a `connect(ref1, ref2)` clause. */
  connectRef1: u64;
  /** Scratch output: packed 64-bit CST location of the 2nd argument in a `connect(ref1, ref2)` clause. */
  connectRef2: u64;
  /** Scratch state counter (`0`, `1`, or `2`) used while extracting `connect(ref1, ref2)` arguments. */
  connectRefFound: i32;

  /** Parallel column: node A string ID in `Connections.branch(a, b)`. */
  ocBranchA: ChunkedUint32Array;
  /** Parallel column: node B string ID in `Connections.branch(a, b)`. */
  ocBranchB: ChunkedUint32Array;
  /** Number of registered `Connections.branch` edges. */
  ocBranchCount: u32;

  /** Interned string IDs of `Connections.root` / `Connections.uniqueRoot` targets. */
  ocRoots: ChunkedUint32Array;
  /** Number of registered `Connections.root` targets. */
  ocRootCount: u32;

  /** Parallel column: interned string IDs of `Connections.potentialRoot(c, priority)` targets. */
  ocPotentialRoots: ChunkedUint32Array;
  /** Parallel column: integer priority for each entry in `ocPotentialRoots`. */
  ocPotentialRootPrios: ChunkedInt32Array;
  /** Number of registered `Connections.potentialRoot` targets. */
  ocPotentialRootCount: u32;

  /** Interned string IDs of `Connections.isRoot(c)` targets. */
  ocQueriedRoots: ChunkedUint32Array;
  /** Number of registered `Connections.isRoot` targets. */
  ocQueriedRootCount: u32;

  /** Parallel column: broken overconstrained connection edge node U string ID. */
  brokenOcConnU: ChunkedUint32Array;
  /** Parallel column: broken overconstrained connection edge node V string ID. */
  brokenOcConnV: ChunkedUint32Array;
  /** Number of broken overconstrained connection edges. */
  brokenOcConnCount: u32;

  /** Linear memory pointer (`usize`) to an `UnmanagedMap64` mapping component name string IDs to type name string IDs. */
  componentTypesPtr: usize;

  /** Linear memory pointer (`usize`) to an `UnmanagedSet64` of selected root node string IDs. */
  selectedRootsPtr: usize;

  /** Linear memory pointer (`usize`) to an `UnmanagedMap64` mapping cross-file class CST ptr to canonical FQN string ID. */
  canonNamesByPtr: usize;

  /** Linear memory pointer (`usize`) to an `UnmanagedSet64` of canonical/alias type string IDs resolving to `Complex`. */
  complexTypeIdsPtr: usize;

  /** Linear memory pointer (`usize`) to an `UnmanagedSet64` tracking functions scanned for `$i` vec iterators. */
  seenFnIterScanPtr: usize;

  /** Returns the `UnmanagedMap64` mapping component name string IDs to type name string IDs. */
  @inline get componentTypes(): UnmanagedMap64 {
    return changetype<UnmanagedMap64>(this.componentTypesPtr);
  }

  /** Returns the `UnmanagedSet64` holding the string IDs of selected root nodes. */
  @inline get selectedRoots(): UnmanagedSet64 {
    return changetype<UnmanagedSet64>(this.selectedRootsPtr);
  }

  @inline get canonNames(): UnmanagedMap64 {
    return changetype<UnmanagedMap64>(this.canonNamesByPtr);
  }

  @inline get complexTypeIds(): UnmanagedSet64 {
    return changetype<UnmanagedSet64>(this.complexTypeIdsPtr);
  }

  @inline get seenFnIterScan(): UnmanagedSet64 {
    return changetype<UnmanagedSet64>(this.seenFnIterScanPtr);
  }

  accountFunctionBodyVecIters(fnNameId: u32, pool: ArenaStringPool): void {
    if (!isOmcNewInst() || !this.isOmcCompatibility || this.seenFnIterScanPtr == 0 || fnNameId == 0) return;
    if (this.seenFnIterScan.has(fnNameId)) return;
    this.seenFnIterScan.add(fnNameId);
    let fnLoc = this.findClassLoc(this.currentClassLoc, fnNameId, pool);
    if (locIsNull(fnLoc)) fnLoc = this.findClassLoc(this.rootProgramLoc, fnNameId, pool);
    if (locIsNull(fnLoc) || !isFunctionClassLoc(fnLoc)) return;
    let algLoc = locFindDescendant(fnLoc, SyntaxType.ALGORITHM_SECTION);
    if (locIsNull(algLoc)) return;
    let stk = new Array<u64>();
    stk.push(algLoc);
    while (stk.length > 0) {
      let cur = stk.pop();
      let callArgsLoc = locFindChild(cur, SyntaxType.FUNCTION_CALL_ARGS);
      if (!locIsNull(callArgsLoc)) {
        let compRef = locFindChild(cur, SyntaxType.COMPONENT_REFERENCE);
        if (locIsNull(compRef)) compRef = locFirstNonEmptyChild(cur);
        if (!locIsNull(compRef) && !locMatches(compRef, "der")) {
          let calleeId = locIntern(pool, compRef);
          let isBuiltin =
            poolMatchesSimple(pool, calleeId, "sum") ||
            poolMatchesSimple(pool, calleeId, "product") ||
            poolMatchesSimple(pool, calleeId, "min") ||
            poolMatchesSimple(pool, calleeId, "max") ||
            poolMatchesSimple(pool, calleeId, "size") ||
            poolMatchesSimple(pool, calleeId, "ndims") ||
            poolMatchesSimple(pool, calleeId, "vector") ||
            poolMatchesSimple(pool, calleeId, "matrix") ||
            poolMatchesSimple(pool, calleeId, "transpose") ||
            poolMatchesSimple(pool, calleeId, "symmetric") ||
            poolMatchesSimple(pool, calleeId, "skew") ||
            poolMatchesSimple(pool, calleeId, "cross") ||
            poolMatchesSimple(pool, calleeId, "array") ||
            poolMatchesSimple(pool, calleeId, "cat") ||
            poolMatchesSimple(pool, calleeId, "fill") ||
            poolMatchesSimple(pool, calleeId, "zeros") ||
            poolMatchesSimple(pool, calleeId, "ones") ||
            poolMatchesSimple(pool, calleeId, "identity") ||
            poolMatchesSimple(pool, calleeId, "diagonal") ||
            poolMatchesSimple(pool, calleeId, "linspace") ||
            poolMatchesSimple(pool, calleeId, "der");
          if (!isBuiltin) {
            let astk = new Array<u64>();
            astk.push(callArgsLoc);
            let foundComp = false;
            while (astk.length > 0) {
              let n = astk.pop();
              let nfc = locFirstNonEmptyChild(n);
              let nlc = locLastNonEmptyChild(n);
              if (
                !locIsNull(nfc) &&
                !locIsNull(nlc) &&
                locMatches(nfc, "{") &&
                locMatches(nlc, "}") &&
                !locIsNull(locFindDescendant(n, SyntaxType.FOR_INDICES))
              ) {
                foundComp = true;
                break;
              }
              let asibs = new Array<u64>();
              let ac = locFirstChild(n);
              while (!locIsNull(ac)) {
                if (locType(ac) != SyntaxType.FUNCTION_CALL_ARGS) {
                  asibs.push(ac);
                }
                ac = locNextSibling(ac);
              }
              for (let ai = asibs.length - 1; ai >= 0; ai--) {
                astk.push(unchecked(asibs[ai]));
              }
            }
            if (foundComp) {
              this.vecIterCounter++;
            }
          }
        }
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

  registerCanonicalName(targetPtr: u32, canonFqnId: u32): void {
    if (this.canonNamesByPtr == 0 || targetPtr == 0 || canonFqnId == 0) return;
    this.canonNames.set(targetPtr, canonFqnId);
  }

  registerComplexType(typeId: u32): void {
    if (this.complexTypeIdsPtr == 0 || typeId == 0) return;
    this.complexTypeIds.add(typeId);
  }

  isComplexTypeId(typeId: u32): boolean {
    if (typeId == 0) return false;
    let pool = this.dae.getStringPool();
    if (typeId == internStaticString(pool, "Complex")) return true;
    if (this.complexTypeIdsPtr != 0 && this.complexTypeIds.has(typeId)) return true;
    return false;
  }

  isComplexComponent(nameId: u32): boolean {
    if (nameId == 0 || this.componentTypesPtr == 0) return false;
    if (this.componentTypes.has(nameId)) {
      if (this.isComplexTypeId(this.componentTypes.get(nameId) as u32)) return true;
    }
    let pool = this.dae.getStringPool();
    let baseId = stripTrailingSubscriptsId(pool, nameId);
    if (baseId != nameId && this.componentTypes.has(baseId)) {
      if (this.isComplexTypeId(this.componentTypes.get(baseId) as u32)) return true;
    }
    return false;
  }

  /** Interned string IDs of component prefixes disabled by false conditional declarations (`if false`). */
  disabledNames: ChunkedUint32Array;
  /** Number of conditionally disabled component prefixes in `disabledNames`. */
  disabledCount: u32;
  /** Linear memory pointer (`usize`) to an `UnmanagedSet64` of disabled component name string IDs for O(1) lookup. */
  disabledSetPtr: usize;

  /** Variable indices declared inside connector components with non-parameter binding expressions. */
  connectorBoundVars: ChunkedUint32Array;
  /** Number of entries in `connectorBoundVars`. */
  connectorBoundVarCount: u32;

  /** Linear memory pointer (`u32`) to the lexical `ScopeStack`. */
  scopeStackPtr: u32;

  /** Root CST node pointer (`u32`) of the parsed compilation unit for cross-class lookup. */
  rootProgramNodePtr: u32;
  /** Packed 64-bit CST location of the root compilation unit. */
  rootProgramLoc: u64;
  /** Packed 64-bit CST location of the target root class being flattened. */
  rootClassLoc: u64;
  /** Packed 64-bit CST location of the class definition currently being instantiated. */
  currentClassLoc: u64;

  /** DAE `ExprId` of the inherited `start` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeStartId: u32;
  curConstrainingModLoc: u64;
  /** DAE `ExprId` of the inherited `fixed` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeFixedId: u32;
  /** DAE `ExprId` of the inherited `min` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeMinId: u32;
  /** DAE `ExprId` of the inherited `max` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeMaxId: u32;
  /** DAE `ExprId` of the inherited `nominal` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeNominalId: u32;
  /** DAE `ExprId` of the inherited `displayUnit` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeDisplayUnitId: u32;
  /** DAE `ExprId` of the inherited `quantity` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeQuantityId: u32;
  /** DAE `ExprId` of the inherited `unit` attribute modifier from a short class specifier (`0xffffffff` if none). */
  curSubtypeUnitId: u32;
  /** Scratch fields populated by `instantiateComponentClause` helpers before descending into declarations. */
  clauseVarType: i32;
  clauseVariability: i32;
  clauseCausality: i32;
  clauseVarFlags: i32;
  clauseTypeNameId: u32;
  clauseComplexCanonTypeId: u32;
  allowDeferredComprehension: boolean;
  vecIterCounter: u32;
  clauseIsPrimitive: boolean;
  clauseAliasDim1: u32;
  clauseAliasDim2: u32;
  clauseAliasDim3: u32;
  /** Inherited connector prefix flags (`FLAG_VAR_FLOW`, `FLAG_VAR_STREAM`) passed down from an enclosing short class or connector. */
  parentFlowFlags: i32;

  /** `true` if the WASM flattener encountered an unsupported construct or semantic error and bailed out. */
  hasError: boolean;
  /** Numeric `WasmBailReason` code (`0` if `hasError == false`) read by the TS host via `flattener_getErrorCode`. */
  errorCode: u32;
  /** Absolute start byte offset (into the root program's input buffer) of the CST node that triggered the bail-out (`0xffffffff` when unknown). */
  errorStartByte: u32;
  /** Absolute end byte offset (into the root program's input buffer) of the CST node that triggered the bail-out (`0xffffffff` when unknown). */
  errorEndByte: u32;
  /** Packed 64-bit CST location of the simple equation currently being expanded, used to attribute bail-outs raised from expression-level helpers. */
  curEqLoc: u64;
  /** Interned StringId of the trailing description comment on the enclosing `some_equation` (`0xffffffff` if none). */
  curEqDescId: u32;
  /** Parallel buffers storing `(eqIdx, descStringId)` pairs emitted during flattening. */
  eqDescIndices: ChunkedUint32Array;
  eqDescStrIds: ChunkedUint32Array;
  eqDescCount: u32;
  debugVal1: u32;
  debugVal2: u32;
  debugVal3: u32;
  debugVal4: u32;

  /** Algorithm sections emitted into the DAE statement arena (`[startStmtIdx, stmtCount, isInitial]`, stride = `3`). */
  algSections: ChunkedUint32Array;
  /** Number of algorithm sections recorded in `algSections`. */
  algSectionCount: u32;
  /** Flat buffer of compound `when` equation records emitted into the DAE. */
  whenRecords: ChunkedInt32Array;
  /** Number of `when` equation records in `whenRecords`. */
  whenRecordCount: u32;
  /** Flat buffer of compound `if` equation records emitted into the DAE. */
  ifRecords: ChunkedInt32Array;
  /** Number of `if` equation records in `ifRecords`. */
  ifRecordCount: u32;
  /** Stack-disciplined scratch buffer holding CST locations as `(lo, hi)` `u32` pairs while lowering statements. */
  stmtItems: ChunkedUint32Array;
  /** Stack-disciplined scratch buffer holding per-construct auxiliary metadata while lowering statements. */
  stmtAux: ChunkedUint32Array;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64To64` caching lexical scope name resolutions. */
  scopeResolutionsPtr: usize;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64` mapping enumeration literal string IDs to their 1-based ordinal values. */
  enumLiteralsPtr: usize;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64To64` mapping `(scopePtr << 32) | nameId` to bitcast `f64` constant values. */
  scopeConstRealsPtr: usize;
  /** Linear memory pointer (`usize`) to an `UnmanagedMap64To64` mapping `ExprKind.Call` IDs to `FUNCTION_CALL_ARGS` CST locations. */
  callArgsLocsPtr: usize;
  /** `true` when formatting and flattening rules should strictly mirror OpenModelica (`omc`) output conventions. */
  isOmcCompatibility: bool;
  /** Saved `ModificationEnvironment.poolIdx` watermark restored when this flattener instance is released. */
  savedModEnvPoolIdx: u32;
  /** Guard flag preventing double-return of this `ModelicaFlattener` instance to `poolBuf`. */
  isDestroyed: bool;
  /** Scratch output slot holding the `f64` result of constant-evaluating a scalar real expression. */
  scalarOutVal: f64;
  /** Active multi-file source buffer pointer for this flattener (`0` = use parser `getInputBuffer()`). */
  sourceBufPtr: usize;
  /** Byte length of the populated multi-file source buffer (`0` = disabled). */
  sourceBufLen: u32;
  /** Encoding of `sourceBufPtr` (`0` = UTF-8, `1` = UTF-16LE, `0xffffffff` = inherit `inputEncoding`). */
  sourceBufEncoding: u32;
  /** `true` while lowering statements inside an `initial algorithm` section (permits assigning `parameter(fixed=false)`). */
  inInitialAlgorithm: boolean;
  /** Parallel stacks holding packed 64-bit CST locations of derived classes while instantiating `extends` clauses. */
  derivedClassLocStackLo: ChunkedUint32Array;
  derivedClassLocStackHi: ChunkedUint32Array;
  autoOuterEqClsLo: ChunkedUint32Array;
  autoOuterEqClsHi: ChunkedUint32Array;
  autoOuterEqPrefixes: ChunkedUint32Array;
  autoOuterEqCount: u32;
  explicitZeroArraySetPtr: usize;
  deferredFinalSetPtr: usize;
  evalConstRootPkgLoc: u64;
  evalConstActiveNameId: u32;
  evalDimDepth: i32;
  inPopulateEnvDepth: i32;
  evalConstPkgDepth: i32;

  @inline static create(dae: DaeBuilder): ModelicaFlattener {
    if (ModelicaFlattener.poolDepth > 0) {
      ModelicaFlattener.poolDepth--;
      let ptr = load<usize>(ModelicaFlattener.poolBuf + (ModelicaFlattener.poolDepth * sizeof<usize>()));
      let obj = changetype<ModelicaFlattener>(ptr);
      obj.reset(dae);
      return obj;
    }
    let ptr = atomicChunkAlloc(offsetof<ModelicaFlattener>());
    let obj = changetype<ModelicaFlattener>(ptr);
    obj.init(dae);
    return obj;
  }

  @inline setError(code: u32): void {
    this.setErrorAt(code, this.curEqLoc);
  }

  setErrorAt(code: u32, loc: u64): void {
    if (this.hasError) return;
    this.hasError = true;
    this.errorCode = code;
    if (!locIsNull(loc)) {
      this.errorStartByte = locOffset(loc);
      this.errorEndByte = locOffset(loc) + locLen(loc);
    } else {
      this.errorStartByte = 0xffffffff;
      this.errorEndByte = 0xffffffff;
    }
  }

  @inline get rootProgramNode(): CstCursor {
    return CstCursor.wrap(this.rootProgramNodePtr);
  }

  @inline get dae(): DaeBuilder {
    return changetype<DaeBuilder>(this.daePtr);
  }

  @inline get exprVisitor(): WasmExprVisitor {
    return changetype<WasmExprVisitor>(this.exprVisitorPtr);
  }

  @inline get tempBuffer(): ChunkedUint32Array {
    return this.exprVisitor.tempBuffer;
  }

  @inline get scopeStack(): ScopeStack {
    return changetype<ScopeStack>(this.scopeStackPtr);
  }

  @inline evalConstIntArg(exprId: u32): i32 {
    return this.exprVisitor.evalConstIntArg(exprId);
  }

  init(dae: DaeBuilder): void {
    this.daePtr = changetype<usize>(dae) as u32;
    this.rootProgramNodePtr = 0;
    this.rootProgramLoc = 0;
    this.currentClassLoc = 0;
    this.sourceBufPtr = 0;
    this.sourceBufLen = 0;
    this.sourceBufEncoding = 0xffffffff;
    this.inInitialAlgorithm = false;
    this.hasError = false;
    this.evalDimDepth = 0;
    this.inPopulateEnvDepth = 0;
    this.evalConstPkgDepth = 0;
    this.errorCode = 0;
    this.errorStartByte = 0xffffffff;
    this.errorEndByte = 0xffffffff;
    this.curEqLoc = 0;
    this.curEqDescId = 0xffffffff;
    this.debugVal1 = 0;
    this.debugVal2 = 0;
    this.debugVal3 = 0;
    this.debugVal4 = 0;
    this.curSubtypeStartId = 0xffffffff;
    this.curConstrainingModLoc = 0;
    this.curSubtypeFixedId = 0xffffffff;
    this.curSubtypeMinId = 0xffffffff;
    this.curSubtypeMaxId = 0xffffffff;
    this.curSubtypeNominalId = 0xffffffff;
    this.curSubtypeDisplayUnitId = 0xffffffff;
    this.curSubtypeQuantityId = 0xffffffff;
    this.curSubtypeUnitId = 0xffffffff;
    this.clauseVarType = VarType.Real;
    this.clauseVariability = Variability.Continuous;
    this.clauseCausality = Causality.Local;
    this.clauseVarFlags = 0;
    this.clauseTypeNameId = 0;
    this.clauseComplexCanonTypeId = 0;
    this.allowDeferredComprehension = false;
    this.vecIterCounter = 0;
    this.clauseIsPrimitive = false;
    this.clauseAliasDim1 = 0;
    this.clauseAliasDim2 = 0;
    this.clauseAliasDim3 = 0;
    this.rootClassLoc = 0;
    this.parentFlowFlags = 0;
    let ss = ScopeStack.create();
    this.scopeStackPtr = changetype<usize>(ss) as u32;

    let ev = WasmExprVisitor.create(dae, 0, 0, this.scopeStackPtr, changetype<usize>(this) as u32);
    this.exprVisitorPtr = changetype<usize>(ev) as u32;

    this.connectionPairs = createChunkedUint32Array(1024 * 4);
    this.connectionCount = 0;
    this.streamPairs = createChunkedUint32Array(512 * 4);
    this.streamCount = 0;

    this.innerKeys = createChunkedUint32Array(256);
    this.innerVars = createChunkedUint32Array(256);
    this.innerCount = 0;

    this.innerScopePrefixes = createChunkedUint32Array(256);
    this.innerNames = createChunkedUint32Array(256);
    this.innerFullPaths = createChunkedUint32Array(256);
    this.innerRegCount = 0;

    this.outerPaths = createChunkedUint32Array(256);
    this.targetInnerPaths = createChunkedUint32Array(256);
    this.outerMapCount = 0;
    this.simInnerOuterOwners = createChunkedUint32Array(64);
    this.simInnerOuterDecls = createChunkedUint32Array(64);
    this.simInnerOuterTargets = createChunkedUint32Array(64);
    this.simInnerOuterCount = 0;
    this.redeclBaseVarNames = createChunkedUint32Array(64);
    this.redeclBaseVarKinds = createChunkedUint32Array(64);
    this.redeclBaseVarCount = 0;

    this.expandableBuses = createChunkedUint32Array(64);
    this.expandableBusCount = 0;
    this.busParent = createChunkedUint32Array(64);
    this.busRefSignalsBusIdx = createChunkedUint32Array(512);
    this.busRefSignalsRelId = createChunkedUint32Array(512);
    this.busRefSignalCount = 0;
    this.matchedBusPrefix = 0;
    this.matchedRelPath = 0;

    let maxVars = dae.varCount > 2048 ? dae.varCount + 512 : 2048;
    let ds = DisjointSet.create(maxVars);
    this.disjointSetPtr = changetype<usize>(ds) as u32;

    this.arrayNames = createChunkedUint32Array(256);
    this.arrayDim1 = createChunkedUint32Array(256);
    this.arrayDim2 = createChunkedUint32Array(256);
    this.arrayDim3 = createChunkedUint32Array(256);
    this.arrayDim4 = createChunkedUint32Array(256);
    this.arrayNDims = createChunkedUint32Array(256);
    this.arrayCount = 0;
    this.arrayNameIndexPtr = changetype<usize>(createMap64(256));

    this.pendingArrayLhs = createChunkedUint32Array(256);
    this.pendingArrayRhs = createChunkedUint32Array(256);
    this.pendingArrayCount = 0;

    this.disabledNames = createChunkedUint32Array(256);
    this.disabledCount = 0;
    this.disabledSetPtr = changetype<usize>(createSet64());
    this.connectorBoundVars = createChunkedUint32Array(128);
    this.connectorBoundVarCount = 0;

    this.algSections = createChunkedUint32Array(16 * 3);
    this.algSectionCount = 0;
    this.whenRecords = createChunkedInt32Array(256);
    this.whenRecordCount = 0;
    this.ifRecords = createChunkedInt32Array(256);
    this.ifRecordCount = 0;
    this.eqDescIndices = createChunkedUint32Array(256);
    this.eqDescStrIds = createChunkedUint32Array(256);
    this.eqDescCount = 0;
    this.stmtItems = createChunkedUint32Array(256);
    this.stmtAux = createChunkedUint32Array(64);
    this.scopeResolutionsPtr = changetype<usize>(createMap64To64());
    this.enumLiteralsPtr = changetype<usize>(createMap64To64());
    this.scopeConstRealsPtr = changetype<usize>(createMap64To64());
    this.isOmcCompatibility = false;
    this.savedModEnvPoolIdx = ModificationEnvironment.poolIdx;
    this.isDestroyed = false;
    setOmcNewInst(false);
    setUseLocalDirection(false);

    this.ocBranchA = createChunkedUint32Array(32);
    this.ocBranchB = createChunkedUint32Array(32);
    this.ocBranchCount = 0;
    this.ocRoots = createChunkedUint32Array(32);
    this.ocRootCount = 0;
    this.ocPotentialRoots = createChunkedUint32Array(32);
    this.ocPotentialRootPrios = createChunkedInt32Array(32);
    this.ocPotentialRootCount = 0;
    this.ocQueriedRoots = createChunkedUint32Array(32);
    this.ocQueriedRootCount = 0;
    this.brokenOcConnU = createChunkedUint32Array(32);
    this.brokenOcConnV = createChunkedUint32Array(32);
    this.brokenOcConnCount = 0;
    this.componentTypesPtr = changetype<usize>(createMap64(64));
    this.selectedRootsPtr = changetype<usize>(createSet64());
    this.canonNamesByPtr = changetype<usize>(createMap64(64));
    this.complexTypeIdsPtr = changetype<usize>(createSet64());
    this.seenFnIterScanPtr = changetype<usize>(createSet64());
    this.callArgsLocsPtr = changetype<usize>(createMap64To64());
    this.derivedClassLocStackLo = createChunkedUint32Array(32);
    this.derivedClassLocStackHi = createChunkedUint32Array(32);
    this.autoOuterEqClsLo = createChunkedUint32Array(16);
    this.autoOuterEqClsHi = createChunkedUint32Array(16);
    this.autoOuterEqPrefixes = createChunkedUint32Array(16);
    this.autoOuterEqCount = 0;
    this.explicitZeroArraySetPtr = changetype<usize>(createSet64());
    this.deferredFinalSetPtr = changetype<usize>(createSet64());
    this.evalConstRootPkgLoc = 0;
    this.evalConstActiveNameId = 0;
  }

  reset(dae: DaeBuilder): void {
    this.daePtr = changetype<usize>(dae) as u32;
    this.rootProgramNodePtr = 0;
    this.rootProgramLoc = 0;
    this.rootClassLoc = 0;
    this.currentClassLoc = 0;
    this.sourceBufPtr = 0;
    this.sourceBufLen = 0;
    this.sourceBufEncoding = 0xffffffff;
    this.inInitialAlgorithm = false;
    this.hasError = false;
    this.evalDimDepth = 0;
    this.inPopulateEnvDepth = 0;
    this.evalConstPkgDepth = 0;
    setLastParsedDim3(0);
    setLastParsedDim4(0);
    setLastParsedNDims(0);
    setHasExplicitZeroDim(false);
    setActiveFlattenerPtr(0);
    this.errorCode = 0;
    this.errorStartByte = 0xffffffff;
    this.errorEndByte = 0xffffffff;
    this.curEqLoc = 0;
    this.curEqDescId = 0xffffffff;
    this.debugVal1 = 0;
    this.debugVal2 = 0;
    this.debugVal3 = 0;
    this.debugVal4 = 0;
    this.curSubtypeStartId = 0xffffffff;
    this.curConstrainingModLoc = 0;
    this.curSubtypeFixedId = 0xffffffff;
    this.curSubtypeMinId = 0xffffffff;
    this.curSubtypeMaxId = 0xffffffff;
    this.curSubtypeNominalId = 0xffffffff;
    this.curSubtypeDisplayUnitId = 0xffffffff;
    this.curSubtypeQuantityId = 0xffffffff;
    this.curSubtypeUnitId = 0xffffffff;
    this.clauseVarType = VarType.Real;
    this.clauseVariability = Variability.Continuous;
    this.clauseCausality = Causality.Local;
    this.clauseVarFlags = 0;
    this.clauseTypeNameId = 0;
    this.clauseComplexCanonTypeId = 0;
    this.allowDeferredComprehension = false;
    this.vecIterCounter = 0;
    this.clauseIsPrimitive = false;
    this.clauseAliasDim1 = 0;
    this.clauseAliasDim2 = 0;
    this.clauseAliasDim3 = 0;
    this.parentFlowFlags = 0;

    if (this.scopeStackPtr != 0) {
      changetype<ScopeStack>(this.scopeStackPtr).depth = 0;
    } else {
      this.scopeStackPtr = changetype<usize>(ScopeStack.create()) as u32;
    }

    if (this.exprVisitorPtr != 0) {
      changetype<WasmExprVisitor>(this.exprVisitorPtr).reset(dae, 0, 0, this.scopeStackPtr, changetype<usize>(this) as u32);
    } else {
      let ev = WasmExprVisitor.create(dae, 0, 0, this.scopeStackPtr, changetype<usize>(this) as u32);
      this.exprVisitorPtr = changetype<usize>(ev) as u32;
    }

    this.connectionCount = 0;
    this.streamCount = 0;
    this.innerCount = 0;
    this.innerRegCount = 0;
    this.outerMapCount = 0;
    this.simInnerOuterCount = 0;
    this.redeclBaseVarCount = 0;
    this.expandableBusCount = 0;
    this.busRefSignalCount = 0;
    this.matchedBusPrefix = 0;
    this.matchedRelPath = 0;

    let maxVars = dae.varCount > 2048 ? dae.varCount + 512 : 2048;
    if (this.disjointSetPtr != 0) {
      changetype<DisjointSet>(this.disjointSetPtr).reset(maxVars);
    } else {
      this.disjointSetPtr = changetype<usize>(DisjointSet.create(maxVars)) as u32;
    }

    this.arrayCount = 0;
    if (this.arrayNameIndexPtr != 0) {
      changetype<UnmanagedMap64>(this.arrayNameIndexPtr).clear();
    } else {
      this.arrayNameIndexPtr = changetype<usize>(createMap64(256));
    }

    this.pendingArrayCount = 0;
    this.connectRef1 = 0;
    this.connectRef2 = 0;
    this.connectRefFound = 0;

    this.disabledCount = 0;
    if (this.disabledSetPtr != 0) {
      changetype<UnmanagedSet64>(this.disabledSetPtr).clear();
    } else {
      this.disabledSetPtr = changetype<usize>(createSet64());
    }

    this.algSections.clear();
    this.algSectionCount = 0;
    this.whenRecords.clear();
    this.whenRecordCount = 0;
    this.ifRecords.clear();
    this.ifRecordCount = 0;
    this.eqDescIndices.clear();
    this.eqDescStrIds.clear();
    this.eqDescCount = 0;
    this.stmtItems.clear();
    this.stmtAux.clear();

    if (this.scopeResolutionsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.scopeResolutionsPtr).clear();
    } else {
      this.scopeResolutionsPtr = changetype<usize>(createMap64To64());
    }
    if (this.enumLiteralsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.enumLiteralsPtr).clear();
    } else {
      this.enumLiteralsPtr = changetype<usize>(createMap64To64());
    }
    if (this.scopeConstRealsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.scopeConstRealsPtr).clear();
    } else {
      this.scopeConstRealsPtr = changetype<usize>(createMap64To64());
    }
    if (this.callArgsLocsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.callArgsLocsPtr).clear();
    } else {
      this.callArgsLocsPtr = changetype<usize>(createMap64To64());
    }
    if (getClassByPtrCachePtr() != 0) changetype<UnmanagedMap64To64>(getClassByPtrCachePtr()).clear();
    if (getEnclosingClassCachePtr() != 0) changetype<UnmanagedMap64To64>(getEnclosingClassCachePtr()).clear();
    if (getClassDefByNameCachePtr() != 0) changetype<UnmanagedMap64To64>(getClassDefByNameCachePtr()).clear();
    this.derivedClassLocStackLo.clear();
    this.derivedClassLocStackHi.clear();

    this.isOmcCompatibility = false;
    this.savedModEnvPoolIdx = ModificationEnvironment.poolIdx;
    this.isDestroyed = false;
    setOmcNewInst(false);
    setUseLocalDirection(false);

    this.ocBranchA.length = 0;
    this.ocBranchB.length = 0;
    this.ocBranchCount = 0;
    this.ocRoots.length = 0;
    this.ocRootCount = 0;
    this.ocPotentialRoots.length = 0;
    this.ocPotentialRootPrios.length = 0;
    this.ocPotentialRootCount = 0;
    this.ocQueriedRoots.length = 0;
    this.ocQueriedRootCount = 0;
    this.brokenOcConnU.length = 0;
    this.brokenOcConnV.length = 0;
    this.brokenOcConnCount = 0;
    if (this.componentTypesPtr != 0) {
      this.componentTypes.clear();
    } else {
      this.componentTypesPtr = changetype<usize>(createMap64(64));
    }
    if (this.selectedRootsPtr != 0) {
      this.selectedRoots.clear();
    } else {
      this.selectedRootsPtr = changetype<usize>(createSet64());
    }
    if (this.canonNamesByPtr != 0) {
      this.canonNames.clear();
    } else {
      this.canonNamesByPtr = changetype<usize>(createMap64(64));
    }
    if (this.complexTypeIdsPtr != 0) {
      this.complexTypeIds.clear();
    } else {
      this.complexTypeIdsPtr = changetype<usize>(createSet64());
    }
    if (this.seenFnIterScanPtr != 0) {
      this.seenFnIterScan.clear();
    } else {
      this.seenFnIterScanPtr = changetype<usize>(createSet64());
    }
    this.autoOuterEqClsLo.length = 0;
    this.autoOuterEqClsHi.length = 0;
    this.autoOuterEqPrefixes.length = 0;
    this.autoOuterEqCount = 0;
    if (this.explicitZeroArraySetPtr != 0) {
      changetype<UnmanagedSet64>(this.explicitZeroArraySetPtr).clear();
    } else {
      this.explicitZeroArraySetPtr = changetype<usize>(createSet64());
    }
    if (this.deferredFinalSetPtr != 0) {
      changetype<UnmanagedSet64>(this.deferredFinalSetPtr).clear();
    } else {
      this.deferredFinalSetPtr = changetype<usize>(createSet64());
    }
    this.evalConstRootPkgLoc = 0;
    this.evalConstActiveNameId = 0;
    this.evalDimDepth = 0;
    this.inPopulateEnvDepth = 0;
    this.evalConstPkgDepth = 0;
  }

  destroy(): void {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.clearSourceBuffer();
    this.clearScopeResolutions();
    this.clearEnumLiterals();
    if (this.callArgsLocsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.callArgsLocsPtr).clear();
    }
    if (this.arrayNameIndexPtr != 0) {
      changetype<UnmanagedMap64>(this.arrayNameIndexPtr).clear();
    }
    if (this.disabledSetPtr != 0) {
      changetype<UnmanagedSet64>(this.disabledSetPtr).clear();
    }
    if (this.scopeStackPtr != 0) {
      changetype<ScopeStack>(this.scopeStackPtr).depth = 0;
    }
    if (this.savedModEnvPoolIdx <= ModificationEnvironment.poolIdx) {
      ModificationEnvironment.poolIdx = this.savedModEnvPoolIdx;
    }
    if (ModelicaFlattener.poolBuf == 0) {
      ModelicaFlattener.poolBuf = atomicChunkAlloc(8 * sizeof<usize>());
    }
    if (ModelicaFlattener.poolDepth < 8) {
      store<usize>(ModelicaFlattener.poolBuf + (ModelicaFlattener.poolDepth * sizeof<usize>()), changetype<usize>(this));
      ModelicaFlattener.poolDepth++;
    }
  }

  allocSourceBuffer(totalBytes: u32, encoding: u32): u32 {
    if (totalBytes == 0) {
      this.sourceBufPtr = 0;
      this.sourceBufLen = 0;
      this.sourceBufEncoding = 0xffffffff;
      return 0;
    }
    if (getMultiFileBufCap() < totalBytes) {
      let oldPtr = getMultiFileBufPtr();
      let newCap: u32 = getMultiFileBufCap() == 0 ? 65536 : getMultiFileBufCap();
      while (newCap < totalBytes) newCap <<= 1;
      setMultiFileBufPtr(atomicChunkAlloc(newCap));
      if (oldPtr != 0) atomicChunkFree(oldPtr);
      setMultiFileBufCap(newCap);
    }
    this.sourceBufPtr = getMultiFileBufPtr();
    this.sourceBufLen = totalBytes;
    this.sourceBufEncoding = encoding;
    return this.sourceBufPtr as u32;
  }

  clearSourceBuffer(): void {
    this.sourceBufPtr = 0;
    this.sourceBufLen = 0;
    this.sourceBufEncoding = 0xffffffff;
    setActiveSourceBufPtr(0);
    setActiveSourceEncoding(0xffffffff);
  }

  registerScopeResolution(scopeClassNodePtr: u32, nameId: u32, targetClassNodePtr: u32, targetOffset: u32): void {
    if (this.scopeResolutionsPtr == 0 || nameId == 0 || targetClassNodePtr == 0) return;
    let map = changetype<UnmanagedMap64To64>(this.scopeResolutionsPtr);
    let key: u64 = ((scopeClassNodePtr as u64) << 32) | (nameId as u64);
    let val: u64 = targetOffset != 0 ? locMake(targetClassNodePtr, targetOffset) : (targetClassNodePtr as u64);
    map.set(key, val);
  }

  clearScopeResolutions(): void {
    if (this.scopeResolutionsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.scopeResolutionsPtr).clear();
    }
  }

  registerEnumLiteral(nameId: u32, ordinal: u32, fullPathId: u32): void {
    if (this.enumLiteralsPtr == 0 || nameId == 0) return;
    let map = changetype<UnmanagedMap64To64>(this.enumLiteralsPtr);
    let val: u64 = ((ordinal as u64) << 32) | (fullPathId as u64);
    map.set(nameId as u64, val);
  }

  clearEnumLiterals(): void {
    if (this.enumLiteralsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.enumLiteralsPtr).clear();
    }
  }

  lookupEnumLiteral(nameId: u32): u64 {
    if (this.enumLiteralsPtr == 0 || nameId == 0) return 0;
    let map = changetype<UnmanagedMap64To64>(this.enumLiteralsPtr);
    if (map.has(nameId as u64)) {
      return map.get(nameId as u64);
    }
    return 0;
  }

  registerScopeConstReal(scopeClassNodePtr: u32, nameId: u32, val: f64): void {
    if (this.scopeConstRealsPtr == 0 || nameId == 0) return;
    let map = changetype<UnmanagedMap64To64>(this.scopeConstRealsPtr);
    let key: u64 = ((scopeClassNodePtr as u64) << 32) | (nameId as u64);
    map.set(key, reinterpret<u64>(val));
  }

  clearScopeConstReals(): void {
    if (this.scopeConstRealsPtr != 0) {
      changetype<UnmanagedMap64To64>(this.scopeConstRealsPtr).clear();
    }
  }

  lookupScopeConstReal(scopeClassLoc: u64, nameId: u32): bool {
    if (this.scopeConstRealsPtr == 0 || nameId == 0) return false;
    let map = changetype<UnmanagedMap64To64>(this.scopeConstRealsPtr);
    let scopePtr = locPtr(scopeClassLoc);
    if (scopePtr != 0) {
      let key: u64 = ((scopePtr as u64) << 32) | (nameId as u64);
      if (map.has(key)) {
        this.scalarOutVal = reinterpret<f64>(map.get(key));
        return true;
      }
    }
    if (map.has(nameId as u64)) {
      this.scalarOutVal = reinterpret<f64>(map.get(nameId as u64));
      return true;
    }
    return false;
  }

  resolveScopeClass(scopeClassLoc: u64, nameId: u32): u64 {
    if (this.scopeResolutionsPtr == 0 || nameId == 0) return 0;
    let map = changetype<UnmanagedMap64To64>(this.scopeResolutionsPtr);
    let scopePtr = locPtr(scopeClassLoc);
    let targetLoc: u64 = 0;
    if (scopePtr != 0) {
      let key: u64 = ((scopePtr as u64) << 32) | (nameId as u64);
      if (map.has(key)) {
        targetLoc = map.get(key);
      }
    }
    if (targetLoc == 0 && map.has(nameId as u64)) {
      targetLoc = map.get(nameId as u64);
    }
    if (targetLoc != 0) {
      if (locOffset(targetLoc) != 0) return targetLoc;
      let targetPtr = locPtr(targetLoc);
      if (!locIsNull(this.rootProgramLoc)) {
        let found = findClassByPtr(this.rootProgramLoc, targetPtr);
        if (!locIsNull(found)) return found;
      }
      return locMakeRoot(targetPtr);
    }
    return 0;
  }

  findClassLoc(scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool): u64 {
    if (targetNameId != 0 && pool.getLength(targetNameId) > 1 && pool.charBuffer.get(pool.getOffset(targetNameId)) == 46) {
      let strippedId = pool.internChunk(pool.getOffset(targetNameId) + 1, pool.getLength(targetNameId) - 1);
      let dotScopeHit = this.resolveScopeClass(scopeLoc, targetNameId);
      if (!locIsNull(dotScopeHit)) return dotScopeHit;
      let strippedScopeHit = this.resolveScopeClass(scopeLoc, strippedId);
      if (!locIsNull(strippedScopeHit)) return strippedScopeHit;
      if (!locIsNull(this.rootProgramLoc)) {
        let topHit = findClassDefinitionLoc(this.rootProgramLoc, strippedId, pool);
        if (!locIsNull(topHit)) return topHit;
        return this.findClassLoc(this.rootProgramLoc, strippedId, pool);
      }
      targetNameId = strippedId;
    }
    if (this.scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(this.scopeStackPtr);
      let redeclId = ss.lookupRedeclare(targetNameId);
      if (redeclId == 0) redeclId = ss.lookupRedeclarePath(pool, targetNameId);
      if (redeclId != 0 && redeclId != targetNameId) {
        targetNameId = redeclId;
      }
    }
    let resolved = this.resolveScopeClass(scopeLoc, targetNameId);
    if (!locIsNull(resolved)) return resolved;
    if (pool.hasDot(targetNameId)) {
      let pkgId = pool.getParentPrefix(targetNameId);
      let childNameId = getPathLastPart(pool, targetNameId);
      let pkgLoc = this.findClassLoc(scopeLoc, pkgId, pool);
      if (locIsNull(pkgLoc) && !locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
        pkgLoc = this.findClassLoc(this.rootProgramLoc, pkgId, pool);
      }
      if (locIsNull(pkgLoc)) {
        pkgLoc = this.resolveComponentTypeClassLoc(scopeLoc, pkgId, pool, 4);
      }
      if (!locIsNull(pkgLoc)) {
        let pComp = findCompositionLoc(pkgLoc);
        if (!locIsNull(pComp)) {
          let directChild = findDirectNestedClassByName(pComp, childNameId, 0, pool, 24);
          if (!locIsNull(directChild)) return directChild;
        }
        let childLoc = this.findClassLoc(pkgLoc, childNameId, pool);
        if (!locIsNull(childLoc)) return childLoc;
        childLoc = this.findClassInExtends(pkgLoc, childNameId, pool, pkgLoc, 6);
        if (!locIsNull(childLoc)) return childLoc;
      }
    }
    if (pool.hasDot(targetNameId) && !locIsNull(this.rootProgramLoc)) {
      let cur = scopeLoc;
      for (let hop: i32 = 0; hop < 16 && !locIsNull(cur); hop++) {
        let canon = this.getCanonicalClassName(cur, pool);
        if (canon == targetNameId) return cur;
        if (canon != 0) {
          let tailId = stripPathPrefix(pool, targetNameId, canon);
          if (tailId != 0) {
            let foundTail = this.findClassLoc(cur, tailId, pool);
            if (!locIsNull(foundTail)) return foundTail;
          }
        }
        cur = findEnclosingClassDefinitionLoc(this.rootProgramLoc, cur);
      }
      if (locType(this.rootProgramLoc) == SyntaxType.STORED_DEFINITION) {
        let wId = extractStoredDefWithinPrefix(this.rootProgramLoc, pool);
        if (wId != 0) {
          let tailId = stripPathPrefix(pool, targetNameId, wId);
          if (tailId != 0) {
            let curSearch = this.rootProgramLoc;
            let rem = tailId;
            while (rem != 0 && !locIsNull(curSearch)) {
              if (pool.hasDot(rem)) {
                let dotIdx = findDotInStringPool(pool, rem);
                if (dotIdx <= 0) { curSearch = 0; break; }
                let remOff = pool.stringOffsets.get(rem);
                let remLen = pool.stringLengths.get(rem);
                let head = internPoolSlice(pool, remOff, dotIdx as u32);
                let nextRem = internPoolSlice(pool, remOff + (dotIdx as u32) + 1, remLen - (dotIdx as u32) - 1);
                curSearch = findDirectNestedClassByName(curSearch, head, 0, pool, 16);
                rem = nextRem;
              } else {
                curSearch = findDirectNestedClassByName(curSearch, rem, 0, pool, 16);
                rem = 0;
              }
            }
            if (!locIsNull(curSearch) && rem == 0) return curSearch;
          }
        }
      } else {
        let sdCh = locFirstChild(this.rootProgramLoc);
        while (!locIsNull(sdCh)) {
          if (locType(sdCh) == SyntaxType.STORED_DEFINITION) {
            let wId = extractStoredDefWithinPrefix(sdCh, pool);
            if (wId != 0) {
              let tailId = stripPathPrefix(pool, targetNameId, wId);
              if (tailId != 0) {
                let curSearch = sdCh;
                let rem = tailId;
                while (rem != 0 && !locIsNull(curSearch)) {
                  if (pool.hasDot(rem)) {
                    let dotIdx = findDotInStringPool(pool, rem);
                    if (dotIdx <= 0) { curSearch = 0; break; }
                    let remOff = pool.stringOffsets.get(rem);
                    let remLen = pool.stringLengths.get(rem);
                    let head = internPoolSlice(pool, remOff, dotIdx as u32);
                    let nextRem = internPoolSlice(pool, remOff + (dotIdx as u32) + 1, remLen - (dotIdx as u32) - 1);
                    curSearch = findDirectNestedClassByName(curSearch, head, 0, pool, 16);
                    rem = nextRem;
                  } else {
                    curSearch = findDirectNestedClassByName(curSearch, rem, 0, pool, 16);
                    rem = 0;
                  }
                }
                if (!locIsNull(curSearch) && rem == 0) return curSearch;
              }
            }
          }
          sdCh = locNextSibling(sdCh);
        }
      }
    }
    if (!locIsNull(scopeLoc)) {
      resolved = findClassDefinitionLoc(scopeLoc, targetNameId, pool);
      if (!locIsNull(resolved)) return resolved;
    }
    if (!locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
      resolved = findClassDefinitionLoc(this.rootProgramLoc, targetNameId, pool);
      if (!locIsNull(resolved)) return resolved;
    }
    return 0;
  }

  private matchImportClauseAlias(nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 12): u32 {
    if (locIsNull(nodeLoc) || depth <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    let prev: u64 = 0;
    let sawEq = false;
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (locMatches(ch, "=")) {
          sawEq = true;
          if (!locIsNull(prev) && locIntern(pool, prev) == aliasId) {
            let targetLoc = locNextNonEmptySibling(ch);
            if (!locIsNull(targetLoc)) return locIntern(pool, targetLoc);
          }
          return 0;
        }
        let ct = locType(ch);
        if (ct != SyntaxType.NAME && locChildCount(ch) > 0) {
          let nested = this.matchImportClauseAlias(ch, aliasId, pool, depth - 1);
          if (nested != 0) return nested;
        }
        prev = ch;
      }
      ch = locNextSibling(ch);
    }
    if (
      !sawEq &&
      depth == 12 &&
      locIsNull(locFindMatchingDescendant(nodeLoc, "=")) &&
      locIsNull(locFindMatchingDescendant(nodeLoc, "{"))
    ) {
      let nameLoc = locFindDescendant(nodeLoc, SyntaxType.NAME);
      if (!locIsNull(nameLoc)) {
        let targetId = locIntern(pool, nameLoc);
        if (targetId != 0 && (targetId == aliasId || getPathLastPart(pool, targetId) == aliasId)) {
          return targetId;
        }
      }
    }
    return 0;
  }

  private findImportAliasInClass(nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
    if (locIsNull(nodeLoc) || maxDepth <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.IMPORT_CLAUSE) {
        let found = this.matchImportClauseAlias(ch, aliasId, pool, 12);
        if (found != 0) return found;
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1 &&
        t != SyntaxType.EXTERNAL_FUNCTION_CALL
      ) {
        let found = this.findImportAliasInClass(ch, aliasId, pool, maxDepth - 1);
        if (found != 0) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  private resolveImportInEnclosing(
    nodeLoc: u64,
    targetPtr: u32,
    targetStart: u32,
    targetEnd: u32,
    aliasId: u32,
    pool: ArenaStringPool,
    depth: i32 = 120,
  ): u32 {
    if (locIsNull(nodeLoc) || depth <= 0) return 0;
    if (locPtr(nodeLoc) == targetPtr) {
      return this.findImportAliasInClass(nodeLoc, aliasId, pool, 120);
    }
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let s = locOffset(ch);
      let e = s + locLen(ch);
      if (s <= targetStart && targetEnd <= e) {
        let inner = this.resolveImportInEnclosing(ch, targetPtr, targetStart, targetEnd, aliasId, pool, depth - 1);
        if (inner != 0) return inner;
        if (locType(nodeLoc) == SyntaxType.CLASS_DEFINITION) {
          return this.findImportAliasInClass(nodeLoc, aliasId, pool, 120);
        }
        return 0;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  resolveImportAlias(scopeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 8): u32 {
    if (aliasId == 0 || locIsNull(scopeLoc)) return 0;
    let direct = this.findImportAliasInClass(scopeLoc, aliasId, pool, 120);
    if (direct != 0) return direct;
    if (!locIsNull(this.rootProgramLoc)) {
      let tStart = locOffset(scopeLoc);
      let tEnd = tStart + locLen(scopeLoc);
      let rStart = locOffset(this.rootProgramLoc);
      let rEnd = rStart + locLen(this.rootProgramLoc);
      if (rStart <= tStart && tEnd <= rEnd) {
        let enc = this.resolveImportInEnclosing(
          this.rootProgramLoc,
          locPtr(scopeLoc),
          tStart,
          tEnd,
          aliasId,
          pool,
          120,
        );
        if (enc != 0) return enc;
      }
    }
    if (depth > 0 && pool.hasDot(aliasId)) {
      let dotIdx = findDotInStringPool(pool, aliasId);
      if (dotIdx > 0) {
        let len = pool.stringLengths.get(aliasId);
        let off = pool.stringOffsets.get(aliasId);
        let headId = internPoolSlice(pool, off, dotIdx as u32);
        let tailId = internPoolSlice(pool, off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
        let headTarget = this.resolveImportAlias(scopeLoc, headId, pool, depth - 1);
        if (headTarget != 0 && headTarget != headId && tailId != 0) {
          return pool.concatIds(headTarget, tailId);
        }
      }
    }
    return 0;
  }

  private buildCanonicalClassName(
    nodeLoc: u64,
    targetPtr: u32,
    targetStart: u32,
    targetEnd: u32,
    pool: ArenaStringPool,
    prefixId: u32,
    depth: i32 = 40,
  ): u32 {
    if (locIsNull(nodeLoc) || depth <= 0) return 0;
    let nextPrefix = prefixId;
    if (locType(nodeLoc) == SyntaxType.STORED_DEFINITION && prefixId == 0) {
      let wId = extractStoredDefWithinPrefix(nodeLoc, pool);
      if (wId != 0) nextPrefix = wId;
    }
    if (locType(nodeLoc) == SyntaxType.CLASS_DEFINITION) {
      let nameId = getClassNameIdLoc(pool, nodeLoc);
      if (nameId != 0) {
        nextPrefix = prefixId != 0 ? pool.concatIds(prefixId, nameId) : nameId;
      }
    }
    if (locPtr(nodeLoc) == targetPtr) {
      return nextPrefix;
    }
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let s = locOffset(ch);
      let e = s + locLen(ch);
      if (s <= targetStart && targetEnd <= e) {
        return this.buildCanonicalClassName(ch, targetPtr, targetStart, targetEnd, pool, nextPrefix, depth - 1);
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  getCanonicalClassName(classLoc: u64, pool: ArenaStringPool): u32 {
    if (locIsNull(classLoc)) return 0;
    if (!locIsNull(this.rootProgramLoc)) {
      let tStart = locOffset(classLoc);
      let tEnd = tStart + locLen(classLoc);
      let rStart = locOffset(this.rootProgramLoc);
      let rEnd = rStart + locLen(this.rootProgramLoc);
      if (rStart <= tStart && tEnd <= rEnd) {
        let localCanon = this.buildCanonicalClassName(
          this.rootProgramLoc,
          locPtr(classLoc),
          tStart,
          tEnd,
          pool,
          0,
          40,
        );
        if (localCanon != 0) return localCanon;
      }
    }
    let ptrKey = locPtr(classLoc);
    if (this.canonNamesByPtr != 0 && ptrKey != 0 && this.canonNames.has(ptrKey)) {
      return this.canonNames.get(ptrKey) as u32;
    }
    return 0;
  }

  private findComponentTypeIdInClass(nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
    if (locIsNull(nodeLoc) || maxDepth <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
        while (!locIsNull(decl)) {
          let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
          if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
          if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
            let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
            if (!locIsNull(ts)) return locIntern(pool, ts);
          }
          decl = locNextSibling(decl);
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.EXTERNAL_FUNCTION_CALL
      ) {
        let found = this.findComponentTypeIdInClass(ch, compNameId, pool, maxDepth - 1);
        if (found != 0) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  private resolveTypeClassLocInDeclScope(declScopeLoc: u64, typeNameId: u32, pool: ArenaStringPool): u64 {
    if (typeNameId == 0) return 0;
    if (!locIsNull(declScopeLoc)) {
      let res = this.findClassLoc(declScopeLoc, typeNameId, pool);
      if (!locIsNull(res)) return res;
      let canonId = this.getCanonicalClassName(declScopeLoc, pool);
      let curId = canonId;
      for (let hop: i32 = 0; hop < 12 && curId != 0; hop++) {
        let pkgClsLoc = this.findClassLoc(this.rootProgramLoc, curId, pool);
        if (!locIsNull(pkgClsLoc) && pkgClsLoc != declScopeLoc) {
          res = this.findClassLoc(pkgClsLoc, typeNameId, pool);
          if (!locIsNull(res)) return res;
        }
        let candId = pool.concatIds(curId, typeNameId);
        res = this.findClassLoc(this.rootProgramLoc, candId, pool);
        if (!locIsNull(res)) return res;
        let lastDot = findLastDotInStringPool(pool, curId);
        if (lastDot <= 0) break;
        let off = pool.stringOffsets.get(curId);
        curId = internPoolSlice(pool, off, lastDot as u32);
      }
    }
    if (!locIsNull(this.rootProgramLoc) && declScopeLoc != this.rootProgramLoc) {
      return this.findClassLoc(this.rootProgramLoc, typeNameId, pool);
    }
    return 0;
  }

  private unwrapShortClassLoc(clsLoc: u64, pool: ArenaStringPool): u64 {
    let cur = clsLoc;
    for (let depth: i32 = 0; depth < 6 && !locIsNull(cur); depth++) {
      let shortSpec = this.findShortClassSpecifier(cur);
      if (locIsNull(shortSpec)) break;
      let baseTs = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseTs)) baseTs = locFindDescendant(shortSpec, SyntaxType.NAME);
      if (locIsNull(baseTs)) break;
      let baseId = locIntern(pool, baseTs);
      let next = this.resolveTypeClassLocInDeclScope(cur, baseId, pool);
      if (locIsNull(next) || next == cur) break;
      cur = next;
    }
    return cur;
  }

  private findComponentClassInExtendsNode(
    nodeLoc: u64,
    compNameId: u32,
    pool: ArenaStringPool,
    declScopeLoc: u64,
    maxExtendsDepth: i32,
  ): u64 {
    if (locIsNull(nodeLoc) || maxExtendsDepth <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.resolveTypeClassLocInDeclScope(declScopeLoc, baseNameId, pool);
          if (!locIsNull(baseClassLoc) && baseClassLoc != declScopeLoc) {
            baseClassLoc = this.unwrapShortClassLoc(baseClassLoc, pool);
            let found = this.resolveMemberOwnerClassLoc(baseClassLoc, compNameId, pool, maxExtendsDepth - 1);
            if (!locIsNull(found)) return found;
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1
      ) {
        let found = this.findComponentClassInExtendsNode(ch, compNameId, pool, declScopeLoc, maxExtendsDepth);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  private resolveMemberOwnerClassLoc(
    scopeLoc: u64,
    compNameId: u32,
    pool: ArenaStringPool,
    maxExtendsDepth: i32 = 8,
  ): u64 {
    if (locIsNull(scopeLoc) || compNameId == 0) return 0;
    let tsId = this.findComponentTypeIdInClass(scopeLoc, compNameId, pool);
    if (tsId != 0) {
      let cls = this.resolveTypeClassLocInDeclScope(scopeLoc, tsId, pool);
      if (!locIsNull(cls)) return this.unwrapShortClassLoc(cls, pool);
      return 0;
    }
    if (maxExtendsDepth > 0) {
      return this.findComponentClassInExtendsNode(scopeLoc, compNameId, pool, scopeLoc, maxExtendsDepth);
    }
    return 0;
  }

  private findLeafComplexInExtendsNode(
    nodeLoc: u64,
    compNameId: u32,
    pool: ArenaStringPool,
    declScopeLoc: u64,
    maxExtendsDepth: i32,
  ): u32 {
    if (locIsNull(nodeLoc) || maxExtendsDepth <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.resolveTypeClassLocInDeclScope(declScopeLoc, baseNameId, pool);
          if (!locIsNull(baseClassLoc) && baseClassLoc != declScopeLoc) {
            baseClassLoc = this.unwrapShortClassLoc(baseClassLoc, pool);
            let found = this.resolveLeafComplexTypeId(baseClassLoc, compNameId, pool, maxExtendsDepth - 1);
            if (found != 0) return found;
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1
      ) {
        let found = this.findLeafComplexInExtendsNode(ch, compNameId, pool, declScopeLoc, maxExtendsDepth);
        if (found != 0) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  private resolveLeafComplexTypeId(
    scopeLoc: u64,
    leafNameId: u32,
    pool: ArenaStringPool,
    maxExtendsDepth: i32 = 8,
  ): u32 {
    if (locIsNull(scopeLoc) || leafNameId == 0) return 0;
    let leafTsId = this.findComponentTypeIdInClass(scopeLoc, leafNameId, pool);
    if (leafTsId != 0) {
      let leafClsLoc = this.resolveTypeClassLocInDeclScope(scopeLoc, leafTsId, pool);
      if (!locIsNull(leafClsLoc)) {
        let canonId = this.getCanonicalClassName(leafClsLoc, pool);
        if (canonId != 0 && this.isComplexTypeId(canonId)) return canonId;
        let unwrapped = this.unwrapShortClassLoc(leafClsLoc, pool);
        if (unwrapped != 0 && unwrapped != leafClsLoc) {
          let uCanon = this.getCanonicalClassName(unwrapped, pool);
          if (uCanon != 0 && (this.isComplexTypeId(uCanon) || uCanon == internStaticString(pool, "Complex"))) {
            return canonId != 0 ? canonId : uCanon;
          }
        }
      }
      if (this.isComplexTypeId(leafTsId)) return leafTsId;
      return 0;
    }
    if (maxExtendsDepth > 0) {
      return this.findLeafComplexInExtendsNode(scopeLoc, leafNameId, pool, scopeLoc, maxExtendsDepth);
    }
    return 0;
  }

  resolveDottedComplexTypeId(
    scopeLoc: u64,
    compPathId: u32,
    pool: ArenaStringPool,
    maxDepth: i32 = 12,
  ): u32 {
    if (maxDepth <= 0 || locIsNull(scopeLoc) || compPathId == 0 || compPathId >= pool.stringCount) return 0;
    let len = pool.stringLengths.get(compPathId);
    let off = pool.stringOffsets.get(compPathId);
    let bracketDepth: i32 = 0;
    let dotIdx: i32 = -1;
    for (let i: u32 = 0; i < len; i++) {
      let c = pool.charBuffer.get(off + i);
      if (c == 91) bracketDepth++;
      else if (c == 93 && bracketDepth > 0) bracketDepth--;
      else if (c == 46 && bracketDepth == 0) {
        dotIdx = i as i32;
        break;
      }
    }
    if (dotIdx > 0) {
      let segId = internPoolSlice(pool, off, dotIdx as u32);
      let restId = internPoolSlice(pool, off + (dotIdx as u32) + 1, len - (dotIdx as u32) - 1);
      let cleanSegId = stripTrailingSubscriptsId(pool, segId);
      if (cleanSegId == 0 || restId == 0) return 0;
      let segClsLoc = this.resolveMemberOwnerClassLoc(scopeLoc, cleanSegId, pool);
      if (locIsNull(segClsLoc)) return 0;
      return this.resolveDottedComplexTypeId(segClsLoc, restId, pool, maxDepth - 1);
    }
    let cleanLeafId = stripTrailingSubscriptsId(pool, compPathId);
    if (cleanLeafId == 0) return 0;
    return this.resolveLeafComplexTypeId(scopeLoc, cleanLeafId, pool);
  }

  private resolveComponentTypeClassLoc(scopeLoc: u64, compPathId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
    if (maxDepth <= 0 || compPathId == 0) return 0;
    if (this.componentTypesPtr != 0 && this.componentTypes.has(compPathId)) {
      let typeId = this.componentTypes.get(compPathId) as u32;
      if (typeId != 0) {
        let cls = this.findClassLoc(scopeLoc, typeId, pool);
        if (locIsNull(cls) && !locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
          cls = this.findClassLoc(this.rootProgramLoc, typeId, pool);
        }
        if (!locIsNull(cls)) return cls;
      }
    }
    if (pool.hasDot(compPathId)) {
      let parentCompId = pool.getParentPrefix(compPathId);
      let memberNameId = getPathLastPart(pool, compPathId);
      let parentCls = this.resolveComponentTypeClassLoc(scopeLoc, parentCompId, pool, maxDepth - 1);
      if (!locIsNull(parentCls)) {
        return this.resolveComponentTypeClassLoc(parentCls, memberNameId, pool, maxDepth - 1);
      }
      return 0;
    }
    if (!locIsNull(scopeLoc)) {
      let typeId = this.findComponentTypeIdInClass(scopeLoc, compPathId, pool);
      if (typeId != 0) {
        let cls = this.findClassLoc(scopeLoc, typeId, pool);
        if (locIsNull(cls) && !locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
          cls = this.findClassLoc(this.rootProgramLoc, typeId, pool);
        }
        if (!locIsNull(cls)) return cls;
      }
    }
    return 0;
  }

  registerCallArgsLoc(callExprId: u32, callArgsLoc: u64): void {
    if (this.callArgsLocsPtr == 0 || callExprId == 0xffffffff || locIsNull(callArgsLoc)) return;
    changetype<UnmanagedMap64To64>(this.callArgsLocsPtr).set(callExprId as u64, callArgsLoc);
  }

  getCallArgsLoc(callExprId: u32): u64 {
    if (this.callArgsLocsPtr == 0 || callExprId == 0xffffffff) return 0;
    let map = changetype<UnmanagedMap64To64>(this.callArgsLocsPtr);
    return map.has(callExprId as u64) ? map.get(callExprId as u64) : 0;
  }

  findClassInExtends(parentLoc: u64, targetNameId: u32, pool: ArenaStringPool, scopeLoc: u64, maxExtendsDepth: i32): u64 {
    if (locIsNull(parentLoc) || maxExtendsDepth <= 0) return 0;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(scopeLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc) && !locIsNull(this.rootProgramLoc)) {
            baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc) && baseClassLoc != scopeLoc) {
            let found = this.findClassLocRaw(baseClassLoc, targetNameId, pool, maxExtendsDepth - 1);
            if (!locIsNull(found)) return found;
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1
      ) {
        let found = this.findClassInExtends(ch, targetNameId, pool, scopeLoc, maxExtendsDepth - 1);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  findClassLocRaw(scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u64 {
    if (targetNameId == 0) return 0;
    let resolved = this.resolveScopeClass(scopeLoc, targetNameId);
    if (!locIsNull(resolved)) return resolved;
    if (pool.hasDot(targetNameId)) {
      let pkgId = pool.getParentPrefix(targetNameId);
      let childNameId = getPathLastPart(pool, targetNameId);
      let pkgLoc = this.findClassLocRaw(scopeLoc, pkgId, pool, maxExtendsDepth);
      if (locIsNull(pkgLoc) && !locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
        pkgLoc = this.findClassLocRaw(this.rootProgramLoc, pkgId, pool, maxExtendsDepth);
      }
      if (!locIsNull(pkgLoc)) {
        let childLoc = this.findClassLocRaw(pkgLoc, childNameId, pool, maxExtendsDepth);
        if (!locIsNull(childLoc)) return childLoc;
      }
    }
    if (!locIsNull(scopeLoc)) {
      resolved = findClassDefinitionLoc(scopeLoc, targetNameId, pool);
      if (!locIsNull(resolved)) return resolved;
      if (maxExtendsDepth > 0) {
        resolved = this.findClassInExtends(scopeLoc, targetNameId, pool, scopeLoc, maxExtendsDepth);
        if (!locIsNull(resolved)) return resolved;
      }
    }
    if (!locIsNull(this.rootProgramLoc) && scopeLoc != this.rootProgramLoc) {
      resolved = findClassDefinitionLoc(this.rootProgramLoc, targetNameId, pool);
      if (!locIsNull(resolved)) return resolved;
    }
    return 0;
  }

  applyRedeclareShortMods(origTypeNameId: u32, effectiveTypeNameId: u32, subEnvPtr: u32, pool: ArenaStringPool): u32 {
    if (origTypeNameId == 0 || origTypeNameId == effectiveTypeNameId) return subEnvPtr;
    let curNameId = origTypeNameId;
    let searchScope = this.currentClassLoc;
    for (let depth: i32 = 0; depth < 6; depth++) {
      let origClassLoc = this.findClassLocRaw(searchScope, curNameId, pool);
      if (locIsNull(origClassLoc)) break;
      let shortSpec = this.findShortClassSpecifier(origClassLoc);
      if (locIsNull(shortSpec)) break;
      let shortModLoc = findClassModificationLoc(shortSpec);
      if (!locIsNull(shortModLoc)) {
        if (subEnvPtr == 0) {
          subEnvPtr = ModificationEnvironment.create(0);
        }
        populateEnvFromClassModLoc(subEnvPtr, shortModLoc, pool, this.exprVisitor, true);
      }
      let baseNameNode = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(shortSpec, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) break;
      curNameId = locIntern(pool, baseNameNode);
      searchScope = origClassLoc;
    }
    return subEnvPtr;
  }

  registerArrayShape(nameId: u32, d1: u32, d2: u32 = 0, d3: u32 = 0, nDims: u32 = 0, d4: u32 = 0): void {
    if (nameId == 0) return;
    if (nDims == 0) {
      if (d4 > 0) nDims = 4;
      else if (d3 > 0) nDims = 3;
      else if (d2 > 0) nDims = 2;
      else if (d1 > 0) nDims = 1;
      else return;
    }
    if (this.arrayNameIndexPtr != 0) {
      let map = changetype<UnmanagedMap64>(this.arrayNameIndexPtr);
      let existing = map.get(nameId as u64);
      if (existing != 0) {
        let i = existing - 1;
        this.arrayDim1.set(i, d1);
        this.arrayDim2.set(i, d2);
        this.arrayDim3.set(i, d3);
        this.arrayDim4.set(i, d4);
        this.arrayNDims.set(i, nDims);
        return;
      }
      let idx = this.arrayCount++;
      this.arrayNames.set(idx, nameId);
      this.arrayDim1.set(idx, d1);
      this.arrayDim2.set(idx, d2);
      this.arrayDim3.set(idx, d3);
      this.arrayDim4.set(idx, d4);
      this.arrayNDims.set(idx, nDims);
      map.set(nameId as u64, idx + 1);
      return;
    }
    for (let i: u32 = 0; i < this.arrayCount; i++) {
      if (this.arrayNames.get(i) == nameId) {
        this.arrayDim1.set(i, d1);
        this.arrayDim2.set(i, d2);
        this.arrayDim3.set(i, d3);
        this.arrayDim4.set(i, d4);
        this.arrayNDims.set(i, nDims);
        return;
      }
    }
    let idx = this.arrayCount++;
    this.arrayNames.set(idx, nameId);
    this.arrayDim1.set(idx, d1);
    this.arrayDim2.set(idx, d2);
    this.arrayDim3.set(idx, d3);
    this.arrayDim4.set(idx, d4);
    this.arrayNDims.set(idx, nDims);
  }

  hasArrayShape(nameId: u32): boolean {
    if (nameId == 0 || this.arrayCount == 0) return false;
    if (this.arrayNameIndexPtr != 0) {
      return changetype<UnmanagedMap64>(this.arrayNameIndexPtr).get(nameId as u64) != 0;
    }
    for (let i: u32 = 0; i < this.arrayCount; i++) {
      if (this.arrayNames.get(i) == nameId) {
        return true;
      }
    }
    return false;
  }

  getArrayShapeDim(nameId: u32, dim: u32): u32 {
    if (nameId == 0 || this.arrayCount == 0) return 0;
    if (this.arrayNameIndexPtr != 0) {
      let existing = changetype<UnmanagedMap64>(this.arrayNameIndexPtr).get(nameId as u64);
      if (existing == 0) return 0;
      let i = existing - 1;
      let n = this.arrayNDims.get(i);
      if (dim > n) return 0;
      if (dim == 1) return this.arrayDim1.get(i);
      if (dim == 2) return this.arrayDim2.get(i);
      if (dim == 3) return this.arrayDim3.get(i);
      if (dim == 4) return this.arrayDim4.get(i);
      return 0;
    }
    for (let i: u32 = 0; i < this.arrayCount; i++) {
      if (this.arrayNames.get(i) == nameId) {
        let n = this.arrayNDims.get(i);
        if (dim > n) return 0;
        if (dim == 1) return this.arrayDim1.get(i);
        if (dim == 2) return this.arrayDim2.get(i);
        if (dim == 3) return this.arrayDim3.get(i);
        if (dim == 4) return this.arrayDim4.get(i);
        return 0;
      }
    }
    return 0;
  }

  getArrayNDims(nameId: u32): u32 {
    if (nameId == 0 || this.arrayCount == 0) return 0;
    if (this.arrayNameIndexPtr != 0) {
      let existing = changetype<UnmanagedMap64>(this.arrayNameIndexPtr).get(nameId as u64);
      if (existing == 0) return 0;
      return this.arrayNDims.get(existing - 1);
    }
    for (let i: u32 = 0; i < this.arrayCount; i++) {
      if (this.arrayNames.get(i) == nameId) {
        return this.arrayNDims.get(i);
      }
    }
    return 0;
  }

  registerInner(nameHash: u32, varId: u32): void {
    let idx = this.innerCount++;
    this.innerKeys.set(idx, nameHash);
    this.innerVars.set(idx, varId);
  }

  resolveOuter(nameHash: u32): u32 {
    for (let i: i32 = this.innerCount - 1; i >= 0; i--) {
      if (this.innerKeys.get(i) == nameHash) {
        return this.innerVars.get(i);
      }
    }
    return 0xffffffff;
  }

  registerInnerDeclaration(scopePrefixId: u32, compNameId: u32, fullPrefixId: u32): void {
    let idx = this.innerRegCount++;
    this.innerScopePrefixes.set(idx, scopePrefixId);
    this.innerNames.set(idx, compNameId);
    this.innerFullPaths.set(idx, fullPrefixId);
  }

  registerOuterMapping(outerPrefixId: u32, targetInnerPrefixId: u32): void {
    let idx = this.outerMapCount++;
    this.outerPaths.set(idx, outerPrefixId);
    this.targetInnerPaths.set(idx, targetInnerPrefixId);
  }

  registerSimInnerOuter(ownerPrefixId: u32, declFullId: u32, targetInnerPrefixId: u32): void {
    let idx = this.simInnerOuterCount++;
    this.simInnerOuterOwners.set(idx, ownerPrefixId);
    this.simInnerOuterDecls.set(idx, declFullId);
    this.simInnerOuterTargets.set(idx, targetInnerPrefixId);
  }

  removeOuterMapping(outerPrefixId: u32): void {
    for (let i: u32 = 0; i < this.outerMapCount; i++) {
      if (this.outerPaths.get(i) == outerPrefixId) {
        for (let j: u32 = i; j < this.outerMapCount - 1; j++) {
          this.outerPaths.set(j, this.outerPaths.get(j + 1));
          this.targetInnerPaths.set(j, this.targetInnerPaths.get(j + 1));
        }
        this.outerMapCount--;
        return;
      }
    }
  }

  findMatchingInner(pool: ArenaStringPool, currentPrefixId: u32, compNameId: u32): u32 {
    let searchPrefixId = pool.getParentPrefix(currentPrefixId);
    while (true) {
      for (let i: i32 = this.innerRegCount - 1; i >= 0; i--) {
        if (this.innerNames.get(i) == compNameId && this.innerScopePrefixes.get(i) == searchPrefixId) {
          return this.innerFullPaths.get(i);
        }
      }
      if (searchPrefixId == 0) break;
      searchPrefixId = pool.getParentPrefix(searchPrefixId);
    }
    return 0xffffffff;
  }

  resolveOuterToInner(pool: ArenaStringPool, id: u32): u32 {
    if (id == 0 || (this.outerMapCount == 0 && this.simInnerOuterCount == 0)) return id;
    let cur = id;
    if (this.simInnerOuterCount > 0 && this.scopeStackPtr != 0) {
      let curPrefix = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
      for (let i: u32 = 0; i < this.simInnerOuterCount; i++) {
        if (this.simInnerOuterOwners.get(i) != curPrefix) continue;
        let declFull = this.simInnerOuterDecls.get(i);
        let targetIn = this.simInnerOuterTargets.get(i);
        if (declFull == targetIn) continue;
        if (cur == declFull) {
          cur = targetIn;
          break;
        }
        if (pool.hasPrefix(cur, declFull)) {
          let suffix = pool.getSuffixAfterPrefix(cur, declFull);
          cur = targetIn != 0 ? pool.concatIds(targetIn, suffix) : suffix;
          break;
        }
      }
    }
    if (this.outerMapCount == 0) return cur;
    for (let hop: u32 = 0; hop < 8; hop++) {
      let changed = false;
      for (let i: u32 = 0; i < this.outerMapCount; i++) {
        let outPfx = this.outerPaths.get(i);
        let inPfx = this.targetInnerPaths.get(i);
        if (outPfx == inPfx) continue;
        if (cur == outPfx) {
          cur = inPfx;
          changed = true;
          break;
        }
        if (pool.hasPrefix(cur, outPfx)) {
          let suffix = pool.getSuffixAfterPrefix(cur, outPfx);
          cur = inPfx != 0 ? pool.concatIds(inPfx, suffix) : suffix;
          changed = true;
          break;
        }
      }
      if (!changed) break;
    }
    return cur;
  }

  markComponentDisabled(nameId: u32): void {
    if (nameId == 0) return;
    let idx = this.disabledCount++;
    this.disabledNames.set(idx, nameId);
    if (this.disabledSetPtr != 0) {
      changetype<UnmanagedSet64>(this.disabledSetPtr).add(nameId as u64);
    }
  }

  isComponentDisabled(nameId: u32, pool: ArenaStringPool): boolean {
    if (this.disabledCount == 0 || nameId == 0) return false;
    if (this.disabledSetPtr != 0 && changetype<UnmanagedSet64>(this.disabledSetPtr).has(nameId as u64)) {
      return true;
    }
    for (let i: u32 = 0; i < this.disabledCount; i++) {
      let disId = this.disabledNames.get(i);
      if (nameId == disId) return true;
      let len = pool.stringLengths.get(nameId);
      let prefLen = pool.stringLengths.get(disId);
      if (len > prefLen) {
        let off = pool.stringOffsets.get(nameId);
        let prefOff = pool.stringOffsets.get(disId);
        let match = true;
        for (let j: u32 = 0; j < prefLen; j++) {
          if (pool.charBuffer.get(off + j) != pool.charBuffer.get(prefOff + j)) {
            match = false;
            break;
          }
        }
        if (match) {
          let nextChar = pool.charBuffer.get(off + prefLen);
          if (nextChar == 46 || nextChar == 91) return true; // '.' or '['
        }
      }
    }
    return false;
  }

  markArrayExplicitZero(nameId: u32): void {
    if (nameId == 0 || this.explicitZeroArraySetPtr == 0) return;
    changetype<UnmanagedSet64>(this.explicitZeroArraySetPtr).add(nameId as u64);
  }

  isArrayExplicitZero(nameId: u32): boolean {
    if (nameId == 0 || this.explicitZeroArraySetPtr == 0) return false;
    let set = changetype<UnmanagedSet64>(this.explicitZeroArraySetPtr);
    if (set.has(nameId as u64)) return true;
    let pool = this.dae.getStringPool();
    let cur = nameId;
    while (pool.hasDot(cur)) {
      cur = pool.getParentPrefix(cur);
      if (cur == 0) break;
      if (set.has(cur as u64)) return true;
    }
    return false;
  }

  markDeferredFinal(nameId: u32): void {
    if (nameId == 0 || this.deferredFinalSetPtr == 0) return;
    changetype<UnmanagedSet64>(this.deferredFinalSetPtr).add(nameId as u64);
  }

  registerAutoOuterEq(clsLoc: u64, prefixId: u32): void {
    if (locIsNull(clsLoc) || prefixId == 0) return;
    for (let i: u32 = 0; i < this.autoOuterEqCount; i++) {
      if (this.autoOuterEqPrefixes.get(i) == prefixId) return;
    }
    let idx = this.autoOuterEqCount++;
    this.autoOuterEqClsLo.set(idx, (clsLoc & 0xffffffff) as u32);
    this.autoOuterEqClsHi.set(idx, (clsLoc >> 32) as u32);
    this.autoOuterEqPrefixes.set(idx, prefixId);
  }

  findParamOrConstDeclInClass(classLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 {
    if (locIsNull(classLoc) || compNameId == 0 || maxDepth <= 0) return 0;
    let ch = locFirstChild(classLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        if (this.isComponentClauseParamOrConst(ch)) {
          let decl = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
          while (!locIsNull(decl)) {
            if (locType(decl) == SyntaxType.COMPONENT_DECLARATION) {
              let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
              if (!locIsNull(idLoc) && locIntern(pool, idLoc) == compNameId) {
                return decl;
              }
            }
            decl = locNextSibling(decl);
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        let found = this.findParamOrConstDeclInClass(ch, compNameId, pool, maxDepth - 1);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  evalConditionLoc(condLoc: u64): i32 {
    if (locIsNull(condLoc)) return 1;
    let exprLoc = locFindDescendant(condLoc, SyntaxType.EXPRESSION);
    if (locIsNull(exprLoc)) {
      let ch = locFirstChild(condLoc);
      while (!locIsNull(ch)) {
        if (!locMatches(ch, "if") && locLen(ch) > 0) {
          exprLoc = ch;
          break;
        }
        ch = locNextSibling(ch);
      }
    }
    if (locIsNull(exprLoc)) return 1;
    let exprId = this.exprVisitor.visitLoc(exprLoc);
    if (exprId == 0xffffffff) return -1;
    let c = this.evalCondExpr(exprId, 0, true, false);
    if (c != 2) return c;
    return this.evalBoolExpr(exprId);
  }

  lookupDerivedClassParamBinding(nameId: u32, pool: ArenaStringPool): u32 {
    if (nameId == 0) return 0xffffffff;
    let unprefixedId = nameId;
    if (this.scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(this.scopeStackPtr);
      let pfx = ss.currentPrefixPathId;
      if (pfx != 0 && pool.hasPrefix(nameId, pfx)) {
        unprefixedId = pool.getSuffixAfterPrefix(nameId, pfx);
      }
      if (unprefixedId != nameId) {
        let modVal = ss.lookup(unprefixedId);
        if (modVal != 0xffffffff) return modVal;
      }
    }
    let sLen = this.derivedClassLocStackLo.length;
    for (let i: i32 = (sLen as i32) - 1; i >= 0; i--) {
      let lo = this.derivedClassLocStackLo.get(i as u32);
      let hi = this.derivedClassLocStackHi.get(i as u32);
      let dLoc: u64 = ((hi as u64) << 32) | (lo as u64);
      if (locIsNull(dLoc)) continue;
      let decl = findComponentDeclInClass(dLoc, unprefixedId, pool);
      if (locIsNull(decl)) decl = this.findComponentDeclInClassOrExtends(dLoc, unprefixedId, pool, 4);
      if (!locIsNull(decl)) {
        let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
        let bLoc = findBindingExpressionLoc(modLoc);
        if (!locIsNull(bLoc)) {
          let prevClass = this.currentClassLoc;
          let prevErr = this.hasError;
          let prevCode = this.errorCode;
          let prevS = this.errorStartByte;
          let prevE = this.errorEndByte;
          this.currentClassLoc = dLoc;
          let bExpr = this.exprVisitor.visitLoc(bLoc);
          if (this.hasError && !prevErr) {
            this.hasError = false;
            this.errorCode = prevCode;
            this.errorStartByte = prevS;
            this.errorEndByte = prevE;
          }
          this.currentClassLoc = prevClass;
          if (bExpr != 0xffffffff) return bExpr;
        }
      }
    }
    return 0xffffffff;
  }

  evalNumExpr(exprId: u32, depth: i32 = 0): f64 {
    if (exprId == 0xffffffff || depth > 24) return NaN;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.RealLiteral) return this.dae.getExprRealValue(exprId);
    if (kind == ExprKind.IntLiteral) return this.dae.getExprData1(exprId) as f64;
    if (kind == ExprKind.BoolLiteral) return this.dae.getExprData1(exprId) != 0 ? 1.0 : 0.0;
    if (kind == ExprKind.Unary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let val = this.evalNumExpr(left, depth + 1);
      if (isNaN(val)) return NaN;
      if (op == (UnaryOp.Negate as u16)) return -val;
    }
    if (kind == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let right = this.dae.getExprRight(exprId);
      let v1 = this.evalNumExpr(left, depth + 1);
      let v2 = this.evalNumExpr(right, depth + 1);
      if (isNaN(v1) || isNaN(v2)) return NaN;
      if (op == (BinOp.Add as u16)) return v1 + v2;
      if (op == (BinOp.Sub as u16)) return v1 - v2;
      if (op == (BinOp.Mul as u16)) return v1 * v2;
      if (op == (BinOp.Div as u16)) return v2 != 0.0 ? v1 / v2 : NaN;
    }
    if (kind == ExprKind.Name) {
      let nameId = this.dae.getExprData1(exprId) as u32;
      let pool = this.dae.getStringPool();
      if (this.scopeStackPtr != 0) {
        let modOverride = changetype<ScopeStack>(this.scopeStackPtr).lookup(nameId);
        if (modOverride != 0xffffffff && modOverride != exprId) {
          let val = this.evalNumExpr(modOverride, depth + 1);
          if (!isNaN(val)) return val;
        }
      }
      let varIdx = this.dae.lookupVariableByName(nameId);
      if (varIdx < 0 && this.scopeStackPtr != 0) {
        let prefixId = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
        if (prefixId != 0) {
          let prefixedId = pool.concatIds(prefixId, nameId);
          varIdx = this.dae.lookupVariableByName(prefixedId);
        }
      }
      if (varIdx >= 0) {
        let bExpr = this.dae.getVarAttrExpr(varIdx, VarAttrKind.Binding as u32);
        if (bExpr != 0xffffffff && bExpr != exprId) {
          let val = this.evalNumExpr(bExpr, depth + 1);
          if (!isNaN(val)) return val;
        }
        return this.dae.getVarStartValue(varIdx);
      }
      let derBExpr = this.lookupDerivedClassParamBinding(nameId, pool);
      if (derBExpr != 0xffffffff && derBExpr != exprId) {
        let val = this.evalNumExpr(derBExpr, depth + 1);
        if (!isNaN(val)) return val;
      }
    }
    return NaN;
  }

  evalBoolExpr(exprId: u32, depth: i32 = 0): i32 {
    if (exprId == 0xffffffff || depth > 24) return -1;
    let kind = this.dae.getExprKind(exprId);
    if (kind == ExprKind.BoolLiteral) {
      return this.dae.getExprData1(exprId) != 0 ? 1 : 0;
    }
    if (kind == ExprKind.IntLiteral) {
      return this.dae.getExprData1(exprId) != 0 ? 1 : 0;
    }
    if (kind == ExprKind.RealLiteral) {
      return this.dae.getExprRealValue(exprId) != 0.0 ? 1 : 0;
    }
    if (kind == ExprKind.Unary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let val = this.evalBoolExpr(left, depth + 1);
      if (val == -1) return -1;
      if (op == (UnaryOp.Not as u16)) {
        return val == 0 ? 1 : 0;
      }
    }
    if (kind == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let right = this.dae.getExprRight(exprId);
      if (op == (BinOp.And as u16)) {
        let v1 = this.evalBoolExpr(left, depth + 1);
        let v2 = this.evalBoolExpr(right, depth + 1);
        if (v1 == 0 || v2 == 0) return 0;
        if (v1 == 1 && v2 == 1) return 1;
        return -1;
      }
      if (op == (BinOp.Or as u16)) {
        let v1 = this.evalBoolExpr(left, depth + 1);
        let v2 = this.evalBoolExpr(right, depth + 1);
        if (v1 == 1 || v2 == 1) return 1;
        if (v1 == 0 && v2 == 0) return 0;
        return -1;
      }
      let n1 = this.evalNumExpr(left, depth + 1);
      let n2 = this.evalNumExpr(right, depth + 1);
      if (!isNaN(n1) && !isNaN(n2)) {
        if (op == (BinOp.Eq as u16)) return n1 == n2 ? 1 : 0;
        if (op == (BinOp.Neq as u16)) return n1 != n2 ? 1 : 0;
        if (op == (BinOp.Lt as u16)) return n1 < n2 ? 1 : 0;
        if (op == (BinOp.Lte as u16)) return n1 <= n2 ? 1 : 0;
        if (op == (BinOp.Gt as u16)) return n1 > n2 ? 1 : 0;
        if (op == (BinOp.Gte as u16)) return n1 >= n2 ? 1 : 0;
      }
      let b1 = this.evalBoolExpr(left, depth + 1);
      let b2 = this.evalBoolExpr(right, depth + 1);
      if (b1 != -1 && b2 != -1) {
        if (op == (BinOp.Eq as u16)) return b1 == b2 ? 1 : 0;
        if (op == (BinOp.Neq as u16)) return b1 != b2 ? 1 : 0;
      }
    }
    if (kind == ExprKind.Name) {
      let nameId = this.dae.getExprData1(exprId) as u32;
      let pool = this.dae.getStringPool();
      if (this.scopeStackPtr != 0) {
        let modOverride = changetype<ScopeStack>(this.scopeStackPtr).lookup(nameId);
        if (modOverride != 0xffffffff && modOverride != exprId) {
          let b = this.evalBoolExpr(modOverride, depth + 1);
          if (b != -1) return b;
        }
      }
      let varIdx = this.dae.lookupVariableByName(nameId);
      if (varIdx < 0 && this.scopeStackPtr != 0) {
        let prefixId = changetype<ScopeStack>(this.scopeStackPtr).currentPrefixPathId;
        if (prefixId != 0) {
          let prefixedId = pool.concatIds(prefixId, nameId);
          varIdx = this.dae.lookupVariableByName(prefixedId);
        }
      }
      if (varIdx >= 0) {
        let bExpr = this.dae.getVarAttrExpr(varIdx, VarAttrKind.Binding as u32);
        if (bExpr != 0xffffffff && bExpr != exprId) {
          let b = this.evalBoolExpr(bExpr, depth + 1);
          if (b != -1) return b;
        }
        let sExpr = this.dae.getVarAttrExpr(varIdx, VarAttrKind.Start as u32);
        if (sExpr != 0xffffffff && sExpr != exprId) {
          let b = this.evalBoolExpr(sExpr, depth + 1);
          if (b != -1) return b;
        }
        let vt = this.dae.getVarType(varIdx);
        if (bExpr == 0xffffffff && vt == VarType.Boolean) {
          return this.dae.getVarStartValue(varIdx) != 0.0 ? 1 : 0;
        }
      } else {
        let derBExpr = this.lookupDerivedClassParamBinding(nameId, pool);
        if (derBExpr != 0xffffffff && derBExpr != exprId) {
          let b = this.evalBoolExpr(derBExpr, depth + 1);
          if (b != -1) return b;
        }
      }
    }
    return -1;
  }

  preScanInnerDeclarations(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isInner: boolean = false, maxDepth: i32 = 120): void {
    if (locIsNull(parentLoc) || maxDepth <= 0) return;
    let t = locType(parentLoc);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      let isClauseInner = isInner;
      if (!isClauseInner) {
        let tp = locFindDescendant(parentLoc, SyntaxType.TYPE_PREFIX);
        if (!locIsNull(tp) && (locMatches(tp, "inner") || !locIsNull(locFindDescendant(tp, SyntaxType.TOKEN_INNER)))) {
          isClauseInner = true;
        }
      }
      if (isClauseInner) {
        this.registerInnersFromClause(parentLoc, prefixPathId, pool);
      }
      return;
    }
    if (t == SyntaxType.CLASS_DEFINITION || t == SyntaxType.EQUATION_SECTION || t == SyntaxType.ALGORITHM_SECTION) {
      return;
    }
    let ch = locFirstChild(parentLoc);
    let curInner = isInner;
    while (!locIsNull(ch)) {
      let st = locType(ch);
      if (locMatches(ch, "inner") || (st == SyntaxType.TOKEN_INNER && locLen(ch) > 0)) {
        curInner = true;
      } else {
        this.preScanInnerDeclarations(ch, prefixPathId, pool, curInner, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
  }

  registerInnersFromClause(clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
    let ch = locFirstChild(clauseLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.DECLARATION) {
        let idLoc = locFirstNonEmptyChild(ch);
        if (!locIsNull(idLoc)) {
          let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
          if (!locIsNull(innerId)) idLoc = innerId;
          let compNameId = locIntern(pool, idLoc);
          let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
          this.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
        }
      } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX) {
        this.registerInnersUnder(ch, prefixPathId, pool);
      }
      ch = locNextSibling(ch);
    }
  }

  registerInnersUnder(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.DECLARATION) {
        let idLoc = locFirstNonEmptyChild(ch);
        if (!locIsNull(idLoc)) {
          let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
          if (!locIsNull(innerId)) idLoc = innerId;
          let compNameId = locIntern(pool, idLoc);
          let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
          this.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
        }
      } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX) {
        this.registerInnersUnder(ch, prefixPathId, pool);
      }
      ch = locNextSibling(ch);
    }
  }


  // ── Delegated Connection & Bus Resolution Methods ──
  registerExpandableBus(busPrefixId: u32) : void { kc_registerExpandableBus(this, busPrefixId); }
  isInsideExpandableBus(prefixId: u32, pool: ArenaStringPool) : boolean { return kc_isInsideExpandableBus(this, prefixId, pool); }
  matchBus(nameId: u32, pool: ArenaStringPool) : boolean { return kc_matchBus(this, nameId, pool); }
  markBusSignalReferenced(busIdx: u32, relId: u32) : void { kc_markBusSignalReferenced(this, busIdx, relId); }
  markSignalReferencedByName(nameId: u32, pool: ArenaStringPool) : void { kc_markSignalReferencedByName(this, nameId, pool); }
  recordExprReferencedNames(exprId: u32, pool: ArenaStringPool) : void { kc_recordExprReferencedNames(this, exprId, pool); }
  findBus(b: u32) : u32 { return kc_findBus(this, b); }
  unionBuses(b1: u32, b2: u32) : void { kc_unionBuses(this, b1, b2); }
  findBusIndex(prefixId: u32) : i32 { return kc_findBusIndex(this, prefixId); }
  hasArrayPrefix(id: u32, baseId: u32, pool: ArenaStringPool) : boolean { return kc_hasArrayPrefix(this, id, baseId, pool); }
  isBusSignalReferenced(busIdx: u32, relId: u32, pool: ArenaStringPool) : boolean { return kc_isBusSignalReferenced(this, busIdx, relId, pool); }
  augmentDynamicSignal(busPrefixId: u32, relPathId: u32, otherEndpointNameId: u32, pool: ArenaStringPool) : void { kc_augmentDynamicSignal(this, busPrefixId, relPathId, otherEndpointNameId, pool); }
  poolSignalsBetweenBuses(srcBusIdx: u32, dstBusIdx: u32, pool: ArenaStringPool) : void { kc_poolSignalsBetweenBuses(this, srcBusIdx, dstBusIdx, pool); }
  processExpandableConnectors() : void { kc_processExpandableConnectors(this); }
  @inline getCardinality(varId: u32) : u32 { return kc_getCardinality(this, varId); }
  @inline ensureUfCapacity(varId: u32) : void { kc_ensureUfCapacity(this, varId); }
  @inline findRoot(v: u32) : u32 { return kc_findRoot(this, v); }
  @inline unionSets(v1: u32, v2: u32) : void { kc_unionSets(this, v1, v2); }
  addConnection(p1VarId: u32, p2VarId: u32, isFlow: boolean, isBoundary: boolean = false) : u32 { return kc_addConnection(this, p1VarId, p2VarId, isFlow, isBoundary); }
  addStreamConnection(h1VarId: u32, mdot1VarId: u32, h2VarId: u32, mdot2VarId: u32) : u32 { return kc_addStreamConnection(this, h1VarId, mdot1VarId, h2VarId, mdot2VarId); }
  flattenArrayComponent(baseNameHash: u32, dim1: u32, dim2: u32 = 0, varType: u16 = VarType.Real, variability: u16 = Variability.Continuous, causality: u16 = Causality.Local, startVal: f64 = 0.0) : u32 { return kc_flattenArrayComponent(this, baseNameHash, dim1, dim2, varType, variability, causality, startVal); }
  connectPorts(port1VarId: u32, port2VarId: u32, memberCount: u32, isBoundary: boolean = false) : u32 { return kc_connectPorts(this, port1VarId, port2VarId, memberCount, isBoundary); }
  expandConnector(busVarId: u32, memberNameHash: u32, varType: u32 = 0) : u32 { return kc_expandConnector(this, busVarId, memberNameHash, varType); }
  @inline isVarStream(varIdx: u32) : boolean { return kc_isVarStream(this, varIdx); }
  findConnectorFlowVar(streamVarIdx: u32) : i32 { return kc_findConnectorFlowVar(this, streamVarIdx); }
  rewriteStreamExpr(exprId: u32, inStreamExprs: ChunkedInt32Array, pool: ArenaStringPool, zeroExpr: u32) : u32 { return kc_rewriteStreamExpr(this, exprId, inStreamExprs, pool, zeroExpr); }
  finalizeConnections(omcCompatibility: boolean = false) : u32 { return kc_finalizeConnections(this, omcCompatibility); }
  isConnectionsOp(fnNameId: u32) : boolean { return kc_isConnectionsOp(this, fnNameId); }
  resolveOverconstrainedArgName(exprId: u32) : u32 { return kc_resolveOverconstrainedArgName(this, exprId); }
  handleConnectionsOp(nodeLoc: u64, fnNameId: u32) : void { kc_handleConnectionsOp(this, nodeLoc, fnNameId); }
  matchOcEndpoint(pool: ArenaStringPool, nameId: u32, targetId: u32) : boolean { return kc_matchOcEndpoint(this, pool, nameId, targetId); }
  isBrokenOcPair(nameAId: u32, nameBId: u32) : boolean { return kc_isBrokenOcPair(this, nameAId, nameBId); }
  resolveOverconstrainedGraph() : void { kc_resolveOverconstrainedGraph(this); }
  getEqualityConstraintResidueLen(typeNameId: u32) : u32 { return kc_getEqualityConstraintResidueLen(this, typeNameId); }
  expandConnections(omcCompatibility: boolean = false) : u32 { return kc_expandConnections(this, omcCompatibility); }

  // ── Delegated Equation & Constant Evaluation Methods ──
  flattenEquationSection(sectionNodePtr: u32, isInitial: boolean = false) : u32 { return ke_flattenEquationSection(this, sectionNodePtr, isInitial); }
  flattenInitialEquationSection(sectionNodePtr: u32) : u32 { return ke_flattenInitialEquationSection(this, sectionNodePtr); }
  lowerEquationSectionLoc(sectionLoc: u64, isInitial: boolean) : u32 { return ke_lowerEquationSectionLoc(this, sectionLoc, isInitial); }
  lowerEquationsUnderSection(parentLoc: u64, isInitial: boolean) : void { ke_lowerEquationsUnderSection(this, parentLoc, isInitial); }
  extractSomeEqDescId(someEqLoc: u64) : u32 { return ke_extractSomeEqDescId(this, someEqLoc); }
  recordEqDesc(eqIdx: u32) : void { ke_recordEqDesc(this, eqIdx); }
  lowerEquationNode(nodeLoc: u64, isInitial: boolean) : u32 { return ke_lowerEquationNode(this, nodeLoc, isInitial); }
  searchImplicitArrayDim(nodeLoc: u64, iterVarNameId: u32, prefixPathId: u32) : u32 { return ke_searchImplicitArrayDim(this, nodeLoc, iterVarNameId, prefixPathId); }
  findImplicitArrayDim(loopLoc: u64, iterVarNameId: u32, prefixPathId: u32) : u32 { return ke_findImplicitArrayDim(this, loopLoc, iterVarNameId, prefixPathId); }
  collectForIndexLocs(loc: u64, out: StaticArray<u64>, count: i32) : i32 { return ke_collectForIndexLocs(this, loc, out, count); }
  lowerForEquation(forLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null = null, isWhen: boolean = false) : u32 { return ke_lowerForEquation(this, forLoc, isInitial, outInline, isWhen); }
  lowerForIndexChain(fiLocs: StaticArray<u64>, depth: i32, numIndices: i32, loopLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null = null, isWhen: boolean = false) : u32 { return ke_lowerForIndexChain(this, fiLocs, depth, numIndices, loopLoc, isInitial, outInline, isWhen); }
  lowerSimpleEquation(eqLoc: u64, isInitial: boolean) : u32 { return ke_lowerSimpleEquation(this, eqLoc, isInitial); }
  distributeIfElseOverArrays(exprId: u32, pool: ArenaStringPool, depth: i32 = 0) : u32 { return ke_distributeIfElseOverArrays(this, exprId, pool, depth); }
  isEmptyArrayCtor(exprId: u32, depth: i32 = 0) : boolean { return ke_isEmptyArrayCtor(this, exprId, depth); }
  emitExpandedEquation(lhs: u32, rhs: u32, isInitial: boolean) : u32 { return ke_emitExpandedEquation(this, lhs, rhs, isInitial); }
  exprContainsCall(exprId: u32, depth: i32 = 0) : boolean { return ke_exprContainsCall(this, exprId, depth); }
  exprContainsNonCastCall(exprId: u32, depth: i32 = 0) : boolean { return ke_exprContainsNonCastCall(this, exprId, depth); }
  exprReferencesVar(exprId: u32, varId: u32, depth: i32 = 0) : boolean { return ke_exprReferencesVar(this, exprId, varId, depth); }
  expandDerOverArray(arrCtorId: u32) : u32 { return ke_expandDerOverArray(this, arrCtorId); }
  expandUnaryCallOverArray(fnNameId: u32, arrCtorId: u32) : u32 { return ke_expandUnaryCallOverArray(this, fnNameId, arrCtorId); }
  tryCollapseArrayCtorToWholeExpr(arrCtorId: u32, pool: ArenaStringPool) : u32 { return ke_tryCollapseArrayCtorToWholeExpr(this, arrCtorId, pool); }
  evalConstScalar(exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : bool { return ke_evalConstScalar(this, exprId, depth, markFinal, constOnly, noMutableRealParams, fromDaeBinding); }
  evalConstString(exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false) : u32 { return ke_evalConstString(this, exprId, depth, markFinal, constOnly, noMutableRealParams); }
  evalCondExpr(exprId: u32, depth: i32 = 0, markFinal: boolean = true, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : i32 { return ke_evalCondExpr(this, exprId, depth, markFinal, constOnly, noMutableRealParams, fromDaeBinding); }
  isEqAtom(t: u16) : boolean { return ke_isEqAtom(this, t); }
  collectEqItems(nodeLoc: u64) : void { ke_collectEqItems(this, nodeLoc); }
  emitInlineSimplePair(lhsId: u32, rhsId: u32, out: ChunkedInt32Array, depth: i32 = 0) : void { ke_emitInlineSimplePair(this, lhsId, rhsId, out, depth); }
  lowerInlineEquation(eqLoc: u64, out: ChunkedInt32Array, isWhen: boolean) : boolean { return ke_lowerInlineEquation(this, eqLoc, out, isWhen); }
  lowerIfEquation(ifLoc: u64, isInitial: boolean) : u32 { return ke_lowerIfEquation(this, ifLoc, isInitial); }
  lowerIfEquationInner(ifLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null) : u32 { return ke_lowerIfEquationInner(this, ifLoc, isInitial, outInline); }
  lowerWhenEquation(whenLoc: u64, isInitial: boolean) : u32 { return ke_lowerWhenEquation(this, whenLoc, isInitial); }
  collectConnectRefs(loc: u64) : void { ke_collectConnectRefs(this, loc); }
  lowerConnectEquation(eqLoc: u64) : u32 { return ke_lowerConnectEquation(this, eqLoc); }
  emitExpandedConnect(e1: u32, e2: u32, connFlags: u32) : u32 { return ke_emitExpandedConnect(this, e1, e2, connFlags); }
  isConnectRefOutside(rawId: u32, prefixId: u32, pool: ArenaStringPool) : boolean { return ke_isConnectRefOutside(this, rawId, prefixId, pool); }
  lowerAllClassEquations(classNodePtr: u32, prefixPathId: u32) : u32 { return ke_lowerAllClassEquations(this, classNodePtr, prefixPathId); }
  lowerAllClassEquationsLoc(classLoc: u64, prefixPathId: u32) : u32 { return ke_lowerAllClassEquationsLoc(this, classLoc, prefixPathId); }
  lowerCompositionEquations(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool) : void { ke_lowerCompositionEquations(this, parentLoc, prefixPathId, pool); }
  lowerElementEquationsLoc(elementLoc: u64, prefixPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 120) : u32 { return ke_lowerElementEquationsLoc(this, elementLoc, prefixPathId, pool, maxDepth); }
  lowerComponentEquationsLoc(clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool) : u32 { return ke_lowerComponentEquationsLoc(this, clauseLoc, prefixPathId, pool); }
  lowerComponentEquationsDeclarations(parentLoc: u64, subClassLoc: u64, prefixPathId: u32, pool: ArenaStringPool, clauseTypeNameId: u32 = 0, clauseDim1: u32 = 0, clauseDim2: u32 = 0, clauseDim3: u32 = 0, clauseDim4: u32 = 0) : u32 { return ke_lowerComponentEquationsDeclarations(this, parentLoc, subClassLoc, prefixPathId, pool, clauseTypeNameId, clauseDim1, clauseDim2, clauseDim3, clauseDim4); }

  instantiateClass(classNodePtr: u32, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0): u32 {
    return this.instantiateClassLoc(locMakeRoot(classNodePtr), prefixPathId, isTopLevelInterface, parentCausality);
  }

  instantiateClassLoc(classLoc: u64, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 {
    if (locIsNull(classLoc)) return 0;
    let pool = this.dae.getStringPool();
    let prevClassLoc = this.currentClassLoc;
    this.currentClassLoc = classLoc;

    let compLoc = findCompositionLoc(classLoc);
    if (locIsNull(compLoc)) {
      let shortSpec = this.findShortClassSpecifier(classLoc);
      if (!locIsNull(shortSpec)) {
        let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
        if (!locIsNull(baseTypeSpec)) {
          let targetId = locIntern(pool, baseTypeSpec);
          let targetClassLoc: u64 = this.findClassLoc(this.currentClassLoc, targetId, pool);
          if (locIsNull(targetClassLoc)) {
            let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
            if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
            if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
            if (!locIsNull(baseIdLoc)) {
              targetId = locIntern(pool, baseIdLoc);
              targetClassLoc = this.findClassLoc(this.currentClassLoc, targetId, pool);
            }
          }
          if (!locIsNull(targetClassLoc) && targetClassLoc != classLoc) {
            let shortEnvPtr: u32 = 0;
            let shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
            if (locIsNull(shortMod)) shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
            if (!locIsNull(shortMod)) {
              shortEnvPtr = ModificationEnvironment.create(this.scopeStack.currentEnvPtrForPrefix(prefixPathId));
              populateEnvFromClassModLoc(shortEnvPtr, shortMod, pool, this.exprVisitor, true);
            }
            this.scopeStack.push(0, shortEnvPtr, prefixPathId, 0);
            let added = this.instantiateClassLoc(targetClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isBaseProtected);
            this.scopeStack.pop();
            this.currentClassLoc = prevClassLoc;
            return added;
          }
        }
      }

      this.currentClassLoc = prevClassLoc;
      return 0;
    }

    let varCountBefore = this.dae.varCount;

    // 1. Class-extends (`redeclare model extends B ... end B;`): inherit base class `B` from enclosing class's `extends` chain.
    let longSpec = findOwnLongClassSpecifier(classLoc);
    if (!locIsNull(longSpec)) {
      let firstLeaf = findFirstLeafLoc(longSpec, 8);
      if (!locIsNull(firstLeaf) && locMatches(firstLeaf, "extends")) {
        let baseNameLoc = locFindDescendant(longSpec, SyntaxType.IDENTIFIER);
        if (locIsNull(baseNameLoc)) baseNameLoc = locFindDescendant(longSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
        let classMod = findClassModBeforeComp(longSpec, 8);
        if (!locIsNull(baseNameLoc)) {
        let baseNameId = locIntern(pool, baseNameLoc);
        let enclosingClassLoc: u64 = 0;
        let canonId = this.getCanonicalClassName(classLoc, pool);
        if (canonId != 0 && pool.hasDot(canonId)) {
          let parentNameId = pool.getParentPrefix(canonId);
          enclosingClassLoc = this.findClassLoc(this.rootProgramLoc, parentNameId, pool);
        }
        if (locIsNull(enclosingClassLoc) && !locIsNull(prevClassLoc) && prevClassLoc != classLoc) {
          enclosingClassLoc = prevClassLoc;
        }
        if (!locIsNull(enclosingClassLoc)) {
          let baseBClassLoc = this.findInheritedNestedClass(enclosingClassLoc, baseNameId, classLoc, pool, 12);
          if (!locIsNull(baseBClassLoc) && baseBClassLoc != classLoc) {
            let extEnvPtr: u32 = 0;
            if (!locIsNull(classMod)) {
              extEnvPtr = ModificationEnvironment.create(this.scopeStack.currentEnvPtrForPrefix(prefixPathId));
              populateEnvFromClassModLoc(extEnvPtr, classMod, pool, this.exprVisitor, true);
            }
            let encCompLoc = findCompositionLoc(enclosingClassLoc);
            if (!locIsNull(encCompLoc)) {
              extEnvPtr = this.collectBodyClassRedeclarations(encCompLoc, pool, extEnvPtr, 24);
            }
            if (extEnvPtr != 0) {
              this.scopeStack.push(0, extEnvPtr, prefixPathId, 0);
            }
            this.instantiateClassLoc(baseBClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isBaseProtected);
            if (extEnvPtr != 0) {
              this.scopeStack.pop();
            }
          }
        }
        }
      }
    }

    // 2. Propagate class-body `redeclare` nested class definitions (e.g. `redeclare model extends B`) into `extends` clauses.
    let bodyRedeclEnvPtr = this.collectBodyClassRedeclarations(compLoc, pool, 0, 24);
    if (bodyRedeclEnvPtr != 0) {
      this.scopeStack.push(0, bodyRedeclEnvPtr, prefixPathId, 0);
    }
    this.instantiateCompositionElements(compLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected);
    if (bodyRedeclEnvPtr != 0) {
      this.scopeStack.pop();
    }
    this.currentClassLoc = prevClassLoc;
    return this.dae.varCount - varCountBefore;
  }

  collectBodyClassRedeclarations(nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 {
    if (locIsNull(nodeLoc) || maxDepth <= 0) return envPtr;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.ELEMENT) {
        let redeclCls = findDirectClassDefInElement(ch, 8);
        if (!locIsNull(redeclCls) && (elementHasKeyword(ch, "redeclare", 6) || isClassExtendsLoc(redeclCls))) {
          let rNameId = getClassNameIdLoc(pool, redeclCls);
          let rFqnId = this.getCanonicalClassName(redeclCls, pool);
          if (rNameId != 0 && rFqnId != 0 && this.scopeStack.lookupRedeclare(rNameId) == 0) {
            if (envPtr == 0) {
              envPtr = ModificationEnvironment.create(this.scopeStack.currentEnvPtrForPrefix(this.scopeStack.currentPrefixPathId));
            }
            changetype<ModificationEnvironment>(envPtr).bindRedeclare(rNameId, rFqnId, 0xffffffff, false, false);
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1 &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.EXTERNAL_FUNCTION_CALL
      ) {
        envPtr = this.collectBodyClassRedeclarations(ch, pool, envPtr, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
    return envPtr;
  }

  collectBodyCompRedeclareBreaks(classLoc: u64, pool: ArenaStringPool, envPtr: u32): u32 {
    if (locIsNull(classLoc)) return envPtr;
    let compLoc = findCompositionLoc(classLoc);
    if (locIsNull(compLoc)) return envPtr;
    return this.scanBodyCompRedeclareBreaks(compLoc, pool, envPtr, 24);
  }

  scanBodyCompRedeclareBreaks(nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 {
    if (locIsNull(nodeLoc) || maxDepth <= 0) return envPtr;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.ELEMENT) {
        if (elementHasKeyword(ch, "redeclare", 6)) {
          let compClause = findDirectCompClauseInElement(ch, 8);
          if (!locIsNull(compClause)) {
            let decl = locFindDescendant(compClause, SyntaxType.COMPONENT_DECLARATION);
            if (!locIsNull(decl)) {
              let idLoc = locFindDescendant(decl, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(decl, SyntaxType.TOKEN_IDENTIFIER_ALT);
              if (!locIsNull(idLoc)) {
                let compNameId = locIntern(pool, idLoc);
                if (compNameId != 0) {
                  if (envPtr == 0) {
                    envPtr = ModificationEnvironment.create(this.scopeStack.currentEnvPtrForPrefix(this.scopeStack.currentPrefixPathId));
                  }
                  changetype<ModificationEnvironment>(envPtr).bind(compNameId, EXPR_BREAK_COMPONENT_SENTINEL, false, false);
                }
              }
            }
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1 &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.EXTERNAL_FUNCTION_CALL
      ) {
        envPtr = this.scanBodyCompRedeclareBreaks(ch, pool, envPtr, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
    return envPtr;
  }

  findInheritedNestedClass(enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32 = 12): u64 {
    if (locIsNull(enclosingClassLoc) || depth <= 0) return 0;
    let encComp = findCompositionLoc(enclosingClassLoc);
    if (locIsNull(encComp)) return 0;
    return this.scanExtendsForNestedClass(encComp, enclosingClassLoc, baseNameId, excludeLoc, pool, depth, 24);
  }

  scanExtendsForNestedClass(nodeLoc: u64, enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32, maxWalk: i32): u64 {
    if (locIsNull(nodeLoc) || maxWalk <= 0) return 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (!locIsNull(ts)) {
          let extTypeId = locIntern(pool, ts);
          let parentBaseLoc = this.findClassLoc(enclosingClassLoc, extTypeId, pool);
          if (!locIsNull(parentBaseLoc) && parentBaseLoc != enclosingClassLoc) {
            let pComp = findCompositionLoc(parentBaseLoc);
            if (!locIsNull(pComp)) {
              let direct = findDirectNestedClassByName(pComp, baseNameId, excludeLoc, pool, 24);
              if (!locIsNull(direct)) return direct;
            }
            let recNested = this.findInheritedNestedClass(parentBaseLoc, baseNameId, excludeLoc, pool, depth - 1);
            if (!locIsNull(recNested)) return recNested;
          }
        }
      } else if (
        t != SyntaxType.CLASS_DEFINITION &&
        t != SyntaxType.COMPONENT_CLAUSE &&
        t != SyntaxType.COMPONENT_CLAUSE1 &&
        t != SyntaxType.EQUATION_SECTION &&
        t != SyntaxType.ALGORITHM_SECTION &&
        t != SyntaxType.EXTERNAL_FUNCTION_CALL
      ) {
        let found = this.scanExtendsForNestedClass(ch, enclosingClassLoc, baseNameId, excludeLoc, pool, depth, maxWalk - 1);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }


  hasTrailingExtendsSeenComp: boolean = false;
  lateDepSeenNonParam: boolean = false;
  lateDepSeenNonParamNeedsParam: boolean = false;
  lateDepSeenNonParamMod: boolean = false;

  checkTrailingExtends(loc: u64, maxDepth: i32 = 12): boolean {
    if (locIsNull(loc) || maxDepth <= 0) return false;
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        this.hasTrailingExtendsSeenComp = true;
      } else if (t == SyntaxType.EXTENDS_CLAUSE) {
        if (this.hasTrailingExtendsSeenComp) return true;
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        if (this.checkTrailingExtends(ch, maxDepth - 1)) return true;
      }
      ch = locNextSibling(ch);
    }
    return false;
  }

  checkLateArrayOrExtendsDependency(loc: u64, maxDepth: i32 = 12): boolean {
    if (locIsNull(loc) || maxDepth <= 0) return false;
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let isParam = this.isComponentClauseParamOrConst(ch);
        if (!isParam) {
          this.lateDepSeenNonParam = true;
          if (!locIsNull(locFindDescendant(ch, SyntaxType.ARRAY_SUBSCRIPTS)) ||
              !locIsNull(locFindDescendant(ch, SyntaxType.CONDITION_ATTRIBUTE))) {
            this.lateDepSeenNonParamNeedsParam = true;
          } else if (!locIsNull(locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION))) {
            this.lateDepSeenNonParamMod = true;
          }
        } else {
          if (this.lateDepSeenNonParamNeedsParam) {
            return true;
          }
          if (this.lateDepSeenNonParamMod) {
            let ts = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
            if (
              !locIsNull(ts) &&
              !locMatches(ts, "Real") &&
              !locMatches(ts, "Integer") &&
              !locMatches(ts, "Boolean") &&
              !locMatches(ts, "String")
            ) {
              return true;
            }
          }
        }
      } else if (t == SyntaxType.EXTENDS_CLAUSE) {
        if (this.lateDepSeenNonParam) return true;
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        if (this.checkLateArrayOrExtendsDependency(ch, maxDepth - 1)) return true;
      }
      ch = locNextSibling(ch);
    }
    return false;
  }

  hasLateArrayOrExtendsDependency(parentLoc: u64): boolean {
    if (locIsNull(parentLoc)) return false;
    let prev1 = this.lateDepSeenNonParam;
    let prev2 = this.lateDepSeenNonParamNeedsParam;
    let prev3 = this.lateDepSeenNonParamMod;
    this.lateDepSeenNonParam = false;
    this.lateDepSeenNonParamNeedsParam = false;
    this.lateDepSeenNonParamMod = false;
    let res = this.checkLateArrayOrExtendsDependency(parentLoc);
    this.lateDepSeenNonParam = prev1;
    this.lateDepSeenNonParamNeedsParam = prev2;
    this.lateDepSeenNonParamMod = prev3;
    return res;
  }

  hasTrailingExtends(parentLoc: u64): boolean {
    if (locIsNull(parentLoc)) return false;
    let prev = this.hasTrailingExtendsSeenComp;
    this.hasTrailingExtendsSeenComp = false;
    let res = this.checkTrailingExtends(parentLoc);
    this.hasTrailingExtendsSeenComp = prev;
    return res;
  }

  preScanLocalArrayShapes(loc: u64, prefixPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 32): void {
    if (locIsNull(loc) || maxDepth <= 0) return;
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let clauseSubLoc = this.findClauseSubscripts(ch);
        let clauseDim1: u32 = 0;
        let clauseDim2: u32 = 0;
        let clauseDim3: u32 = 0;
        let clauseDim4: u32 = 0;
        let clauseNDims: u32 = 0;
        if (!locIsNull(clauseSubLoc)) {
          let cDims = parseArrayDimensionsLoc(clauseSubLoc, this.dae, pool, prefixPathId, this.scopeStackPtr);
          if (cDims != 0xffffffffffffffff) {
            clauseDim1 = (cDims >> 32) as u32;
            clauseDim2 = (cDims & 0xffffffff) as u32;
            clauseDim3 = getLastParsedDim3();
            clauseDim4 = getLastParsedDim4();
            clauseNDims = getLastParsedNDims();
          }
        }
        let declIter = locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
        if (locIsNull(declIter)) declIter = locFindDescendant(ch, SyntaxType.DECLARATION);
        while (!locIsNull(declIter)) {
          let it = locType(declIter);
          if (it == SyntaxType.COMPONENT_DECLARATION || it == SyntaxType.DECLARATION) {
            let declLoc = declIter;
            let identLoc = locFindDescendant(declLoc, SyntaxType.IDENTIFIER);
            if (locIsNull(identLoc)) identLoc = locFindDescendant(declLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
            let declSubLoc = this.findDeclarationSubscripts(declLoc);
            if (!locIsNull(identLoc) && (!locIsNull(declSubLoc) || !locIsNull(clauseSubLoc))) {
              let compNameId = locIntern(pool, identLoc);
              let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
              let dim1: u32 = 0;
              let dim2: u32 = 0;
              let dim3: u32 = 0;
              let dim4: u32 = 0;
              let declNDims: u32 = 0;
              if (!locIsNull(declSubLoc)) {
                let dDims = parseArrayDimensionsLoc(declSubLoc, this.dae, pool, prefixPathId, this.scopeStackPtr);
                if (dDims != 0xffffffffffffffff) {
                  dim1 = (dDims >> 32) as u32;
                  dim2 = (dDims & 0xffffffff) as u32;
                  dim3 = getLastParsedDim3();
                  dim4 = getLastParsedDim4();
                  declNDims = getLastParsedNDims();
                }
              }
              if (dim1 == 0 && clauseDim1 > 0) {
                dim1 = clauseDim1;
                dim2 = clauseDim2;
                dim3 = clauseDim3;
                dim4 = clauseDim4;
              }
              if (dim1 == 0 || dim2 == 0) {
                let valExprId: u32 = 0xffffffff;
                if (this.scopeStackPtr != 0) {
                  valExprId = changetype<ScopeStack>(this.scopeStackPtr).lookup(compNameId);
                  if (valExprId == 0xffffffff && prefixPathId != 0) {
                    valExprId = changetype<ScopeStack>(this.scopeStackPtr).lookupPath(pool, fullVarNameId);
                  }
                }
                if (valExprId == 0xffffffff) {
                  let modLoc = locFindDescendant(declLoc, SyntaxType.MODIFICATION);
                  let bExprLoc = findBindingExpressionLoc(modLoc);
                  if (!locIsNull(bExprLoc)) {
                    let prevPrefix = this.exprVisitor.prefixHash;
                    let prevErr = this.hasError;
                    let prevCode = this.errorCode;
                    let prevStart = this.errorStartByte;
                    let prevEnd = this.errorEndByte;
                    this.exprVisitor.prefixHash = prefixPathId;
                    valExprId = this.exprVisitor.visitLoc(bExprLoc);
                    this.exprVisitor.prefixHash = prevPrefix;
                    if (this.hasError && !prevErr) {
                      this.hasError = false;
                      this.errorCode = prevCode;
                      this.errorStartByte = prevStart;
                      this.errorEndByte = prevEnd;
                      valExprId = 0xffffffff;
                    }
                  }
                }
                if (valExprId != 0xffffffff) {
                  let inferred = getExprDimensions(this.dae, valExprId, pool, changetype<usize>(this));
                  let infD1 = (inferred >> 32) as u32;
                  let infD2 = (inferred & 0xffffffff) as u32;
                  if (dim1 == 0 && infD1 > 0) dim1 = infD1;
                  if (dim2 == 0 && infD2 > 0) dim2 = infD2;
                }
              }
              if (dim1 > 0) {
                let nDims: u32 = 1;
                if (dim4 > 0) nDims = 4;
                else if (dim3 > 0) nDims = 3;
                else if (dim2 > 0 || clauseDim2 > 0) nDims = 2;
                else if (declNDims > 0) nDims = declNDims;
                else if (clauseNDims > 0) nDims = clauseNDims;
                this.registerArrayShape(fullVarNameId, dim1, dim2, dim3, nDims, dim4);
                if (prefixPathId != 0) {
                  this.registerArrayShape(compNameId, dim1, dim2, dim3, nDims, dim4);
                }
              }
            }
          }
          declIter = locNextSibling(declIter);
        }
      } else if (t == SyntaxType.EXTENDS_CLAUSE && maxDepth > 4) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(this.currentClassLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          if (!locIsNull(baseClassLoc)) {
            let baseCompLoc = locFindDescendant(baseClassLoc, SyntaxType.COMPOSITION);
            if (!locIsNull(baseCompLoc)) {
              let prevCls = this.currentClassLoc;
              this.currentClassLoc = baseClassLoc;
              this.preScanLocalArrayShapes(baseCompLoc, prefixPathId, pool, maxDepth - 2);
              this.currentClassLoc = prevCls;
            }
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.EXTENDS_CLAUSE) {
        this.preScanLocalArrayShapes(ch, prefixPathId, pool, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
  }

  instantiateCompositionElements(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 {
    let count: u32 = 0;
    this.preScanInnerDeclarations(parentLoc, prefixPathId, pool);
    this.preScanLocalArrayShapes(parentLoc, prefixPathId, pool);
    if (this.hasTrailingExtends(parentLoc)) {
      count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 3);
      if (this.hasError) return 0;
      if (this.hasLateArrayOrExtendsDependency(parentLoc)) {
        count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 5);
        if (this.hasError) return 0;
        count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 2);
      } else {
        count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 4);
      }
      return count;
    }
    if (!this.hasLateArrayOrExtendsDependency(parentLoc)) {
      return this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 0);
    }
    // Pass 1: Parameters, Constants, and Extends clauses
    count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 1);
    if (this.hasError) return 0;
    // Pass 2: Non-parameters (Variables and Sub-components)
    count += this.instantiateCompositionElementsPass(parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, 2);
    return count;
  }

  instantiateCompositionElementsPass(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false, pass: i32 = 0): u32 {
    let parent = CstNodeView.at(parentLoc);
    let chLoc = parent.firstChildLoc;
    let count: u32 = 0;
    let isSectionProtected: boolean = isBaseProtected;
    while (!locIsNull(chLoc)) {
      if (this.hasError) return 0;
      let t = locType(chLoc);
      if (t == SyntaxType.TOKEN_PROTECTED || locMatches(chLoc, "protected")) {
        isSectionProtected = true;
      } else if (t == SyntaxType.TOKEN_PUBLIC || locMatches(chLoc, "public")) {
        isSectionProtected = isBaseProtected;
      } else {
        count += this.instantiateCompositionElement(chLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, false, false, false, 30, pass);
      }
      if (this.hasError) return 0;
      chLoc = locNextSibling(chLoc);
    }
    return count;
  }

  instantiateCompositionElement(elementLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false, maxDepth: i32 = 120, pass: i32 = 0): u32 {
    let el = CstNodeView.at(elementLoc);
    if (el.isNull || maxDepth <= 0) return 0;
    if (this.hasError) return 0;
    let t = el.type;

    if (t == SyntaxType.TOKEN_PROTECTED || locMatches(elementLoc, "protected")) {
      return 0;
    }
    if (t == SyntaxType.TOKEN_PUBLIC || locMatches(elementLoc, "public")) {
      return 0;
    }

    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      if (pass == 3) return 0;
      let isParam = this.isComponentClauseParamOrConst(elementLoc);
      if ((pass == 1 || pass == 5) && !isParam) return 0;
      if (pass == 2 && isParam) return 0;
      return this.instantiateComponentClause(elementLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, isFinal, isInner, isOuter);
    }

    if (t == SyntaxType.EXTENDS_CLAUSE) {
      if (pass == 2 || pass == 4 || pass == 5) return 0; // extends clauses instantiated in pass 1 or pass 3
      return this.instantiateExtendsClause(elementLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected);
    }

    if (t == SyntaxType.ALGORITHM_SECTION) {
      // Statements are lowered together with equations (lowerElementEquationsLoc).
      return 0;
    }

    if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION) {
      let prevConstrModLoc = this.curConstrainingModLoc;
      let hasConstrMod = false;
      if (t == SyntaxType.ELEMENT) {
        let constrLoc = locFindDescendant(elementLoc, SyntaxType.CONSTRAINING_CLAUSE);
        if (!locIsNull(constrLoc)) {
          let constrMod = findClassModificationLoc(constrLoc);
          if (!locIsNull(constrMod)) {
            this.curConstrainingModLoc = constrMod;
            hasConstrMod = true;
          }
        }
      }
      let subLoc = el.firstChildLoc;
      let count: u32 = 0;
      let curProtected: boolean = isSectionProtected;
      let curFinal: boolean = isFinal;
      let curInner: boolean = isInner;
      let curOuter: boolean = isOuter;
      while (!locIsNull(subLoc)) {
        let st = locType(subLoc);
        if (st == SyntaxType.TOKEN_PROTECTED || locMatches(subLoc, "protected")) {
          curProtected = true;
        } else if (st == SyntaxType.TOKEN_PUBLIC || locMatches(subLoc, "public")) {
          curProtected = false;
        } else if (locMatches(subLoc, "final")) {
          curFinal = true;
        } else if (locMatches(subLoc, "inner") || (st == SyntaxType.TOKEN_INNER && locLen(subLoc) > 0)) {
          curInner = true;
        } else if (locMatches(subLoc, "outer") || (st == SyntaxType.TOKEN_OUTER && locLen(subLoc) > 0)) {
          curOuter = true;
        } else if (st != SyntaxType.CONSTRAINING_CLAUSE) {
          count += this.instantiateCompositionElement(subLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, curProtected, curFinal, curInner, curOuter, maxDepth - 1, pass);
        }
        if (this.hasError) {
          if (hasConstrMod) this.curConstrainingModLoc = prevConstrModLoc;
          return 0;
        }
        subLoc = locNextSibling(subLoc);
      }
      if (hasConstrMod) this.curConstrainingModLoc = prevConstrModLoc;
      return count;
    }

    return 0;
  }

  isComponentClauseParamOrConst(clauseLoc: u64): boolean {
    let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
    if (locIsNull(typePrefixLoc)) return false;
    let ch = locFirstChild(typePrefixLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.TOKEN_PARAMETER || locMatches(ch, "parameter") ||
          t == SyntaxType.TOKEN_CONSTANT || locMatches(ch, "constant")) {
        return true;
      }
      ch = locNextSibling(ch);
    }
    return false;
  }

  isComponentClauseConstant(clauseLoc: u64): boolean {
    let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
    if (locIsNull(typePrefixLoc)) return false;
    let ch = locFirstChild(typePrefixLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.TOKEN_CONSTANT || locMatches(ch, "constant")) {
        return true;
      }
      ch = locNextSibling(ch);
    }
    return false;
  }

  collectRecordFieldsUnder(parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): void {
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_DECLARATION || t == SyntaxType.COMPONENT_DECLARATION1) {
        let declLoc = locFindChild(ch, SyntaxType.DECLARATION);
        if (locIsNull(declLoc)) declLoc = locFindDescendant(ch, SyntaxType.DECLARATION);
        if (!locIsNull(declLoc)) {
          let idLoc = locFirstNonEmptyChild(declLoc);
          let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
          if (!locIsNull(innerId)) idLoc = innerId;
          let fieldNameId = locIntern(pool, idLoc);
          if (fieldNameId != 0) {
            outNames.push(fieldNameId);
          }
        }
      } else if (t == SyntaxType.DECLARATION) {
        let idLoc = locFirstNonEmptyChild(ch);
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let fieldNameId = locIntern(pool, idLoc);
        if (fieldNameId != 0) {
          outNames.push(fieldNameId);
        }
      } else if (
        t != SyntaxType.TYPE_SPECIFIER &&
        t != SyntaxType.TYPE_PREFIX &&
        t != SyntaxType.CONDITION_ATTRIBUTE &&
        t != SyntaxType.DESCRIPTION
      ) {
        this.collectRecordFieldsUnder(ch, outNames, pool);
      }
      ch = locNextSibling(ch);
    }
  }

  collectRecordElements(parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool, isProtected: boolean = false, maxDepth: i32 = 30): void {
    if (locIsNull(parentLoc) || maxDepth <= 0) return;
    let ch = locFirstChild(parentLoc);
    let curProtected = isProtected;
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.TOKEN_PROTECTED || locMatches(ch, "protected")) {
        curProtected = true;
      } else if (t == SyntaxType.TOKEN_PUBLIC || locMatches(ch, "public")) {
        curProtected = false;
      } else if (!curProtected) {
        if (t == SyntaxType.EXTENDS_CLAUSE) {
          let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
          if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
          if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
          if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
          if (!locIsNull(baseNameNode)) {
            let baseNameId = locIntern(pool, baseNameNode);
            let baseClassLoc = this.findClassLoc(parentLoc, baseNameId, pool);
            if (locIsNull(baseClassLoc)) {
              baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
            }
            if (!locIsNull(baseClassLoc)) {
              this.collectRecordInputFields(baseClassLoc, outNames, pool);
            }
          }
        } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
          if (!this.isComponentClauseConstant(ch)) {
            this.collectRecordFieldsUnder(ch, outNames, pool);
          }
        } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
          this.collectRecordElements(ch, outNames, pool, curProtected, maxDepth - 1);
        }
      }
      ch = locNextSibling(ch);
    }
  }

  resolveRecordClassLoc(classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
    if (locIsNull(classLoc) || maxDepth <= 0) return 0;
    let compLoc = findCompositionLoc(classLoc);
    if (!locIsNull(compLoc)) return classLoc;
    let shortSpec = this.findShortClassSpecifier(classLoc);
    if (!locIsNull(shortSpec)) {
      let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (!locIsNull(baseTypeSpec)) {
        let targetId = locIntern(pool, baseTypeSpec);
        let targetClassLoc: u64 = this.findClassLoc(classLoc, targetId, pool);
        if (locIsNull(targetClassLoc) && !locIsNull(this.rootProgramLoc)) {
          let encCls = findEnclosingClassDefinitionLoc(this.rootProgramLoc, classLoc);
          if (!locIsNull(encCls)) targetClassLoc = this.findClassLoc(encCls, targetId, pool);
        }
        if (locIsNull(targetClassLoc) && !locIsNull(this.rootClassLoc)) {
          targetClassLoc = this.findClassLoc(this.rootClassLoc, targetId, pool);
        }
        if (locIsNull(targetClassLoc)) {
          let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
          if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
          if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
          if (!locIsNull(baseIdLoc)) {
            targetId = locIntern(pool, baseIdLoc);
            targetClassLoc = this.findClassLoc(classLoc, targetId, pool);
          }
        }
        if (locIsNull(targetClassLoc)) {
          targetClassLoc = this.findClassLoc(this.rootProgramLoc, targetId, pool);
        }
        if (!locIsNull(targetClassLoc) && targetClassLoc != classLoc) {
          return this.resolveRecordClassLoc(targetClassLoc, pool, maxDepth - 1);
        }
      }
    }
    return classLoc;
  }

  isClassDerivedFrom(derivedLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): boolean {
    if (derivedLoc == targetLoc) return true;
    if (locIsNull(derivedLoc) || locIsNull(targetLoc) || maxDepth <= 0) return false;
    let dResolved = this.resolveRecordClassLoc(derivedLoc, pool);
    let tResolved = this.resolveRecordClassLoc(targetLoc, pool);
    if (dResolved == tResolved && !locIsNull(dResolved)) return true;
    let compLoc = findCompositionLoc(dResolved);
    if (locIsNull(compLoc)) return false;
    return this.isClassDerivedFromRecursive(compLoc, tResolved, pool, maxDepth);
  }

  isClassDerivedFromRecursive(parentLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32): boolean {
    if (locIsNull(parentLoc) || maxDepth <= 0) return false;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(parentLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) {
            baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc)) {
            let baseResolved = this.resolveRecordClassLoc(baseClassLoc, pool);
            if (baseResolved == targetLoc) return true;
            if (this.isClassDerivedFrom(baseResolved, targetLoc, pool, maxDepth - 1)) return true;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        if (this.isClassDerivedFromRecursive(ch, targetLoc, pool, maxDepth)) return true;
      }
      ch = locNextSibling(ch);
    }
    return false;
  }

  findComponentDeclInClassOrExtends(classLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
    if (locIsNull(classLoc) || fieldNameId == 0 || maxDepth <= 0) return 0;
    let decl = findComponentDeclInClass(classLoc, fieldNameId, pool);
    if (!locIsNull(decl)) return decl;
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (locIsNull(compLoc)) return 0;
    return this.findComponentDeclInCompositionOrExtends(compLoc, fieldNameId, pool, maxDepth);
  }

  findComponentTypeIdRecursive(classLoc: u64, compNameId: u32, pool: ArenaStringPool): u32 {
    let cid = this.findComponentTypeIdInClass(classLoc, compNameId, pool);
    if (cid != 0 || locIsNull(this.rootProgramLoc) || locIsNull(classLoc)) return cid;
    let enc = findEnclosingClassDefinitionLoc(this.rootProgramLoc, classLoc);
    while (!locIsNull(enc)) {
      cid = this.findComponentTypeIdInClass(enc, compNameId, pool);
      if (cid != 0) return cid;
      enc = findEnclosingClassDefinitionLoc(this.rootProgramLoc, enc);
    }
    return 0;
  }

  private evalBindingExprDims(ownerLoc: u64, bLoc: u64, dimVal: i32, pool: ArenaStringPool): i32 {
    if (locIsNull(bLoc) || this.evalDimDepth >= 8) return -1;
    this.evalDimDepth++;
    let prevClass = this.currentClassLoc;
    this.currentClassLoc = ownerLoc;
    let prevErr = this.hasError;
    let prevCode = this.errorCode;
    let prevS = this.errorStartByte;
    let prevE = this.errorEndByte;
    let exprId = this.exprVisitor.visitLoc(bLoc);
    if (this.hasError && !prevErr) {
      this.hasError = false;
      this.errorCode = prevCode;
      this.errorStartByte = prevS;
      this.errorEndByte = prevE;
    }
    let res: i32 = -1;
    if (exprId != 0xffffffff) {
      if (this.dae.getExprKind(exprId) == ExprKind.ArrayCtor) {
        let c0 = getArrayCtorCount(this.dae, exprId);
        if (dimVal == 1) res = c0 as i32;
        else if (dimVal == 2) {
          let c1: u32 = 0;
          if (c0 > 0) {
            let e0 = getArrayCtorElement(this.dae, exprId, 0);
            if (this.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(this.dae, e0);
          }
          res = c1 as i32;
        }
      } else {
        let dims = getExprDimensions(this.dae, exprId, pool, changetype<usize>(this));
        if (dims != 0) {
          res = dimVal == 1 ? ((dims >> 32) as i32) : (dimVal == 2 ? ((dims & 0xffffffff) as i32) : 0);
        }
      }
    }
    this.evalDimDepth--;
    this.currentClassLoc = prevClass;
    return res;
  }

  private evalConstantDimInCompositionExtends(
    parentLoc: u64,
    ownerLoc: u64,
    fieldId: u32,
    dimVal: i32,
    pool: ArenaStringPool,
    maxDepth: i32,
    walkDepth: i32 = 16
  ): i32 {
    if (locIsNull(parentLoc) || walkDepth <= 0 || maxDepth <= 0) return -1;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let modLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(modLoc)) {
          let bLoc = findFieldBindingInClassMod(modLoc, fieldId, pool);
          let modDim = this.evalBindingExprDims(ownerLoc, bLoc, dimVal, pool);
          if (modDim >= 0) return modDim;
        }
        let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseId = locIntern(pool, baseNameNode);
          let baseLoc = this.findClassLoc(ownerLoc, baseId, pool);
          if (locIsNull(baseLoc)) baseLoc = this.findClassLoc(this.rootProgramLoc, baseId, pool);
          if (!locIsNull(baseLoc) && baseLoc != ownerLoc) {
            let wm = ModificationEnvironment.getWatermark();
            let subEnvPtr = !locIsNull(modLoc) && this.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
            if (subEnvPtr != 0) {
              let prevClass = this.currentClassLoc;
              this.currentClassLoc = ownerLoc;
              this.inPopulateEnvDepth++;
              populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), modLoc, pool, this.exprVisitor, true);
              this.inPopulateEnvDepth--;
              this.currentClassLoc = prevClass;
              this.scopeStack.push(0, subEnvPtr);
            }
            let subDim = this.evalConstantDimInClass(baseLoc, fieldId, dimVal, pool, maxDepth - 1);
            if (subEnvPtr != 0) this.scopeStack.pop();
            ModificationEnvironment.restoreWatermark(wm);
            if (subDim >= 0) return subDim;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
        let subDim = this.evalConstantDimInCompositionExtends(ch, ownerLoc, fieldId, dimVal, pool, maxDepth, walkDepth - 1);
        if (subDim >= 0) return subDim;
      }
      ch = locNextSibling(ch);
    }
    return -1;
  }

  evalConstantDimInClass(classLoc: u64, fieldId: u32, dimVal: i32, pool: ArenaStringPool, maxDepth: i32 = 8): i32 {
    if (locIsNull(classLoc) || fieldId == 0 || maxDepth <= 0 || this.evalDimDepth >= 8) return -1;
    this.evalDimDepth++;
    let res: i32 = -1;
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (!locIsNull(compLoc)) {
      let extDim = this.evalConstantDimInCompositionExtends(compLoc, resolved, fieldId, dimVal, pool, maxDepth);
      if (extDim >= 0) res = extDim;
    }
    if (res < 0) {
      let decl = this.findComponentDeclInClassOrExtends(resolved, fieldId, pool, maxDepth);
      if (!locIsNull(decl)) {
        let declOwner = !locIsNull(this.rootProgramLoc) ? findEnclosingClassDefinitionLoc(this.rootProgramLoc, decl) : 0;
        let useOwner = !locIsNull(declOwner) ? declOwner : resolved;
        let declSub = this.findDeclarationSubscripts(decl);
        if (locIsNull(declSub)) {
          declSub = findComponentSubscriptsInClass(resolved, fieldId, pool, this);
        }
        if (!locIsNull(declSub)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = useOwner;
          let dPacked = parseArrayDimensionsLoc(declSub, this.dae, pool, 0, this.scopeStackPtr);
          let d3 = getLastParsedDim3();
          let d4 = getLastParsedDim4();
          this.currentClassLoc = prevClass;
          if (dPacked != 0 && dPacked != 0xffffffffffffffff) {
            let extDim: u32 =
              dimVal == 1 ? ((dPacked >> 32) as u32) :
              (dimVal == 2 ? ((dPacked & 0xffffffff) as u32) :
              (dimVal == 3 ? d3 : (dimVal == 4 ? d4 : 0)));
            if (extDim > 0) res = extDim as i32;
          }
        }
        if (res < 0) {
          let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
          let bLoc = findBindingExpressionLoc(modLoc);
          let dDim = this.evalBindingExprDims(useOwner, bLoc, dimVal, pool);
          if (dDim >= 0) res = dDim;
        }
      }
    }
    this.evalDimDepth--;
    return res;
  }

  private resolveBindingDimsInCompositionExtends(
    parentLoc: u64,
    ownerLoc: u64,
    fieldId: u32,
    pool: ArenaStringPool,
    maxDepth: i32,
    walkDepth: i32 = 16
  ): u64 {
    if (locIsNull(parentLoc) || walkDepth <= 0 || maxDepth <= 0) return 0;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let modLoc = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        let bLoc = findFieldBindingInClassMod(modLoc, fieldId, pool);
        if (!locIsNull(bLoc)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = ownerLoc;
          let prevErr = this.hasError;
          let exprId = this.exprVisitor.visitLoc(bLoc);
          if (this.hasError && !prevErr) this.hasError = false;
          let dims: u64 = exprId != 0xffffffff ? getExprDimensions(this.dae, exprId, pool, changetype<usize>(this)) : 0;
          this.currentClassLoc = prevClass;
          if (dims != 0) return dims;
        }
        let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseId = locIntern(pool, baseNameNode);
          let baseLoc = this.findClassLoc(ownerLoc, baseId, pool);
          if (locIsNull(baseLoc)) baseLoc = this.findClassLoc(this.rootProgramLoc, baseId, pool);
          if (!locIsNull(baseLoc) && baseLoc != ownerLoc) {
            let subDims = this.resolveComponentBindingDimsInClass(baseLoc, fieldId, pool, maxDepth - 1);
            if (subDims != 0) return subDims;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
        let subDims = this.resolveBindingDimsInCompositionExtends(ch, ownerLoc, fieldId, pool, maxDepth, walkDepth - 1);
        if (subDims != 0) return subDims;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  resolveComponentBindingDimsInClass(classLoc: u64, fieldId: u32, pool: ArenaStringPool, maxDepth: i32 = 8): u64 {
    if (locIsNull(classLoc) || fieldId == 0 || maxDepth <= 0 || this.evalDimDepth >= 8) return 0;
    this.evalDimDepth++;
    let res: u64 = 0;
    let compLoc = findCompositionLoc(classLoc);
    if (!locIsNull(compLoc)) {
      res = this.resolveBindingDimsInCompositionExtends(compLoc, classLoc, fieldId, pool, maxDepth);
    }
    if (res == 0) {
      let decl = this.findComponentDeclInClassOrExtends(classLoc, fieldId, pool, maxDepth);
      if (!locIsNull(decl)) {
        let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
        let bLoc = findBindingExpressionLoc(modLoc);
        if (!locIsNull(bLoc)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = classLoc;
          let prevErr = this.hasError;
          let exprId = this.exprVisitor.visitLoc(bLoc);
          if (this.hasError && !prevErr) this.hasError = false;
          res = exprId != 0xffffffff ? getExprDimensions(this.dae, exprId, pool, changetype<usize>(this)) : 0;
          this.currentClassLoc = prevClass;
        }
      }
    }
    this.evalDimDepth--;
    return res;
  }

  private evalConstantInCompositionExtends(
    parentLoc: u64,
    pkgLoc: u64,
    constNameId: u32,
    pool: ArenaStringPool,
    depth: i32,
    walkDepth: i32 = 16
  ): i32 {
    if (locIsNull(parentLoc) || walkDepth <= 0 || depth > 12 || this.evalConstPkgDepth >= 12 || this.evalDimDepth >= 8) return -1;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let classMod = findClassModificationLoc(ch);
        if (!locIsNull(classMod)) {
          let bLoc = findFieldBindingInClassMod(classMod, constNameId, pool);
          if (!locIsNull(bLoc)) {
            let prevClass = this.currentClassLoc;
            this.currentClassLoc = pkgLoc;
            let prevErr = this.hasError;
            let prevCode = this.errorCode;
            let prevS = this.errorStartByte;
            let prevE = this.errorEndByte;
            let bExpr = this.exprVisitor.visitLoc(bLoc);
            if (this.hasError && !prevErr) {
              this.hasError = false;
              this.errorCode = prevCode;
              this.errorStartByte = prevS;
              this.errorEndByte = prevE;
            }
            let okEval = bExpr != 0xffffffff && this.evalConstScalar(bExpr, depth + 1, true);
            this.currentClassLoc = prevClass;
            if (okEval) {
              return Math.floor(this.scalarOutVal + 1e-9) as i32;
            }
          }
        }
        let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseId = locIntern(pool, baseNameNode);
          let parentBaseId = pool.hasDot(baseId) ? pool.getParentPrefix(baseId) : 0;
          if (parentBaseId != 0 && poolMatchesSimple(pool, parentBaseId, "Icons")) {
            ch = locNextSibling(ch);
            continue;
          }
          let baseLoc = this.findClassLoc(pkgLoc, baseId, pool);
          if (locIsNull(baseLoc)) baseLoc = this.findClassLoc(this.rootProgramLoc, baseId, pool);
          if (!locIsNull(baseLoc) && baseLoc != pkgLoc) {
            let wm = ModificationEnvironment.getWatermark();
            let subEnvPtr = !locIsNull(classMod) && this.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
            if (subEnvPtr != 0) {
              let prevClass = this.currentClassLoc;
              this.currentClassLoc = pkgLoc;
              this.inPopulateEnvDepth++;
              populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), classMod, pool, this.exprVisitor, true);
              this.inPopulateEnvDepth--;
              this.currentClassLoc = prevClass;
              this.scopeStack.push(0, subEnvPtr);
            }
            let subVal = this.evalConstantInPackageHierarchy(baseLoc, constNameId, pool, depth + 1);
            if (subEnvPtr != 0) this.scopeStack.pop();
            ModificationEnvironment.restoreWatermark(wm);
            if (subVal >= 0) return subVal;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
        let subVal = this.evalConstantInCompositionExtends(ch, pkgLoc, constNameId, pool, depth, walkDepth - 1);
        if (subVal >= 0) return subVal;
      }
      ch = locNextSibling(ch);
    }
    return -1;
  }

  evalConstantInPackageHierarchy(pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): i32 {
    if (locIsNull(pkgLoc) || constNameId == 0 || depth > 12 || this.evalConstPkgDepth >= 12 || this.evalDimDepth >= 8) return -1;
    this.evalConstPkgDepth++;
    let prevRootPkg = this.evalConstRootPkgLoc;
    let prevActiveName = this.evalConstActiveNameId;
    if (locIsNull(this.evalConstRootPkgLoc)) {
      this.evalConstRootPkgLoc = pkgLoc;
    }
    this.evalConstActiveNameId = constNameId;

    let result: i32 = -1;
    let origPkgLoc = pkgLoc;
    let resolvedPkg = this.resolveRecordClassLoc(pkgLoc, pool);
    let shortEnvPtr: u32 = 0;
    let shortWm: u32 = 0;
    if (!locIsNull(resolvedPkg) && resolvedPkg != origPkgLoc) {
      let shortSpec = this.findShortClassSpecifier(origPkgLoc);
      let shortMod = !locIsNull(shortSpec) ? findClassModificationLoc(shortSpec) : 0;
      if (!locIsNull(shortMod)) {
        let shortBindLoc = findFieldBindingInClassMod(shortMod, constNameId, pool);
        if (!locIsNull(shortBindLoc)) {
          let prevClass = this.currentClassLoc;
          let encPkg = !locIsNull(this.rootProgramLoc) ? findEnclosingClassDefinitionLoc(this.rootProgramLoc, origPkgLoc) : 0;
          if (!locIsNull(encPkg)) this.currentClassLoc = encPkg;
          let prevErr = this.hasError;
          let prevCode = this.errorCode;
          let prevS = this.errorStartByte;
          let prevE = this.errorEndByte;
          let bExpr = this.exprVisitor.visitLoc(shortBindLoc);
          if (this.hasError && !prevErr) {
            this.hasError = false;
            this.errorCode = prevCode;
            this.errorStartByte = prevS;
            this.errorEndByte = prevE;
          }
          let okEval = bExpr != 0xffffffff && this.evalConstScalar(bExpr, depth + 1, true);
          this.currentClassLoc = prevClass;
          if (okEval) {
            result = Math.floor(this.scalarOutVal + 1e-9) as i32;
          }
        }
      }
      if (result < 0 && !locIsNull(shortMod) && this.inPopulateEnvDepth == 0) {
        shortWm = ModificationEnvironment.getWatermark();
        shortEnvPtr = ModificationEnvironment.create(0);
        let prevClass = this.currentClassLoc;
        let encPkg = !locIsNull(this.rootProgramLoc) ? findEnclosingClassDefinitionLoc(this.rootProgramLoc, origPkgLoc) : 0;
        if (!locIsNull(encPkg)) this.currentClassLoc = encPkg;
        this.inPopulateEnvDepth++;
        populateEnvRecursive(changetype<ModificationEnvironment>(shortEnvPtr), shortMod, pool, this.exprVisitor, true);
        this.inPopulateEnvDepth--;
        this.currentClassLoc = prevClass;
        this.scopeStack.push(0, shortEnvPtr);
      }
      pkgLoc = resolvedPkg;
    }
    if (result < 0) {
      let decl = findComponentDeclInClass(pkgLoc, constNameId, pool);
      if (!locIsNull(decl)) {
        let modLoc = locFindDescendant(decl, SyntaxType.MODIFICATION);
        let bLoc = findBindingExpressionLoc(modLoc);
        if (!locIsNull(bLoc)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = pkgLoc;
          let prevErr = this.hasError;
          let prevCode = this.errorCode;
          let prevS = this.errorStartByte;
          let prevE = this.errorEndByte;
          let bExpr = this.exprVisitor.visitLoc(bLoc);
          if (this.hasError && !prevErr) {
            this.hasError = false;
            this.errorCode = prevCode;
            this.errorStartByte = prevS;
            this.errorEndByte = prevE;
          }
          let okEval = bExpr != 0xffffffff && this.evalConstScalar(bExpr, depth + 1, true);
          this.currentClassLoc = prevClass;
          if (okEval) {
            result = Math.floor(this.scalarOutVal + 1e-9) as i32;
          }
        }
      }
    }
    if (result < 0) {
      let compLoc = findCompositionLoc(pkgLoc);
      if (!locIsNull(compLoc)) {
        let extVal = this.evalConstantInCompositionExtends(compLoc, pkgLoc, constNameId, pool, depth + 1);
        if (extVal >= 0) result = extVal;
      }
    }
    if (shortEnvPtr != 0) {
      this.scopeStack.pop();
      ModificationEnvironment.restoreWatermark(shortWm);
    }
    this.evalConstActiveNameId = prevActiveName;
    this.evalConstRootPkgLoc = prevRootPkg;
    this.evalConstPkgDepth--;
    return result;
  }

  private resolvePackageConstantInCompositionExtends(
    parentLoc: u64,
    pkgLoc: u64,
    constNameId: u32,
    pool: ArenaStringPool,
    depth: i32,
    walkDepth: i32 = 16
  ): u32 {
    if (locIsNull(parentLoc) || walkDepth <= 0 || depth > 12 || this.evalConstPkgDepth >= 12) return 0xffffffff;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let classMod = findClassModificationLoc(ch);
        if (!locIsNull(classMod)) {
          let bLoc = findFieldBindingInClassMod(classMod, constNameId, pool);
          if (!locIsNull(bLoc)) {
            let prevClass = this.currentClassLoc;
            this.currentClassLoc = pkgLoc;
            let prevErr = this.hasError;
            let prevCode = this.errorCode;
            let prevS = this.errorStartByte;
            let prevE = this.errorEndByte;
            let bExpr = this.exprVisitor.visitLoc(bLoc);
            if (this.hasError && !prevErr) {
              this.hasError = false;
              this.errorCode = prevCode;
              this.errorStartByte = prevS;
              this.errorEndByte = prevE;
            }
            this.currentClassLoc = prevClass;
            if (bExpr != 0xffffffff) return bExpr;
          }
        }
        let baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseId = locIntern(pool, baseNameNode);
          let parentBaseId = pool.hasDot(baseId) ? pool.getParentPrefix(baseId) : 0;
          if (parentBaseId != 0 && poolMatchesSimple(pool, parentBaseId, "Icons")) {
            ch = locNextSibling(ch);
            continue;
          }
          let baseLoc = this.findClassLoc(pkgLoc, baseId, pool);
          if (locIsNull(baseLoc)) baseLoc = this.findClassLoc(this.rootProgramLoc, baseId, pool);
          if (!locIsNull(baseLoc) && baseLoc != pkgLoc) {
            let wm = ModificationEnvironment.getWatermark();
            let subEnvPtr = !locIsNull(classMod) && this.inPopulateEnvDepth == 0 ? ModificationEnvironment.create(0) : 0;
            if (subEnvPtr != 0) {
              let prevClass = this.currentClassLoc;
              this.currentClassLoc = pkgLoc;
              this.inPopulateEnvDepth++;
              populateEnvRecursive(changetype<ModificationEnvironment>(subEnvPtr), classMod, pool, this.exprVisitor, true);
              this.inPopulateEnvDepth--;
              this.currentClassLoc = prevClass;
              this.scopeStack.push(0, subEnvPtr);
            }
            let subExpr = this.resolvePackageConstantExprId(baseLoc, constNameId, pool, depth + 1);
            if (subEnvPtr != 0) this.scopeStack.pop();
            ModificationEnvironment.restoreWatermark(wm);
            if (subExpr != 0xffffffff) return subExpr;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1) {
        let subExpr = this.resolvePackageConstantInCompositionExtends(ch, pkgLoc, constNameId, pool, depth, walkDepth - 1);
        if (subExpr != 0xffffffff) return subExpr;
      }
      ch = locNextSibling(ch);
    }
    return 0xffffffff;
  }

  resolvePackageConstantExprId(pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): u32 {
    if (locIsNull(pkgLoc) || constNameId == 0 || depth > 12 || this.evalConstPkgDepth >= 12) return 0xffffffff;
    this.evalConstPkgDepth++;
    let result: u32 = 0xffffffff;
    let origPkgLoc = pkgLoc;
    let resolvedPkg = this.resolveRecordClassLoc(pkgLoc, pool);
    let shortEnvPtr: u32 = 0;
    let shortWm: u32 = 0;
    if (!locIsNull(resolvedPkg) && resolvedPkg != origPkgLoc) {
      let shortSpec = this.findShortClassSpecifier(origPkgLoc);
      let shortMod = !locIsNull(shortSpec) ? findClassModificationLoc(shortSpec) : 0;
      if (!locIsNull(shortMod)) {
        let shortBindLoc = findFieldBindingInClassMod(shortMod, constNameId, pool);
        if (!locIsNull(shortBindLoc)) {
          let prevClass = this.currentClassLoc;
          let encPkg = !locIsNull(this.rootProgramLoc) ? findEnclosingClassDefinitionLoc(this.rootProgramLoc, origPkgLoc) : 0;
          if (!locIsNull(encPkg)) this.currentClassLoc = encPkg;
          let prevErr = this.hasError;
          let prevCode = this.errorCode;
          let prevS = this.errorStartByte;
          let prevE = this.errorEndByte;
          let bExpr = this.exprVisitor.visitLoc(shortBindLoc);
          if (this.hasError && !prevErr) {
            this.hasError = false;
            this.errorCode = prevCode;
            this.errorStartByte = prevS;
            this.errorEndByte = prevE;
          }
          this.currentClassLoc = prevClass;
          if (bExpr != 0xffffffff) result = bExpr;
        }
      }
      if (result == 0xffffffff && !locIsNull(shortMod) && this.inPopulateEnvDepth == 0) {
        shortWm = ModificationEnvironment.getWatermark();
        shortEnvPtr = ModificationEnvironment.create(0);
        let prevClass = this.currentClassLoc;
        let encPkg = !locIsNull(this.rootProgramLoc) ? findEnclosingClassDefinitionLoc(this.rootProgramLoc, origPkgLoc) : 0;
        if (!locIsNull(encPkg)) this.currentClassLoc = encPkg;
        this.inPopulateEnvDepth++;
        populateEnvRecursive(changetype<ModificationEnvironment>(shortEnvPtr), shortMod, pool, this.exprVisitor, true);
        this.inPopulateEnvDepth--;
        this.currentClassLoc = prevClass;
        this.scopeStack.push(0, shortEnvPtr);
      }
      pkgLoc = resolvedPkg;
    }
    if (result == 0xffffffff) {
      let cDecl = findConstantDeclInClass(pkgLoc, constNameId, pool);
      if (!locIsNull(cDecl)) {
        let cMod = locFindDescendant(cDecl, SyntaxType.MODIFICATION);
        let bLoc = findBindingExpressionLoc(cMod);
        if (!locIsNull(bLoc)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = pkgLoc;
          let prevErr = this.hasError;
          let prevCode = this.errorCode;
          let prevS = this.errorStartByte;
          let prevE = this.errorEndByte;
          let bExpr = this.exprVisitor.visitLoc(bLoc);
          if (this.hasError && !prevErr) {
            this.hasError = false;
            this.errorCode = prevCode;
            this.errorStartByte = prevS;
            this.errorEndByte = prevE;
          }
          this.currentClassLoc = prevClass;
          if (bExpr != 0xffffffff) result = bExpr;
        }
      }
    }
    if (result == 0xffffffff) {
      let compLoc = findCompositionLoc(pkgLoc);
      if (!locIsNull(compLoc)) {
        result = this.resolvePackageConstantInCompositionExtends(compLoc, pkgLoc, constNameId, pool, depth + 1);
      }
    }
    if (shortEnvPtr != 0) {
      this.scopeStack.pop();
      ModificationEnvironment.restoreWatermark(shortWm);
    }
    this.evalConstPkgDepth--;
    return result;
  }

    findConstantDeclInClassOrExtends(classLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
    if (locIsNull(classLoc) || fieldNameId == 0 || maxDepth <= 0) return 0;
    let decl = findConstantDeclInClass(classLoc, fieldNameId, pool);
    if (!locIsNull(decl)) return decl;
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (locIsNull(compLoc)) return 0;
    return this.findConstantDeclInCompositionOrExtends(compLoc, fieldNameId, pool, maxDepth);
  }

  private findConstantDeclInCompositionOrExtends(parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
    if (locIsNull(parentLoc) || maxDepth <= 0) return 0;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(parentLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) {
            baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc)) {
            let found = this.findConstantDeclInClassOrExtends(baseClassLoc, fieldNameId, pool, maxDepth - 1);
            if (!locIsNull(found)) return found;
          }
        }
      } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let decl = findConstantDeclInClass(ch, fieldNameId, pool);
        if (!locIsNull(decl)) return decl;
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        let found = this.findConstantDeclInCompositionOrExtends(ch, fieldNameId, pool, maxDepth - 1);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  findComponentDeclInCompositionOrExtends(parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 {
    if (locIsNull(parentLoc) || maxDepth <= 0) return 0;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(parentLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) {
            baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc)) {
            let found = this.findComponentDeclInClassOrExtends(baseClassLoc, fieldNameId, pool, maxDepth - 1);
            if (!locIsNull(found)) return found;
          }
        }
      } else if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let decl = findComponentDeclInClass(ch, fieldNameId, pool);
        if (!locIsNull(decl)) return decl;
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        let found = this.findComponentDeclInCompositionOrExtends(ch, fieldNameId, pool, maxDepth - 1);
        if (!locIsNull(found)) return found;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  populateEnvFromRecordExtendsDefaults(env: ModificationEnvironment, classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 5): void {
    if (locIsNull(classLoc) || maxDepth <= 0) return;
    let shortSpec = this.findShortClassSpecifier(classLoc);
    if (!locIsNull(shortSpec) && locIsNull(findCompositionLoc(classLoc))) {
      let shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
      if (locIsNull(shortMod)) shortMod = locFindDescendant(shortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
      if (!locIsNull(shortMod)) {
        let prevClass = this.currentClassLoc;
        this.currentClassLoc = classLoc;
        populateEnvFromClassModLoc(changetype<usize>(env) as u32, shortMod, pool, this.exprVisitor, true);
        this.currentClassLoc = prevClass;
      }
    }
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (locIsNull(compLoc)) return;
    this.populateEnvFromRecordExtendsDefaultsRecursive(env, compLoc, resolved, pool, maxDepth);
  }

  populateEnvFromRecordExtendsDefaultsRecursive(env: ModificationEnvironment, parentLoc: u64, ownerClassLoc: u64, pool: ArenaStringPool, maxDepth: i32): void {
    if (locIsNull(parentLoc) || maxDepth <= 0) return;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let extMod = findClassModificationLoc(ch);
        if (!locIsNull(extMod)) {
          let prevClass = this.currentClassLoc;
          this.currentClassLoc = ownerClassLoc;
          populateEnvFromClassModLoc(changetype<usize>(env) as u32, extMod, pool, this.exprVisitor, true);
          this.currentClassLoc = prevClass;
        }
        let baseNameNode = locFindChild(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let baseClassLoc = this.findClassLoc(ownerClassLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) baseClassLoc = this.findClassLoc(parentLoc, baseNameId, pool);
          if (locIsNull(baseClassLoc)) {
            baseClassLoc = this.findClassLoc(this.rootProgramLoc, baseNameId, pool);
          }
          if (!locIsNull(baseClassLoc)) {
            this.populateEnvFromRecordExtendsDefaults(env, baseClassLoc, pool, maxDepth - 1);
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION && t != SyntaxType.ALGORITHM_SECTION) {
        this.populateEnvFromRecordExtendsDefaultsRecursive(env, ch, ownerClassLoc, pool, maxDepth);
      }
      ch = locNextSibling(ch);
    }
  }

  collectRecordInputFields(classLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): u32 {
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (locIsNull(compLoc)) return 0;
    let startLen = outNames.length;
    this.collectRecordElements(compLoc, outNames, pool, false, 30);
    return outNames.length - startLen;
  }

  countPositionalCallArgs(nodeLoc: u64): u32 {
    if (locIsNull(nodeLoc)) return 0;
    let count: u32 = 0;
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        let t = locType(ch);
        if (t == SyntaxType.NAMED_ARGUMENT || t == SyntaxType.NAMED_ARGUMENTS) {
          // Skip named arguments
        } else if (t == SyntaxType.EXPRESSION) {
          count++;
        } else if (t == SyntaxType.FUNCTION_ARGUMENT) {
          if (locIsNull(locFindChild(ch, SyntaxType.NAMED_ARGUMENT))) {
            count++;
          }
        } else if (
          t == SyntaxType.FUNCTION_CALL_ARGS ||
          t == SyntaxType.FUNCTION_ARGUMENTS ||
          t == SyntaxType.FUNCTION_ARGUMENTS_NON_FIRST ||
          (locChildCount(ch) > 0 && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ","))
        ) {
          count += this.countPositionalCallArgs(ch);
        }
      }
      ch = locNextSibling(ch);
    }
    return count;
  }

  populateEnvNamedArgs(env: ModificationEnvironment, nodeLoc: u64, pool: ArenaStringPool): void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.NAMED_ARGUMENT) {
        let idLoc = locFirstNonEmptyChild(ch);
        let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
        if (!locIsNull(innerId)) idLoc = innerId;
        let argNameId = locIntern(pool, idLoc);
        let exprLoc = locFindChild(ch, SyntaxType.EXPRESSION);
        if (locIsNull(exprLoc)) exprLoc = locFindDescendant(ch, SyntaxType.EXPRESSION);
        if (!locIsNull(exprLoc)) {
          let eid = this.exprVisitor.visitLoc(exprLoc);
          if (eid != 0xffffffff && argNameId != 0) {
            env.bind(argNameId, eid, false, false);
          }
        }
      } else if (t != SyntaxType.EXPRESSION && locChildCount(ch) > 0) {
        this.populateEnvNamedArgs(env, ch, pool);
      }
      ch = locNextSibling(ch);
    }
  }

  populateEnvFromFunctionReturnRecord(
    env: ModificationEnvironment,
    fnClassLoc: u64,
    recClassLoc: u64,
    valExprId: u32,
    fieldsStart: u32,
    fieldCount: u32,
    pool: ArenaStringPool
  ): boolean {
    if (this.dae.getExprRight(valExprId) > 0) return false;
    let outDecl = findFunctionOutputCompDecl(fnClassLoc, pool);
    if (locIsNull(outDecl)) return false;

    let idLoc = locFindDescendant(outDecl, SyntaxType.IDENTIFIER);
    if (locIsNull(idLoc)) idLoc = locFindDescendant(outDecl, SyntaxType.TOKEN_IDENTIFIER_ALT);
    let outVarNameId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;

    let effectiveDecl = outDecl;

    let prevClassLoc = this.currentClassLoc;
    this.currentClassLoc = fnClassLoc;

    let algSec = locFindDescendant(fnClassLoc, SyntaxType.ALGORITHM_SECTION);
    if (!locIsNull(algSec) && outVarNameId != 0) {
      let start = this.stmtItems.length;
      this.collectStmtItems(algSec);
      let end = this.stmtItems.length;
      for (let i = start; i < end; i += 2) {
        let it = this.stmtItemAt(i);
        let asgLoc: u64 = 0;
        if (locType(it) == SyntaxType.ASSIGNMENT_STATEMENT) {
          asgLoc = it;
        } else {
          asgLoc = locFindDescendant(it, SyntaxType.ASSIGNMENT_STATEMENT);
        }
        if (!locIsNull(asgLoc)) {
          let asgStart = this.stmtItems.length;
          this.collectStmtItems(asgLoc);
          let asgEnd = this.stmtItems.length;
          let targetLoc: u64 = 0;
          let valueLoc: u64 = 0;
          let seenAssign = false;
          for (let j = asgStart; j < asgEnd; j += 2) {
            let item = this.stmtItemAt(j);
            let tt = locType(item);
            if (locMatches(item, ":=")) seenAssign = true;
            else if (!seenAssign && tt == SyntaxType.COMPONENT_REFERENCE) targetLoc = item;
            else if (seenAssign && valueLoc == 0) valueLoc = item;
          }
          this.stmtItems.length = asgStart;

          if (targetLoc != 0 && valueLoc != 0) {
            let tBaseLoc = locFindDescendant(targetLoc, SyntaxType.IDENTIFIER);
            if (locIsNull(tBaseLoc)) tBaseLoc = locFindDescendant(targetLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
            let tBaseNameId = !locIsNull(tBaseLoc) ? locIntern(pool, tBaseLoc) : 0;
            if (tBaseNameId == outVarNameId) {
              let matchedLocalDecl = false;
              let vFirstCh = locFirstNonEmptyChild(valueLoc);
              let vt = locType(valueLoc);
              if (vt == SyntaxType.COMPONENT_REFERENCE || (!locIsNull(vFirstCh) && locType(vFirstCh) == SyntaxType.COMPONENT_REFERENCE)) {
                let vIdLoc = locFindDescendant(valueLoc, SyntaxType.IDENTIFIER);
                if (locIsNull(vIdLoc)) vIdLoc = locFindDescendant(valueLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
                let vNameId = !locIsNull(vIdLoc) ? locIntern(pool, vIdLoc) : 0;
                if (vNameId != 0) {
                  let rhsDecl = findComponentDeclInClass(fnClassLoc, vNameId, pool);
                  if (!locIsNull(rhsDecl)) {
                    effectiveDecl = rhsDecl;
                    matchedLocalDecl = true;
                  }
                }
              }
              if (!matchedLocalDecl) {
                let prevDeferRet = this.allowDeferredComprehension;
                this.allowDeferredComprehension = false;
                let rhsExprId = this.exprVisitor.visitLoc(valueLoc);
                this.allowDeferredComprehension = prevDeferRet;
                if (rhsExprId != 0xffffffff) {
                  this.populateEnvFromRecordBinding(env, recClassLoc, rhsExprId, outDecl, valueLoc, pool);
                }
              }
            }
          }
        }
      }
      this.stmtItems.length = start;
    }

    let modLoc = locFindDescendant(effectiveDecl, SyntaxType.MODIFICATION);
    if (!locIsNull(modLoc)) {
      let classModLoc = findClassModificationLoc(modLoc);
      if (!locIsNull(classModLoc)) {
        populateEnvFromClassModLoc(changetype<usize>(env) as u32, classModLoc, pool, this.exprVisitor);
      }
      let bExprLoc = findBindingExpressionLoc(modLoc);
      if (!locIsNull(bExprLoc)) {
        let bExprId = this.exprVisitor.visitLoc(bExprLoc);
        if (bExprId != 0xffffffff) {
          this.populateEnvFromRecordBinding(env, recClassLoc, bExprId, effectiveDecl, modLoc, pool);
        }
      }
    }

    for (let i: u32 = 0; i < fieldCount; i++) {
      let fieldNameId = this.tempBuffer.get(fieldsStart + i);
      if (env.lookup(fieldNameId) == 0xffffffff && !locIsNull(recClassLoc)) {
        let fieldDecl = this.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
        if (!locIsNull(fieldDecl)) {
          let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
          let fBinding = findBindingExpressionLoc(fModLoc);
          if (!locIsNull(fBinding)) {
            let declClassLoc = findEnclosingClassDefinitionLoc(this.rootProgramLoc, fieldDecl);
            if (!locIsNull(declClassLoc)) this.currentClassLoc = declClassLoc;
            let defExprId = this.exprVisitor.visitLoc(fBinding);
            this.currentClassLoc = fnClassLoc;
            if (defExprId != 0xffffffff) {
              let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
              if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !this.exprVisitor.isRealExpr(defExprId)) {
                defExprId = this.exprVisitor.castToReal(defExprId);
              }
              env.bind(fieldNameId, defExprId, false, false);
            }
          }
        }
      }
    }

    let anyBound = false;
    for (let i: u32 = 0; i < fieldCount; i++) {
      if (env.lookup(this.tempBuffer.get(fieldsStart + i)) != 0xffffffff) {
        anyBound = true;
        break;
      }
    }
    this.currentClassLoc = prevClassLoc;
    return anyBound;
  }

  populateEnvFromRecordBinding(
    env: ModificationEnvironment,
    recClassLoc: u64,
    valExprId: u32,
    declLoc: u64,
    modLoc: u64,
    pool: ArenaStringPool,
    depth: i32 = 0
  ): boolean {
    if (valExprId == 0xffffffff || depth > 8) return false;
    let fieldsStart = this.tempBuffer.length;
    let fieldCount = this.collectRecordInputFields(recClassLoc, this.tempBuffer, pool);

    let k = this.dae.getExprKind(valExprId);
    if (k == ExprKind.Call) {
      let fnNameId = this.dae.getExprData1(valExprId);
      let fnClassLoc = this.findClassLoc(this.currentClassLoc, fnNameId, pool);
      if (locIsNull(fnClassLoc)) {
        fnClassLoc = this.findClassLoc(this.rootProgramLoc, fnNameId, pool);
      }
      let resolvedRec = this.resolveRecordClassLoc(recClassLoc, pool);
      let resolvedFn = this.resolveRecordClassLoc(fnClassLoc, pool);
      let isRecCtor = (
        resolvedFn == resolvedRec ||
        this.isClassDerivedFrom(resolvedFn, resolvedRec, pool) ||
        (!locIsNull(resolvedFn) && isRecordClassLoc(resolvedFn)) ||
        (!locIsNull(fnClassLoc) && isRecordClassLoc(fnClassLoc)) ||
        (locIsNull(fnClassLoc) && !locIsNull(resolvedRec) && getPathLastPart(pool, fnNameId) == getClassNameIdLoc(pool, resolvedRec))
      );
      if (isRecCtor) {
        if (!locIsNull(fnClassLoc)) {
          this.populateEnvFromRecordExtendsDefaults(env, fnClassLoc, pool);
        }
        let callArgsLoc = this.getCallArgsLoc(valExprId);
        if (locIsNull(callArgsLoc) && depth == 0) {
          let bExprLoc = findBindingExpressionLoc(modLoc);
          if (!locIsNull(bExprLoc) && !locStartsWith(bExprLoc, "{")) {
            let fcLoc = locType(bExprLoc) == SyntaxType.FUNCTION_CALL ? bExprLoc : locFindDescendant(bExprLoc, SyntaxType.FUNCTION_CALL);
            if (!locIsNull(fcLoc)) {
              let fnRefLoc = locFirstNonEmptyChild(fcLoc);
              let refId = !locIsNull(fnRefLoc) ? locIntern(pool, fnRefLoc) : 0;
              if (refId != 0 && getPathLastPart(pool, refId) == getPathLastPart(pool, fnNameId)) {
                callArgsLoc = locFindDescendant(fcLoc, SyntaxType.FUNCTION_CALL_ARGS);
              }
            }
          }
        }
        let argCount = this.dae.getExprRight(valExprId);
        let posArgCount = !locIsNull(callArgsLoc) ? this.countPositionalCallArgs(callArgsLoc) : argCount;
        if (posArgCount > argCount) posArgCount = argCount;

        let ctorFieldsStart = this.tempBuffer.length;
        let ctorFieldCount = !locIsNull(fnClassLoc)
          ? this.collectRecordInputFields(fnClassLoc, this.tempBuffer, pool)
          : 0;
        let useFieldsStart = ctorFieldCount > 0 ? ctorFieldsStart : fieldsStart;
        let useFieldCount = ctorFieldCount > 0 ? ctorFieldCount : fieldCount;
        let maxArgs = posArgCount < useFieldCount ? posArgCount : useFieldCount;
        for (let i: u32 = 0; i < maxArgs; i++) {
          let argExprId = this.dae.getCallArgExprId(valExprId, i);
          let fieldNameId = this.tempBuffer.get(useFieldsStart + i);
          env.bind(fieldNameId, argExprId, false, false);
        }
        this.tempBuffer.length = ctorFieldsStart;
        if (!locIsNull(callArgsLoc)) {
          this.populateEnvNamedArgs(env, callArgsLoc, pool);
        }

        let prevClassLoc = this.currentClassLoc;
        this.scopeStack.push(0, changetype<usize>(env) as u32);

        for (let i: u32 = 0; i < fieldCount; i++) {
          let fieldNameId = this.tempBuffer.get(fieldsStart + i);
          if (env.lookup(fieldNameId) == 0xffffffff) {
            let fieldDecl: u64 = 0;
            if (!locIsNull(fnClassLoc)) fieldDecl = this.findComponentDeclInClassOrExtends(fnClassLoc, fieldNameId, pool);
            if (locIsNull(fieldDecl) && !locIsNull(recClassLoc)) fieldDecl = this.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
            if (!locIsNull(fieldDecl)) {
              let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
              let fBinding = findBindingExpressionLoc(fModLoc);
              if (!locIsNull(fBinding)) {
                let declClassLoc = findEnclosingClassDefinitionLoc(this.rootProgramLoc, fieldDecl);
                if (!locIsNull(declClassLoc)) this.currentClassLoc = declClassLoc;
                let defExprId = this.exprVisitor.visitLoc(fBinding);
                if (defExprId != 0xffffffff) {
                  let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
                  if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !this.exprVisitor.isRealExpr(defExprId)) {
                    defExprId = this.exprVisitor.castToReal(defExprId);
                  }
                  env.bind(fieldNameId, defExprId, false, false);
                }
                this.currentClassLoc = !locIsNull(fnClassLoc) ? fnClassLoc : recClassLoc;
              }
            }
          }
        }

        this.scopeStack.pop();
        this.currentClassLoc = prevClassLoc;
        this.tempBuffer.length = fieldsStart;
        return true;
      } else if (!locIsNull(fnClassLoc)) {
        let res = this.populateEnvFromFunctionReturnRecord(env, fnClassLoc, recClassLoc, valExprId, fieldsStart, fieldCount, pool);
        this.tempBuffer.length = fieldsStart;
        return res;
      }
      this.tempBuffer.length = fieldsStart;
      return false;
    } else if (k == ExprKind.Name) {
      let srcRecordNameId = this.dae.getExprData1(valExprId);
      let baseSrcNameId = stripTrailingSubscriptsId(pool, srcRecordNameId);
      let srcCompDecl: u64 = 0;
      let isSrcLocalVar = false;
      if (pool.hasDot(baseSrcNameId)) {
        let pkgId = pool.getParentPrefix(baseSrcNameId);
        let compId = getPathLastPart(pool, baseSrcNameId);
        let pkgLoc = this.findClassLoc(this.currentClassLoc, pkgId, pool);
        if (locIsNull(pkgLoc)) pkgLoc = this.findClassLoc(this.rootProgramLoc, pkgId, pool);
        if (!locIsNull(pkgLoc)) {
          srcCompDecl = findComponentDeclInClass(pkgLoc, compId, pool);
        }
      } else {
        srcCompDecl = this.findComponentDeclInClassOrExtends(this.currentClassLoc, baseSrcNameId, pool);
        if (!locIsNull(srcCompDecl)) {
          isSrcLocalVar = true;
        } else {
          srcCompDecl = findComponentDeclInClass(this.rootProgramLoc, baseSrcNameId, pool);
        }
      }

      let srcEnvPtr: u32 = 0;
      if (!isSrcLocalVar && !locIsNull(srcCompDecl)) {
        let srcModLoc = locFindDescendant(srcCompDecl, SyntaxType.MODIFICATION);
        if (!locIsNull(srcModLoc)) {
          let srcClassMod = findClassModificationLoc(srcModLoc);
          if (!locIsNull(srcClassMod)) {
            srcEnvPtr = ModificationEnvironment.create(0);
            populateEnvFromClassModLoc(srcEnvPtr, srcClassMod, pool, this.exprVisitor);
          } else {
            let bExprLoc = findBindingExpressionLoc(srcModLoc);
            if (!locIsNull(bExprLoc)) {
              let bExprId = this.exprVisitor.visitLoc(bExprLoc);
              if (bExprId != 0xffffffff) {
                srcEnvPtr = ModificationEnvironment.create(0);
                this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(srcEnvPtr), recClassLoc, bExprId, declLoc, modLoc, pool, depth + 1);
              }
            }
          }
        }
      }

      let subIdx: i32 = -1;
      if (srcRecordNameId != baseSrcNameId) {
        subIdx = extractTrailingSubscript1D(pool, srcRecordNameId);
      }

      for (let i: u32 = 0; i < fieldCount; i++) {
        let fieldNameId = this.tempBuffer.get(fieldsStart + i);
        let bound = false;
        if (srcEnvPtr != 0) {
          let modVal = changetype<ModificationEnvironment>(srcEnvPtr).lookup(fieldNameId);
          if (modVal == 0xffffffff) {
            modVal = changetype<ModificationEnvironment>(srcEnvPtr).lookupPath(pool, fieldNameId);
          }
          if (modVal != 0xffffffff) {
            if (subIdx > 0 && this.dae.getExprKind(modVal) == ExprKind.ArrayCtor) {
              let ctorCount = getArrayCtorCount(this.dae, modVal);
              if (subIdx <= (ctorCount as i32)) {
                modVal = getArrayCtorElement(this.dae, modVal, (subIdx - 1) as u32);
              }
            }
            env.bind(fieldNameId, modVal, false, false);
            bound = true;
          } else {
            // Field not explicitly overridden in package constant record; look up default in recClassLoc
            let fieldDecl = this.findComponentDeclInClassOrExtends(recClassLoc, fieldNameId, pool);
            if (!locIsNull(fieldDecl)) {
              let fModLoc = locFindDescendant(fieldDecl, SyntaxType.MODIFICATION);
              let fBinding = findBindingExpressionLoc(fModLoc);
              if (!locIsNull(fBinding)) {
                let declClassLoc = findEnclosingClassDefinitionLoc(this.rootProgramLoc, fieldDecl);
                let prevClassLoc = this.currentClassLoc;
                if (!locIsNull(declClassLoc)) this.currentClassLoc = declClassLoc;
                let defExprId = this.exprVisitor.visitLoc(fBinding);
                this.currentClassLoc = prevClassLoc;
                if (defExprId != 0xffffffff) {
                  let typeSpecLoc = locFindDescendant(fieldDecl, SyntaxType.TYPE_SPECIFIER);
                  if (!locIsNull(typeSpecLoc) && locMatches(typeSpecLoc, "Real") && !this.exprVisitor.isRealExpr(defExprId)) {
                    defExprId = this.exprVisitor.castToReal(defExprId);
                  }
                  env.bind(fieldNameId, defExprId, false, false);
                  bound = true;
                }
              }
            }
          }
        }
        if (!bound && env.lookup(fieldNameId) != 0xffffffff) {
          bound = true;
        }
        if (!bound) {
          let srcFieldId = pool.concatIds(srcRecordNameId, fieldNameId);
          let srcExprId = this.dae.addExpression(ExprKind.Name, srcFieldId);
          env.bind(fieldNameId, srcExprId, false, false);
          bound = true;
        }
      }
      this.tempBuffer.length = fieldsStart;
      return true;
    } else if (k == ExprKind.IfElse) {
      let condId = this.dae.getExprData1(valExprId);
      let thenId = this.dae.getExprLeft(valExprId);
      let elseId = this.dae.getExprRight(valExprId);
      let condVal = this.evalCondExpr(condId, 0, false);
      if (condVal == 1) {
        this.tempBuffer.length = fieldsStart;
        return this.populateEnvFromRecordBinding(env, recClassLoc, thenId, declLoc, modLoc, pool, depth + 1);
      } else if (condVal == 0) {
        this.tempBuffer.length = fieldsStart;
        return this.populateEnvFromRecordBinding(env, recClassLoc, elseId, declLoc, modLoc, pool, depth + 1);
      }
      let wm = ModificationEnvironment.getWatermark();
      let tEnvPtr = ModificationEnvironment.create(0);
      let eEnvPtr = ModificationEnvironment.create(0);
      let tEnv = changetype<ModificationEnvironment>(tEnvPtr);
      let eEnv = changetype<ModificationEnvironment>(eEnvPtr);
      let okT = this.populateEnvFromRecordBinding(tEnv, recClassLoc, thenId, declLoc, modLoc, pool, depth + 1);
      let okE = this.populateEnvFromRecordBinding(eEnv, recClassLoc, elseId, declLoc, modLoc, pool, depth + 1);
      let boundAny = false;
      if (okT && okE) {
        for (let i: u32 = 0; i < fieldCount; i++) {
          let fId = this.tempBuffer.get(fieldsStart + i);
          let tv = tEnv.lookup(fId);
          let ev = eEnv.lookup(fId);
          if (tv != 0xffffffff && ev != 0xffffffff) {
            let combined = tv == ev ? tv : this.dae.addExpression(ExprKind.IfElse, condId, tv, ev);
            env.bind(fId, combined, false, false);
            boundAny = true;
          }
        }
      }
      ModificationEnvironment.restoreWatermark(wm);
      this.tempBuffer.length = fieldsStart;
      return boundAny;
    }
    this.tempBuffer.length = fieldsStart;
    return false;
  }

  bindFunctionInputIfAny(
    clauseLoc: u64,
    inIdx: u32,
    argCount: u32,
    callExprId: u32,
    fnEnv: ModificationEnvironment,
    pool: ArenaStringPool
  ): u32 {
    let isInput = false;
    let tpLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
    if (!locIsNull(tpLoc)) {
      if (locMatches(tpLoc, "input")) {
        isInput = true;
      } else {
        let tpChild = locFirstChild(tpLoc);
        while (!locIsNull(tpChild)) {
          let t = locType(tpChild);
          if (t == SyntaxType.TOKEN_INPUT || locMatches(tpChild, "input")) {
            isInput = true;
            break;
          }
          tpChild = locNextSibling(tpChild);
        }
      }
    }
    if (!isInput && (locStartsWith(clauseLoc, "input") || locMatches(clauseLoc, "input") || !locIsNull(locFindDescendant(clauseLoc, SyntaxType.TOKEN_INPUT)))) {
      isInput = true;
    }
    if (!isInput) return inIdx;
    let listLoc = locFindDescendant(clauseLoc, SyntaxType.COMPONENT_LIST);
    let target = !locIsNull(listLoc) ? locFirstChild(listLoc) : locFindDescendant(clauseLoc, SyntaxType.COMPONENT_DECLARATION);
    while (!locIsNull(target)) {
      let tt = locType(target);
      if (tt == SyntaxType.COMPONENT_DECLARATION || tt == SyntaxType.COMPONENT_DECLARATION1) {
        let idLoc = locFindDescendant(target, SyntaxType.IDENTIFIER);
        if (locIsNull(idLoc)) idLoc = locFindDescendant(target, SyntaxType.TOKEN_IDENTIFIER_ALT);
        let inIdentId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;
        if (inIdentId != 0 && inIdx < argCount) {
          let argExprId = this.dae.getCallArgExprId(callExprId, inIdx);
          if (argExprId != 0xffffffff) {
            if (this.dae.getExprKind(argExprId) != ExprKind.IntLiteral) {
              let constVal = this.evalConstIntArg(argExprId);
              if (constVal >= 0) {
                argExprId = this.dae.addIntLiteral(constVal);
              }
            }
            fnEnv.bind(inIdentId, argExprId, false, false);
          }
          inIdx++;
        }
      }
      target = locNextSibling(target);
    }
    return inIdx;
  }

  bindFunctionInputs(loc: u64, inIdx: u32, argCount: u32, callExprId: u32, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
    if (locIsNull(loc) || maxDepth <= 0 || inIdx >= argCount) return inIdx;
    let ch = locFirstChild(loc);
    while (!locIsNull(ch) && inIdx < argCount) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        inIdx = this.bindFunctionInputIfAny(ch, inIdx, argCount, callExprId, fnEnv, pool);
      } else if (t != SyntaxType.CLASS_DEFINITION) {
        inIdx = this.bindFunctionInputs(ch, inIdx, argCount, callExprId, fnEnv, pool, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
    return inIdx;
  }

  private findTypeArraySubscriptsInParent(parentLoc: u64, ownerClsLoc: u64, pool: ArenaStringPool, depth: i32): u64 {
    if (locIsNull(parentLoc) || depth <= 0) return 0;
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.EXTENDS_CLAUSE) {
        let baseTs = locFindDescendant(ch, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseTs)) baseTs = locFindDescendant(ch, SyntaxType.NAME);
        if (!locIsNull(baseTs) &&
            !locMatches(baseTs, "Real") && !locMatches(baseTs, "Integer") &&
            !locMatches(baseTs, "Boolean") && !locMatches(baseTs, "String")) {
          let baseId = locIntern(pool, baseTs);
          let baseCls = this.findClassLoc(ownerClsLoc, baseId, pool);
          if (locIsNull(baseCls)) baseCls = this.findClassLoc(this.rootProgramLoc, baseId, pool);
          if (!locIsNull(baseCls) && baseCls != ownerClsLoc) {
            let sub = this.findTypeArraySubscriptsLoc(baseCls, pool, depth - 1);
            if (!locIsNull(sub)) return sub;
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.EQUATION_SECTION &&
                 t != SyntaxType.ALGORITHM_SECTION && t != SyntaxType.ANNOTATION_CLAUSE) {
        let sub = this.findTypeArraySubscriptsInParent(ch, ownerClsLoc, pool, depth);
        if (!locIsNull(sub)) return sub;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  findTypeArraySubscriptsLoc(typeClsLoc: u64, pool: ArenaStringPool, depth: i32 = 6): u64 {
    if (locIsNull(typeClsLoc) || depth <= 0) return 0;
    let shortSpec = this.findShortClassSpecifier(typeClsLoc);
    if (!locIsNull(shortSpec)) {
      let sub = locFindDescendant(shortSpec, SyntaxType.ARRAY_SUBSCRIPTS);
      if (!locIsNull(sub)) return sub;
      let baseTs = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (!locIsNull(baseTs) &&
          !locMatches(baseTs, "Real") && !locMatches(baseTs, "Integer") &&
          !locMatches(baseTs, "Boolean") && !locMatches(baseTs, "String")) {
        let baseId = locIntern(pool, baseTs);
        let baseCls = this.findClassLoc(typeClsLoc, baseId, pool);
        if (locIsNull(baseCls)) baseCls = this.findClassLoc(this.rootProgramLoc, baseId, pool);
        if (!locIsNull(baseCls) && baseCls != typeClsLoc) {
          return this.findTypeArraySubscriptsLoc(baseCls, pool, depth - 1);
        }
      }
      return 0;
    }
    if (isTypeClassLoc(typeClsLoc) && !isRecordClassLoc(typeClsLoc) && !isConnectorClassLoc(typeClsLoc)) {
      let compLoc = findCompositionLoc(typeClsLoc);
      if (!locIsNull(compLoc)) {
        return this.findTypeArraySubscriptsInParent(compLoc, typeClsLoc, pool, depth);
      }
    }
    return 0;
  }

  resolveFunctionOutputDim(fnClassLoc: u64, declSubLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 {
    if (locIsNull(fnClassLoc) || locIsNull(declSubLoc) || callExprId >= this.dae.exprCount || this.evalDimDepth >= 8) return 0;
    this.evalDimDepth++;
    let argCount = this.dae.getExprRight(callExprId);
    let fnEnvPtr = ModificationEnvironment.create(0);
    let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);

    this.bindFunctionInputs(fnClassLoc, 0, argCount, callExprId, fnEnv, pool);

    let prevCls = this.currentClassLoc;
    this.currentClassLoc = fnClassLoc;
    this.scopeStack.push(0, fnEnvPtr, 0, 1);
    let dims = parseArrayDimensionsLoc(declSubLoc, this.dae, pool, 0, this.scopeStackPtr as usize);
    this.scopeStack.pop();
    this.currentClassLoc = prevCls;
    this.evalDimDepth--;

    if (dims != 0 && dims != 0xffffffffffffffff) {
      return dims;
    }
    return 0;
  }

  resolveFunctionOutputDimsFromBinding(fnClassLoc: u64, outDeclLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 {
    if (locIsNull(fnClassLoc) || locIsNull(outDeclLoc) || callExprId >= this.dae.exprCount || this.evalDimDepth >= 8) return 0;
    this.evalDimDepth++;
    let modLoc = locFindChild(outDeclLoc, SyntaxType.MODIFICATION);
    if (locIsNull(modLoc)) modLoc = locFindDescendant(outDeclLoc, SyntaxType.MODIFICATION);
    if (locIsNull(modLoc)) { this.evalDimDepth--; return 0; }
    let modExprLoc = locFindChild(modLoc, SyntaxType.MODIFICATION_EXPRESSION);
    if (locIsNull(modExprLoc)) modExprLoc = locFindDescendant(modLoc, SyntaxType.MODIFICATION_EXPRESSION);
    if (locIsNull(modExprLoc)) { this.evalDimDepth--; return 0; }
    let exprLoc = locFindChild(modExprLoc, SyntaxType.EXPRESSION);
    if (locIsNull(exprLoc)) exprLoc = modExprLoc;

    let argCount = this.dae.getExprRight(callExprId);
    let fnEnvPtr = ModificationEnvironment.create(0);
    let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);
    this.bindFunctionInputs(fnClassLoc, 0, argCount, callExprId, fnEnv, pool);
    let prevCls = this.currentClassLoc;
    this.currentClassLoc = fnClassLoc;
    this.scopeStack.push(0, fnEnvPtr, 0, 1);
    let valId = this.exprVisitor.visitLoc(exprLoc);
    let dims: u64 = 0;
    if (valId != 0xffffffff) {
      if (this.dae.getExprKind(valId) == ExprKind.IfElse) {
        let condId = this.dae.getExprData1(valId);
        let condVal = this.evalCondExpr(condId);
        if (condVal == 1) {
          dims = getExprDimensions(this.dae, this.dae.getExprLeft(valId), pool, changetype<usize>(this));
        } else if (condVal == 0) {
          dims = getExprDimensions(this.dae, this.dae.getExprRight(valId), pool, changetype<usize>(this));
        }
      }
      if (dims == 0) {
        dims = getExprDimensions(this.dae, valId, pool, changetype<usize>(this));
      }
    }
    this.scopeStack.pop();
    this.currentClassLoc = prevCls;
    this.evalDimDepth--;
    return dims;
  }

  bindFunctionInputInts(loc: u64, inIdx: u32, argVals: Array<i32>, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 {
    if (locIsNull(loc) || maxDepth <= 0 || (inIdx as i32) >= argVals.length) return inIdx;
    let ch = locFirstChild(loc);
    while (!locIsNull(ch) && (inIdx as i32) < argVals.length) {
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
        let isInput = false;
        let tpLoc = locFindDescendant(ch, SyntaxType.TYPE_PREFIX);
        if (!locIsNull(tpLoc)) {
          if (locMatches(tpLoc, "input") || !locIsNull(locFindDescendant(tpLoc, SyntaxType.TOKEN_INPUT))) isInput = true;
        }
        if (!isInput && (locStartsWith(ch, "input") || !locIsNull(locFindDescendant(ch, SyntaxType.TOKEN_INPUT)))) isInput = true;
        if (isInput) {
          let listLoc = locFindDescendant(ch, SyntaxType.COMPONENT_LIST);
          let target = !locIsNull(listLoc) ? locFirstChild(listLoc) : locFindDescendant(ch, SyntaxType.COMPONENT_DECLARATION);
          while (!locIsNull(target) && (inIdx as i32) < argVals.length) {
            let tt = locType(target);
            if (tt == SyntaxType.COMPONENT_DECLARATION || tt == SyntaxType.COMPONENT_DECLARATION1) {
              let idLoc = locFindDescendant(target, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(target, SyntaxType.TOKEN_IDENTIFIER_ALT);
              let inIdentId = !locIsNull(idLoc) ? locIntern(pool, idLoc) : 0;
              if (inIdentId != 0) {
                fnEnv.bind(inIdentId, this.dae.addIntLiteral(argVals[inIdx as i32]), false, false);
                inIdx++;
              }
            }
            target = locNextSibling(target);
          }
        }
      } else if (t != SyntaxType.CLASS_DEFINITION) {
        inIdx = this.bindFunctionInputInts(ch, inIdx, argVals, fnEnv, pool, maxDepth - 1);
      }
      ch = locNextSibling(ch);
    }
    return inIdx;
  }

  evalUserIntFunction(fnNameId: u32, argVals: Array<i32>, pool: ArenaStringPool, depth: i32 = 0): i32 {
    if (depth >= 8) return -1;
    let fnLoc = this.findClassLoc(this.currentClassLoc, fnNameId, pool);
    if (locIsNull(fnLoc)) fnLoc = this.findClassLoc(this.rootProgramLoc, fnNameId, pool);
    if (locIsNull(fnLoc)) return -1;

    let outDecl = findFunctionOutputCompDecl(fnLoc, pool);
    if (locIsNull(outDecl)) return -1;
    let outIdLoc = locFindDescendant(outDecl, SyntaxType.IDENTIFIER);
    if (locIsNull(outIdLoc)) outIdLoc = locFindDescendant(outDecl, SyntaxType.TOKEN_IDENTIFIER_ALT);
    let outVarNameId = !locIsNull(outIdLoc) ? locIntern(pool, outIdLoc) : 0;
    if (outVarNameId == 0) return -1;

    let fnEnvPtr = ModificationEnvironment.create(0);
    let fnEnv = changetype<ModificationEnvironment>(fnEnvPtr);
    this.bindFunctionInputInts(fnLoc, 0, argVals, fnEnv, pool);
    this.scopeStack.push(0, fnEnvPtr, 0, 1);

    let algSec = locFindDescendant(fnLoc, SyntaxType.ALGORITHM_SECTION);
    if (!locIsNull(algSec)) {
      let start = this.stmtItems.length;
      this.collectStmtItems(algSec);
      let end = this.stmtItems.length;
      for (let i = start; i < end; i += 2) {
        let it = this.stmtItemAt(i);
        let asgLoc: u64 = locType(it) == SyntaxType.ASSIGNMENT_STATEMENT ? it : locFindDescendant(it, SyntaxType.ASSIGNMENT_STATEMENT);
        if (!locIsNull(asgLoc)) {
          let asgStart = this.stmtItems.length;
          this.collectStmtItems(asgLoc);
          let asgEnd = this.stmtItems.length;
          let targetLoc: u64 = 0;
          let valueLoc: u64 = 0;
          let seenAssign = false;
          for (let j = asgStart; j < asgEnd; j += 2) {
            let item = this.stmtItemAt(j);
            let tt = locType(item);
            if (locMatches(item, ":=")) seenAssign = true;
            else if (!seenAssign && tt == SyntaxType.COMPONENT_REFERENCE) targetLoc = item;
            else if (seenAssign && valueLoc == 0) valueLoc = item;
          }
          this.stmtItems.length = asgStart;
          if (targetLoc != 0 && valueLoc != 0) {
            let tBaseLoc = locFindDescendant(targetLoc, SyntaxType.IDENTIFIER);
            if (locIsNull(tBaseLoc)) tBaseLoc = locFindDescendant(targetLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
            let tBaseNameId = !locIsNull(tBaseLoc) ? locIntern(pool, tBaseLoc) : 0;
            if (tBaseNameId != 0) {
              let vText = SourceTextView.at(locBytes(valueLoc), locByteLen(valueLoc), isActiveUtf16());
              let vRes = evalDimExpr(this.dae, pool, vText, 0, vText.charCount, 0, this.scopeStackPtr as usize);
              if (vRes >= 0) {
                fnEnv.bind(tBaseNameId, this.dae.addIntLiteral(vRes), false, false);
              }
            }
          }
        }
      }
      this.stmtItems.length = start;
    }

    let outExpr = this.scopeStack.lookup(outVarNameId);
    this.scopeStack.pop();
    if (outExpr != 0xffffffff && this.dae.getExprKind(outExpr) == ExprKind.IntLiteral) {
      return this.dae.getExprData1(outExpr) as i32;
    }
    return -1;
  }

  exprDependsOnContinuous(exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean {
    if (exprId >= this.dae.exprCount || depth > 30) return false;
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
      return false;
    }
    if (k == ExprKind.Name) {
      let nameId = this.dae.getExprData1(exprId);
      if (pool.isTime(nameId)) return true;
      let vIdx = this.dae.lookupVariableByName(nameId);
      if (vIdx >= 0) {
        let v = VarAccessor.at(this.dae.getVarData(), vIdx as u32).variability;
        if (v == (Variability.Continuous as i32) || v == (Variability.Discrete as i32)) {
          return true;
        }
      }
      return false;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate) {
      return this.exprDependsOnContinuous(this.dae.getExprLeft(exprId), pool, depth + 1);
    }
    if (k == ExprKind.Der || k == ExprKind.Pre) {
      return this.exprDependsOnContinuous(this.dae.getExprData1(exprId), pool, depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return this.exprDependsOnContinuous(this.dae.getExprData1(exprId), pool, depth + 1) ||
             this.exprDependsOnContinuous(this.dae.getExprLeft(exprId), pool, depth + 1) ||
             this.exprDependsOnContinuous(this.dae.getExprRight(exprId), pool, depth + 1);
    }
    if (k == ExprKind.Binary) {
      return this.exprDependsOnContinuous(this.dae.getExprLeft(exprId), pool, depth + 1) ||
             this.exprDependsOnContinuous(this.dae.getExprRight(exprId), pool, depth + 1);
    }
    if (k == ExprKind.Call) {
      let argCount = this.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < argCount; i++) {
        let argId = this.dae.getCallArgExprId(exprId, i);
        if (this.exprDependsOnContinuous(argId, pool, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.ArrayCtor) {
      let count = getArrayCtorCount(this.dae, exprId);
      for (let i: u32 = 0; i < count; i++) {
        let elemId = getArrayCtorElement(this.dae, exprId, i);
        if (this.exprDependsOnContinuous(elemId, pool, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

  exprContainsNameRef(exprId: u32, depth: i32 = 0): boolean {
    if (exprId == 0xffffffff || exprId >= this.dae.exprCount || depth > 30) return false;
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.Name) return true;
    if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
      return false;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate) {
      return this.exprContainsNameRef(this.dae.getExprLeft(exprId), depth + 1);
    }
    if (k == ExprKind.Der || k == ExprKind.Pre) {
      return this.exprContainsNameRef(this.dae.getExprData1(exprId), depth + 1);
    }
    if (k == ExprKind.Binary) {
      return this.exprContainsNameRef(this.dae.getExprLeft(exprId), depth + 1) ||
             this.exprContainsNameRef(this.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return this.exprContainsNameRef(this.dae.getExprData1(exprId), depth + 1) ||
             this.exprContainsNameRef(this.dae.getExprLeft(exprId), depth + 1) ||
             this.exprContainsNameRef(this.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.Range) {
      let stepId = this.dae.getExprLeft(exprId);
      let endId = this.dae.getExprRight(exprId);
      return this.exprContainsNameRef(this.dae.getExprData1(exprId), depth + 1) ||
             (stepId != 0xffffffff && this.exprContainsNameRef(stepId, depth + 1)) ||
             (endId != 0xffffffff && this.exprContainsNameRef(endId, depth + 1));
    }
    if (k == ExprKind.Subscript) {
      if (this.exprContainsNameRef(this.dae.getExprData1(exprId), depth + 1)) return true;
      let subCount = this.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < subCount; i++) {
        let subId = i == 0 ? this.dae.getExprLeft(exprId) : this.dae.getExprLeft(exprId + i);
        if (this.exprContainsNameRef(subId, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Call) {
      let argCount = this.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < argCount; i++) {
        let argId = this.dae.getCallArgExprId(exprId, i);
        if (this.exprContainsNameRef(argId, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.ArrayCtor) {
      let count = getArrayCtorCount(this.dae, exprId);
      for (let i: u32 = 0; i < count; i++) {
        let elemId = getArrayCtorElement(this.dae, exprId, i);
        if (this.exprContainsNameRef(elemId, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Tuple) {
      return this.exprContainsNameRef(this.dae.getExprLeft(exprId), depth + 1);
    }
    return false;
  }

  exprContainsTime(exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean {
    if (exprId >= this.dae.exprCount || depth > 30) return false;
    let k = this.dae.getExprKind(exprId);
    if (k == ExprKind.IntLiteral || k == ExprKind.RealLiteral || k == ExprKind.BoolLiteral || k == ExprKind.StringLiteral || k == ExprKind.EnumLiteral) {
      return false;
    }
    if (k == ExprKind.Name) {
      return pool.isTime(this.dae.getExprData1(exprId));
    }
    if (k == ExprKind.Unary) {
      return this.exprContainsTime(this.dae.getExprLeft(exprId), pool, depth + 1);
    }
    if (k == ExprKind.Binary) {
      return this.exprContainsTime(this.dae.getExprLeft(exprId), pool, depth + 1) ||
             this.exprContainsTime(this.dae.getExprRight(exprId), pool, depth + 1);
    }
    if (k == ExprKind.Call) {
      let argCount = this.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < argCount; i++) {
        let argId = this.dae.getCallArgExprId(exprId, i);
        if (this.exprContainsTime(argId, pool, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.ArrayCtor) {
      let count = getArrayCtorCount(this.dae, exprId);
      for (let i: u32 = 0; i < count; i++) {
        let elemId = getArrayCtorElement(this.dae, exprId, i);
        if (this.exprContainsTime(elemId, pool, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

  isRecordPrefix(prefixId: u32): boolean {
    if (prefixId == 0) return false;
    let pool = this.dae.getStringPool();
    let vCount = this.dae.varCount;
    for (let i: u32 = 0; i < vCount; i++) {
      let vNameId = this.dae.getVarNameId(i);
      if (pool.hasPrefix(vNameId, prefixId)) {
        return true;
      }
    }
    return false;
  }

  emitRecordExpandedEquation(lNameId: u32, rhs: u32, isInitial: boolean): u32 {
    let pool = this.dae.getStringPool();
    let rKind = this.dae.getExprKind(rhs);
    let count: u32 = 0;

    if (this.isOmcCompatibility && isOmcNewInst() && this.isComplexComponent(lNameId) && rKind != ExprKind.ArrayCtor) {
      let rhsEmit = rhs;
      if (rKind != ExprKind.Call && rKind != ExprKind.Name && this.exprVisitor.inferComplexTypeId(rhs) == 0) {
        let isNumLit = rKind == ExprKind.RealLiteral || rKind == ExprKind.IntLiteral;
        rhsEmit = this.exprVisitor.isRealExpr(rhs) ? rhs : this.exprVisitor.castToReal(rhs);
        let zeroLit = this.dae.addRealLiteral(0.0);
        let fromRealId = isNumLit
          ? internStaticString(pool, "Complex")
          : internStaticString(pool, "Complex.'constructor'.fromReal");
        rhsEmit = this.dae.addExpression(ExprKind.Call, fromRealId, rhsEmit, 2);
        this.dae.addExpression(ExprKind.Tuple, 0, zeroLit, 0);
      }
      let eqIdx = this.dae.addEquation(
        isInitial ? EqKind.InitialSimple : EqKind.Simple,
        this.dae.addExpression(ExprKind.Name, lNameId),
        rhsEmit,
        isInitial ? (FLAG_EQ_INITIAL as u32) : 0
      );
      this.recordEqDesc(eqIdx);
      return 1;
    }

    if (rKind == ExprKind.Name) {
      let rNameId = this.dae.getExprData1(rhs);
      if (this.dae.lookupVariableByName(rNameId) == -1) {
        rNameId = this.resolveOuterToInner(pool, rNameId);
      }
      let vCount = this.dae.varCount;
      for (let v: u32 = 0; v < vCount; v++) {
        let vNameId = this.dae.getVarNameId(v);
        if (pool.hasPrefix(vNameId, lNameId)) {
          let suffId = pool.getSuffixAfterPrefix(vNameId, lNameId);
          let targetRNameId = pool.concatIds(rNameId, suffId);
          let lFieldExpr = this.dae.addExpression(ExprKind.Name, vNameId);
          let rFieldExpr = this.dae.addExpression(ExprKind.Name, targetRNameId);
          count += this.emitExpandedEquation(lFieldExpr, rFieldExpr, isInitial);
        }
      }
      return count;
    }

    if (rKind == ExprKind.Call) {
      let callFnNameId = this.dae.getExprData1(rhs);
      let recClassLoc = this.findClassLoc(this.currentClassLoc, callFnNameId, pool);
      if (locIsNull(recClassLoc)) {
        recClassLoc = this.findClassLoc(this.rootProgramLoc, callFnNameId, pool);
      }
      let complexNameId = internStaticString(pool, "Complex");
      let isComplexCtor =
        poolMatchesSimple(pool, callFnNameId, "Complex") ||
        (!locIsNull(recClassLoc) && isOperatorRecordClassLoc(recClassLoc) && getClassNameIdLoc(pool, recClassLoc) == complexNameId);
      if (this.isOmcCompatibility && isOmcNewInst() && isComplexCtor) {
        let callArgCount = this.dae.getExprRight(rhs);
        let rhsEmit = rhs;
        if (callArgCount >= 1) {
          let a0 = this.dae.getCallArgExprId(rhs, 0);
          let a1 = callArgCount >= 2 ? this.dae.getCallArgExprId(rhs, 1) : this.dae.addRealLiteral(0.0);
          let k0 = this.dae.getExprKind(a0);
          let k1 = this.dae.getExprKind(a1);
          let isLitPair =
            (k0 == ExprKind.IntLiteral || k0 == ExprKind.RealLiteral) &&
            (k1 == ExprKind.IntLiteral || k1 == ExprKind.RealLiteral);
          if (!isLitPair || callArgCount == 1) {
            let ctorFnId = internStaticString(pool, "Complex.'constructor'.fromReal");
            let r0 = this.exprVisitor.isRealExpr(a0) ? a0 : this.exprVisitor.castToReal(a0);
            let r1 = this.exprVisitor.isRealExpr(a1) ? a1 : this.exprVisitor.castToReal(a1);
            rhsEmit = this.dae.addExpression(ExprKind.Call, ctorFnId, r0, 2);
            this.dae.addExpression(ExprKind.Tuple, 0, r1, 0);
          }
        }
        this.dae.addEquation(
          isInitial ? EqKind.InitialSimple : EqKind.Simple,
          this.dae.addExpression(ExprKind.Name, lNameId),
          rhsEmit,
          isInitial ? (FLAG_EQ_INITIAL as u32) : 0
        );
        return 1;
      }
      if (!locIsNull(recClassLoc) && isRecordClassLoc(recClassLoc)) {
        let fieldsStart = this.tempBuffer.length;
        let fieldCount = this.collectRecordInputFields(recClassLoc, this.tempBuffer, pool);

        let tempEnvPtr = ModificationEnvironment.create(0);
        let tempEnvObj = changetype<ModificationEnvironment>(tempEnvPtr);
        let callArgsLoc: u64 = 0;
        if (!locIsNull(this.curEqLoc)) {
          let rhsLoc = locFindChild(this.curEqLoc, SyntaxType.EXPRESSION);
          if (!locIsNull(rhsLoc)) callArgsLoc = locFindDescendant(rhsLoc, SyntaxType.FUNCTION_CALL_ARGS);
        }
        if (!locIsNull(callArgsLoc)) {
          this.populateEnvNamedArgs(tempEnvObj, callArgsLoc, pool);
        }

        let callArgCount = this.dae.getExprRight(rhs);
        for (let i: u32 = 0; i < fieldCount; i++) {
          let fieldNameId = this.tempBuffer.get(fieldsStart + i);
          let lVarNameId = pool.concatIds(lNameId, fieldNameId);
          let argExprId = tempEnvObj.lookup(fieldNameId);
          if (argExprId == 0xffffffff && i < callArgCount) {
            argExprId = this.dae.getCallArgExprId(rhs, i);
          }
          if (argExprId != 0xffffffff) {
            let lFieldExpr = this.dae.addExpression(ExprKind.Name, lVarNameId);
            count += this.emitExpandedEquation(lFieldExpr, argExprId, isInitial);
          }
        }
        this.tempBuffer.length = fieldsStart;
        return count;
      }
      this.dae.addEquation(
        isInitial ? EqKind.InitialSimple : EqKind.Simple,
        this.dae.addExpression(ExprKind.Name, lNameId),
        rhs,
        isInitial ? (FLAG_EQ_INITIAL as u32) : 0
      );
      return 1;
    }

    if (rKind == ExprKind.ArrayCtor) {
      let ctorCount = getArrayCtorCount(this.dae, rhs);
      for (let i: u32 = 1; i <= ctorCount; i++) {
        let elemPrefix = concatArrayIndex1D(pool, lNameId, i);
        let elemRhs = getArrayCtorElement(this.dae, rhs, i - 1);
        count += this.emitRecordExpandedEquation(elemPrefix, elemRhs, isInitial);
      }
      return count;
    }

    return 0;
  }

  instantiateExtendsClause(extLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false): u32 {
    let ext = CstNodeView.at(extLoc);
    let baseNameNode = locFindChild(extLoc, SyntaxType.TYPE_SPECIFIER);
    if (locIsNull(baseNameNode)) baseNameNode = locFindChild(extLoc, SyntaxType.NAME);
    if (locIsNull(baseNameNode)) baseNameNode = ext.findDescendantLoc(SyntaxType.TYPE_SPECIFIER);
    if (locIsNull(baseNameNode)) baseNameNode = ext.findDescendantLoc(SyntaxType.NAME);
    if (!locIsNull(baseNameNode)) {
      let baseNameId = locIntern(pool, baseNameNode);
      let baseClassLoc: u64 = this.findClassLoc(this.currentClassLoc, baseNameId, pool);
      if (!locIsNull(baseClassLoc)) {
        let extEnvPtr: u32 = 0;
        let extModCur = findClassModificationLoc(extLoc);
        if (!locIsNull(extModCur)) {
          extEnvPtr = ModificationEnvironment.create(this.scopeStack.currentEnvPtrForPrefix(prefixPathId));
          let prevExtPrefix = this.exprVisitor.prefixHash;
          this.exprVisitor.prefixHash = prefixPathId;
          populateEnvFromClassModLoc(extEnvPtr, extModCur, pool, this.exprVisitor, true);
          this.exprVisitor.prefixHash = prevExtPrefix;
        }
        extEnvPtr = this.collectBodyCompRedeclareBreaks(this.currentClassLoc, pool, extEnvPtr);

        this.derivedClassLocStackLo.push(this.currentClassLoc as u32);
        this.derivedClassLocStackHi.push((this.currentClassLoc >> 32) as u32);
        this.scopeStack.push(0, extEnvPtr, prefixPathId, 0);
        let added = this.instantiateClassLoc(baseClassLoc, prefixPathId, isTopLevelInterface, parentCausality, isSectionProtected);
        this.scopeStack.pop();
        this.derivedClassLocStackLo.length--;
        this.derivedClassLocStackHi.length--;
        return added;
      }
    }
    return 0;
  }

  findClauseSubscripts(clauseLoc: u64, maxDepth: i32 = 6): u64 {
    if (locIsNull(clauseLoc) || maxDepth <= 0) return 0;
    let curr = locFirstChild(clauseLoc);
    while (!locIsNull(curr)) {
      let t = locType(curr);
      if (
        t == SyntaxType.COMPONENT_LIST ||
        t == SyntaxType.COMPONENT_DECLARATION ||
        t == SyntaxType.COMPONENT_DECLARATION1 ||
        t == SyntaxType.DECLARATION
      ) {
        return 0;
      }
      if (t == SyntaxType.ARRAY_SUBSCRIPTS) {
        return curr;
      }
      let found = this.findClauseSubscripts(curr, maxDepth - 1);
      if (!locIsNull(found)) return found;
      curr = locNextSibling(curr);
    }
    return 0;
  }

  findDeclarationSubscripts(declLoc: u64): u64 {
    if (locIsNull(declLoc)) return 0;
    if (locType(declLoc) == SyntaxType.COMPONENT_DECLARATION || locType(declLoc) == SyntaxType.COMPONENT_DECLARATION1) {
      let innerDecl = locFindChild(declLoc, SyntaxType.DECLARATION);
      if (locIsNull(innerDecl)) innerDecl = locFindDescendant(declLoc, SyntaxType.DECLARATION);
      if (!locIsNull(innerDecl)) declLoc = innerDecl;
    }
    let ch = locFirstChild(declLoc);
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.MODIFICATION || t == SyntaxType.MODIFICATION_EXPRESSION || t == SyntaxType._MODIFICATION_) {
        return 0;
      }
      if (t == SyntaxType.ARRAY_SUBSCRIPTS && locLen(ch) > 0) {
        return ch;
      }
      if (t == SyntaxType._ARRAY_SUBSCRIPTS_ && locLen(ch) > 0) {
        let sub = locFindChild(ch, SyntaxType.ARRAY_SUBSCRIPTS);
        return !locIsNull(sub) ? sub : ch;
      }
      ch = locNextSibling(ch);
    }
    return 0;
  }

  findShortClassSpecifier(specLoc: u64, maxDepth: i32 = 4): u64 {
    if (locIsNull(specLoc) || maxDepth <= 0) return 0;
    let curr = locFirstChild(specLoc);
    while (!locIsNull(curr)) {
      let t = locType(curr);
      if (t == SyntaxType.SHORT_CLASS_SPECIFIER) {
        return curr;
      }
      if (t == SyntaxType.LONG_CLASS_SPECIFIER || t == SyntaxType.COMPOSITION) {
        return 0;
      }
      let found = this.findShortClassSpecifier(curr, maxDepth - 1);
      if (!locIsNull(found)) return found;
      curr = locNextSibling(curr);
    }
    return 0;
  }

  private mergeSubtypeAttributesFromMod(modLoc: u64): void {
    let qid = extractModQuantity(modLoc, this.exprVisitor);
    if (qid != 0xffffffff && this.curSubtypeQuantityId == 0xffffffff) this.curSubtypeQuantityId = qid;
    let uid = extractModUnit(modLoc, this.exprVisitor);
    if (uid != 0xffffffff && this.curSubtypeUnitId == 0xffffffff) this.curSubtypeUnitId = uid;
    let sid = extractModStart(modLoc, this.exprVisitor);
    if (sid != 0xffffffff && this.curSubtypeStartId == 0xffffffff) this.curSubtypeStartId = sid;
    let fid = extractModFixed(modLoc, this.exprVisitor);
    if (fid != 0xffffffff && this.curSubtypeFixedId == 0xffffffff) this.curSubtypeFixedId = fid;
    let minId = extractModMin(modLoc, this.exprVisitor);
    if (minId != 0xffffffff && this.curSubtypeMinId == 0xffffffff) this.curSubtypeMinId = minId;
    let maxId = extractModMax(modLoc, this.exprVisitor);
    if (maxId != 0xffffffff && this.curSubtypeMaxId == 0xffffffff) this.curSubtypeMaxId = maxId;
    let nomId = extractModNominal(modLoc, this.exprVisitor);
    if (nomId != 0xffffffff && this.curSubtypeNominalId == 0xffffffff) this.curSubtypeNominalId = nomId;
    let duId = extractModDisplayUnit(modLoc, this.exprVisitor);
    if (duId != 0xffffffff && this.curSubtypeDisplayUnitId == 0xffffffff) this.curSubtypeDisplayUnitId = duId;
  }

  private applyClausePrefixNodes(prefixLoc: u64, onlyIfLocalCausality: boolean, checkSelfText: boolean): void {
    if (locIsNull(prefixLoc)) return;
    let child = locFirstChild(prefixLoc);
    while (!locIsNull(child)) {
      let t = locType(child);
      if (t == SyntaxType.TOKEN_PARAMETER || locMatches(child, "parameter")) {
        this.clauseVariability = Variability.Parameter;
      } else if (t == SyntaxType.TOKEN_CONSTANT || locMatches(child, "constant")) {
        this.clauseVariability = Variability.Constant;
      } else if (t == SyntaxType.TOKEN_DISCRETE || locMatches(child, "discrete")) {
        this.clauseVariability = Variability.Discrete;
      } else if (t == SyntaxType.TOKEN_INPUT || locMatches(child, "input")) {
        if (!onlyIfLocalCausality || this.clauseCausality == (Causality.Local as i32)) this.clauseCausality = Causality.Input;
      } else if (t == SyntaxType.TOKEN_OUTPUT || locMatches(child, "output")) {
        if (!onlyIfLocalCausality || this.clauseCausality == (Causality.Local as i32)) this.clauseCausality = Causality.Output;
      } else if (t == SyntaxType.TOKEN_FLOW || locMatches(child, "flow")) {
        this.clauseVarFlags |= FLAG_VAR_FLOW;
      } else if (t == SyntaxType.TOKEN_STREAM || locMatches(child, "stream")) {
        this.clauseVarFlags |= FLAG_VAR_STREAM;
      }
      child = locNextSibling(child);
    }
    if (checkSelfText) {
      if (locMatches(prefixLoc, "parameter")) {
        this.clauseVariability = Variability.Parameter;
      } else if (locMatches(prefixLoc, "constant")) {
        this.clauseVariability = Variability.Constant;
      } else if (locMatches(prefixLoc, "discrete")) {
        this.clauseVariability = Variability.Discrete;
      } else if (locMatches(prefixLoc, "input")) {
        if (!onlyIfLocalCausality || this.clauseCausality == (Causality.Local as i32)) this.clauseCausality = Causality.Input;
      } else if (locMatches(prefixLoc, "output")) {
        if (!onlyIfLocalCausality || this.clauseCausality == (Causality.Local as i32)) this.clauseCausality = Causality.Output;
      } else if (locMatches(prefixLoc, "flow")) {
        this.clauseVarFlags |= FLAG_VAR_FLOW;
      } else if (locMatches(prefixLoc, "stream")) {
        this.clauseVarFlags |= FLAG_VAR_STREAM;
      }
    }
  }

  private collectScopeSubtypeAttributes(firstId: u32, typeNameId: u32, pool: ArenaStringPool): void {
    let scopeClassLoc: u64 = this.findClassLoc(this.currentClassLoc, firstId, pool);
    let scopeDepth: i32 = 6;
    while (!locIsNull(scopeClassLoc) && scopeDepth > 0) {
      scopeDepth--;
      let shortScopeSpec = this.findShortClassSpecifier(scopeClassLoc);
      if (!locIsNull(shortScopeSpec)) {
        let shortModLoc = findClassModificationLoc(shortScopeSpec);
        if (!locIsNull(shortModLoc)) {
          let subModLoc = findElementModClassModLoc(shortModLoc, typeNameId, pool);
          if (!locIsNull(subModLoc)) {
            this.mergeSubtypeAttributesFromMod(subModLoc);
          }
        }
        let baseTs = locFindDescendant(shortScopeSpec, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseTs)) break;
        let nextScopeId = locIntern(pool, baseTs);
        scopeClassLoc = this.findClassLoc(this.currentClassLoc, nextScopeId, pool);
        continue;
      }
      let extClause = locFindDescendant(scopeClassLoc, SyntaxType.EXTENDS_CLAUSE);
      if (locIsNull(extClause)) break;
      let extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
      if (locIsNull(extModLoc)) extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_MODIFICATION);
      if (!locIsNull(extModLoc)) {
        let subModLoc = findElementModClassModLoc(extModLoc, typeNameId, pool);
        if (!locIsNull(subModLoc)) {
          this.mergeSubtypeAttributesFromMod(subModLoc);
        }
      }
      let extNameLoc = locFindDescendant(extClause, SyntaxType.NAME);
      if (locIsNull(extNameLoc)) extNameLoc = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
      if (locIsNull(extNameLoc)) break;
      let nextScopeId = locIntern(pool, extNameLoc);
      scopeClassLoc = this.findClassLoc(this.currentClassLoc, nextScopeId, pool);
    }
  }

  private resolveClauseTypeAlias(typeSpecLoc: u64, idLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void {
    // Resolve type alias / short class definition (e.g. type Angle = Real(unit="rad"), type Color = Modelica.Icons.TypeInteger[3])
    let typeNameId = this.clauseTypeNameId;
    let fullTypeId = locIntern(pool, typeSpecLoc);
    let defLoc: u64 = this.findClassLoc(this.currentClassLoc, fullTypeId, pool);
    if (locIsNull(defLoc)) {
      defLoc = this.findClassLoc(this.currentClassLoc, typeNameId, pool);
    }
    let firstIdLoc = locFindDescendant(typeSpecLoc, SyntaxType.IDENTIFIER);
    if (!locIsNull(firstIdLoc)) {
      let firstId = locIntern(pool, firstIdLoc);
      if (firstId != typeNameId && firstId != fullTypeId) {
        if (locIsNull(defLoc)) {
          defLoc = this.findClassLoc(this.currentClassLoc, firstId, pool);
        }
        this.collectScopeSubtypeAttributes(firstId, typeNameId, pool);
      }
    }
    let complexSymId = internStaticString(pool, "Complex");
    let resolvedToComplex =
      this.isComplexTypeId(typeNameId) ||
      this.isComplexTypeId(fullTypeId) ||
      (!locIsNull(defLoc) && getClassNameIdLoc(pool, defLoc) == complexSymId);
    let curDefLoc: u64 = defLoc;
    let resolveDepth: i32 = 6;
    while (!locIsNull(curDefLoc) && !this.clauseIsPrimitive && resolveDepth > 0) {
      if (getClassNameIdLoc(pool, curDefLoc) == complexSymId) {
        resolvedToComplex = true;
      }
      resolveDepth--;
      let classSpecLoc = locFindChild(curDefLoc, SyntaxType.CLASS_SPECIFIER);
      if (locIsNull(classSpecLoc)) classSpecLoc = curDefLoc;
      let shortSpec = this.findShortClassSpecifier(classSpecLoc);
      if (locIsNull(shortSpec)) {
        // Check if curDefLoc is a TYPE or CLASS definition with extends clause to a primitive or ExternalObject
        let extClause = locFindDescendant(curDefLoc, SyntaxType.EXTENDS_CLAUSE);
        if (!locIsNull(extClause)) {
          let extNameLoc = locFindDescendant(extClause, SyntaxType.NAME);
          if (locIsNull(extNameLoc)) extNameLoc = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
          if (!locIsNull(extNameLoc)) {
            let isPrimitiveExt = locMatches(extNameLoc, "Real") ||
              locMatches(extNameLoc, "Integer") ||
              locMatches(extNameLoc, "Boolean") ||
              locMatches(extNameLoc, "String") ||
              locMatches(extNameLoc, "Clock") ||
              locMatches(extNameLoc, "ExternalObject");
            if (isPrimitiveExt) {
              this.clauseIsPrimitive = true;
              if (locMatches(extNameLoc, "Real")) this.clauseVarType = VarType.Real;
              else if (locMatches(extNameLoc, "Integer") || locMatches(extNameLoc, "ExternalObject")) this.clauseVarType = VarType.Integer;
              else if (locMatches(extNameLoc, "Boolean")) this.clauseVarType = VarType.Boolean;
              else if (locMatches(extNameLoc, "String")) this.clauseVarType = VarType.String;
              else if (locMatches(extNameLoc, "Clock")) this.clauseVarType = VarType.Clock;
            }
            let extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_MODIFICATION);
            if (locIsNull(extModLoc)) extModLoc = locFindDescendant(extClause, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION);
            if (!locIsNull(extModLoc)) {
              this.mergeSubtypeAttributesFromMod(extModLoc);
            }
            if (!isPrimitiveExt && isTypeClassLoc(curDefLoc)) {
              // Follow extends alias chain (e.g. type MyReal2 extends MyReal)
              let nextExtId = locIntern(pool, extNameLoc);
              curDefLoc = this.findClassLoc(this.currentClassLoc, nextExtId, pool);
              continue;
            }
            if (this.clauseIsPrimitive) {
              break;
            }
          }
        }
        if (!this.clauseIsPrimitive) {
          if (locMatches(idLoc, "TypeReal")) { this.clauseVarType = VarType.Real; this.clauseIsPrimitive = true; }
          else if (locMatches(idLoc, "TypeInteger")) { this.clauseVarType = VarType.Integer; this.clauseIsPrimitive = true; }
          else if (locMatches(idLoc, "TypeBoolean")) { this.clauseVarType = VarType.Boolean; this.clauseIsPrimitive = true; }
          else if (locMatches(idLoc, "TypeString")) { this.clauseVarType = VarType.String; this.clauseIsPrimitive = true; }
        }
        break;
      }
      let shortOwnerLoc = curDefLoc;
      let baseTypeSpec = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
      if (!locIsNull(baseTypeSpec)) {
        let baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.IDENTIFIER);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindLastDescendant(baseTypeSpec, SyntaxType.NAME);
        if (locIsNull(baseIdLoc)) baseIdLoc = baseTypeSpec;
        if (locMatches(baseIdLoc, "Real") || locMatches(baseIdLoc, "TypeReal")) {
          this.clauseVarType = VarType.Real;
          this.clauseIsPrimitive = true;
        } else if (locMatches(baseIdLoc, "Integer") || locMatches(baseIdLoc, "TypeInteger")) {
          this.clauseVarType = VarType.Integer;
          this.clauseIsPrimitive = true;
        } else if (locMatches(baseIdLoc, "Boolean") || locMatches(baseIdLoc, "TypeBoolean")) {
          this.clauseVarType = VarType.Boolean;
          this.clauseIsPrimitive = true;
        } else if (locMatches(baseIdLoc, "String") || locMatches(baseIdLoc, "TypeString")) {
          this.clauseVarType = VarType.String;
          this.clauseIsPrimitive = true;
        } else if (locMatches(baseIdLoc, "Clock")) {
          this.clauseVarType = VarType.Clock;
          this.clauseIsPrimitive = true;
        } else {
          // Follow alias chain first; fall back to Real for unresolved SI/NonSI unit types
          let nextTargetId = locIntern(pool, baseTypeSpec);
          let nextDefLoc = this.findClassLoc(curDefLoc, nextTargetId, pool);
          if (locIsNull(nextDefLoc) && locStartsWith(baseIdLoc, "Complex")) {
            let complexId = internStaticString(pool, "Complex");
            nextDefLoc = this.findClassLoc(this.rootProgramLoc, complexId, pool);
            resolvedToComplex = true;
            if (!locIsNull(nextDefLoc)) {
              this.clauseTypeNameId = complexId;
              curDefLoc = nextDefLoc;
            } else {
              curDefLoc = 0;
            }
          } else if (locIsNull(nextDefLoc) &&
              !locStartsWith(baseIdLoc, "Complex") &&
              (locStartsWith(baseTypeSpec, "SI.") ||
               locStartsWith(baseTypeSpec, "Modelica.Units.SI.") ||
               locStartsWith(baseTypeSpec, "Modelica.SIunits.") ||
               locStartsWith(baseTypeSpec, "NonSI.") ||
               locStartsWith(baseTypeSpec, "Modelica.Units.NonSI."))) {
            this.clauseVarType = VarType.Real;
            this.clauseIsPrimitive = true;
          } else {
            if (locIsNull(nextDefLoc)) {
              let baseId = locIntern(pool, baseIdLoc);
              nextDefLoc = this.findClassLoc(curDefLoc, baseId, pool);
            }
            curDefLoc = nextDefLoc;
          }
        }
      } else if (locMatches(shortSpec, "enumeration") || !locIsNull(locFindDescendant(shortSpec, SyntaxType.ENUM_LIST))) {
        this.clauseVarType = VarType.Enumeration;
        this.clauseIsPrimitive = true;
        break;
      } else {
        break;
      }
      let shortSubLoc = locFindDescendant(shortSpec, SyntaxType.ARRAY_SUBSCRIPTS);
      if (!locIsNull(shortSubLoc)) {
        let prevCurForShort = this.currentClassLoc;
        if (!locIsNull(shortOwnerLoc)) this.currentClassLoc = shortOwnerLoc;
        let shortDims = parseArrayDimensionsLoc(shortSubLoc, this.dae, pool, prefixPathId, this.scopeStackPtr);
        this.currentClassLoc = prevCurForShort;
        if (shortDims != 0xffffffffffffffff && shortDims != 0) {
          let sd1 = (shortDims >> 32) as u32;
          let sd2 = (shortDims & 0xffffffff) as u32;
          let sd3 = getLastParsedDim3();
          if (sd1 > 0) {
            if (this.clauseAliasDim1 == 0) {
              this.clauseAliasDim1 = sd1;
              this.clauseAliasDim2 = sd2;
              this.clauseAliasDim3 = sd3;
            } else if (this.clauseAliasDim2 == 0) {
              this.clauseAliasDim2 = sd1;
              if (sd2 > 0) this.clauseAliasDim3 = sd2;
            } else if (this.clauseAliasDim3 == 0) {
              this.clauseAliasDim3 = sd1;
            }
          }
        }
      }
      let classModLoc = locFindDescendant(shortSpec, SyntaxType.CLASS_MODIFICATION);
      if (!locIsNull(classModLoc)) {
        this.mergeSubtypeAttributesFromMod(classModLoc);
      }
      let basePrefixLoc = locFindDescendant(shortSpec, SyntaxType.BASE_PREFIX);
      if (!locIsNull(basePrefixLoc)) {
        this.applyClausePrefixNodes(basePrefixLoc, true, true);
      }
    }
    if (!this.clauseIsPrimitive && locIsNull(curDefLoc)) {
      if (locStartsWith(idLoc, "Complex")) {
        resolvedToComplex = true;
        let complexId = internStaticString(pool, "Complex");
        let complexLoc = this.findClassLoc(this.rootProgramLoc, complexId, pool);
        if (!locIsNull(complexLoc)) {
          curDefLoc = complexLoc;
          this.clauseTypeNameId = complexId;
        }
      } else if (locStartsWith(typeSpecLoc, "SI.") ||
          locStartsWith(typeSpecLoc, "Modelica.Units.SI.") ||
          locStartsWith(typeSpecLoc, "Modelica.SIunits.") ||
          locStartsWith(typeSpecLoc, "NonSI.") ||
          locStartsWith(typeSpecLoc, "Modelica.Units.NonSI.")) {
        this.clauseVarType = VarType.Real;
        this.clauseIsPrimitive = true;
      }
    }
    let hasOwnMod = false;
    let defShortSpec = this.findShortClassSpecifier(defLoc);
    if (!locIsNull(defShortSpec)) {
      hasOwnMod = !locIsNull(locFindDescendant(defShortSpec, SyntaxType.CLASS_MODIFICATION)) ||
                  !locIsNull(locFindDescendant(defShortSpec, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION));
    } else {
      hasOwnMod = !locIsNull(locFindDescendant(defLoc, SyntaxType.CLASS_MODIFICATION)) ||
                  !locIsNull(locFindDescendant(defLoc, SyntaxType.CLASS_OR_INHERITANCE_MODIFICATION));
    }
    if (!this.clauseIsPrimitive) {
      let canonSubId = !locIsNull(defLoc) ? this.getCanonicalClassName(defLoc, pool) : 0;
      if (this.isComplexTypeId(canonSubId) || (!locIsNull(curDefLoc) && getClassNameIdLoc(pool, curDefLoc) == complexSymId)) {
        resolvedToComplex = true;
      }
      if (resolvedToComplex) {
        let chosenComplexId: u32 = canonSubId;
        if (chosenComplexId == 0 && fullTypeId != 0) {
          let impAlias = this.resolveImportAlias(this.currentClassLoc, fullTypeId, pool);
          chosenComplexId = impAlias != 0 ? impAlias : fullTypeId;
        }
        if (chosenComplexId == 0) chosenComplexId = typeNameId != 0 ? typeNameId : complexSymId;
        this.registerComplexType(chosenComplexId);
        this.clauseComplexCanonTypeId = chosenComplexId;
        this.clauseTypeNameId = complexSymId;
      } else if (!locIsNull(curDefLoc) && curDefLoc != defLoc && !hasOwnMod) {
        let resolvedTargetId = getClassNameIdLoc(pool, curDefLoc);
        if (resolvedTargetId != 0 && !locIsNull(this.findClassLoc(this.currentClassLoc, resolvedTargetId, pool))) {
          this.clauseTypeNameId = resolvedTargetId;
        } else if (fullTypeId != 0 && !locIsNull(this.findClassLoc(this.currentClassLoc, fullTypeId, pool))) {
          this.clauseTypeNameId = fullTypeId;
        }
      } else if (
        fullTypeId != 0 &&
        fullTypeId != typeNameId &&
        !locIsNull(this.findClassLoc(this.currentClassLoc, fullTypeId, pool))
      ) {
        this.clauseTypeNameId = fullTypeId;
      }
    }
  }

  private applyScopeStackSubtypeOverrides(typeNameId: u32, pool: ArenaStringPool): void {
    if (this.scopeStackPtr == 0 || typeNameId == 0) return;
    let typeEnvPtr = changetype<ScopeStack>(this.scopeStackPtr).lookupNested(typeNameId);
    if (typeEnvPtr == 0) return;
    let typeEnvObj = changetype<ModificationEnvironment>(typeEnvPtr);
    let qv = typeEnvObj.lookup(internStaticString(pool, "quantity"));
    if (qv != 0xffffffff) this.curSubtypeQuantityId = qv == EXPR_BREAK_SENTINEL ? 0xffffffff : qv;
    let uv = typeEnvObj.lookup(internStaticString(pool, "unit"));
    if (uv != 0xffffffff) this.curSubtypeUnitId = uv == EXPR_BREAK_SENTINEL ? 0xffffffff : uv;
    let sv = typeEnvObj.lookup(internStaticString(pool, "start"));
    if (sv != 0xffffffff) this.curSubtypeStartId = sv == EXPR_BREAK_SENTINEL ? 0xffffffff : sv;
    let fv = typeEnvObj.lookup(internStaticString(pool, "fixed"));
    if (fv != 0xffffffff) this.curSubtypeFixedId = fv == EXPR_BREAK_SENTINEL ? 0xffffffff : fv;
    let mnv = typeEnvObj.lookup(internStaticString(pool, "min"));
    if (mnv != 0xffffffff) this.curSubtypeMinId = mnv == EXPR_BREAK_SENTINEL ? 0xffffffff : mnv;
    let mxv = typeEnvObj.lookup(internStaticString(pool, "max"));
    if (mxv != 0xffffffff) this.curSubtypeMaxId = mxv == EXPR_BREAK_SENTINEL ? 0xffffffff : mxv;
    let nv = typeEnvObj.lookup(internStaticString(pool, "nominal"));
    if (nv != 0xffffffff) this.curSubtypeNominalId = nv == EXPR_BREAK_SENTINEL ? 0xffffffff : nv;
    let duv = typeEnvObj.lookup(internStaticString(pool, "displayUnit"));
    if (duv != 0xffffffff) this.curSubtypeDisplayUnitId = duv == EXPR_BREAK_SENTINEL ? 0xffffffff : duv;
  }

  instantiateComponentClause(clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false): u32 {
    let typePrefixLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_PREFIX);
    let typeSpecLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_SPECIFIER);
    let clauseSubscriptsLoc = this.findClauseSubscripts(clauseLoc);

    let prevSubtypeStartId = this.curSubtypeStartId;
    let prevSubtypeFixedId = this.curSubtypeFixedId;
    let prevSubtypeMinId = this.curSubtypeMinId;
    let prevSubtypeMaxId = this.curSubtypeMaxId;
    let prevSubtypeNominalId = this.curSubtypeNominalId;
    let prevSubtypeDisplayUnitId = this.curSubtypeDisplayUnitId;
    let prevSubtypeQuantityId = this.curSubtypeQuantityId;
    let prevSubtypeUnitId = this.curSubtypeUnitId;

    this.curSubtypeStartId = 0xffffffff;
    this.curSubtypeFixedId = 0xffffffff;
    this.curSubtypeMinId = 0xffffffff;
    this.curSubtypeMaxId = 0xffffffff;
    this.curSubtypeNominalId = 0xffffffff;
    this.curSubtypeDisplayUnitId = 0xffffffff;
    this.curSubtypeQuantityId = 0xffffffff;
    this.curSubtypeUnitId = 0xffffffff;

    this.clauseVarType = VarType.Real;
    this.clauseVariability = Variability.Continuous;
    this.clauseCausality = Causality.Local;
    this.clauseVarFlags = this.parentFlowFlags;
    this.clauseTypeNameId = 0;
    this.clauseComplexCanonTypeId = 0;
    this.clauseIsPrimitive = false;
    this.clauseAliasDim1 = 0;
    this.clauseAliasDim2 = 0;
    this.clauseAliasDim3 = 0;

    if (isSectionProtected) {
      this.clauseVarFlags |= FLAG_VAR_PROTECTED;
      isTopLevelInterface = false;
    }
    if (isFinal) {
      this.clauseVarFlags |= FLAG_VAR_FINAL;
    }

    this.applyClausePrefixNodes(typePrefixLoc, false, false);

    if (!locIsNull(typeSpecLoc)) {
      let idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.IDENTIFIER);
      if (locIsNull(idLoc)) idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (locIsNull(idLoc)) idLoc = locFindLastDescendant(typeSpecLoc, SyntaxType.NAME);
      if (locIsNull(idLoc)) idLoc = typeSpecLoc;
      this.clauseTypeNameId = locIntern(pool, idLoc);

      let hasDefinedClass = false;
      if (locMatches(idLoc, "TypeReal") || locMatches(idLoc, "TypeInteger") || locMatches(idLoc, "TypeBoolean") || locMatches(idLoc, "TypeString")) {
        hasDefinedClass = !locIsNull(this.findClassLoc(this.currentClassLoc, this.clauseTypeNameId, pool));
      }
      if (!hasDefinedClass && (locMatches(idLoc, "Real") || locMatches(idLoc, "TypeReal"))) {
        this.clauseVarType = VarType.Real;
        this.clauseIsPrimitive = true;
      } else if (!hasDefinedClass && (locMatches(idLoc, "Integer") || locMatches(idLoc, "TypeInteger"))) {
        this.clauseVarType = VarType.Integer;
        this.clauseIsPrimitive = true;
      } else if (!hasDefinedClass && (locMatches(idLoc, "Boolean") || locMatches(idLoc, "TypeBoolean"))) {
        this.clauseVarType = VarType.Boolean;
        this.clauseIsPrimitive = true;
      } else if (!hasDefinedClass && (locMatches(idLoc, "String") || locMatches(idLoc, "TypeString"))) {
        this.clauseVarType = VarType.String;
        this.clauseIsPrimitive = true;
      } else if (locMatches(idLoc, "enumeration") || locMatches(typeSpecLoc, "enumeration") || !locIsNull(locFindDescendant(typeSpecLoc, SyntaxType.ENUM_LIST))) {
        this.clauseVarType = VarType.Enumeration;
        this.clauseIsPrimitive = true;
      } else if (locMatches(idLoc, "Clock") && (locMatches(typeSpecLoc, ".Clock") || locIsNull(this.findClassLoc(this.currentClassLoc, this.clauseTypeNameId, pool)))) {
        this.clauseVarType = VarType.Clock;
        this.clauseIsPrimitive = true;
      } else if (locMatches(idLoc, "StateSelect") || locMatches(idLoc, "AssertionLevel")) {
        this.clauseVarType = VarType.Enumeration;
        this.clauseIsPrimitive = true;
      } else if (locMatches(idLoc, "ExternalObject")) {
        this.clauseVarType = VarType.Integer;
        this.clauseIsPrimitive = true;
      } else {
        this.resolveClauseTypeAlias(typeSpecLoc, idLoc, prefixPathId, pool);
      }
    }

    let clauseDims = parseArrayDimensionsLoc(clauseSubscriptsLoc, this.dae, pool, prefixPathId, this.scopeStackPtr);
    let clauseHasExplicitZero = getHasExplicitZeroDim();
    let clauseNDims = getLastParsedNDims();
    if (clauseDims == 0xffffffffffffffff) {
      this.curSubtypeStartId = prevSubtypeStartId;
      this.curSubtypeFixedId = prevSubtypeFixedId;
      this.curSubtypeMinId = prevSubtypeMinId;
      this.curSubtypeMaxId = prevSubtypeMaxId;
      this.curSubtypeNominalId = prevSubtypeNominalId;
      this.curSubtypeDisplayUnitId = prevSubtypeDisplayUnitId;
      this.curSubtypeQuantityId = prevSubtypeQuantityId;
      this.curSubtypeUnitId = prevSubtypeUnitId;
      this.setErrorAt(WasmBailReason.ClauseDimensions, clauseLoc);
      return 0;
    }
    let clauseDim1 = (clauseDims >> 32) as u32;
    let clauseDim2 = (clauseDims & 0xffffffff) as u32;
    let clauseDim3 = getLastParsedDim3();
    let clauseDim4 = getLastParsedDim4();

    if (clauseDim1 == 0 && this.clauseAliasDim1 > 0) {
      clauseDim1 = this.clauseAliasDim1;
      clauseDim2 = this.clauseAliasDim2;
      clauseDim3 = this.clauseAliasDim3;
    } else if (clauseDim1 > 0 && this.clauseAliasDim1 > 0) {
      if (clauseDim2 == 0) {
        clauseDim2 = this.clauseAliasDim1;
        if (this.clauseAliasDim2 > 0) {
          clauseDim3 = this.clauseAliasDim2;
          if (this.clauseAliasDim3 > 0) clauseDim4 = this.clauseAliasDim3;
        }
      } else if (clauseDim3 == 0) {
        clauseDim3 = this.clauseAliasDim1;
        if (this.clauseAliasDim2 > 0) clauseDim4 = this.clauseAliasDim2;
      } else if (clauseDim4 == 0) {
        clauseDim4 = this.clauseAliasDim1;
      }
    }

    if (this.clauseIsPrimitive) {
      this.applyScopeStackSubtypeOverrides(this.clauseTypeNameId, pool);
    }

    let isPrimitive = this.clauseIsPrimitive;
    let varType = this.clauseVarType;
    let variability = this.clauseVariability;
    let causality = this.clauseCausality;
    let varFlags = this.clauseVarFlags;
    let typeNameId = this.clauseTypeNameId;
    let complexCanonTypeId = this.clauseComplexCanonTypeId;
    let subtypeUnitId = this.curSubtypeUnitId;

    let res = this.instantiateDeclarationsUnder(clauseLoc, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, clauseNDims, clauseDim4, complexCanonTypeId);

    this.curSubtypeStartId = prevSubtypeStartId;
    this.curSubtypeFixedId = prevSubtypeFixedId;
    this.curSubtypeMinId = prevSubtypeMinId;
    this.curSubtypeMaxId = prevSubtypeMaxId;
    this.curSubtypeNominalId = prevSubtypeNominalId;
    this.curSubtypeDisplayUnitId = prevSubtypeDisplayUnitId;
    this.curSubtypeQuantityId = prevSubtypeQuantityId;
    this.curSubtypeUnitId = prevSubtypeUnitId;

    return res;
  }

  instantiateDeclarationsUnder(parentLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 {
    let ch = locFirstChild(parentLoc);
    let count: u32 = 0;
    while (!locIsNull(ch)) {
      if (this.hasError) return 0;
      let t = locType(ch);
      if (t == SyntaxType.COMPONENT_DECLARATION) {
        let condLoc = locFindChild(ch, SyntaxType.CONDITION_ATTRIBUTE);
        if (locIsNull(condLoc)) condLoc = locFindDescendant(ch, SyntaxType.CONDITION_ATTRIBUTE);
        let declLoc = locFindChild(ch, SyntaxType.DECLARATION);
        if (locIsNull(declLoc)) declLoc = locFindDescendant(ch, SyntaxType.DECLARATION);

        if (!locIsNull(condLoc)) {
          let condVal = this.evalConditionLoc(condLoc);
          if (condVal == 0) {
            if (!locIsNull(declLoc)) {
              let idLoc = locFirstNonEmptyChild(declLoc);
              if (!locIsNull(idLoc)) {
                let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
                if (!locIsNull(innerId)) idLoc = innerId;
                let compNameId = locIntern(pool, idLoc);
                let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
                this.markComponentDisabled(fullVarNameId);
              }
            }
            ch = locNextSibling(ch);
            continue;
          }
        }

        let declDescId: u32 = 0xffffffff;
        let descLoc = locFindChild(ch, SyntaxType.DESCRIPTION);
        if (locIsNull(descLoc)) descLoc = locFindDescendant(ch, SyntaxType.DESCRIPTION);
        if (!locIsNull(descLoc)) {
          let dsLoc = locFindChild(descLoc, SyntaxType.DESCRIPTION_STRING);
          if (locIsNull(dsLoc)) dsLoc = locFindDescendant(descLoc, SyntaxType.DESCRIPTION_STRING);
          if (!locIsNull(dsLoc)) {
            let strLoc = locFindDescendant(dsLoc, SyntaxType.STRING_LITERAL);
            if (!locIsNull(strLoc)) {
              declDescId = this.exprVisitor.visitLoc(strLoc);
            }
          }
        }

        if (!locIsNull(declLoc)) {
          let effFlags = varFlags;
          if (variability == (Variability.Parameter as i32) && isOmcNewInst() && hasEvaluateTrueAnnotation(descLoc, parentLoc)) {
            effFlags |= FLAG_VAR_EVALUATE | FLAG_VAR_FINAL;
          }
          count += this.instantiateDeclaration(declLoc, isPrimitive, varType, variability, causality, effFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, declDescId, clauseNDims, clauseDim4, complexCanonTypeId);
          if (this.hasError) return 0;
        }
      } else if (t == SyntaxType.DECLARATION) {
        let effFlags = varFlags;
        if (variability == (Variability.Parameter as i32) && isOmcNewInst() && hasEvaluateTrueAnnotation(0, parentLoc)) {
          effFlags |= FLAG_VAR_EVALUATE | FLAG_VAR_FINAL;
        }
        count += this.instantiateDeclaration(ch, isPrimitive, varType, variability, causality, effFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, 0xffffffff, clauseNDims, clauseDim4, complexCanonTypeId);
        if (this.hasError) return 0;
      } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX && t != SyntaxType.CONDITION_ATTRIBUTE && t != SyntaxType.DESCRIPTION) {
        count += this.instantiateDeclarationsUnder(ch, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, clauseNDims, clauseDim4, complexCanonTypeId);
        if (this.hasError) return 0;
      }
      ch = locNextSibling(ch);
    }
    return count;
  }

  /**
   * Instantiates a single `component_declaration` CST node into the WebAssembly DAE arena.
   *
   * Resolves component/type redeclarations and `inner`/`outer` dynamic scoping bindings, merges
   * declaration-level and clause-level array dimensions (1D through 4D), evaluates binding expressions
   * and attribute modifiers (`start`, `fixed`, `min`, `max`, `nominal`, `unit`, `displayUnit`, `quantity`)
   * with `ScopeStack` override lookup, and either emits scalarized primitive arena variables or
   * recursively flattens composite sub-component hierarchies.
   *
   * @param declLoc - Packed 64-bit CST location of the `component_declaration` node.
   * @param isPrimitive - Whether the component type resolves to a built-in scalar (`Real`, `Integer`, `Boolean`, `String`, `Enumeration`).
   * @param varType - Target `VarType` enum code for primitive variables.
   * @param variability - Variability level (`Continuous`, `Discrete`, `Parameter`, `Constant`).
   * @param causality - Causality direction (`Local`, `Input`, `Output`).
   * @param varFlags - Bitmask of variable flags (`FLAG_VAR_FLOW`, `FLAG_VAR_STREAM`, `FLAG_VAR_FINAL`, `FLAG_VAR_PROTECTED`, etc.).
   * @param typeNameId - Interned string ID of the component's type specifier.
   * @param clauseDim1 - First array dimension inherited from the enclosing `component_clause` (or `0`).
   * @param clauseDim2 - Second array dimension inherited from the enclosing `component_clause` (or `0`).
   * @param clauseDim3 - Third array dimension inherited from the enclosing `component_clause` (or `0`).
   * @param prefixPathId - Interned string ID of the enclosing hierarchical instance prefix (or `0` at root).
   * @param pool - Arena string pool for zero-copy identifier concatenation and interning.
   * @param isTopLevelInterface - Whether this declaration is a top-level `input`/`output` interface variable.
   * @param parentCausality - Inherited causality from an enclosing composite connector or block.
   * @param subtypeUnitId - Default `unit` attribute expression ID inherited from a `type` alias.
   * @param clauseHasExplicitZero - Whether the enclosing `component_clause` has an explicit zero dimension `[0]`.
   * @param isInner - Whether the declaration carries the `inner` prefix.
   * @param isOuter - Whether the declaration carries the `outer` prefix.
   * @param declDescId - Interned expression ID of the declaration description string, or `0xffffffff`.
   * @param clauseNDims - Number of array dimensions on the enclosing `component_clause`.
   * @param clauseDim4 - Fourth array dimension inherited from the enclosing `component_clause` (or `0`).
   * @returns Total number of leaf variables emitted into the DAE arena.
   */
  instantiateDeclaration(declLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, declDescId: u32 = 0xffffffff, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 {
    let idLoc = locFirstNonEmptyChild(declLoc);
    if (locIsNull(idLoc)) return 0;
    let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
    if (!locIsNull(innerId)) idLoc = innerId;

    let compNameId = locIntern(pool, idLoc);
    let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;
    let origTypeNameId: u32 = typeNameId;

    let redeclSubtypeModLoc: u64 = 0;

    // 1. Resolve component-level or type-level redeclare from enclosing modification environments
    if (this.scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(this.scopeStackPtr);
      let redeclCompTypeId = ss.lookupRedeclareCurrentPrefix(compNameId);
      if (redeclCompTypeId == 0 && prefixPathId != 0) {
        redeclCompTypeId = ss.lookupRedeclareRootPath(pool, fullVarNameId);
      }
      if (redeclCompTypeId != 0) {
        let rReal = internStaticString(pool, "Real");
        let rInt = internStaticString(pool, "Integer");
        let rBool = internStaticString(pool, "Boolean");
        let rStr = internStaticString(pool, "String");
        if (redeclCompTypeId == rReal) {
          isPrimitive = true;
          varType = VarType.Real;
          typeNameId = redeclCompTypeId;
        } else if (redeclCompTypeId == rInt) {
          isPrimitive = true;
          varType = VarType.Integer;
          typeNameId = redeclCompTypeId;
        } else if (redeclCompTypeId == rBool) {
          isPrimitive = true;
          varType = VarType.Boolean;
          typeNameId = redeclCompTypeId;
        } else if (redeclCompTypeId == rStr) {
          isPrimitive = true;
          varType = VarType.String;
          typeNameId = redeclCompTypeId;
        } else {
          typeNameId = redeclCompTypeId;
          let rClassLoc = this.findClassLoc(this.currentClassLoc, redeclCompTypeId, pool);
          if (locIsNull(rClassLoc)) rClassLoc = this.findClassLoc(this.rootProgramLoc, redeclCompTypeId, pool);
          let resolvedPrim = false;
          let curRLoc = rClassLoc;
          for (let rDepth: i32 = 0; rDepth < 6 && !locIsNull(curRLoc); rDepth++) {
            let rClassSpec = locFindChild(curRLoc, SyntaxType.CLASS_SPECIFIER);
            if (locIsNull(rClassSpec)) rClassSpec = curRLoc;
            let rShortSpec = this.findShortClassSpecifier(rClassSpec);
            if (locIsNull(rShortSpec)) {
              let extClause = locFindDescendant(curRLoc, SyntaxType.EXTENDS_CLAUSE);
              if (!locIsNull(extClause)) {
                let extTs = locFindDescendant(extClause, SyntaxType.NAME);
                if (locIsNull(extTs)) extTs = locFindDescendant(extClause, SyntaxType.IDENTIFIER);
                if (!locIsNull(extTs)) {
                  let extId = locIntern(pool, extTs);
                  if (extId == rReal || extId == rInt || extId == rBool || extId == rStr) {
                    isPrimitive = true;
                    resolvedPrim = true;
                    if (extId == rReal) varType = VarType.Real;
                    else if (extId == rInt) varType = VarType.Integer;
                    else if (extId == rBool) varType = VarType.Boolean;
                    else varType = VarType.String;
                    break;
                  }
                  if (isTypeClassLoc(curRLoc)) {
                    let nextLoc = this.findClassLoc(curRLoc, extId, pool);
                    if (locIsNull(nextLoc)) nextLoc = this.findClassLoc(this.rootProgramLoc, extId, pool);
                    if (!locIsNull(nextLoc) && nextLoc != curRLoc) {
                      curRLoc = nextLoc;
                      continue;
                    }
                  }
                }
              }
              break;
            }
            if (locMatches(rShortSpec, "enumeration") || !locIsNull(locFindDescendant(rShortSpec, SyntaxType.ENUM_LIST))) {
              isPrimitive = true;
              resolvedPrim = true;
              varType = VarType.Enumeration;
              break;
            }
            let rBaseTs = locFindDescendant(rShortSpec, SyntaxType.TYPE_SPECIFIER);
            if (locIsNull(rBaseTs)) break;
            let rBaseIdLoc = locFindLastDescendant(rBaseTs, SyntaxType.IDENTIFIER);
            if (locIsNull(rBaseIdLoc)) rBaseIdLoc = locFindLastDescendant(rBaseTs, SyntaxType.TOKEN_IDENTIFIER_ALT);
            if (locIsNull(rBaseIdLoc)) rBaseIdLoc = rBaseTs;
            let rBaseId = locIntern(pool, rBaseIdLoc);
            if (rBaseId == rReal || rBaseId == rInt || rBaseId == rBool || rBaseId == rStr) {
              isPrimitive = true;
              resolvedPrim = true;
              if (rBaseId == rReal) varType = VarType.Real;
              else if (rBaseId == rInt) varType = VarType.Integer;
              else if (rBaseId == rBool) varType = VarType.Boolean;
              else varType = VarType.String;
              if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
              break;
            }
            if (locIsNull(this.findClassLoc(curRLoc, locIntern(pool, rBaseTs), pool)) &&
                !locStartsWith(rBaseIdLoc, "Complex") &&
                (locStartsWith(rBaseTs, "SI.") ||
                 locStartsWith(rBaseTs, "Modelica.Units.SI.") ||
                 locStartsWith(rBaseTs, "Modelica.SIunits.") ||
                 locStartsWith(rBaseTs, "NonSI.") ||
                 locStartsWith(rBaseTs, "Modelica.Units.NonSI."))) {
              isPrimitive = true;
              resolvedPrim = true;
              varType = VarType.Real;
              if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
              break;
            }
            let fullNextLoc = this.findClassLoc(curRLoc, locIntern(pool, rBaseTs), pool);
            if (locIsNull(fullNextLoc)) fullNextLoc = this.findClassLoc(this.rootProgramLoc, locIntern(pool, rBaseTs), pool);
            if (locIsNull(fullNextLoc)) fullNextLoc = this.findClassLoc(curRLoc, rBaseId, pool);
            if (locIsNull(fullNextLoc)) fullNextLoc = this.findClassLoc(this.rootProgramLoc, rBaseId, pool);
            if (locIsNull(fullNextLoc) || fullNextLoc == curRLoc) break;
            if (redeclSubtypeModLoc == 0) redeclSubtypeModLoc = findClassModificationLoc(rShortSpec);
            curRLoc = fullNextLoc;
          }
          if (!resolvedPrim) {
            isPrimitive = false;
          }
        }
      } else if (!isPrimitive && typeNameId != 0) {
        let redeclClassId = ss.lookupRedeclare(typeNameId);
        if (redeclClassId == 0) redeclClassId = ss.lookupRedeclarePath(pool, typeNameId);
        if (redeclClassId != 0) {
          typeNameId = redeclClassId;
        }
      }
    }

    if (this.componentTypesPtr != 0 && typeNameId != 0) {
      let recTypeId = complexCanonTypeId != 0 ? complexCanonTypeId : typeNameId;
      if (this.isComplexTypeId(recTypeId) && !pool.hasDot(recTypeId) && recTypeId != internStaticString(pool, "Complex")) {
        let cLoc = this.findClassLoc(this.currentClassLoc, recTypeId, pool);
        if (locIsNull(cLoc)) cLoc = this.findClassLoc(this.rootProgramLoc, recTypeId, pool);
        if (!locIsNull(cLoc)) {
          let cCanon = this.getCanonicalClassName(cLoc, pool);
          if (cCanon != 0) {
            this.registerComplexType(cCanon);
            recTypeId = cCanon;
          }
        }
      }
      this.componentTypes.set(fullVarNameId, recTypeId);
    }

    if (declDescId == 0xffffffff) {
      let descLoc = locFindChild(declLoc, SyntaxType.DESCRIPTION);
      if (locIsNull(descLoc)) descLoc = locFindDescendant(declLoc, SyntaxType.DESCRIPTION);
      if (!locIsNull(descLoc)) {
        let dsLoc = locFindChild(descLoc, SyntaxType.DESCRIPTION_STRING);
        if (locIsNull(dsLoc)) dsLoc = locFindDescendant(descLoc, SyntaxType.DESCRIPTION_STRING);
        if (!locIsNull(dsLoc)) {
          let strLoc = locFindDescendant(dsLoc, SyntaxType.STRING_LITERAL);
          if (!locIsNull(strLoc)) {
            declDescId = this.exprVisitor.visitLoc(strLoc);
          }
        }
      }
    }

    if (this.scopeStackPtr != 0) {
      let breakCheck = changetype<ScopeStack>(this.scopeStackPtr).lookupCurrentPrefix(compNameId, prefixPathId);
      if (breakCheck == EXPR_BREAK_COMPONENT_SENTINEL) {
        if (variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32)) {
          let foundIdx: i32 = -1;
          for (let ri: u32 = 0; ri < this.redeclBaseVarCount; ri++) {
            if (this.redeclBaseVarNames.get(ri) == fullVarNameId) {
              foundIdx = ri as i32;
              break;
            }
          }
          if (foundIdx >= 0) {
            this.redeclBaseVarKinds.set(foundIdx as u32, variability as u32);
          } else {
            let idx = this.redeclBaseVarCount++;
            this.redeclBaseVarNames.set(idx, fullVarNameId);
            this.redeclBaseVarKinds.set(idx, variability as u32);
          }
        }
        return 0;
      }
    }

    if (variability == (Variability.Continuous as i32) && this.redeclBaseVarCount > 0) {
      for (let ri: u32 = 0; ri < this.redeclBaseVarCount; ri++) {
        if (this.redeclBaseVarNames.get(ri) == fullVarNameId) {
          let inhVar = this.redeclBaseVarKinds.get(ri) as i32;
          if (inhVar == (Variability.Parameter as i32) || inhVar == (Variability.Constant as i32)) {
            variability = inhVar;
          }
          break;
        }
      }
    }

    if (this.isComponentDisabled(fullVarNameId, pool)) {
      return 0;
    }

    // 2. Register `inner` declarations and bind `outer` references to their enclosing `inner` target
    let isSimultaneousInnerOuter = isInner && isOuter;
    let isAutoOuterAtRoot = false;
    if (isInner && !isOuter) {
      this.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
    }

    if (isInner && isOuter) {
      let targetInner = this.findMatchingInner(pool, prefixPathId, compNameId);
      if (targetInner != 0xffffffff) {
        this.registerSimInnerOuter(prefixPathId, fullVarNameId, targetInner);
      }
    } else if (isOuter) {
      let targetInner = this.findMatchingInner(pool, prefixPathId, compNameId);
      if (targetInner != 0xffffffff) {
        this.registerOuterMapping(fullVarNameId, targetInner);
        return 0;
      } else {
        this.registerInnerDeclaration(0, compNameId, compNameId);
        this.registerOuterMapping(fullVarNameId, compNameId);
        fullVarNameId = compNameId;
        prefixPathId = 0;
        isAutoOuterAtRoot = true;
      }
    }

    // 3. Parse declaration-level array subscripts and merge with clause-level dimensions (up to 4D)
    let declSubscripts = this.findDeclarationSubscripts(declLoc);
    let declDims = parseArrayDimensionsLoc(declSubscripts, this.dae, pool, prefixPathId, this.scopeStackPtr);
    let declHasExplicitZero = getHasExplicitZeroDim();
    let declNDims = getLastParsedNDims();
    if (declDims == 0xffffffffffffffff) {
      this.setErrorAt(WasmBailReason.DeclarationDimensions, declLoc);
      return 0;
    }
    let dim1 = (declDims >> 32) as u32;
    let dim2 = (declDims & 0xffffffff) as u32;
    let dim3 = getLastParsedDim3();
    let dim4 = getLastParsedDim4();
    if (dim1 == 0 && clauseDim1 > 0) {
      dim1 = clauseDim1;
      dim2 = clauseDim2;
      dim3 = clauseDim3;
      dim4 = clauseDim4;
    } else if (dim1 > 0 && clauseDim1 > 0) {
      if (dim2 == 0) {
        dim2 = clauseDim1;
        if (clauseDim2 > 0) {
          dim3 = clauseDim2;
          if (clauseDim3 > 0) dim4 = clauseDim3;
        }
      } else if (dim3 == 0) {
        dim3 = clauseDim1;
        if (clauseDim2 > 0) dim4 = clauseDim2;
      } else if (dim4 == 0) {
        dim4 = clauseDim1;
      }
    }

    if (dim1 == 0 && !isInner && !isOuter && isPrimitive) {
      if (this.dae.lookupVariableByName(fullVarNameId) >= 0) return 0;
    }

    if (dim1 > 0) {
      this.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
      if (prefixPathId != 0) {
        this.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
      }
    }

    // 4. Lower declaration binding expression, extract attribute modifiers, and apply `ScopeStack` overrides
    let modLoc = locFindDescendant(declLoc, SyntaxType.MODIFICATION);
    let valExprId: u32 = 0xffffffff;
    let bExprLoc = findBindingExpressionLoc(modLoc);
    if (!locIsNull(bExprLoc)) {
      let prevDeferDecl = this.allowDeferredComprehension;
      this.allowDeferredComprehension =
        this.isOmcCompatibility &&
        isOmcNewInst() &&
        (dim1 > 0 || !locIsNull(declSubscripts) || clauseDim1 > 0) &&
        variability != (Variability.Parameter as i32) &&
        variability != (Variability.Constant as i32);
      valExprId = this.exprVisitor.visitLoc(bExprLoc);
      this.allowDeferredComprehension = prevDeferDecl;
      if (valExprId == 0xffffffff) {
        this.setErrorAt(WasmBailReason.BindingExpr, bExprLoc);
        return 0;
      }
      if (varType == VarType.Integer && this.exprVisitor.isRealExpr(valExprId)) {
        if (
          locStartsWith(bExprLoc, "identity") ||
          locStartsWith(bExprLoc, "zeros") ||
          locStartsWith(bExprLoc, "ones") ||
          locStartsWith(bExprLoc, "sum") ||
          locStartsWith(bExprLoc, "product")
        ) {
          valExprId = this.exprVisitor.castToInt(valExprId);
        }
      }
      if (varType == VarType.Integer && this.exprVisitor.isRealExpr(valExprId)) {
        this.setErrorAt(WasmBailReason.IntegerRealBinding, bExprLoc);
        return 0;
      }
      if (varType == VarType.Real && !this.exprVisitor.isRealExpr(valExprId)) {
        valExprId = this.exprVisitor.wrapRealCast(valExprId);
      }
    }

    if (isSimultaneousInnerOuter) {
      this.registerInnerDeclaration(prefixPathId, compNameId, fullVarNameId);
    }

    let declModLoc = findClassModificationLoc(modLoc);
    let declStartId: u32 = 0xffffffff;
    let declFixedId: u32 = 0xffffffff;
    let declMinId: u32 = 0xffffffff;
    let declMaxId: u32 = 0xffffffff;
    let declNominalId: u32 = 0xffffffff;
    let declDisplayUnitId: u32 = 0xffffffff;
    let declQuantityId: u32 = 0xffffffff;
    if (!locIsNull(declModLoc)) {
      let declUnitId = extractModUnit(declModLoc, this.exprVisitor);
      if (declUnitId != 0xffffffff) {
        subtypeUnitId = declUnitId;
      }
      let dq = extractModQuantity(declModLoc, this.exprVisitor);
      if (dq != 0xffffffff) {
        declQuantityId = dq;
      }
      declStartId = extractModStart(declModLoc, this.exprVisitor);
      declFixedId = extractModFixed(declModLoc, this.exprVisitor);
      declMinId = extractModMin(declModLoc, this.exprVisitor);
      declMaxId = extractModMax(declModLoc, this.exprVisitor);
      declNominalId = extractModNominal(declModLoc, this.exprVisitor);
      declDisplayUnitId = extractModDisplayUnit(declModLoc, this.exprVisitor);
    }

    if (this.curConstrainingModLoc != 0) {
      if (subtypeUnitId == 0xffffffff) {
        let cu = extractModUnit(this.curConstrainingModLoc, this.exprVisitor);
        if (cu != 0xffffffff) subtypeUnitId = cu;
      }
      if (declQuantityId == 0xffffffff) declQuantityId = extractModQuantity(this.curConstrainingModLoc, this.exprVisitor);
      if (declStartId == 0xffffffff) declStartId = extractModStart(this.curConstrainingModLoc, this.exprVisitor);
      if (declFixedId == 0xffffffff) declFixedId = extractModFixed(this.curConstrainingModLoc, this.exprVisitor);
      if (declMinId == 0xffffffff) declMinId = extractModMin(this.curConstrainingModLoc, this.exprVisitor);
      if (declMaxId == 0xffffffff) declMaxId = extractModMax(this.curConstrainingModLoc, this.exprVisitor);
      if (declNominalId == 0xffffffff) declNominalId = extractModNominal(this.curConstrainingModLoc, this.exprVisitor);
      if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = extractModDisplayUnit(this.curConstrainingModLoc, this.exprVisitor);
    }

    if (redeclSubtypeModLoc != 0) {
      let ru = extractModUnit(redeclSubtypeModLoc, this.exprVisitor);
      if (ru != 0xffffffff) subtypeUnitId = ru;
      if (declQuantityId == 0xffffffff) declQuantityId = extractModQuantity(redeclSubtypeModLoc, this.exprVisitor);
      if (declStartId == 0xffffffff) declStartId = extractModStart(redeclSubtypeModLoc, this.exprVisitor);
      if (declFixedId == 0xffffffff) declFixedId = extractModFixed(redeclSubtypeModLoc, this.exprVisitor);
      if (declMinId == 0xffffffff) declMinId = extractModMin(redeclSubtypeModLoc, this.exprVisitor);
      if (declMaxId == 0xffffffff) declMaxId = extractModMax(redeclSubtypeModLoc, this.exprVisitor);
      if (declNominalId == 0xffffffff) declNominalId = extractModNominal(redeclSubtypeModLoc, this.exprVisitor);
      if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = extractModDisplayUnit(redeclSubtypeModLoc, this.exprVisitor);
    }

    if (declQuantityId == 0xffffffff) declQuantityId = this.curSubtypeQuantityId;
    if (declStartId == 0xffffffff) declStartId = this.curSubtypeStartId;
    if (declFixedId == 0xffffffff) declFixedId = this.curSubtypeFixedId;
    if (declMinId == 0xffffffff) declMinId = this.curSubtypeMinId;
    if (declMaxId == 0xffffffff) declMaxId = this.curSubtypeMaxId;
    if (declNominalId == 0xffffffff) declNominalId = this.curSubtypeNominalId;
    if (declDisplayUnitId == 0xffffffff) declDisplayUnitId = this.curSubtypeDisplayUnitId;

    let hasEnvEachMod = false;
    if (this.scopeStackPtr != 0) {
      let modFlags = changetype<ScopeStack>(this.scopeStackPtr).lookupFlags(compNameId);
      if ((modFlags & (FLAG_MOD_REDECLARE | FLAG_MOD_REPLACEABLE)) != 0) {
        varFlags &= ~FLAG_VAR_PROTECTED;
      }
      if ((modFlags & FLAG_MOD_FINAL) != 0 && (!this.isOmcCompatibility || isOmcNewInst())) {
        varFlags |= FLAG_VAR_FINAL;
      }
      if ((modFlags & FLAG_MOD_EACH) != 0) {
        hasEnvEachMod = true;
      }

      let childEnv = changetype<ScopeStack>(this.scopeStackPtr).lookupNestedCurrentPrefix(compNameId);
      if (childEnv == 0 && prefixPathId != 0) {
        childEnv = changetype<ScopeStack>(this.scopeStackPtr).lookupNestedRootPath(pool, fullVarNameId);
      }
      if (childEnv != 0) {
        let childEnvObj = changetype<ModificationEnvironment>(childEnv);
        let quantKey = internStaticString(pool, "quantity");
        let overrideQuant = childEnvObj.lookup(quantKey);
        if (overrideQuant != 0xffffffff) declQuantityId = overrideQuant == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideQuant;
        let unitKey = internStaticString(pool, "unit");
        let overrideUnit = childEnvObj.lookup(unitKey);
        if (overrideUnit != 0xffffffff) subtypeUnitId = overrideUnit == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideUnit;
        let startKey = internStaticString(pool, "start");
        let overrideStart = childEnvObj.lookup(startKey);
        if (overrideStart != 0xffffffff) declStartId = overrideStart == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideStart;
        let fixedKey = internStaticString(pool, "fixed");
        let overrideFixed = childEnvObj.lookup(fixedKey);
        if (overrideFixed != 0xffffffff) declFixedId = overrideFixed == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideFixed;
        let minKey = internStaticString(pool, "min");
        let overrideMin = childEnvObj.lookup(minKey);
        if (overrideMin != 0xffffffff) declMinId = overrideMin == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideMin;
        let maxKey = internStaticString(pool, "max");
        let overrideMax = childEnvObj.lookup(maxKey);
        if (overrideMax != 0xffffffff) declMaxId = overrideMax == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideMax;
        let nomKey = internStaticString(pool, "nominal");
        let overrideNom = childEnvObj.lookup(nomKey);
        if (overrideNom != 0xffffffff) declNominalId = overrideNom == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideNom;
        let duKey = internStaticString(pool, "displayUnit");
        let overrideDu = childEnvObj.lookup(duKey);
        if (overrideDu != 0xffffffff) declDisplayUnitId = overrideDu == EXPR_BREAK_SENTINEL ? 0xffffffff : overrideDu;
      }

      let modOverride = changetype<ScopeStack>(this.scopeStackPtr).lookup(compNameId);
      if (modOverride == 0xffffffff && prefixPathId != 0) {
        modOverride = changetype<ScopeStack>(this.scopeStackPtr).lookupRootPath(pool, fullVarNameId);
      }
      if (modOverride == EXPR_BREAK_SENTINEL) {
        valExprId = 0xffffffff;
      } else if (modOverride != 0xffffffff) {
        valExprId = modOverride;
        if (varType == VarType.Integer && this.exprVisitor.isRealExpr(valExprId)) {
          this.setErrorAt(WasmBailReason.IntegerRealModifier, declLoc);
          return 0;
        }
        if (varType == VarType.Real && !this.exprVisitor.isRealExpr(valExprId)) {
          valExprId = this.exprVisitor.wrapRealCast(valExprId);
        }
      }
    }

    if (varType == VarType.Real) {
      if (declStartId != 0xffffffff && !this.exprVisitor.isRealExpr(declStartId)) {
        declStartId = this.exprVisitor.castToReal(declStartId);
      }
      if (declMinId != 0xffffffff && !this.exprVisitor.isRealExpr(declMinId)) {
        declMinId = this.exprVisitor.castToReal(declMinId);
      }
      if (declMaxId != 0xffffffff && !this.exprVisitor.isRealExpr(declMaxId)) {
        declMaxId = this.exprVisitor.castToReal(declMaxId);
      }
      if (declNominalId != 0xffffffff && !this.exprVisitor.isRealExpr(declNominalId)) {
        declNominalId = this.exprVisitor.castToReal(declNominalId);
      }
    }

    // 5. Infer flexible (`:`) array dimensions from binding expressions and validate array/binding shape consistency
    if (valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.IfElse) {
      valExprId = this.distributeIfElseOverArrays(valExprId, pool);
      if (this.hasError) return 0;
    }
    let hasSubscripts = declNDims > 0 || clauseNDims > 0 || !locIsNull(declSubscripts) || clauseDim1 > 0 || declHasExplicitZero || clauseHasExplicitZero;
    let isExplicitZero = declHasExplicitZero || clauseHasExplicitZero;
    let isArrayCtor = valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
    let ctorCount: u32 = isArrayCtor ? getArrayCtorCount(this.dae, valExprId) : 0;

    if (hasSubscripts) {
      let allowDim2Infer = dim2 == 0 && (declNDims >= 2 || clauseNDims >= 2 || (dim1 == 0 && declNDims == 0 && clauseNDims == 0));
      if ((dim1 == 0 || allowDim2Infer) && valExprId != 0xffffffff) {
        let inferred = getExprDimensions(this.dae, valExprId, pool, changetype<usize>(this));
        let infD1 = (inferred >> 32) as u32;
        let infD2 = (inferred & 0xffffffff) as u32;
        if (dim1 == 0 && (infD1 > 0 || isArrayCtor)) dim1 = infD1;
        if (allowDim2Infer && (infD2 > 0 || (isArrayCtor && ctorCount > 0))) dim2 = infD2;
      }
      if (dim3 == 0 && isArrayCtor && dim1 > 0 && dim2 > 0) {
        let firstRow = getArrayCtorElement(this.dae, valExprId, 0);
        if (this.dae.getExprKind(firstRow) == ExprKind.ArrayCtor && getArrayCtorCount(this.dae, firstRow) > 0) {
          let firstCol = getArrayCtorElement(this.dae, firstRow, 0);
          if (this.dae.getExprKind(firstCol) == ExprKind.ArrayCtor) {
            dim3 = getArrayCtorCount(this.dae, firstCol);
          }
        }
      }
      let nDims: u32 = 0;
      if (dim4 > 0) {
        nDims = 4;
      } else if (dim3 > 0) {
        nDims = 3;
      } else if (dim2 > 0 || clauseDim2 > 0) {
        nDims = 2;
      } else if (declNDims > 0) {
        nDims = declNDims;
      } else if (clauseNDims > 0) {
        nDims = clauseNDims;
      } else if (!locIsNull(declSubscripts)) {
        let commaLoc = locFindMatchingDescendant(declSubscripts, ",");
        nDims = !locIsNull(commaLoc) ? 2 : 1;
      } else {
        nDims = 1;
      }
      this.registerArrayShape(fullVarNameId, dim1, dim2, dim3, nDims, dim4);
      if (prefixPathId != 0) {
        this.registerArrayShape(compNameId, dim1, dim2, dim3, nDims, dim4);
      }

      let totalElements: u32 = dim1;
      if (nDims == 2) totalElements = dim1 * dim2;
      else if (nDims == 3) totalElements = dim1 * dim2 * dim3;
      else if (nDims == 4) totalElements = dim1 * dim2 * dim3 * dim4;

      if (isExplicitZero && totalElements == 0) {
        this.markArrayExplicitZero(fullVarNameId);
        if (prefixPathId != 0) {
          this.markArrayExplicitZero(compNameId);
        }
        return 0;
      }
      if (totalElements == 0) {
        if (!isArrayCtor) {
          this.setErrorAt(WasmBailReason.DeclarationDimensions, declLoc);
        }
        return 0;
      }
      if (dim1 == 0) {
        dim1 = 1;
      }
    } else if (dim1 > 0) {
      this.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
      if (prefixPathId != 0) {
        this.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
      }
    }

    // Scalar variable with ArrayCtor binding is invalid
    if (!hasSubscripts && isArrayCtor) {
      this.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
      return 0;
    }

    // Array variable with mismatched ArrayCtor length
    if (hasSubscripts && dim1 > 0 && isArrayCtor && ctorCount != dim1) {
      this.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
      return 0;
    }

    // Array variable with incompatible element types
    if (isArrayCtor && ctorCount > 0) {
      let firstElemId = getArrayCtorElement(this.dae, valExprId, 0);
      if (firstElemId != 0xffffffff) {
        let firstKind = this.dae.getExprKind(firstElemId);
        if (varType == VarType.Real || varType == VarType.Integer || varType == VarType.Enumeration) {
          if (firstKind == ExprKind.StringLiteral) {
            this.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
            return 0;
          }
        }
      }
    }

    // Array variable with scalar literal modification without each
    if (hasSubscripts && dim1 > 0 && valExprId != 0xffffffff && !isArrayCtor) {
      let ek = this.dae.getExprKind(valExprId);
      let isScalarLiteral = ek == ExprKind.RealLiteral || ek == ExprKind.IntLiteral || ek == ExprKind.BoolLiteral || ek == ExprKind.StringLiteral;
      if (isScalarLiteral && !modHasEach(modLoc) && !hasEnvEachMod) {
        this.setErrorAt(WasmBailReason.ArrayBindingShape, declLoc);
        return 0;
      }
    }

    let startVal: f64 = 0.0;
    if (declStartId != 0xffffffff) {
      let expr = ExprAccessor.at(this.dae.getExprData(), declStartId);
      if (expr.kind == ExprKind.RealLiteral) {
        startVal = expr.realValue;
      } else if (expr.kind == ExprKind.IntLiteral) {
        startVal = expr.intValue as f64;
      } else if (expr.kind == ExprKind.BoolLiteral) {
        startVal = expr.intValue != 0 ? 1.0 : 0.0;
      } else if (expr.kind == ExprKind.EnumLiteral) {
        startVal = expr.data1 as f64;
      }
    } else if (valExprId != 0xffffffff) {
      let expr = ExprAccessor.at(this.dae.getExprData(), valExprId);
      if (expr.kind == ExprKind.RealLiteral) {
        startVal = expr.realValue;
      } else if (expr.kind == ExprKind.IntLiteral) {
        startVal = expr.intValue as f64;
      } else if (expr.kind == ExprKind.BoolLiteral) {
        startVal = expr.intValue != 0 ? 1.0 : 0.0;
      } else if (expr.kind == ExprKind.EnumLiteral) {
        startVal = expr.data1 as f64;
      }
    }

    let count: u32 = 0;
    if (causality == (Causality.Local as i32) && parentCausality != (Causality.Local as i32)) {
      causality = parentCausality;
    }
    let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
    if (
      variability == (Variability.Parameter as i32) &&
      isOmcNewInst() &&
      this.deferredFinalSetPtr != 0 &&
      changetype<UnmanagedSet64>(this.deferredFinalSetPtr).has(fullVarNameId as u64)
    ) {
      varFlags |= FLAG_VAR_FINAL | FLAG_VAR_EVALUATE;
    }
    let isEachArrayMod = modHasEach(modLoc) || hasEnvEachMod;
    let setElemBinding = isParamOrConst || (isEachArrayMod && !(isOmcNewInst() && this.isOmcCompatibility));
    let effectiveCausality = causality;
    if (prefixPathId != 0 && !isTopLevelInterface && !isUseLocalDirection()) {
      effectiveCausality = Causality.Local;
    } else if (isOmcNewInst() && effectiveCausality == (Causality.Input as i32) && valExprId != 0xffffffff && !isParamOrConst) {
      effectiveCausality = Causality.Local;
    }

    if (
      isOmcNewInst() &&
      this.isOmcCompatibility &&
      isPrimitive &&
      varType == VarType.Real &&
      dim1 > 0 &&
      valExprId != 0xffffffff &&
      this.dae.getExprKind(valExprId) == ExprKind.Name
    ) {
      let rArrId = this.dae.getExprData1(valExprId);
      let firstElName = dim2 > 0 ? concatArrayIndex2D(pool, rArrId, 1, 1) : concatArrayIndex1D(pool, rArrId, 1);
      let firstElIdx = this.dae.lookupVariableByName(firstElName);
      if (firstElIdx < 0 && this.scopeStackPtr != 0) {
        let resolvedArr = this.exprVisitor.resolveVarName(rArrId);
        if (resolvedArr != rArrId) {
          firstElName = dim2 > 0 ? concatArrayIndex2D(pool, resolvedArr, 1, 1) : concatArrayIndex1D(pool, resolvedArr, 1);
          firstElIdx = this.dae.lookupVariableByName(firstElName);
        }
      }
      if (firstElIdx >= 0 && this.dae.getVarType(firstElIdx) == (VarType.Integer as i32)) {
        let castLabel = dim2 > 0
          ? "/*Real[" + dim1.toString() + "," + dim2.toString() + "]*/"
          : "/*Real[" + dim1.toString() + "]*/";
        let castFnId = internStaticString(pool, castLabel);
        valExprId = this.dae.addExpression(ExprKind.Call, castFnId, valExprId, 1);
      }
    }

    // 6. Emit primitive variables (1D, 2D, 3D, 4D scalarized array elements or scalar) into the DAE arena
    if (isPrimitive) {
      if (!isInner && !isOuter && dim1 > 0) {
        let firstElemNameId: u32 = 0;
        if (dim2 == 0 && dim3 == 0 && dim4 == 0) {
          firstElemNameId = concatArrayIndex1D(pool, fullVarNameId, 1);
        } else if (dim2 > 0 && dim3 == 0 && dim4 == 0) {
          firstElemNameId = concatArrayIndex2D(pool, fullVarNameId, 1, 1);
        } else if (dim2 > 0 && dim3 > 0 && dim4 == 0) {
          firstElemNameId = concatArrayIndex3D(pool, fullVarNameId, 1, 1, 1);
        } else if (dim2 > 0 && dim3 > 0 && dim4 > 0) {
          let p3 = concatArrayIndex3D(pool, fullVarNameId, 1, 1, 1);
          firstElemNameId = concatArrayIndex1D(pool, p3, 1);
        }
        if (firstElemNameId != 0 && this.dae.lookupVariableByName(firstElemNameId) >= 0) {
          return 0;
        }
      }
      if (dim1 > 0 && dim2 == 0 && dim3 == 0 && dim4 == 0) {
        let isArrayCtor = valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
        let ctorCount = isArrayCtor ? getArrayCtorCount(this.dae, valExprId) : 0;
        let srcArr1DNameId: u32 = 0;
        if (!isArrayCtor && valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.Name && !hasEnvEachMod && !modHasEach(modLoc)) {
          let candNameId = this.dae.getExprData1(valExprId);
          if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, candNameId, 1)) >= 0 || this.hasArrayShape(candNameId)) {
            srcArr1DNameId = candNameId;
          }
        }
        for (let i: u32 = 1; i <= dim1; i++) {
          let elemNameId = concatArrayIndex1D(pool, fullVarNameId, i);
          let elemExprId = isArrayCtor && (i - 1) < ctorCount
            ? getArrayCtorElement(this.dae, valExprId, i - 1)
            : (srcArr1DNameId != 0 ? this.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, srcArr1DNameId, i)) : valExprId);
          let isRealAttr = varType == (VarType.Real as i32);
          let elemStartId = sliceAttrExpr1D(this.dae, declStartId, i - 1, isRealAttr);
          let elemFixedId = sliceAttrExpr1D(this.dae, declFixedId, i - 1);
          let elemMinId = sliceAttrExpr1D(this.dae, declMinId, i - 1, isRealAttr);
          let elemMaxId = sliceAttrExpr1D(this.dae, declMaxId, i - 1, isRealAttr);
          let elemNominalId = sliceAttrExpr1D(this.dae, declNominalId, i - 1, isRealAttr);
          let elemDisplayUnitId = sliceAttrExpr1D(this.dae, declDisplayUnitId, i - 1);
          let elemQuantityId = sliceAttrExpr1D(this.dae, declQuantityId, i - 1);

          let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
          let elemStartVal: f64 = 0.0;
          if (elemStartId != 0xffffffff) {
            let ek = this.dae.getExprKind(elemStartId);
            if (ek == (ExprKind.RealLiteral as i32)) {
              elemStartVal = this.dae.getExprRealValue(elemStartId);
            } else if (ek == (ExprKind.IntLiteral as i32)) {
              elemStartVal = this.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
            }
          } else if (elemExprId != 0xffffffff && isParamOrConst) {
            let ek = this.dae.getExprKind(elemExprId);
            if (ek == (ExprKind.RealLiteral as i32)) {
              elemStartVal = this.dae.getExprRealValue(elemExprId);
            } else if (ek == (ExprKind.IntLiteral as i32)) {
              elemStartVal = this.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
            }
          }
          let elemVarIdx = this.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
          if (elemExprId != 0xffffffff && setElemBinding) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
          }
          if (elemStartId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
          } else if (elemExprId != 0xffffffff && isParamOrConst) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
          }
          if (elemFixedId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
          }
          if (elemMinId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
          }
          if (elemMaxId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
          }
          if (elemNominalId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
          }
          if (elemDisplayUnitId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
          }
          if (subtypeUnitId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
          }
          if (elemQuantityId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
          }
          if (declDescId != 0xffffffff) {
            this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
          }
          count++;
        }
      } else if (dim1 > 0 && dim2 > 0 && dim3 == 0 && dim4 == 0) {
        let isArrayCtor = valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
        let rowCount = isArrayCtor ? getArrayCtorCount(this.dae, valExprId) : 0;
        let srcArr2DNameId: u32 = 0;
        if (!isArrayCtor && valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.Name && !hasEnvEachMod && !modHasEach(modLoc)) {
          let candNameId = this.dae.getExprData1(valExprId);
          if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, candNameId, 1, 1)) >= 0) {
            srcArr2DNameId = candNameId;
          }
        }
        for (let i: u32 = 1; i <= dim1; i++) {
          let rowExprId = isArrayCtor && (i - 1) < rowCount
            ? getArrayCtorElement(this.dae, valExprId, i - 1)
            : valExprId;
          let isRowCtor = rowExprId != 0xffffffff && this.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
          let colCount = isRowCtor ? getArrayCtorCount(this.dae, rowExprId) : 0;
          let srcRow1DNameId: u32 = 0;
          if (!isRowCtor && srcArr2DNameId == 0 && rowExprId != 0xffffffff && this.dae.getExprKind(rowExprId) == ExprKind.Name) {
            let rCand = this.dae.getExprData1(rowExprId);
            if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, rCand, 1)) >= 0 || this.hasArrayShape(rCand)) {
              srcRow1DNameId = rCand;
            }
          }
          for (let j: u32 = 1; j <= dim2; j++) {
            let elemNameId = concatArrayIndex2D(pool, fullVarNameId, i, j);
            let elemExprId = isRowCtor && (j - 1) < colCount
              ? getArrayCtorElement(this.dae, rowExprId, j - 1)
              : (srcArr2DNameId != 0
                ? this.dae.addExpression(ExprKind.Name, concatArrayIndex2D(pool, srcArr2DNameId, i, j))
                : (srcRow1DNameId != 0
                  ? this.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, srcRow1DNameId, j))
                  : rowExprId));
            let elemStartId = sliceAttrExpr2D(this.dae, declStartId, i - 1, j - 1);
            let elemFixedId = sliceAttrExpr2D(this.dae, declFixedId, i - 1, j - 1);
            let elemMinId = sliceAttrExpr2D(this.dae, declMinId, i - 1, j - 1);
            let elemMaxId = sliceAttrExpr2D(this.dae, declMaxId, i - 1, j - 1);
            let elemNominalId = sliceAttrExpr2D(this.dae, declNominalId, i - 1, j - 1);
            let elemDisplayUnitId = sliceAttrExpr2D(this.dae, declDisplayUnitId, i - 1, j - 1);
            let elemQuantityId = sliceAttrExpr2D(this.dae, declQuantityId, i - 1, j - 1);

            let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
            let elemStartVal: f64 = 0.0;
            if (elemStartId != 0xffffffff) {
              let ek = this.dae.getExprKind(elemStartId);
              if (ek == (ExprKind.RealLiteral as i32)) {
                elemStartVal = this.dae.getExprRealValue(elemStartId);
              } else if (ek == (ExprKind.IntLiteral as i32)) {
                elemStartVal = this.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
              }
            } else if (elemExprId != 0xffffffff && isParamOrConst) {
              let ek = this.dae.getExprKind(elemExprId);
              if (ek == (ExprKind.RealLiteral as i32)) {
                elemStartVal = this.dae.getExprRealValue(elemExprId);
              } else if (ek == (ExprKind.IntLiteral as i32)) {
                elemStartVal = this.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
              }
            }
            let elemVarIdx = this.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
            if (elemExprId != 0xffffffff && setElemBinding) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
            }
            if (elemStartId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
            } else if (elemExprId != 0xffffffff && isParamOrConst) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
            }
            if (elemFixedId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
            }
            if (elemMinId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
            }
            if (elemMaxId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
            }
            if (elemNominalId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
            }
            if (elemDisplayUnitId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
            }
            if (subtypeUnitId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
            }
            if (elemQuantityId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
            }
            if (declDescId != 0xffffffff) {
              this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
            }
            count++;
          }
        }
      } else if (dim1 > 0 && dim2 > 0 && dim3 > 0 && dim4 == 0) {
        let isArrayCtor = valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
        let d1Count = isArrayCtor ? getArrayCtorCount(this.dae, valExprId) : 0;
        for (let i: u32 = 1; i <= dim1; i++) {
          let m2ExprId = isArrayCtor && (i - 1) < d1Count
            ? getArrayCtorElement(this.dae, valExprId, i - 1)
            : valExprId;
          let isM2Ctor = m2ExprId != 0xffffffff && this.dae.getExprKind(m2ExprId) == ExprKind.ArrayCtor;
          let d2Count = isM2Ctor ? getArrayCtorCount(this.dae, m2ExprId) : 0;
          for (let j: u32 = 1; j <= dim2; j++) {
            let rowExprId = isM2Ctor && (j - 1) < d2Count
              ? getArrayCtorElement(this.dae, m2ExprId, j - 1)
              : m2ExprId;
            let isRowCtor = rowExprId != 0xffffffff && this.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
            let d3Count = isRowCtor ? getArrayCtorCount(this.dae, rowExprId) : 0;
            for (let k: u32 = 1; k <= dim3; k++) {
              let elemNameId = concatArrayIndex3D(pool, fullVarNameId, i, j, k);
              let elemExprId = isRowCtor && (k - 1) < d3Count
                ? getArrayCtorElement(this.dae, rowExprId, k - 1)
                : rowExprId;
              let elemStartId = sliceAttrExpr3D(this.dae, declStartId, i - 1, j - 1, k - 1);
              let elemFixedId = sliceAttrExpr3D(this.dae, declFixedId, i - 1, j - 1, k - 1);
              let elemMinId = sliceAttrExpr3D(this.dae, declMinId, i - 1, j - 1, k - 1);
              let elemMaxId = sliceAttrExpr3D(this.dae, declMaxId, i - 1, j - 1, k - 1);
              let elemNominalId = sliceAttrExpr3D(this.dae, declNominalId, i - 1, j - 1, k - 1);
              let elemDisplayUnitId = sliceAttrExpr3D(this.dae, declDisplayUnitId, i - 1, j - 1, k - 1);
              let elemQuantityId = sliceAttrExpr3D(this.dae, declQuantityId, i - 1, j - 1, k - 1);

              let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
              let elemStartVal: f64 = 0.0;
              if (elemStartId != 0xffffffff) {
                let ek = this.dae.getExprKind(elemStartId);
                if (ek == (ExprKind.RealLiteral as i32)) {
                  elemStartVal = this.dae.getExprRealValue(elemStartId);
                } else if (ek == (ExprKind.IntLiteral as i32)) {
                  elemStartVal = this.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
                }
              } else if (elemExprId != 0xffffffff && isParamOrConst) {
                let ek = this.dae.getExprKind(elemExprId);
                if (ek == (ExprKind.RealLiteral as i32)) {
                  elemStartVal = this.dae.getExprRealValue(elemExprId);
                } else if (ek == (ExprKind.IntLiteral as i32)) {
                  elemStartVal = this.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
                }
              }
              let elemVarIdx = this.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
              if (elemExprId != 0xffffffff && setElemBinding) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
              }
              if (elemStartId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
              } else if (elemExprId != 0xffffffff && isParamOrConst) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
              }
              if (elemFixedId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
              }
              if (elemMinId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
              }
              if (elemMaxId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
              }
              if (elemNominalId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
              }
              if (elemDisplayUnitId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
              }
              if (subtypeUnitId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
              }
              if (elemQuantityId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
              }
              if (declDescId != 0xffffffff) {
                this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
              }
              count++;
            }
          }
        }
      } else if (dim1 > 0 && dim2 > 0 && dim3 > 0 && dim4 > 0) {
        let isArrayCtor = valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.ArrayCtor;
        let d1Count = isArrayCtor ? getArrayCtorCount(this.dae, valExprId) : 0;
        for (let i: u32 = 1; i <= dim1; i++) {
          let m2ExprId = isArrayCtor && (i - 1) < d1Count
            ? getArrayCtorElement(this.dae, valExprId, i - 1)
            : valExprId;
          let isM2Ctor = m2ExprId != 0xffffffff && this.dae.getExprKind(m2ExprId) == ExprKind.ArrayCtor;
          let d2Count = isM2Ctor ? getArrayCtorCount(this.dae, m2ExprId) : 0;
          for (let j: u32 = 1; j <= dim2; j++) {
            let m3ExprId = isM2Ctor && (j - 1) < d2Count
              ? getArrayCtorElement(this.dae, m2ExprId, j - 1)
              : m2ExprId;
            let isM3Ctor = m3ExprId != 0xffffffff && this.dae.getExprKind(m3ExprId) == ExprKind.ArrayCtor;
            let d3Count = isM3Ctor ? getArrayCtorCount(this.dae, m3ExprId) : 0;
            for (let k: u32 = 1; k <= dim3; k++) {
              let prefix3DId = concatArrayIndex3D(pool, fullVarNameId, i, j, k);
              let rowExprId = isM3Ctor && (k - 1) < d3Count
                ? getArrayCtorElement(this.dae, m3ExprId, k - 1)
                : m3ExprId;
              let isRowCtor = rowExprId != 0xffffffff && this.dae.getExprKind(rowExprId) == ExprKind.ArrayCtor;
              let d4Count = isRowCtor ? getArrayCtorCount(this.dae, rowExprId) : 0;
              for (let l: u32 = 1; l <= dim4; l++) {
                let elemNameId = concatArrayIndex1D(pool, prefix3DId, l);
                let elemExprId = isRowCtor && (l - 1) < d4Count
                  ? getArrayCtorElement(this.dae, rowExprId, l - 1)
                  : rowExprId;
                let elemStartId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declStartId, i - 1, j - 1, k - 1), l - 1);
                let elemFixedId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declFixedId, i - 1, j - 1, k - 1), l - 1);
                let elemMinId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declMinId, i - 1, j - 1, k - 1), l - 1);
                let elemMaxId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declMaxId, i - 1, j - 1, k - 1), l - 1);
                let elemNominalId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declNominalId, i - 1, j - 1, k - 1), l - 1);
                let elemDisplayUnitId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declDisplayUnitId, i - 1, j - 1, k - 1), l - 1);
                let elemQuantityId = sliceAttrExpr1D(this.dae, sliceAttrExpr3D(this.dae, declQuantityId, i - 1, j - 1, k - 1), l - 1);

                let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
                let elemStartVal: f64 = 0.0;
                if (elemStartId != 0xffffffff) {
                  let ek = this.dae.getExprKind(elemStartId);
                  if (ek == (ExprKind.RealLiteral as i32)) {
                    elemStartVal = this.dae.getExprRealValue(elemStartId);
                  } else if (ek == (ExprKind.IntLiteral as i32)) {
                    elemStartVal = this.dae.getExprData().get(elemStartId * EXPR_STRIDE + EXPR_DATA1) as f64;
                  }
                } else if (elemExprId != 0xffffffff && isParamOrConst) {
                  let ek = this.dae.getExprKind(elemExprId);
                  if (ek == (ExprKind.RealLiteral as i32)) {
                    elemStartVal = this.dae.getExprRealValue(elemExprId);
                  } else if (ek == (ExprKind.IntLiteral as i32)) {
                    elemStartVal = this.dae.getExprData().get(elemExprId * EXPR_STRIDE + EXPR_DATA1) as f64;
                  }
                }
                let elemVarIdx = this.dae.addVariable(elemNameId, varType, variability, effectiveCausality, elemStartVal, varFlags);
                if (elemExprId != 0xffffffff && setElemBinding) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Binding as u32, elemExprId);
                }
                if (elemStartId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemStartId);
                } else if (elemExprId != 0xffffffff && isParamOrConst) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Start as u32, elemExprId);
                }
                if (elemFixedId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Fixed as u32, elemFixedId);
                }
                if (elemMinId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Min as u32, elemMinId);
                }
                if (elemMaxId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Max as u32, elemMaxId);
                }
                if (elemNominalId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Nominal as u32, elemNominalId);
                }
                if (elemDisplayUnitId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.DisplayUnit as u32, elemDisplayUnitId);
                }
                if (subtypeUnitId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Unit as u32, subtypeUnitId);
                }
                if (elemQuantityId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Quantity as u32, elemQuantityId);
                }
                if (declDescId != 0xffffffff) {
                  this.dae.setVarAttrExpr(elemVarIdx, VarAttrKind.Description as u32, declDescId);
                }
                count++;
              }
            }
          }
        }
      } else {
        let isParamOrConst = variability == (Variability.Parameter as i32) || variability == (Variability.Constant as i32);
        let varIdx = this.dae.addVariable(fullVarNameId, varType, variability, effectiveCausality, (isParamOrConst || declStartId != 0xffffffff) ? startVal : 0.0, varFlags);
        if (valExprId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Binding as u32, valExprId);
        }
        if (declStartId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Start as u32, declStartId);
        } else if (valExprId != 0xffffffff && isParamOrConst) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Start as u32, valExprId);
        }
        if (declFixedId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Fixed as u32, declFixedId);
        }
        if (declMinId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Min as u32, declMinId);
        }
        if (declMaxId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Max as u32, declMaxId);
        }
        if (declNominalId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Nominal as u32, declNominalId);
        }
        if (declDisplayUnitId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.DisplayUnit as u32, declDisplayUnitId);
        }
        if (subtypeUnitId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Unit as u32, subtypeUnitId);
        }
        if (declQuantityId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Quantity as u32, declQuantityId);
        }
        if (declDescId != 0xffffffff) {
          this.dae.setVarAttrExpr(varIdx, VarAttrKind.Description as u32, declDescId);
        }
        count++;
      }

      if (dim1 > 0 && valExprId != 0xffffffff && !setElemBinding) {
        let lhsNameExpr = this.dae.addExpression(ExprKind.Name, fullVarNameId);
        let pIdx = this.pendingArrayCount++;
        this.pendingArrayLhs.set(pIdx, lhsNameExpr);
        this.pendingArrayRhs.set(pIdx, valExprId);
      }
    } else if (typeNameId != 0) {
      let subClassLoc: u64 = this.findClassLoc(this.currentClassLoc, typeNameId, pool);
      if (locIsNull(subClassLoc) && typeNameId == internStaticString(pool, "Complex")) {
        subClassLoc = this.findClassLoc(this.rootProgramLoc, typeNameId, pool);
      }
      if (!locIsNull(subClassLoc)) {
        let isConn = isConnectorClassLoc(subClassLoc);
        let isRec = isRecordClassLoc(subClassLoc);
        let isExpandable = isExpandableConnectorClassLoc(subClassLoc, this.rootProgramLoc, pool);
        if (isExpandable) {
          if (dim1 > 0 && dim2 == 0) {
            for (let i: u32 = 1; i <= dim1; i++) {
              let subPrefix = concatArrayIndex1D(pool, fullVarNameId, i);
              this.registerExpandableBus(subPrefix);
            }
          } else {
            this.registerExpandableBus(fullVarNameId);
          }
        }
        let nextIsTopLevelInterface = false;
        let nextParentCausality = Causality.Local;
        if (prefixPathId == 0) {
          if (isConn) {
            nextIsTopLevelInterface = true;
            nextParentCausality = causality;
          } else if (isRec && causality != (Causality.Local as i32)) {
            nextIsTopLevelInterface = true;
            nextParentCausality = causality;
          }
        } else if (isTopLevelInterface) {
          if (isConn) {
            nextIsTopLevelInterface = true;
          } else if (isRec && parentCausality != (Causality.Local as i32)) {
            nextIsTopLevelInterface = true;
            nextParentCausality = parentCausality;
          }
        }

        if (valExprId != 0xffffffff && !isRec) {
          this.setErrorAt(WasmBailReason.BindingExpr, declLoc);
          return 0;
        }
        let subEnvPtr: u32 = 0;
        if (origTypeNameId != 0 && origTypeNameId != typeNameId) {
          subEnvPtr = this.applyRedeclareShortMods(origTypeNameId, typeNameId, subEnvPtr, pool);
        }
        let classModLoc = findClassModificationLoc(modLoc);
        if (!locIsNull(classModLoc)) {
          if (subEnvPtr == 0) {
            subEnvPtr = ModificationEnvironment.create(0);
          }
          populateEnvFromClassModLoc(subEnvPtr, classModLoc, pool, this.exprVisitor);
        }
        if (this.curConstrainingModLoc != 0) {
          if (subEnvPtr == 0) {
            subEnvPtr = ModificationEnvironment.create(0);
          }
          populateEnvFromClassModLoc(subEnvPtr, this.curConstrainingModLoc, pool, this.exprVisitor, true);
        }
        if (!locIsNull(this.currentClassLoc) && typeNameId != 0) {
          let extLoc = locFindDescendant(this.currentClassLoc, SyntaxType.EXTENDS_CLAUSE);
          if (!locIsNull(extLoc)) {
            let extModLoc = findClassModificationLoc(extLoc);
            if (!locIsNull(extModLoc)) {
              let nestedTypeModLoc = findElementModClassModLoc(extModLoc, typeNameId, pool);
              if (!locIsNull(nestedTypeModLoc)) {
                if (subEnvPtr == 0) {
                  subEnvPtr = ModificationEnvironment.create(0);
                }
                populateEnvFromClassModLoc(subEnvPtr, nestedTypeModLoc, pool, this.exprVisitor, true);
              }
            }
          }
        }
        let recCallEquation = false;
        if (isRec && valExprId != 0xffffffff && dim1 == 0) {
          if (subEnvPtr == 0) {
            subEnvPtr = ModificationEnvironment.create(0);
          }
          let resolvedRecBinding = this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(subEnvPtr), subClassLoc, valExprId, declLoc, modLoc, pool);
          if (!resolvedRecBinding) {
            recCallEquation = true;
          }
        }
        if (this.scopeStackPtr != 0) {
          let ssScope = changetype<ScopeStack>(this.scopeStackPtr);
          if (origTypeNameId != 0 && origTypeNameId != typeNameId) {
            let origTypeEnv = ssScope.lookupNested(origTypeNameId);
            if (origTypeEnv == 0) {
              origTypeEnv = ssScope.lookupNestedPath(pool, origTypeNameId);
            }
            if (origTypeEnv != 0) {
              if (subEnvPtr == 0) {
                subEnvPtr = ModificationEnvironment.create(0);
              }
              changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(origTypeEnv));
            }
          }
          let typeEnv = ssScope.lookupNested(typeNameId);
          if (typeEnv == 0) {
            typeEnv = ssScope.lookupNestedPath(pool, typeNameId);
          }
          if (typeEnv != 0) {
            if (subEnvPtr == 0) {
              subEnvPtr = ModificationEnvironment.create(0);
            }
            changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(typeEnv));
          }
          let outerChildEnv = ssScope.lookupNestedCurrentPrefix(compNameId);
          if (outerChildEnv == 0 && prefixPathId != 0) {
            outerChildEnv = ssScope.lookupNestedRootPath(pool, fullVarNameId);
          }
          if (outerChildEnv != 0) {
            if (subEnvPtr == 0) {
              subEnvPtr = ModificationEnvironment.create(0);
            }
            if (isRec && valExprId != 0xffffffff) {
              changetype<ModificationEnvironment>(subEnvPtr).mergeDefaultsFrom(changetype<ModificationEnvironment>(outerChildEnv));
            } else {
              changetype<ModificationEnvironment>(subEnvPtr).mergeFrom(changetype<ModificationEnvironment>(outerChildEnv));
            }
          }
        }
        let isCompProtected = (varFlags & FLAG_VAR_PROTECTED) != 0;
        if (dim1 > 0) {
          this.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
          if (prefixPathId != 0) {
            this.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
          }
        }
        let prevParentFlowFlags = this.parentFlowFlags;
        if (isConnectorClassLoc(this.currentClassLoc) || (isOmcNewInst() && isConnectorClassLoc(subClassLoc))) {
          this.parentFlowFlags |= varFlags & (FLAG_VAR_FLOW | FLAG_VAR_STREAM);
        }
        let connVarStart = this.dae.varCount;
        let recArrayCallEq = false;
        if (isRec && dim1 > 0 && valExprId != 0xffffffff && this.dae.getExprKind(valExprId) == ExprKind.Call) {
          let callFnId = this.dae.getExprData1(valExprId);
          let fnClsLoc = this.findClassLoc(this.currentClassLoc, callFnId, pool);
          if (locIsNull(fnClsLoc)) fnClsLoc = this.findClassLoc(this.rootProgramLoc, callFnId, pool);
          let resRecCls = this.resolveRecordClassLoc(subClassLoc, pool);
          let resFnCls = this.resolveRecordClassLoc(fnClsLoc, pool);
          let isCallRecCtor = (
            resFnCls == resRecCls ||
            this.isClassDerivedFrom(resFnCls, resRecCls, pool) ||
            (!locIsNull(resFnCls) && isRecordClassLoc(resFnCls)) ||
            (!locIsNull(fnClsLoc) && isRecordClassLoc(fnClsLoc)) ||
            (locIsNull(fnClsLoc) && !locIsNull(resRecCls) && getPathLastPart(pool, callFnId) == getClassNameIdLoc(pool, resRecCls))
          );
          if (!isCallRecCtor) recArrayCallEq = true;
        }
        let elemRecTypeId: u32 = (this.componentTypesPtr != 0 && this.componentTypes.has(fullVarNameId))
          ? (this.componentTypes.get(fullVarNameId) as u32)
          : (complexCanonTypeId != 0 ? complexCanonTypeId : typeNameId);
        if (dim1 > 0 && dim2 == 0) {
          for (let i: u32 = 1; i <= dim1; i++) {
            let elemWatermark = ModificationEnvironment.getWatermark();
            let subPrefix = concatArrayIndex1D(pool, fullVarNameId, i);
            if (this.componentTypesPtr != 0 && elemRecTypeId != 0) {
              this.componentTypes.set(subPrefix, elemRecTypeId);
            }
            let elemEnvPtr = subEnvPtr != 0 ? this.sliceEnvForArrayElem1D(subEnvPtr, i, prefixPathId, pool) : 0;
            let elemRecEqExpr: u32 = 0xffffffff;
            if (isRec && valExprId != 0xffffffff && !recArrayCallEq) {
              if (elemEnvPtr == 0 || elemEnvPtr == subEnvPtr) {
                elemEnvPtr = ModificationEnvironment.create(0);
                if (subEnvPtr != 0) {
                  changetype<ModificationEnvironment>(elemEnvPtr).mergeFrom(changetype<ModificationEnvironment>(subEnvPtr));
                }
              }
              let k = this.dae.getExprKind(valExprId);
              if (k == ExprKind.ArrayCtor) {
                let ctorCount = getArrayCtorCount(this.dae, valExprId);
                if (i <= ctorCount) {
                  let slicedVal = getArrayCtorElement(this.dae, valExprId, i - 1);
                  if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedVal, declLoc, modLoc, pool)) {
                    elemRecEqExpr = slicedVal;
                  }
                }
              } else if (k == ExprKind.Name) {
                let srcArrayNameId = this.dae.getExprData1(valExprId);
                let elemSrcNameId = concatArrayIndex1D(pool, srcArrayNameId, i);
                let elemValExprId = this.dae.addExpression(ExprKind.Name, elemSrcNameId);
                if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, elemValExprId, declLoc, modLoc, pool)) {
                  elemRecEqExpr = elemValExprId;
                }
              } else if (k == ExprKind.Call) {
                let fnNameId = this.dae.getExprData1(valExprId);
                let argCount = this.dae.getExprRight(valExprId);
                let aStart = this.tempBuffer.length;
                for (let a: u32 = 0; a < argCount; a++) {
                  let aExprId = this.dae.getCallArgExprId(valExprId, a);
                  let slicedArg = aExprId;
                  if (aExprId != 0xffffffff && this.dae.getExprKind(aExprId) == ExprKind.ArrayCtor) {
                    let cCount = getArrayCtorCount(this.dae, aExprId);
                    if (i <= cCount) {
                      slicedArg = getArrayCtorElement(this.dae, aExprId, i - 1);
                    }
                  }
                  this.tempBuffer.push(slicedArg);
                }
                let slicedCallId = this.dae.addExpression(ExprKind.Call, fnNameId, argCount > 0 ? this.tempBuffer.get(aStart) : 0xffffffff, argCount);
                for (let a: u32 = 1; a < argCount; a++) {
                  this.dae.addExpression(ExprKind.Tuple, 0, this.tempBuffer.get(aStart + a), 0);
                }
                this.tempBuffer.length = aStart;
                if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedCallId, declLoc, modLoc, pool)) {
                  elemRecEqExpr = slicedCallId;
                }
              }
            }
            let varStartIdx = this.dae.varCount;
            this.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
            count += this.instantiateClassLoc(subClassLoc, subPrefix, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
            this.scopeStack.pop();
            ModificationEnvironment.restoreWatermark(elemWatermark);
            let varEndIdx = this.dae.varCount;
            if (isRec) {
              if (variability == (Variability.Constant as i32)) {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                  vAcc.variability = Variability.Constant as i32;
                  if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
                }
              } else if (variability == (Variability.Parameter as i32)) {
                let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                  if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
                    vAcc.variability = Variability.Parameter as i32;
                  }
                  if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
                }
              } else if (variability == (Variability.Discrete as i32)) {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                  if (vAcc.variability == (Variability.Continuous as i32)) {
                    vAcc.variability = Variability.Discrete as i32;
                  }
                }
              } else {
                for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                  let vVar = VarAccessor.at(this.dae.getVarData(), v).variability;
                  if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                    let bExpr = this.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                    if (bExpr != 0xffffffff && (this.isOmcCompatibility ? this.exprContainsTime(bExpr, pool) : this.exprDependsOnContinuous(bExpr, pool))) {
                      this.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                      let lhsNameExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(v));
                      this.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                    }
                  }
                }
              }
            }
            if (elemRecEqExpr != 0xffffffff) {
              this.emitExpandedEquation(this.dae.addExpression(ExprKind.Name, subPrefix), elemRecEqExpr, false);
            }
          }
          if (recArrayCallEq) {
            let lhsNameExpr = this.dae.addExpression(ExprKind.Name, fullVarNameId);
            if (
              this.isOmcCompatibility &&
              isOmcNewInst() &&
              this.isComplexComponent(concatArrayIndex1D(pool, fullVarNameId, 1)) &&
              this.dae.getExprKind(valExprId) == ExprKind.Call
            ) {
              let pIdx = this.pendingArrayCount++;
              this.pendingArrayLhs.set(pIdx, lhsNameExpr);
              this.pendingArrayRhs.set(pIdx, valExprId);
            } else {
              this.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
            }
          }
        } else if (dim1 > 0 && dim2 > 0) {
          for (let i: u32 = 1; i <= dim1; i++) {
            for (let j: u32 = 1; j <= dim2; j++) {
              let elemWatermark = ModificationEnvironment.getWatermark();
              let subPrefix = concatArrayIndex2D(pool, fullVarNameId, i, j);
              if (this.componentTypesPtr != 0 && elemRecTypeId != 0) {
                this.componentTypes.set(subPrefix, elemRecTypeId);
              }
              let elemEnvPtr = subEnvPtr != 0 ? this.sliceEnvForArrayElem2D(subEnvPtr, i, j, dim2, prefixPathId, pool) : 0;
              let elemRecEqExpr: u32 = 0xffffffff;
              if (isRec && valExprId != 0xffffffff && !recArrayCallEq) {
                if (elemEnvPtr == 0 || elemEnvPtr == subEnvPtr) {
                  elemEnvPtr = ModificationEnvironment.create(0);
                  if (subEnvPtr != 0) {
                    changetype<ModificationEnvironment>(elemEnvPtr).mergeFrom(changetype<ModificationEnvironment>(subEnvPtr));
                  }
                }
                let k = this.dae.getExprKind(valExprId);
                if (k == ExprKind.ArrayCtor) {
                  let rowCount = getArrayCtorCount(this.dae, valExprId);
                  if (i <= rowCount) {
                    let rowElem = getArrayCtorElement(this.dae, valExprId, i - 1);
                    if (rowElem != 0xffffffff && this.dae.getExprKind(rowElem) == ExprKind.ArrayCtor) {
                      let colCount = getArrayCtorCount(this.dae, rowElem);
                      if (j <= colCount) {
                        let slicedVal = getArrayCtorElement(this.dae, rowElem, j - 1);
                        if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, slicedVal, declLoc, modLoc, pool)) {
                          elemRecEqExpr = slicedVal;
                        }
                      }
                    } else if (dim2 == 1 && j == 1) {
                      if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, rowElem, declLoc, modLoc, pool)) {
                        elemRecEqExpr = rowElem;
                      }
                    }
                  }
                } else if (k == ExprKind.Name) {
                  let srcArrayNameId = this.dae.getExprData1(valExprId);
                  let elemSrcNameId = concatArrayIndex2D(pool, srcArrayNameId, i, j);
                  let elemValExprId = this.dae.addExpression(ExprKind.Name, elemSrcNameId);
                  if (!this.populateEnvFromRecordBinding(changetype<ModificationEnvironment>(elemEnvPtr), subClassLoc, elemValExprId, declLoc, modLoc, pool)) {
                    elemRecEqExpr = elemValExprId;
                  }
                }
              }
              let varStartIdx = this.dae.varCount;
              this.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
              count += this.instantiateClassLoc(subClassLoc, subPrefix, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
              this.scopeStack.pop();
              ModificationEnvironment.restoreWatermark(elemWatermark);
              let varEndIdx = this.dae.varCount;
              if (isRec) {
                if (variability == (Variability.Constant as i32)) {
                  for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                    let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                    vAcc.variability = Variability.Constant as i32;
                    if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
                  }
                } else if (variability == (Variability.Parameter as i32)) {
                  let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
                  for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                    let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                    if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
                      vAcc.variability = Variability.Parameter as i32;
                    }
                    if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
                  }
                } else if (variability == (Variability.Discrete as i32)) {
                  for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                    let vAcc = VarAccessor.at(this.dae.getVarData(), v);
                    if (vAcc.variability == (Variability.Continuous as i32)) {
                      vAcc.variability = Variability.Discrete as i32;
                    }
                  }
                } else {
                  for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                    let vVar = VarAccessor.at(this.dae.getVarData(), v).variability;
                    if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                      let bExpr = this.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                      if (bExpr != 0xffffffff && (this.isOmcCompatibility ? this.exprContainsTime(bExpr, pool) : this.exprDependsOnContinuous(bExpr, pool))) {
                        this.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                        let lhsNameExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(v));
                        this.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                      }
                    }
                  }
                }
              }
              if (elemRecEqExpr != 0xffffffff) {
                this.emitExpandedEquation(this.dae.addExpression(ExprKind.Name, subPrefix), elemRecEqExpr, false);
              }
            }
          }
          if (recArrayCallEq) {
            let lhsNameExpr = this.dae.addExpression(ExprKind.Name, fullVarNameId);
            this.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
          }
        } else {
          let varStartIdx = this.dae.varCount;
          this.scopeStack.push(0, subEnvPtr, fullVarNameId, 0);
          count += this.instantiateClassLoc(subClassLoc, fullVarNameId, nextIsTopLevelInterface, nextParentCausality, isCompProtected);
          this.scopeStack.pop();
          if (isAutoOuterAtRoot) {
            this.registerAutoOuterEq(subClassLoc, fullVarNameId);
          }
          let varEndIdx = this.dae.varCount;
          if (variability == (Variability.Constant as i32)) {
            for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
              let vAcc = VarAccessor.at(this.dae.getVarData(), v);
              vAcc.variability = Variability.Constant as i32;
              if ((varFlags & FLAG_VAR_FINAL) != 0) vAcc.setFlag(FLAG_VAR_FINAL);
            }
          } else if (variability == (Variability.Parameter as i32)) {
            let propFlags = varFlags & (FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
            for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
              let vAcc = VarAccessor.at(this.dae.getVarData(), v);
              if (vAcc.variability == (Variability.Continuous as i32) || vAcc.variability == (Variability.Discrete as i32)) {
                vAcc.variability = Variability.Parameter as i32;
              }
              if (propFlags != 0 && vAcc.variability == (Variability.Parameter as i32)) vAcc.setFlag(propFlags);
            }
          } else if (variability == (Variability.Discrete as i32)) {
            for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
              let vAcc = VarAccessor.at(this.dae.getVarData(), v);
              if (vAcc.variability == (Variability.Continuous as i32)) {
                vAcc.variability = Variability.Discrete as i32;
              }
            }
          }
          if (isRec) {
            if (variability != (Variability.Constant as i32) && variability != (Variability.Parameter as i32) && variability != (Variability.Discrete as i32)) {
              for (let v: u32 = varStartIdx; v < varEndIdx; v++) {
                let vVar = VarAccessor.at(this.dae.getVarData(), v).variability;
                if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
                  let bExpr = this.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
                  if (bExpr != 0xffffffff && (this.isOmcCompatibility ? this.exprContainsTime(bExpr, pool) : this.exprDependsOnContinuous(bExpr, pool))) {
                    this.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
                    let lhsNameExpr = this.dae.addExpression(ExprKind.Name, this.dae.getVarNameId(v));
                    this.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
                  }
                }
              }
              if (valExprId != 0xffffffff && !isRec) {
                let k = this.dae.getExprKind(valExprId);
                if (k == ExprKind.Call) {
                  let fnNameId = this.dae.getExprData1(valExprId);
                  let calledClassLoc = this.findClassLoc(this.currentClassLoc, fnNameId, pool);
                  if (locIsNull(calledClassLoc)) {
                    calledClassLoc = this.findClassLoc(this.rootProgramLoc, fnNameId, pool);
                  }
                  if (locIsNull(calledClassLoc) || !isRecordClassLoc(calledClassLoc)) {
                    let lhsNameExpr = this.dae.addExpression(ExprKind.Name, fullVarNameId);
                    this.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
                  }
                }
              }
            }
            if (recCallEquation) {
              let lhsNameExpr = this.dae.addExpression(ExprKind.Name, fullVarNameId);
              this.dae.addEquation(EqKind.Simple, lhsNameExpr, valExprId, 0);
            }
          }
        }
        this.parentFlowFlags = prevParentFlowFlags;
        if (isConn) {
          let connVarEnd = this.dae.varCount;
          for (let cv: u32 = connVarStart; cv < connVarEnd; cv++) {
            let cIdx = this.connectorBoundVarCount++;
            this.connectorBoundVars.set(cIdx, cv);
          }
        }
      }
    }

    return count;
  }

  private trySliceArrayExpr1D(exprId: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
    if (exprId == 0xffffffff) return 0xffffffff;
    let ek = this.dae.getExprKind(exprId);
    if (ek == ExprKind.ArrayCtor) {
      let ctorCount = getArrayCtorCount(this.dae, exprId);
      if (i >= 1 && i <= ctorCount) {
        return getArrayCtorElement(this.dae, exprId, i - 1);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Name) {
      let nId = this.dae.getExprData1(exprId);
      let targetId = nId;
      let d1 = this.getArrayShapeDim(targetId, 1);
      let d2 = this.getArrayShapeDim(targetId, 2);
      if (d1 == 0 && prefixPathId != 0 && !pool.hasDot(nId)) {
        let pId = pool.concatIds(prefixPathId, nId);
        d1 = this.getArrayShapeDim(pId, 1);
        d2 = this.getArrayShapeDim(pId, 2);
        if (d1 > 0) targetId = pId;
      }
      if (d1 == 0) {
        if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, 1)) >= 0) {
          d1 = 1;
          d2 = 1;
          while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, d2 + 1)) >= 0) d2++;
        } else if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, targetId, 1)) >= 0) {
          d1 = 1;
        } else if (prefixPathId != 0 && !pool.hasDot(nId)) {
          let pId = pool.concatIds(prefixPathId, nId);
          if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, 1)) >= 0) {
            targetId = pId;
            d1 = 1;
            d2 = 1;
            while (this.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, d2 + 1)) >= 0) d2++;
          } else if (this.dae.lookupVariableByName(concatArrayIndex1D(pool, pId, 1)) >= 0) {
            targetId = pId;
            d1 = 1;
          }
        }
      }
      if (d1 > 0) {
        if (d2 > 0) {
          let rowStart = this.tempBuffer.length;
          for (let j: u32 = 1; j <= d2; j++) {
            let elemNameId = concatArrayIndex2D(pool, targetId, i, j);
            this.tempBuffer.push(this.dae.addExpression(ExprKind.Name, elemNameId));
          }
          let rowCtor = addArrayCtorFromChunked(this.dae, this.tempBuffer, rowStart, d2);
          this.tempBuffer.length = rowStart;
          return rowCtor;
        }
        let elemNameId = concatArrayIndex1D(pool, targetId, i);
        return this.dae.addExpression(ExprKind.Name, elemNameId);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Unary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let inner = this.dae.getExprLeft(exprId);
      let sliced = this.trySliceArrayExpr1D(inner, i, prefixPathId, pool);
      if (sliced != 0xffffffff) {
        return this.exprVisitor.lowerUnary(op, sliced);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let right = this.dae.getExprRight(exprId);
      let sl = this.trySliceArrayExpr1D(left, i, prefixPathId, pool);
      let sr = this.trySliceArrayExpr1D(right, i, prefixPathId, pool);
      if (sl != 0xffffffff || sr != 0xffffffff) {
        return this.exprVisitor.lowerBinary(op, sl != 0xffffffff ? sl : left, sr != 0xffffffff ? sr : right);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Call) {
      let fnNameId = this.dae.getExprData1(exprId);
      let argCount = this.dae.getExprRight(exprId);
      if (poolMatchesSimple(pool, fnNameId, "fill") && argCount == 2) {
        return this.dae.getCallArgExprId(exprId, 0);
      }
      if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount == 1) {
        return this.dae.addIntLiteral(0);
      }
      if (poolMatchesSimple(pool, fnNameId, "ones") && argCount == 1) {
        return this.dae.addIntLiteral(1);
      }
      if (argCount >= 1 && (
          poolMatchesSimple(pool, fnNameId, "sin") || poolMatchesSimple(pool, fnNameId, "cos") ||
          poolMatchesSimple(pool, fnNameId, "tan") || poolMatchesSimple(pool, fnNameId, "asin") ||
          poolMatchesSimple(pool, fnNameId, "acos") || poolMatchesSimple(pool, fnNameId, "atan") ||
          poolMatchesSimple(pool, fnNameId, "atan2") || poolMatchesSimple(pool, fnNameId, "sinh") ||
          poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
          poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
          poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "sqrt") ||
          poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
          poolMatchesSimple(pool, fnNameId, "floor") || poolMatchesSimple(pool, fnNameId, "ceil") ||
          poolMatchesSimple(pool, fnNameId, "div") || poolMatchesSimple(pool, fnNameId, "mod") ||
          poolMatchesSimple(pool, fnNameId, "rem"))) {
        let anySliced = false;
        let aStart = this.exprVisitor.tempBuffer.length;
        for (let a: u32 = 0; a < argCount; a++) {
          let argExpr = this.dae.getCallArgExprId(exprId, a);
          let sa = this.trySliceArrayExpr1D(argExpr, i, prefixPathId, pool);
          if (sa != 0xffffffff) {
            anySliced = true;
            this.exprVisitor.tempBuffer.push(sa);
          } else {
            this.exprVisitor.tempBuffer.push(argExpr);
          }
        }
        if (anySliced) {
          let callId = this.exprVisitor.lowerFunctionCall(fnNameId, aStart, argCount);
          this.exprVisitor.tempBuffer.length = aStart;
          return callId;
        }
        this.exprVisitor.tempBuffer.length = aStart;
      }
    }
    return 0xffffffff;
  }

  private trySliceArrayExpr2D(exprId: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
    if (exprId == 0xffffffff) return 0xffffffff;
    let ek = this.dae.getExprKind(exprId);
    if (ek == ExprKind.ArrayCtor) {
      let rowCount = getArrayCtorCount(this.dae, exprId);
      if (i >= 1 && i <= rowCount) {
        let rowElem = getArrayCtorElement(this.dae, exprId, i - 1);
        if (rowElem != 0xffffffff && this.dae.getExprKind(rowElem) == ExprKind.ArrayCtor) {
          let colCount = getArrayCtorCount(this.dae, rowElem);
          if (j >= 1 && j <= colCount) {
            return getArrayCtorElement(this.dae, rowElem, j - 1);
          }
        } else if (dim2 == 1 && j == 1) {
          return rowElem;
        }
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Name) {
      let nId = this.dae.getExprData1(exprId);
      let targetId = nId;
      let d1 = this.getArrayShapeDim(targetId, 1);
      if (d1 == 0 && prefixPathId != 0 && !pool.hasDot(nId)) {
        let pId = pool.concatIds(prefixPathId, nId);
        d1 = this.getArrayShapeDim(pId, 1);
        if (d1 > 0) targetId = pId;
      }
      if (d1 == 0) {
        if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, targetId, 1, 1)) >= 0) {
          d1 = 1;
        } else if (prefixPathId != 0 && !pool.hasDot(nId)) {
          let pId = pool.concatIds(prefixPathId, nId);
          if (this.dae.lookupVariableByName(concatArrayIndex2D(pool, pId, 1, 1)) >= 0) {
            targetId = pId;
            d1 = 1;
          }
        }
      }
      if (d1 > 0) {
        let elemNameId = concatArrayIndex2D(pool, targetId, i, j);
        return this.dae.addExpression(ExprKind.Name, elemNameId);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Unary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let inner = this.dae.getExprLeft(exprId);
      let sliced = this.trySliceArrayExpr2D(inner, i, j, dim2, prefixPathId, pool);
      if (sliced != 0xffffffff) {
        return this.exprVisitor.lowerUnary(op, sliced);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Binary) {
      let op = this.dae.getExprData1(exprId) as u16;
      let left = this.dae.getExprLeft(exprId);
      let right = this.dae.getExprRight(exprId);
      let sl = this.trySliceArrayExpr2D(left, i, j, dim2, prefixPathId, pool);
      let sr = this.trySliceArrayExpr2D(right, i, j, dim2, prefixPathId, pool);
      if (sl != 0xffffffff || sr != 0xffffffff) {
        return this.exprVisitor.lowerBinary(op, sl != 0xffffffff ? sl : left, sr != 0xffffffff ? sr : right);
      }
      return 0xffffffff;
    }
    if (ek == ExprKind.Call) {
      let fnNameId = this.dae.getExprData1(exprId);
      let argCount = this.dae.getExprRight(exprId);
      if (poolMatchesSimple(pool, fnNameId, "fill") && argCount == 3) {
        return this.dae.getCallArgExprId(exprId, 0);
      }
      if (poolMatchesSimple(pool, fnNameId, "zeros") && argCount == 2) {
        return this.dae.addIntLiteral(0);
      }
      if (poolMatchesSimple(pool, fnNameId, "ones") && argCount == 2) {
        return this.dae.addIntLiteral(1);
      }
      if (argCount >= 1 && (
          poolMatchesSimple(pool, fnNameId, "sin") || poolMatchesSimple(pool, fnNameId, "cos") ||
          poolMatchesSimple(pool, fnNameId, "tan") || poolMatchesSimple(pool, fnNameId, "asin") ||
          poolMatchesSimple(pool, fnNameId, "acos") || poolMatchesSimple(pool, fnNameId, "atan") ||
          poolMatchesSimple(pool, fnNameId, "atan2") || poolMatchesSimple(pool, fnNameId, "sinh") ||
          poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
          poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
          poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "sqrt") ||
          poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
          poolMatchesSimple(pool, fnNameId, "floor") || poolMatchesSimple(pool, fnNameId, "ceil") ||
          poolMatchesSimple(pool, fnNameId, "div") || poolMatchesSimple(pool, fnNameId, "mod") ||
          poolMatchesSimple(pool, fnNameId, "rem"))) {
        let anySliced = false;
        let aStart = this.exprVisitor.tempBuffer.length;
        for (let a: u32 = 0; a < argCount; a++) {
          let argExpr = this.dae.getCallArgExprId(exprId, a);
          let sa = this.trySliceArrayExpr2D(argExpr, i, j, dim2, prefixPathId, pool);
          if (sa != 0xffffffff) {
            anySliced = true;
            this.exprVisitor.tempBuffer.push(sa);
          } else {
            this.exprVisitor.tempBuffer.push(argExpr);
          }
        }
        if (anySliced) {
          let callId = this.exprVisitor.lowerFunctionCall(fnNameId, aStart, argCount);
          this.exprVisitor.tempBuffer.length = aStart;
          return callId;
        }
        this.exprVisitor.tempBuffer.length = aStart;
      }
    }
    return 0xffffffff;
  }

  private sliceEnvForArrayElem(subEnvPtr: u32, is2D: boolean, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
    if (subEnvPtr == 0) return 0;
    let subEnvObj = changetype<ModificationEnvironment>(subEnvPtr);
    let parentSliced = subEnvObj.parentEnvPtr != 0
      ? this.sliceEnvForArrayElem(subEnvObj.parentEnvPtr, is2D, i, j, dim2, prefixPathId, pool)
      : 0;
    let elemEnvPtr: u32 = parentSliced != subEnvObj.parentEnvPtr ? ModificationEnvironment.create(parentSliced) : 0;

    for (let m: u32 = 0; m < subEnvObj.count; m++) {
      let entry = subEnvObj.getEntry(m);
      let eKeyHash = entry.keyHash;
      let eValExprId = entry.valExprId;
      let eChildEnvPtr = entry.childEnvPtr;
      let eRedeclHash = entry.redeclareTypeHash;
      let eIsFinal = entry.isFinal;
      let eIsEach = entry.isEach;
      let eIsRedeclare = entry.isRedeclare;

      let boundVal = eValExprId;
      let boundEach = eIsEach;
      let changed = false;
      if (!eIsEach && eValExprId != 0xffffffff) {
        let sv = is2D
          ? this.trySliceArrayExpr2D(eValExprId, i, j, dim2, prefixPathId, pool)
          : this.trySliceArrayExpr1D(eValExprId, i, prefixPathId, pool);
        if (sv != 0xffffffff) {
          boundVal = sv;
          boundEach = false;
          changed = true;
        }
      }
      let boundChild = eChildEnvPtr;
      if (!eIsEach && eChildEnvPtr != 0) {
        let sc = this.sliceEnvForArrayElem(eChildEnvPtr, is2D, i, j, dim2, prefixPathId, pool);
        if (sc != eChildEnvPtr) {
          boundChild = sc;
          changed = true;
        }
      }

      if (changed && elemEnvPtr == 0) {
        elemEnvPtr = ModificationEnvironment.create(parentSliced);
        let elemEnvObj = changetype<ModificationEnvironment>(elemEnvPtr);
        for (let prev: u32 = 0; prev < m; prev++) {
          let pe = subEnvObj.getEntry(prev);
          if (pe.valExprId != 0xffffffff) {
            elemEnvObj.bind(pe.keyHash, pe.valExprId, pe.isFinal, pe.isEach);
          }
          if (pe.childEnvPtr != 0) {
            elemEnvObj.bindNested(pe.keyHash, pe.childEnvPtr, pe.isFinal, pe.isEach);
          }
          if (pe.isRedeclare) {
            elemEnvObj.bindRedeclare(pe.keyHash, pe.redeclareTypeHash, pe.valExprId, pe.isFinal, pe.isEach);
          }
        }
      }

      if (elemEnvPtr != 0) {
        let elemEnvObj = changetype<ModificationEnvironment>(elemEnvPtr);
        if (boundVal != 0xffffffff) {
          elemEnvObj.bind(eKeyHash, boundVal, eIsFinal, boundEach);
        }
        if (boundChild != 0) {
          elemEnvObj.bindNested(eKeyHash, boundChild, eIsFinal, eIsEach);
        }
        if (eIsRedeclare) {
          elemEnvObj.bindRedeclare(eKeyHash, eRedeclHash, boundVal, eIsFinal, boundEach);
        }
      }
    }

    return elemEnvPtr != 0 ? elemEnvPtr : subEnvPtr;
  }

  private sliceEnvForArrayElem1D(subEnvPtr: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
    return this.sliceEnvForArrayElem(subEnvPtr, false, i, 1, 0, prefixPathId, pool);
  }

  private sliceEnvForArrayElem2D(subEnvPtr: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 {
    return this.sliceEnvForArrayElem(subEnvPtr, true, i, j, dim2, prefixPathId, pool);
  }


  // ── Delegated Algorithm Section Methods ──
  lowerAlgorithmSectionLoc(sectionLoc: u64, prefixPathId: u32) : u32 { return ka_lowerAlgorithmSectionLoc(this, sectionLoc, prefixPathId); }
  @inline stmtItemAt(i: u32) : u64 { return ka_stmtItemAt(this, i); }
  isStmtAtom(t: u16) : boolean { return ka_isStmtAtom(this, t); }
  collectStmtItems(nodeLoc: u64) : void { ka_collectStmtItems(this, nodeLoc); }
  lowerStatementLoc(loc: u64) : u32 { return ka_lowerStatementLoc(this, loc); }
  lowerStmtItemRange(from: u32, to: u32) : u32 { return ka_lowerStmtItemRange(this, from, to); }
  @inline patchStmt(stmtIdx: u32, field: u32, value: u32) : void { ka_patchStmt(this, stmtIdx, field, value); }
  stmtTargetVar(targetId: u32) : i32 { return ka_stmtTargetVar(this, targetId); }
  isNonAssignableTarget(targetId: u32) : boolean { return ka_isNonAssignableTarget(this, targetId); }
  lowerAssignmentStmt(loc: u64) : u32 { return ka_lowerAssignmentStmt(this, loc); }
  algCastToReal(valId: u32) : u32 { return ka_algCastToReal(this, valId); }
  isScalarIntExpr(id: u32) : boolean { return ka_isScalarIntExpr(this, id); }
  lowerCallStmt(loc: u64) : u32 { return ka_lowerCallStmt(this, loc); }
  lowerTupleAssignmentStmt(stmtLoc: u64, oelLoc: u64, callLoc: u64) : u32 { return ka_lowerTupleAssignmentStmt(this, stmtLoc, oelLoc, callLoc); }
  collectStmtBranches(start: u32, end: u32, openKw: string, elseIfKw: string, endKw: string) : void { ka_collectStmtBranches(this, start, end, openKw, elseIfKw, endKw); }
  lowerIfStmt(loc: u64) : u32 { return ka_lowerIfStmt(this, loc); }
  stmtCondState(b: u32) : u32 { return ka_stmtCondState(this, b); }
  lowerWhileStmt(loc: u64) : u32 { return ka_lowerWhileStmt(this, loc); }
  markExprParamsEvaluated(exprId: u32, depth: i32 = 0) : void { ka_markExprParamsEvaluated(this, exprId, depth); }
  lowerForStmt(loc: u64) : u32 { return ka_lowerForStmt(this, loc); }
  collectWhenTargets(from: u32, to: u32) : void { ka_collectWhenTargets(this, from, to); }
  whenTargetsMatch(auxStart: u32, auxEnd: u32) : boolean { return ka_whenTargetsMatch(this, auxStart, auxEnd); }
  lowerWhenStmt(loc: u64) : u32 { return ka_lowerWhenStmt(this, loc); }

  flatten(rootClassNodePtr: u32, programRootNodePtr: u32): u32 {
    if (rootClassNodePtr == 0) return 0;

    let prevSourceBuf = getActiveSourceBufPtr();
    let prevSourceEnc = getActiveSourceEncoding();
    if (this.sourceBufLen > 0 && this.sourceBufPtr != 0) {
      setActiveSourceBufPtr(this.sourceBufPtr);
      setActiveSourceEncoding(this.sourceBufEncoding);
    }

    let rootProgramLoc: u64 = 0;
    let rootClassLoc: u64 = 0;

    if (programRootNodePtr != 0) {
      rootProgramLoc = locMakeRoot(programRootNodePtr);
      if (programRootNodePtr == rootClassNodePtr) {
        rootClassLoc = rootProgramLoc;
      } else {
        rootClassLoc = findClassByPtr(rootProgramLoc, rootClassNodePtr);
        if (locIsNull(rootClassLoc)) {
          let pool = this.dae.getStringPool();
          let targetNameId = getClassNameIdLoc(pool, locMakeRoot(rootClassNodePtr));
          if (targetNameId != 0) {
            rootClassLoc = findClassDefinitionLoc(rootProgramLoc, targetNameId, pool);
          }
        }
        if (locIsNull(rootClassLoc)) {
          rootClassLoc = locMakeRoot(rootClassNodePtr);
        }
      }
    } else {
      rootClassLoc = locMakeRoot(rootClassNodePtr);
      rootProgramLoc = rootClassLoc;
    }

    this.rootProgramNodePtr = locPtr(rootProgramLoc);
    this.rootProgramLoc = rootProgramLoc;
    this.rootClassLoc = rootClassLoc;

    this.expandableBusCount = 0;
    this.busRefSignalCount = 0;
    this.pendingArrayCount = 0;
    this.connectorBoundVarCount = 0;
    this.allowDeferredComprehension = false;
    this.vecIterCounter = 0;
    if (this.seenFnIterScanPtr != 0) this.seenFnIterScan.clear();
    this.algSections.length = 0;
    this.algSectionCount = 0;
    this.whenRecords.length = 0;
    this.whenRecordCount = 0;
    this.ifRecords.length = 0;
    this.ifRecordCount = 0;
    this.derivedClassLocStackLo.length = 0;
    this.derivedClassLocStackHi.length = 0;
    this.ocBranchA.length = 0;
    this.ocBranchB.length = 0;
    this.ocBranchCount = 0;
    this.ocRoots.length = 0;
    this.ocRootCount = 0;
    this.ocPotentialRoots.length = 0;
    this.ocPotentialRootPrios.length = 0;
    this.ocPotentialRootCount = 0;
    this.ocQueriedRoots.length = 0;
    this.ocQueriedRootCount = 0;
    this.brokenOcConnU.length = 0;
    this.brokenOcConnV.length = 0;
    this.brokenOcConnCount = 0;

    let pool = this.dae.getStringPool();
    let varsBefore = this.dae.varCount;
    let isConn = isConnectorClassLoc(rootClassLoc);
    let isExpandableRoot = isExpandableConnectorClassLoc(rootClassLoc, rootProgramLoc, pool);
    if (isExpandableRoot) {
      this.registerExpandableBus(0);
    }
    this.instantiateClassLoc(rootClassLoc, 0, isConn, Causality.Local);
    if (this.hasError) {
      setActiveSourceBufPtr(prevSourceBuf);
      setActiveSourceEncoding(prevSourceEnc);
      return 0;
    }

    for (let p: u32 = 0; p < this.pendingArrayCount; p++) {
      let lhsExpr = this.pendingArrayLhs.get(p);
      let rawRhs = this.pendingArrayRhs.get(p);
      if (
        this.isOmcCompatibility &&
        isOmcNewInst() &&
        this.dae.getExprKind(rawRhs) == ExprKind.Call &&
        this.dae.getExprKind(lhsExpr) == ExprKind.Name
      ) {
        let lhsNameId = this.dae.getExprData1(lhsExpr);
        let p1Id = concatArrayIndex1D(pool, lhsNameId, 1);
        if (this.isComplexComponent(p1Id)) {
          let dim1: u32 = this.getArrayShapeDim(lhsNameId, 1);
          if (dim1 == 0) {
            while (this.isRecordPrefix(concatArrayIndex1D(pool, lhsNameId, dim1 + 1))) {
              dim1++;
            }
          }
          if (dim1 == 0) {
            this.dae.addEquation(EqKind.Simple, lhsExpr, rawRhs, 0);
            continue;
          }
          let fnId = this.dae.getExprData1(rawRhs);
          let argc = this.dae.getExprRight(rawRhs);
          let resBufStart = this.exprVisitor.tempBuffer.length;
          let hasVec = false;
          let allMatch = argc > 0;
          for (let a: u32 = 0; a < argc; a++) {
            let origArg = this.dae.getCallArgExprId(rawRhs, a);
            let resArg = origArg != 0xffffffff
              ? resolveVarToArrayCtor(this.dae, pool, origArg, this.exprVisitor.tempBuffer, true)
              : 0xffffffff;
            this.exprVisitor.tempBuffer.push(resArg);
            if (resArg != 0xffffffff && this.dae.getExprKind(resArg) == ExprKind.ArrayCtor) {
              if (isRank2ArrayCtor(this.dae, resArg) || getArrayCtorCount(this.dae, resArg) != dim1) {
                allMatch = false;
              } else {
                hasVec = true;
              }
            }
          }
          if (hasVec && allMatch) {
            for (let k: u32 = 1; k <= dim1; k++) {
              let cStart = this.exprVisitor.tempBuffer.length;
              for (let a: u32 = 0; a < argc; a++) {
                let rArg = this.exprVisitor.tempBuffer.get(resBufStart + a);
                if (rArg != 0xffffffff && this.dae.getExprKind(rArg) == ExprKind.ArrayCtor) {
                  this.exprVisitor.tempBuffer.push(getArrayCtorElement(this.dae, rArg, k - 1));
                } else {
                  this.exprVisitor.tempBuffer.push(rArg);
                }
              }
              let elemCall = this.dae.addExpression(
                ExprKind.Call,
                fnId,
                argc > 0 ? this.exprVisitor.tempBuffer.get(cStart) : 0xffffffff,
                argc
              );
              for (let a: u32 = 1; a < argc; a++) {
                this.dae.addExpression(ExprKind.Tuple, 0, this.exprVisitor.tempBuffer.get(cStart + a), 0);
              }
              this.exprVisitor.tempBuffer.length = cStart;
              this.dae.addEquation(
                EqKind.Simple,
                this.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, lhsNameId, k)),
                elemCall,
                0
              );
            }
            this.exprVisitor.tempBuffer.length = resBufStart;
            continue;
          }
          this.exprVisitor.tempBuffer.length = resBufStart;
          this.dae.addEquation(EqKind.Simple, lhsExpr, rawRhs, 0);
          continue;
        }
      }
      let rhsId = rawRhs;
      let shouldResolve = this.dae.getExprKind(rawRhs) != ExprKind.Name;
      if (!shouldResolve) {
        let rNameId = this.dae.getExprData1(rawRhs);
        if (pool.hasDot(rNameId)) {
          if (isOmcNewInst() && this.isOmcCompatibility) {
            let isDirectArr = this.exprVisitor.hasArrayShape(rNameId) ||
              this.dae.lookupVariableByName(concatArrayIndex1D(pool, rNameId, 1)) >= 0 ||
              this.dae.lookupVariableByName(concatArrayIndex2D(pool, rNameId, 1, 1)) >= 0 ||
              this.dae.lookupVariableByName(rNameId) >= 0;
            shouldResolve = !isDirectArr;
          } else {
            shouldResolve = true;
          }
        }
      }
      if (shouldResolve) {
        rhsId = resolveVarToArrayCtor(this.dae, pool, rawRhs, this.exprVisitor.tempBuffer);
      }
      this.dae.addEquation(EqKind.Array as u32, this.pendingArrayLhs.get(p), rhsId);
    }
    this.pendingArrayCount = 0;

    for (let ao: u32 = 0; ao < this.autoOuterEqCount; ao++) {
      let aoLoc = ((this.autoOuterEqClsHi.get(ao) as u64) << 32) | (this.autoOuterEqClsLo.get(ao) as u64);
      let aoPrefix = this.autoOuterEqPrefixes.get(ao);
      if (!locIsNull(aoLoc)) {
        this.lowerAllClassEquationsLoc(aoLoc, aoPrefix);
        if (this.hasError) {
          setActiveSourceBufPtr(prevSourceBuf);
          setActiveSourceEncoding(prevSourceEnc);
          return 0;
        }
      }
    }

    this.lowerAllClassEquationsLoc(rootClassLoc, 0);
    if (this.hasError) {
      setActiveSourceBufPtr(prevSourceBuf);
      setActiveSourceEncoding(prevSourceEnc);
      return 0;
    }

    // Resolve any cardinality(c) variable bindings after all connect() equations have been collected
    let totalVars = this.dae.varCount;
    let totalEqs = this.dae.eqCount;
    for (let v: u32 = varsBefore; v < totalVars; v++) {
      let bExpr = this.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
      if (bExpr != 0xffffffff && bExpr < this.dae.exprCount && this.dae.getExprKind(bExpr) == ExprKind.Call) {
        let fnId = this.dae.getExprData1(bExpr);
        if (poolMatchesSimple(pool, fnId, "cardinality")) {
          let argExpr = this.dae.getExprLeft(bExpr);
          if (argExpr != 0xffffffff && argExpr < this.dae.exprCount && this.dae.getExprKind(argExpr) == ExprKind.Name) {
            let targetNameId = this.dae.getExprData1(argExpr);
            let connCount: i32 = 0;
            for (let e: u32 = 0; e < totalEqs; e++) {
              let eq = EqAccessor.at(this.dae.getEqData(), e);
              if (eq.isConnect) {
                let lhsId = eq.lhs;
                let rhsId = eq.rhs;
                if (lhsId < this.dae.exprCount && this.dae.getExprKind(lhsId) == ExprKind.Name && connectNameMatches(pool, this.dae.getExprData1(lhsId), targetNameId)) {
                  connCount++;
                } else if (rhsId < this.dae.exprCount && this.dae.getExprKind(rhsId) == ExprKind.Name && connectNameMatches(pool, this.dae.getExprData1(rhsId), targetNameId)) {
                  connCount++;
                }
              }
            }
            let litId = this.dae.addIntLiteral(connCount);
            this.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, litId);
            this.dae.setVarAttrExpr(v, VarAttrKind.Start as u32, litId);
            VarAccessor.at(this.dae.getVarData(), v).startValue = connCount as f64;
          }
        }
      }
    }

    // Resolve forward-referenced array attributes (e.g. y[1](start=y0) instantiated before y0[1])
    for (let v: u32 = varsBefore; v < totalVars; v++) {
      let vNameId = VarAccessor.at(this.dae.getVarData(), v).nameId;
      let vLen = vNameId < pool.stringCount ? pool.stringLengths.get(vNameId) : 0;
      let vOff = vNameId < pool.stringCount ? pool.stringOffsets.get(vNameId) : 0;
      if (vLen < 3 || pool.charBuffer.get(vOff + vLen - 1) != 93) continue; // ']'
      let bracketPos: i32 = -1;
      for (let ci: i32 = (vLen as i32) - 2; ci >= 0; ci--) {
        let ch = pool.charBuffer.get(vOff + (ci as u32));
        if (ch == 91) { // '['
          bracketPos = ci;
          break;
        }
        if (ch == 46) break; // '.'
      }
      if (bracketPos < 0) continue;
      let suffixOff = vOff + (bracketPos as u32);
      let suffixLen = vLen - (bracketPos as u32);
      for (let ak: i32 = 0; ak < 5; ak++) {
        let attrKind: u32 =
          ak == 0 ? (VarAttrKind.Start as u32) :
          (ak == 1 ? (VarAttrKind.Min as u32) :
          (ak == 2 ? (VarAttrKind.Max as u32) :
          (ak == 3 ? (VarAttrKind.Nominal as u32) : (VarAttrKind.Fixed as u32))));
        let aExpr = this.dae.getVarAttrExpr(v, attrKind);
        if (aExpr == 0xffffffff || aExpr >= this.dae.exprCount) continue;
        if (this.dae.getExprKind(aExpr) != ExprKind.Name) continue;
        let attrNameId = this.dae.getExprData1(aExpr);
        if (this.dae.lookupVariableByName(attrNameId) >= 0) continue;
        let aLen = attrNameId < pool.stringCount ? pool.stringLengths.get(attrNameId) : 0;
        let aOff = attrNameId < pool.stringCount ? pool.stringOffsets.get(attrNameId) : 0;
        if (aLen == 0) continue;
        let tempStart = pool.charOffset;
        for (let ai: u32 = 0; ai < aLen; ai++) {
          pool.charBuffer.set(tempStart + ai, pool.charBuffer.get(aOff + ai));
        }
        for (let si: u32 = 0; si < suffixLen; si++) {
          pool.charBuffer.set(tempStart + aLen + si, pool.charBuffer.get(suffixOff + si));
        }
        let totalLen = aLen + suffixLen;
        let h = hashBytes64Chunked(pool.charBuffer, tempStart, totalLen);
        let existingId = pool.getStringMap().get(h);
        if (existingId != 0 && chunkSliceEquals(pool, existingId, tempStart, totalLen)) {
          if (this.dae.lookupVariableByName(existingId) >= 0) {
            this.dae.setVarAttrExpr(v, attrKind, this.dae.addExpression(ExprKind.Name, existingId));
          }
        }
      }
    }

    if (this.outerMapCount > 0) {
      let exprCount = this.dae.exprCount;
      let exprData = this.dae.getExprData();
      for (let e: u32 = 0; e < exprCount; e++) {
        if (this.dae.getExprKind(e) == ExprKind.Name) {
          let origId = this.dae.getExprData1(e);
          let resolvedId = this.resolveOuterToInner(pool, origId);
          if (resolvedId != origId) {
            ExprAccessor.at(exprData, e).data1 = resolvedId as i32;
          }
        }
      }
    }

    if (this.expandableBusCount > 0) {
      this.processExpandableConnectors();
    }

    if (!this.isOmcCompatibility && !isRecordClassLoc(rootClassLoc) && !isFunctionClassLoc(rootClassLoc) && !isConn) {
      for (let ci: u32 = 0; ci < this.connectorBoundVarCount; ci++) {
        let v = this.connectorBoundVars.get(ci);
        if (v < varsBefore || v >= this.dae.varCount || this.dae.isVarRemoved(v)) continue;
        let va = VarAccessor.at(this.dae.getVarData(), v);
        let vVar = va.variability as i32;
        if (vVar == (Variability.Continuous as i32) || vVar == (Variability.Discrete as i32)) {
          let bExpr = this.dae.getVarAttrExpr(v, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr < this.dae.exprCount && this.exprContainsNameRef(bExpr)) {
            if (this.dae.getExprKind(bExpr) == ExprKind.Name && this.dae.getExprData1(bExpr) == va.nameId) {
              continue;
            }
            this.dae.setVarAttrExpr(v, VarAttrKind.Binding as u32, 0xffffffff);
            let lhsNameExpr = this.dae.addExpression(ExprKind.Name, va.nameId);
            this.dae.addEquation(EqKind.Simple, lhsNameExpr, bExpr, 0);
          }
        }
      }
    }

    setActiveSourceBufPtr(prevSourceBuf);
    setActiveSourceEncoding(prevSourceEnc);
    return this.dae.varCount - varsBefore;
  }
}
