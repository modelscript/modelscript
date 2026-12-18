// SPDX-License-Identifier: AGPL-3.0-or-later
// General Graph, Property-Graph, & Datalog/WCOJ Query Runtime for XPath-Dot FLWOR.
import { stdAlloc, sliceEq } from "../alloc/arena";
import { taxIsSubtype } from "../knowledge/taxonomy";
import { WcojRel, wcojAddTuple, wcojJoinTriangles, wcojNewRel, wcojSort } from "./wcoj";

export struct QNode {
  id: i32;
  typeId: i32;
  val: f64;
}

export struct QEdge {
  src: i32;
  dst: i32;
  labelPtr: usize;
  labelLen: i32;
  weight: f64;
}

export struct QGraph {
  nodeCap: i32;
  nodeCount: i32;
  nodesPtr: ptr<QNode>;
  edgeCap: i32;
  edgeCount: i32;
  edgesPtr: ptr<QEdge>;
  taxPtr: usize;
}

function qgraphNodeAt(g: QGraph, idx: i32): QNode {
  return ((g.nodesPtr as usize) + ((idx * sizeof(QNode)) as usize)) as QNode;
}

function qgraphEdgeAt(g: QGraph, idx: i32): QEdge {
  return ((g.edgesPtr as usize) + ((idx * sizeof(QEdge)) as usize)) as QEdge;
}

export function qgraphNew(maxNodes: i32, maxEdges: i32): QGraph {
  let nc: i32 = maxNodes if maxNodes > 8 else 64;
  let ec: i32 = maxEdges if maxEdges > 8 else 128;
  let g: QGraph = stdAlloc(sizeof(QGraph)) as QGraph;
  g.nodeCap = nc;
  g.nodeCount = 0;
  g.nodesPtr = stdAlloc(nc * sizeof(QNode)) as ptr<QNode>;
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.edgesPtr = stdAlloc(ec * sizeof(QEdge)) as ptr<QEdge>;
  g.taxPtr = 0;
  return g;
}

export function qgraphSetTaxonomy(g: QGraph, taxPtr: usize): void {
  if ((g as usize) != 0) g.taxPtr = taxPtr;
}

export function qgraphAddNode(g: QGraph, id: i32, typeId: i32, val: f64): void {
  if ((g as usize) == 0 || g.nodeCount >= g.nodeCap) return;
  let n: QNode = qgraphNodeAt(g, g.nodeCount);
  n.id = id;
  n.typeId = typeId;
  n.val = val;
  g.nodeCount += 1;
}

export function qgraphAddEdge(g: QGraph, src: i32, labelPtr: usize, labelLen: i32, dst: i32, weight: f64): void {
  if ((g as usize) == 0 || g.edgeCount >= g.edgeCap) return;
  let e: QEdge = qgraphEdgeAt(g, g.edgeCount);
  e.src = src;
  e.dst = dst;
  e.labelPtr = labelPtr;
  e.labelLen = labelLen;
  e.weight = weight;
  g.edgeCount += 1;
}

export function qgraphNodeVal(g: QGraph, id: i32): f64 {
  if ((g as usize) == 0) return 0.0;
  for (i in 0..g.nodeCount) {
    let n: QNode = qgraphNodeAt(g, i);
    if (n.id == id) return n.val;
  }
  return 0.0;
}

export function qgraphIsType(g: QGraph, nodeId: i32, targetTypeId: i32): i32 {
  if ((g as usize) == 0) return 0;
  for (i in 0..g.nodeCount) {
    let n: QNode = qgraphNodeAt(g, i);
    if (n.id == nodeId) {
      if (n.typeId == targetTypeId) return 1;
      if (g.taxPtr != 0 && taxIsSubtype(g.taxPtr, n.typeId, targetTypeId)) return 1;
      return 0;
    }
  }
  return 0;
}

export function qgraphOut(g: QGraph, src: i32, labelPtr: usize, labelLen: i32, outArr: ptr<i32>): i32 {
  if ((g as usize) == 0) return 0;
  let cnt: i32 = 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42; // "*"
  for (i in 0..g.edgeCount) {
    let e: QEdge = qgraphEdgeAt(g, i);
    if (e.src == src && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
      outArr[cnt] = e.dst;
      cnt += 1;
    }
  }
  return cnt;
}

export function qgraphIn(g: QGraph, dst: i32, labelPtr: usize, labelLen: i32, outArr: ptr<i32>): i32 {
  if ((g as usize) == 0) return 0;
  let cnt: i32 = 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (i in 0..g.edgeCount) {
    let e: QEdge = qgraphEdgeAt(g, i);
    if (e.dst == dst && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
      outArr[cnt] = e.src;
      cnt += 1;
    }
  }
  return cnt;
}

export function qgraphHasEdge(g: QGraph, src: i32, labelPtr: usize, labelLen: i32, dst: i32): i32 {
  if ((g as usize) == 0) return 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (i in 0..g.edgeCount) {
    let e: QEdge = qgraphEdgeAt(g, i);
    if (e.src == src && e.dst == dst && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) return 1;
  }
  return 0;
}

// Cycle-safe semi-naive BFS reachability for `start..edge` / `start..*` / `start..edge[depth <= maxDepth]`
export function qgraphReach(g: QGraph, start: i32, labelPtr: usize, labelLen: i32, maxDepth: i32, outArr: ptr<i32>): i32 {
  if ((g as usize) == 0) return 0;
  let cap: i32 = g.nodeCap + g.edgeCap + 32;
  let qNode: ptr<i32> = stdAlloc(cap * 4) as ptr<i32>;
  let qDepth: ptr<i32> = stdAlloc(cap * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  let outCnt: i32 = 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;

  qNode[qTail] = start;
  qDepth[qTail] = 0;
  qTail += 1;

  while (qHead < qTail) {
    let u: i32 = qNode[qHead];
    let d: i32 = qDepth[qHead];
    qHead += 1;
    if (maxDepth > 0 && d >= maxDepth) continue;
    for (i in 0..g.edgeCount) {
      let e: QEdge = qgraphEdgeAt(g, i);
      if (e.src == u && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
        let v: i32 = e.dst;
        let seen: bool = v == start;
        if (!seen) {
          for (k in 0..outCnt) {
            if (outArr[k] == v) { seen = true; break; }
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
  return outCnt;
}

// WCOJ Leapfrog Triejoin triangle finder: returns number of triangles (a < b < c)
export function qgraphTriangles(g: QGraph, labelPtr: usize, labelLen: i32, outTriples: ptr<i32>): i32 {
  if ((g as usize) == 0) return 0;
  let rel: WcojRel = wcojNewRel(g.edgeCount + 8);
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (i in 0..g.edgeCount) {
    let e: QEdge = qgraphEdgeAt(g, i);
    if (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen)) {
      wcojAddTuple(rel, e.src, e.dst);
    }
  }
  wcojSort(rel);
  let outA: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let outB: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let outC: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let cnt: i32 = wcojJoinTriangles(rel, rel, rel, outA, outB, outC, 256);
  for (let i: i32 = 0; i < cnt && i < 64; i++) {
    outTriples[i * 3] = outA[i];
    outTriples[i * 3 + 1] = outB[i];
    outTriples[i * 3 + 2] = outC[i];
  }
  return cnt;
}
