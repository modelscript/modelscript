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
import { ke_flattenEquationSection, ke_flattenInitialEquationSection, ke_lowerEquationSectionLoc, ke_lowerEquationsUnderSection, ke_extractSomeEqDescId, ke_recordEqDesc, ke_lowerEquationNode, ke_searchImplicitArrayDim, ke_findImplicitArrayDim, ke_collectForIndexLocs, ke_lowerForEquation, ke_lowerForIndexChain, ke_lowerSimpleEquation, ke_distributeIfElseOverArrays, ke_isEmptyArrayCtor, ke_emitExpandedEquation, ke_lowerAllClassEquations, ke_lowerAllClassEquationsLoc, ke_lowerCompositionEquations, ke_lowerElementEquationsLoc, ke_lowerComponentEquationsLoc, ke_lowerComponentEquationsDeclarations } from "./kernel-equations";
import { ke_exprContainsCall, ke_exprContainsNonCastCall, ke_exprReferencesVar, ke_expandDerOverArray, ke_expandUnaryCallOverArray, ke_tryCollapseArrayCtorToWholeExpr, ke_evalConstScalar, ke_evalConstString, ke_evalCondExpr } from "./kernel-equations-eval";
import { ke_isEqAtom, ke_collectEqItems, ke_emitInlineSimplePair, ke_lowerInlineEquation, ke_lowerIfEquation, ke_lowerIfEquationInner, ke_lowerWhenEquation, ke_collectConnectRefs, ke_lowerConnectEquation, ke_emitExpandedConnect, ke_isConnectRefOutside } from "./kernel-equations-control";
import { ka_lowerAlgorithmSectionLoc, ka_stmtItemAt, ka_isStmtAtom, ka_collectStmtItems, ka_lowerStatementLoc, ka_lowerStmtItemRange, ka_patchStmt, ka_stmtTargetVar, ka_isNonAssignableTarget, ka_lowerAssignmentStmt, ka_algCastToReal, ka_isScalarIntExpr, ka_lowerCallStmt, ka_lowerTupleAssignmentStmt, ka_collectStmtBranches, ka_lowerIfStmt, ka_stmtCondState, ka_lowerWhileStmt, ka_markExprParamsEvaluated, ka_lowerForStmt, ka_collectWhenTargets, ka_whenTargetsMatch, ka_lowerWhenStmt } from "./kernel-algorithms";
import { ks_registerScopeResolution, ks_clearScopeResolutions, ks_registerEnumLiteral, ks_clearEnumLiterals, ks_lookupEnumLiteral, ks_registerScopeConstReal, ks_clearScopeConstReals, ks_lookupScopeConstReal, ks_resolveScopeClass, ks_findClassLoc, ks_matchImportClauseAlias, ks_findImportAliasInClass, ks_resolveImportInEnclosing, ks_resolveImportAlias, ks_buildCanonicalClassName, ks_getCanonicalClassName, ks_findComponentTypeIdInClass, ks_resolveTypeClassLocInDeclScope, ks_unwrapShortClassLoc, ks_findComponentClassInExtendsNode, ks_resolveMemberOwnerClassLoc, ks_findLeafComplexInExtendsNode, ks_resolveLeafComplexTypeId, ks_resolveDottedComplexTypeId, ks_resolveComponentTypeClassLoc, ks_registerCallArgsLoc, ks_getCallArgsLoc, ks_findClassInExtends, ks_findClassLocRaw, ks_applyRedeclareShortMods } from "./kernel-scope";
import { kio_registerInner, kio_resolveOuter, kio_registerInnerDeclaration, kio_registerOuterMapping, kio_registerSimInnerOuter, kio_removeOuterMapping, kio_findMatchingInner, kio_resolveOuterToInner, kio_markComponentDisabled, kio_isComponentDisabled, kio_markArrayExplicitZero, kio_isArrayExplicitZero, kio_markDeferredFinal, kio_registerAutoOuterEq, kio_preScanInnerDeclarations, kio_registerInnersFromClause, kio_registerInnersUnder } from "./kernel-inner-outer";
import { kv_findParamOrConstDeclInClass, kv_evalConditionLoc, kv_lookupDerivedClassParamBinding, kv_evalNumExpr, kv_evalBoolExpr, kv_evalConstantDimInClass, kv_evalConstantDimInCompositionExtends, kv_resolveComponentBindingDimsInClass, kv_resolveBindingDimsInCompositionExtends, kv_evalConstantInPackageHierarchy, kv_evalConstantInCompositionExtends, kv_resolvePackageConstantExprId, kv_resolvePackageConstantInCompositionExtends, kv_findConstantDeclInCompositionOrExtends, kv_findTypeArraySubscriptsInParent, kv_findTypeArraySubscriptsLoc, kv_resolveFunctionOutputDim, kv_resolveFunctionOutputDimsFromBinding, kv_bindFunctionInputInts, kv_evalUserIntFunction, kv_exprDependsOnContinuous, kv_exprContainsNameRef, kv_exprContainsTime } from "./kernel-eval";
import { kr_collectRecordFieldsUnder, kr_collectRecordElements, kr_resolveRecordClassLoc, kr_isClassDerivedFrom, kr_isClassDerivedFromRecursive, kr_findComponentDeclInClassOrExtends, kr_findComponentTypeIdRecursive, kr_evalBindingExprDims, kr_findComponentDeclInCompositionOrExtends, kr_populateEnvFromRecordExtendsDefaults, kr_populateEnvFromRecordExtendsDefaultsRecursive, kr_collectRecordInputFields, kr_countPositionalCallArgs, kr_populateEnvNamedArgs, kr_populateEnvFromFunctionReturnRecord, kr_populateEnvFromRecordBinding, kr_bindFunctionInputIfAny, kr_bindFunctionInputs, kr_isRecordPrefix, kr_emitRecordExpandedEquation } from "./kernel-records";
import { ki_instantiateComponentClause, ki_instantiateDeclarationsUnder, ki_instantiateDeclaration, ki_trySliceArrayExpr1D, ki_trySliceArrayExpr2D, ki_sliceEnvForArrayElem, ki_sliceEnvForArrayElem1D, ki_sliceEnvForArrayElem2D } from "./kernel-instantiate";
import { ki_instantiateClass, ki_instantiateClassLoc, ki_collectBodyClassRedeclarations, ki_collectBodyCompRedeclareBreaks, ki_scanBodyCompRedeclareBreaks, ki_findInheritedNestedClass, ki_scanExtendsForNestedClass, ki_checkTrailingExtends, ki_checkLateArrayOrExtendsDependency, ki_hasLateArrayOrExtendsDependency, ki_hasTrailingExtends, ki_preScanLocalArrayShapes, ki_instantiateCompositionElements, ki_instantiateCompositionElementsPass, ki_instantiateCompositionElement, ki_isComponentClauseParamOrConst, ki_isComponentClauseConstant, ki_instantiateExtendsClause, ki_findClauseSubscripts, ki_findDeclarationSubscripts, ki_findShortClassSpecifier, ki_mergeSubtypeAttributesFromMod, ki_applyClausePrefixNodes, ki_collectScopeSubtypeAttributes, ki_resolveClauseTypeAlias, ki_applyScopeStackSubtypeOverrides } from "./kernel-instantiate-class";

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

  // ── Delegated Scope & Class Lookup Methods ──
  registerScopeResolution(scopeClassNodePtr: u32, nameId: u32, targetClassNodePtr: u32, targetOffset: u32): void { ks_registerScopeResolution(this, scopeClassNodePtr, nameId, targetClassNodePtr, targetOffset); }
  clearScopeResolutions(): void { ks_clearScopeResolutions(this); }
  registerEnumLiteral(nameId: u32, ordinal: u32, fullPathId: u32): void { ks_registerEnumLiteral(this, nameId, ordinal, fullPathId); }
  clearEnumLiterals(): void { ks_clearEnumLiterals(this); }
  lookupEnumLiteral(nameId: u32): u64 { return ks_lookupEnumLiteral(this, nameId); }
  registerScopeConstReal(scopeClassNodePtr: u32, nameId: u32, val: f64): void { ks_registerScopeConstReal(this, scopeClassNodePtr, nameId, val); }
  clearScopeConstReals(): void { ks_clearScopeConstReals(this); }
  lookupScopeConstReal(scopeClassLoc: u64, nameId: u32): bool { return ks_lookupScopeConstReal(this, scopeClassLoc, nameId); }
  resolveScopeClass(scopeClassLoc: u64, nameId: u32): u64 { return ks_resolveScopeClass(this, scopeClassLoc, nameId); }
  findClassLoc(scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool): u64 { return ks_findClassLoc(this, scopeLoc, targetNameId, pool); }
  matchImportClauseAlias(nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 12): u32 { return ks_matchImportClauseAlias(this, nodeLoc, aliasId, pool, depth); }
  findImportAliasInClass(nodeLoc: u64, aliasId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 { return ks_findImportAliasInClass(this, nodeLoc, aliasId, pool, maxDepth); }
  resolveImportInEnclosing(nodeLoc: u64, targetPtr: u32, targetStart: u32, targetEnd: u32, aliasId: u32, pool: ArenaStringPool, depth: i32 = 120): u32 { return ks_resolveImportInEnclosing(this, nodeLoc, targetPtr, targetStart, targetEnd, aliasId, pool, depth); }
  resolveImportAlias(scopeLoc: u64, aliasId: u32, pool: ArenaStringPool, depth: i32 = 8): u32 { return ks_resolveImportAlias(this, scopeLoc, aliasId, pool, depth); }
  buildCanonicalClassName(nodeLoc: u64, targetPtr: u32, targetStart: u32, targetEnd: u32, pool: ArenaStringPool, prefixId: u32, depth: i32 = 40): u32 { return ks_buildCanonicalClassName(this, nodeLoc, targetPtr, targetStart, targetEnd, pool, prefixId, depth); }
  getCanonicalClassName(classLoc: u64, pool: ArenaStringPool): u32 { return ks_getCanonicalClassName(this, classLoc, pool); }
  findComponentTypeIdInClass(nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u32 { return ks_findComponentTypeIdInClass(this, nodeLoc, compNameId, pool, maxDepth); }
  resolveTypeClassLocInDeclScope(declScopeLoc: u64, typeNameId: u32, pool: ArenaStringPool): u64 { return ks_resolveTypeClassLocInDeclScope(this, declScopeLoc, typeNameId, pool); }
  unwrapShortClassLoc(clsLoc: u64, pool: ArenaStringPool): u64 { return ks_unwrapShortClassLoc(this, clsLoc, pool); }
  findComponentClassInExtendsNode(nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, declScopeLoc: u64, maxExtendsDepth: i32): u64 { return ks_findComponentClassInExtendsNode(this, nodeLoc, compNameId, pool, declScopeLoc, maxExtendsDepth); }
  resolveMemberOwnerClassLoc(scopeLoc: u64, compNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u64 { return ks_resolveMemberOwnerClassLoc(this, scopeLoc, compNameId, pool, maxExtendsDepth); }
  findLeafComplexInExtendsNode(nodeLoc: u64, compNameId: u32, pool: ArenaStringPool, declScopeLoc: u64, maxExtendsDepth: i32): u32 { return ks_findLeafComplexInExtendsNode(this, nodeLoc, compNameId, pool, declScopeLoc, maxExtendsDepth); }
  resolveLeafComplexTypeId(scopeLoc: u64, leafNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u32 { return ks_resolveLeafComplexTypeId(this, scopeLoc, leafNameId, pool, maxExtendsDepth); }
  resolveDottedComplexTypeId(scopeLoc: u64, compPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 12): u32 { return ks_resolveDottedComplexTypeId(this, scopeLoc, compPathId, pool, maxDepth); }
  resolveComponentTypeClassLoc(scopeLoc: u64, compPathId: u32, pool: ArenaStringPool, maxDepth: i32): u64 { return ks_resolveComponentTypeClassLoc(this, scopeLoc, compPathId, pool, maxDepth); }
  registerCallArgsLoc(callExprId: u32, callArgsLoc: u64): void { ks_registerCallArgsLoc(this, callExprId, callArgsLoc); }
  getCallArgsLoc(callExprId: u32): u64 { return ks_getCallArgsLoc(this, callExprId); }
  findClassInExtends(parentLoc: u64, targetNameId: u32, pool: ArenaStringPool, scopeLoc: u64, maxExtendsDepth: i32): u64 { return ks_findClassInExtends(this, parentLoc, targetNameId, pool, scopeLoc, maxExtendsDepth); }
  findClassLocRaw(scopeLoc: u64, targetNameId: u32, pool: ArenaStringPool, maxExtendsDepth: i32 = 8): u64 { return ks_findClassLocRaw(this, scopeLoc, targetNameId, pool, maxExtendsDepth); }
  applyRedeclareShortMods(origTypeNameId: u32, effectiveTypeNameId: u32, subEnvPtr: u32, pool: ArenaStringPool): u32 { return ks_applyRedeclareShortMods(this, origTypeNameId, effectiveTypeNameId, subEnvPtr, pool); }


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

  // ── Delegated Inner/Outer & Component State Methods ──
  registerInner(nameHash: u32, varId: u32): void { kio_registerInner(this, nameHash, varId); }
  resolveOuter(nameHash: u32): u32 { return kio_resolveOuter(this, nameHash); }
  registerInnerDeclaration(scopePrefixId: u32, compNameId: u32, fullPrefixId: u32): void { kio_registerInnerDeclaration(this, scopePrefixId, compNameId, fullPrefixId); }
  registerOuterMapping(outerPrefixId: u32, targetInnerPrefixId: u32): void { kio_registerOuterMapping(this, outerPrefixId, targetInnerPrefixId); }
  registerSimInnerOuter(ownerPrefixId: u32, declFullId: u32, targetInnerPrefixId: u32): void { kio_registerSimInnerOuter(this, ownerPrefixId, declFullId, targetInnerPrefixId); }
  removeOuterMapping(outerPrefixId: u32): void { kio_removeOuterMapping(this, outerPrefixId); }
  findMatchingInner(pool: ArenaStringPool, currentPrefixId: u32, compNameId: u32): u32 { return kio_findMatchingInner(this, pool, currentPrefixId, compNameId); }
  resolveOuterToInner(pool: ArenaStringPool, id: u32): u32 { return kio_resolveOuterToInner(this, pool, id); }
  markComponentDisabled(nameId: u32): void { kio_markComponentDisabled(this, nameId); }
  isComponentDisabled(nameId: u32, pool: ArenaStringPool): boolean { return kio_isComponentDisabled(this, nameId, pool); }
  markArrayExplicitZero(nameId: u32): void { kio_markArrayExplicitZero(this, nameId); }
  isArrayExplicitZero(nameId: u32): boolean { return kio_isArrayExplicitZero(this, nameId); }
  markDeferredFinal(nameId: u32): void { kio_markDeferredFinal(this, nameId); }
  registerAutoOuterEq(clsLoc: u64, prefixId: u32): void { kio_registerAutoOuterEq(this, clsLoc, prefixId); }
  preScanInnerDeclarations(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isInner: boolean = false, maxDepth: i32 = 120): void { kio_preScanInnerDeclarations(this, parentLoc, prefixPathId, pool, isInner, maxDepth); }
  registerInnersFromClause(clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void { kio_registerInnersFromClause(this, clauseLoc, prefixPathId, pool); }
  registerInnersUnder(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void { kio_registerInnersUnder(this, parentLoc, prefixPathId, pool); }


  // ── Delegated Compile-Time Evaluation Methods ──
  findParamOrConstDeclInClass(classLoc: u64, compNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 120): u64 { return kv_findParamOrConstDeclInClass(this, classLoc, compNameId, pool, maxDepth); }
  evalConditionLoc(condLoc: u64): i32 { return kv_evalConditionLoc(this, condLoc); }
  lookupDerivedClassParamBinding(nameId: u32, pool: ArenaStringPool): u32 { return kv_lookupDerivedClassParamBinding(this, nameId, pool); }
  evalNumExpr(exprId: u32, depth: i32 = 0): f64 { return kv_evalNumExpr(this, exprId, depth); }
  evalBoolExpr(exprId: u32, depth: i32 = 0): i32 { return kv_evalBoolExpr(this, exprId, depth); }
  evalConstantDimInClass(classLoc: u64, fieldId: u32, dimVal: i32, pool: ArenaStringPool, maxDepth: i32 = 8): i32 { return kv_evalConstantDimInClass(this, classLoc, fieldId, dimVal, pool, maxDepth); }
  evalConstantDimInCompositionExtends(parentLoc: u64, ownerLoc: u64, fieldId: u32, dimVal: i32, pool: ArenaStringPool, maxDepth: i32, walkDepth: i32 = 16): i32 { return kv_evalConstantDimInCompositionExtends(this, parentLoc, ownerLoc, fieldId, dimVal, pool, maxDepth, walkDepth); }
  resolveComponentBindingDimsInClass(classLoc: u64, fieldId: u32, pool: ArenaStringPool, maxDepth: i32 = 8): u64 { return kv_resolveComponentBindingDimsInClass(this, classLoc, fieldId, pool, maxDepth); }
  resolveBindingDimsInCompositionExtends(parentLoc: u64, ownerLoc: u64, fieldId: u32, pool: ArenaStringPool, maxDepth: i32, walkDepth: i32 = 16): u64 { return kv_resolveBindingDimsInCompositionExtends(this, parentLoc, ownerLoc, fieldId, pool, maxDepth, walkDepth); }
  evalConstantInPackageHierarchy(pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): i32 { return kv_evalConstantInPackageHierarchy(this, pkgLoc, constNameId, pool, depth); }
  evalConstantInCompositionExtends(parentLoc: u64, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32, walkDepth: i32 = 16): i32 { return kv_evalConstantInCompositionExtends(this, parentLoc, pkgLoc, constNameId, pool, depth, walkDepth); }
  resolvePackageConstantExprId(pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32 = 0): u32 { return kv_resolvePackageConstantExprId(this, pkgLoc, constNameId, pool, depth); }
  resolvePackageConstantInCompositionExtends(parentLoc: u64, pkgLoc: u64, constNameId: u32, pool: ArenaStringPool, depth: i32, walkDepth: i32 = 16): u32 { return kv_resolvePackageConstantInCompositionExtends(this, parentLoc, pkgLoc, constNameId, pool, depth, walkDepth); }
  findConstantDeclInCompositionOrExtends(parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 { return kv_findConstantDeclInCompositionOrExtends(this, parentLoc, fieldNameId, pool, maxDepth); }
  findTypeArraySubscriptsInParent(parentLoc: u64, ownerClsLoc: u64, pool: ArenaStringPool, depth: i32): u64 { return kv_findTypeArraySubscriptsInParent(this, parentLoc, ownerClsLoc, pool, depth); }
  findTypeArraySubscriptsLoc(typeClsLoc: u64, pool: ArenaStringPool, depth: i32 = 6): u64 { return kv_findTypeArraySubscriptsLoc(this, typeClsLoc, pool, depth); }
  resolveFunctionOutputDim(fnClassLoc: u64, declSubLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 { return kv_resolveFunctionOutputDim(this, fnClassLoc, declSubLoc, callExprId, pool); }
  resolveFunctionOutputDimsFromBinding(fnClassLoc: u64, outDeclLoc: u64, callExprId: u32, pool: ArenaStringPool): u64 { return kv_resolveFunctionOutputDimsFromBinding(this, fnClassLoc, outDeclLoc, callExprId, pool); }
  bindFunctionInputInts(loc: u64, inIdx: u32, argVals: Array<i32>, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 { return kv_bindFunctionInputInts(this, loc, inIdx, argVals, fnEnv, pool, maxDepth); }
  evalUserIntFunction(fnNameId: u32, argVals: Array<i32>, pool: ArenaStringPool, depth: i32 = 0): i32 { return kv_evalUserIntFunction(this, fnNameId, argVals, pool, depth); }
  exprDependsOnContinuous(exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean { return kv_exprDependsOnContinuous(this, exprId, pool, depth); }
  exprContainsNameRef(exprId: u32, depth: i32 = 0): boolean { return kv_exprContainsNameRef(this, exprId, depth); }
  exprContainsTime(exprId: u32, pool: ArenaStringPool, depth: i32 = 0): boolean { return kv_exprContainsTime(this, exprId, pool, depth); }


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

  // ── Delegated Class & Component Instantiation Methods ──
  instantiateClass(classNodePtr: u32, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0): u32 { return ki_instantiateClass(this, classNodePtr, prefixPathId, isTopLevelInterface, parentCausality); }
  instantiateClassLoc(classLoc: u64, prefixPathId: u32, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 { return ki_instantiateClassLoc(this, classLoc, prefixPathId, isTopLevelInterface, parentCausality, isBaseProtected); }
  collectBodyClassRedeclarations(nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 { return ki_collectBodyClassRedeclarations(this, nodeLoc, pool, envPtr, maxDepth); }
  collectBodyCompRedeclareBreaks(classLoc: u64, pool: ArenaStringPool, envPtr: u32): u32 { return ki_collectBodyCompRedeclareBreaks(this, classLoc, pool, envPtr); }
  scanBodyCompRedeclareBreaks(nodeLoc: u64, pool: ArenaStringPool, envPtr: u32, maxDepth: i32): u32 { return ki_scanBodyCompRedeclareBreaks(this, nodeLoc, pool, envPtr, maxDepth); }
  findInheritedNestedClass(enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32 = 12): u64 { return ki_findInheritedNestedClass(this, enclosingClassLoc, baseNameId, excludeLoc, pool, depth); }
  scanExtendsForNestedClass(nodeLoc: u64, enclosingClassLoc: u64, baseNameId: u32, excludeLoc: u64, pool: ArenaStringPool, depth: i32, maxWalk: i32): u64 { return ki_scanExtendsForNestedClass(this, nodeLoc, enclosingClassLoc, baseNameId, excludeLoc, pool, depth, maxWalk); }
  checkTrailingExtends(loc: u64, maxDepth: i32 = 12): boolean { return ki_checkTrailingExtends(this, loc, maxDepth); }
  checkLateArrayOrExtendsDependency(loc: u64, maxDepth: i32 = 12): boolean { return ki_checkLateArrayOrExtendsDependency(this, loc, maxDepth); }
  hasLateArrayOrExtendsDependency(parentLoc: u64): boolean { return ki_hasLateArrayOrExtendsDependency(this, parentLoc); }
  hasTrailingExtends(parentLoc: u64): boolean { return ki_hasTrailingExtends(this, parentLoc); }
  preScanLocalArrayShapes(loc: u64, prefixPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 32): void { ki_preScanLocalArrayShapes(this, loc, prefixPathId, pool, maxDepth); }
  instantiateCompositionElements(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false): u32 { return ki_instantiateCompositionElements(this, parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected); }
  instantiateCompositionElementsPass(parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isBaseProtected: boolean = false, pass: i32 = 0): u32 { return ki_instantiateCompositionElementsPass(this, parentLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isBaseProtected, pass); }
  instantiateCompositionElement(elementLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false, maxDepth: i32 = 120, pass: i32 = 0): u32 { return ki_instantiateCompositionElement(this, elementLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, isFinal, isInner, isOuter, maxDepth, pass); }
  isComponentClauseParamOrConst(clauseLoc: u64): boolean { return ki_isComponentClauseParamOrConst(this, clauseLoc); }
  isComponentClauseConstant(clauseLoc: u64): boolean { return ki_isComponentClauseConstant(this, clauseLoc); }
  instantiateExtendsClause(extLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false): u32 { return ki_instantiateExtendsClause(this, extLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected); }
  findClauseSubscripts(clauseLoc: u64, maxDepth: i32 = 6): u64 { return ki_findClauseSubscripts(this, clauseLoc, maxDepth); }
  findDeclarationSubscripts(declLoc: u64): u64 { return ki_findDeclarationSubscripts(this, declLoc); }
  findShortClassSpecifier(specLoc: u64, maxDepth: i32 = 4): u64 { return ki_findShortClassSpecifier(this, specLoc, maxDepth); }
  mergeSubtypeAttributesFromMod(modLoc: u64): void { ki_mergeSubtypeAttributesFromMod(this, modLoc); }
  applyClausePrefixNodes(prefixLoc: u64, onlyIfLocalCausality: boolean, checkSelfText: boolean): void { ki_applyClausePrefixNodes(this, prefixLoc, onlyIfLocalCausality, checkSelfText); }
  collectScopeSubtypeAttributes(firstId: u32, typeNameId: u32, pool: ArenaStringPool): void { ki_collectScopeSubtypeAttributes(this, firstId, typeNameId, pool); }
  resolveClauseTypeAlias(typeSpecLoc: u64, idLoc: u64, prefixPathId: u32, pool: ArenaStringPool): void { ki_resolveClauseTypeAlias(this, typeSpecLoc, idLoc, prefixPathId, pool); }
  applyScopeStackSubtypeOverrides(typeNameId: u32, pool: ArenaStringPool): void { ki_applyScopeStackSubtypeOverrides(this, typeNameId, pool); }
  instantiateComponentClause(clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, isSectionProtected: boolean = false, isFinal: boolean = false, isInner: boolean = false, isOuter: boolean = false): u32 { return ki_instantiateComponentClause(this, clauseLoc, prefixPathId, pool, isTopLevelInterface, parentCausality, isSectionProtected, isFinal, isInner, isOuter); }
  instantiateDeclarationsUnder(parentLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 { return ki_instantiateDeclarationsUnder(this, parentLoc, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, clauseNDims, clauseDim4, complexCanonTypeId); }
  instantiateDeclaration(declLoc: u64, isPrimitive: boolean, varType: i32, variability: i32, causality: i32, varFlags: i32, typeNameId: u32, clauseDim1: u32, clauseDim2: u32, clauseDim3: u32, prefixPathId: u32, pool: ArenaStringPool, isTopLevelInterface: boolean = false, parentCausality: i32 = 0, subtypeUnitId: u32 = 0xffffffff, clauseHasExplicitZero: boolean = false, isInner: boolean = false, isOuter: boolean = false, declDescId: u32 = 0xffffffff, clauseNDims: u32 = 0, clauseDim4: u32 = 0, complexCanonTypeId: u32 = 0): u32 { return ki_instantiateDeclaration(this, declLoc, isPrimitive, varType, variability, causality, varFlags, typeNameId, clauseDim1, clauseDim2, clauseDim3, prefixPathId, pool, isTopLevelInterface, parentCausality, subtypeUnitId, clauseHasExplicitZero, isInner, isOuter, declDescId, clauseNDims, clauseDim4, complexCanonTypeId); }
  trySliceArrayExpr1D(exprId: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 { return ki_trySliceArrayExpr1D(this, exprId, i, prefixPathId, pool); }
  trySliceArrayExpr2D(exprId: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 { return ki_trySliceArrayExpr2D(this, exprId, i, j, dim2, prefixPathId, pool); }
  sliceEnvForArrayElem(subEnvPtr: u32, is2D: boolean, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 { return ki_sliceEnvForArrayElem(this, subEnvPtr, is2D, i, j, dim2, prefixPathId, pool); }
  sliceEnvForArrayElem1D(subEnvPtr: u32, i: u32, prefixPathId: u32, pool: ArenaStringPool): u32 { return ki_sliceEnvForArrayElem1D(this, subEnvPtr, i, prefixPathId, pool); }
  sliceEnvForArrayElem2D(subEnvPtr: u32, i: u32, j: u32, dim2: u32, prefixPathId: u32, pool: ArenaStringPool): u32 { return ki_sliceEnvForArrayElem2D(this, subEnvPtr, i, j, dim2, prefixPathId, pool); }


  hasTrailingExtendsSeenComp: boolean = false;
  lateDepSeenNonParam: boolean = false;
  lateDepSeenNonParamNeedsParam: boolean = false;
  lateDepSeenNonParamMod: boolean = false;


  // ── Delegated Record & Function Binding Methods ──
  collectRecordFieldsUnder(parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): void { kr_collectRecordFieldsUnder(this, parentLoc, outNames, pool); }
  collectRecordElements(parentLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool, isProtected: boolean = false, maxDepth: i32 = 30): void { kr_collectRecordElements(this, parentLoc, outNames, pool, isProtected, maxDepth); }
  resolveRecordClassLoc(classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): u64 { return kr_resolveRecordClassLoc(this, classLoc, pool, maxDepth); }
  isClassDerivedFrom(derivedLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 10): boolean { return kr_isClassDerivedFrom(this, derivedLoc, targetLoc, pool, maxDepth); }
  isClassDerivedFromRecursive(parentLoc: u64, targetLoc: u64, pool: ArenaStringPool, maxDepth: i32): boolean { return kr_isClassDerivedFromRecursive(this, parentLoc, targetLoc, pool, maxDepth); }
  findComponentDeclInClassOrExtends(classLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 10): u64 { return kr_findComponentDeclInClassOrExtends(this, classLoc, fieldNameId, pool, maxDepth); }
  findComponentTypeIdRecursive(classLoc: u64, compNameId: u32, pool: ArenaStringPool): u32 { return kr_findComponentTypeIdRecursive(this, classLoc, compNameId, pool); }
  evalBindingExprDims(ownerLoc: u64, bLoc: u64, dimVal: i32, pool: ArenaStringPool): i32 { return kr_evalBindingExprDims(this, ownerLoc, bLoc, dimVal, pool); }
  findComponentDeclInCompositionOrExtends(parentLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32): u64 { return kr_findComponentDeclInCompositionOrExtends(this, parentLoc, fieldNameId, pool, maxDepth); }
  populateEnvFromRecordExtendsDefaults(env: ModificationEnvironment, classLoc: u64, pool: ArenaStringPool, maxDepth: i32 = 5): void { kr_populateEnvFromRecordExtendsDefaults(this, env, classLoc, pool, maxDepth); }
  populateEnvFromRecordExtendsDefaultsRecursive(env: ModificationEnvironment, parentLoc: u64, ownerClassLoc: u64, pool: ArenaStringPool, maxDepth: i32): void { kr_populateEnvFromRecordExtendsDefaultsRecursive(this, env, parentLoc, ownerClassLoc, pool, maxDepth); }
  collectRecordInputFields(classLoc: u64, outNames: ChunkedUint32Array, pool: ArenaStringPool): u32 { return kr_collectRecordInputFields(this, classLoc, outNames, pool); }
  countPositionalCallArgs(nodeLoc: u64): u32 { return kr_countPositionalCallArgs(this, nodeLoc); }
  populateEnvNamedArgs(env: ModificationEnvironment, nodeLoc: u64, pool: ArenaStringPool): void { kr_populateEnvNamedArgs(this, env, nodeLoc, pool); }
  populateEnvFromFunctionReturnRecord(env: ModificationEnvironment, fnClassLoc: u64, recClassLoc: u64, valExprId: u32, fieldsStart: u32, fieldCount: u32, pool: ArenaStringPool): boolean { return kr_populateEnvFromFunctionReturnRecord(this, env, fnClassLoc, recClassLoc, valExprId, fieldsStart, fieldCount, pool); }
  populateEnvFromRecordBinding(env: ModificationEnvironment, recClassLoc: u64, valExprId: u32, declLoc: u64, modLoc: u64, pool: ArenaStringPool, depth: i32 = 0): boolean { return kr_populateEnvFromRecordBinding(this, env, recClassLoc, valExprId, declLoc, modLoc, pool, depth); }
  bindFunctionInputIfAny(clauseLoc: u64, inIdx: u32, argCount: u32, callExprId: u32, fnEnv: ModificationEnvironment, pool: ArenaStringPool): u32 { return kr_bindFunctionInputIfAny(this, clauseLoc, inIdx, argCount, callExprId, fnEnv, pool); }
  bindFunctionInputs(loc: u64, inIdx: u32, argCount: u32, callExprId: u32, fnEnv: ModificationEnvironment, pool: ArenaStringPool, maxDepth: i32 = 120): u32 { return kr_bindFunctionInputs(this, loc, inIdx, argCount, callExprId, fnEnv, pool, maxDepth); }
  isRecordPrefix(prefixId: u32): boolean { return kr_isRecordPrefix(this, prefixId); }
  emitRecordExpandedEquation(lNameId: u32, rhs: u32, isInitial: boolean): u32 { return kr_emitRecordExpandedEquation(this, lNameId, rhs, isInitial); }


    findConstantDeclInClassOrExtends(classLoc: u64, fieldNameId: u32, pool: ArenaStringPool, maxDepth: i32 = 10): u64 {
    if (locIsNull(classLoc) || fieldNameId == 0 || maxDepth <= 0) return 0;
    let decl = findConstantDeclInClass(classLoc, fieldNameId, pool);
    if (!locIsNull(decl)) return decl;
    let resolved = this.resolveRecordClassLoc(classLoc, pool);
    let compLoc = findCompositionLoc(resolved);
    if (locIsNull(compLoc)) return 0;
    return this.findConstantDeclInCompositionOrExtends(compLoc, fieldNameId, pool, maxDepth);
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
