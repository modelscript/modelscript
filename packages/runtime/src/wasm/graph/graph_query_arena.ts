// SPDX-License-Identifier: AGPL-3.0-or-later

/* eslint-disable */
// @ts-nocheck
import { UnmanagedUint32Array } from "../array";
import { UnmanagedMap64, createMap64, UnmanagedMap64To64 } from "../hashmap";

export let t_modelProperties: usize = 0;

export let currentLintNode: u32 = 0;
export let currentLintNodeStart: u32 = 0;
export function setCurrentLintContext(node: u32, nodeStart: u32): void {
  currentLintNode = node;
  currentLintNodeStart = nodeStart;
}

/**
 * Unmanaged 52-byte Salsa 3.0 incremental query cache node stored in the linear `CodeGraph` arena.
 * Tracks the query key `(queryType, arg1..arg4)`, cached result `value`, 64-bit Merkle hash,
 * and intrusive linked lists of upstream dependencies and downstream subscribers.
 */
@unmanaged
export class QueryNode {
  queryType: u32;             // +0
  arg1: u32;                  // +4
  arg2: u32;                  // +8
  arg3: u32;                  // +12
  arg4: u32;                  // +16
  revision: u32;              // +20
  value: u32;                 // +24
  firstDependencyEdge: u32;   // +28
  firstSubscriberEdge: u32;   // +32
  nextHashBucketPtr: u32;     // +36
  valueMerkleLow: u32;        // +40 (Blueprint 1 + 4)
  valueMerkleHigh: u32;       // +44
  verifiedRevision: u32;      // +48
}

/**
 * Unmanaged 8-byte intrusive singly-linked list node representing a directed dependency or subscriber edge between `QueryNode`s.
 */
@unmanaged
export class EdgeNode {
  targetPtr: u32;             // +0
  nextEdgePtr: u32;           // +4
}

/**
 * Unmanaged 12-byte hash bucket entry mapping a 32-bit FNV-1a FQN hash to its AST declaration node pointer.
 */
@unmanaged
export class FqnSymbol {
  hash: u32;                  // +0
  nodeId: u32;                // +4
  next: u32;                  // +8
}

/**
 * Unmanaged 16-byte ephemeral diagnostic record emitted into the 64KB per-parse diagnostic bump arena.
 */
@unmanaged
export class DiagnosticNode {
  startByte: u32;             // +0
  endByte: u32;               // +4
  argPtr: u32;                // +8
  nextDiagPtr: u32;           // +12
}

export let queryArenaOffset: u32 = 0;
export let queryArenaEnd: u32 = 0;
export let queryHashTableOffset: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let fqnHashTableOffset: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let dirtyFilesBitsetOffset: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
const HASH_TABLE_CAPACITY = 4096;
const FQN_HASH_TABLE_CAPACITY = 4096;

export let graphArenaStart: u32 = 0;
export let graphArenaOffset: u32 = 0;
const GRAPH_ARENA_CAPACITY = 1024 * 1024; // 1MB initial CodeGraph arena (falls back to heap.alloc on overflow)

/**
 * Allocates a block of memory from the 16MB CodeGraph linear arena.
 * Ensures 4-byte pointer alignment.
 * @param size Allocation size in bytes.
 */
function allocGraph(size: u32): u32 {
  if (graphArenaStart == 0) {
    graphArenaStart = heap.alloc(GRAPH_ARENA_CAPACITY) as u32;
    graphArenaOffset = graphArenaStart;
  }
  let rem = graphArenaOffset % 4;
  if (rem != 0) graphArenaOffset += (4 - rem);
  if (graphArenaOffset + size > graphArenaStart + GRAPH_ARENA_CAPACITY) {
    return heap.alloc(size) as u32; // Fallback
  }
  let ptr = graphArenaOffset;
  graphArenaOffset += size;
  return ptr;
}

export let diagArenaStart: u32 = 0;
export let diagArenaOffset: u32 = 0;
export let firstDiagnostic: u32 = 0;
export let lastDiagnostic: u32 = 0;
const DIAG_ARENA_CAPACITY = 65536; // 64KB (allows ~4096 simultaneous diagnostics)

/**
 * Initializes the zero-GC memory arenas for the incremental query engine.
 * Allocates hash tables for query keys, FQN symbols, and the dirty file bitset.
 */
export function initQueryArena(): void {
  // Allocate hash table once
  if (changetype<usize>(queryHashTableOffset) == 0) {
    queryHashTableOffset = changetype<UnmanagedUint32Array>(heap.alloc(HASH_TABLE_CAPACITY * 4));
  }
  
  // Allocate FQN hash table once
  if (changetype<usize>(fqnHashTableOffset) == 0) {
    fqnHashTableOffset = changetype<UnmanagedUint32Array>(heap.alloc(FQN_HASH_TABLE_CAPACITY * 4));
  }
  
  // Allocate 128-byte dirty files bitset (for up to 1024 file IDs) once
  if (changetype<usize>(dirtyFilesBitsetOffset) == 0) {
    dirtyFilesBitsetOffset = changetype<UnmanagedUint32Array>(heap.alloc(128));
  }

  // Allocate activeQueryStack (1024 u32 entries) once
  if (changetype<usize>(activeQueryStack) == 0) {
    activeQueryStack = changetype<UnmanagedUint32Array>(heap.alloc(1024 * 4));
  }
  
  resetQueryArena();
}

/**
 * Resets the query engine state by zeroing out the hash tables and dirty file bitsets.
 * Existing query nodes remain in linear memory but become unreachable until re-evaluated.
 */
export function resetQueryArena(): void {
  if (changetype<usize>(queryHashTableOffset) != 0) {
      memory.fill(changetype<usize>(queryHashTableOffset), 0, HASH_TABLE_CAPACITY * 4);
  }
  if (changetype<usize>(fqnHashTableOffset) != 0) {
      memory.fill(changetype<usize>(fqnHashTableOffset), 0, FQN_HASH_TABLE_CAPACITY * 4);
  }
  if (changetype<usize>(dirtyFilesBitsetOffset) != 0) {
      memory.fill(changetype<usize>(dirtyFilesBitsetOffset), 0, 128);
  }
  if (graphArenaStart != 0) {
      graphArenaOffset = graphArenaStart;
  }
  if (t_modelProperties != 0) {
      changetype<UnmanagedMap64To64>(t_modelProperties).init();
  }
  if (changetype<usize>(t_negativeDeps) != 0) {
      t_negativeDeps.init();
  }
  scopedImportHead = 0;
  activeQueryDepth = 0;
}

/**
 * Clears the diagnostic linked list and resets the bump allocator.
 * Must be called before each incremental parse to prevent memory leaks from old squiggles.
 */
export function clearDiagnostics(): void {
  firstDiagnostic = 0;
  lastDiagnostic = 0;
  if (diagArenaStart != 0) {
    diagArenaOffset = diagArenaStart;
  }
}

/**
 * Clears the 1024-bit dirty file bitset.
 * Called at the start of a new parse phase before any queries mark themselves as dirty.
 */
export function clearDirtyFilesBitset(): void {
  if (changetype<usize>(dirtyFilesBitsetOffset) == 0) return;
  for (let i = 0; i < 32; i++) {
    dirtyFilesBitsetOffset[i] = 0;
  }
}

/**
 * Allocates a new 16-byte diagnostic node from the dedicated 64KB bump arena.
 * Diagnostics form a linked list and are strictly ephemeral per-parse.
 * @param startByte Absolute start byte offset.
 * @param endByte Absolute end byte offset.
 * @param argPtr Pointer to supplemental argument string/data.
 * @param nextPtr Pointer to the next diagnostic in the chain.
 * @returns The pointer to the new diagnostic node.
 */
export function allocDiagnostic(startByte: u32, endByte: u32, argPtr: u32, nextPtr: u32): u32 {
  if (diagArenaStart == 0) {
    diagArenaStart = heap.alloc(DIAG_ARENA_CAPACITY) as u32;
    diagArenaOffset = diagArenaStart;
  }
  // Drop diagnostic if we overflow the 64KB limit
  if (diagArenaOffset + 16 > diagArenaStart + DIAG_ARENA_CAPACITY) {
    return 0; 
  }
  
  let ptr = diagArenaOffset;
  diagArenaOffset += 16;
  
  let node = changetype<DiagnosticNode>(ptr);
  node.startByte = startByte;
  node.endByte = endByte;
  node.argPtr = argPtr;
  node.nextDiagPtr = nextPtr;
  
  // Link globally
  if (firstDiagnostic == 0) {
    firstDiagnostic = ptr;
  } else {
    changetype<DiagnosticNode>(lastDiagnostic).nextDiagPtr = ptr;
  }
  lastDiagnostic = ptr;
  
  return ptr;
}

/**
 * Allocates an 8-byte edge node to link query dependencies.
 * @param targetPtr Pointer to the target query node.
 * @param nextPtr Pointer to the next edge in the linked list.
 */
export function allocEdge(targetPtr: u32, nextPtr: u32): u32 {
  let ptr = allocGraph(8);
  let edge = changetype<EdgeNode>(ptr);
  edge.targetPtr = targetPtr;
  edge.nextEdgePtr = nextPtr;
  return ptr;
}

/**
 * Exports a Fully Qualified Name (FQN) to the global symbol table.
 * Uses linear open-addressing hash chains to store symbols incrementally.
 * @param fqnHash The 32-bit FNV-1a hash of the FQN.
 * @param nodeId The target node pointer in the AST.
 */
export function exportSymbol(fqnHash: u32, nodeId: u32): void {
  let idx = fqnHash & (FQN_HASH_TABLE_CAPACITY - 1);
  let ptr = allocGraph(12);
  let sym = changetype<FqnSymbol>(ptr);
  sym.hash = fqnHash;
  sym.nodeId = nodeId;
  sym.next = fqnHashTableOffset[idx];
  fqnHashTableOffset[idx] = ptr;
}

/**
 * Resolves an FQN hash back to its AST node pointer.
 * @param fqnHash The hash to look up.
 * @returns The target node pointer, or 0 if unresolved.
 */
export function resolveFqnSymbol(fqnHash: u32): u32 {
  let idx = fqnHash & (FQN_HASH_TABLE_CAPACITY - 1);
  let ptr = fqnHashTableOffset[idx];
  while (ptr != 0) {
     let sym = changetype<FqnSymbol>(ptr);
     if (sym.hash == fqnHash) return sym.nodeId;
     ptr = sym.next;
  }
  return 0;
}

/**
 * Unmanaged 16-byte record tracking a lexical import clause and its visibility within an AST scope.
 */
@unmanaged
export class ScopedImport {
  scopeId: u32;
  moduleHash: u32;
  next: u32;
  visibility: u8;
}

export let scopedImportHead: u32 = 0;

/**
 * Registers a scoped module import during query evaluation.
 * @param scopeId The node pointer of the enclosing scope.
 * @param moduleHash The hash of the target module being imported.
 * @param visibility Optional visibility modifier (0 = public, 1 = private).
 */
export function registerScopedImport(scopeId: u32, moduleHash: u32, visibility: u8 = 0): void {
  let ptr = allocGraph(16);
  let imp = changetype<ScopedImport>(ptr);
  imp.scopeId = scopeId;
  imp.moduleHash = moduleHash;
  imp.next = scopedImportHead;
  imp.visibility = visibility;
  scopedImportHead = ptr;
}

/**
 * Combines a query type and three arbitrary 32-bit arguments into a single 32-bit hash.
 * Utilizes the FNV-1a algorithm for rapid, collision-resistant distribution.
 */
function combineQueryKey(queryType: u32, arg1: u32, arg2: u32, arg3: u32, arg4: u32 = 0): u32 {
   let h: u32 = 0x811c9dc5;
   h ^= queryType;
   h = (h * 0x01000193) >>> 0;
   h ^= arg1;
   h = (h * 0x01000193) >>> 0;
   h ^= arg2;
   h = (h * 0x01000193) >>> 0;
   h ^= arg3;
   h = (h * 0x01000193) >>> 0;
   h ^= arg4;
   h = (h * 0x01000193) >>> 0;
   return h & (HASH_TABLE_CAPACITY - 1);
}

/**
 * Looks up an existing query node in the incremental database.
 * If found, it indicates that the query has been evaluated previously.
 * @returns The query node pointer, or 0 if not found.
 */
export function getQueryNode2(queryType: u32, arg1: u32, arg2: u32, arg3: u32, arg4: u32 = 0): u32 {
   let idx = combineQueryKey(queryType, arg1, arg2, arg3, arg4);
   let ptr = queryHashTableOffset[idx];
   while (ptr != 0) {
      let node = changetype<QueryNode>(ptr);
      if (node.queryType == queryType && 
          node.arg1 == arg1 && 
          node.arg2 == arg2 && 
          node.arg3 == arg3 &&
          node.arg4 == arg4) return ptr;
      ptr = node.nextHashBucketPtr;
   }
   return 0;
}

/**
 * Allocates a new 56-byte query node from linear memory and inserts it into the
 * open-addressing hash table. This node tracks execution state, cached value,
 * 64-bit Merkle result hashes, and dependency edges for Salsa 3.0.
 */
export function allocQueryNode2(queryType: u32, arg1: u32, arg2: u32, arg3: u32, arg4: u32): u32 {
  let ptr = allocGraph(56);
  let node = changetype<QueryNode>(ptr);
  node.queryType = queryType;
  node.arg1 = arg1;
  node.arg2 = arg2;
  node.arg3 = arg3;
  node.arg4 = arg4;
  node.revision = 0;
  node.value = 0;
  node.firstDependencyEdge = 0;
  node.firstSubscriberEdge = 0;
  node.valueMerkleLow = 0;
  node.valueMerkleHigh = 0;
  node.verifiedRevision = 0;
  
  let idx = combineQueryKey(queryType, arg1, arg2, arg3, arg4);
  node.nextHashBucketPtr = queryHashTableOffset[idx];
  queryHashTableOffset[idx] = ptr;
  
  return ptr;
}

export let globalRevision: u32 = 1;

export let t_negativeDeps: UnmanagedMap64 = changetype<UnmanagedMap64>(0);

/**
 * Lazily initializes the global 64-bit map tracking negative symbol dependencies for Salsa invalidation.
 */
export function ensureNegativeDeps(): void {
  if (changetype<usize>(t_negativeDeps) == 0) {
    t_negativeDeps = changetype<UnmanagedMap64>(createMap64());
  }
}

/**
 * Registers a negative dependency: records that a query failed because `nameHash` was missing.
 * @param queryPtr The query node pointer that depended on nameHash.
 * @param nameHash The missing symbol's name hash.
 */
export function salsa_registerNegativeDependency(queryPtr: u32, nameHash: u32): void {
  if (queryPtr == 0 || nameHash == 0) return;
  ensureNegativeDeps();
  let headEdge = t_negativeDeps.get(nameHash as u64) as u32;
  let newEdge = allocEdge(queryPtr, headEdge);
  t_negativeDeps.set(nameHash as u64, newEdge);
}

/**
 * Automatically invalidates all queries waiting for `nameHash` when that symbol is registered.
 * @param nameHash The newly introduced symbol name hash.
 * @returns Total queries invalidated.
 */
export function salsa_invalidateNegativeDependencies(nameHash: u32): u32 {
  if (nameHash == 0 || changetype<usize>(t_negativeDeps) == 0) return 0;
  let headEdge = t_negativeDeps.get(nameHash as u64) as u32;
  if (headEdge == 0) return 0;

  let count: u32 = 0;
  let curr = headEdge;
  while (curr != 0) {
    let edge = changetype<EdgeNode>(curr);
    if (edge.targetPtr != 0) {
      invalidateNode(edge.targetPtr);
      count++;
    }
    curr = edge.nextEdgePtr;
  }
  // Clear the negative dependency bucket
  t_negativeDeps.set(nameHash as u64, 0);
  return count;
}

/**
 * Merkle-Based O(1) Value Backdating (Blueprint 4).
 * Checks if the newly computed query result matches the previous 64-bit Merkle hash.
 * If matched, backdates the query revision without triggering downstream subscriber invalidation!
 * @param nodePtr The query node pointer.
 * @param newMerkleLow Lower 32-bits of result Merkle hash.
 * @param newMerkleHigh Upper 32-bits of result Merkle hash.
 * @returns True if value was identical (backdated), False if value changed.
 */
export function salsa_backdateQuery(nodePtr: u32, newMerkleLow: u32, newMerkleHigh: u32): boolean {
  if (nodePtr == 0) return false;
  let node = changetype<QueryNode>(nodePtr);

  if ((newMerkleLow != 0 || newMerkleHigh != 0) &&
      node.valueMerkleLow == newMerkleLow &&
      node.valueMerkleHigh == newMerkleHigh) {
    // Merkle match: value is semantically unchanged!
    // Preserve node.revision (changed_at) so downstream subscribers can early-cutoff.
    node.verifiedRevision = globalRevision;
    return true; // Successfully backdated!
  }

  // Value changed: update Merkle hash
  node.valueMerkleLow = newMerkleLow;
  node.valueMerkleHigh = newMerkleHigh;
  node.revision = globalRevision;
  node.verifiedRevision = globalRevision;
  return false;
}

/**
 * Invalidates a query node by resetting its revision to 0 (dirty state).
 * This will recursively cascade to all subscriber edges, dirtying any queries
 * that depended on this value. If it's a PARSE query, it sets the dirty bitset.
 * @param nodePtr The query node pointer to invalidate.
 */
export function invalidateNode(nodePtr: u32): void {
  if (nodePtr == 0) return;
  
  let node = changetype<QueryNode>(nodePtr);
  if (node.revision == 0) return; // 0 means already dirty/invalidated
  
  node.revision = 0; // Mark as dirty
  
  // A PARSE query (queryType == 0) affects the dirty file bitset
  if (node.queryType == 0 && changetype<usize>(dirtyFilesBitsetOffset) != 0) {
      let fileId = node.arg1;
      if (fileId < 1024) {
          let wordIdx = fileId >> 5;
          let bitIdx = fileId & 31;
          let current = dirtyFilesBitsetOffset[wordIdx];
          dirtyFilesBitsetOffset[wordIdx] = current | (1 << bitIdx);
      }
  }

  let edgePtr = node.firstSubscriberEdge;
  while (edgePtr != 0) {
     let edge = changetype<EdgeNode>(edgePtr);
     invalidateNode(edge.targetPtr);
     edgePtr = edge.nextEdgePtr;
  }
}

/**
 * Increments the global database revision counter.
 */
export function incrementGlobalRevision(): void {
  globalRevision++;
}

// 1024 stack depth max
export let activeQueryStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let activeQueryDepth: i32 = 0;

/**
 * Ensures a directed dependency edge is established from parent to target.
 * Walks the edge list to prevent duplicate edge allocations.
 * @param parentPtr Parent query node pointer.
 * @param targetPtr Target dependency query node pointer.
 */
export function addDependencyEdgeIfMissing(parentPtr: u32, targetPtr: u32): void {
    let parent = changetype<QueryNode>(parentPtr);
    let curr = parent.firstDependencyEdge;
    while (curr != 0) {
        let edge = changetype<EdgeNode>(curr);
        if (edge.targetPtr == targetPtr) return;
        curr = edge.nextEdgePtr;
    }
    parent.firstDependencyEdge = allocEdge(targetPtr, parent.firstDependencyEdge);
}

/**
 * Ensures a subscriber edge is established from child to parent.
 * Walks the edge list to prevent duplicate edge allocations.
 * @param childPtr Child query node pointer.
 * @param parentPtr Subscriber parent query node pointer.
 */
export function addSubscriberEdgeIfMissing(childPtr: u32, parentPtr: u32): void {
    let child = changetype<QueryNode>(childPtr);
    let curr = child.firstSubscriberEdge;
    while (curr != 0) {
        let edge = changetype<EdgeNode>(curr);
        if (edge.targetPtr == parentPtr) return;
        curr = edge.nextEdgePtr;
    }
    child.firstSubscriberEdge = allocEdge(parentPtr, child.firstSubscriberEdge);
}
