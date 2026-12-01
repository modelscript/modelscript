// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-dependency deterministic non-cryptographic hashing helpers.
 */

/**
 * Deterministic 32-bit FNV-1a hash for strings (UTF-16 code units) or raw byte buffers.
 */
export function fnv1a32(input: string | Uint8Array): number {
  let hash = 0x811c9dc5;
  if (typeof input === "string") {
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  } else {
    for (let i = 0; i < input.length; i++) {
      hash ^= input[i]!;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return hash >>> 0;
}
