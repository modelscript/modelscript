// SPDX-License-Identifier: AGPL-3.0-or-later
// General Graph, Property-Graph, & Datalog/WCOJ Query Runtime for XPath-Dot FLWOR.
import { stdAlloc, sliceEq } from "../alloc/arena";
import { taxIsSubtype } from "../formal/taxonomy";
import { wcojAddTuple, wcojJoinTriangles, wcojNewRel, wcojSort } from "./wcoj";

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
  nodesPtr: usize;
  edgeCap: i32;
  edgeCount: i32;
  edgesPtr: usize;
  taxPtr: usize;
}

export function qgraphNew(maxNodes: i32, maxEdges: i32): usize {
  let nc: i32 = maxNodes > 8 ? maxNodes : 64;
  let ec: i32 = maxEdges > 8 ? maxEdges : 128;
  let gp: usize = stdAlloc(sizeof(QGraph));
  let g: QGraph = changetype<QGraph>(gp);
  g.nodeCap = nc;
  g.nodeCount = 0;
  g.nodesPtr = stdAlloc(nc * sizeof(QNode));
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.edgesPtr = stdAlloc(ec * sizeof(QEdge));
  g.taxPtr = 0;
  return gp;
}

export function qgraphSetTaxonomy(gp: usize, taxPtr: usize): void {
  if (gp != 0) changetype<QGraph>(gp).taxPtr = taxPtr;
}

export function qgraphAddNode(gp: usize, id: i32, typeId: i32, val: f64): void {
  if (gp == 0) return;
  let g: QGraph = changetype<QGraph>(gp);
  if (g.nodeCount >= g.nodeCap) return;
  let np: usize = g.nodesPtr + ((g.nodeCount * sizeof(QNode)) as usize);
  let n: QNode = changetype<QNode>(np);
  n.id = id;
  n.typeId = typeId;
  n.val = val;
  g.nodeCount += 1;
}

export function qgraphAddEdge(gp: usize, src: i32, labelPtr: usize, labelLen: i32, dst: i32, weight: f64): void {
  if (gp == 0) return;
  let g: QGraph = changetype<QGraph>(gp);
  if (g.edgeCount >= g.edgeCap) return;
  let ep: usize = g.edgesPtr + ((g.edgeCount * sizeof(QEdge)) as usize);
  let e: QEdge = changetype<QEdge>(ep);
  e.src = src;
  e.dst = dst;
  e.labelPtr = labelPtr;
  e.labelLen = labelLen;
  e.weight = weight;
  g.edgeCount += 1;
}

export function qgraphNodeVal(gp: usize, id: i32): f64 {
  if (gp == 0) return 0.0;
  let g: QGraph = changetype<QGraph>(gp);
  for (let i: i32 = 0; i < g.nodeCount; i++) {
    let n: QNode = changetype<QNode>(g.nodesPtr + ((i * sizeof(QNode)) as usize));
    if (n.id == id) return n.val;
  }
  return 0.0;
}

export function qgraphIsType(gp: usize, nodeId: i32, targetTypeId: i32): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
  for (let i: i32 = 0; i < g.nodeCount; i++) {
    let n: QNode = changetype<QNode>(g.nodesPtr + ((i * sizeof(QNode)) as usize));
    if (n.id == nodeId) {
      if (n.typeId == targetTypeId) return 1;
      if (g.taxPtr != 0 && taxIsSubtype(g.taxPtr, n.typeId, targetTypeId)) return 1;
      return 0;
    }
  }
  return 0;
}

export function qgraphOut(gp: usize, src: i32, labelPtr: usize, labelLen: i32, outArr: ptr<i32>): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
  let cnt: i32 = 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42; // "*"
  for (let i: i32 = 0; i < g.edgeCount; i++) {
    let e: QEdge = changetype<QEdge>(g.edgesPtr + ((i * sizeof(QEdge)) as usize));
    if (e.src == src && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
      outArr[cnt] = e.dst;
      cnt += 1;
    }
  }
  return cnt;
}

export function qgraphIn(gp: usize, dst: i32, labelPtr: usize, labelLen: i32, outArr: ptr<i32>): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
  let cnt: i32 = 0;
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (let i: i32 = 0; i < g.edgeCount; i++) {
    let e: QEdge = changetype<QEdge>(g.edgesPtr + ((i * sizeof(QEdge)) as usize));
    if (e.dst == dst && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
      outArr[cnt] = e.src;
      cnt += 1;
    }
  }
  return cnt;
}

export function qgraphHasEdge(gp: usize, src: i32, labelPtr: usize, labelLen: i32, dst: i32): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (let i: i32 = 0; i < g.edgeCount; i++) {
    let e: QEdge = changetype<QEdge>(g.edgesPtr + ((i * sizeof(QEdge)) as usize));
    if (e.src == src && e.dst == dst && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) return 1;
  }
  return 0;
}

// Cycle-safe semi-naive BFS reachability for `start..edge` / `start..*` / `start..edge[depth <= maxDepth]`
export function qgraphReach(gp: usize, start: i32, labelPtr: usize, labelLen: i32, maxDepth: i32, outArr: ptr<i32>): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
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
    for (let i: i32 = 0; i < g.edgeCount; i++) {
      let e: QEdge = changetype<QEdge>(g.edgesPtr + ((i * sizeof(QEdge)) as usize));
      if (e.src == u && (wild || sliceEq(e.labelPtr, e.labelLen, labelPtr, labelLen))) {
        let v: i32 = e.dst;
        let seen: bool = v == start;
        if (!seen) {
          for (let k: i32 = 0; k < outCnt; k++) {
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
export function qgraphTriangles(gp: usize, labelPtr: usize, labelLen: i32, outTriples: ptr<i32>): i32 {
  if (gp == 0) return 0;
  let g: QGraph = changetype<QGraph>(gp);
  let rel: usize = wcojNewRel(g.edgeCount + 8);
  let wild: bool = labelLen == 1 && load<u8>(labelPtr) == 42;
  for (let i: i32 = 0; i < g.edgeCount; i++) {
    let e: QEdge = changetype<QEdge>(g.edgesPtr + ((i * sizeof(QEdge)) as usize));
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
