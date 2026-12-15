// SPDX-License-Identifier: AGPL-3.0-or-later
// Triple Graph Grammar (TGG) Bidirectional Sync & Losslessness Checker.
import { stdAlloc } from "../alloc/arena";

export struct TggRule {
  srcKind: i32;
  corrKind: i32;
  tgtKind: i32;
}

export struct TggEngine {
  arrPtr: usize;
  count: i32;
  cap: i32;
}

export function tggNew(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 64;
  let tp: usize = stdAlloc(sizeof(TggEngine));
  let t: TggEngine = changetype<TggEngine>(tp);
  t.cap = c;
  t.count = 0;
  t.arrPtr = stdAlloc(c * sizeof(TggRule));
  return tp;
}

export function tggAddRule(tggPtr: usize, srcKind: i32, corrKind: i32, tgtKind: i32): bool {
  if (tggPtr == 0) return false;
  let t: TggEngine = changetype<TggEngine>(tggPtr);
  if (t.count >= t.cap) return false;
  let r: TggRule = changetype<TggRule>(t.arrPtr + ((t.count * sizeof(TggRule)) as usize));
  r.srcKind = srcKind;
  r.corrKind = corrKind;
  r.tgtKind = tgtKind;
  t.count += 1;
  return true;
}

// Forward synchronization (Source -> Correspondence + Target). Returns -1 if any srcKind is unmapped.
export function tggForward(
  tggPtr: usize,
  srcKinds: ptr<i32>,
  srcIds: ptr<i32>,
  count: i32,
  outTgtKinds: ptr<i32>,
  outTgtIds: ptr<i32>,
  outCorrKinds: ptr<i32>
): i32 {
  if (tggPtr == 0 || count < 0) return -1;
  let t: TggEngine = changetype<TggEngine>(tggPtr);
  for (let i: i32 = 0; i < count; i++) {
    let sk: i32 = srcKinds[i];
    let matched: bool = false;
    for (let j: i32 = 0; j < t.count; j++) {
      let r: TggRule = changetype<TggRule>(t.arrPtr + ((j * sizeof(TggRule)) as usize));
      if (r.srcKind == sk) {
        outTgtKinds[i] = r.tgtKind;
        outTgtIds[i] = srcIds[i];
        outCorrKinds[i] = r.corrKind;
        matched = true;
        break;
      }
    }
    if (!matched) return -1;
  }
  return count;
}

// Backward synchronization (Target -> Source). Returns -1 if any tgtKind is unmapped.
export function tggBackward(
  tggPtr: usize,
  tgtKinds: ptr<i32>,
  tgtIds: ptr<i32>,
  count: i32,
  outSrcKinds: ptr<i32>,
  outSrcIds: ptr<i32>
): i32 {
  if (tggPtr == 0 || count < 0) return -1;
  let t: TggEngine = changetype<TggEngine>(tggPtr);
  for (let i: i32 = 0; i < count; i++) {
    let tk: i32 = tgtKinds[i];
    let matched: bool = false;
    for (let j: i32 = 0; j < t.count; j++) {
      let r: TggRule = changetype<TggRule>(t.arrPtr + ((j * sizeof(TggRule)) as usize));
      if (r.tgtKind == tk) {
        outSrcKinds[i] = r.srcKind;
        outSrcIds[i] = tgtIds[i];
        matched = true;
        break;
      }
    }
    if (!matched) return -1;
  }
  return count;
}

// Verify forward-backward round-trip bijection preserves every node kind and ID.
export function tggCheckLossless(
  tggPtr: usize,
  srcKinds: ptr<i32>,
  srcIds: ptr<i32>,
  count: i32
): bool {
  if (tggPtr == 0 || count < 0) return false;
  let sz: i32 = (count > 0 ? count : 1) * 4;
  let tk: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ti: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ck: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let rk: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ri: ptr<i32> = stdAlloc(sz) as ptr<i32>;

  if (tggForward(tggPtr, srcKinds, srcIds, count, tk, ti, ck) != count) return false;
  if (tggBackward(tggPtr, tk, ti, count, rk, ri) != count) return false;

  for (let i: i32 = 0; i < count; i++) {
    if (rk[i] != srcKinds[i] || ri[i] != srcIds[i]) return false;
  }
  return true;
}
