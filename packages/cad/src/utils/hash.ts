// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — 32-bit FNV-1a hash utilities.
 */

import { fnv1a32 as runtimeFnv1a32 } from "@modelscript/runtime";

export const FNV1A_OFFSET_32 = 0x811c9dc5;
export const FNV1A_PRIME_32 = 0x01000193;

/** Computes an unsigned 32-bit FNV-1a hash over UTF-16 code units of `str`. */
export function fnv1a32(str: string, seed: number = FNV1A_OFFSET_32): number {
  if (seed === FNV1A_OFFSET_32) {
    return runtimeFnv1a32(str);
  }
  let h = seed;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, FNV1A_PRIME_32);
  }
  return h >>> 0;
}

/** Computes a compact base-36 32-bit FNV-1a digest of `str`. */
export function fnv1a32Base36(str: string): string {
  return runtimeFnv1a32(str).toString(36);
}
