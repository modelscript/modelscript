// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc, atomicChunkFree } from "./array";

/**
 * Shared dynamic buffer resize helpers for arena-allocated and heap-allocated buffers.
 */

@inline
export function growAtomicBuffer(oldPtr: usize, oldBytes: usize, newBytes: usize): usize {
  const newPtr = atomicChunkAlloc(newBytes as u32) as usize;
  if (oldPtr != 0) {
    if (oldBytes > 0 && newPtr != 0) {
      memory.copy(newPtr, oldPtr, oldBytes);
    }
    atomicChunkFree(oldPtr);
  }
  return newPtr;
}

@inline
export function growHeapI32Buf(ptr: usize, usedLen: u32, newCap: u32): usize {
  const nextPtr = heap.alloc((newCap as usize) << 2);
  if (usedLen > 0) {
    memory.copy(nextPtr, ptr, (usedLen as usize) << 2);
  }
  heap.free(ptr);
  return nextPtr;
}

@inline
export function growHeapF64Buf(ptr: usize, usedLen: u32, newCap: u32): usize {
  const nextPtr = heap.alloc((newCap as usize) << 3);
  if (usedLen > 0) {
    memory.copy(nextPtr, ptr, (usedLen as usize) << 3);
  }
  heap.free(ptr);
  return nextPtr;
}
