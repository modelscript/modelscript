// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Deferred (lazy) CST node descriptor slab for GLR parsing.
 *
 * Keeps speculative GLR descriptor allocation cleanly decoupled from `gss.ts` and
 * `loop-actions.ts` without cyclic module initialization dependencies.
 */

import { atomicChunkAlloc, getNodeFlags, setNodeFlags, FLAG_FRAGILE } from "../../arena";
import { UnmanagedInt32Array, UnmanagedUint32Array, ChunkedUint32Array, createChunkedUint32Array } from "../../core/array";
import { MAX_CHILD_NODES } from "../engine";

/** High-bit tag distinguishing deferred descriptor handles from arena CST pointers (< 2 GiB). */
export const DEFERRED_TAG: u32 = 0x80000000;
export const DEFERRED_INDEX_MASK: u32 = 0x7fffffff;
export const DEF_FLAG_FRAGILE: u32 = 0x100;

export const DEFERRED_MAX_DESCS: u32 = 32768;
export const DEFERRED_MAX_CHILDREN: u32 = 131072;

export let t_defProd: UnmanagedInt32Array = changetype<UnmanagedInt32Array>(0);
export let t_defBottomState: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defMeta: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defLookahead: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defChildOff: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defChildCount: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defMatPtr: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defScannerState: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defRefCount: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defChildren: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_defMatScratch: UnmanagedInt32Array = changetype<UnmanagedInt32Array>(0);
export let t_defWorkIdx: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_defWorkPhase: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);

export let g_defCount: u32 = 0;
let g_defChildTop: u32 = 0;

export function ensureDeferredBuffers(): void {
  if (changetype<usize>(t_defProd) != 0) return;
  t_defProd = changetype<UnmanagedInt32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defBottomState = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defMeta = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defLookahead = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defChildOff = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defChildCount = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defMatPtr = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defScannerState = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defRefCount = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_DESCS * 4));
  t_defChildren = changetype<UnmanagedUint32Array>(atomicChunkAlloc(DEFERRED_MAX_CHILDREN * 4));
  t_defMatScratch = changetype<UnmanagedInt32Array>(atomicChunkAlloc((MAX_CHILD_NODES as u32) * 4));
  t_defWorkIdx = createChunkedUint32Array(4096);
  t_defWorkPhase = createChunkedUint32Array(4096);
}

@inline
export function isDeferredNode(ref: u32): bool {
  return (ref & DEFERRED_TAG) != 0;
}

@inline
export function resetDeferredPool(): void {
  g_defCount = 0;
  g_defChildTop = 0;
}

/**
 * Marks either a real CST node or a deferred descriptor with `FLAG_FRAGILE`.
 */
@inline
export function markNodeFragile(ref: u32): void {
  if (ref == 0) return;
  if ((ref & DEFERRED_TAG) != 0) {
    let idx = ref & DEFERRED_INDEX_MASK;
    if (idx < g_defCount) {
      t_defMeta[idx] = t_defMeta[idx] | DEF_FLAG_FRAGILE;
      let mat = t_defMatPtr[idx];
      if (mat != 0) {
        setNodeFlags(mat, getNodeFlags(mat) | FLAG_FRAGILE);
      }
    }
  } else {
    setNodeFlags(ref, getNodeFlags(ref) | FLAG_FRAGILE);
  }
}

/**
 * Records a deferred reduction descriptor and returns its tagged handle (`DEFERRED_TAG | idx`),
 * or `0` if the descriptor slab is full so the caller can fall back to eager CST construction.
 */
export function allocDeferredNode(
  reduceProd: i32,
  childNodes: UnmanagedInt32Array,
  childOffset: i32,
  actualCount: i32,
  bottomState: i32,
  balanceHash: u32,
  isFragile: bool,
  reduceLookahead: u32,
  scannerState: u32 = 0
): u32 {
  ensureDeferredBuffers();
  let countU: u32 = actualCount > 0 ? (actualCount as u32) : 0;
  if (g_defCount >= DEFERRED_MAX_DESCS || g_defChildTop + countU > DEFERRED_MAX_CHILDREN) {
    return 0;
  }

  let idx = g_defCount++;
  let childOff = g_defChildTop;
  g_defChildTop += countU;

  t_defProd[idx] = reduceProd;
  t_defBottomState[idx] = bottomState as u32;
  t_defMeta[idx] = (balanceHash & 0xff) | (isFragile ? DEF_FLAG_FRAGILE : 0);
  t_defLookahead[idx] = reduceLookahead;
  t_defChildOff[idx] = childOff;
  t_defChildCount[idx] = countU;
  t_defMatPtr[idx] = 0;
  t_defScannerState[idx] = scannerState;
  t_defRefCount[idx] = 0;

  for (let k: u32 = 0; k < countU; k++) {
    let ch = childNodes[childOffset + (k as i32)] as u32;
    t_defChildren[childOff + k] = ch;
    if ((ch & DEFERRED_TAG) != 0) {
      let cIdx = ch & DEFERRED_INDEX_MASK;
      if (cIdx < g_defCount) {
        t_defRefCount[cIdx] = t_defRefCount[cIdx] + 1;
      }
    }
  }

  return DEFERRED_TAG | idx;
}
