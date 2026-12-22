// SPDX-License-Identifier: AGPL-3.0-or-later
// Critical Pair Analysis (CPA) Engine for Rewriting Confluence & Cycle Detection.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export const CPA_OVERLAP: i32 = 1;
export const CPA_TARGET_COLLISION: i32 = 2;
export const CPA_CYCLE: i32 = 3;

export class CpaEngine {
  ruleIds: i32*;
  srcTypes: i32*;
  tgtTypes: i32*;
  priorities: i32*;
  count: i32;
  cap: i32;
}

export function cpaNew(cap: i32): CpaEngine {
  let c: i32 = cap if cap > 0 else 64;
  let e = new CpaEngine();
  e.cap = c;
  e.count = 0;
  unsafe {
    e.ruleIds = alloc((c as usize) * 4usize) as i32*;
    e.srcTypes = alloc((c as usize) * 4usize) as i32*;
    e.tgtTypes = alloc((c as usize) * 4usize) as i32*;
    e.priorities = alloc((c as usize) * 4usize) as i32*;
  }
  return e;
}

export function cpaAddRule(
  e: CpaEngine,
  ruleId: i32,
  srcType: i32,
  tgtType: i32,
  priority: i32
): bool {
  if (e.count >= e.cap) return false;
  let idx: i32 = e.count;
  unsafe {
    e.ruleIds[idx] = ruleId;
    e.srcTypes[idx] = srcType;
    e.tgtTypes[idx] = tgtType;
    e.priorities[idx] = priority;
  }
  e.count = idx + 1;
  return true;
}

function cpaCanReachType(
  e: CpaEngine,
  curType: i32,
  targetType: i32,
  visited: i32*,
  depth: i32
): i32 {
  let n: i32 = e.count;
  if (depth > n) return -1;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      if (e.srcTypes[i] == curType) {
        if (e.tgtTypes[i] == targetType) return e.ruleIds[i];
        if (visited[i] == 0) {
          visited[i] = 1;
          let hit: i32 = cpaCanReachType(e, e.tgtTypes[i], targetType, visited, depth + 1);
          visited[i] = 0;
          if (hit >= 0) return e.ruleIds[i];
        }
      }
    }
  }
  return -1;
}

// Analyze all rules for source overlaps, target collisions, and rewriting cycles.
// Returns total conflict count recorded up to `maxOut`.
export function cpaAnalyze(
  e: CpaEngine,
  outKinds: i32*,
  outR1: i32*,
  outR2: i32*,
  maxOut: i32
): i32 {
  if (maxOut <= 0) return 0;
  let n: i32 = e.count;
  let found: i32 = 0;

  unsafe {
    for (let i: i32 = 0; i < n && found < maxOut; i += 1) {
      let s1: i32 = e.srcTypes[i];
      let t1: i32 = e.tgtTypes[i];
      let p1: i32 = e.priorities[i];
      let id1: i32 = e.ruleIds[i];
      for (let j: i32 = i + 1; j < n && found < maxOut; j += 1) {
        let s2: i32 = e.srcTypes[j];
        let t2: i32 = e.tgtTypes[j];
        let p2: i32 = e.priorities[j];
        let id2: i32 = e.ruleIds[j];
        if (s1 == s2 && p1 == p2) {
          outKinds[found] = CPA_OVERLAP;
          outR1[found] = id1;
          outR2[found] = id2;
          found += 1;
        } else if (t1 == t2 && s1 != s2 && found < maxOut) {
          outKinds[found] = CPA_TARGET_COLLISION;
          outR1[found] = id1;
          outR2[found] = id2;
          found += 1;
        }
      }
    }

    let visited = alloc(((n + 4) as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n && found < maxOut; i += 1) {
      for (let k: i32 = 0; k < n; k += 1) {
        visited[k] = 0;
      }
      visited[i] = 1;
      let nextRule: i32 = cpaCanReachType(e, e.tgtTypes[i], e.srcTypes[i], visited, 0);
      if (nextRule >= 0 && e.ruleIds[i] <= nextRule) {
        outKinds[found] = CPA_CYCLE;
        outR1[found] = e.ruleIds[i];
        outR2[found] = nextRule;
        found += 1;
      }
    }
  }

  return found;
}
