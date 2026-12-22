// SPDX-License-Identifier: AGPL-3.0-or-later
// TGG Critical Pair Analysis (CPA) & Formal Lens Losslessness Verifier.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export const TGG_CPA_NO_CONFLICT: i32 = 0;
export const TGG_CPA_FORWARD_OVERLAP: i32 = 1;
export const TGG_CPA_TARGET_COLLISION: i32 = 2;
export const TGG_CPA_BACKWARD_OVERLAP: i32 = 3;
export const TGG_CPA_CYCLE: i32 = 4;

export const TGG_VERIFY_LOSSLESS_PROVEN: i32 = 0;
export const TGG_VERIFY_LOSSLESS_WITH_COMPLEMENT: i32 = 1;
export const TGG_VERIFY_LOSSLESS_INFO_LOSS: i32 = 2;

export class TggCpaAnalyzer {
  // Rule SoA
  ruleId: i32*;
  srcTypeHash: i32*;
  tgtTypeHash: i32*;
  srcLangHash: i32*;
  tgtLangHash: i32*;
  priority: i32*;
  nacTypeHash: i32*;
  guardKeyHash: u32*;
  guardValHash: u32*;
  srcAttrStart: i32*;
  srcAttrCount: i32*;
  ruleCount: i32;
  ruleCap: i32;

  // Attribute SoA
  attrHash: u32*;
  attrIsMapped: i32*;
  attrIsComp: i32*;
  attrCount: i32;
  attrCap: i32;

  cycleCount: i32;
}

export function tggVerifyNew(): TggCpaAnalyzer {
  let a = new TggCpaAnalyzer();
  a.ruleCap = 64;
  a.ruleCount = 0;
  a.attrCap = 256;
  a.attrCount = 0;
  a.cycleCount = 0;
  unsafe {
    a.ruleId = alloc(64usize * 4usize) as i32*;
    a.srcTypeHash = alloc(64usize * 4usize) as i32*;
    a.tgtTypeHash = alloc(64usize * 4usize) as i32*;
    a.srcLangHash = alloc(64usize * 4usize) as i32*;
    a.tgtLangHash = alloc(64usize * 4usize) as i32*;
    a.priority = alloc(64usize * 4usize) as i32*;
    a.nacTypeHash = alloc(64usize * 4usize) as i32*;
    a.guardKeyHash = alloc(64usize * 4usize) as u32*;
    a.guardValHash = alloc(64usize * 4usize) as u32*;
    a.srcAttrStart = alloc(64usize * 4usize) as i32*;
    a.srcAttrCount = alloc(64usize * 4usize) as i32*;

    a.attrHash = alloc(256usize * 4usize) as u32*;
    a.attrIsMapped = alloc(256usize * 4usize) as i32*;
    a.attrIsComp = alloc(256usize * 4usize) as i32*;
  }
  return a;
}

export function tggVerifyAddRulePattern(
  a: TggCpaAnalyzer,
  ruleId: i32,
  srcTypeHash: i32,
  tgtTypeHash: i32,
  srcLangHash: i32,
  tgtLangHash: i32,
  priority: i32,
  nacTypeHash: i32,
  guardKeyHash: u32,
  guardValHash: u32
): i32 {
  unsafe {
    if (a.ruleCount >= a.ruleCap) {
      let nc: i32 = a.ruleCap * 2;
      let sz: usize = (nc as usize) * 4usize;
      let r0 = alloc(sz) as i32*;
      let r1 = alloc(sz) as i32*;
      let r2 = alloc(sz) as i32*;
      let r3 = alloc(sz) as i32*;
      let r4 = alloc(sz) as i32*;
      let r5 = alloc(sz) as i32*;
      let r6 = alloc(sz) as i32*;
      let r7 = alloc(sz) as u32*;
      let r8 = alloc(sz) as u32*;
      let r9 = alloc(sz) as i32*;
      let r10 = alloc(sz) as i32*;
      for (let i: i32 = 0; i < a.ruleCount; i += 1) {
        r0[i] = a.ruleId[i];
        r1[i] = a.srcTypeHash[i];
        r2[i] = a.tgtTypeHash[i];
        r3[i] = a.srcLangHash[i];
        r4[i] = a.tgtLangHash[i];
        r5[i] = a.priority[i];
        r6[i] = a.nacTypeHash[i];
        r7[i] = a.guardKeyHash[i];
        r8[i] = a.guardValHash[i];
        r9[i] = a.srcAttrStart[i];
        r10[i] = a.srcAttrCount[i];
      }
      a.ruleId = r0;
      a.srcTypeHash = r1;
      a.tgtTypeHash = r2;
      a.srcLangHash = r3;
      a.tgtLangHash = r4;
      a.priority = r5;
      a.nacTypeHash = r6;
      a.guardKeyHash = r7;
      a.guardValHash = r8;
      a.srcAttrStart = r9;
      a.srcAttrCount = r10;
      a.ruleCap = nc;
    }
    let idx: i32 = a.ruleCount;
    a.ruleCount = idx + 1;
    a.ruleId[idx] = ruleId;
    a.srcTypeHash[idx] = srcTypeHash;
    a.tgtTypeHash[idx] = tgtTypeHash;
    a.srcLangHash[idx] = srcLangHash;
    a.tgtLangHash[idx] = tgtLangHash;
    a.priority[idx] = priority;
    a.nacTypeHash[idx] = nacTypeHash;
    a.guardKeyHash[idx] = guardKeyHash;
    a.guardValHash[idx] = guardValHash;
    a.srcAttrStart[idx] = a.attrCount;
    a.srcAttrCount[idx] = 0;
    return idx;
  }
}

export function tggVerifyAddRuleAttr(
  a: TggCpaAnalyzer,
  ruleIdx: i32,
  attrHash: u32,
  isMapped: bool,
  isComplement: bool
): void {
  if (ruleIdx < 0 || ruleIdx >= a.ruleCount) return;
  unsafe {
    if (a.attrCount >= a.attrCap) {
      let nc: i32 = a.attrCap * 2;
      let sz: usize = (nc as usize) * 4usize;
      let h = alloc(sz) as u32*;
      let m = alloc(sz) as i32*;
      let c = alloc(sz) as i32*;
      for (let i: i32 = 0; i < a.attrCount; i += 1) {
        h[i] = a.attrHash[i];
        m[i] = a.attrIsMapped[i];
        c[i] = a.attrIsComp[i];
      }
      a.attrHash = h;
      a.attrIsMapped = m;
      a.attrIsComp = c;
      a.attrCap = nc;
    }
    if (a.srcAttrCount[ruleIdx] == 0) {
      a.srcAttrStart[ruleIdx] = a.attrCount;
    }
    let aIdx: i32 = a.attrCount;
    a.attrCount = aIdx + 1;
    a.srcAttrCount[ruleIdx] += 1;
    a.attrHash[aIdx] = attrHash;
    a.attrIsMapped[aIdx] = 1 if isMapped else 0;
    a.attrIsComp[aIdx] = 1 if isComplement else 0;
  }
}

export function tggVerifyCheckOverlap(a: TggCpaAnalyzer, idx1: i32, idx2: i32): i32 {
  if (idx1 == idx2 || idx1 < 0 || idx1 >= a.ruleCount || idx2 < 0 || idx2 >= a.ruleCount) {
    return TGG_CPA_NO_CONFLICT;
  }
  unsafe {
    let s1: i32 = a.srcTypeHash[idx1];
    let s2: i32 = a.srcTypeHash[idx2];
    let t1: i32 = a.tgtTypeHash[idx1];
    let t2: i32 = a.tgtTypeHash[idx2];
    let p1: i32 = a.priority[idx1];
    let p2: i32 = a.priority[idx2];

    if (s1 != 0 && s1 == s2) {
      let disjointGuard: bool =
        a.guardKeyHash[idx1] != 0u32 &&
        a.guardKeyHash[idx1] == a.guardKeyHash[idx2] &&
        a.guardValHash[idx1] != a.guardValHash[idx2];
      let disjointNac: bool =
        (a.nacTypeHash[idx1] != 0 && a.nacTypeHash[idx1] == s2) ||
        (a.nacTypeHash[idx2] != 0 && a.nacTypeHash[idx2] == s1);
      let diffTgtLang: bool =
        a.tgtLangHash[idx1] != 0 &&
        a.tgtLangHash[idx2] != 0 &&
        a.tgtLangHash[idx1] != a.tgtLangHash[idx2];

      if (!disjointGuard && !disjointNac && !diffTgtLang && p1 == p2) {
        if (t1 != t2) return TGG_CPA_FORWARD_OVERLAP;
        return TGG_CPA_TARGET_COLLISION;
      }
    }

    if (t1 != 0 && t1 == t2) {
      let diffSrcLang: bool =
        a.srcLangHash[idx1] != 0 &&
        a.srcLangHash[idx2] != 0 &&
        a.srcLangHash[idx1] != a.srcLangHash[idx2];
      if (!diffSrcLang && p1 == p2 && s1 != s2) {
        return TGG_CPA_BACKWARD_OVERLAP;
      }
    }
  }
  return TGG_CPA_NO_CONFLICT;
}

function tggVCanChain(a: TggCpaAnalyzer, i1: i32, i2: i32): bool {
  unsafe {
    let t1: i32 = a.tgtTypeHash[i1];
    if (t1 == 0 || t1 != a.srcTypeHash[i2]) return false;
    if (a.ruleId[i1] == a.ruleId[i2]) {
      return a.srcLangHash[i1] != 0 && a.tgtLangHash[i1] != 0 && a.srcLangHash[i1] == a.tgtLangHash[i1];
    }
    return a.tgtLangHash[i1] == 0 || a.srcLangHash[i2] == 0 || a.tgtLangHash[i1] == a.srcLangHash[i2];
  }
}

function tggVDfsCycle(a: TggCpaAnalyzer, u: i32, color: i32*): void {
  unsafe {
    color[u] = 1;
    for (let v: i32 = 0; v < a.ruleCount; v += 1) {
      if (tggVCanChain(a, u, v)) {
        if (color[v] == 1) {
          a.cycleCount += 1;
        } else if (color[v] == 0) {
          tggVDfsCycle(a, v, color);
        }
      }
    }
    color[u] = 2;
  }
}

export function tggVerifyCountConflicts(a: TggCpaAnalyzer): i32 {
  let conflicts: i32 = 0;
  for (let i: i32 = 0; i < a.ruleCount; i += 1) {
    for (let j: i32 = i + 1; j < a.ruleCount; j += 1) {
      if (tggVerifyCheckOverlap(a, i, j) != TGG_CPA_NO_CONFLICT) {
        conflicts += 1;
      }
    }
  }

  a.cycleCount = 0;
  if (a.ruleCount > 0) {
    unsafe {
      let color = alloc((a.ruleCount as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < a.ruleCount; i += 1) color[i] = 0;
      for (let i: i32 = 0; i < a.ruleCount; i += 1) {
        if (color[i] == 0) tggVDfsCycle(a, i, color);
      }
    }
    conflicts += a.cycleCount;
  }
  return conflicts;
}

export function tggVerifyLosslessRule(a: TggCpaAnalyzer, ruleIdx: i32): i32 {
  if (ruleIdx < 0 || ruleIdx >= a.ruleCount) return TGG_VERIFY_LOSSLESS_PROVEN;
  let hasComplementUsed: bool = false;
  let hasLeak: bool = false;
  unsafe {
    let start: i32 = a.srcAttrStart[ruleIdx];
    let cnt: i32 = a.srcAttrCount[ruleIdx];
    for (let i: i32 = 0; i < cnt; i += 1) {
      let idx: i32 = start + i;
      if (a.attrIsMapped[idx] == 0) {
        if (a.attrIsComp[idx] != 0) hasComplementUsed = true;
        else hasLeak = true;
      }
    }
  }
  if (hasLeak) return TGG_VERIFY_LOSSLESS_INFO_LOSS;
  if (hasComplementUsed) return TGG_VERIFY_LOSSLESS_WITH_COMPLEMENT;
  return TGG_VERIFY_LOSSLESS_PROVEN;
}

export function tggVerifyLosslessRules(a: TggCpaAnalyzer): i32 {
  let leakedRules: i32 = 0;
  for (let i: i32 = 0; i < a.ruleCount; i += 1) {
    if (tggVerifyLosslessRule(a, i) == TGG_VERIFY_LOSSLESS_INFO_LOSS) {
      leakedRules += 1;
    }
  }
  return leakedRules;
}
