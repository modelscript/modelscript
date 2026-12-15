// SPDX-License-Identifier: AGPL-3.0-or-later
// Rule Dependency Topology Graph & Tarjan Strongly Connected Components (SCC).
import { stdAlloc } from "../alloc/arena";

export struct TopoGraph {
  numNodes: i32;
  edgeCap: i32;
  edgeCount: i32;
  srcPtr: usize;
  dstPtr: usize;
}

export function topoNew(numNodes: i32, edgeCap: i32): usize {
  let n: i32 = numNodes > 0 ? numNodes : 16;
  let ec: i32 = edgeCap > 0 ? edgeCap : 256;
  let gp: usize = stdAlloc(sizeof(TopoGraph));
  let g: TopoGraph = changetype<TopoGraph>(gp);
  g.numNodes = n;
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.srcPtr = stdAlloc(ec * 4);
  g.dstPtr = stdAlloc(ec * 4);
  return gp;
}

export function topoAddEdge(gPtr: usize, fromNode: i32, toNode: i32): bool {
  if (gPtr == 0) return false;
  let g: TopoGraph = changetype<TopoGraph>(gPtr);
  if (fromNode < 0 || toNode < 0 || fromNode >= g.numNodes || toNode >= g.numNodes) return false;
  if (g.edgeCount >= g.edgeCap) return false;
  let sp: ptr<i32> = g.srcPtr as ptr<i32>;
  let dp: ptr<i32> = g.dstPtr as ptr<i32>;
  sp[g.edgeCount] = fromNode;
  dp[g.edgeCount] = toNode;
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

  let sp: ptr<i32> = g.srcPtr as ptr<i32>;
  let dp: ptr<i32> = g.dstPtr as ptr<i32>;
  for (let e: i32 = 0; e < g.edgeCount; e++) {
    if (sp[e] == v) {
      let w: i32 = dp[e];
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

export function topoTarjanScc(gPtr: usize, outSccId: ptr<i32>): i32 {
  if (gPtr == 0) return 0;
  let g: TopoGraph = changetype<TopoGraph>(gPtr);
  let n: i32 = g.numNodes;
  let stPtr: usize = stdAlloc(sizeof(TarjanState));
  let st: TarjanState = changetype<TarjanState>(stPtr);
  st.idxArr = stdAlloc(n * 4) as ptr<i32>;
  st.lowArr = stdAlloc(n * 4) as ptr<i32>;
  st.onStk = stdAlloc(n * 4) as ptr<i32>;
  st.stk = stdAlloc(n * 4) as ptr<i32>;
  st.stkTop = 0;
  st.curIdx = 0;
  st.sccCnt = 0;
  st.outScc = outSccId;

  for (let i: i32 = 0; i < n; i++) {
    st.idxArr[i] = -1;
    st.lowArr[i] = -1;
    st.onStk[i] = 0;
    outSccId[i] = -1;
  }

  for (let v: i32 = 0; v < n; v++) {
    if (st.idxArr[v] < 0) {
      strongConnect(g, st, v);
    }
  }
  return st.sccCnt;
}

export function topoHasCycle(gPtr: usize): bool {
  if (gPtr == 0) return false;
  let g: TopoGraph = changetype<TopoGraph>(gPtr);
  let sp: ptr<i32> = g.srcPtr as ptr<i32>;
  let dp: ptr<i32> = g.dstPtr as ptr<i32>;
  for (let e: i32 = 0; e < g.edgeCount; e++) {
    if (sp[e] == dp[e]) return true;
  }
  let scc: ptr<i32> = stdAlloc(g.numNodes * 4) as ptr<i32>;
  let cnt: i32 = topoTarjanScc(gPtr, scc);
  return cnt < g.numNodes;
}
