// SPDX-License-Identifier: AGPL-3.0-or-later
// Chaitin-Briggs Optimistic Graph-Coloring Register Allocator.
import { stdAlloc } from "../alloc/arena";

export struct ColorGraph {
  numNodes: i32;
  adjPtr: usize;
}

export function colorGraphNew(numNodes: i32): usize {
  let n: i32 = numNodes > 0 ? numNodes : 1;
  let gp: usize = stdAlloc(sizeof(ColorGraph));
  let g: ColorGraph = changetype<ColorGraph>(gp);
  g.numNodes = n;
  g.adjPtr = stdAlloc(n * n * 4);
  return gp;
}

export function colorGraphAddEdge(gPtr: usize, u: i32, v: i32): void {
  if (gPtr == 0) return;
  let g: ColorGraph = changetype<ColorGraph>(gPtr);
  if (u < 0 || v < 0 || u >= g.numNodes || v >= g.numNodes || u == v) return;
  let adj: ptr<i32> = g.adjPtr as ptr<i32>;
  adj[u * g.numNodes + v] = 1;
  adj[v * g.numNodes + u] = 1;
}

// K-color the interference graph via Chaitin-Briggs simplify/spill/select.
// Writes assigned colors (0..kColors-1, or -1 if spilled) to outColors and 1/0 to outSpills.
// Returns total spilled vertex count.
export function colorGraphSolve(
  gPtr: usize,
  kColors: i32,
  outColors: ptr<i32>,
  outSpills: ptr<i32>
): i32 {
  if (gPtr == 0 || kColors <= 0) return -1;
  let g: ColorGraph = changetype<ColorGraph>(gPtr);
  let n: i32 = g.numNodes;
  let adj: ptr<i32> = g.adjPtr as ptr<i32>;

  let removed: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let deg: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let stk: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let usedColors: ptr<i32> = stdAlloc(kColors * 4) as ptr<i32>;

  for (let u: i32 = 0; u < n; u++) {
    outColors[u] = -1;
    outSpills[u] = 0;
    let d: i32 = 0;
    for (let v: i32 = 0; v < n; v++) {
      if (adj[u * n + v] != 0) d += 1;
    }
    deg[u] = d;
  }

  let stkTop: i32 = 0;
  let remaining: i32 = n;
  while (remaining > 0) {
    let pick: i32 = -1;
    for (let u: i32 = 0; u < n; u++) {
      if (removed[u] == 0 && deg[u] < kColors) {
        pick = u;
        break;
      }
    }
    if (pick < 0) {
      let maxDeg: i32 = -1;
      for (let u: i32 = 0; u < n; u++) {
        if (removed[u] == 0 && deg[u] > maxDeg) {
          maxDeg = deg[u];
          pick = u;
        }
      }
    }
    removed[pick] = 1;
    stk[stkTop] = pick;
    stkTop += 1;
    remaining -= 1;
    for (let v: i32 = 0; v < n; v++) {
      if (removed[v] == 0 && adj[pick * n + v] != 0) {
        deg[v] = deg[v] - 1;
      }
    }
  }

  let spills: i32 = 0;
  while (stkTop > 0) {
    stkTop -= 1;
    let u: i32 = stk[stkTop];
    for (let c: i32 = 0; c < kColors; c++) usedColors[c] = 0;
    for (let v: i32 = 0; v < n; v++) {
      if (adj[u * n + v] != 0 && outColors[v] >= 0) {
        let cv: i32 = outColors[v];
        if (cv < kColors) usedColors[cv] = 1;
      }
    }
    let assigned: i32 = -1;
    for (let c: i32 = 0; c < kColors; c++) {
      if (usedColors[c] == 0) {
        assigned = c;
        break;
      }
    }
    if (assigned >= 0) {
      outColors[u] = assigned;
    } else {
      outColors[u] = -1;
      outSpills[u] = 1;
      spills += 1;
    }
  }
  return spills;
}
