// SPDX-License-Identifier: AGPL-3.0-or-later
// Segmented/chunked u32 vector (1024 elements per 4KB chunk) that grows without realloc-copying elements.

import { Allocator, allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

const CHUNK_SHIFT: i32 = 10;
const CHUNK_SIZE: i32 = 1024;
const CHUNK_MASK: i32 = 1023;

function cvAlloc(a: Allocator, bytes: i32): usize {
  if ((a as usize) != 0) return allocBytes(a, bytes);
  return stdAlloc(bytes);
}

export struct ChunkedVecU32 {
  len: i32;
  chunkCount: i32;
  chunkCap: i32;
  chunksPtr: ptr<usize>;
  allocPtr: Allocator;
}

export function chunkedVecU32New(a: Allocator, initChunks: i32): ChunkedVecU32 {
  let cCap: i32 = initChunks if initChunks > 8 else 8;
  let v: ChunkedVecU32 = cvAlloc(a, sizeof(ChunkedVecU32)) as ChunkedVecU32;
  v.len = 0;
  v.chunkCount = 0;
  v.chunkCap = cCap;
  v.allocPtr = a;
  v.chunksPtr = cvAlloc(a, cCap * 8) as ptr<usize>;
  return v;
}

function chunkedVecU32EnsureChunk(v: ChunkedVecU32, cIdx: i32): void {
  if (cIdx < v.chunkCount) return;
  if (cIdx >= v.chunkCap) {
    let newCap: i32 = v.chunkCap * 2;
    while (newCap <= cIdx) newCap *= 2;
    let newDir: ptr<usize> = cvAlloc(v.allocPtr, newCap * 8) as ptr<usize>;
    for (i in 0..v.chunkCount) {
      newDir[i] = v.chunksPtr[i];
    }
    v.chunksPtr = newDir;
    v.chunkCap = newCap;
  }
  while (v.chunkCount <= cIdx) {
    v.chunksPtr[v.chunkCount] = cvAlloc(v.allocPtr, CHUNK_SIZE * 4);
    v.chunkCount += 1;
  }
}

export function chunkedVecU32Push(v: ChunkedVecU32, val: u32): i32 {
  let idx: i32 = v.len;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  chunkedVecU32EnsureChunk(v, cIdx);
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  chunk[off] = val;
  v.len = idx + 1;
  return idx;
}

export function chunkedVecU32Get(v: ChunkedVecU32, idx: i32): u32 {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return 0u32;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  return chunk[off];
}

export function chunkedVecU32Set(v: ChunkedVecU32, idx: i32, val: u32): void {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  chunk[off] = val;
}

export function chunkedVecU32Len(v: ChunkedVecU32): i32 {
  return v.len if (v as usize) != 0 else 0;
}

export function chunkedVecU32Clear(v: ChunkedVecU32): void {
  if ((v as usize) == 0) return;
  v.len = 0;
}
