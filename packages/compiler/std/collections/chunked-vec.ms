// SPDX-License-Identifier: AGPL-3.0-or-later
// Segmented/chunked u32 vector (1024 elements per 4KB chunk) that grows without realloc-copying elements.

import { allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

const CHUNK_SHIFT: i32 = 10;
const CHUNK_SIZE: i32 = 1024;
const CHUNK_MASK: i32 = 1023;

function cvAlloc(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return stdAlloc(bytes);
}

export struct ChunkedVecU32 {
  len: i32;
  chunkCount: i32;
  chunkCap: i32;
  chunksPtr: ptr<usize>;
  allocPtr: usize;
}

export fn chunkedVecU32New(allocPtr: usize, initChunks: i32): usize {
  let cCap: i32 = initChunks > 8 ? initChunks : 8;
  let vp: usize = cvAlloc(allocPtr, sizeof(ChunkedVecU32));
  let v: ChunkedVecU32 = changetype<ChunkedVecU32>(vp);
  v.len = 0;
  v.chunkCount = 0;
  v.chunkCap = cCap;
  v.allocPtr = allocPtr;
  v.chunksPtr = cvAlloc(allocPtr, cCap * 8) as ptr<usize>;
  return vp;
}

function chunkedVecU32EnsureChunk(v: ChunkedVecU32, cIdx: i32): void {
  if (cIdx < v.chunkCount) return;
  if (cIdx >= v.chunkCap) {
    let newCap: i32 = v.chunkCap * 2;
    while (newCap <= cIdx) newCap *= 2;
    let newDir: ptr<usize> = cvAlloc(v.allocPtr, newCap * 8) as ptr<usize>;
    for (let i: i32 = 0; i < v.chunkCount; i += 1) {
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

export fn chunkedVecU32Push(vp: usize, val: u32): i32 {
  let v: ChunkedVecU32 = changetype<ChunkedVecU32>(vp);
  let idx: i32 = v.len;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  chunkedVecU32EnsureChunk(v, cIdx);
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  chunk[off] = val;
  v.len = idx + 1;
  return idx;
}

export fn chunkedVecU32Get(vp: usize, idx: i32): u32 {
  if (vp == 0 || idx < 0) return 0 as u32;
  let v: ChunkedVecU32 = changetype<ChunkedVecU32>(vp);
  if (idx >= v.len) return 0 as u32;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  return chunk[off];
}

export fn chunkedVecU32Set(vp: usize, idx: i32, val: u32): void {
  if (vp == 0 || idx < 0) return;
  let v: ChunkedVecU32 = changetype<ChunkedVecU32>(vp);
  if (idx >= v.len) return;
  let cIdx: i32 = idx >> CHUNK_SHIFT;
  let off: i32 = idx & CHUNK_MASK;
  let chunk: ptr<u32> = v.chunksPtr[cIdx] as ptr<u32>;
  chunk[off] = val;
}

export fn chunkedVecU32Len(vp: usize): i32 {
  return vp != 0 ? changetype<ChunkedVecU32>(vp).len : 0;
}

export fn chunkedVecU32Clear(vp: usize): void {
  if (vp == 0) return;
  changetype<ChunkedVecU32>(vp).len = 0;
}
