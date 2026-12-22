// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit and stress tests for linear-memory SoA Graph-Structured Stack (`Gss`) & RNGLR core.
import { alloc, arenaInit, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Gss, GSS_NONE, GSS_NODE_DETERMINISTIC } from "../../src/parse/gss";

function storeI32(p: i32*, idx: i32, val: i32): void {
  unsafe {
    let slot = ((p as usize) + ((idx as usize) * 4usize)) as i32*;
    slot[0] = val;
  }
}

function loadI32(p: i32*, idx: i32): i32 {
  unsafe {
    let slot = ((p as usize) + ((idx as usize) * 4usize)) as i32*;
    return slot[0];
  }
}

export function test_deterministic_fast_path_and_promote(): i32 {
  arenaInit(4);
  let g = new Gss(16, 32);

  if (!g.isDeterministic()) return 1;
  if (g.detDepth() != 0) return 2;
  if (g.detTopState() != GSS_NONE) return 3;
  if (g.detTopCst() != GSS_NONE) return 4;

  // Empty promotion returns GSS_NONE and switches out of deterministic mode.
  let emptyTop = g.promoteToGss();
  if (emptyTop != GSS_NONE) return 5;
  if (g.isDeterministic()) return 6;

  g.reset();
  if (!g.isDeterministic()) return 7;

  // Push/pop sequence mimicking shift/reduce on a linear LR stack.
  g.detPush(0, -1);
  g.detPushEx(10, 101, 0, 2);
  g.detPushEx(20, 102, 2, 5);
  g.detPushEx(30, 103, 5, 9);
  if (g.detDepth() != 4) return 8;
  if (g.detTopState() != 30 || g.detTopCst() != 103) return 9;

  // Pop 2, replace with reduced frame
  g.detPop(2);
  if (g.detDepth() != 2) return 10;
  if (g.detTopState() != 10 || g.detTopCst() != 101) return 11;
  g.detPushEx(40, 200, 2, 9);
  g.detReduceCount = 1;
  g.detPushAt(50, 201, 7, 9, 12);

  // Enumerate length-2 path BEFORE promotion.
  unsafe {
    let outPre = alloc(32 * 4) as i32*;
    let nPre = g.enumeratePaths(0, 2, outPre, 8);
    if (nPre != 1) return 12;
    // Target frame index should be 1 (state 10), values left-to-right [200, 201].
    if (g.detStateAt(loadI32(outPre, 0)) != 10) return 13;
    if (loadI32(outPre, 1) != 200 || loadI32(outPre, 2) != 201) return 14;
  }

  // Promote to GSS and verify exact equivalence.
  let topNode = g.promoteToGss();
  if (g.isDeterministic()) return 15;
  if (topNode < 0) return 16;
  if (g.nodeState(topNode) != 50) return 17;
  if (g.nodeGen(topNode) != 7) return 18;
  if (g.nodeReduceCount(topNode) != 1) return 19;
  if ((g.nodeFlags(topNode) & GSS_NODE_DETERMINISTIC) == 0) return 20;
  if (g.activeHeadCount != 1 || g.activeHeadAt(0) != topNode) return 21;

  // Promoting a second time is idempotent.
  if (g.promoteToGss() != topNode) return 22;

  // Top node MUST be in the frontier merge table.
  let mergedTop = g.mergeOrGetNode(50, 7);
  if (mergedTop != topNode) return 23;
  if (g.mergeCount != 1) return 24;

  // Enumerate length-2 path AFTER promotion; must match pre-promotion values.
  unsafe {
    let outPost = alloc(32 * 4) as i32*;
    let nPost = g.enumeratePaths(topNode, 2, outPost, 8);
    if (nPost != 1) return 25;
    let targetNode = loadI32(outPost, 0);
    if (g.nodeState(targetNode) != 10) return 26;
    if (loadI32(outPost, 1) != 200 || loadI32(outPost, 2) != 201) return 27;
  }

  // Verify preserved byte spans on promoted edge.
  let topEdge = g.nodeFirstEdge(topNode);
  if (topEdge < 0) return 28;
  if (g.edgeStartOff(topEdge) != 9 || g.edgeEndOff(topEdge) != 12) return 29;

  // Verify duplicate (state, gen) interior frames do NOT form a self-loop on promote.
  g.reset();
  g.detPushAt(5, -1, 0, 0, 0);
  g.detPushAt(5, 11, 0, 0, 1);
  g.detPushAt(5, 12, 0, 1, 2);
  let dupTop = g.promoteToGssAt(3);
  if (g.nodeCount != 3) return 30;
  if (g.edgeCount != 2) return 31;
  if (g.nodeGen(dupTop) != 3) return 32;
  let e1 = g.nodeFirstEdge(dupTop);
  let mid = g.edgeTarget(e1);
  if (mid == dupTop) return 33;
  let e2 = g.nodeFirstEdge(mid);
  let bot = g.edgeTarget(e2);
  if (bot == mid || bot == dupTop) return 34;
  return 0;
}

export function test_frontier_merging_and_edge_dedup(): i32 {
  arenaInit(4);
  let g = new Gss(16, 16);

  // Basic frontier merge vs distinct state/gen.
  let n0 = g.mergeOrGetNode(0, 0);
  let n1 = g.mergeOrGetNode(5, 1);
  let n1Dup = g.mergeOrGetNode(5, 1);
  let n2 = g.mergeOrGetNode(5, 2);
  let n3 = g.mergeOrGetNode(6, 1);

  if (n1 != n1Dup) return 1;
  if (n1 == n2 || n1 == n3 || n0 == n1) return 2;
  if (g.mergeCount != 1) return 3;
  if (g.findFrontierNode(5, 1) != n1) return 4;
  if (g.findFrontierNode(99, 1) != GSS_NONE) return 5;

  // Edge deduplication on identical (from, to, cstVal).
  let e0 = g.addEdgeEx(n2, n1, 500, 1, 4, 10, 2);
  let e0Dup = g.addEdgeEx(n2, n1, 500, 1, 4, 5, 9);
  if (e0 != e0Dup) return 6;
  if (g.edgeCount != 1) return 7;
  if (g.edgeDedupCount != 1) return 8;
  // Lower precScore must not overwrite existing metadata.
  if (g.edgePrecScore(e0) != 10 || g.edgeReduceCount(e0) != 2) return 9;

  // Higher precScore updates metadata without allocating a duplicate edge.
  let e0Better = g.addEdgeEx(n2, n1, 500, 1, 4, 25, 7);
  if (e0Better != e0) return 10;
  if (g.edgeCount != 1) return 11;
  if (g.edgePrecScore(e0) != 25 || g.edgeReduceCount(e0) != 7) return 12;

  // Different cstVal or different toNode produces distinct edges.
  let e1 = g.addEdge(n2, n1, 501, 1, 4);
  let e2 = g.addEdge(n2, n3, 500, 1, 4);
  if (e1 == e0 || e2 == e0 || e1 == e2) return 13;
  if (g.nodeEdgeCount(n2) != 3) return 14;
  if (!g.hasEdge(n2, n1, 500) || !g.hasEdge(n2, n1, 501) || !g.hasEdge(n2, n3, 500)) return 15;
  if (g.hasEdge(n2, n1, 999)) return 16;

  // beginFrontier clears frontier lookup in O(1), keeps edge dedup intact.
  g.beginFrontier(10);
  if (g.findFrontierNode(5, 1) != GSS_NONE) return 17;
  if (!g.hasEdge(n2, n1, 500)) return 18;
  let n1Fresh = g.mergeOrGetNode(5, 1);
  if (n1Fresh == n1) return 19;

  // Stress hash table & SoA growth across 500 unique nodes and 500 edges.
  g.reset();
  let root = g.mergeOrGetNode(0, 0);
  let i = 1;
  while (i <= 500) {
    let nd = g.mergeOrGetNode(i, i & 7);
    if (g.findFrontierNode(i, i & 7) != nd) return 20;
    let eid = g.addEdge(nd, root, 1000 + i, i, i + 1);
    let eidDup = g.addEdge(nd, root, 1000 + i, i, i + 1);
    if (eid != eidDup) return 21;
    i += 1;
  }
  if (g.nodeCount != 501) return 22;
  if (g.edgeCount != 500) return 23;
  if (g.edgeDedupCount != 500) return 24;

  // Re-merging all 500 states hits existing nodes every time.
  let j = 1;
  while (j <= 500) {
    let hit = g.mergeOrGetNode(j, j & 7);
    if (g.nodeState(hit) != j) return 25;
    j += 1;
  }
  if (g.nodeCount != 501) return 26;
  if (g.mergeCount != 500) return 27;
  return 0;
}

export function test_diamond_ambiguity_stress(): i32 {
  arenaInit(16);
  let g = new Gss(32, 64);

  // Simulate 30-level ambiguous `E -> E + E` chain:
  //   id_0 + id_1 + ... + id_30
  // Unmerged GLR would clone Catalan(30) ~ 3.8e15 parse stacks.
  // With GSS state-hash merging + edge deduplication:
  //   - Nodes per frontier are strictly O(1) (states: S_E, S_PLUS)
  //   - Total nodes are O(N) (linear in chain length!)
  //   - Total edges are O(N^2) (polynomial!)
  let LEVELS = 30;
  let ST_START = 0;
  let ST_E = 1;
  let ST_PLUS = 2;

  let startNode = g.mergeOrGetNode(ST_START, 0);
  let firstE = g.mergeOrGetNode(ST_E, 1);
  g.addEdge(firstE, startNode, 1000, 0, 1);

  unsafe {
    let outBuf = alloc(256 * 4) as i32*;
    let prevE = firstE;

    let lvl = 1;
    while (lvl <= LEVELS) {
      // Shift '+' onto frontier gen = 2*lvl
      let plusGen = lvl * 2;
      let plusNode = g.mergeOrGetNode(ST_PLUS, plusGen);
      g.addEdge(plusNode, prevE, 2000 + lvl, plusGen - 1, plusGen);

      // Shift next operand into E at gen = 2*lvl + 1 (always merges into single ST_E node)
      let eGen = lvl * 2 + 1;
      let curE = g.mergeOrGetNode(ST_E, eGen);
      g.addEdge(curE, plusNode, 3000 + lvl, eGen - 1, eGen);

      // Simulate all `E -> E + E` reductions arriving back at earlier `ST_PLUS` / `ST_START` nodes.
      // Every reduction merges onto the SAME `curE` frontier node via `mergeOrGetNode(ST_E, eGen)`
      // instead of spawning exponential stack clones!
      let back = lvl;
      while (back >= 1) {
        let targetBase = g.findFrontierNode(ST_START, 0) if back == lvl else g.findFrontierNode(ST_PLUS, (lvl - back) * 2);
        if (targetBase >= 0) {
          let mergedE = g.mergeOrGetNode(ST_E, eGen);
          if (mergedE != curE) return 1;
          // Distinct reduced CST handle for split level `back`, plus repeated insertion to verify dedup.
          let redVal = 5000 + lvl * 64 + back;
          let eid1 = g.addEdge(mergedE, targetBase, redVal, 0, eGen);
          let eid2 = g.addEdge(mergedE, targetBase, redVal, 0, eGen);
          if (eid1 != eid2) return 2;
        }
        back -= 1;
      }

      // Verify enumerating 3-edge paths (E + E) from curE is bounded and valid.
      let paths = g.enumeratePaths(curE, 3, outBuf, 64);
      if (paths < 0) return 3;

      prevE = curE;
      lvl += 1;
    }

    // Exact structural checks for 30-level diamond:
    //   nodes = 1 (START) + 31 (ST_E) + 30 (ST_PLUS) = 62 nodes!
    //   edges = 1 (firstE->start) + 30 (plus->prevE) + 30 (curE->plus) + sum_{lvl=1..30}(lvl) = 61 + 465 = 526 edges!
    //   merges = sum_{lvl=1..30}(lvl) = 465 merges!
    //   edge dedups = 465 dedups!
    if (g.nodeCount != 62) return 10;
    if (g.edgeCount != 526) return 11;
    if (g.mergeCount != 465) return 12;
    if (g.edgeDedupCount != 465) return 13;

    // Verify the final E node stayed bounded with 1 shift edge + 30 reduced edges = 31 edges.
    if (g.nodeEdgeCount(prevE) != 31) return 14;
  }
  return 0;
}

export function test_iterative_path_enumeration(): i32 {
  arenaInit(4);
  let g = new Gss(32, 64);
  g.beginFrontier(0);

  // Build branching DAG:
  //   n0 (root, st=0)
  //   n1 (st=1) --(10)--> n0
  //   n2 (st=2) --(20)--> n0
  //   n3 (st=3) --(31)--> n1,  --(32)--> n2
  //   n4 (st=4) --(41)--> n3,  --(42)--> n3 (different cstVal)
  let n0 = g.mergeOrGetNode(0, 0);
  let n1 = g.mergeOrGetNode(1, 1);
  let n2 = g.mergeOrGetNode(2, 1);
  let n3 = g.mergeOrGetNode(3, 2);
  let n4 = g.mergeOrGetNode(4, 3);

  let e10 = g.addEdge(n1, n0, 10, 0, 1);
  let e20 = g.addEdge(n2, n0, 20, 0, 1);
  let e31 = g.addEdge(n3, n1, 31, 1, 2);
  let e32 = g.addEdge(n3, n2, 32, 1, 2);
  let e41 = g.addEdge(n4, n3, 41, 2, 3);
  let e42 = g.addEdge(n4, n3, 42, 2, 3);

  unsafe {
    let out: i32* = alloc(128 * 4) as i32*;

    // Invalid inputs
    if (g.enumeratePaths(GSS_NONE, 1, out, 8) != 0) return 1;
    if (g.enumeratePaths(n4, -1, out, 8) != 0) return 2;
    if (g.enumeratePaths(n4, 1, out, 0) != 0) return 3;

    // Length 0 (epsilon)
    let p0 = g.enumeratePaths(n4, 0, out, 8);
    if (p0 != 1 || loadI32(out, 0) != n4) return 4;

    // Length 1 (2 edges from n4)
    let p1 = g.enumeratePaths(n4, 1, out, 8);
    if (p1 != 2) return 5;
    if (loadI32(out, 0) != n3 || loadI32(out, 2) != n3) return 6;
    let v1a = loadI32(out, 1);
    let v1b = loadI32(out, 3);
    if (!((v1a == 41 && v1b == 42) || (v1a == 42 && v1b == 41))) return 7;

    // Length 2 (2 x 2 = 4 paths from n4 to n1/n2), verify left-to-right order.
    let p2 = g.enumeratePaths(n4, 2, out, 8);
    if (p2 != 4) return 8;
    let seenPair = 0;
    let idx = 0;
    while (idx < p2) {
      let off = idx * 3;
      let tgt = loadI32(out, off);
      let left = loadI32(out, off + 1);
      let right = loadI32(out, off + 2);
      if (left == 31 && tgt == n1 && right == 41) seenPair = seenPair | 1;
      else if (left == 32 && tgt == n2 && right == 41) seenPair = seenPair | 2;
      else if (left == 31 && tgt == n1 && right == 42) seenPair = seenPair | 4;
      else if (left == 32 && tgt == n2 && right == 42) seenPair = seenPair | 8;
      else return 9;
      idx += 1;
    }
    if (seenPair != 15) return 10;

    // Length 3 (2 x 2 x 1 = 4 full paths to n0)
    let p3 = g.enumeratePaths(n4, 3, out, 8);
    if (p3 != 4) return 11;
    idx = 0;
    while (idx < p3) {
      let off = idx * 4;
      if (loadI32(out, off) != n0) return 12;
      let c0 = loadI32(out, off + 1);
      let c1 = loadI32(out, off + 2);
      let c2 = loadI32(out, off + 3);
      if (!((c0 == 10 && c1 == 31) || (c0 == 20 && c1 == 32))) return 13;
      if (!(c2 == 41 || c2 == 42)) return 14;
      idx += 1;
    }

    // Edge path enumeration matches CST values in exact order.
    let pe3 = g.enumerateEdgePaths(n4, 3, out, 8);
    if (pe3 != 4) return 15;
    idx = 0;
    while (idx < pe3) {
      let off = idx * 4;
      if (loadI32(out, off) != n0) return 16;
      let edge0 = loadI32(out, off + 1);
      let edge1 = loadI32(out, off + 2);
      let edge2 = loadI32(out, off + 3);
      if (edge0 != e10 && edge0 != e20) return 17;
      if (edge1 != e31 && edge1 != e32) return 18;
      if (edge2 != e41 && edge2 != e42) return 19;
      idx += 1;
    }

    // maxPaths truncation does not write past sentinel.
    storeI32(out, 2 * 4, 777777);
    let pCap = g.enumeratePaths(n4, 3, out, 2);
    if (pCap != 2) return 20;
    if (loadI32(out, 2 * 4) != 777777) return 21;

    // Deep chain of length 12 (tests iterative DFS stack without recursion).
    g.reset();
    let chain = g.mergeOrGetNode(0, 0);
    let d = 1;
    while (d <= 12) {
      let nxt = g.mergeOrGetNode(d, d);
      g.addEdge(nxt, chain, 100 + d, d - 1, d);
      chain = nxt;
      d += 1;
    }
    let pd = g.enumeratePaths(chain, 12, out, 4);
    if (pd != 1) return 22;
    if (g.nodeState(loadI32(out, 0)) != 0) return 23;
    d = 0;
    while (d < 12) {
      if (loadI32(out, 1 + d) != 101 + d) return 24;
      d += 1;
    }
  }
  return 0;
}

export function test_rnglr_right_nullable(): i32 {
  arenaInit(4);

  // Static metadata helpers
  if (Gss.rnglrPopLen(0, 0) != 0) return 1;
  if (!Gss.isEpsilonReduction(0, 0)) return 2;
  if (Gss.rnglrPopLen(3, 1) != 2) return 3;
  if (Gss.isEpsilonReduction(3, 1)) return 4;
  if (Gss.rnglrPopLen(2, 2) != 0) return 5;
  if (!Gss.isEpsilonReduction(2, 2)) return 6;
  if (Gss.rnglrPopLen(2, 5) != 0) return 7;
  if (Gss.rnglrPopLen(3, -1) != 3) return 8;

  let g = new Gss(16, 32);
  unsafe {
    let out: i32* = alloc(32 * 4) as i32*;

    // Deterministic mode epsilon suppression.
    g.detPushAt(7, -1, 4, 0, 0);
    if (g.rnglrEnumerateRightNullable(0, 0, 0, 42, out, 4) != 1) return 9;
    if (g.rnglrEnumerateRightNullable(0, 0, 0, 42, out, 4) != 0) return 10;
    if (g.epsDedupCount != 1) return 11;
    // Different ruleId at same (state, gen) still fires once.
    if (g.rnglrEnumerateRightNullable(0, 2, 2, 43, out, 4) != 1) return 12;
    if (g.rnglrEnumerateRightNullable(0, 2, 2, 43, out, 4) != 0) return 13;

    // GSS mode right-nullable reduction: A -> x y B (rhsLen=3, nullableSuffixLen=1 -> popLen=2)
    g.reset();
    let n0 = g.mergeOrGetNode(0, 0);
    let n1 = g.mergeOrGetNode(1, 1);
    let n2 = g.mergeOrGetNode(2, 2);
    g.addEdge(n1, n0, 51, 0, 1);
    g.addEdge(n2, n1, 52, 1, 2);

    let cnt = g.rnglrEnumerateRightNullable(n2, 3, 1, 99, out, 4);
    if (cnt != 1) return 14;
    if (loadI32(out, 0) != n0) return 15;
    if (loadI32(out, 1) != 51 || loadI32(out, 2) != 52) return 16;

    // Pure epsilon cycle suppression on GSS node n2.
    if (g.rnglrHasEpsilon(2, 2, 77)) return 17;
    if (g.rnglrEnumerateRightNullable(n2, 0, 0, 77, out, 4) != 1) return 18;
    if (loadI32(out, 0) != n2) return 19;
    if (!g.rnglrHasEpsilon(2, 2, 77)) return 20;
    if (g.rnglrEnumerateRightNullable(n2, 0, 0, 77, out, 4) != 0) return 21;

    // Clear epsilon table allows firing again.
    g.rnglrClearEpsilon();
    if (g.rnglrHasEpsilon(2, 2, 77)) return 22;
    if (g.rnglrEnumerateRightNullable(n2, 0, 0, 77, out, 4) != 1) return 23;
  }
  return 0;
}

@alloc(ManualScratch)
export function test_reset_and_multi_parse_reuse(): i32 {
  arenaInit(8);
  let g = new Gss(32, 64);
  unsafe {
    let out: i32* = alloc(32 * 4) as i32*;
    let baselineBytes: usize = 0;

    let round = 0;
    while (round < 5) {
      g.detPush(0, -1);
      g.detPush(1, 10 + round);
      g.detPush(2, 20 + round);
      let top = g.promoteToGss();
      if (top < 0) return 1;

      let alt = g.mergeOrGetNode(2, 2);
      if (alt != top) return 2;
      g.addEdge(top, g.mergeOrGetNode(0, 0), 99, 0, 2);
      if (g.rnglrEnumerateRightNullable(top, 0, 0, 5, out, 4) != 1) return 3;
      if (g.rnglrEnumerateRightNullable(top, 0, 0, 5, out, 4) != 0) return 4;

      if (round == 0) {
        baselineBytes = g.estimatedBytes();
      } else if (g.estimatedBytes() != baselineBytes) {
        // Zero extra buffer allocations across reused parses.
        return 5;
      }

      g.reset();
      if (!g.isDeterministic()) return 6;
      if (g.nodeCount != 0 || g.edgeCount != 0) return 7;
      if (g.detDepth() != 0 || g.activeHeadCount != 0 || g.nextHeadCount != 0) return 8;
      if (g.mergeCount != 0 || g.edgeDedupCount != 0 || g.epsDedupCount != 0) return 9;
      if (g.findFrontierNode(2, 2) != GSS_NONE) return 10;
      if (g.rnglrHasEpsilon(2, 2, 5)) return 11;
      round += 1;
    }

    // Scratch-allocated Gss sanity check.
    let saved = scratchMark();
    let sg = Gss.createScratch(16, 32);
    let s0 = sg.mergeOrGetNode(0, 0);
    let s1 = sg.mergeOrGetNode(1, 1);
    sg.addEdge(s1, s0, 42, 0, 1);
    if (sg.enumeratePaths(s1, 1, out, 4) != 1) return 12;
    if (loadI32(out, 0) != s0 || loadI32(out, 1) != 42) return 13;
    scratchReset(saved);
  }
  return 0;
}

export function main(): i32 {
  let r1 = test_deterministic_fast_path_and_promote();
  if (r1 != 0) return 100 + r1;
  let r2 = test_frontier_merging_and_edge_dedup();
  if (r2 != 0) return 200 + r2;
  let r3 = test_diamond_ambiguity_stress();
  if (r3 != 0) return 300 + r3;
  let r4 = test_iterative_path_enumeration();
  if (r4 != 0) return 400 + r4;
  let r5 = test_rnglr_right_nullable();
  if (r5 != 0) return 500 + r5;
  let r6 = test_reset_and_multi_parse_reuse();
  if (r6 != 0) return 600 + r6;
  return 0;
}
