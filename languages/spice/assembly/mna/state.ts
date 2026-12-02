// SPDX-License-Identifier: AGPL-3.0-or-later

import { align8, ensureMemoryEnd } from "../../../../packages/wasm-core/assembly/memory/allocator";
import { luFactorize, luSolve } from "../../../../packages/wasm-core/assembly/linalg/dense";
export { align8, ensureMemoryEnd, luFactorize, luSolve };

// ─────────────────────────────────────────────────────────────────────────────
// Component Kind & Waveform Kind Codes
// ─────────────────────────────────────────────────────────────────────────────

export const KIND_UNKNOWN: u8 = 0;
export const KIND_R: u8 = 1;
export const KIND_C: u8 = 2;
export const KIND_L: u8 = 3;
export const KIND_K: u8 = 4;
export const KIND_D: u8 = 5;
export const KIND_Q: u8 = 6;
export const KIND_M: u8 = 7;
export const KIND_V: u8 = 8;
export const KIND_I: u8 = 9;
export const KIND_E: u8 = 10;
export const KIND_F: u8 = 11;
export const KIND_G: u8 = 12;
export const KIND_H: u8 = 13;

export const WAVE_PULSE: i32 = 1;
export const WAVE_SINE: i32 = 2;
export const WAVE_PWL: i32 = 3;
export const WAVE_EXP: i32 = 4;
export const WAVE_SFFM: i32 = 5;

export const METHOD_TRAPEZOIDAL: i32 = 0;
export const METHOD_EULER: i32 = 1;

export const AC_DEC: i32 = 0;
export const AC_OCT: i32 = 1;
export const AC_LIN: i32 = 2;

export const ANALYSIS_OP: i32 = 0;
export const ANALYSIS_AC: i32 = 1;
export const ANALYSIS_TRAN: i32 = 2;

export const METRIC_VALUE: i32 = 0;
export const METRIC_MIN: i32 = 1;
export const METRIC_MAX: i32 = 2;
export const METRIC_AVG: i32 = 3;
export const METRIC_AC_MAX_DB: i32 = 4;
export const METRIC_AC_MIN_DB: i32 = 5;

export const THERMAL_VOLTAGE_VT: f64 = 0.02585;

// ─────────────────────────────────────────────────────────────────────────────
// Standalone Coalescing Block Allocator (zero host imports)
// Block Header (8 bytes): [payloadBytes: u32, usedFlag: u32]
// ─────────────────────────────────────────────────────────────────────────────

let heapStart: usize = 0;
let heapEnd: usize = 0;

export function initHeap(): void {
  if (heapStart == 0) {
    heapStart = align8(__heap_base + 1024);
    heapEnd = heapStart;
  }
}

export function alloc(bytes: usize): usize {
  initHeap();
  const need: usize = align8(bytes < 8 ? 8 : bytes);

  let cur = heapStart;
  while (cur < heapEnd) {
    let blkSize = <usize>load<u32>(cur);
    const used = load<u32>(cur + 4);
    if (used == 0) {
      // Coalesce contiguous free blocks
      let next = cur + 8 + blkSize;
      while (next < heapEnd && load<u32>(next + 4) == 0) {
        const nextSize = <usize>load<u32>(next);
        blkSize += 8 + nextSize;
        store<u32>(cur, <u32>blkSize);
        next = cur + 8 + blkSize;
      }
      if (blkSize >= need) {
        if (blkSize >= need + 24) {
          const rem = blkSize - need - 8;
          store<u32>(cur, <u32>need);
          store<u32>(cur + 4, 1);
          const split = cur + 8 + need;
          store<u32>(split, <u32>rem);
          store<u32>(split + 4, 0);
        } else {
          store<u32>(cur + 4, 1);
        }
        return cur + 8;
      }
    }
    cur += 8 + blkSize;
  }

  const blk = heapEnd;
  const newEnd = blk + 8 + need;
  ensureMemoryEnd(newEnd);
  store<u32>(blk, <u32>need);
  store<u32>(blk + 4, 1);
  heapEnd = newEnd;
  return blk + 8;
}

export function free(ptr: usize): void {
  if (ptr == 0 || heapStart == 0) return;
  const blk = ptr - 8;
  if (blk < heapStart || blk >= heapEnd) return;
  store<u32>(blk + 4, 0);

  // Reclaim trailing free blocks back to heapEnd
  let cur = heapStart;
  let lastUsedEnd = heapStart;
  while (cur < heapEnd) {
    let blkSize = <usize>load<u32>(cur);
    const used = load<u32>(cur + 4);
    if (used == 0) {
      let next = cur + 8 + blkSize;
      while (next < heapEnd && load<u32>(next + 4) == 0) {
        blkSize += 8 + <usize>load<u32>(next);
        store<u32>(cur, <u32>blkSize);
        next = cur + 8 + blkSize;
      }
    } else {
      lastUsedEnd = cur + 8 + blkSize;
    }
    cur += 8 + blkSize;
  }
  heapEnd = lastUsedEnd;
}

// ─────────────────────────────────────────────────────────────────────────────
// NetlistHeader Accessors (Flat SoA Netlist Layout)
// ─────────────────────────────────────────────────────────────────────────────

@inline export function nlNumComps(p: usize): i32 { return load<i32>(p + 0); }
@inline export function nlNumNodes(p: usize): i32 { return load<i32>(p + 4); }
@inline export function nlNumBranches(p: usize): i32 { return load<i32>(p + 8); }
@inline export function nlTotalSize(p: usize): i32 { return load<i32>(p + 12); }
@inline export function nlKindPtr(p: usize): usize { return <usize>load<u32>(p + 16); }
@inline export function nlNAPtr(p: usize): usize { return <usize>load<u32>(p + 20); }
@inline export function nlNBPtr(p: usize): usize { return <usize>load<u32>(p + 24); }
@inline export function nlNCPtr(p: usize): usize { return <usize>load<u32>(p + 28); }
@inline export function nlNDPtr(p: usize): usize { return <usize>load<u32>(p + 32); }
@inline export function nlBranchIdxPtr(p: usize): usize { return <usize>load<u32>(p + 36); }
@inline export function nlValuePtr(p: usize): usize { return <usize>load<u32>(p + 40); }
@inline export function nlModelParamOffPtr(p: usize): usize { return <usize>load<u32>(p + 44); }
@inline export function nlWaveOffPtr(p: usize): usize { return <usize>load<u32>(p + 48); }
@inline export function nlModelParamsPtr(p: usize): usize { return <usize>load<u32>(p + 52); }
@inline export function nlWaveParamsPtr(p: usize): usize { return <usize>load<u32>(p + 56); }
@inline export function nlIcPtr(p: usize): usize { return <usize>load<u32>(p + 60); }
@inline export function nlHasIc(p: usize): i32 { return load<i32>(p + 64); }

@inline
export function getKind(kindPtr: usize, i: i32): u8 {
  return load<u8>(kindPtr + <usize>i);
}

@inline
export function getI32(arrPtr: usize, i: i32): i32 {
  return load<i32>(arrPtr + (<usize>i << 2));
}

@inline
export function getF64(arrPtr: usize, i: i32): f64 {
  return load<f64>(arrPtr + (<usize>i << 3));
}

@inline
export function setF64(arrPtr: usize, i: i32, v: f64): void {
  store<f64>(arrPtr + (<usize>i << 3), v);
}

@inline
export function zeroF64(ptr: usize, count: i32): void {
  if (count <= 0) return;
  memory.fill(ptr, 0, <usize>count << 3);
}

@inline
export function copyF64(dst: usize, src: usize, count: i32): void {
  if (count <= 0) return;
  memory.copy(dst, src, <usize>count << 3);
}

@inline
export function matAdd(matPtr: usize, stride: i32, r: i32, c: i32, delta: f64): void {
  const idx = r * stride + c;
  const addr = matPtr + (<usize>idx << 3);
  store<f64>(addr, load<f64>(addr) + delta);
}

@inline
export function vecAdd(vecPtr: usize, idx: i32, delta: f64): void {
  const addr = vecPtr + (<usize>idx << 3);
  store<f64>(addr, load<f64>(addr) + delta);
}

