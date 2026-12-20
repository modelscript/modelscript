// SPDX-License-Identifier: AGPL-3.0-or-later
// Memory namespace barrel (`@modelscript/std/mem`).
export {
  Alloc,
  Arena,
  Scratch,
  ScratchGuard,
  alloc,
  allocInPool,
  allocInPoolUninit,
  allocUninit,
  arenaAllocatedBytes,
  arenaInit,
  scratchAlloc,
  scratchAllocPool,
  scratchAllocPoolUninit,
  scratchAllocUninit,
  scratchAllocatedBytes,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
  setScratchPoisonOnReset,
} from "./arena";
export { Heap, HeapAllocator } from "./heap";
export { SlabAllocator } from "./slab";
export { Box } from "./box";
export {
  RC_FLAG_HAS_DTOR,
  RC_FLAG_RAW_DTOR,
  Weak,
  rcAlloc,
  rcAllocDtor,
  rcHasDtor,
  rcRelease,
  rcResetReuseCount,
  rcRetain,
  rcReuseCount,
  rcReuseOrAlloc,
  rcSetRawDtor,
  rcStrongCount,
  rcWeakCount,
  rcWeakRelease,
  rcWeakRetain,
  rcWeakUpgrade,
} from "./rc";
export {
  regionActiveDepth,
  regionAlloc,
  regionAllocUninit,
  regionAllocatedBytes,
  regionEnter,
  regionExit,
} from "./region";
export {
  alignUpUsize,
  bytesEqual,
  bytesSliceEqual,
  compareBytes,
  copyBytes,
  cStringLength,
  fillBytes,
  findByte,
  isValidSliceRange,
  moveBytes,
  swapBytes,
  zeroBytes,
} from "./bytes";
export { Allocator, ArenaAllocator, CountingAllocator, ScratchAllocator } from "./allocator";
