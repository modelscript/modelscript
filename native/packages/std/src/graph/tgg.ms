// SPDX-License-Identifier: AGPL-3.0-or-later
// Triple Graph Grammar (TGG) Bidirectional Sync & Losslessness Checker.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export class TggEngine {
  srcKinds: i32*;
  corrKinds: i32*;
  tgtKinds: i32*;
  count: i32;
  cap: i32;
}

export function tggNew(cap: i32): TggEngine {
  let c: i32 = cap if cap > 0 else 64;
  let t = new TggEngine();
  t.cap = c;
  t.count = 0;
  unsafe {
    t.srcKinds = alloc((c as usize) * 4usize) as i32*;
    t.corrKinds = alloc((c as usize) * 4usize) as i32*;
    t.tgtKinds = alloc((c as usize) * 4usize) as i32*;
  }
  return t;
}

export function tggAddRule(t: TggEngine, srcKind: i32, corrKind: i32, tgtKind: i32): bool {
  if (t.count >= t.cap) return false;
  let idx: i32 = t.count;
  unsafe {
    t.srcKinds[idx] = srcKind;
    t.corrKinds[idx] = corrKind;
    t.tgtKinds[idx] = tgtKind;
  }
  t.count = idx + 1;
  return true;
}

// Forward synchronization (Source -> Correspondence + Target).
// Returns -1 if any srcKind is unmapped.
export function tggForward(
  t: TggEngine,
  srcKinds: i32*,
  srcIds: i32*,
  count: i32,
  outTgtKinds: i32*,
  outTgtIds: i32*,
  outCorrKinds: i32*
): i32 {
  if (count < 0) return -1;
  unsafe {
    for (let i: i32 = 0; i < count; i += 1) {
      let sk: i32 = srcKinds[i];
      let matched: bool = false;
      for (let j: i32 = 0; j < t.count; j += 1) {
        if (t.srcKinds[j] == sk) {
          outTgtKinds[i] = t.tgtKinds[j];
          outTgtIds[i] = srcIds[i];
          outCorrKinds[i] = t.corrKinds[j];
          matched = true;
          break;
        }
      }
      if (!matched) return -1;
    }
  }
  return count;
}

// Backward synchronization (Target -> Source).
// Returns -1 if any tgtKind is unmapped.
export function tggBackward(
  t: TggEngine,
  tgtKinds: i32*,
  tgtIds: i32*,
  count: i32,
  outSrcKinds: i32*,
  outSrcIds: i32*
): i32 {
  if (count < 0) return -1;
  unsafe {
    for (let i: i32 = 0; i < count; i += 1) {
      let tk: i32 = tgtKinds[i];
      let matched: bool = false;
      for (let j: i32 = 0; j < t.count; j += 1) {
        if (t.tgtKinds[j] == tk) {
          outSrcKinds[i] = t.srcKinds[j];
          outSrcIds[i] = tgtIds[i];
          matched = true;
          break;
        }
      }
      if (!matched) return -1;
    }
  }
  return count;
}

// Verify forward-backward round-trip bijection preserves every node kind and ID.
export function tggCheckLossless(
  t: TggEngine,
  srcKinds: i32*,
  srcIds: i32*,
  count: i32
): bool {
  if (count < 0) return false;
  let sz: usize = ((count if count > 0 else 1) as usize) * 4usize;
  unsafe {
    let tk = alloc(sz) as i32*;
    let ti = alloc(sz) as i32*;
    let ck = alloc(sz) as i32*;
    let rk = alloc(sz) as i32*;
    let ri = alloc(sz) as i32*;

    if (tggForward(t, srcKinds, srcIds, count, tk, ti, ck) != count) return false;
    if (tggBackward(t, tk, ti, count, rk, ri) != count) return false;

    for (let i: i32 = 0; i < count; i += 1) {
      if (rk[i] != srcKinds[i] || ri[i] != srcIds[i]) return false;
    }
  }
  return true;
}
