// SPDX-License-Identifier: AGPL-3.0-or-later
// Grammar Topology & Dependency Analyzer (Tarjan SCC, Cycle Detection, JSON Emitter)
// Ported from packages/dsl/src/tools/topology.ts
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";
import { bufI32, bufStr } from "../src/buf";

export const TOPO_EDGE_DEP: i32 = 0;
export const TOPO_EDGE_CONNECT: i32 = 1;
export const TOPO_EDGE_EXTENDS: i32 = 2;

export struct TopoGraph {
  nodeCount: i32;
  nodeCap: i32;
  edgeCount: i32;
  edgeCap: i32;
  edgeSrcPtr: usize;
  edgeDstPtr: usize;
  edgeKindPtr: usize;
  sccIdPtr: usize;
  sccCount: i32;
  cycleCount: i32;
  hasCycle: i32;
  sccComputed: i32;
}

@unsafe
export function topoNew(nodeCount: i32, edgeCap: i32): usize {
  let nc: i32 = nodeCount > 0 ? nodeCount : 0;
  let nCap: i32 = nc > 16 ? nc : 16;
  let eCap: i32 = edgeCap > 16 ? edgeCap : 32;
  let gPtr: usize = alloc(sizeof(TopoGraph));
  let g: TopoGraph = changetype<TopoGraph>(gPtr);
  g.nodeCount = nc;
  g.nodeCap = nCap;
  g.edgeCount = 0;
  g.edgeCap = eCap;
  g.edgeSrcPtr = alloc(eCap * 4);
  g.edgeDstPtr = alloc(eCap * 4);
  g.edgeKindPtr = alloc(eCap * 4);
  g.sccIdPtr = alloc(nCap * 4);
  for (let i: i32 = 0; i < nCap; i++) {
    store<i32>(g.sccIdPtr + ((i * 4) as usize), -1);
  }
  g.sccCount = 0;
  g.cycleCount = 0;
  g.hasCycle = 0;
  g.sccComputed = 0;
  return gPtr;
}

@unsafe
function topoEnsureNodes(g: TopoGraph, needed: i32): void {
  if (needed <= g.nodeCount) return;
  if (needed > g.nodeCap) {
    let nCap: i32 = g.nodeCap * 2;
    while (nCap < needed) nCap *= 2;
    let np: usize = alloc(nCap * 4);
    for (let i: i32 = 0; i < g.nodeCount; i++) {
      store<i32>(np + ((i * 4) as usize), load<i32>(g.sccIdPtr + ((i * 4) as usize)));
    }
    for (let i: i32 = g.nodeCount; i < nCap; i++) {
      store<i32>(np + ((i * 4) as usize), -1);
    }
    g.sccIdPtr = np;
    g.nodeCap = nCap;
  }
  g.nodeCount = needed;
}

@unsafe
export function topoAddEdge(graphPtr: usize, src: i32, dst: i32, kind: i32): void {
  if (graphPtr == 0 || src < 0 || dst < 0) return;
  let g: TopoGraph = changetype<TopoGraph>(graphPtr);
  let maxNode: i32 = (src > dst ? src : dst) + 1;
  topoEnsureNodes(g, maxNode);

  if (g.edgeCount >= g.edgeCap) {
    let nc: i32 = g.edgeCap * 2;
    let ns: usize = alloc(nc * 4);
    let nd: usize = alloc(nc * 4);
    let nk: usize = alloc(nc * 4);
    for (let i: i32 = 0; i < g.edgeCount; i++) {
      let off: usize = (i * 4) as usize;
      store<i32>(ns + off, load<i32>(g.edgeSrcPtr + off));
      store<i32>(nd + off, load<i32>(g.edgeDstPtr + off));
      store<i32>(nk + off, load<i32>(g.edgeKindPtr + off));
    }
    g.edgeSrcPtr = ns;
    g.edgeDstPtr = nd;
    g.edgeKindPtr = nk;
    g.edgeCap = nc;
  }

  let off: usize = (g.edgeCount * 4) as usize;
  store<i32>(g.edgeSrcPtr + off, src);
  store<i32>(g.edgeDstPtr + off, dst);
  store<i32>(g.edgeKindPtr + off, kind);
  g.edgeCount += 1;
  g.sccComputed = 0;
}

// Iterative Tarjan's Strongly Connected Components in O(V + E).
@unsafe
export function topoComputeSccs(graphPtr: usize): i32 {
  if (graphPtr == 0) return 0;
  let g: TopoGraph = changetype<TopoGraph>(graphPtr);
  let n: i32 = g.nodeCount;
  let m: i32 = g.edgeCount;
  if (n <= 0) {
    g.sccCount = 0;
    g.cycleCount = 0;
    g.hasCycle = 0;
    g.sccComputed = 1;
    return 0;
  }

  let mark: usize = scratchMark();

  // Build adjacency list using head[n] and nextEdge[m].
  let headPtr: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let nextEdgePtr: ptr<i32> = scratchAlloc((m > 0 ? m : 1) * 4) as ptr<i32>;
  let selfLoopPtr: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) {
    headPtr[i] = -1;
    selfLoopPtr[i] = 0;
    store<i32>(g.sccIdPtr + ((i * 4) as usize), -1);
  }
  for (let e: i32 = 0; e < m; e++) {
    let u: i32 = load<i32>(g.edgeSrcPtr + ((e * 4) as usize));
    let v: i32 = load<i32>(g.edgeDstPtr + ((e * 4) as usize));
    if (u == v) selfLoopPtr[u] = 1;
    nextEdgePtr[e] = headPtr[u];
    headPtr[u] = e;
  }

  let idxArr: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let lowArr: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let onStack: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let tarjanStack: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let dfsNode: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let dfsEdge: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;

  for (let i: i32 = 0; i < n; i++) {
    idxArr[i] = -1;
    lowArr[i] = 0;
    onStack[i] = 0;
  }

  let curIndex: i32 = 0;
  let tTop: i32 = 0;
  let sccCount: i32 = 0;
  let cycleCount: i32 = 0;

  for (let start: i32 = 0; start < n; start++) {
    if (idxArr[start] != -1) continue;

    let dTop: i32 = 0;
    idxArr[start] = curIndex;
    lowArr[start] = curIndex;
    curIndex += 1;
    tarjanStack[tTop] = start;
    tTop += 1;
    onStack[start] = 1;
    dfsNode[dTop] = start;
    dfsEdge[dTop] = headPtr[start];
    dTop += 1;

    while (dTop > 0) {
      let frame: i32 = dTop - 1;
      let u: i32 = dfsNode[frame];
      let e: i32 = dfsEdge[frame];

      if (e != -1) {
        dfsEdge[frame] = nextEdgePtr[e];
        let v: i32 = load<i32>(g.edgeDstPtr + ((e * 4) as usize));
        if (idxArr[v] == -1) {
          idxArr[v] = curIndex;
          lowArr[v] = curIndex;
          curIndex += 1;
          tarjanStack[tTop] = v;
          tTop += 1;
          onStack[v] = 1;
          dfsNode[dTop] = v;
          dfsEdge[dTop] = headPtr[v];
          dTop += 1;
        } else if (onStack[v] != 0) {
          if (idxArr[v] < lowArr[u]) lowArr[u] = idxArr[v];
        }
      } else {
        dTop -= 1;
        if (dTop > 0) {
          let parent: i32 = dfsNode[dTop - 1];
          if (lowArr[u] < lowArr[parent]) lowArr[parent] = lowArr[u];
        }
        if (lowArr[u] == idxArr[u]) {
          let sccSize: i32 = 0;
          let hasSelf: i32 = 0;
          while (tTop > 0) {
            tTop -= 1;
            let w: i32 = tarjanStack[tTop];
            onStack[w] = 0;
            store<i32>(g.sccIdPtr + ((w * 4) as usize), sccCount);
            sccSize += 1;
            if (selfLoopPtr[w] != 0) hasSelf = 1;
            if (w == u) break;
          }
          if (sccSize > 1 || hasSelf != 0) cycleCount += 1;
          sccCount += 1;
        }
      }
    }
  }

  g.sccCount = sccCount;
  g.cycleCount = cycleCount;
  g.hasCycle = cycleCount > 0 ? 1 : 0;
  g.sccComputed = 1;
  scratchReset(mark);
  return sccCount;
}

@unsafe
export function topoDetectCycles(graphPtr: usize): i32 {
  if (graphPtr == 0) return 0;
  let g: TopoGraph = changetype<TopoGraph>(graphPtr);
  if (g.sccComputed == 0) topoComputeSccs(graphPtr);
  return g.cycleCount;
}

@unsafe
export function topoEmitJson(graphPtr: usize, bufPtr: usize): void {
  if (graphPtr == 0 || bufPtr == 0) return;
  let g: TopoGraph = changetype<TopoGraph>(graphPtr);
  if (g.sccComputed == 0) topoComputeSccs(graphPtr);

  bufStr(bufPtr, "{\"nodeCount\":");
  bufI32(bufPtr, g.nodeCount);
  bufStr(bufPtr, ",\"edgeCount\":");
  bufI32(bufPtr, g.edgeCount);
  bufStr(bufPtr, ",\"sccCount\":");
  bufI32(bufPtr, g.sccCount);
  bufStr(bufPtr, ",\"cycleCount\":");
  bufI32(bufPtr, g.cycleCount);
  bufStr(bufPtr, ",\"hasCycle\":");
  bufStr(bufPtr, g.hasCycle != 0 ? "true" : "false");

  bufStr(bufPtr, ",\"sccs\":[");
  for (let i: i32 = 0; i < g.nodeCount; i++) {
    if (i > 0) bufStr(bufPtr, ",");
    bufI32(bufPtr, load<i32>(g.sccIdPtr + ((i * 4) as usize)));
  }
  bufStr(bufPtr, "],\"edges\":[");
  for (let e: i32 = 0; e < g.edgeCount; e++) {
    if (e > 0) bufStr(bufPtr, ",");
    let off: usize = (e * 4) as usize;
    bufStr(bufPtr, "{\"src\":");
    bufI32(bufPtr, load<i32>(g.edgeSrcPtr + off));
    bufStr(bufPtr, ",\"dst\":");
    bufI32(bufPtr, load<i32>(g.edgeDstPtr + off));
    bufStr(bufPtr, ",\"kind\":");
    bufI32(bufPtr, load<i32>(g.edgeKindPtr + off));
    bufStr(bufPtr, "}");
  }
  bufStr(bufPtr, "]}");
}
