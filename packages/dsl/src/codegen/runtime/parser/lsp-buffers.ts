// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedUint32Array, ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import {
  atomicChunkAlloc,
  atomicChunkFree,
  FLAG_LSP_TRAVERSED,
  getNodeFlags,
  getNodePadding,
  setNodeFlags,
} from "../arena";
import { UnmanagedMap64 } from "../core/hashmap";
import { getExpectedTokensPoolPtr, getExpectedTokensPoolLen } from "./engine";

@inline
export function getEncodingStep(): u32 {
  return 1;
}

// --- LSP Endpoints ---

export let t_lspVisitedNodes: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspVisitedCount: u32 = 0;
export let t_lspVisitedCapacity: u32 = 0;

export let t_lspTraverseStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspOffsetStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspParentStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspStackCapacity: u32 = 0;

export let t_lspFindTraverseStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspFindOffsetStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspFindStackCapacity: u32 = 0;

export let globalAstRoot: u32 = 0;
export let lastParsedAstRoot: u32 = 0;
export function setLastParsedAstRoot(root: u32): void {
  lastParsedAstRoot = root;
}
export let globalEnclosingClassRoot: u32 = 0;
export let globalEnclosingClassNode: u32 = 0;
export let currentLintNode: u32 = 0;
export function lsp_setCurrentLintNode(node: u32): void {
  currentLintNode = node;
}

export let t_nodeOffsetMap: UnmanagedMap64 = changetype<UnmanagedMap64>(0);
export let t_nodeOffsetMapAstRoot: u32 = 0;

export function ensureNodeOffsetMap(): void {
  if (changetype<usize>(t_nodeOffsetMap) == 0) {
    t_nodeOffsetMap = changetype<UnmanagedMap64>(UnmanagedMap64.create(16384));
  }
}

export function clearNodeOffsetCache(): void {
  if (changetype<usize>(t_nodeOffsetMap) != 0) {
    t_nodeOffsetMap.clear();
  }
  t_nodeOffsetMapAstRoot = 0;
}


// --- Binary Serialization ---
export let t_lspBinaryBuffer: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
export let t_lspFlatBinaryBuffer: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspFlatBinaryBufferPtr: u32 = 0;
export let t_lspFlatBinaryCapacity: u32 = 0;

// --- L3 Caching for Folding Ranges & Document Symbols ---
export let t_cachedFoldingRoot: u32 = 0;
export let t_cachedFoldingCount: u32 = 0;
export let t_cachedFoldingBuffer: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);

export let t_cachedSymbolsRoot: u32 = 0;
export let t_cachedSymbolsCount: u32 = 0;
export let t_cachedSymbolsBuffer: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);

export function lsp_invalidateCache(): void {
  t_cachedFoldingRoot = 0;
  t_cachedFoldingCount = 0;
  t_cachedSymbolsRoot = 0;
  t_cachedSymbolsCount = 0;
}


export function lsp_getBinaryBuffer(): u32 {
  if (t_lspFlatBinaryBufferPtr == 0) {
    let newCap: u32 = 50000;
    let newPtr = atomicChunkAlloc(newCap * 4);
    t_lspFlatBinaryBuffer = changetype<UnmanagedUint32Array>(newPtr);
    t_lspFlatBinaryBufferPtr = newPtr as u32;
    t_lspFlatBinaryCapacity = newCap;
  }
  return t_lspFlatBinaryBufferPtr;
}
export function lsp_getBinaryLength(): u32 {
  if (changetype<usize>(t_lspBinaryBuffer) == 0) return 0;
  return t_lspBinaryBuffer.length;
}


export function ensureLspBuffers(): void {
  if (changetype<usize>(t_lspTraverseStack) == 0) {
    t_lspBinaryBuffer = createChunkedUint32Array(50000);
    t_lspStackCapacity = 50000;
    t_lspTraverseStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspStackCapacity * 4));
    t_lspOffsetStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspStackCapacity * 4));
    t_lspParentStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspStackCapacity * 4));

    t_lspVisitedCapacity = 50000;
    t_lspVisitedNodes = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspVisitedCapacity * 4));

    t_lspFindStackCapacity = 50000;
    t_lspFindTraverseStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspFindStackCapacity * 4));
    t_lspFindOffsetStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspFindStackCapacity * 4));
  } else {
    lsp_clearVisited();
    t_lspBinaryBuffer.clear();
  }
}

export function flushBinaryBuffer(): void {
  let len = t_lspBinaryBuffer.length;
  if (len > t_lspFlatBinaryCapacity) {
    let oldPtr = t_lspFlatBinaryBufferPtr as usize;
    let newCap = t_lspFlatBinaryCapacity;
    if (newCap == 0) newCap = 50000;
    while (newCap < len) newCap *= 2;
    let newPtr = atomicChunkAlloc(newCap * 4);
    if (oldPtr != 0) atomicChunkFree(oldPtr);
    t_lspFlatBinaryBuffer = changetype<UnmanagedUint32Array>(newPtr);
    t_lspFlatBinaryBufferPtr = newPtr as u32;
    t_lspFlatBinaryCapacity = newCap;
  }
  t_lspBinaryBuffer.copyToFlat(t_lspFlatBinaryBufferPtr as usize);
}


@inline
export function pushVisitedNode(node: u32): void {
    if (t_lspVisitedCount >= t_lspVisitedCapacity) {
        let newCap = t_lspVisitedCapacity * 2;
        let newPtr = atomicChunkAlloc(newCap * 4);
        let oldPtr = changetype<usize>(t_lspVisitedNodes);
        if (oldPtr != 0) {
          memory.copy(newPtr, oldPtr, t_lspVisitedCapacity * 4);
          atomicChunkFree(oldPtr);
        }
        t_lspVisitedNodes = changetype<UnmanagedUint32Array>(newPtr);
        t_lspVisitedCapacity = newCap;
    }
    t_lspVisitedNodes[t_lspVisitedCount] = node;
    t_lspVisitedCount++;
}

@inline
export function ensureTraverseStack(required: u32): void {
    if (required > t_lspStackCapacity) {
        let newCap = t_lspStackCapacity * 2;
        while (required > newCap && newCap != 0) newCap *= 2;
        if (newCap == 0) newCap = required;
        let newTraverse = atomicChunkAlloc(newCap * 4);
        let newOffset = atomicChunkAlloc(newCap * 4);
        let newParent = atomicChunkAlloc(newCap * 4);
        let oldTraverse = changetype<usize>(t_lspTraverseStack);
        let oldOffset = changetype<usize>(t_lspOffsetStack);
        let oldParent = changetype<usize>(t_lspParentStack);
        if (t_lspStackCapacity > 0 && oldTraverse != 0) {
           memory.copy(newTraverse, oldTraverse, t_lspStackCapacity * 4);
           memory.copy(newOffset, oldOffset, t_lspStackCapacity * 4);
           if (oldParent != 0) {
             memory.copy(newParent, oldParent, t_lspStackCapacity * 4);
           }
        }
        if (oldTraverse != 0) atomicChunkFree(oldTraverse);
        if (oldOffset != 0) atomicChunkFree(oldOffset);
        if (oldParent != 0) atomicChunkFree(oldParent);
        t_lspTraverseStack = changetype<UnmanagedUint32Array>(newTraverse);
        t_lspOffsetStack = changetype<UnmanagedUint32Array>(newOffset);
        t_lspParentStack = changetype<UnmanagedUint32Array>(newParent);
        t_lspStackCapacity = newCap;
    }
}

@inline
export function ensureFindTraverseStack(required: u32): void {
    if (changetype<usize>(t_lspFindTraverseStack) == 0) {
        t_lspFindStackCapacity = 50000;
        t_lspFindTraverseStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspFindStackCapacity * 4));
        t_lspFindOffsetStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(t_lspFindStackCapacity * 4));
    }
    if (required > t_lspFindStackCapacity) {
        let oldTrav = changetype<usize>(t_lspFindTraverseStack);
        let oldOff = changetype<usize>(t_lspFindOffsetStack);
        let newCap = t_lspFindStackCapacity * 2;
        while (newCap < required) newCap *= 2;
        let newTrav = changetype<UnmanagedUint32Array>(atomicChunkAlloc(newCap * 4));
        let newOff = changetype<UnmanagedUint32Array>(atomicChunkAlloc(newCap * 4));
        if (oldTrav != 0) {
            memory.copy(changetype<usize>(newTrav), oldTrav, t_lspFindStackCapacity * 4);
            atomicChunkFree(oldTrav);
        }
        if (oldOff != 0) {
            memory.copy(changetype<usize>(newOff), oldOff, t_lspFindStackCapacity * 4);
            atomicChunkFree(oldOff);
        }
        t_lspFindTraverseStack = newTrav;
        t_lspFindOffsetStack = newOff;
        t_lspFindStackCapacity = newCap;
    }
}

export let t_lspRefFileIds: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspRefDocRoots: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let t_lspRefAllocCap: u32 = 0;

@inline
export function ensureRefBuffers(requiredCap: u32): void {
  if (requiredCap > t_lspRefAllocCap) {
    let oldFiles = changetype<usize>(t_lspRefFileIds);
    let oldRoots = changetype<usize>(t_lspRefDocRoots);
    let newCap: u32 = t_lspRefAllocCap == 0 ? 1024 : t_lspRefAllocCap * 2;
    while (newCap < requiredCap) newCap *= 2;
    t_lspRefFileIds = changetype<UnmanagedUint32Array>(atomicChunkAlloc(newCap * 4));
    t_lspRefDocRoots = changetype<UnmanagedUint32Array>(atomicChunkAlloc(newCap * 4));
    if (oldFiles != 0) atomicChunkFree(oldFiles);
    if (oldRoots != 0) atomicChunkFree(oldRoots);
    t_lspRefAllocCap = newCap;
  }
}

export function lsp_clearVisited(): void {
  let ptr = changetype<usize>(t_lspVisitedNodes);
  for (let i: u32 = 0; i < t_lspVisitedCount; i++) {
    let nodePtr = load<u32>(ptr + (i << 2));
    setNodeFlags(nodePtr, getNodeFlags(nodePtr) & ~FLAG_LSP_TRAVERSED);
  }
  t_lspVisitedCount = 0;
}

@inline export function packOffsetStack(offset: u32, inError: boolean, hasErrorSibling: boolean, hasInsertedSibling: boolean, inTainted: boolean = false): u32 {
  let val = offset & 0x0FFFFFFF;
  if (inError) val |= 0x80000000;
  if (hasErrorSibling) val |= 0x40000000;
  if (hasInsertedSibling) val |= 0x20000000;
  if (inTainted) val |= 0x10000000;
  return val;
}

@inline export function getOffsetFromStack(val: u32): u32 {
  return val & 0x0FFFFFFF;
}

@inline export function getInErrorFromStack(val: u32): boolean {
  return (val >>> 31) == 1;
}

@inline export function getHasErrorSiblingFromStack(val: u32): boolean {
  return (val & 0x40000000) != 0;
}

@inline export function getHasInsertedSiblingFromStack(val: u32): boolean {
  return (val & 0x20000000) != 0;
}

@inline export function getInTaintedFromStack(val: u32): boolean {
  return (val & 0x10000000) != 0;
}


export let lspLastNodeOffset: u32 = 0;

@inline export function getNodeLeadingPad(node: u32): u32 {
  return getNodePadding(node);
}
