// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WASM linear-memory bridge, safe 32-bit integer guards, number-theoretic helpers (GCD/LCM),
 * and lexicographic point comparison for Set-Based Graph (SBG) operations.
 */

import { getDefaultWasmExports } from "../../dae/wasm_dae.js";

export interface SbgCoreWasmExports {
  memory: WebAssembly.Memory;
  alloc?: (bytes: number) => number;
  free?: (ptr: number) => void;
  sbg_mdiIntersect?: (aPtr: number, bPtr: number, dims: number, outPtr: number) => number;
  sbg_setCap?: (
    aPtr: number,
    countA: number,
    bPtr: number,
    countB: number,
    dims: number,
    outPtr: number,
    maxOut: number,
  ) => number;
  sbg_compactMdis?: (mdisPtr: number, count: number, dims: number) => number;
  sbg_mdiDiff?: (
    aPtr: number,
    bPtr: number,
    dims: number,
    outPtr: number,
    maxOut: number,
    interScratchPtr: number,
  ) => number;
}

export const SBG_I32_SAFE_LIMIT = 0x3fffffff;

export function isSafeSbgI32(v: number): boolean {
  return Number.isInteger(v) && v >= -SBG_I32_SAFE_LIMIT && v <= SBG_I32_SAFE_LIMIT;
}

export function getSbgCoreWasm(): SbgCoreWasmExports | null {
  const w = getDefaultWasmExports() as SbgCoreWasmExports | null;
  if (!w || !w.memory || typeof w.alloc !== "function" || typeof w.free !== "function") return null;
  return w;
}

export function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x === 0 ? 1 : x;
}

export function lcm(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return Math.abs(Math.trunc((a / gcd(a, b)) * b));
}

export function comparePointsLex(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}
