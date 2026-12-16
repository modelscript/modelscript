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
  scratchAlloc,
  scratchMark,
  scratchPeakBytes,
  sliceEq,
} from "../../stage0/arena";

export fn stdSliceEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return sliceEq(aPtr, aLen, bPtr, bLen);
}

export fn stdAlloc(bytes: i32): usize {
  return alloc(bytes);
}

export fn stdArenaInit(pages: i32): void {
  arenaInit(pages);
}

export fn stdArenaMark(): usize {
  return arenaMark();
}

export fn stdArenaReset(mark: usize): void {
  arenaReset(mark);
}

export fn stdArenaCurrentBytes(): usize {
  return arenaCurrentBytes();
}

export fn stdArenaPeakBytes(): usize {
  return arenaPeakBytes();
}

export fn stdArenaAllocCount(): i32 {
  return arenaAllocCount();
}

export fn stdScratchAlloc(bytes: i32): usize {
  return scratchAlloc(bytes);
}

export fn stdScratchMark(): usize {
  return scratchMark();
}

export fn stdScratchPeakBytes(): usize {
  return scratchPeakBytes();
}
