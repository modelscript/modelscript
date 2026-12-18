// SPDX-License-Identifier: AGPL-3.0-or-later
// Critical Pair Analysis (CPA) Engine for Rewriting Confluence & Cycle Detection.
import { stdAlloc } from "../alloc/arena";

export const CPA_OVERLAP: i32 = 1;
export const CPA_TARGET_COLLISION: i32 = 2;
export const CPA_CYCLE: i32 = 3;

export struct CpaRule {
  ruleId: i32;
  srcType: i32;
  tgtType: i32;
  priority: i32;
}

export struct CpaEngine {
  arrPtr: ptr<CpaRule>;
  count: i32;
  cap: i32;
}

function cpaRuleAt(e: CpaEngine, idx: i32): CpaRule {
  return ((e.arrPtr as usize) + ((idx * sizeof(CpaRule)) as usize)) as CpaRule;
}

export function cpaNew(cap: i32): CpaEngine {
  let c: i32 = cap if cap > 0 else 64;
  let e: CpaEngine = stdAlloc(sizeof(CpaEngine)) as CpaEngine;
  e.cap = c;
  e.count = 0;
  e.arrPtr = stdAlloc(c * sizeof(CpaRule)) as ptr<CpaRule>;
  return e;
}

export function cpaAddRule(
  e: CpaEngine,
  ruleId: i32,
  srcType: i32,
  tgtType: i32,
  priority: i32
): bool {
  if ((e as usize) == 0 || e.count >= e.cap) return false;
  let r: CpaRule = cpaRuleAt(e, e.count);
  r.ruleId = ruleId;
  r.srcType = srcType;
  r.tgtType = tgtType;
  r.priority = priority;
  e.count += 1;
  return true;
}

function canReachType(e: CpaEngine, curType: i32, targetType: i32, visited: ptr<i32>, depth: i32): i32 {
  if (depth > e.count) return -1;
  for (i in 0..e.count) {
    let r: CpaRule = cpaRuleAt(e, i);
    if (r.srcType == curType) {
      if (r.tgtType == targetType) return r.ruleId;
      if (visited[i] == 0) {
        visited[i] = 1;
        let hit: i32 = canReachType(e, r.tgtType, targetType, visited, depth + 1);
        visited[i] = 0;
        if (hit >= 0) return r.ruleId;
      }
    }
  }
  return -1;
}

// Analyze all rules for source overlaps, target collisions, and rewriting cycles.
// Returns total conflict count recorded up to `maxOut`.
export function cpaAnalyze(
  e: CpaEngine,
  outKinds: ptr<i32>,
  outR1: ptr<i32>,
  outR2: ptr<i32>,
  maxOut: i32
): i32 {
  if ((e as usize) == 0 || maxOut <= 0) return 0;
  let found: i32 = 0;

  for (let i: i32 = 0; i < e.count && found < maxOut; i++) {
    let r1: CpaRule = cpaRuleAt(e, i);
    for (let j: i32 = i + 1; j < e.count && found < maxOut; j++) {
      let r2: CpaRule = cpaRuleAt(e, j);
      if (r1.srcType == r2.srcType && r1.priority == r2.priority) {
        outKinds[found] = CPA_OVERLAP;
        outR1[found] = r1.ruleId;
        outR2[found] = r2.ruleId;
        found += 1;
      } else if (r1.tgtType == r2.tgtType && r1.srcType != r2.srcType && found < maxOut) {
        outKinds[found] = CPA_TARGET_COLLISION;
        outR1[found] = r1.ruleId;
        outR2[found] = r2.ruleId;
        found += 1;
      }
    }
  }

  let visited: ptr<i32> = stdAlloc((e.count + 4) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < e.count && found < maxOut; i++) {
    let r1: CpaRule = cpaRuleAt(e, i);
    for (k in 0..e.count) visited[k] = 0;
    visited[i] = 1;
    let nextRule: i32 = canReachType(e, r1.tgtType, r1.srcType, visited, 0);
    if (nextRule >= 0 && r1.ruleId <= nextRule) {
      outKinds[found] = CPA_CYCLE;
      outR1[found] = r1.ruleId;
      outR2[found] = nextRule;
      found += 1;
    }
  }

  return found;
}
