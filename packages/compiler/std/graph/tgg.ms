// SPDX-License-Identifier: AGPL-3.0-or-later
// Triple Graph Grammar (TGG) Bidirectional Sync & Losslessness Checker.
import { stdAlloc } from "../alloc/arena";

export struct TggRule {
  srcKind: i32;
  corrKind: i32;
  tgtKind: i32;
}

export struct TggEngine {
  arrPtr: ptr<TggRule>;
  count: i32;
  cap: i32;
}

function tggRuleAt(t: TggEngine, idx: i32): TggRule {
  return ((t.arrPtr as usize) + ((idx * sizeof(TggRule)) as usize)) as TggRule;
}

export function tggNew(cap: i32): TggEngine {
  let c: i32 = cap if cap > 0 else 64;
  let t: TggEngine = stdAlloc(sizeof(TggEngine)) as TggEngine;
  t.cap = c;
  t.count = 0;
  t.arrPtr = stdAlloc(c * sizeof(TggRule)) as ptr<TggRule>;
  return t;
}

export function tggAddRule(t: TggEngine, srcKind: i32, corrKind: i32, tgtKind: i32): bool {
  if ((t as usize) == 0 || t.count >= t.cap) return false;
  let r: TggRule = tggRuleAt(t, t.count);
  r.srcKind = srcKind;
  r.corrKind = corrKind;
  r.tgtKind = tgtKind;
  t.count += 1;
  return true;
}

// Forward synchronization (Source -> Correspondence + Target). Returns -1 if any srcKind is unmapped.
export function tggForward(
  t: TggEngine,
  srcKinds: ptr<i32>,
  srcIds: ptr<i32>,
  count: i32,
  outTgtKinds: ptr<i32>,
  outTgtIds: ptr<i32>,
  outCorrKinds: ptr<i32>
): i32 {
  if ((t as usize) == 0 || count < 0) return -1;
  for (i in 0..count) {
    let sk: i32 = srcKinds[i];
    let matched: bool = false;
    for (j in 0..t.count) {
      let r: TggRule = tggRuleAt(t, j);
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
  t: TggEngine,
  tgtKinds: ptr<i32>,
  tgtIds: ptr<i32>,
  count: i32,
  outSrcKinds: ptr<i32>,
  outSrcIds: ptr<i32>
): i32 {
  if ((t as usize) == 0 || count < 0) return -1;
  for (i in 0..count) {
    let tk: i32 = tgtKinds[i];
    let matched: bool = false;
    for (j in 0..t.count) {
      let r: TggRule = tggRuleAt(t, j);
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
  t: TggEngine,
  srcKinds: ptr<i32>,
  srcIds: ptr<i32>,
  count: i32
): bool {
  if ((t as usize) == 0 || count < 0) return false;
  let sz: i32 = (count if count > 0 else 1) * 4;
  let tk: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ti: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ck: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let rk: ptr<i32> = stdAlloc(sz) as ptr<i32>;
  let ri: ptr<i32> = stdAlloc(sz) as ptr<i32>;

  if (tggForward(t, srcKinds, srcIds, count, tk, ti, ck) != count) return false;
  if (tggBackward(t, tk, ti, count, rk, ri) != count) return false;

  for (i in 0..count) {
    if (rk[i] != srcKinds[i] || ri[i] != srcIds[i]) return false;
  }
  return true;
}
