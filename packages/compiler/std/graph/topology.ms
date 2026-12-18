// SPDX-License-Identifier: AGPL-3.0-or-later
// Rule Dependency Topology Graph & Tarjan Strongly Connected Components (SCC).
import { stdAlloc } from "../alloc/arena";

export struct TopoGraph {
  numNodes: i32;
  edgeCap: i32;
  edgeCount: i32;
  srcPtr: ptr<i32>;
  dstPtr: ptr<i32>;
}

export function topoNew(numNodes: i32, edgeCap: i32): TopoGraph {
  let n: i32 = numNodes if numNodes > 0 else 16;
  let ec: i32 = edgeCap if edgeCap > 0 else 256;
  let g: TopoGraph = stdAlloc(sizeof(TopoGraph)) as TopoGraph;
  g.numNodes = n;
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.srcPtr = stdAlloc(ec * 4) as ptr<i32>;
  g.dstPtr = stdAlloc(ec * 4) as ptr<i32>;
  return g;
}

export function topoAddEdge(g: TopoGraph, fromNode: i32, toNode: i32): bool {
  if ((g as usize) == 0) return false;
  if (fromNode < 0 || toNode < 0 || fromNode >= g.numNodes || toNode >= g.numNodes) return false;
  if (g.edgeCount >= g.edgeCap) return false;
  g.srcPtr[g.edgeCount] = fromNode;
  g.dstPtr[g.edgeCount] = toNode;
  g.edgeCount += 1;
  return true;
}

struct TarjanState {
  idxArr: ptr<i32>;
  lowArr: ptr<i32>;
  onStk: ptr<i32>;
  stk: ptr<i32>;
  stkTop: i32;
  curIdx: i32;
  sccCnt: i32;
  outScc: ptr<i32>;
}

function strongConnect(g: TopoGraph, st: TarjanState, v: i32): void {
  st.idxArr[v] = st.curIdx;
  st.lowArr[v] = st.curIdx;
  st.curIdx += 1;
  st.stk[st.stkTop] = v;
  st.stkTop += 1;
  st.onStk[v] = 1;

  for (e in 0..g.edgeCount) {
    if (g.srcPtr[e] == v) {
      let w: i32 = g.dstPtr[e];
      if (st.idxArr[w] < 0) {
        strongConnect(g, st, w);
        if (st.lowArr[w] < st.lowArr[v]) st.lowArr[v] = st.lowArr[w];
      } else if (st.onStk[w] != 0) {
        if (st.idxArr[w] < st.lowArr[v]) st.lowArr[v] = st.idxArr[w];
      }
    }
  }

  if (st.lowArr[v] == st.idxArr[v]) {
    let cid: i32 = st.sccCnt;
    st.sccCnt += 1;
    while (st.stkTop > 0) {
      st.stkTop -= 1;
      let w: i32 = st.stk[st.stkTop];
      st.onStk[w] = 0;
      st.outScc[w] = cid;
      if (w == v) break;
    }
  }
}

export function topoTarjanScc(g: TopoGraph, outSccId: ptr<i32>): i32 {
  if ((g as usize) == 0) return 0;
  let n: i32 = g.numNodes;
  let st: TarjanState = stdAlloc(sizeof(TarjanState)) as TarjanState;
  st.idxArr = stdAlloc(n * 4) as ptr<i32>;
  st.lowArr = stdAlloc(n * 4) as ptr<i32>;
  st.onStk = stdAlloc(n * 4) as ptr<i32>;
  st.stk = stdAlloc(n * 4) as ptr<i32>;
  st.stkTop = 0;
  st.curIdx = 0;
  st.sccCnt = 0;
  st.outScc = outSccId;

  for (i in 0..n) {
    st.idxArr[i] = -1;
    st.lowArr[i] = -1;
    st.onStk[i] = 0;
    outSccId[i] = -1;
  }

  for (v in 0..n) {
    if (st.idxArr[v] < 0) {
      strongConnect(g, st, v);
    }
  }
  return st.sccCnt;
}

export function topoHasCycle(g: TopoGraph): bool {
  if ((g as usize) == 0) return false;
  for (e in 0..g.edgeCount) {
    if (g.srcPtr[e] == g.dstPtr[e]) return true;
  }
  let scc: ptr<i32> = stdAlloc(g.numNodes * 4) as ptr<i32>;
  let cnt: i32 = topoTarjanScc(g, scc);
  return cnt < g.numNodes;
}
