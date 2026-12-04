// SPDX-License-Identifier: AGPL-3.0-or-later

/* eslint-disable */
// @ts-nocheck
// True CodeGraph Incremental Database and LSP Bridge
// Pure Arena Implementation (Zero-GC, Integer-based)
import { 
  getNodeType, getNodeFirstChild, getNodeNextSibling, getNodeByteLength, getNodePadding,
  ast_createNode, ast_appendChild, ast_insertSibling, 
  ast_setLiteralString, ast_setLiteralFloat, ast_setLiteralInt,
  ast_getTextSpan, ast_hashSpan, ast_hashByte,
  cloneNode, replaceNode, setFirstChild, setNextSibling,
  ast_createTensor, ast_setTensorShape, ast_getTensorShape,
  ast_setTensorFloat, ast_getTensorFloat,
  ast_setTensorFloat32, ast_getTensorFloat32,
  ast_setTensorFloat16Raw, ast_getTensorFloat16Raw,
  ast_setTensorInt, ast_getTensorInt,
  ast_setTensorUint32, ast_getTensorUint32,
  ast_setTensorInt64, ast_getTensorInt64,
  ast_setTensorUint64, ast_getTensorUint64,
  ast_setTensorInt16, ast_getTensorInt16,
  ast_setTensorUint16, ast_getTensorUint16,
  ast_setTensorInt8, ast_getTensorInt8,
  ast_removeNode, ast_getChildCount, nodeList,
  ast_setTensorBool, ast_getTensorBool,
  ast_bindChildNode, ast_resolveChildNode,
  ast_bindChildHash, ast_resolveChildByHash,
  ast_setNodeFlag, ast_clearNodeFlag, ast_hasNodeFlag,
  getInputBuffer
} from "./arena";
import { UnmanagedUint32Array, ChunkedUint32Array, createChunkedUint32Array, ChunkedInt32Array } from "./array";
import { globalAstRoot, globalEnclosingClassRoot, globalEnclosingClassNode, lsp_findNodeOffset, getEncodingStep, lsp_getNodeLeadingPad, lsp_allocDiagnostic, lsp_allocDiagnosticAt, lsp_allocDiagnosticPrefix } from "./lsp";
import { getChildByFieldId, getChildrenByFieldId, getAncestors, getDescendants, getPathTokens, getSemanticChildren, debugLog, lintRunGeneration } from "./engine";
import { FieldCursor, AncestorCursor, DescendantCursor, SemanticCursor } from "./engine";
import { FieldId, SyntaxType, NodeFlag, Property } from "./types";
import { UnmanagedSet64, UnmanagedMap64, createSet64, createMap64, UnmanagedMap64To64, createMap64To64 } from "./hashmap";
import {
  DaeBuilder,
  dae_createBuilder,
  ExprKind,
  EqKind,
  BinOp,
  VarAttrKind,
  EQ_STRIDE,
  EQ_KIND,
  EQ_LHS,
  EQ_RHS,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  FLAG_VAR_FLOW,
  FLAG_EQ_STREAM_CONNECT,
  Variability,
  Causality,
} from "./dae";
import { IntUnionFind } from "./alias";
import { BltEngine, blt_createEngine } from "./blt";
import { GenericScopeStack } from "./scope_stack";
import { ArenaStringPool } from "./string_pool";
import { atomicChunkAlloc } from "./arena";
import {
  initOctagonDBM,
  setOctagonBound,
  closeOctagonDBM,
  assumeOctagonDiff,
  checkOctagonDiff,
  assumeOctagonInterval,
  checkOctagonInterval,
  getOctagonUpperBound,
  getOctagonLowerBound,
  hasNegativeCycle,
  resetOctagonDBM,
  widenOctagonDBM,
  narrowOctagonDBM,
} from "./octagon";
import {
  initSATArena,
  satAddClause,
  solveDPLL,
  satGetModelValue,
  registerLraConstraint,
  checkTheoryLRA,
} from "./sat";

import { OctagonAPI, SatAPI } from "./graph/graph_formal_apis";
import {
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  ModificationEnvironment,
  EnvAPI,
  ConnectorAPI,
  SsaAPI,
} from "./graph/graph_env_connectors";
import { ArenaTopologyGraph } from "./graph/graph_topology";
export {
  OctagonAPI,
  SatAPI,
  FLAG_MOD_FINAL,
  FLAG_MOD_EACH,
  FLAG_MOD_REDECLARE,
  FLAG_MOD_REPLACEABLE,
  ModificationEnvironment,
  EnvAPI,
  ConnectorAPI,
  SsaAPI,
  ArenaTopologyGraph,
};
@external("host", "runHostQuery")
export declare function host_runHostQuery(queryId: u32, arg1: u32, arg2: u32, arg3: u32): u32;

import {
  currentLintNode,
  currentLintNodeStart,
  setCurrentLintContext,
  QueryNode,
  EdgeNode,
  FqnSymbol,
  DiagnosticNode,
  queryArenaOffset,
  queryArenaEnd,
  queryHashTableOffset,
  fqnHashTableOffset,
  dirtyFilesBitsetOffset,
  graphArenaStart,
  graphArenaOffset,
  diagArenaStart,
  diagArenaOffset,
  firstDiagnostic,
  lastDiagnostic,
  initQueryArena,
  resetQueryArena,
  clearDiagnostics,
  clearDirtyFilesBitset,
  allocDiagnostic,
  allocEdge,
  exportSymbol,
  resolveFqnSymbol,
  ScopedImport,
  scopedImportHead,
  registerScopedImport,
  getQueryNode2,
  allocQueryNode2,
  globalRevision,
  t_negativeDeps,
  t_modelProperties,
  ensureNegativeDeps,
  salsa_registerNegativeDependency,
  salsa_invalidateNegativeDependencies,
  salsa_backdateQuery,
  invalidateNode,
  incrementGlobalRevision,
  activeQueryStack,
  activeQueryDepth,
  addDependencyEdgeIfMissing,
  addSubscriberEdgeIfMissing,
} from "./graph/graph_query_arena";
export {
  currentLintNode,
  currentLintNodeStart,
  setCurrentLintContext,
  QueryNode,
  EdgeNode,
  FqnSymbol,
  DiagnosticNode,
  queryArenaOffset,
  queryArenaEnd,
  queryHashTableOffset,
  fqnHashTableOffset,
  dirtyFilesBitsetOffset,
  graphArenaStart,
  graphArenaOffset,
  diagArenaStart,
  diagArenaOffset,
  firstDiagnostic,
  lastDiagnostic,
  initQueryArena,
  resetQueryArena,
  clearDiagnostics,
  clearDirtyFilesBitset,
  allocDiagnostic,
  allocEdge,
  exportSymbol,
  resolveFqnSymbol,
  ScopedImport,
  scopedImportHead,
  registerScopedImport,
  getQueryNode2,
  allocQueryNode2,
  globalRevision,
  t_negativeDeps,
  ensureNegativeDeps,
  salsa_registerNegativeDependency,
  salsa_invalidateNegativeDependencies,
  salsa_backdateQuery,
  invalidateNode,
  incrementGlobalRevision,
  activeQueryStack,
  activeQueryDepth,
  addDependencyEdgeIfMissing,
  addSubscriberEdgeIfMissing,
};


/**
 * The core execution engine for incremental graph queries.
 * Checks if a query is already cached and valid for the current global revision.
 * If not, it executes the query via the generated `__GRAPH_SWITCH_CODE__` logic,
 * establishes dependency edges automatically via the `activeQueryStack`, and caches the result.
 */
export function runQuery(queryType: u32, arg1: u32, arg2: u32 = 0, arg3: u32 = 0, arg4: u32 = 0): u32 {
   if (activeQueryDepth >= 256) return 0; // Stack depth guard to prevent WASM stack overflow
   if (changetype<usize>(activeQueryStack) == 0) {
      activeQueryStack = changetype<UnmanagedUint32Array>(heap.alloc(1024 * 4));
   }

   let nodePtr = getQueryNode2(queryType, arg1, arg2, arg3, arg4);
   if (nodePtr == 0) {
      nodePtr = allocQueryNode2(queryType, arg1, arg2, arg3, arg4);
   } else {
      let rev = changetype<QueryNode>(nodePtr).revision;
      if (rev > 0 && rev == globalRevision) return changetype<QueryNode>(nodePtr).value;
   }
   
   if (activeQueryDepth > 0) {
      let parentPtr = activeQueryStack[activeQueryDepth - 1];
      if (parentPtr != 0) {
        addDependencyEdgeIfMissing(parentPtr, nodePtr);
        addSubscriberEdgeIfMissing(nodePtr, parentPtr);
      }
   }
   
   // Push nodePtr directly onto stack
   activeQueryStack[activeQueryDepth++] = nodePtr;
   let result: u32 = 0;
   
   if (queryType == 0) { // PARSE
      // For parse, arg1 is fileId. 
      // result = parse();
   }
   __GRAPH_SWITCH_CODE__
   
   activeQueryDepth--;
   let qnode = changetype<QueryNode>(nodePtr);
   qnode.value = result;
   qnode.revision = globalRevision;
   
   return result;
}

// User-provided custom semantic queries:
__CUSTOM_QUERIES__
__OUTLINE_QUERY_WRAPPER__

/**
 * Low-level WASM bridge API for n-dimensional tensor creation and manipulation.
 */
export class TensorAPI {
  /** Allocates a new tensor handle in the AST arena with the given element `type`, `rank`, and flat `elementCount`. */
  @inline create(type: u32, rank: u32, elementCount: u32): u32 { return ast_createTensor(type, rank, elementCount); }
  /** Sets the extent of dimension `dimIndex` on tensor `handle`. */
  @inline setShape(handle: u32, dimIndex: u32, size: u32): void { ast_setTensorShape(handle, dimIndex, size); }
  /** Returns the extent of dimension `dimIndex` on tensor `handle`. */
  @inline getShape(handle: u32, dimIndex: u32): u32 { return ast_getTensorShape(handle, dimIndex); }

  /** Stores a 64-bit float (`f64`) at `flatIndex` in tensor `handle`. */
  @inline setFloat(handle: u32, flatIndex: u32, val: f64): void { ast_setTensorFloat(handle, flatIndex, val); }
  /** Loads a 64-bit float (`f64`) from `flatIndex` in tensor `handle`. */
  @inline getFloat(handle: u32, flatIndex: u32): f64 { return ast_getTensorFloat(handle, flatIndex); }
  /** Stores a 32-bit float (`f32`) at `flatIndex` in tensor `handle`. */
  @inline setFloat32(handle: u32, flatIndex: u32, val: f32): void { ast_setTensorFloat32(handle, flatIndex, val); }
  /** Loads a 32-bit float (`f32`) from `flatIndex` in tensor `handle`. */
  @inline getFloat32(handle: u32, flatIndex: u32): f32 { return ast_getTensorFloat32(handle, flatIndex); }
  /** Stores a raw 16-bit half-precision float bit pattern (`u16`) at `flatIndex`. */
  @inline setFloat16Raw(handle: u32, flatIndex: u32, val: u16): void { ast_setTensorFloat16Raw(handle, flatIndex, val); }
  /** Loads a raw 16-bit half-precision float bit pattern (`u16`) from `flatIndex`. */
  @inline getFloat16Raw(handle: u32, flatIndex: u32): u16 { return ast_getTensorFloat16Raw(handle, flatIndex); }
  
  /** Stores a 32-bit signed integer (`i32`) at `flatIndex` in tensor `handle`. */
  @inline setInt(handle: u32, flatIndex: u32, val: i32): void { ast_setTensorInt(handle, flatIndex, val); }
  /** Loads a 32-bit signed integer (`i32`) from `flatIndex` in tensor `handle`. */
  @inline getInt(handle: u32, flatIndex: u32): i32 { return ast_getTensorInt(handle, flatIndex); }
  /** Stores a 32-bit unsigned integer (`u32`) at `flatIndex` in tensor `handle`. */
  @inline setUint32(handle: u32, flatIndex: u32, val: u32): void { ast_setTensorUint32(handle, flatIndex, val); }
  /** Loads a 32-bit unsigned integer (`u32`) from `flatIndex` in tensor `handle`. */
  @inline getUint32(handle: u32, flatIndex: u32): u32 { return ast_getTensorUint32(handle, flatIndex); }
  /** Stores a 64-bit signed integer (`i64`) at `flatIndex` in tensor `handle`. */
  @inline setInt64(handle: u32, flatIndex: u32, val: i64): void { ast_setTensorInt64(handle, flatIndex, val); }
  /** Loads a 64-bit signed integer (`i64`) from `flatIndex` in tensor `handle`. */
  @inline getInt64(handle: u32, flatIndex: u32): i64 { return ast_getTensorInt64(handle, flatIndex); }
  /** Stores a 64-bit unsigned integer (`u64`) at `flatIndex` in tensor `handle`. */
  @inline setUint64(handle: u32, flatIndex: u32, val: u64): void { ast_setTensorUint64(handle, flatIndex, val); }
  /** Loads a 64-bit unsigned integer (`u64`) from `flatIndex` in tensor `handle`. */
  @inline getUint64(handle: u32, flatIndex: u32): u64 { return ast_getTensorUint64(handle, flatIndex); }
  /** Stores a 16-bit signed integer (`i16`) at `flatIndex` in tensor `handle`. */
  @inline setInt16(handle: u32, flatIndex: u32, val: i16): void { ast_setTensorInt16(handle, flatIndex, val); }
  /** Loads a 16-bit signed integer (`i16`) from `flatIndex` in tensor `handle`. */
  @inline getInt16(handle: u32, flatIndex: u32): i16 { return ast_getTensorInt16(handle, flatIndex); }
  /** Stores a 16-bit unsigned integer (`u16`) at `flatIndex` in tensor `handle`. */
  @inline setUint16(handle: u32, flatIndex: u32, val: u16): void { ast_setTensorUint16(handle, flatIndex, val); }
  /** Loads a 16-bit unsigned integer (`u16`) from `flatIndex` in tensor `handle`. */
  @inline getUint16(handle: u32, flatIndex: u32): u16 { return ast_getTensorUint16(handle, flatIndex); }
  /** Stores an 8-bit signed integer (`i8`) at `flatIndex` in tensor `handle`. */
  @inline setInt8(handle: u32, flatIndex: u32, val: i8): void { ast_setTensorInt8(handle, flatIndex, val); }
  /** Loads an 8-bit signed integer (`i8`) from `flatIndex` in tensor `handle`. */
  @inline getInt8(handle: u32, flatIndex: u32): i8 { return ast_getTensorInt8(handle, flatIndex); }
  /** Stores an 8-bit unsigned integer (`u8`) at `flatIndex` in tensor `handle`. */
  @inline setUint8(handle: u32, flatIndex: u32, val: u8): void { ast_setTensorUint8(handle, flatIndex, val); }
  /** Loads an 8-bit unsigned integer (`u8`) from `flatIndex` in tensor `handle`. */
  @inline getUint8(handle: u32, flatIndex: u32): u8 { return ast_getTensorUint8(handle, flatIndex); }
  
  /** Stores a boolean value at `flatIndex` in tensor `handle`. */
  @inline setBool(handle: u32, flatIndex: u32, val: boolean): void { ast_setTensorBool(handle, flatIndex, val); }
  /** Loads a boolean value from `flatIndex` in tensor `handle`. */
  @inline getBool(handle: u32, flatIndex: u32): boolean { return ast_getTensorBool(handle, flatIndex); }
}


/**
 * Model API for AST node creation, property attachment, and tree manipulation.
 */
export class ModelAPI {
  /** Allocates a new AST node of syntax `type`. */
  @inline create(type: u16): u32 { return ast_createNode(type); }
  /** Clones `nodeId` shallowly or deeply in the AST arena. */
  @inline clone(nodeId: u32, deep: boolean): u32 { return cloneNode(nodeId, deep); }
  /** Evaluates the memoized semantic attribute query `attrName` on `nodeId`. */
  @inline compute(nodeId: u32, attrName: u32): u32 { return runQuery(attrName, nodeId); }

  /** Retrieves a typed out-of-band property `propId` attached to `nodeId`. */
  @inline getProperty<T>(nodeId: u32, propId: u32): T {
    if (t_modelProperties == 0) return 0 as T;
    let key: u64 = (nodeId as u64) | ((propId as u64) << 32);
    let map = changetype<UnmanagedMap64To64>(t_modelProperties);
    let val = map.get(key);
    if (isFloat<T>()) {
      if (sizeof<T>() == 8) return reinterpret<f64>(val) as T;
      return reinterpret<f32>(val as u32) as T;
    }
    return val as T;
  }
  /** Attaches a typed out-of-band property `propId` with `value` to `nodeId`. */
  @inline setProperty<T>(nodeId: u32, propId: u32, value: T): void {
    if (t_modelProperties == 0) {
      t_modelProperties = changetype<usize>(createMap64To64());
    }
    let map = changetype<UnmanagedMap64To64>(t_modelProperties);
    let key: u64 = (nodeId as u32 as u64) | ((propId as u64) << 32);
    if (isFloat<T>()) {
      if (sizeof<T>() == 8) {
        map.set(key, reinterpret<u64>(value as f64));
      } else {
        map.set(key, reinterpret<u32>(value as f32) as u64);
      }
    } else {
      map.set(key, value as u64);
    }
  }
  
  /** Binds `childId` under `parentId` using the text span of `nameNodeId`. */
  @inline bind(parentId: u32, nameNodeId: u32, childId: u32): void { ast_bindChildNode(parentId, nameNodeId, childId); }
  /** Resolves a named child under `parentId` matching the text span of `nameNodeId`. */
  @inline resolve(parentId: u32, nameNodeId: u32): u32 { return ast_resolveChildNode(parentId, nameNodeId); }
  /** Binds `childId` under `parentId` using a precomputed 32-bit FNV-1a `hash`. */
  @inline bindHash(parentId: u32, hash: u32, childId: u32): void { ast_bindChildHash(parentId, hash, childId); }
  /** Resolves a child node under `parentId` by its 32-bit FNV-1a `hash`. */
  @inline resolveHash(parentId: u32, hash: u32): u32 { return ast_resolveChildByHash(parentId, hash); }

  /** Sets bitflags `flag` on `nodeId`. */
  @inline setFlag(nodeId: u32, flag: u32): void { ast_setNodeFlag(nodeId, flag); }
  /** Clears bitflags `flag` on `nodeId`. */
  @inline clearFlag(nodeId: u32, flag: u32): void { ast_clearNodeFlag(nodeId, flag); }
  /** Checks whether `flag` is set on `nodeId`. */
  @inline hasFlag(nodeId: u32, flag: u32): boolean { return ast_hasNodeFlag(nodeId, flag); }

  /** Returns the 16-bit syntax type ID of `nodeId`. */
  @inline getType(nodeId: u32): u16 { return getNodeType(nodeId); }
  /** Returns the first child pointer of `nodeId`, or `0` if leaf. */
  @inline getFirstChild(nodeId: u32): u32 { return getNodeFirstChild(nodeId); }
  /** Returns the next sibling pointer of `nodeId`, or `0` if last child. */
  @inline getNextSibling(nodeId: u32): u32 { return getNodeNextSibling(nodeId); }
  /** Returns the total number of direct children of `nodeId`. */
  @inline getChildCount(nodeId: u32): u32 { return ast_getChildCount(nodeId); }

  /** Appends `childId` to the end of `parentId`'s child list. */
  @inline appendChild(parentId: u32, childId: u32): void { ast_appendChild(parentId, childId); }
  /** Inserts `siblingId` immediately after `targetId`. */
  @inline insertSibling(targetId: u32, siblingId: u32): void { ast_insertSibling(targetId, siblingId); }
  /** Overwrites the first child pointer of `parentId`. */
  @inline setFirstChild(parentId: u32, childId: u32): void { setFirstChild(parentId, childId); }
  /** Overwrites the next sibling pointer of `nodeId`. */
  @inline setNextSibling(nodeId: u32, siblingId: u32): void { setNextSibling(nodeId, siblingId); }
  /** Replaces `oldChildId` with `newChildId` under `parentId`. */
  @inline replaceChild(parentId: u32, oldChildId: u32, newChildId: u32): void { replaceNode(parentId, oldChildId, newChildId); }
  /** Unlinks `childId` from `parentId`'s child list. */
  @inline removeChild(parentId: u32, childId: u32): void { ast_removeNode(parentId, childId); }
  /** Returns a cursor iterating over the semantic (named) children of `nodeId`. */
  @inline getSemanticChildren(nodeId: u32): SemanticCursor { return getSemanticChildren(nodeId); }
}

/**
 * Hashing utility class for string spans and single byte hashing.
 */
export class HashAPI {
  /** Returns the FNV-1a 32-bit offset basis (`2166136261`). */
  @inline init(): u32 { return 2166136261; }
  /** Mixes a packed 64-bit `(offset, length)` text `span` into `currentHash`. */
  @inline span(currentHash: u32, span: u64): u32 { return ast_hashSpan(span, currentHash); }
  /** Mixes a single `byte` into `currentHash` using FNV-1a. */
  @inline byte(currentHash: u32, byte: u8): u32 { return ast_hashByte(byte, currentHash); }
  /** Computes a collision-resistant 64-bit composite hash from a packed text `span`. */
  @inline span64(span: u64): u64 {
      if (span == 0) return 0;
      let h1 = ast_hashSpan(span, 2166136261) as u64;
      let h2 = ast_hashSpan(span, 5381) as u64;
      return (h1 << 32) | h2;
  }
}

let globalClassHasUnitsRoot: u32 = 0;
let globalClassHasUnitsResult: boolean = false;
let globalClassHasInnerRoot: u32 = 0;
let globalClassHasInnerResult: boolean = false;

let globalClassByNameMap: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
let globalClassByNameGen: u32 = 0xFFFFFFFF;

/**
 * Returns the per-lint-generation `UnmanagedMap64` cache for class-by-name lookups, clearing it when the generation advances.
 */
function classByNameMap(): UnmanagedMap64 {
  if (changetype<usize>(globalClassByNameMap) == 0) {
    globalClassByNameMap = changetype<UnmanagedMap64>(UnmanagedMap64.create(256));
    globalClassByNameGen = lintRunGeneration;
  } else if (globalClassByNameGen != lintRunGeneration) {
    globalClassByNameMap.clear();
    globalClassByNameGen = lintRunGeneration;
  }
  return globalClassByNameMap;
}

/**
 * Computes a 64-bit cache key combining a text `span` hash and a lookup `kind` discriminator.
 */
@inline function classNameKey(span: u64, kind: u32): u64 {
  let h1 = ast_hashSpan(span, 2166136261) as u64;
  let h2 = ast_hashSpan(span, 5381) as u64;
  return ((h1 << 32) | h2) ^ ((kind as u64) * 0x9E3779B97F4A7C15);
}

/**
 * AST navigation and node span query API.
 */
export class AstAPI {
  /**
   * Per-lint-run memo keyed by (kind, text of span). Returns -1 on miss, else the stored value.
   * kind 0 = findClassByName (class node), kind 1 = resolveBasePrimitiveType (type id).
   */
  getCachedByName(kind: u32, nameSpan: u64): i32 {
    let m = classByNameMap();
    let key = classNameKey(nameSpan, kind);
    return m.has(key) ? (m.get(key) as i32) : -1;
  }
  /** Stores a per-lint-run memoized result `value` keyed by `(kind, nameSpan)`. */
  setCachedByName(kind: u32, nameSpan: u64, value: u32): void {
    classByNameMap().set(classNameKey(nameSpan, kind), value);
  }
  /** Returns cached boolean (`1` = true, `0` = false, `-1` = miss) indicating whether `classNode` contains unit declarations. */
  @inline getCachedHasUnits(classNode: u32): i32 {
    return classNode == globalClassHasUnitsRoot ? (globalClassHasUnitsResult ? 1 : 0) : -1;
  }
  /** Caches whether `classNode` contains unit declarations. */
  @inline setCachedHasUnits(classNode: u32, hasUnits: boolean): void {
    globalClassHasUnitsRoot = classNode;
    globalClassHasUnitsResult = hasUnits;
  }
  /** Returns cached boolean (`1` = true, `0` = false, `-1` = miss) indicating whether `classNode` contains inner classes. */
  @inline getCachedHasInnerClass(classNode: u32): i32 {
    return classNode == globalClassHasInnerRoot ? (globalClassHasInnerResult ? 1 : 0) : -1;
  }
  /** Caches whether `classNode` contains inner classes. */
  @inline setCachedHasInnerClass(classNode: u32, hasInner: boolean): void {
    globalClassHasInnerRoot = classNode;
    globalClassHasInnerResult = hasInner;
  }

  /** Returns `true` if the leading non-whitespace source text of `nodeId` starts with `prefix`. */
  @inline startsWith(nodeId: u32, prefix: string): boolean {
      if (nodeId == 0 || prefix.length == 0) return false;
      let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
      if (offset < 0) return false;
      let actualOffset = offset as u32;
      let endOffset = actualOffset + getNodeByteLength(nodeId);
      let buffer = getInputBuffer();
      while (actualOffset < endOffset) {
          let ch: u32 = load<u16>(buffer + ((actualOffset as usize) << 1)) as u32;
          if (ch == 32 || ch == 9 || ch == 10 || ch == 13) {
              actualOffset += 1;
          } else {
              break;
          }
      }
      let needed = prefix.length as u32;
      if (actualOffset + needed > endOffset) return false;
      for (let i = 0; i < prefix.length; i++) {
          let code = prefix.charCodeAt(i);
          if (load<u16>(buffer + (((actualOffset + (i as u32)) as usize) << 1)) != (code as u16)) return false;
      }
      return true;
  }

  /** Returns `true` if the source text of `nodeId` exactly equals `text`. */
  @inline textEquals(nodeId: u32, text: string): boolean {
      if (nodeId == 0) return false;
      let nodeLen = getNodeByteLength(nodeId);
      let expectedLen = text.length as u32;
      if (nodeLen != expectedLen) return false;
      let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
      if (offset < 0) return false;
      let actualOffset = offset as u32;
      let buffer = getInputBuffer();
      for (let i = 0; i < text.length; i++) {
          let code = text.charCodeAt(i);
          if (load<u16>(buffer + (((actualOffset + (i as u32)) as usize) << 1)) != (code as u16)) return false;
      }
      return true;
  }

  /** Returns `true` if `nodeA` and `nodeB` have identical UTF-16 source text spans. */
  @inline textEqualsNode(nodeA: u32, nodeB: u32): boolean {
      if (nodeA == nodeB) return true;
      let lenA = getNodeByteLength(nodeA);
      let lenB = getNodeByteLength(nodeB);
      if (lenA != lenB) return false;
      let offsetA = lsp_findNodeOffset(globalAstRoot, nodeA, 0);
      let offsetB = lsp_findNodeOffset(globalAstRoot, nodeB, 0);
      if (offsetA < 0 || offsetB < 0) return false;
      let buffer = getInputBuffer();
      let uOffA = offsetA as u32;
      let uOffB = offsetB as u32;
      for (let i: u32 = 0; i < lenA; i++) {
          if (load<u16>(buffer + (((uOffA + i) as usize) << 1)) != load<u16>(buffer + (((uOffB + i) as usize) << 1))) {
              return false;
          }
      }
      return true;
  }

  /** Returns the first child of `nodeId` assigned to grammar `fieldId`, or `0` if absent. */
  @inline getChildByFieldId(nodeId: u32, fieldId: i32): u32 { return getChildByFieldId(nodeId, fieldId); }
  /** Returns a cursor over all children of `nodeId` assigned to grammar `fieldId`. */
  @inline getChildrenByFieldId(nodeId: u32, fieldId: i32): FieldCursor { return getChildrenByFieldId(nodeId, fieldId); }
  /** Returns a cursor walking upward through the ancestor chain of `nodeId`, optionally filtered by `filterType`. */
  @inline getAncestors(nodeId: u32, filterType: u16 = 0xFFFF, rootNode: u32 = 0): AncestorCursor { return getAncestors(nodeId, filterType, rootNode == 0 ? globalAstRoot : rootNode); }
  /** Returns a depth-first cursor over all descendants of `nodeId`, optionally filtered by `filterType`. */
  @inline getDescendants(nodeId: u32, filterType: u16 = 0xFFFF): DescendantCursor { return getDescendants(nodeId, filterType); }
  /** Returns a cursor over identifier tokens comprising a qualified path node. */
  @inline getPathTokens(nodeId: u32): DescendantCursor { return getPathTokens(nodeId); }

  /** Returns the 16-bit syntax type ID of `nodeId`. */
  @inline getType(nodeId: u32): u16 { return getNodeType(nodeId); }
  /** Returns the first child pointer of `nodeId`, or `0` if leaf. */
  @inline getFirstChild(nodeId: u32): u32 { return getNodeFirstChild(nodeId); }

  /** Parses the decimal integer literal text of `nodeId` directly from the UTF-16 input buffer. */
  @inline parseInteger(nodeId: u32): i32 {
      if (nodeId == 0) return 0;
      let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
      if (offset < 0) return 0;
      let offsetU: u32 = offset as u32;
      let actualOffset: u32 = offsetU;
      let buffer = getInputBuffer();
      let len = getNodeByteLength(nodeId);
      let endOffset: u32 = offsetU + len;

      while (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch >= 48 && ch <= 57) {
              break;
          }
          actualOffset += 1;
      }
      if (actualOffset >= endOffset) return 0;

      let result: i32 = 0;
      while (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch >= 48 && ch <= 57) {
              result = result * 10 + (ch - 48);
              actualOffset += 1;
          } else {
              break;
          }
      }
      return result;
  }

  /** Parses a floating-point literal (with optional leading sign and scientific exponent) from `nodeId`'s UTF-16 input span. */
  @inline parseReal(nodeId: u32): f64 {
      if (nodeId == 0) return 0.0;
      let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
      if (offset < 0) return 0.0;
      let actualOffset: u32 = offset as u32;
      let buffer = getInputBuffer();
      let len = getNodeByteLength(nodeId);
      let endOffset: u32 = actualOffset + len;

      while (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch > 32) break;
          actualOffset += 1;
      }
      let neg = false;
      if (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch == 45 /* '-' */) {
              neg = true;
              actualOffset += 1;
          } else if (ch == 43 /* '+' */) {
              actualOffset += 1;
          }
      }
      while (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch > 32) break;
          actualOffset += 1;
      }
      if (actualOffset >= endOffset) return 0.0;

      let whole: f64 = 0.0;
      let frac: f64 = 0.0;
      let fracDiv: f64 = 1.0;
      let isFrac = false;
      let hasDigit = false;

      while (actualOffset < endOffset) {
          let ch = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (ch >= 48 && ch <= 57) {
              hasDigit = true;
              if (!isFrac) {
                  whole = whole * 10.0 + f64(ch - 48);
              } else {
                  fracDiv = fracDiv * 10.0;
                  frac = frac + f64(ch - 48) / fracDiv;
              }
              actualOffset += 1;
          } else if (ch == 46 /* '.' */ && !isFrac) {
              isFrac = true;
              actualOffset += 1;
          } else {
              break;
          }
      }
      if (!hasDigit) return 0.0;

      let value = whole + frac;
      if (actualOffset < endOffset) {
          let eCh = load<u16>(buffer + ((actualOffset as usize) << 1));
          if (eCh == 101 /* 'e' */ || eCh == 69 /* 'E' */) {
              actualOffset += 1;
              let expNeg = false;
              if (actualOffset < endOffset) {
                  let sCh = load<u16>(buffer + ((actualOffset as usize) << 1));
                  if (sCh == 45 /* '-' */) {
                      expNeg = true;
                      actualOffset += 1;
                  } else if (sCh == 43 /* '+' */) {
                      actualOffset += 1;
                  }
              }
              let exp: i32 = 0;
              while (actualOffset < endOffset) {
                  let dCh = load<u16>(buffer + ((actualOffset as usize) << 1));
                  if (dCh >= 48 && dCh <= 57) {
                      if (exp < 1000) exp = exp * 10 + (dCh - 48);
                      actualOffset += 1;
                  } else {
                      break;
                  }
              }
              if (expNeg) exp = -exp;
              if (exp > 308) exp = 308;
              if (exp < -308) exp = -308;
              while (exp > 0) {
                  value *= 10.0;
                  exp -= 1;
              }
              while (exp < 0) {
                  value /= 10.0;
                  exp += 1;
              }
          }
      }
      return neg ? -value : value;
  }

  /** Scans the source gap between `leftNode` and `rightNode` to identify the `BinOp` operator code. */
  @inline getBinaryOp(leftNode: u32, rightNode: u32): u16 {
      let leftOffset = lsp_findNodeOffset(globalAstRoot, leftNode, 0);
      let leftLen = getNodeByteLength(leftNode);
      let rightOffset = lsp_findNodeOffset(globalAstRoot, rightNode, 0);
      if (leftOffset < 0 || rightOffset < 0) return 0;

      let scanOffset: u32 = (leftOffset as u32) + leftLen;
      let rightOffU: u32 = rightOffset as u32;
      let buffer = getInputBuffer();

      while (scanOffset < rightOffU) {
          let ch = load<u16>(buffer + ((scanOffset as usize) << 1));
          if (ch == 46 /* '.' */) {
              let nextOffset = scanOffset + 1;
              if (nextOffset < rightOffU) {
                  let nextCh = load<u16>(buffer + ((nextOffset as usize) << 1));
                  if (nextCh == 43 /* '+' */) return 5; // BinOp.ElemAdd
                  if (nextCh == 45 /* '-' */) return 6; // BinOp.ElemSub
                  if (nextCh == 42 /* '*' */) return 7; // BinOp.ElemMul
                  if (nextCh == 47 /* '/' */) return 8; // BinOp.ElemDiv
                  if (nextCh == 94 /* '^' */) return 9; // BinOp.ElemPow
              }
          }
          if (ch == 43 /* '+' */) return 0; // BinOp.Add
          if (ch == 45 /* '-' */) return 1; // BinOp.Sub
          if (ch == 42 /* '*' */) return 2; // BinOp.Mul
          if (ch == 47 /* '/' */) return 3; // BinOp.Div
          if (ch == 94 /* '^' */) return 4; // BinOp.Pow
          if (ch == 60 /* '<' */) {
              let nextOffset = scanOffset + 1;
              if (nextOffset < rightOffU) {
                  let nextCh = load<u16>(buffer + ((nextOffset as usize) << 1));
                  if (nextCh == 61 /* '=' */) return 16; // <=
                  if (nextCh == 62 /* '>' */) return 13; // <>
              }
              return 14; // <
          }
          if (ch == 62 /* '>' */) {
              let nextOffset = scanOffset + 1;
              if (nextOffset < rightOffU) {
                  let nextCh = load<u16>(buffer + ((nextOffset as usize) << 1));
                  if (nextCh == 61 /* '=' */) return 17; // >=
              }
              return 15; // >
          }
          if (ch == 61 /* '=' */) {
              let nextOffset = scanOffset + 1;
              if (nextOffset < rightOffU) {
                  let nextCh = load<u16>(buffer + ((nextOffset as usize) << 1));
                  if (nextCh == 61 /* '=' */) return 12; // ==
              }
          }
          if (ch == 97 /* 'a' */) return 10; // and
          if (ch == 111 /* 'o' */) return 11; // or
          if (ch == 58 /* ':' */) return 18; // BinOp.Colon
          scanOffset += 1;
      }
      return 0;
  }
  /** Returns the next sibling pointer of `nodeId`. */
  @inline getNextSibling(nodeId: u32): u32 { return getNodeNextSibling(nodeId); }
  /** Returns the direct child count of `nodeId`. */
  @inline getChildCount(nodeId: u32): u32 { return ast_getChildCount(nodeId); }
  /** Returns the UTF-16 character length of `nodeId`. */
  @inline getByteLength(nodeId: u32): u32 { return getNodeByteLength(nodeId); }

  /** Returns the global AST root pointer for the current parse tree. */
  @inline getRootNode(): u32 { return globalAstRoot; }
  /** Returns the cached enclosing class node for `root`, or `0` on cache miss. */
  @inline getCachedEnclosingClass(root: u32): u32 {
    return root == globalEnclosingClassRoot ? globalEnclosingClassNode : 0;
  }
  /** Caches the enclosing class node `cls` for `root`. */
  @inline setCachedEnclosingClass(root: u32, cls: u32): void {
    globalEnclosingClassRoot = root;
    globalEnclosingClassNode = cls;
  }
  /** Returns a packed 64-bit `(offset, length)` text span for `nodeId`. */
  @inline getTextSpan(nodeId: u32, absoluteStart: u32 = 0xFFFFFFFF): u64 { 
    if (absoluteStart == 0xFFFFFFFF) {
        let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
        if (offset >= 0) absoluteStart = offset as u32;
    }
    return ast_getTextSpan(nodeId, absoluteStart); 
  }
  /** Computes the 32-bit FNV-1a hash of a packed 64-bit text `span`. */
  @inline hashSpan(span: u64): u32 { return ast_hashSpan(span); }
}

/**
 * Set operations API.
 */
export class SetAPI {
  /** Allocates a new 64-bit hash set in linear memory and returns its handle. */
  @inline create(): u32 { return createSet64(); }
  /** Inserts `hash` into the set identified by `setId`. */
  @inline add(setId: u32, hash: u64): void { changetype<UnmanagedSet64>(setId).add(hash); }
  /** Returns `true` if `hash` is a member of `setId`. */
  @inline has(setId: u32, hash: u64): boolean { return changetype<UnmanagedSet64>(setId).has(hash); }
  /** Releases the memory backing `setId`. */
  @inline release(setId: u32): void { changetype<UnmanagedSet64>(setId).release(); }
}

/**
 * Map operations API.
 */
export class MapAPI {
  /** Allocates a new 64-bit key to 32-bit value hash map in linear memory and returns its handle. */
  @inline create(): u32 { return createMap64(); }
  /** Associates `hash` with `valueId` in `mapId`. */
  @inline set(mapId: u32, hash: u64, valueId: u32): void { changetype<UnmanagedMap64>(mapId).set(hash, valueId); }
  /** Looks up the 32-bit value associated with `hash` in `mapId`, or `0` if absent. */
  @inline get(mapId: u32, hash: u64): u32 { return changetype<UnmanagedMap64>(mapId).get(hash); }
  /** Releases the memory backing `mapId`. */
  @inline release(mapId: u32): void { changetype<UnmanagedMap64>(mapId).release(); }
}

/**
 * Lexical scope stack and interned string pool API for hierarchical name resolution and FQN construction.
 */
class ScopeAPI {
  /** Underlying lexical scope frame stack. */
  stack: GenericScopeStack;
  /** Interned UTF-8/UTF-16 string pool used for prefix concatenation and symbol IDs. */
  pool: ArenaStringPool;

  /** Allocates and initializes the `ArenaStringPool` and `GenericScopeStack` in linear memory. */
  constructor() {
    let poolPtr = atomicChunkAlloc(offsetof<ArenaStringPool>() as u32);
    let stackPtr = atomicChunkAlloc(offsetof<GenericScopeStack>() as u32);
    this.pool = changetype<ArenaStringPool>(poolPtr);
    this.stack = changetype<GenericScopeStack>(stackPtr);
    this.pool.init();
    this.stack.init(this.pool);
  }

  /** Pushes a new lexical scope frame with component `prefixId` and optional AST `scopeNode`. */
  @inline push(prefixId: u32, scopeNode: u32 = 0): u32 {
    return this.stack.pushFrame(scopeNode, prefixId);
  }

  /** Pops the innermost lexical scope frame. */
  @inline pop(): void {
    this.stack.popFrame();
  }

  /** Returns the interned string ID of the current scope's fully qualified name. */
  @inline currentFqn(): u32 {
    return this.stack.currentFqnStringId();
  }

  /** Returns the interned string ID of the current component prefix. */
  @inline currentPrefix(): u32 {
    return this.stack.currentPrefixStringId();
  }

  /** Resets the scope stack to the root frame. */
  @inline reset(): void {
    this.stack.reset();
  }

  /** Resolves a local identifier string ID against active scope frames from innermost to outermost. */
  @inline resolve(localId: u32): u32 {
    return this.stack.resolveLocal(localId);
  }

  /** Trims leading whitespace from `nodeId`'s source span and interns its text in the string pool. */
  @inline internNode(nodeId: u32): u32 {
    if (nodeId == 0) return 0;
    let offset = lsp_findNodeOffset(globalAstRoot, nodeId, 0);
    if (offset < 0) return 0;
    let len: u32 = getNodeByteLength(nodeId);
    let actualOffset: u32 = offset as u32;
    let buffer: usize = getInputBuffer();

    while (len > 0) {
      let ch: u32 = load<u16>(buffer + ((actualOffset as usize) << 1)) as u32;
      if (ch == 32 || ch == 9 || ch == 10 || ch == 13) {
        actualOffset += 1;
        len -= 1;
      } else {
        break;
      }
    }

    if (len == 0) return 0;
    let srcPtr = buffer + ((actualOffset as usize) << 1);
    return this.pool.internUtf16(srcPtr, len << 1);
  }

  /** Concatenates `prefixId` and `suffixId` with a `.` separator in the string pool. */
  @inline concatPrefix(prefixId: u32, suffixId: u32): u32 {
    return this.pool.concatIds(prefixId, suffixId);
  }

  /** Returns `true` if two interned string IDs are equal. */
  @inline equals(id1: u32, id2: u32): boolean {
    return this.pool.equals(id1, id2);
  }

  /** Returns `true` if string `id` starts with the dotted prefix `prefixId`. */
  @inline hasPrefix(id: u32, prefixId: u32): boolean {
    return this.pool.hasPrefix(id, prefixId);
  }

  /** Extracts and interns the suffix of `id` following `prefixId.` */
  @inline getSuffixAfterPrefix(id: u32, prefixId: u32): u32 {
    return this.pool.getSuffixAfterPrefix(id, prefixId);
  }

  /** Returns `true` if `id` is the built-in `"time"` identifier. */
  @inline isTime(id: u32): boolean {
    return this.pool.isTime(id);
  }

  /** Returns `true` if string `id` contains a `.` qualification separator. */
  @inline hasDot(id: u32): boolean {
    return this.pool.hasDot(id);
  }

  /** Returns the parent prefix string ID before the last `.` in `id`, or `0` if unqualified. */
  @inline getParentPrefix(id: u32): u32 {
    return this.pool.getParentPrefix(id);
  }
}



// --- Typed DB Wrapper for TypeScript IDE Completion ---
/**
 * Unified WebAssembly `CodeGraph` database context exposed to grammar semantic queries, linters, and flatteners.
 * Aggregates AST traversal, Salsa memoization, DAE arena building, BLT structural analysis, and formal verification APIs.
 */
class CodeGraph {
    tensor: TensorAPI;
    hash: HashAPI;
    ast: AstAPI;
    model: ModelAPI;
    set: SetAPI;
    map: MapAPI;
    dae: DaeBuilder;
    blt: BltEngine;
    scope: ScopeAPI;
    env: EnvAPI;
    connectors: ConnectorAPI;
    ssa: SsaAPI;
    octagon: OctagonAPI;
    sat: SatAPI;

    constructor() {
      let daeBuilder = changetype<DaeBuilder>(dae_createBuilder());
      this.dae = daeBuilder;
      this.blt = changetype<BltEngine>(blt_createEngine(changetype<u32>(daeBuilder)));
      this.tensor = new TensorAPI();
      this.hash = new HashAPI();
      this.ast = new AstAPI();
      this.model = new ModelAPI();
      this.set = new SetAPI();
      this.map = new MapAPI();
      this.scope = new ScopeAPI();
      this.env = new EnvAPI();
      this.connectors = new ConnectorAPI(daeBuilder);
      this.ssa = new SsaAPI(daeBuilder);
      this.octagon = new OctagonAPI();
      this.sat = new SatAPI();
    }

    /** Executes or fetches a memoized Salsa query `(queryType, queryArg)`. */
    @inline runQuery(queryType: u32, queryArg: u32): u32 {
        return runQuery(queryType, queryArg);
    }
    
    /** Invokes a host-provided TypeScript query callback across the WASM FFI boundary. */
    @inline runHostQuery(queryId: u32, arg1: u32 = 0, arg2: u32 = 0, arg3: u32 = 0): u32 {
        return host_runHostQuery(queryId, arg1, arg2, arg3);
    }
    /** Emits a compiler lint diagnostic on `targetNode` (rewritten by the DSL compiler macro). */
    @inline diagnostic(targetNode: u32, contextNode: u32 = targetNode): void { /* Handled by TS Macro */ }
}
export const graph = new CodeGraph();

/** Returns the byte length of an interned string in the global `CodeGraph` string pool. */
export function graph_getStringLength(id: u32): u32 {
  return graph.scope.pool.getLength(id);
}

/** Copies the UTF-8 bytes of interned string `id` into `targetBuf` and returns the byte length. */
export function graph_copyString(id: u32, targetBuf: usize): u32 {
  return graph.scope.pool.copyOut(id, targetBuf);
}

/** Interns a UTF-8 string of `len` bytes from `srcPtr` into the global `CodeGraph` string pool. */
export function graph_internString(srcPtr: usize, len: u32): u32 {
  return graph.scope.pool.intern(srcPtr, len);
}

/** Returns the linear memory pointer to the global `CodeGraph` `DaeBuilder` instance. */
export function graph_getDaeBuilder(): u32 {
  return changetype<u32>(graph.dae);
}

/** Returns the linear memory pointer to the global `CodeGraph` `BltEngine` instance. */
export function graph_getBltEngine(): u32 {
  return changetype<u32>(graph.blt);
}

/**
 * Utility to bit-pack an outline flag directly into an aligned node pointer.
 * Since node pointers are 16-byte aligned, the lowest 4 bits are mathematically guaranteed to be 0,
 * making them perfect for stuffing tiny boolean flags.
 */
export function packOutline(nameNode: u32, children: boolean): u32 {
    if (nameNode == 0) return 0;
    // nameNode is a 16-byte aligned arena pointer, so lowest 4 bits are always 0.
    // We pack 'children' flag into the lowest bit (bit 0).
    return nameNode | (children ? 1 : 0);
}


// ----------------------------------------------------------------------------
// Exported Salsa 3.0 Bridge API
// ----------------------------------------------------------------------------

/** Exported C-ABI wrapper to look up an existing `QueryNode` by its 5-tuple key. */
export function query_getNode(queryType: u32, arg1: u32, arg2: u32, arg3: u32, arg4: u32): u32 {
  return getQueryNode2(queryType, arg1, arg2, arg3, arg4);
}

/** Exported C-ABI wrapper to allocate and hash-insert a new `QueryNode`. */
export function query_allocNode(queryType: u32, arg1: u32, arg2: u32, arg3: u32, arg4: u32): u32 {
  return allocQueryNode2(queryType, arg1, arg2, arg3, arg4);
}

/** Exported C-ABI wrapper to invalidate `queryNodePtr` and cascade to its subscribers. */
export function query_invalidate(queryNodePtr: u32): void {
  invalidateNode(queryNodePtr);
}

/** Exported C-ABI wrapper returning the cached 32-bit `value` of `queryNodePtr`. */
export function query_getValue(queryNodePtr: u32): u32 {
  if (queryNodePtr == 0) return 0;
  return changetype<QueryNode>(queryNodePtr).value;
}

/** Exported C-ABI wrapper setting the cached 32-bit `value` of `queryNodePtr`. */
export function query_setValue(queryNodePtr: u32, val: u32): void {
  if (queryNodePtr == 0) return;
  changetype<QueryNode>(queryNodePtr).value = val;
}

/** Exported C-ABI wrapper returning the last computed `revision` of `queryNodePtr`. */
export function query_getRevision(queryNodePtr: u32): u32 {
  if (queryNodePtr == 0) return 0;
  return changetype<QueryNode>(queryNodePtr).revision;
}

/** Exported C-ABI wrapper updating the `revision` of `queryNodePtr`. */
export function query_setRevision(queryNodePtr: u32, rev: u32): void {
  if (queryNodePtr == 0) return;
  changetype<QueryNode>(queryNodePtr).revision = rev;
}

/** Exported C-ABI wrapper returning the lower 32 bits of `queryNodePtr`'s 64-bit Merkle hash. */
export function query_getMerkleLow(queryNodePtr: u32): u32 {
  if (queryNodePtr == 0) return 0;
  return changetype<QueryNode>(queryNodePtr).valueMerkleLow;
}

/** Exported C-ABI wrapper returning the upper 32 bits of `queryNodePtr`'s 64-bit Merkle hash. */
export function query_getMerkleHigh(queryNodePtr: u32): u32 {
  if (queryNodePtr == 0) return 0;
  return changetype<QueryNode>(queryNodePtr).valueMerkleHigh;
}

/** Exported C-ABI wrapper setting the 64-bit Merkle hash `(low, high)` on `queryNodePtr`. */
export function query_setMerkle(queryNodePtr: u32, low: u32, high: u32): void {
  if (queryNodePtr == 0) return;
  let q = changetype<QueryNode>(queryNodePtr);
  q.valueMerkleLow = low;
  q.valueMerkleHigh = high;
}

/** Exported C-ABI wrapper linking `parentPtr` and `targetPtr` with bidirectional dependency/subscriber edges. */
export function query_addDependency(parentPtr: u32, targetPtr: u32): void {
  if (parentPtr == 0 || targetPtr == 0) return;
  addDependencyEdgeIfMissing(parentPtr, targetPtr);
  addSubscriberEdgeIfMissing(targetPtr, parentPtr);
}

/** Exported C-ABI wrapper returning the current `globalRevision`. */
export function query_getGlobalRevision(): u32 {
  return globalRevision;
}

/** Exported C-ABI wrapper incrementing `globalRevision` after an edit or workspace change. */
export function query_incrementRevision(): void {
  incrementGlobalRevision();
}

/** Allocates a new `ConnectorAPI` flattener helper bound to `daePtr` (or the default `graph.dae`). */
export function flattener_create(daePtr: u32): u32 {
  let dae = daePtr != 0 ? changetype<DaeBuilder>(daePtr) : graph.dae;
  return changetype<u32>(new ConnectorAPI(dae));
}

/** Stub entry point for full-class WASM flattening (handled via hybrid/WASM kernel). */
export function flattener_flattenClass(flattenerPtr: u32, classNodePtr: u32): u32 {
  return 0;
}

/** Exported C-ABI wrapper creating a new `ModificationEnvironment` with `parentPtr`. */
export function flattener_createEnv(parentPtr: u32): u32 {
  return graph.env.create(parentPtr);
}

/** Exported C-ABI wrapper binding `keyHash = valExprId` in `envPtr`. */
export function flattener_envBind(envPtr: u32, keyHash: u32, valExprId: u32, isFinal: u32, isEach: u32): void {
  graph.env.bind(envPtr, keyHash, valExprId, isFinal == 1, isEach == 1);
}

/** Exported C-ABI wrapper looking up `keyHash` in `envPtr`. */
export function flattener_envLookup(envPtr: u32, keyHash: u32): u32 {
  return graph.env.lookup(envPtr, keyHash);
}

/** Exported C-ABI wrapper adding a physical connector connection between `p1VarId` and `p2VarId`. */
export function flattener_addConnection(flattenerPtr: u32, p1VarId: u32, p2VarId: u32, isFlow: u32, isBoundary: u32): u32 {
  if (flattenerPtr == 0) return 0;
  let conn = changetype<ConnectorAPI>(flattenerPtr);
  if (isFlow == 1) {
    if (p1VarId < conn.dae.varCount) conn.dae.setVarFlag(p1VarId, FLAG_VAR_FLOW);
    if (p2VarId < conn.dae.varCount) conn.dae.setVarFlag(p2VarId, FLAG_VAR_FLOW);
  }
  return conn.add(p1VarId, p2VarId, isFlow == 1, isBoundary == 1);
}

/** Exported C-ABI wrapper finalizing all connections and emitting Kirchhoff equations. */
export function flattener_finalizeConnections(flattenerPtr: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ConnectorAPI>(flattenerPtr).finalize();
}

/** Exported C-ABI wrapper adding a `stream` connection between two fluid ports. */
export function flattener_addStreamConnection(flattenerPtr: u32, h1VarId: u32, mdot1VarId: u32, h2VarId: u32, mdot2VarId: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ConnectorAPI>(flattenerPtr).addStreamConnection(h1VarId, mdot1VarId, h2VarId, mdot2VarId);
}

/** Exported C-ABI wrapper expanding a virtual member on an expandable connector bus. */
export function flattener_expandConnector(flattenerPtr: u32, busVarId: u32, memberNameHash: u32, varType: u32): u32 {
  if (flattenerPtr == 0) return 0;
  return changetype<ConnectorAPI>(flattenerPtr).expandConnector(busVarId, memberNameHash, varType);
}
