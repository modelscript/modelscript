// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical global linear-memory arena facade for std/ modules (Stage-0 & Tier-1 compatible).
import {
  alloc,
  arenaAllocCount,
  arenaCurrentBytes,
  arenaInit,
  arenaMark,
  arenaPeakBytes,
  arenaReset,
  host_eprint,
  host_exec,
  host_print,
  host_read_file,
  host_write_file,
  scratchAlloc,
  scratchMark,
  scratchPeakBytes,
  scratchReset,
  sliceEq,
} from "../../stage0/arena";

export function stdSliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return sliceEq(aPtr, aLen, bPtr, bLen);
}

export function stdAlloc(bytes: i32): usize {
  return alloc(bytes);
}

export function stdArenaInit(pages: i32): void {
  arenaInit(pages);
}

export function stdArenaMark(): usize {
  return arenaMark();
}

export function stdArenaReset(mark: usize): void {
  arenaReset(mark);
}

export function stdArenaCurrentBytes(): usize {
  return arenaCurrentBytes();
}

export function stdArenaPeakBytes(): usize {
  return arenaPeakBytes();
}

export function stdArenaAllocCount(): i32 {
  return arenaAllocCount();
}

export function stdScratchAlloc(bytes: i32): usize {
  return scratchAlloc(bytes);
}

export function stdScratchMark(): usize {
  return scratchMark();
}

export function stdScratchPeakBytes(): usize {
  return scratchPeakBytes();
}

export function stdScratchReset(mark: usize): void {
  scratchReset(mark);
}

export function stdHostPrint(ptr: usize, len: i32): void {
  host_print(ptr, len);
}

export function stdHostEprint(ptr: usize, len: i32): void {
  host_eprint(ptr, len);
}

export function stdHostReadFile(pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32 {
  return host_read_file(pathPtr, pathLen, outPtr, maxLen);
}

export function stdHostWriteFile(pathPtr: usize, pathLen: i32, dataPtr: usize, dataLen: i32): i32 {
  return host_write_file(pathPtr, pathLen, dataPtr, dataLen);
}

export function stdHostExec(cmdPtr: usize, cmdLen: i32, outPtr: usize, maxLen: i32): i32 {
  return host_exec(cmdPtr, cmdLen, outPtr, maxLen);
}
