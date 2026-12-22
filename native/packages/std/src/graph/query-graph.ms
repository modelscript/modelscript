// SPDX-License-Identifier: AGPL-3.0-or-later
// General Property-Graph & WCOJ Query Runtime.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { WcojRel, wcojAddTuple, wcojJoinTriangles, wcojNewRel, wcojSort } from "./wcoj";

export class QGraph {
  nodeCap: i32;
  nodeCount: i32;
  nodeIds: i32*;
  nodeTypes: i32*;
  nodeVals: f64*;

  edgeCap: i32;
  edgeCount: i32;
  edgeSrc: i32*;
  edgeDst: i32*;
  edgeLabelPtr: usize*;
  edgeLabelLen: i32*;
  edgeWeight: f64*;

  // Optional subtype parent table: taxParent[typeId] = parentTypeId (-1 = root)
  taxParent: i32*;
  taxCount: i32;
}

export function qgraphNew(maxNodes: i32, maxEdges: i32): QGraph {
  let nc: i32 = maxNodes if maxNodes > 8 else 64;
  let ec: i32 = maxEdges if maxEdges > 8 else 128;
  let g = new QGraph();
  g.nodeCap = nc;
  g.nodeCount = 0;
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.taxCount = 0;
  unsafe {
    g.nodeIds = alloc((nc as usize) * 4usize) as i32*;
    g.nodeTypes = alloc((nc as usize) * 4usize) as i32*;
    g.nodeVals = alloc((nc as usize) * 8usize) as f64*;
    g.edgeSrc = alloc((ec as usize) * 4usize) as i32*;
    g.edgeDst = alloc((ec as usize) * 4usize) as i32*;
    g.edgeLabelPtr = alloc((ec as usize) * 8usize) as usize*;
    g.edgeLabelLen = alloc((ec as usize) * 4usize) as i32*;
    g.edgeWeight = alloc((ec as usize) * 8usize) as f64*;
    g.taxParent = 0 as i32*;
  }
  return g;
}

export function qgraphSetTaxonomy(g: QGraph, parentArr: i32*, count: i32): void {
  g.taxParent = parentArr;
  g.taxCount = count if count > 0 else 0;
}

function qgraphIsSubtype(g: QGraph, subTypeId: i32, targetTypeId: i32): bool {
  if (subTypeId == targetTypeId) return true;
  if (g.taxCount <= 0) return false;
  let cur: i32 = subTypeId;
  let steps: i32 = 0;
  unsafe {
    if ((g.taxParent as usize) == 0) return false;
    while (cur >= 0 && cur < g.taxCount && steps < g.taxCount) {
      let parent: i32 = g.taxParent[cur];
      if (parent == targetTypeId) return true;
      if (parent == cur || parent < 0) return false;
      cur = parent;
      steps += 1;
    }
  }
  return false;
}

function qgraphIsWildLabel(labelPtr: usize, labelLen: i32): bool {
  if (labelLen != 1 || labelPtr == 0) return false;
  unsafe {
    return (labelPtr as u8*)[0] == 42u8; // '*'
  }
}

export function qgraphAddNode(g: QGraph, id: i32, typeId: i32, val: f64): void {
  if (g.nodeCount >= g.nodeCap) return;
  let idx: i32 = g.nodeCount;
  unsafe {
    g.nodeIds[idx] = id;
    g.nodeTypes[idx] = typeId;
    g.nodeVals[idx] = val;
  }
  g.nodeCount = idx + 1;
}

export function qgraphAddEdge(
  g: QGraph,
  src: i32,
  labelPtr: usize,
  labelLen: i32,
  dst: i32,
  weight: f64
): void {
  if (g.edgeCount >= g.edgeCap) return;
  let idx: i32 = g.edgeCount;
  unsafe {
    g.edgeSrc[idx] = src;
    g.edgeDst[idx] = dst;
    g.edgeLabelPtr[idx] = labelPtr;
    g.edgeLabelLen[idx] = labelLen;
    g.edgeWeight[idx] = weight;
  }
  g.edgeCount = idx + 1;
}

export function qgraphNodeVal(g: QGraph, id: i32): f64 {
  unsafe {
    for (let i: i32 = 0; i < g.nodeCount; i += 1) {
      if (g.nodeIds[i] == id) return g.nodeVals[i];
    }
  }
  return 0.0;
}

export function qgraphIsType(g: QGraph, nodeId: i32, targetTypeId: i32): i32 {
  unsafe {
    for (let i: i32 = 0; i < g.nodeCount; i += 1) {
      if (g.nodeIds[i] == nodeId) {
        if (qgraphIsSubtype(g, g.nodeTypes[i], targetTypeId)) return 1;
        return 0;
      }
    }
  }
  return 0;
}

export function qgraphOut(
  g: QGraph,
  src: i32,
  labelPtr: usize,
  labelLen: i32,
  outArr: i32*
): i32 {
  let cnt: i32 = 0;
  let wild: bool = qgraphIsWildLabel(labelPtr, labelLen);
  unsafe {
    for (let i: i32 = 0; i < g.edgeCount; i += 1) {
      if (
        g.edgeSrc[i] == src &&
        (wild || bytesSliceEqual(g.edgeLabelPtr[i], g.edgeLabelLen[i] as usize, labelPtr, labelLen as usize))
      ) {
        outArr[cnt] = g.edgeDst[i];
        cnt += 1;
      }
    }
  }
  return cnt;
}

export function qgraphIn(
  g: QGraph,
  dst: i32,
  labelPtr: usize,
  labelLen: i32,
  outArr: i32*
): i32 {
  let cnt: i32 = 0;
  let wild: bool = qgraphIsWildLabel(labelPtr, labelLen);
  unsafe {
    for (let i: i32 = 0; i < g.edgeCount; i += 1) {
      if (
        g.edgeDst[i] == dst &&
        (wild || bytesSliceEqual(g.edgeLabelPtr[i], g.edgeLabelLen[i] as usize, labelPtr, labelLen as usize))
      ) {
        outArr[cnt] = g.edgeSrc[i];
        cnt += 1;
      }
    }
  }
  return cnt;
}

export function qgraphHasEdge(
  g: QGraph,
  src: i32,
  labelPtr: usize,
  labelLen: i32,
  dst: i32
): i32 {
  let wild: bool = qgraphIsWildLabel(labelPtr, labelLen);
  unsafe {
    for (let i: i32 = 0; i < g.edgeCount; i += 1) {
      if (
        g.edgeSrc[i] == src &&
        g.edgeDst[i] == dst &&
        (wild || bytesSliceEqual(g.edgeLabelPtr[i], g.edgeLabelLen[i] as usize, labelPtr, labelLen as usize))
      ) {
        return 1;
      }
    }
  }
  return 0;
}

// Cycle-safe semi-naive BFS reachability for `start..edge[depth <= maxDepth]` (maxDepth <= 0 means unbounded).
export function qgraphReach(
  g: QGraph,
  start: i32,
  labelPtr: usize,
  labelLen: i32,
  maxDepth: i32,
  outArr: i32*
): i32 {
  let cap: i32 = g.nodeCap + g.edgeCap + 32;
  let wild: bool = qgraphIsWildLabel(labelPtr, labelLen);
  let outCnt: i32 = 0;
  unsafe {
    let qNode = alloc((cap as usize) * 4usize) as i32*;
    let qDepth = alloc((cap as usize) * 4usize) as i32*;
    let qHead: i32 = 0;
    let qTail: i32 = 0;

    qNode[qTail] = start;
    qDepth[qTail] = 0;
    qTail += 1;

    while (qHead < qTail) {
      let u: i32 = qNode[qHead];
      let d: i32 = qDepth[qHead];
      qHead += 1;
      if (maxDepth > 0 && d >= maxDepth) continue;
      for (let i: i32 = 0; i < g.edgeCount; i += 1) {
        if (
          g.edgeSrc[i] == u &&
          (wild || bytesSliceEqual(g.edgeLabelPtr[i], g.edgeLabelLen[i] as usize, labelPtr, labelLen as usize))
        ) {
          let v: i32 = g.edgeDst[i];
          let seen: bool = v == start;
          if (!seen) {
            for (let k: i32 = 0; k < outCnt; k += 1) {
              if (outArr[k] == v) {
                seen = true;
                break;
              }
            }
          }
          if (!seen && qTail < cap) {
            outArr[outCnt] = v;
            outCnt += 1;
            qNode[qTail] = v;
            qDepth[qTail] = d + 1;
            qTail += 1;
          }
        }
      }
    }
  }
  return outCnt;
}

// WCOJ Leapfrog Triejoin triangle finder: writes (a, b, c) triples into outTriples.
export function qgraphTriangles(
  g: QGraph,
  labelPtr: usize,
  labelLen: i32,
  outTriples: i32*
): i32 {
  let rel: WcojRel = wcojNewRel(g.edgeCount + 8);
  let wild: bool = qgraphIsWildLabel(labelPtr, labelLen);
  unsafe {
    for (let i: i32 = 0; i < g.edgeCount; i += 1) {
      if (wild || bytesSliceEqual(g.edgeLabelPtr[i], g.edgeLabelLen[i] as usize, labelPtr, labelLen as usize)) {
        wcojAddTuple(rel, g.edgeSrc[i], g.edgeDst[i]);
      }
    }
    wcojSort(rel);
    let outA = alloc(256usize * 4usize) as i32*;
    let outB = alloc(256usize * 4usize) as i32*;
    let outC = alloc(256usize * 4usize) as i32*;
    let cnt: i32 = wcojJoinTriangles(rel, rel, rel, outA, outB, outC, 256);
    for (let i: i32 = 0; i < cnt && i < 64; i += 1) {
      outTriples[i * 3] = outA[i];
      outTriples[i * 3 + 1] = outB[i];
      outTriples[i * 3 + 2] = outC[i];
    }
    return cnt;
  }
}
