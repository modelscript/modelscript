// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical global linear-memory arena facade for std/ modules (Stage-0 & Tier-1 compatible).
import {
  alloc,
  arenaInit,
  arenaMark,
  arenaReset,
  scratchAlloc,
  scratchMark,
} from "../../stage0/arena";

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

export fn stdScratchAlloc(bytes: i32): usize {
  return scratchAlloc(bytes);
}

export fn stdScratchMark(): usize {
  return scratchMark();
}
