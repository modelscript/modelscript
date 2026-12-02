// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — WebAssembly Linear-Memory Digital EDA AIG Synthesis Kernel.
 *
 * Implements a handle-table-managed flat linear-memory And-Inverter Graph (AIG)
 * arena for logic synthesis:
 *   - Node kinds: `0` = const0, `1` = pi, `2` = and
 *   - Node `0` is always const0 (`AIG_FALSE = 0`, `AIG_TRUE = 1`)
 *   - Open-addressing `u64 -> i32` structural hash table keyed by
 *     `((<u64>(<u32>lo)) << 32) | <u64>(<u32>hi)` with power-of-2 capacity
 *     and 0.7 load-factor rehashing
 *   - Iterative post-order DFS combinational sweeping and depth levelization
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { nextPow2Bounded } from "../../../../wasm-core/assembly/ds/hash";

export const AIG_KIND_CONST0: i32 = 0;
export const AIG_KIND_PI: i32 = 1;
export const AIG_KIND_AND: i32 = 2;

@unmanaged
class EdaAigArena {
  count: i32;
  cap: i32;
  hashCap: i32;
  hashCount: i32;
  kindPtr: usize;
  leftPtr: usize;
  rightPtr: usize;
  hashKeysPtr: usize;
  hashValsPtr: usize;
}

// 1-based handle table in linear memory (index 0 reserved as invalid/null)
let g_handleTablePtr: usize = 0;
let g_handleTableCap: i32 = 0;
let g_nextHandle: i32 = 1;

// Free-handle stack in linear memory for O(1) handle recycling
let g_freeHandlesPtr: usize = 0;
let g_freeHandlesLen: i32 = 0;
let g_freeHandlesCap: i32 = 0;

@inline
function getArenaPtr(handle: i32): usize {
  if (handle <= 0 || handle >= g_nextHandle || g_handleTablePtr == 0) return 0;
  return load<usize>(g_handleTablePtr + ((handle as usize) * sizeof<usize>()));
}

@inline
function hashKey64(key: u64): u64 {
  let h = key ^ (key >> 33);
  h *= 0xff51afd7ed558ccd;
  h ^= h >> 33;
  h *= 0xc4ceb9fe1a85ec53;
  h ^= h >> 33;
  return h;
}

@inline
function nextPow2(v: i32): i32 {
  return nextPow2Bounded(v, 32, 0x20000000);
}

function allocHandleSlot(): i32 {
  if (g_freeHandlesLen > 0) {
    g_freeHandlesLen--;
    return load<i32>(g_freeHandlesPtr + ((g_freeHandlesLen as usize) << 2));
  }

  const handle = g_nextHandle;
  if (handle >= g_handleTableCap) {
    const newCap = g_handleTableCap == 0 ? 64 : g_handleTableCap * 2;
    const newPtr = atomicChunkAlloc(((newCap as usize) * sizeof<usize>()) as u32) as usize;
    if (newPtr == 0) return 0;
    if (g_handleTablePtr != 0) {
      memory.copy(newPtr, g_handleTablePtr, (g_handleTableCap as usize) * sizeof<usize>());
      atomicChunkFree(g_handleTablePtr);
    }
    g_handleTablePtr = newPtr;
    g_handleTableCap = newCap;
  }
  g_nextHandle = handle + 1;
  return handle;
}

function pushFreeHandle(handle: i32): void {
  if (g_freeHandlesLen >= g_freeHandlesCap) {
    const newCap = g_freeHandlesCap == 0 ? 64 : g_freeHandlesCap * 2;
    const newPtr = atomicChunkAlloc(((newCap as usize) << 2) as u32) as usize;
    if (newPtr == 0) return;
    if (g_freeHandlesPtr != 0) {
      memory.copy(newPtr, g_freeHandlesPtr, (g_freeHandlesCap as usize) << 2);
      atomicChunkFree(g_freeHandlesPtr);
    }
    g_freeHandlesPtr = newPtr;
    g_freeHandlesCap = newCap;
  }
  store<i32>(g_freeHandlesPtr + ((g_freeHandlesLen as usize) << 2), handle);
  g_freeHandlesLen++;
}

function growNodeCapacity(arena: EdaAigArena): bool {
  const oldCap = arena.cap;
  const newCap = oldCap * 2;
  const newKind = atomicChunkAlloc(newCap as u32) as usize;
  const newLeft = atomicChunkAlloc(((newCap as usize) << 2) as u32) as usize;
  const newRight = atomicChunkAlloc(((newCap as usize) << 2) as u32) as usize;
  if (newKind == 0 || newLeft == 0 || newRight == 0) {
    if (newKind != 0) atomicChunkFree(newKind);
    if (newLeft != 0) atomicChunkFree(newLeft);
    if (newRight != 0) atomicChunkFree(newRight);
    return false;
  }

  memory.copy(newKind, arena.kindPtr, oldCap as usize);
  memory.copy(newLeft, arena.leftPtr, (oldCap as usize) << 2);
  memory.copy(newRight, arena.rightPtr, (oldCap as usize) << 2);

  atomicChunkFree(arena.kindPtr);
  atomicChunkFree(arena.leftPtr);
  atomicChunkFree(arena.rightPtr);

  arena.kindPtr = newKind;
  arena.leftPtr = newLeft;
  arena.rightPtr = newRight;
  arena.cap = newCap;
  return true;
}

function rehashTable(arena: EdaAigArena): bool {
  const oldCap = arena.hashCap;
  const newCap = oldCap * 2;
  const newKeys = atomicChunkAlloc(((newCap as usize) << 3) as u32) as usize;
  const newVals = atomicChunkAlloc(((newCap as usize) << 2) as u32) as usize;
  if (newKeys == 0 || newVals == 0) {
    if (newKeys != 0) atomicChunkFree(newKeys);
    if (newVals != 0) atomicChunkFree(newVals);
    return false;
  }

  const oldKeys = arena.hashKeysPtr;
  const oldVals = arena.hashValsPtr;
  const mask: usize = (newCap - 1) as usize;

  for (let i: i32 = 0; i < oldCap; i++) {
    const val = load<i32>(oldVals + ((i as usize) << 2));
    if (val != 0) {
      const key = load<u64>(oldKeys + ((i as usize) << 3));
      let slot: usize = (hashKey64(key) as usize) & mask;
      while (load<i32>(newVals + (slot << 2)) != 0) {
        slot = (slot + 1) & mask;
      }
      store<u64>(newKeys + (slot << 3), key);
      store<i32>(newVals + (slot << 2), val);
    }
  }

  atomicChunkFree(oldKeys);
  atomicChunkFree(oldVals);
  arena.hashKeysPtr = newKeys;
  arena.hashValsPtr = newVals;
  arena.hashCap = newCap;
  return true;
}

/**
 * Allocates a new AIG arena in linear memory and initializes node 0 as const0.
 * Returns a handle `>= 1`, or `0` on allocation failure.
 */
export function eda_aig_create(initialCap: i32): i32 {
  const cap = initialCap < 16 ? 16 : initialCap;
  const hashCap = nextPow2(cap * 2);

  const arenaPtr = atomicChunkAlloc(offsetof<EdaAigArena>() as u32) as usize;
  if (arenaPtr == 0) return 0;

  const kindPtr = atomicChunkAlloc(cap as u32) as usize;
  const leftPtr = atomicChunkAlloc(((cap as usize) << 2) as u32) as usize;
  const rightPtr = atomicChunkAlloc(((cap as usize) << 2) as u32) as usize;
  const hashKeysPtr = atomicChunkAlloc(((hashCap as usize) << 3) as u32) as usize;
  const hashValsPtr = atomicChunkAlloc(((hashCap as usize) << 2) as u32) as usize;

  if (kindPtr == 0 || leftPtr == 0 || rightPtr == 0 || hashKeysPtr == 0 || hashValsPtr == 0) {
    if (kindPtr != 0) atomicChunkFree(kindPtr);
    if (leftPtr != 0) atomicChunkFree(leftPtr);
    if (rightPtr != 0) atomicChunkFree(rightPtr);
    if (hashKeysPtr != 0) atomicChunkFree(hashKeysPtr);
    if (hashValsPtr != 0) atomicChunkFree(hashValsPtr);
    atomicChunkFree(arenaPtr);
    return 0;
  }

  const handle = allocHandleSlot();
  if (handle <= 0) {
    atomicChunkFree(kindPtr);
    atomicChunkFree(leftPtr);
    atomicChunkFree(rightPtr);
    atomicChunkFree(hashKeysPtr);
    atomicChunkFree(hashValsPtr);
    atomicChunkFree(arenaPtr);
    return 0;
  }

  const arena = changetype<EdaAigArena>(arenaPtr);
  arena.count = 1;
  arena.cap = cap;
  arena.hashCap = hashCap;
  arena.hashCount = 0;
  arena.kindPtr = kindPtr;
  arena.leftPtr = leftPtr;
  arena.rightPtr = rightPtr;
  arena.hashKeysPtr = hashKeysPtr;
  arena.hashValsPtr = hashValsPtr;

  // Node 0 is always const0 (AIG_FALSE = 0, AIG_TRUE = 1)
  store<u8>(kindPtr, AIG_KIND_CONST0 as u8);
  store<i32>(leftPtr, 0);
  store<i32>(rightPtr, 0);

  store<usize>(g_handleTablePtr + ((handle as usize) * sizeof<usize>()), arenaPtr);
  return handle;
}

/**
 * Destroys an AIG arena handle and frees all associated linear-memory buffers.
 */
export function eda_aig_destroy(handle: i32): void {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return;

  const arena = changetype<EdaAigArena>(arenaPtr);
  if (arena.kindPtr != 0) atomicChunkFree(arena.kindPtr);
  if (arena.leftPtr != 0) atomicChunkFree(arena.leftPtr);
  if (arena.rightPtr != 0) atomicChunkFree(arena.rightPtr);
  if (arena.hashKeysPtr != 0) atomicChunkFree(arena.hashKeysPtr);
  if (arena.hashValsPtr != 0) atomicChunkFree(arena.hashValsPtr);
  atomicChunkFree(arenaPtr);

  store<usize>(g_handleTablePtr + ((handle as usize) * sizeof<usize>()), 0);
  pushFreeHandle(handle);
}

/**
 * Appends a primary input (PI) node to the AIG arena and returns its positive literal `id << 1`.
 */
export function eda_aig_add_pi(handle: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return 0;
  const arena = changetype<EdaAigArena>(arenaPtr);

  if (arena.count >= arena.cap) {
    if (!growNodeCapacity(arena)) return 0;
  }

  const id = arena.count;
  store<u8>(arena.kindPtr + (id as usize), AIG_KIND_PI as u8);
  store<i32>(arena.leftPtr + ((id as usize) << 2), 0);
  store<i32>(arena.rightPtr + ((id as usize) << 2), 0);
  arena.count = id + 1;

  return id << 1;
}

/**
 * Internal recursive 2-level structurally-hashed AND insertion on an `EdaAigArena`.
 */
function edaAigAndArena(arena: EdaAigArena, a: i32, b: i32): i32 {
  if (a == 0 || b == 0) return 0;
  if (a == 1) return b;
  if (b == 1) return a;
  if (a == b) return a;
  if (a == (b ^ 1)) return 0;

  const aId = ((a as u32) >>> 1) as i32;
  const aInv = a & 1;
  const bId = ((b as u32) >>> 1) as i32;
  const bInv = b & 1;

  const kindPtr = arena.kindPtr;
  const leftPtr = arena.leftPtr;
  const rightPtr = arena.rightPtr;
  const aKind = (aId > 0 && aId < arena.count) ? (load<u8>(kindPtr + (aId as usize)) as i32) : -1;
  const bKind = (bId > 0 && bId < arena.count) ? (load<u8>(kindPtr + (bId as usize)) as i32) : -1;
  const a0 = aKind == AIG_KIND_AND ? load<i32>(leftPtr + ((aId as usize) << 2)) : 0;
  const a1 = aKind == AIG_KIND_AND ? load<i32>(rightPtr + ((aId as usize) << 2)) : 0;
  const b0 = bKind == AIG_KIND_AND ? load<i32>(leftPtr + ((bId as usize) << 2)) : 0;
  const b1 = bKind == AIG_KIND_AND ? load<i32>(rightPtr + ((bId as usize) << 2)) : 0;

  // Brummayer-Biere 2-level AIG canonization
  if (aInv == 0 && aKind == AIG_KIND_AND) {
    if (b == a0 || b == a1) return a;
    if (b == (a0 ^ 1) || b == (a1 ^ 1)) return 0;
  }
  if (bInv == 0 && bKind == AIG_KIND_AND) {
    if (a == b0 || a == b1) return b;
    if (a == (b0 ^ 1) || a == (b1 ^ 1)) return 0;
  }
  if (aInv == 0 && bInv == 0 && aKind == AIG_KIND_AND && bKind == AIG_KIND_AND) {
    if (a0 == (b0 ^ 1) || a0 == (b1 ^ 1) || a1 == (b0 ^ 1) || a1 == (b1 ^ 1)) return 0;
    if (a0 == b0) return edaAigAndArena(arena, a0, edaAigAndArena(arena, a1, b1));
    if (a0 == b1) return edaAigAndArena(arena, a0, edaAigAndArena(arena, a1, b0));
    if (a1 == b0) return edaAigAndArena(arena, a1, edaAigAndArena(arena, a0, b1));
    if (a1 == b1) return edaAigAndArena(arena, a1, edaAigAndArena(arena, a0, b0));
  }
  // Subsumption: x & ~(x & y) -> x & ~y
  if (bInv == 1 && bKind == AIG_KIND_AND) {
    if (a == b0) return edaAigAndArena(arena, a, b1 ^ 1);
    if (a == b1) return edaAigAndArena(arena, a, b0 ^ 1);
  }
  if (aInv == 1 && aKind == AIG_KIND_AND) {
    if (b == a0) return edaAigAndArena(arena, b, a1 ^ 1);
    if (b == a1) return edaAigAndArena(arena, b, a0 ^ 1);
  }
  // Resolution: ~(x & y) & ~(x & ~y) -> ~x
  if (aInv == 1 && bInv == 1 && aKind == AIG_KIND_AND && bKind == AIG_KIND_AND) {
    if ((a0 == b0 && a1 == (b1 ^ 1)) || (a0 == b1 && a1 == (b0 ^ 1))) return a0 ^ 1;
    if ((a1 == b0 && a0 == (b1 ^ 1)) || (a1 == b1 && a0 == (b0 ^ 1))) return a1 ^ 1;
  }

  const lo: i32 = a < b ? a : b;
  const hi: i32 = a < b ? b : a;
  const key: u64 = ((<u64>(<u32>lo)) << 32) | (<u64>(<u32>hi));

  let hashCap = arena.hashCap;
  let mask: usize = (hashCap - 1) as usize;
  let hashKeysPtr = arena.hashKeysPtr;
  let hashValsPtr = arena.hashValsPtr;
  let slot: usize = (hashKey64(key) as usize) & mask;

  while (true) {
    const existing = load<i32>(hashValsPtr + (slot << 2));
    if (existing == 0) break;
    if (load<u64>(hashKeysPtr + (slot << 3)) == key) {
      return existing;
    }
    slot = (slot + 1) & mask;
  }

  if (arena.count >= arena.cap) {
    if (!growNodeCapacity(arena)) return 0;
  }
  if ((arena.hashCount + 1) * 10 >= hashCap * 7) {
    if (!rehashTable(arena)) return 0;
    hashCap = arena.hashCap;
    mask = (hashCap - 1) as usize;
    hashKeysPtr = arena.hashKeysPtr;
    hashValsPtr = arena.hashValsPtr;
    slot = (hashKey64(key) as usize) & mask;
    while (load<i32>(hashValsPtr + (slot << 2)) != 0) {
      slot = (slot + 1) & mask;
    }
  }

  const id = arena.count;
  store<u8>(arena.kindPtr + (id as usize), AIG_KIND_AND as u8);
  store<i32>(arena.leftPtr + ((id as usize) << 2), lo);
  store<i32>(arena.rightPtr + ((id as usize) << 2), hi);
  arena.count = id + 1;

  const lit = id << 1;
  store<u64>(hashKeysPtr + (slot << 3), key);
  store<i32>(hashValsPtr + (slot << 2), lit);
  arena.hashCount = arena.hashCount + 1;
  return lit;
}

/**
 * Structurally hashes and returns the canonical AND literal for `(a & b)`.
 */
export function eda_aig_and(handle: i32, a: i32, b: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return 0;
  return edaAigAndArena(changetype<EdaAigArena>(arenaPtr), a, b);
}

export function eda_aig_node_count(handle: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return 0;
  return changetype<EdaAigArena>(arenaPtr).count;
}

export function eda_aig_get_left(handle: i32, id: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return 0;
  const arena = changetype<EdaAigArena>(arenaPtr);
  if (id < 0 || id >= arena.count) return 0;
  return load<i32>(arena.leftPtr + ((id as usize) << 2));
}

export function eda_aig_get_right(handle: i32, id: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return 0;
  const arena = changetype<EdaAigArena>(arenaPtr);
  if (id < 0 || id >= arena.count) return 0;
  return load<i32>(arena.rightPtr + ((id as usize) << 2));
}

export function eda_aig_get_kind(handle: i32, id: i32): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return -1;
  const arena = changetype<EdaAigArena>(arenaPtr);
  if (id < 0 || id >= arena.count) return -1;
  return load<u8>(arena.kindPtr + (id as usize)) as i32;
}

/**
 * Performs an iterative post-order DFS sweep and depth levelization from
 * `rootsPtr[0..numRoots-1]` (ignoring out-of-range node IDs and const0 id=0).
 *
 * Writes:
 *   - `outLiveMaskPtr[id] = 1` for every reachable non-const0 node (0 otherwise)
 *   - `outDepthPtr[id] = depth` (`depth(const0) = 0`, `depth(PI) = 0`,
 *     `depth(AND) = 1 + max(depth(leftNode), depth(rightNode))`)
 *   - `outTopoOrderPtr[0..liveCount-1]` in topological post-order (children before parents)
 *
 * Returns the reachable non-const0 node count, or `-1` on invalid handle/allocation error.
 */
export function eda_aig_sweep_and_levelize(
  handle: i32,
  rootsPtr: usize,
  numRoots: i32,
  outLiveMaskPtr: usize,
  outDepthPtr: usize,
  outTopoOrderPtr: usize,
): i32 {
  const arenaPtr = getArenaPtr(handle);
  if (arenaPtr == 0) return -1;
  const arena = changetype<EdaAigArena>(arenaPtr);
  const nodeCount = arena.count;
  if (nodeCount <= 0) return 0;

  if (outLiveMaskPtr != 0) {
    memory.fill(outLiveMaskPtr, 0, nodeCount as usize);
  }
  if (outDepthPtr != 0) {
    memory.fill(outDepthPtr, 0, (nodeCount as usize) << 2);
  }

  if (rootsPtr == 0 || numRoots <= 0) {
    return 0;
  }

  const statePtr = atomicChunkAlloc(nodeCount as u32) as usize;
  const ownDepth = outDepthPtr == 0;
  const depthBufPtr = ownDepth ? (atomicChunkAlloc(((nodeCount as usize) << 2) as u32) as usize) : outDepthPtr;
  const stackCap = (nodeCount * 2) + 4;
  const stackIdPtr = atomicChunkAlloc(((stackCap as usize) << 2) as u32) as usize;
  const stackStagePtr = atomicChunkAlloc(stackCap as u32) as usize;

  if (statePtr == 0 || depthBufPtr == 0 || stackIdPtr == 0 || stackStagePtr == 0) {
    if (statePtr != 0) atomicChunkFree(statePtr);
    if (ownDepth && depthBufPtr != 0) atomicChunkFree(depthBufPtr);
    if (stackIdPtr != 0) atomicChunkFree(stackIdPtr);
    if (stackStagePtr != 0) atomicChunkFree(stackStagePtr);
    return -1;
  }

  const kindPtr = arena.kindPtr;
  const leftPtr = arena.leftPtr;
  const rightPtr = arena.rightPtr;
  let topoCount: i32 = 0;

  for (let r: i32 = 0; r < numRoots; r++) {
    const rootId = load<i32>(rootsPtr + ((r as usize) << 2));
    if (rootId <= 0 || rootId >= nodeCount) continue;
    if (load<u8>(statePtr + (rootId as usize)) != 0) continue;

    store<i32>(stackIdPtr, rootId);
    store<u8>(stackStagePtr, 0);
    let stackTop: i32 = 1;

    while (stackTop > 0) {
      const topIdx = stackTop - 1;
      const id = load<i32>(stackIdPtr + ((topIdx as usize) << 2));
      const stage = load<u8>(stackStagePtr + (topIdx as usize));

      if (stage == 0) {
        if (load<u8>(statePtr + (id as usize)) != 0) {
          stackTop--;
          continue;
        }
        store<u8>(statePtr + (id as usize), 1);
        store<u8>(stackStagePtr + (topIdx as usize), 1);

        const k = load<u8>(kindPtr + (id as usize)) as i32;
        if (k == AIG_KIND_AND) {
          const leftId = (((load<i32>(leftPtr + ((id as usize) << 2)) as u32) >>> 1) as i32);
          const rightId = (((load<i32>(rightPtr + ((id as usize) << 2)) as u32) >>> 1) as i32);
          if (rightId > 0 && rightId < nodeCount && load<u8>(statePtr + (rightId as usize)) == 0) {
            store<i32>(stackIdPtr + ((stackTop as usize) << 2), rightId);
            store<u8>(stackStagePtr + (stackTop as usize), 0);
            stackTop++;
          }
          if (leftId > 0 && leftId < nodeCount && load<u8>(statePtr + (leftId as usize)) == 0) {
            store<i32>(stackIdPtr + ((stackTop as usize) << 2), leftId);
            store<u8>(stackStagePtr + (stackTop as usize), 0);
            stackTop++;
          }
        }
      } else {
        stackTop--;
        if (load<u8>(statePtr + (id as usize)) == 2) continue;
        store<u8>(statePtr + (id as usize), 2);

        let d: i32 = 0;
        const k = load<u8>(kindPtr + (id as usize)) as i32;
        if (k == AIG_KIND_AND) {
          const leftId = (((load<i32>(leftPtr + ((id as usize) << 2)) as u32) >>> 1) as i32);
          const rightId = (((load<i32>(rightPtr + ((id as usize) << 2)) as u32) >>> 1) as i32);
          const dl = (leftId > 0 && leftId < nodeCount) ? load<i32>(depthBufPtr + ((leftId as usize) << 2)) : 0;
          const dr = (rightId > 0 && rightId < nodeCount) ? load<i32>(depthBufPtr + ((rightId as usize) << 2)) : 0;
          d = (dl > dr ? dl : dr) + 1;
        }
        store<i32>(depthBufPtr + ((id as usize) << 2), d);
        if (outLiveMaskPtr != 0) {
          store<u8>(outLiveMaskPtr + (id as usize), 1);
        }
        if (outTopoOrderPtr != 0) {
          store<i32>(outTopoOrderPtr + ((topoCount as usize) << 2), id);
        }
        topoCount++;
      }
    }
  }

  atomicChunkFree(statePtr);
  if (ownDepth) atomicChunkFree(depthBufPtr);
  atomicChunkFree(stackIdPtr);
  atomicChunkFree(stackStagePtr);

  return topoCount;
}
