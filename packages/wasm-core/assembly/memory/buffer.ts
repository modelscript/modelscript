// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared growable heap scratch buffer helper using a 16-byte `(ptr: usize, cap: usize)` slot.
 */

@inline
export function ensureScratchSlot(slotPtr: usize, bytes: usize): usize {
  const curBytes = load<usize>(slotPtr + sizeof<usize>());
  let ptr = load<usize>(slotPtr);
  if (bytes > curBytes) {
    if (ptr != 0) {
      heap.free(ptr);
    }
    ptr = heap.alloc(bytes);
    if (ptr == 0) {
      store<usize>(slotPtr, 0);
      store<usize>(slotPtr + sizeof<usize>(), 0);
      return 0;
    }
    store<usize>(slotPtr, ptr);
    store<usize>(slotPtr + sizeof<usize>(), bytes);
  }
  return ptr;
}
