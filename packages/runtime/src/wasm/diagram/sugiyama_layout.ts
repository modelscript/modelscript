// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly Sugiyama Hierarchical Auto-Layout Kernels.
 *
 * Implements zero-GC, linear-memory kernels for Sugiyama layered schematic layout:
 * - `diagram_sugiyama_assign_layers`: Iterative DFS cycle-breaking + Kahn's
 *   topological longest-path layer assignment over a CSR adjacency graph.
 * - `diagram_sugiyama_minimize_crossings`: Multi-sweep barycenter crossing
 *   minimization with port-order bias, iterative O(k log k) merge sort, and
 *   Fenwick-tree O(E log K) inversion crossing counting.
 * - `diagram_sugiyama_assign_coords`: 4-pass Brandes-Köpf balanced median
 *   coordinate placement supporting variable node widths/heights, `ranksep`,
 *   `nodesep`, and all 4 `rankdir` orientations (LR, TB, RL, BT).
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";

const INF_F64: f64 = 1e30;

// ============================================================================
// Internal Linear-Memory Sorting & Fenwick Helpers
// ============================================================================

/**
 * Iterative bottom-up stable merge sort on `i32` node IDs in `arrPtr` (`[0..len-1]`)
 * using parallel `f64` keys in `keysPtr`, indexed by node ID (`key = keysPtr[nodeId]`).
 * Uses `tmpArrPtr` (`i32[len]`) as scratch.
 */
function mergeSortByNodeKey(
  arrPtr: usize,
  tmpArrPtr: usize,
  len: i32,
  keysPtr: usize
): void {
  if (len <= 1) return;

  let width: i32 = 1;
  let src = arrPtr;
  let dst = tmpArrPtr;
  let swapped = false;

  while (width < len) {
    let i: i32 = 0;
    while (i < len) {
      const mid = i + width < len ? i + width : len;
      const end = i + (width << 1) < len ? i + (width << 1) : len;
      let l = i;
      let r = mid;
      let k = i;

      while (l < mid && r < end) {
        const lNode = load<i32>(src + ((l as usize) << 2));
        const rNode = load<i32>(src + ((r as usize) << 2));
        const lKey = load<f64>(keysPtr + ((lNode as usize) << 3));
        const rKey = load<f64>(keysPtr + ((rNode as usize) << 3));
        if (lKey <= rKey) {
          store<i32>(dst + ((k as usize) << 2), lNode);
          l++;
        } else {
          store<i32>(dst + ((k as usize) << 2), rNode);
          r++;
        }
        k++;
      }
      while (l < mid) {
        store<i32>(dst + ((k as usize) << 2), load<i32>(src + ((l as usize) << 2)));
        l++;
        k++;
      }
      while (r < end) {
        store<i32>(dst + ((k as usize) << 2), load<i32>(src + ((r as usize) << 2)));
        r++;
        k++;
      }
      i = end;
    }
    const t = src;
    src = dst;
    dst = t;
    swapped = !swapped;
    width <<= 1;
  }

  if (swapped) {
    memory.copy(arrPtr, src, (len as usize) << 2);
  }
}

/**
 * Iterative bottom-up merge sort on packed `(posA: i32, posB: i32)` edge pairs
 * stored as `i32` pairs (`[posA0, posB0, posA1, posB1, ...]`) in `pairsPtr` (`i32[len * 2]`).
 * Uses `tmpPairsPtr` (`i32[len * 2]`) as scratch.
 */
function mergeSortEdgePairs(
  pairsPtr: usize,
  tmpPairsPtr: usize,
  len: i32
): void {
  if (len <= 1) return;

  let width: i32 = 1;
  let src = pairsPtr;
  let dst = tmpPairsPtr;
  let swapped = false;

  while (width < len) {
    let i: i32 = 0;
    while (i < len) {
      const mid = i + width < len ? i + width : len;
      const end = i + (width << 1) < len ? i + (width << 1) : len;
      let l = i;
      let r = mid;
      let k = i;

      while (l < mid && r < end) {
        const lOff = (l as usize) << 3;
        const rOff = (r as usize) << 3;
        const lA = load<i32>(src + lOff);
        const lB = load<i32>(src + lOff + 4);
        const rA = load<i32>(src + rOff);
        const rB = load<i32>(src + rOff + 4);
        if (lA < rA || (lA == rA && lB <= rB)) {
          const dOff = (k as usize) << 3;
          store<i32>(dst + dOff, lA);
          store<i32>(dst + dOff + 4, lB);
          l++;
        } else {
          const dOff = (k as usize) << 3;
          store<i32>(dst + dOff, rA);
          store<i32>(dst + dOff + 4, rB);
          r++;
        }
        k++;
      }
      while (l < mid) {
        const lOff = (l as usize) << 3;
        const dOff = (k as usize) << 3;
        store<i32>(dst + dOff, load<i32>(src + lOff));
        store<i32>(dst + dOff + 4, load<i32>(src + lOff + 4));
        l++;
        k++;
      }
      while (r < end) {
        const rOff = (r as usize) << 3;
        const dOff = (k as usize) << 3;
        store<i32>(dst + dOff, load<i32>(src + rOff));
        store<i32>(dst + dOff + 4, load<i32>(src + rOff + 4));
        r++;
        k++;
      }
      i = end;
    }
    const t = src;
    src = dst;
    dst = t;
    swapped = !swapped;
    width <<= 1;
  }

  if (swapped) {
    memory.copy(pairsPtr, src, (len as usize) << 3);
  }
}

@inline
function bitAdd(bitPtr: usize, size: i32, idx0: i32, delta: i32): void {
  let i = idx0 + 1;
  while (i <= size) {
    const off = (i as usize) << 2;
    store<i32>(bitPtr + off, load<i32>(bitPtr + off) + delta);
    i += i & -i;
  }
}

@inline
function bitPrefixSum(bitPtr: usize, idx0: i32): i32 {
  let i = idx0 + 1;
  let sum: i32 = 0;
  while (i > 0) {
    sum += load<i32>(bitPtr + ((i as usize) << 2));
    i -= i & -i;
  }
  return sum;
}

@inline
function loadClampedLayer(layersPtr: usize, node: i32, numLayers: i32): i32 {
  let l = load<i32>(layersPtr + ((node as usize) << 2));
  if (l < 0) l = 0;
  if (l >= numLayers) l = numLayers - 1;
  return l;
}

// ============================================================================
// Kernel 1: Layer Assignment
// ============================================================================

/**
 * Assigns 0-based hierarchical layers (`outLayersPtr`, `i32[numNodes]`) to a
 * directed graph given in CSR outgoing adjacency format (`outRowPtr`: `i32[numNodes + 1]`,
 * `outColsPtr`: `i32[numEdges]`).
 *
 * Uses iterative DFS cycle-breaking to deactivate back-edges followed by Kahn's
 * topological sort and longest-path rank assignment (`layer[v] = max(layer[u] + 1)`).
 * Self-loops and out-of-range node indices are ignored.
 *
 * Returns `numLayers` (`maxLayer + 1`), or `0` if `numNodes <= 0`.
 */
export function diagram_sugiyama_assign_layers(
  numNodes: i32,
  outRowPtr: usize,
  outColsPtr: usize,
  outLayersPtr: usize
): i32 {
  if (numNodes <= 0 || outLayersPtr == 0) return 0;

  memory.fill(outLayersPtr, 0, (numNodes as usize) << 2);

  if (outRowPtr == 0 || outColsPtr == 0) {
    return 1;
  }

  const numEdges = load<i32>(outRowPtr + ((numNodes as usize) << 2));
  if (numEdges <= 0) {
    return 1;
  }

  // Scratch allocations
  const visitStatePtr = atomicChunkAlloc(numNodes as u32) as usize; // u8[numNodes]
  const dfsNodeStackPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]
  const dfsEdgeStackPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]
  const edgeActivePtr = atomicChunkAlloc(numEdges as u32) as usize; // u8[numEdges]
  const inDegPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]
  const queuePtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]

  // 1. Iterative DFS cycle-breaking: mark non-back, non-self-loop edges active
  for (let start: i32 = 0; start < numNodes; start++) {
    if (load<u8>(visitStatePtr + (start as usize)) != 0) continue;

    store<u8>(visitStatePtr + (start as usize), 1);
    store<i32>(dfsNodeStackPtr, start);
    store<i32>(dfsEdgeStackPtr, load<i32>(outRowPtr + ((start as usize) << 2)));
    let sp: i32 = 1;

    while (sp > 0) {
      const topOff = ((sp - 1) as usize) << 2;
      const u = load<i32>(dfsNodeStackPtr + topOff);
      let e = load<i32>(dfsEdgeStackPtr + topOff);
      const endE = load<i32>(outRowPtr + (((u + 1) as usize) << 2));

      let descended = false;
      while (e < endE) {
        const v = load<i32>(outColsPtr + ((e as usize) << 2));
        const curE = e;
        e++;
        if (v < 0 || v >= numNodes || v == u) continue;

        const st = load<u8>(visitStatePtr + (v as usize));
        if (st == 0) {
          store<u8>(edgeActivePtr + (curE as usize), 1);
          store<i32>(dfsEdgeStackPtr + topOff, e);
          store<u8>(visitStatePtr + (v as usize), 1);
          const nextOff = (sp as usize) << 2;
          store<i32>(dfsNodeStackPtr + nextOff, v);
          store<i32>(dfsEdgeStackPtr + nextOff, load<i32>(outRowPtr + ((v as usize) << 2)));
          sp++;
          descended = true;
          break;
        } else if (st == 2) {
          store<u8>(edgeActivePtr + (curE as usize), 1);
        }
        // st == 1 -> back-edge: leave inactive (0) to break cycle
      }

      if (!descended) {
        store<u8>(visitStatePtr + (u as usize), 2);
        sp--;
      }
    }
  }

  // 2. Compute in-degrees over active DAG edges
  for (let u: i32 = 0; u < numNodes; u++) {
    const startE = load<i32>(outRowPtr + ((u as usize) << 2));
    const endE = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = startE; e < endE; e++) {
      if (load<u8>(edgeActivePtr + (e as usize)) != 0) {
        const v = load<i32>(outColsPtr + ((e as usize) << 2));
        const vOff = (v as usize) << 2;
        store<i32>(inDegPtr + vOff, load<i32>(inDegPtr + vOff) + 1);
      }
    }
  }

  // 3. Kahn's topological sort + longest-path layer assignment
  let head: i32 = 0;
  let tail: i32 = 0;
  for (let u: i32 = 0; u < numNodes; u++) {
    if (load<i32>(inDegPtr + ((u as usize) << 2)) == 0) {
      store<i32>(queuePtr + ((tail as usize) << 2), u);
      tail++;
    }
  }

  let maxLayer: i32 = 0;
  while (head < tail) {
    const u = load<i32>(queuePtr + ((head as usize) << 2));
    head++;
    const lu = load<i32>(outLayersPtr + ((u as usize) << 2));
    if (lu > maxLayer) maxLayer = lu;

    const startE = load<i32>(outRowPtr + ((u as usize) << 2));
    const endE = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = startE; e < endE; e++) {
      if (load<u8>(edgeActivePtr + (e as usize)) == 0) continue;
      const v = load<i32>(outColsPtr + ((e as usize) << 2));
      const vOff = (v as usize) << 2;
      const cand = lu + 1;
      if (load<i32>(outLayersPtr + vOff) < cand) {
        store<i32>(outLayersPtr + vOff, cand);
      }
      const rem = load<i32>(inDegPtr + vOff) - 1;
      store<i32>(inDegPtr + vOff, rem);
      if (rem == 0) {
        store<i32>(queuePtr + ((tail as usize) << 2), v);
        tail++;
      }
    }
  }

  atomicChunkFree(visitStatePtr);
  atomicChunkFree(dfsNodeStackPtr);
  atomicChunkFree(dfsEdgeStackPtr);
  atomicChunkFree(edgeActivePtr);
  atomicChunkFree(inDegPtr);
  atomicChunkFree(queuePtr);

  return maxLayer + 1;
}

// ============================================================================
// Kernel 2: Barycenter Crossing Minimization
// ============================================================================

function countCrossingsWithBuckets(
  numNodes: i32,
  numLayers: i32,
  layersPtr: usize,
  posInLayerPtr: usize,
  layerOffsetsPtr: usize,
  outRowPtr: usize,
  outColsPtr: usize,
  bucketOffsetsPtr: usize,
  bucketCursorPtr: usize,
  pairsPtr: usize,
  tmpPairsPtr: usize,
  bitPtr: usize,
  bitCap: i32
): i32 {
  if (numLayers <= 1 || outRowPtr == 0 || outColsPtr == 0) return 0;

  memory.fill(bucketOffsetsPtr, 0, ((numLayers + 1) as usize) << 2);
  let totalAdjEdges: i32 = 0;

  for (let u: i32 = 0; u < numNodes; u++) {
    const lu = load<i32>(layersPtr + ((u as usize) << 2));
    const start = load<i32>(outRowPtr + ((u as usize) << 2));
    const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = start; e < end; e++) {
      const v = load<i32>(outColsPtr + ((e as usize) << 2));
      if (v < 0 || v >= numNodes || v == u) continue;
      const lv = load<i32>(layersPtr + ((v as usize) << 2));
      if (lv == lu + 1) {
        const off = ((lu + 1) as usize) << 2;
        store<i32>(bucketOffsetsPtr + off, load<i32>(bucketOffsetsPtr + off) + 1);
        totalAdjEdges++;
      } else if (lv == lu - 1) {
        const off = ((lv + 1) as usize) << 2;
        store<i32>(bucketOffsetsPtr + off, load<i32>(bucketOffsetsPtr + off) + 1);
        totalAdjEdges++;
      }
    }
  }

  if (totalAdjEdges <= 1) return 0;

  for (let r: i32 = 1; r <= numLayers; r++) {
    const prev = load<i32>(bucketOffsetsPtr + (((r - 1) as usize) << 2));
    const cur = load<i32>(bucketOffsetsPtr + ((r as usize) << 2));
    store<i32>(bucketOffsetsPtr + ((r as usize) << 2), prev + cur);
  }
  memory.copy(bucketCursorPtr, bucketOffsetsPtr, (numLayers as usize) << 2);

  for (let u: i32 = 0; u < numNodes; u++) {
    const lu = load<i32>(layersPtr + ((u as usize) << 2));
    const pu = load<i32>(posInLayerPtr + ((u as usize) << 2));
    const start = load<i32>(outRowPtr + ((u as usize) << 2));
    const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = start; e < end; e++) {
      const v = load<i32>(outColsPtr + ((e as usize) << 2));
      if (v < 0 || v >= numNodes || v == u) continue;
      const lv = load<i32>(layersPtr + ((v as usize) << 2));
      if (lv == lu + 1) {
        const pv = load<i32>(posInLayerPtr + ((v as usize) << 2));
        const cOff = (lu as usize) << 2;
        const idx = load<i32>(bucketCursorPtr + cOff);
        store<i32>(bucketCursorPtr + cOff, idx + 1);
        const pOff = (idx as usize) << 3;
        store<i32>(pairsPtr + pOff, pu);
        store<i32>(pairsPtr + pOff + 4, pv);
      } else if (lv == lu - 1) {
        const pv = load<i32>(posInLayerPtr + ((v as usize) << 2));
        const cOff = (lv as usize) << 2;
        const idx = load<i32>(bucketCursorPtr + cOff);
        store<i32>(bucketCursorPtr + cOff, idx + 1);
        const pOff = (idx as usize) << 3;
        store<i32>(pairsPtr + pOff, pv);
        store<i32>(pairsPtr + pOff + 4, pu);
      }
    }
  }

  let crossings: i32 = 0;
  for (let r: i32 = 0; r < numLayers - 1; r++) {
    const bStart = load<i32>(bucketOffsetsPtr + ((r as usize) << 2));
    const bEnd = load<i32>(bucketOffsetsPtr + (((r + 1) as usize) << 2));
    const cnt = bEnd - bStart;
    if (cnt <= 1) continue;

    const slicePtr = pairsPtr + ((bStart as usize) << 3);
    mergeSortEdgePairs(slicePtr, tmpPairsPtr, cnt);

    const botLen =
      load<i32>(layerOffsetsPtr + (((r + 2) as usize) << 2)) -
      load<i32>(layerOffsetsPtr + (((r + 1) as usize) << 2));
    if (botLen <= 1 || botLen > bitCap) continue;

    memory.fill(bitPtr, 0, ((botLen + 1) as usize) << 2);

    let totalInserted: i32 = 0;
    let idx: i32 = 0;
    while (idx < cnt) {
      const curTop = load<i32>(slicePtr + ((idx as usize) << 3));
      let groupEnd = idx + 1;
      while (
        groupEnd < cnt &&
        load<i32>(slicePtr + ((groupEnd as usize) << 3)) == curTop
      ) {
        groupEnd++;
      }

      // Query strictly larger bot positions already inserted (inversions)
      for (let g = idx; g < groupEnd; g++) {
        const botPos = load<i32>(slicePtr + ((g as usize) << 3) + 4);
        const leq = bitPrefixSum(bitPtr, botPos);
        crossings += totalInserted - leq;
      }

      // Insert group's bot positions into Fenwick tree
      for (let g = idx; g < groupEnd; g++) {
        const botPos = load<i32>(slicePtr + ((g as usize) << 3) + 4);
        bitAdd(bitPtr, botLen, botPos, 1);
        totalInserted++;
      }

      idx = groupEnd;
    }
  }

  return crossings;
}

/**
 * Minimizes edge crossings across layered nodes via multi-sweep barycenter ordering
 * in linear memory.
 *
 * Inputs:
 * - `numNodes`: number of nodes (`0..numNodes-1`).
 * - `numLayers`: number of layers (`maxLayer + 1`).
 * - `layersPtr`: `i32[numNodes]` layer assignment per node.
 * - `outRowPtr`: `i32[numNodes + 1]` CSR outgoing row offsets.
 * - `outColsPtr`: `i32[numEdges]` CSR outgoing target node IDs.
 * - `edgeSrcPortFracPtr`: `f64[numEdges]` source port fraction `[0, 1]` (or `0` for `0.5`).
 * - `edgeTgtPortFracPtr`: `f64[numEdges]` target port fraction `[0, 1]` (or `0` for `0.5`).
 * - `numSweeps`: number of forward+backward sweep iterations (uses `8` if `<= 0`).
 *
 * Outputs:
 * - `outOrderPtr`: `i32[numNodes]` node IDs ordered within layers `0..numLayers-1`.
 * - `outLayerOffsetsPtr`: `i32[numLayers + 1]` layer slice offsets into `outOrderPtr`.
 * - `outPosInLayerPtr`: `i32[numNodes]` (or `0` to skip) 0-based position of each node in its layer.
 *
 * Returns the minimum adjacent-layer crossing count achieved.
 */
export function diagram_sugiyama_minimize_crossings(
  numNodes: i32,
  numLayers: i32,
  layersPtr: usize,
  outRowPtr: usize,
  outColsPtr: usize,
  edgeSrcPortFracPtr: usize,
  edgeTgtPortFracPtr: usize,
  numSweeps: i32,
  outOrderPtr: usize,
  outLayerOffsetsPtr: usize,
  outPosInLayerPtr: usize
): i32 {
  if (numNodes <= 0 || numLayers <= 0 || layersPtr == 0 || outOrderPtr == 0 || outLayerOffsetsPtr == 0) {
    return 0;
  }

  const sweeps = numSweeps > 0 ? numSweeps : 8;
  const numEdges =
    outRowPtr != 0 ? load<i32>(outRowPtr + ((numNodes as usize) << 2)) : 0;

  // 1. Build layer offsets and initial ordering
  memory.fill(outLayerOffsetsPtr, 0, ((numLayers + 1) as usize) << 2);
  for (let u: i32 = 0; u < numNodes; u++) {
    let l = load<i32>(layersPtr + ((u as usize) << 2));
    if (l < 0) l = 0;
    if (l >= numLayers) l = numLayers - 1;
    const off = ((l + 1) as usize) << 2;
    store<i32>(outLayerOffsetsPtr + off, load<i32>(outLayerOffsetsPtr + off) + 1);
  }
  for (let r: i32 = 1; r <= numLayers; r++) {
    const prev = load<i32>(outLayerOffsetsPtr + (((r - 1) as usize) << 2));
    const cur = load<i32>(outLayerOffsetsPtr + ((r as usize) << 2));
    store<i32>(outLayerOffsetsPtr + ((r as usize) << 2), prev + cur);
  }

  const layerCursorPtr = atomicChunkAlloc(((numLayers + 1) << 2) as u32) as usize;
  memory.copy(layerCursorPtr, outLayerOffsetsPtr, ((numLayers + 1) as usize) << 2);

  const posInLayerPtr =
    outPosInLayerPtr != 0
      ? outPosInLayerPtr
      : (atomicChunkAlloc((numNodes << 2) as u32) as usize);

  for (let u: i32 = 0; u < numNodes; u++) {
    let l = load<i32>(layersPtr + ((u as usize) << 2));
    if (l < 0) l = 0;
    if (l >= numLayers) l = numLayers - 1;
    const cOff = (l as usize) << 2;
    const dstIdx = load<i32>(layerCursorPtr + cOff);
    store<i32>(layerCursorPtr + cOff, dstIdx + 1);
    store<i32>(outOrderPtr + ((dstIdx as usize) << 2), u);
    const lStart = load<i32>(outLayerOffsetsPtr + cOff);
    store<i32>(posInLayerPtr + ((u as usize) << 2), dstIdx - lStart);
  }

  if (numLayers <= 1 || numEdges <= 0 || outRowPtr == 0 || outColsPtr == 0) {
    atomicChunkFree(layerCursorPtr);
    if (outPosInLayerPtr == 0) atomicChunkFree(posInLayerPtr);
    return 0;
  }

  // Find max layer size for BIT allocation
  let maxLayerLen: i32 = 1;
  for (let r: i32 = 0; r < numLayers; r++) {
    const len =
      load<i32>(outLayerOffsetsPtr + (((r + 1) as usize) << 2)) -
      load<i32>(outLayerOffsetsPtr + ((r as usize) << 2));
    if (len > maxLayerLen) maxLayerLen = len;
  }

  // 2. Build transpose (incoming) CSR with original edge index mapping
  const inRowPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;
  const inColsPtr = atomicChunkAlloc((numEdges << 2) as u32) as usize;
  const inOrigEdgePtr = atomicChunkAlloc((numEdges << 2) as u32) as usize;
  const inCursorPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;

  for (let u: i32 = 0; u < numNodes; u++) {
    const start = load<i32>(outRowPtr + ((u as usize) << 2));
    const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = start; e < end; e++) {
      const v = load<i32>(outColsPtr + ((e as usize) << 2));
      if (v < 0 || v >= numNodes || v == u) continue;
      const off = ((v + 1) as usize) << 2;
      store<i32>(inRowPtr + off, load<i32>(inRowPtr + off) + 1);
    }
  }
  for (let v: i32 = 1; v <= numNodes; v++) {
    const prev = load<i32>(inRowPtr + (((v - 1) as usize) << 2));
    const cur = load<i32>(inRowPtr + ((v as usize) << 2));
    store<i32>(inRowPtr + ((v as usize) << 2), prev + cur);
  }
  memory.copy(inCursorPtr, inRowPtr, ((numNodes + 1) as usize) << 2);

  for (let u: i32 = 0; u < numNodes; u++) {
    const start = load<i32>(outRowPtr + ((u as usize) << 2));
    const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
    for (let e = start; e < end; e++) {
      const v = load<i32>(outColsPtr + ((e as usize) << 2));
      if (v < 0 || v >= numNodes || v == u) continue;
      const cOff = (v as usize) << 2;
      const idx = load<i32>(inCursorPtr + cOff);
      store<i32>(inCursorPtr + cOff, idx + 1);
      store<i32>(inColsPtr + ((idx as usize) << 2), u);
      store<i32>(inOrigEdgePtr + ((idx as usize) << 2), e);
    }
  }

  // Scratch buffers for barycenter sweeps and crossing counts
  const scoresPtr = atomicChunkAlloc((numNodes << 3) as u32) as usize; // f64[numNodes]
  const tmpOrderPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]
  const bestOrderPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]
  const bucketOffsetsPtr = atomicChunkAlloc(((numLayers + 1) << 2) as u32) as usize;
  const pairsPtr = atomicChunkAlloc((numEdges << 3) as u32) as usize; // i32[numEdges * 2]
  const tmpPairsPtr = atomicChunkAlloc((numEdges << 3) as u32) as usize;
  const bitPtr = atomicChunkAlloc(((maxLayerLen + 2) << 2) as u32) as usize;

  memory.copy(bestOrderPtr, outOrderPtr, (numNodes as usize) << 2);
  let bestCrossings = countCrossingsWithBuckets(
    numNodes,
    numLayers,
    layersPtr,
    posInLayerPtr,
    outLayerOffsetsPtr,
    outRowPtr,
    outColsPtr,
    bucketOffsetsPtr,
    layerCursorPtr,
    pairsPtr,
    tmpPairsPtr,
    bitPtr,
    maxLayerLen + 1
  );

  if (bestCrossings > 0) {
    for (let sweep: i32 = 0; sweep < sweeps; sweep++) {
      // Forward sweep: layer 1 .. numLayers - 1 ordered by upstream neighbors
      for (let r: i32 = 1; r < numLayers; r++) {
        const lStart = load<i32>(outLayerOffsetsPtr + ((r as usize) << 2));
        const lEnd = load<i32>(outLayerOffsetsPtr + (((r + 1) as usize) << 2));
        const lLen = lEnd - lStart;
        if (lLen <= 1) continue;

        for (let idx = lStart; idx < lEnd; idx++) {
          const u = load<i32>(outOrderPtr + ((idx as usize) << 2));
          const origPos = idx - lStart;
          let sum: f64 = 0.0;
          let cnt: i32 = 0;

          // Incoming edges from earlier layers
          const inS = load<i32>(inRowPtr + ((u as usize) << 2));
          const inE = load<i32>(inRowPtr + (((u + 1) as usize) << 2));
          for (let k = inS; k < inE; k++) {
            const p = load<i32>(inColsPtr + ((k as usize) << 2));
            const lp = load<i32>(layersPtr + ((p as usize) << 2));
            if (lp < r) {
              const pLen =
                load<i32>(outLayerOffsetsPtr + (((lp + 1) as usize) << 2)) -
                load<i32>(outLayerOffsetsPtr + ((lp as usize) << 2));
              const pPos = load<i32>(posInLayerPtr + ((p as usize) << 2));
              const origEdge = load<i32>(inOrigEdgePtr + ((k as usize) << 2));
              const sFrac =
                edgeSrcPortFracPtr != 0
                  ? load<f64>(edgeSrcPortFracPtr + ((origEdge as usize) << 3))
                  : 0.5;
              const tFrac =
                edgeTgtPortFracPtr != 0
                  ? load<f64>(edgeTgtPortFracPtr + ((origEdge as usize) << 3))
                  : 0.5;
              const portBias = (sFrac - 0.5) * 0.4 - (tFrac - 0.5) * 0.15;
              const denom = <f64>(pLen > 0 ? pLen : 1);
              sum += (<f64>pPos + 0.5 + portBias) / denom;
              cnt++;
            }
          }

          // Fallback to reversed cycle edges from earlier layers if no forward incoming edges
          if (cnt == 0) {
            const outS = load<i32>(outRowPtr + ((u as usize) << 2));
            const outE = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
            for (let k = outS; k < outE; k++) {
              const s = load<i32>(outColsPtr + ((k as usize) << 2));
              if (s < 0 || s >= numNodes || s == u) continue;
              const ls = load<i32>(layersPtr + ((s as usize) << 2));
              if (ls < r) {
                const sLen =
                  load<i32>(outLayerOffsetsPtr + (((ls + 1) as usize) << 2)) -
                  load<i32>(outLayerOffsetsPtr + ((ls as usize) << 2));
                const sPos = load<i32>(posInLayerPtr + ((s as usize) << 2));
                const denom = <f64>(sLen > 0 ? sLen : 1);
                sum += (<f64>sPos + 0.5) / denom;
                cnt++;
              }
            }
          }

          const score =
            cnt > 0 ? sum / <f64>cnt : (<f64>origPos + 0.5) / <f64>lLen;
          store<f64>(scoresPtr + ((u as usize) << 3), score);
        }

        const slicePtr = outOrderPtr + ((lStart as usize) << 2);
        mergeSortByNodeKey(slicePtr, tmpOrderPtr, lLen, scoresPtr);
        for (let i: i32 = 0; i < lLen; i++) {
          const u = load<i32>(slicePtr + ((i as usize) << 2));
          store<i32>(posInLayerPtr + ((u as usize) << 2), i);
        }
      }

      // Backward sweep: layer numLayers - 2 .. 0 ordered by downstream neighbors
      for (let r: i32 = numLayers - 2; r >= 0; r--) {
        const lStart = load<i32>(outLayerOffsetsPtr + ((r as usize) << 2));
        const lEnd = load<i32>(outLayerOffsetsPtr + (((r + 1) as usize) << 2));
        const lLen = lEnd - lStart;
        if (lLen <= 1) continue;

        for (let idx = lStart; idx < lEnd; idx++) {
          const u = load<i32>(outOrderPtr + ((idx as usize) << 2));
          const origPos = idx - lStart;
          let sum: f64 = 0.0;
          let cnt: i32 = 0;

          const outS = load<i32>(outRowPtr + ((u as usize) << 2));
          const outE = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
          for (let k = outS; k < outE; k++) {
            const s = load<i32>(outColsPtr + ((k as usize) << 2));
            if (s < 0 || s >= numNodes || s == u) continue;
            const ls = load<i32>(layersPtr + ((s as usize) << 2));
            if (ls > r) {
              const sLen =
                load<i32>(outLayerOffsetsPtr + (((ls + 1) as usize) << 2)) -
                load<i32>(outLayerOffsetsPtr + ((ls as usize) << 2));
              const sPos = load<i32>(posInLayerPtr + ((s as usize) << 2));
              const sFrac =
                edgeSrcPortFracPtr != 0
                  ? load<f64>(edgeSrcPortFracPtr + ((k as usize) << 3))
                  : 0.5;
              const tFrac =
                edgeTgtPortFracPtr != 0
                  ? load<f64>(edgeTgtPortFracPtr + ((k as usize) << 3))
                  : 0.5;
              const portBias = (tFrac - 0.5) * 0.4 - (sFrac - 0.5) * 0.15;
              const denom = <f64>(sLen > 0 ? sLen : 1);
              sum += (<f64>sPos + 0.5 + portBias) / denom;
              cnt++;
            }
          }

          if (cnt == 0) {
            const inS = load<i32>(inRowPtr + ((u as usize) << 2));
            const inE = load<i32>(inRowPtr + (((u + 1) as usize) << 2));
            for (let k = inS; k < inE; k++) {
              const p = load<i32>(inColsPtr + ((k as usize) << 2));
              const lp = load<i32>(layersPtr + ((p as usize) << 2));
              if (lp > r) {
                const pLen =
                  load<i32>(outLayerOffsetsPtr + (((lp + 1) as usize) << 2)) -
                  load<i32>(outLayerOffsetsPtr + ((lp as usize) << 2));
                const pPos = load<i32>(posInLayerPtr + ((p as usize) << 2));
                const denom = <f64>(pLen > 0 ? pLen : 1);
                sum += (<f64>pPos + 0.5) / denom;
                cnt++;
              }
            }
          }

          const score =
            cnt > 0 ? sum / <f64>cnt : (<f64>origPos + 0.5) / <f64>lLen;
          store<f64>(scoresPtr + ((u as usize) << 3), score);
        }

        const slicePtr = outOrderPtr + ((lStart as usize) << 2);
        mergeSortByNodeKey(slicePtr, tmpOrderPtr, lLen, scoresPtr);
        for (let i: i32 = 0; i < lLen; i++) {
          const u = load<i32>(slicePtr + ((i as usize) << 2));
          store<i32>(posInLayerPtr + ((u as usize) << 2), i);
        }
      }

      const crossings = countCrossingsWithBuckets(
        numNodes,
        numLayers,
        layersPtr,
        posInLayerPtr,
        outLayerOffsetsPtr,
        outRowPtr,
        outColsPtr,
        bucketOffsetsPtr,
        layerCursorPtr,
        pairsPtr,
        tmpPairsPtr,
        bitPtr,
        maxLayerLen + 1
      );

      if (crossings < bestCrossings) {
        bestCrossings = crossings;
        memory.copy(bestOrderPtr, outOrderPtr, (numNodes as usize) << 2);
        if (bestCrossings == 0) break;
      }
    }
  }

  // Restore best order and update posInLayerPtr
  memory.copy(outOrderPtr, bestOrderPtr, (numNodes as usize) << 2);
  if (outPosInLayerPtr != 0) {
    for (let r: i32 = 0; r < numLayers; r++) {
      const lStart = load<i32>(outLayerOffsetsPtr + ((r as usize) << 2));
      const lEnd = load<i32>(outLayerOffsetsPtr + (((r + 1) as usize) << 2));
      for (let idx = lStart; idx < lEnd; idx++) {
        const u = load<i32>(outOrderPtr + ((idx as usize) << 2));
        store<i32>(outPosInLayerPtr + ((u as usize) << 2), idx - lStart);
      }
    }
  }

  atomicChunkFree(layerCursorPtr);
  if (outPosInLayerPtr == 0) atomicChunkFree(posInLayerPtr);
  atomicChunkFree(inRowPtr);
  atomicChunkFree(inColsPtr);
  atomicChunkFree(inOrigEdgePtr);
  atomicChunkFree(inCursorPtr);
  atomicChunkFree(scoresPtr);
  atomicChunkFree(tmpOrderPtr);
  atomicChunkFree(bestOrderPtr);
  atomicChunkFree(bucketOffsetsPtr);
  atomicChunkFree(pairsPtr);
  atomicChunkFree(tmpPairsPtr);
  atomicChunkFree(bitPtr);

  return bestCrossings;
}

// ============================================================================
// Kernel 3: Brandes-Köpf Coordinate Assignment
// ============================================================================

/**
 * Computes one of the 4 Brandes-Köpf horizontal coordinate passes (`up`: look at
 * `r - 1` when true, `r + 1` when false; `leftToRight`: sweep left-to-right when
 * true, right-to-left when false) for variable-size nodes and writes secondary-axis
 * center coordinates to `outSecPtr` (`f64[numNodes]`).
 */
function runBrandesKopfPass(
  numNodes: i32,
  numLayers: i32,
  up: bool,
  leftToRight: bool,
  layersPtr: usize,
  orderPtr: usize,
  layerOffsetsPtr: usize,
  posInLayerPtr: usize,
  adjRowPtr: usize,
  adjColsPtr: usize,
  secDimPtr: usize,
  nodesep: f64,
  rootPtr: usize,
  alignPtr: usize,
  sinkPtr: usize,
  shiftPtr: usize,
  xBlockPtr: usize,
  placedPtr: usize,
  stackRootPtr: usize,
  stackCurWPtr: usize,
  outSecPtr: usize
): void {
  // 1. Initialize disjoint singleton blocks
  for (let v: i32 = 0; v < numNodes; v++) {
    const vOff = (v as usize) << 2;
    store<i32>(rootPtr + vOff, v);
    store<i32>(alignPtr + vOff, v);
    store<i32>(sinkPtr + vOff, v);
    store<f64>(shiftPtr + ((v as usize) << 3), INF_F64);
    store<f64>(xBlockPtr + ((v as usize) << 3), 0.0);
  }
  memory.fill(placedPtr, 0, numNodes as usize);

  // 2. Vertical alignment with monotonic crossing-free rBound
  const startR = up ? 1 : numLayers - 2;
  const endR = up ? numLayers : -1;
  const stepR = up ? 1 : -1;

  for (let r: i32 = startR; r != endR; r += stepR) {
    const lStart = load<i32>(layerOffsetsPtr + ((r as usize) << 2));
    const lEnd = load<i32>(layerOffsetsPtr + (((r + 1) as usize) << 2));
    const lLen = lEnd - lStart;
    if (lLen <= 0) continue;

    let rBound: i32 = leftToRight ? -1 : numNodes;

    const iStart = leftToRight ? 0 : lLen - 1;
    const iEnd = leftToRight ? lLen : -1;
    const iStep = leftToRight ? 1 : -1;

    for (let i: i32 = iStart; i != iEnd; i += iStep) {
      const v = load<i32>(orderPtr + (((lStart + i) as usize) << 2));
      const aStart = load<i32>(adjRowPtr + ((v as usize) << 2));
      const aEnd = load<i32>(adjRowPtr + (((v + 1) as usize) << 2));
      const deg = aEnd - aStart;
      if (deg <= 0) continue;

      const mLo = (deg - 1) >> 1;
      const mHi = deg >> 1;
      const mStart = leftToRight ? mLo : mHi;
      const mEnd = leftToRight ? mHi + 1 : mLo - 1;
      const mStep = leftToRight ? 1 : -1;

      for (let m: i32 = mStart; m != mEnd; m += mStep) {
        if (load<i32>(alignPtr + ((v as usize) << 2)) != v) break;
        const u = load<i32>(adjColsPtr + (((aStart + m) as usize) << 2));
        const uPos = load<i32>(posInLayerPtr + ((u as usize) << 2));
        const ok = leftToRight ? uPos > rBound : uPos < rBound;
        if (ok) {
          const uOff = (u as usize) << 2;
          const vOff = (v as usize) << 2;
          const uRoot = load<i32>(rootPtr + uOff);
          store<i32>(alignPtr + uOff, v);
          store<i32>(rootPtr + vOff, uRoot);
          store<i32>(alignPtr + vOff, uRoot);
          rBound = uPos;
        }
      }
    }
  }

  // 3. Iterative horizontal compaction with variable secondary node sizes
  for (let startB: i32 = 0; startB < numNodes; startB++) {
    if (load<i32>(rootPtr + ((startB as usize) << 2)) != startB) continue;
    if (load<u8>(placedPtr + (startB as usize)) != 0) continue;

    store<u8>(placedPtr + (startB as usize), 1);
    store<i32>(stackRootPtr, startB);
    store<i32>(stackCurWPtr, startB);
    let sp: i32 = 1;

    while (sp > 0) {
      const topOff = ((sp - 1) as usize) << 2;
      const b = load<i32>(stackRootPtr + topOff);
      const w = load<i32>(stackCurWPtr + topOff);
      const lw = load<i32>(layersPtr + ((w as usize) << 2));
      const lStart = load<i32>(layerOffsetsPtr + ((lw as usize) << 2));
      const lEnd = load<i32>(layerOffsetsPtr + (((lw + 1) as usize) << 2));
      const p = load<i32>(posInLayerPtr + ((w as usize) << 2));

      let pushedChild = false;
      const hasPrev = leftToRight ? p > 0 : p < lEnd - lStart - 1;
      if (hasPrev) {
        const prevSlot = leftToRight ? lStart + p - 1 : lStart + p + 1;
        const u = load<i32>(orderPtr + ((prevSlot as usize) << 2));
        const r = load<i32>(rootPtr + ((u as usize) << 2));
        if (load<u8>(placedPtr + (r as usize)) == 0) {
          store<u8>(placedPtr + (r as usize), 1);
          const nextOff = (sp as usize) << 2;
          store<i32>(stackRootPtr + nextOff, r);
          store<i32>(stackCurWPtr + nextOff, r);
          sp++;
          pushedChild = true;
        }
      }

      if (!pushedChild) {
        const nextW = load<i32>(alignPtr + ((w as usize) << 2));
        if (nextW == b) {
          // Compute tightest feasible x[b] against all placed left-neighbors in block b
          let xb: f64 = 0.0;
          let hasPred = false;
          let cur = b;
          while (true) {
            const clw = load<i32>(layersPtr + ((cur as usize) << 2));
            const clStart = load<i32>(layerOffsetsPtr + ((clw as usize) << 2));
            const clEnd = load<i32>(layerOffsetsPtr + (((clw + 1) as usize) << 2));
            const cp = load<i32>(posInLayerPtr + ((cur as usize) << 2));
            const cHasPrev = leftToRight ? cp > 0 : cp < clEnd - clStart - 1;
            if (cHasPrev) {
              const prevSlot = leftToRight ? clStart + cp - 1 : clStart + cp + 1;
              const cu = load<i32>(orderPtr + ((prevSlot as usize) << 2));
              const cr = load<i32>(rootPtr + ((cu as usize) << 2));
              if (load<u8>(placedPtr + (cr as usize)) == 2) {
                const dimU = load<f64>(secDimPtr + ((cu as usize) << 3));
                const dimCur = load<f64>(secDimPtr + ((cur as usize) << 3));
                const delta = 0.5 * dimU + nodesep + 0.5 * dimCur;
                const cand = load<f64>(xBlockPtr + ((cr as usize) << 3)) + delta;
                if (!hasPred || cand > xb) {
                  xb = cand;
                  hasPred = true;
                }
                const bOff = (b as usize) << 2;
                if (load<i32>(sinkPtr + bOff) == b) {
                  store<i32>(sinkPtr + bOff, load<i32>(sinkPtr + ((cr as usize) << 2)));
                }
              }
            }
            cur = load<i32>(alignPtr + ((cur as usize) << 2));
            if (cur == b) break;
          }
          store<f64>(xBlockPtr + ((b as usize) << 3), xb);

          // Update cross-sink rightward shift budget
          const bSink = load<i32>(sinkPtr + ((b as usize) << 2));
          cur = b;
          while (true) {
            const clw = load<i32>(layersPtr + ((cur as usize) << 2));
            const clStart = load<i32>(layerOffsetsPtr + ((clw as usize) << 2));
            const clEnd = load<i32>(layerOffsetsPtr + (((clw + 1) as usize) << 2));
            const cp = load<i32>(posInLayerPtr + ((cur as usize) << 2));
            const cHasPrev = leftToRight ? cp > 0 : cp < clEnd - clStart - 1;
            if (cHasPrev) {
              const prevSlot = leftToRight ? clStart + cp - 1 : clStart + cp + 1;
              const cu = load<i32>(orderPtr + ((prevSlot as usize) << 2));
              const cr = load<i32>(rootPtr + ((cu as usize) << 2));
              if (load<u8>(placedPtr + (cr as usize)) == 2) {
                const crSink = load<i32>(sinkPtr + ((cr as usize) << 2));
                if (bSink != crSink) {
                  const dimU = load<f64>(secDimPtr + ((cu as usize) << 3));
                  const dimCur = load<f64>(secDimPtr + ((cur as usize) << 3));
                  const delta = 0.5 * dimU + nodesep + 0.5 * dimCur;
                  let avail = xb - load<f64>(xBlockPtr + ((cr as usize) << 3)) - delta;
                  if (avail < 0.0) avail = 0.0;
                  const sOff = (crSink as usize) << 3;
                  if (avail < load<f64>(shiftPtr + sOff)) {
                    store<f64>(shiftPtr + sOff, avail);
                  }
                }
              }
            }
            cur = load<i32>(alignPtr + ((cur as usize) << 2));
            if (cur == b) break;
          }

          store<u8>(placedPtr + (b as usize), 2);
          sp--;
        } else {
          store<i32>(stackCurWPtr + topOff, nextW);
        }
      }
    }
  }

  // 4. Materialize coordinates (negate for right-to-left passes)
  for (let v: i32 = 0; v < numNodes; v++) {
    const r = load<i32>(rootPtr + ((v as usize) << 2));
    const s = load<i32>(sinkPtr + ((r as usize) << 2));
    const sh = load<f64>(shiftPtr + ((s as usize) << 3));
    const val = load<f64>(xBlockPtr + ((r as usize) << 3)) + (sh < INF_F64 ? sh : 0.0);
    store<f64>(outSecPtr + ((v as usize) << 3), leftToRight ? val : -val);
  }
}

/**
 * Assigns 2D center coordinates `(outXPtr[v], outYPtr[v])` for all `numNodes` nodes
 * using primary-axis layer accumulation and 4-sweep Brandes-Köpf balanced median
 * coordinate placement on the secondary axis.
 *
 * Inputs:
 * - `numNodes`: number of nodes (`0..numNodes-1`).
 * - `numLayers`: number of layers (`maxLayer + 1`).
 * - `layersPtr`: `i32[numNodes]` layer index per node.
 * - `orderPtr`: `i32[numNodes]` node IDs ordered within layers `0..numLayers-1`.
 * - `layerOffsetsPtr`: `i32[numLayers + 1]` layer slice offsets into `orderPtr`.
 * - `outRowPtr`: `i32[numNodes + 1]` CSR outgoing row offsets (or `0` if no edges).
 * - `outColsPtr`: `i32[numEdges]` CSR outgoing target node IDs (or `0` if no edges).
 * - `nodeWidthsPtr`: `f64[numNodes]` node widths.
 * - `nodeHeightsPtr`: `f64[numNodes]` node heights.
 * - `ranksep`: primary-axis spacing between adjacent layers.
 * - `nodesep`: secondary-axis spacing between adjacent nodes within a layer.
 * - `rankdir`: layout direction (`0 = LR`, `1 = TB`, `2 = RL`, `3 = BT`).
 *
 * Outputs:
 * - `outXPtr`: `f64[numNodes]` node center X coordinates.
 * - `outYPtr`: `f64[numNodes]` node center Y coordinates.
 *
 * Returns `numNodes` placed, or `0` if `numNodes <= 0 || numLayers <= 0`.
 */
export function diagram_sugiyama_assign_coords(
  numNodes: i32,
  numLayers: i32,
  layersPtr: usize,
  orderPtr: usize,
  layerOffsetsPtr: usize,
  outRowPtr: usize,
  outColsPtr: usize,
  nodeWidthsPtr: usize,
  nodeHeightsPtr: usize,
  ranksep: f64,
  nodesep: f64,
  rankdir: i32,
  outXPtr: usize,
  outYPtr: usize
): i32 {
  if (
    numNodes <= 0 ||
    numLayers <= 0 ||
    layersPtr == 0 ||
    orderPtr == 0 ||
    layerOffsetsPtr == 0 ||
    nodeWidthsPtr == 0 ||
    nodeHeightsPtr == 0 ||
    outXPtr == 0 ||
    outYPtr == 0
  ) {
    return 0;
  }

  const rSep = ranksep > 0.0 ? ranksep : 0.0;
  const nSep = nodesep > 0.0 ? nodesep : 0.0;
  const horizontal = rankdir == 0 || rankdir == 2; // LR or RL
  const reversed = rankdir == 2 || rankdir == 3; // RL or BT

  // 1. Primary-axis coordinates per layer and secondary-axis node dimensions
  const primaryCenterPtr = atomicChunkAlloc((numLayers << 3) as u32) as usize; // f64[numLayers]
  const secDimPtr = atomicChunkAlloc((numNodes << 3) as u32) as usize; // f64[numNodes]
  const posInLayerPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize; // i32[numNodes]

  for (let v: i32 = 0; v < numNodes; v++) {
    let w = load<f64>(nodeWidthsPtr + ((v as usize) << 3));
    let h = load<f64>(nodeHeightsPtr + ((v as usize) << 3));
    if (w < 0.0) w = 0.0;
    if (h < 0.0) h = 0.0;
    store<f64>(secDimPtr + ((v as usize) << 3), horizontal ? h : w);
  }

  let curPrimary: f64 = 0.0;
  for (let rIdx: i32 = 0; rIdx < numLayers; rIdx++) {
    const r = reversed ? numLayers - 1 - rIdx : rIdx;
    const lStart = load<i32>(layerOffsetsPtr + ((r as usize) << 2));
    const lEnd = load<i32>(layerOffsetsPtr + (((r + 1) as usize) << 2));
    let thickness: f64 = 0.0;
    for (let idx = lStart; idx < lEnd; idx++) {
      const v = load<i32>(orderPtr + ((idx as usize) << 2));
      store<i32>(posInLayerPtr + ((v as usize) << 2), idx - lStart);
      let w = load<f64>(nodeWidthsPtr + ((v as usize) << 3));
      let h = load<f64>(nodeHeightsPtr + ((v as usize) << 3));
      if (w < 0.0) w = 0.0;
      if (h < 0.0) h = 0.0;
      const pDim = horizontal ? w : h;
      if (pDim > thickness) thickness = pDim;
    }
    store<f64>(primaryCenterPtr + ((r as usize) << 3), curPrimary + thickness * 0.5);
    curPrimary += thickness + rSep;
  }

  // 2. Build undirected adjacent-layer neighbor CSRs: upAdj (layer - 1) & downAdj (layer + 1)
  const upRowPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;
  const downRowPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;
  let upEdgeCount: i32 = 0;
  let downEdgeCount: i32 = 0;

  if (outRowPtr != 0 && outColsPtr != 0) {
    for (let u: i32 = 0; u < numNodes; u++) {
      const lu = load<i32>(layersPtr + ((u as usize) << 2));
      const start = load<i32>(outRowPtr + ((u as usize) << 2));
      const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
      for (let e = start; e < end; e++) {
        const v = load<i32>(outColsPtr + ((e as usize) << 2));
        if (v < 0 || v >= numNodes || v == u) continue;
        const lv = load<i32>(layersPtr + ((v as usize) << 2));
        if (lv == lu + 1) {
          // u in r, v in r+1 -> u has down neighbor v; v has up neighbor u
          const uOff = ((u + 1) as usize) << 2;
          const vOff = ((v + 1) as usize) << 2;
          store<i32>(downRowPtr + uOff, load<i32>(downRowPtr + uOff) + 1);
          store<i32>(upRowPtr + vOff, load<i32>(upRowPtr + vOff) + 1);
          downEdgeCount++;
          upEdgeCount++;
        } else if (lv == lu - 1) {
          // v in r-1, u in r -> u has up neighbor v; v has down neighbor u
          const uOff = ((u + 1) as usize) << 2;
          const vOff = ((v + 1) as usize) << 2;
          store<i32>(upRowPtr + uOff, load<i32>(upRowPtr + uOff) + 1);
          store<i32>(downRowPtr + vOff, load<i32>(downRowPtr + vOff) + 1);
          upEdgeCount++;
          downEdgeCount++;
        }
      }
    }
  }

  for (let v: i32 = 1; v <= numNodes; v++) {
    const prevUp = load<i32>(upRowPtr + (((v - 1) as usize) << 2));
    const curUp = load<i32>(upRowPtr + ((v as usize) << 2));
    store<i32>(upRowPtr + ((v as usize) << 2), prevUp + curUp);

    const prevDown = load<i32>(downRowPtr + (((v - 1) as usize) << 2));
    const curDown = load<i32>(downRowPtr + ((v as usize) << 2));
    store<i32>(downRowPtr + ((v as usize) << 2), prevDown + curDown);
  }

  const upColsPtr =
    upEdgeCount > 0
      ? (atomicChunkAlloc((upEdgeCount << 2) as u32) as usize)
      : 0;
  const downColsPtr =
    downEdgeCount > 0
      ? (atomicChunkAlloc((downEdgeCount << 2) as u32) as usize)
      : 0;
  const upCursorPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;
  const downCursorPtr = atomicChunkAlloc(((numNodes + 1) << 2) as u32) as usize;
  memory.copy(upCursorPtr, upRowPtr, ((numNodes + 1) as usize) << 2);
  memory.copy(downCursorPtr, downRowPtr, ((numNodes + 1) as usize) << 2);

  if (outRowPtr != 0 && outColsPtr != 0 && (upEdgeCount > 0 || downEdgeCount > 0)) {
    for (let u: i32 = 0; u < numNodes; u++) {
      const lu = load<i32>(layersPtr + ((u as usize) << 2));
      const start = load<i32>(outRowPtr + ((u as usize) << 2));
      const end = load<i32>(outRowPtr + (((u + 1) as usize) << 2));
      for (let e = start; e < end; e++) {
        const v = load<i32>(outColsPtr + ((e as usize) << 2));
        if (v < 0 || v >= numNodes || v == u) continue;
        const lv = load<i32>(layersPtr + ((v as usize) << 2));
        if (lv == lu + 1) {
          const dOff = (u as usize) << 2;
          const dIdx = load<i32>(downCursorPtr + dOff);
          store<i32>(downCursorPtr + dOff, dIdx + 1);
          store<i32>(downColsPtr + ((dIdx as usize) << 2), v);

          const uOff = (v as usize) << 2;
          const uIdx = load<i32>(upCursorPtr + uOff);
          store<i32>(upCursorPtr + uOff, uIdx + 1);
          store<i32>(upColsPtr + ((uIdx as usize) << 2), u);
        } else if (lv == lu - 1) {
          const uOff = (u as usize) << 2;
          const uIdx = load<i32>(upCursorPtr + uOff);
          store<i32>(upCursorPtr + uOff, uIdx + 1);
          store<i32>(upColsPtr + ((uIdx as usize) << 2), v);

          const dOff = (v as usize) << 2;
          const dIdx = load<i32>(downCursorPtr + dOff);
          store<i32>(downCursorPtr + dOff, dIdx + 1);
          store<i32>(downColsPtr + ((dIdx as usize) << 2), u);
        }
      }
    }
  }

  // Sort each node's up/down neighbor slice ascending by posInLayer (using posInLayerPtr as f64? No, simple sort or posF64!)
  const posF64Ptr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  for (let v: i32 = 0; v < numNodes; v++) {
    store<f64>(posF64Ptr + ((v as usize) << 3), <f64>load<i32>(posInLayerPtr + ((v as usize) << 2)));
  }
  const maxAdjLen = upEdgeCount > downEdgeCount ? upEdgeCount : downEdgeCount;
  const tmpAdjPtr =
    maxAdjLen > 0 ? (atomicChunkAlloc((maxAdjLen << 2) as u32) as usize) : 0;

  if (upColsPtr != 0) {
    for (let v: i32 = 0; v < numNodes; v++) {
      const s = load<i32>(upRowPtr + ((v as usize) << 2));
      const e = load<i32>(upRowPtr + (((v + 1) as usize) << 2));
      if (e - s > 1) {
        mergeSortByNodeKey(upColsPtr + ((s as usize) << 2), tmpAdjPtr, e - s, posF64Ptr);
      }
    }
  }
  if (downColsPtr != 0) {
    for (let v: i32 = 0; v < numNodes; v++) {
      const s = load<i32>(downRowPtr + ((v as usize) << 2));
      const e = load<i32>(downRowPtr + (((v + 1) as usize) << 2));
      if (e - s > 1) {
        mergeSortByNodeKey(downColsPtr + ((s as usize) << 2), tmpAdjPtr, e - s, posF64Ptr);
      }
    }
  }

  // 3. Run 4 Brandes-Köpf passes: UL (0), UR (1), DL (2), DR (3)
  const layout0Ptr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  const layout1Ptr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  const layout2Ptr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  const layout3Ptr = atomicChunkAlloc((numNodes << 3) as u32) as usize;

  const rootPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize;
  const alignPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize;
  const sinkPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize;
  const shiftPtr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  const xBlockPtr = atomicChunkAlloc((numNodes << 3) as u32) as usize;
  const placedPtr = atomicChunkAlloc(numNodes as u32) as usize;
  const stackRootPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize;
  const stackCurWPtr = atomicChunkAlloc((numNodes << 2) as u32) as usize;

  runBrandesKopfPass(
    numNodes, numLayers, true, true,
    layersPtr, orderPtr, layerOffsetsPtr, posInLayerPtr,
    upRowPtr, upColsPtr, secDimPtr, nSep,
    rootPtr, alignPtr, sinkPtr, shiftPtr, xBlockPtr, placedPtr, stackRootPtr, stackCurWPtr,
    layout0Ptr
  );
  runBrandesKopfPass(
    numNodes, numLayers, true, false,
    layersPtr, orderPtr, layerOffsetsPtr, posInLayerPtr,
    upRowPtr, upColsPtr, secDimPtr, nSep,
    rootPtr, alignPtr, sinkPtr, shiftPtr, xBlockPtr, placedPtr, stackRootPtr, stackCurWPtr,
    layout1Ptr
  );
  runBrandesKopfPass(
    numNodes, numLayers, false, true,
    layersPtr, orderPtr, layerOffsetsPtr, posInLayerPtr,
    downRowPtr, downColsPtr, secDimPtr, nSep,
    rootPtr, alignPtr, sinkPtr, shiftPtr, xBlockPtr, placedPtr, stackRootPtr, stackCurWPtr,
    layout2Ptr
  );
  runBrandesKopfPass(
    numNodes, numLayers, false, false,
    layersPtr, orderPtr, layerOffsetsPtr, posInLayerPtr,
    downRowPtr, downColsPtr, secDimPtr, nSep,
    rootPtr, alignPtr, sinkPtr, shiftPtr, xBlockPtr, placedPtr, stackRootPtr, stackCurWPtr,
    layout3Ptr
  );

  // 4. Align the 4 layouts to the minimum-width layout
  let minB0: f64 = INF_F64, maxB0: f64 = -INF_F64;
  let minB1: f64 = INF_F64, maxB1: f64 = -INF_F64;
  let minB2: f64 = INF_F64, maxB2: f64 = -INF_F64;
  let minB3: f64 = INF_F64, maxB3: f64 = -INF_F64;

  for (let v: i32 = 0; v < numNodes; v++) {
    const vOff = (v as usize) << 3;
    const halfDim = 0.5 * load<f64>(secDimPtr + vOff);

    const x0 = load<f64>(layout0Ptr + vOff);
    if (x0 - halfDim < minB0) minB0 = x0 - halfDim;
    if (x0 + halfDim > maxB0) maxB0 = x0 + halfDim;

    const x1 = load<f64>(layout1Ptr + vOff);
    if (x1 - halfDim < minB1) minB1 = x1 - halfDim;
    if (x1 + halfDim > maxB1) maxB1 = x1 + halfDim;

    const x2 = load<f64>(layout2Ptr + vOff);
    if (x2 - halfDim < minB2) minB2 = x2 - halfDim;
    if (x2 + halfDim > maxB2) maxB2 = x2 + halfDim;

    const x3 = load<f64>(layout3Ptr + vOff);
    if (x3 - halfDim < minB3) minB3 = x3 - halfDim;
    if (x3 + halfDim > maxB3) maxB3 = x3 + halfDim;
  }

  const w0 = maxB0 - minB0;
  const w1 = maxB1 - minB1;
  const w2 = maxB2 - minB2;
  const w3 = maxB3 - minB3;

  let refMin = minB0;
  let refMax = maxB0;
  let bestW = w0;
  if (w1 < bestW) { bestW = w1; refMin = minB1; refMax = maxB1; }
  if (w2 < bestW) { bestW = w2; refMin = minB2; refMax = maxB2; }
  if (w3 < bestW) { refMin = minB3; refMax = maxB3; }

  const delta0 = refMin - minB0;
  const delta1 = refMax - maxB1;
  const delta2 = refMin - minB2;
  const delta3 = refMax - maxB3;

  // 5. Balanced median of the 4 aligned coordinates per node (store temporarily in posF64Ptr)
  let secMin: f64 = INF_F64;
  let secMax: f64 = -INF_F64;

  for (let v: i32 = 0; v < numNodes; v++) {
    const vOff = (v as usize) << 3;
    let a = load<f64>(layout0Ptr + vOff) + delta0;
    let b = load<f64>(layout1Ptr + vOff) + delta1;
    let c = load<f64>(layout2Ptr + vOff) + delta2;
    let d = load<f64>(layout3Ptr + vOff) + delta3;

    // 4-element sorting network
    let t: f64;
    if (a > b) { t = a; a = b; b = t; }
    if (c > d) { t = c; c = d; d = t; }
    if (a > c) { t = a; a = c; c = t; }
    if (b > d) { t = b; b = d; d = t; }
    if (b > c) { t = b; b = c; c = t; }

    const med = (b + c) * 0.5;
    store<f64>(posF64Ptr + vOff, med);
  }

  // 6. Final strict non-overlap sweep per layer and secondary-axis centering
  for (let r: i32 = 0; r < numLayers; r++) {
    const lStart = load<i32>(layerOffsetsPtr + ((r as usize) << 2));
    const lEnd = load<i32>(layerOffsetsPtr + (((r + 1) as usize) << 2));
    for (let idx = lStart; idx < lEnd; idx++) {
      const v = load<i32>(orderPtr + ((idx as usize) << 2));
      const vOff = (v as usize) << 3;
      let cur = load<f64>(posF64Ptr + vOff);
      const dimV = load<f64>(secDimPtr + vOff);
      if (idx > lStart) {
        const prev = load<i32>(orderPtr + (((idx - 1) as usize) << 2));
        const pOff = (prev as usize) << 3;
        const minCur =
          load<f64>(posF64Ptr + pOff) +
          0.5 * load<f64>(secDimPtr + pOff) +
          nSep +
          0.5 * dimV;
        if (cur < minCur) {
          cur = minCur;
          store<f64>(posF64Ptr + vOff, cur);
        }
      }
      if (cur - 0.5 * dimV < secMin) secMin = cur - 0.5 * dimV;
      if (cur + 0.5 * dimV > secMax) secMax = cur + 0.5 * dimV;
    }
  }

  const secCenterShift = secMin < INF_F64 ? -0.5 * (secMin + secMax) : 0.0;

  // 7. Write final (x, y) center coordinates
  for (let v: i32 = 0; v < numNodes; v++) {
    const vOff = (v as usize) << 3;
    const lv = load<i32>(layersPtr + ((v as usize) << 2));
    const pPos = load<f64>(primaryCenterPtr + ((lv as usize) << 3));
    const sPos = load<f64>(posF64Ptr + vOff) + secCenterShift;

    if (horizontal) {
      store<f64>(outXPtr + vOff, pPos);
      store<f64>(outYPtr + vOff, sPos);
    } else {
      store<f64>(outXPtr + vOff, sPos);
      store<f64>(outYPtr + vOff, pPos);
    }
  }

  atomicChunkFree(primaryCenterPtr);
  atomicChunkFree(secDimPtr);
  atomicChunkFree(posInLayerPtr);
  atomicChunkFree(upRowPtr);
  atomicChunkFree(downRowPtr);
  if (upColsPtr != 0) atomicChunkFree(upColsPtr);
  if (downColsPtr != 0) atomicChunkFree(downColsPtr);
  atomicChunkFree(upCursorPtr);
  atomicChunkFree(downCursorPtr);
  atomicChunkFree(posF64Ptr);
  if (tmpAdjPtr != 0) atomicChunkFree(tmpAdjPtr);
  atomicChunkFree(layout0Ptr);
  atomicChunkFree(layout1Ptr);
  atomicChunkFree(layout2Ptr);
  atomicChunkFree(layout3Ptr);
  atomicChunkFree(rootPtr);
  atomicChunkFree(alignPtr);
  atomicChunkFree(sinkPtr);
  atomicChunkFree(shiftPtr);
  atomicChunkFree(xBlockPtr);
  atomicChunkFree(placedPtr);
  atomicChunkFree(stackRootPtr);
  atomicChunkFree(stackCurWPtr);

  return numNodes;
}
