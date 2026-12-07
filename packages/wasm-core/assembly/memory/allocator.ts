// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared linear-memory alignment and WASM page growth helpers.
 */

@inline
export function align8(v: usize): usize {
  return (v + 7) & ~(<usize>7);
}

export function ensureMemoryEnd(neededBytes: usize): void {
  const curBytes = (<usize>memory.size()) << 16;
  if (neededBytes <= curBytes) return;
  const delta = neededBytes - curBytes;
  const pages = <i32>((delta + 65535) >> 16);
  if (memory.grow(pages) < 0) unreachable();
}
