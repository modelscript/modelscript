// SPDX-License-Identifier: AGPL-3.0-or-later
// Critical Pair Analysis (CPA) & Formal Lens Losslessness Verifier
// Ported from packages/dsl/src/codegen/rewriting/{cpa,losslessness}.ts
import { alloc } from "../stage0/arena";

export const CPA_NO_CONFLICT: i32 = 0;
export const CPA_CONFLICT_FORWARD_OVERLAP: i32 = 1;
export const CPA_CONFLICT_TARGET_COLLISION: i32 = 2;
export const CPA_CONFLICT_BACKWARD_OVERLAP: i32 = 3;
export const CPA_CONFLICT_CYCLE: i32 = 4;

export const LOSSLESS_PROVEN: i32 = 0;
export const LOSSLESS_WITH_COMPLEMENT: i32 = 1;
export const LOSSLESS_INFO_LOSS: i32 = 2;

export struct CpaRulePattern {
  ruleId: i32;
  srcTypeHash: i32;
  tgtTypeHash: i32;
  srcLangHash: i32;
  tgtLangHash: i32;
  priority: i32;
  nacTypeHash: i32;
  guardKeyHash: u32;
  guardValHash: u32;
  srcAttrStart: i32;
  srcAttrCount: i32;
}

export struct LosslessAttr {
  attrHash: u32;
  isMapped: i32;
  isComplement: i32;
}

export struct CpaAnalyzer {
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  attrsPtr: usize;
  attrCount: i32;
  attrCap: i32;
  cycleCount: i32;
}

export function cpaNew(): usize {
  let rCap: i32 = 64;
  let aCap: i32 = 256;
  let ptr: usize = alloc(sizeof(CpaAnalyzer));
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(ptr);
  a.rulesPtr = alloc(rCap * sizeof(CpaRulePattern));
  a.ruleCount = 0;
  a.ruleCap = rCap;
  a.attrsPtr = alloc(aCap * sizeof(LosslessAttr));
  a.attrCount = 0;
  a.attrCap = aCap;
  a.cycleCount = 0;
  return ptr;
}

export function cpaAddRulePattern(
  cpaPtr: usize,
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
  if (cpaPtr == 0) return -1;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  if (a.ruleCount >= a.ruleCap) {
    let newCap: i32 = a.ruleCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(CpaRulePattern));
    let bytes: i32 = a.ruleCount * sizeof(CpaRulePattern);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(a.rulesPtr + (i as usize)));
    }
    a.rulesPtr = newBuf;
    a.ruleCap = newCap;
  }
  let idx: i32 = a.ruleCount;
  a.ruleCount += 1;
  let r: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((idx * sizeof(CpaRulePattern)) as usize));
  r.ruleId = ruleId;
  r.srcTypeHash = srcTypeHash;
  r.tgtTypeHash = tgtTypeHash;
  r.srcLangHash = srcLangHash;
  r.tgtLangHash = tgtLangHash;
  r.priority = priority;
  r.nacTypeHash = nacTypeHash;
  r.guardKeyHash = guardKeyHash;
  r.guardValHash = guardValHash;
  r.srcAttrStart = a.attrCount;
  r.srcAttrCount = 0;
  return idx;
}

export function cpaAddRuleAttr(cpaPtr: usize, ruleIdx: i32, attrHash: u32, isMapped: bool, isComplement: bool): void {
  if (cpaPtr == 0) return;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  if (ruleIdx < 0 || ruleIdx >= a.ruleCount) return;
  if (a.attrCount >= a.attrCap) {
    let newCap: i32 = a.attrCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(LosslessAttr));
    let bytes: i32 = a.attrCount * sizeof(LosslessAttr);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(a.attrsPtr + (i as usize)));
    }
    a.attrsPtr = newBuf;
    a.attrCap = newCap;
  }
  let r: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((ruleIdx * sizeof(CpaRulePattern)) as usize));
  if (r.srcAttrCount == 0) r.srcAttrStart = a.attrCount;
  let aIdx: i32 = a.attrCount;
  a.attrCount += 1;
  r.srcAttrCount += 1;
  let attr: LosslessAttr = changetype<LosslessAttr>(a.attrsPtr + ((aIdx * sizeof(LosslessAttr)) as usize));
  attr.attrHash = attrHash;
  attr.isMapped = isMapped ? 1 : 0;
  attr.isComplement = isComplement ? 1 : 0;
}

export function cpaCheckOverlap(cpaPtr: usize, idx1: i32, idx2: i32): i32 {
  if (cpaPtr == 0 || idx1 == idx2) return CPA_NO_CONFLICT;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  if (idx1 < 0 || idx1 >= a.ruleCount || idx2 < 0 || idx2 >= a.ruleCount) return CPA_NO_CONFLICT;

  let r1: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((idx1 * sizeof(CpaRulePattern)) as usize));
  let r2: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((idx2 * sizeof(CpaRulePattern)) as usize));

  // Forward overlap check
  if (r1.srcTypeHash != 0 && r1.srcTypeHash == r2.srcTypeHash) {
    let disjointGuard: bool =
      r1.guardKeyHash != 0 &&
      r1.guardKeyHash == r2.guardKeyHash &&
      r1.guardValHash != r2.guardValHash;
    let disjointNac: bool =
      (r1.nacTypeHash != 0 && r1.nacTypeHash == r2.srcTypeHash) ||
      (r2.nacTypeHash != 0 && r2.nacTypeHash == r1.srcTypeHash);
    let diffTgtLang: bool =
      r1.tgtLangHash != 0 && r2.tgtLangHash != 0 && r1.tgtLangHash != r2.tgtLangHash;

    if (!disjointGuard && !disjointNac && !diffTgtLang && r1.priority == r2.priority) {
      if (r1.tgtTypeHash != r2.tgtTypeHash) {
        return CPA_CONFLICT_FORWARD_OVERLAP;
      }
      return CPA_CONFLICT_TARGET_COLLISION;
    }
  }

  // Backward overlap check
  if (r1.tgtTypeHash != 0 && r1.tgtTypeHash == r2.tgtTypeHash) {
    let diffSrcLang: bool =
      r1.srcLangHash != 0 && r2.srcLangHash != 0 && r1.srcLangHash != r2.srcLangHash;
    if (!diffSrcLang && r1.priority == r2.priority && r1.srcTypeHash != r2.srcTypeHash) {
      return CPA_CONFLICT_BACKWARD_OVERLAP;
    }
  }

  return CPA_NO_CONFLICT;
}

function cpaCanChain(r1: CpaRulePattern, r2: CpaRulePattern): bool {
  if (r1.tgtTypeHash == 0 || r1.tgtTypeHash != r2.srcTypeHash) return false;
  if (r1.ruleId == r2.ruleId) {
    return r1.srcLangHash != 0 && r1.tgtLangHash != 0 && r1.srcLangHash == r1.tgtLangHash;
  }
  return r1.tgtLangHash == 0 || r2.srcLangHash == 0 || r1.tgtLangHash == r2.srcLangHash;
}

function cpaDfsCycle(a: CpaAnalyzer, u: i32, color: ptr<i32>): void {
  color[u] = 1; // gray (in recursion stack)
  let ru: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((u * sizeof(CpaRulePattern)) as usize));
  for (let v: i32 = 0; v < a.ruleCount; v++) {
    let rv: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((v * sizeof(CpaRulePattern)) as usize));
    if (cpaCanChain(ru, rv)) {
      if (color[v] == 1) {
        a.cycleCount += 1;
      } else if (color[v] == 0) {
        cpaDfsCycle(a, v, color);
      }
    }
  }
  color[u] = 2; // black
}

export function cpaCountConflicts(cpaPtr: usize): i32 {
  if (cpaPtr == 0) return 0;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  let conflicts: i32 = 0;

  for (let i: i32 = 0; i < a.ruleCount; i++) {
    for (let j: i32 = i + 1; j < a.ruleCount; j++) {
      if (cpaCheckOverlap(cpaPtr, i, j) != CPA_NO_CONFLICT) {
        conflicts += 1;
      }
    }
  }

  a.cycleCount = 0;
  if (a.ruleCount > 0) {
    let color: ptr<i32> = alloc(a.ruleCount * 4) as ptr<i32>;
    for (let i: i32 = 0; i < a.ruleCount; i++) color[i] = 0;
    for (let i: i32 = 0; i < a.ruleCount; i++) {
      if (color[i] == 0) cpaDfsCycle(a, i, color);
    }
    conflicts += a.cycleCount;
  }
  return conflicts;
}

export function losslessCheckRule(cpaPtr: usize, ruleIdx: i32): i32 {
  if (cpaPtr == 0) return LOSSLESS_PROVEN;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  if (ruleIdx < 0 || ruleIdx >= a.ruleCount) return LOSSLESS_PROVEN;
  let r: CpaRulePattern = changetype<CpaRulePattern>(a.rulesPtr + ((ruleIdx * sizeof(CpaRulePattern)) as usize));
  let hasComplementUsed: bool = false;
  let hasLeak: bool = false;
  for (let i: i32 = 0; i < r.srcAttrCount; i++) {
    let attr: LosslessAttr = changetype<LosslessAttr>(a.attrsPtr + (((r.srcAttrStart + i) * sizeof(LosslessAttr)) as usize));
    if (attr.isMapped == 0) {
      if (attr.isComplement != 0) {
        hasComplementUsed = true;
      } else {
        hasLeak = true;
      }
    }
  }
  if (hasLeak) return LOSSLESS_INFO_LOSS;
  if (hasComplementUsed) return LOSSLESS_WITH_COMPLEMENT;
  return LOSSLESS_PROVEN;
}

export function losslessCheckRules(cpaPtr: usize): i32 {
  if (cpaPtr == 0) return 0;
  let a: CpaAnalyzer = changetype<CpaAnalyzer>(cpaPtr);
  let leakedRules: i32 = 0;
  for (let i: i32 = 0; i < a.ruleCount; i++) {
    if (losslessCheckRule(cpaPtr, i) == LOSSLESS_INFO_LOSS) {
      leakedRules += 1;
    }
  }
  return leakedRules;
}
