// SPDX-License-Identifier: AGPL-3.0-or-later
// Memory namespace barrel (`@modelscript/std/mem`).
export {
  Alloc,
  Arena,
  Scratch,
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
} from "./arena";
export { Heap, HeapAllocator } from "./heap";
export { Box, Rc } from "./box";
export {
  Weak,
  rcAlloc,
  rcAllocDtor,
  rcRelease,
  rcRetain,
  rcSetRawDtor,
  rcStrongCount,
  rcWeakCount,
  rcWeakRelease,
  rcWeakRetain,
  rcWeakUpgrade,
} from "./rc";
export {
  bytesEqual,
  bytesSliceEqual,
  compareBytes,
  copyBytes,
  cStringLength,
  fillBytes,
  findByte,
  moveBytes,
  swapBytes,
  zeroBytes,
} from "./bytes";
export { Allocator } from "./allocator";
