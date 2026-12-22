// SPDX-License-Identifier: AGPL-3.0-or-later
// Rule Dependency Topology Graph & Tarjan Strongly Connected Components (SCC).
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export class TopoGraph {
  numNodes: i32;
  edgeCap: i32;
  edgeCount: i32;
  srcPtr: i32*;
  dstPtr: i32*;
}

export function topoNew(numNodes: i32, edgeCap: i32): TopoGraph {
  let n: i32 = numNodes if numNodes > 0 else 16;
  let ec: i32 = edgeCap if edgeCap > 0 else 256;
  let g = new TopoGraph();
  g.numNodes = n;
  g.edgeCap = ec;
  g.edgeCount = 0;
  unsafe {
    g.srcPtr = alloc((ec as usize) * 4usize) as i32*;
    g.dstPtr = alloc((ec as usize) * 4usize) as i32*;
  }
  return g;
}

export function topoAddEdge(g: TopoGraph, fromNode: i32, toNode: i32): bool {
  if (fromNode < 0 || toNode < 0 || fromNode >= g.numNodes || toNode >= g.numNodes) return false;
  if (g.edgeCount >= g.edgeCap) return false;
  unsafe {
    g.srcPtr[g.edgeCount] = fromNode;
    g.dstPtr[g.edgeCount] = toNode;
  }
  g.edgeCount += 1;
  return true;
}

class TopoTarjanState {
  idxArr: i32*;
  lowArr: i32*;
  onStk: i32*;
  stk: i32*;
  stkTop: i32;
  curIdx: i32;
  sccCnt: i32;
  outScc: i32*;
}

function topoStrongConnect(g: TopoGraph, st: TopoTarjanState, v: i32): void {
  unsafe {
    st.idxArr[v] = st.curIdx;
    st.lowArr[v] = st.curIdx;
    st.curIdx += 1;
    st.stk[st.stkTop] = v;
    st.stkTop += 1;
    st.onStk[v] = 1;

    for (let e: i32 = 0; e < g.edgeCount; e += 1) {
      if (g.srcPtr[e] == v) {
        let w: i32 = g.dstPtr[e];
        if (st.idxArr[w] < 0) {
          topoStrongConnect(g, st, w);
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
}

export function topoTarjanScc(g: TopoGraph, outSccId: i32*): i32 {
  let n: i32 = g.numNodes;
  let st = new TopoTarjanState();
  st.stkTop = 0;
  st.curIdx = 0;
  st.sccCnt = 0;
  st.outScc = outSccId;

  unsafe {
    st.idxArr = alloc((n as usize) * 4usize) as i32*;
    st.lowArr = alloc((n as usize) * 4usize) as i32*;
    st.onStk = alloc((n as usize) * 4usize) as i32*;
    st.stk = alloc((n as usize) * 4usize) as i32*;

    for (let i: i32 = 0; i < n; i += 1) {
      st.idxArr[i] = -1;
      st.lowArr[i] = -1;
      st.onStk[i] = 0;
      outSccId[i] = -1;
    }

    for (let v: i32 = 0; v < n; v += 1) {
      if (st.idxArr[v] < 0) {
        topoStrongConnect(g, st, v);
      }
    }
  }
  return st.sccCnt;
}

export function topoHasCycle(g: TopoGraph): bool {
  unsafe {
    for (let e: i32 = 0; e < g.edgeCount; e += 1) {
      if (g.srcPtr[e] == g.dstPtr[e]) return true;
    }
    let scc = alloc((g.numNodes as usize) * 4usize) as i32*;
    let cnt: i32 = topoTarjanScc(g, scc);
    return cnt < g.numNodes;
  }
}
