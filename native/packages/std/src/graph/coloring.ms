// SPDX-License-Identifier: AGPL-3.0-or-later
// Chaitin-Briggs / Iterated Register Coalescing (George-Appel) Graph-Coloring
// Register Allocator over a bit-packed symmetric interference matrix.
// Stage-0 compatible (zero generics, zero closures, strictly unsafe-audited).
import { alloc } from "../mem/arena";

export class ColorGraph {
  numNodes: i32;
  words: i32;
  adjBits: i32*;
}

function cgPopcount32(x: i32): i32 {
  let c: i32 = 0;
  let v: i32 = x;
  while (v != 0) {
    v = v & (v - 1);
    c += 1;
  }
  return c;
}

function cgLowestBit(mask: i32): i32 {
  if (mask == 0) return -1;
  let c: i32 = 0;
  let m: i32 = mask;
  while ((m & 1) == 0 && c < 31) {
    m = m >> 1;
    c += 1;
  }
  return c;
}

function cgFullMask(kColors: i32): i32 {
  if (kColors >= 31) return 0x7fffffff;
  if (kColors <= 0) return 0;
  return (1 << kColors) - 1;
}

function cgFindAlias(alias: i32*, x: i32): i32 {
  let r: i32 = x;
  unsafe {
    while (alias[r] != r) {
      r = alias[r];
    }
    let cur: i32 = x;
    while (cur != r) {
      let nxt: i32 = alias[cur];
      alias[cur] = r;
      cur = nxt;
    }
  }
  return r;
}

export function colorGraphNew(numNodes: i32): ColorGraph {
  let n: i32 = numNodes if numNodes > 0 else 1;
  let w: i32 = (n + 31) >> 5;
  if (w < 1) w = 1;
  let totalWords: usize = (n as usize) * (w as usize);
  let g: ColorGraph = new ColorGraph();
  g.numNodes = n;
  g.words = w;
  let bits: i32* = 0 as i32*;
  unsafe {
    bits = alloc(totalWords * 4) as i32*;
    for (let i: usize = 0; i < totalWords; i += 1) {
      bits[i] = 0;
    }
  }
  g.adjBits = bits;
  return g;
}

export function colorGraphAddEdge(g: ColorGraph, u: i32, v: i32): void {
  let n: i32 = g.numNodes;
  if (u < 0 || v < 0 || u >= n || v >= n || u == v) return;
  let w: i32 = g.words;
  let adj: i32* = g.adjBits;
  let uw: i32 = u * w + (v >> 5);
  let um: i32 = 1 << (v & 31);
  let vw: i32 = v * w + (u >> 5);
  let vm: i32 = 1 << (u & 31);
  unsafe {
    adj[uw] = adj[uw] | um;
    adj[vw] = adj[vw] | vm;
  }
}

export function colorGraphHasEdge(g: ColorGraph, u: i32, v: i32): bool {
  let n: i32 = g.numNodes;
  if (u < 0 || v < 0 || u >= n || v >= n || u == v) return false;
  let w: i32 = g.words;
  let adj: i32* = g.adjBits;
  unsafe {
    return (adj[u * w + (v >> 5)] & (1 << (v & 31))) != 0;
  }
}

// Compute live degree of node u among active (non-removed, canonical alias) nodes.
function cgComputeDegree(
  adj: i32*,
  w: i32,
  n: i32,
  removed: u8*,
  alias: i32*,
  u: i32
): i32 {
  let d: i32 = 0;
  let row: i32 = u * w;
  unsafe {
    for (let wi: i32 = 0; wi < w; wi += 1) {
      let word: i32 = adj[row + wi];
      if (word == 0) continue;
      let base: i32 = wi << 5;
      for (let b: i32 = 0; b < 32; b += 1) {
        if ((word & (1 << b)) == 0) continue;
        let v: i32 = base + b;
        if (v >= n) break;
        if (v != u && removed[v] == 0u8 && alias[v] == v) {
          d += 1;
        }
      }
    }
  }
  return d;
}

// Merge canonical node v into canonical node u in the bit-packed adjacency matrix.
function cgMergeAdj(
  adj: i32*,
  w: i32,
  n: i32,
  removed: u8*,
  alias: i32*,
  u: i32,
  v: i32
): void {
  let uRow: i32 = u * w;
  let vRow: i32 = v * w;
  let uWordIdx: i32 = u >> 5;
  let uBit: i32 = 1 << (u & 31);
  unsafe {
    for (let wi: i32 = 0; wi < w; wi += 1) {
      let vw: i32 = adj[vRow + wi];
      if (vw == 0) continue;
      let uw: i32 = adj[uRow + wi] | vw;
      adj[uRow + wi] = uw;
      let base: i32 = wi << 5;
      for (let b: i32 = 0; b < 32; b += 1) {
        if ((vw & (1 << b)) == 0) continue;
        let nb: i32 = base + b;
        if (nb >= n) break;
        if (nb == u || nb == v) continue;
        let nbRow: i32 = nb * w;
        adj[nbRow + uWordIdx] = adj[nbRow + uWordIdx] | uBit;
        if (removed[nb] == 0u8 && alias[nb] == nb) {
          // caller recomputes degrees cleanly
        }
      }
    }
    // Clear self-loop bit on u
    adj[uRow + uWordIdx] = adj[uRow + uWordIdx] & (uBit ^ -1);
  }
}

// Briggs conservative coalescing test: does (neighbors(u) U neighbors(v)) have
// fewer than kAvail active neighbors with degree >= kAvail?
function cgBriggsSafe(
  adj: i32*,
  w: i32,
  n: i32,
  removed: u8*,
  alias: i32*,
  deg: i32*,
  u: i32,
  v: i32,
  kAvail: i32
): bool {
  let uRow: i32 = u * w;
  let vRow: i32 = v * w;
  let sig: i32 = 0;
  unsafe {
    for (let wi: i32 = 0; wi < w; wi += 1) {
      let comb: i32 = adj[uRow + wi] | adj[vRow + wi];
      if (comb == 0) continue;
      let base: i32 = wi << 5;
      for (let b: i32 = 0; b < 32; b += 1) {
        if ((comb & (1 << b)) == 0) continue;
        let nb: i32 = base + b;
        if (nb >= n) break;
        if (nb == u || nb == v) continue;
        if (removed[nb] == 0u8 && alias[nb] == nb) {
          if (deg[nb] >= kAvail) {
            sig += 1;
            if (sig >= kAvail) return false;
          }
        }
      }
    }
  }
  return true;
}

// Full Chaitin-Briggs / Iterated Register Coalescing solver.
//   kColors:       number of colors (1..31)
//   spillCosts:    optional per-node spill cost (higher = keep in register; 0 ptr = uniform 1.0)
//   allowedMasks:  optional per-node allowed color bitmask (0 ptr = all kColors allowed)
//   preferMasks:   optional per-node preferred color bitmask (0 ptr = lowest color)
//   moveCount:     number of move-related pairs (phi edge copies / reg-reg copies)
//   moveU, moveV:  endpoints of move-related pairs
//   outColors:     output assigned color (0..kColors-1, or -1 if spilled)
//   outSpills:     output 1 if spilled, 0 otherwise
// Returns total spilled node count.
export function colorGraphSolveWeighted(
  g: ColorGraph,
  kColors: i32,
  spillCosts: f64*,
  allowedMasks: i32*,
  preferMasks: i32*,
  moveCount: i32,
  moveU: i32*,
  moveV: i32*,
  outColors: i32*,
  outSpills: i32*
): i32 {
  if (kColors <= 0) return -1;
  let n: i32 = g.numNodes;
  let w: i32 = g.words;
  let adj: i32* = g.adjBits;
  let fullM: i32 = cgFullMask(kColors);

  let removed: u8* = 0 as u8*;
  let frozen: u8* = 0 as u8*;
  let moveRel: i32* = 0 as i32*;
  let deg: i32* = 0 as i32*;
  let alias: i32* = 0 as i32*;
  let allow: i32* = 0 as i32*;
  let availK: i32* = 0 as i32*;
  let costs: f64* = 0 as f64*;
  let stk: i32* = 0 as i32*;
  let moveDone: u8* = 0 as u8*;
  unsafe {
    removed = alloc(n as usize) as u8*;
    frozen = alloc(n as usize) as u8*;
    moveRel = alloc((n as usize) * 4) as i32*;
    deg = alloc((n as usize) * 4) as i32*;
    alias = alloc((n as usize) * 4) as i32*;
    allow = alloc((n as usize) * 4) as i32*;
    availK = alloc((n as usize) * 4) as i32*;
    costs = alloc((n as usize) * 8) as f64*;
    stk = alloc((n as usize) * 4) as i32*;
    moveDone = alloc(((moveCount + 1) as usize)) as u8*;
  }

  // Move adjacency counts (for biased coloring & IRC defer)
  let hasMoveInfo: bool = moveCount > 0 && (moveU as usize) != 0 && (moveV as usize) != 0;
  unsafe {
    for (let u: i32 = 0; u < n; u += 1) {
      outColors[u] = -1;
      outSpills[u] = 0;
      removed[u] = 0u8;
      frozen[u] = 0u8;
      moveRel[u] = 0;
      alias[u] = u;
      let am: i32 = allowedMasks[u] & fullM if (allowedMasks as usize) != 0 else fullM;
      allow[u] = am;
      availK[u] = cgPopcount32(am);
      costs[u] = spillCosts[u] if (spillCosts as usize) != 0 else 1.0;
    }
    if (hasMoveInfo) {
      for (let mi: i32 = 0; mi < moveCount; mi += 1) {
        let u: i32 = moveU[mi];
        let v: i32 = moveV[mi];
        if (u >= 0 && u < n && v >= 0 && v < n && u != v) {
          moveDone[mi] = 0u8;
          moveRel[u] = moveRel[u] + 1;
          moveRel[v] = moveRel[v] + 1;
        } else {
          moveDone[mi] = 1u8;
        }
      }
    }
  }

  let remaining: i32 = 0;
  unsafe {
    for (let u: i32 = 0; u < n; u += 1) {
      if (availK[u] <= 0) {
        // Cannot be colored at all; mark pre-spilled immediately.
        removed[u] = 1u8;
        outSpills[u] = 1;
        deg[u] = 0;
      } else {
        deg[u] = cgComputeDegree(adj, w, n, removed, alias, u);
        remaining += 1;
      }
    }
  }

  let stkTop: i32 = 0;

  while (remaining > 0) {
    // 1. Simplify: pick non-move-related active node with deg[u] < availK[u].
    let pick: i32 = -1;
    unsafe {
      for (let u: i32 = 0; u < n; u += 1) {
        if (removed[u] == 0u8 && alias[u] == u && deg[u] < availK[u]) {
          if (moveRel[u] == 0 || frozen[u] != 0u8) {
            pick = u;
            break;
          }
        }
      }
    }
    if (pick >= 0) {
      unsafe {
        removed[pick] = 1u8;
        stk[stkTop] = pick;
        stkTop += 1;
        remaining -= 1;
        let row: i32 = pick * w;
        for (let wi: i32 = 0; wi < w; wi += 1) {
          let word: i32 = adj[row + wi];
          if (word == 0) continue;
          let base: i32 = wi << 5;
          for (let b: i32 = 0; b < 32; b += 1) {
            if ((word & (1 << b)) == 0) continue;
            let v: i32 = base + b;
            if (v >= n) break;
            if (removed[v] == 0u8 && alias[v] == v && deg[v] > 0) {
              deg[v] = deg[v] - 1;
            }
          }
        }
      }
      continue;
    }

    // 2. Coalesce: try conservative Briggs coalescing on active moves.
    let didCoalesce: bool = false;
    if (hasMoveInfo) {
      unsafe {
        for (let mi: i32 = 0; mi < moveCount; mi += 1) {
          if (moveDone[mi] != 0u8) continue;
          let u: i32 = cgFindAlias(alias, moveU[mi]);
          let v: i32 = cgFindAlias(alias, moveV[mi]);
          if (u == v || removed[u] != 0u8 || removed[v] != 0u8) {
            moveDone[mi] = 1u8;
            continue;
          }
          if (frozen[u] != 0u8 || frozen[v] != 0u8) {
            moveDone[mi] = 1u8;
            continue;
          }
          if (colorGraphHasEdge(g, u, v)) {
            moveDone[mi] = 1u8;
            continue;
          }
          let effMask: i32 = allow[u] & allow[v];
          if (effMask == 0) {
            moveDone[mi] = 1u8;
            continue;
          }
          let effK: i32 = cgPopcount32(effMask);
          if (cgBriggsSafe(adj, w, n, removed, alias, deg, u, v, effK)) {
            // Merge v into u
            let vRow: i32 = v * w;
            // First update degrees of neighbors of v that don't already interfere with u
            let uRow: i32 = u * w;
            for (let wi: i32 = 0; wi < w; wi += 1) {
              let vw: i32 = adj[vRow + wi];
              let uw: i32 = adj[uRow + wi];
              let shared: i32 = vw & uw;
              if (shared != 0) {
                let base: i32 = wi << 5;
                for (let b: i32 = 0; b < 32; b += 1) {
                  if ((shared & (1 << b)) == 0) continue;
                  let nb: i32 = base + b;
                  if (nb >= n) break;
                  if (removed[nb] == 0u8 && alias[nb] == nb && deg[nb] > 0) {
                    deg[nb] = deg[nb] - 1;
                  }
                }
              }
            }
            cgMergeAdj(adj, w, n, removed, alias, u, v);
            alias[v] = u;
            allow[u] = effMask;
            availK[u] = effK;
            costs[u] = costs[u] + costs[v];
            moveRel[u] = moveRel[u] + moveRel[v];
            deg[u] = cgComputeDegree(adj, w, n, removed, alias, u);
            remaining -= 1;
            moveDone[mi] = 1u8;
            didCoalesce = true;
            break;
          }
        }
      }
      if (didCoalesce) continue;
    }

    // 3. Freeze: pick a low-degree move-related node and freeze it.
    let freezePick: i32 = -1;
    let freezeDeg: i32 = 0x7fffffff;
    unsafe {
      for (let u: i32 = 0; u < n; u += 1) {
        if (removed[u] == 0u8 && alias[u] == u && frozen[u] == 0u8 && moveRel[u] > 0 && deg[u] < availK[u]) {
          if (deg[u] < freezeDeg) {
            freezeDeg = deg[u];
            freezePick = u;
          }
        }
      }
    }
    if (freezePick >= 0) {
      unsafe {
        frozen[freezePick] = 1u8;
      }
      continue;
    }

    // 4. Potential Spill: pick active node minimizing spillCost[u] / max(1, deg[u]).
    let spillPick: i32 = -1;
    let bestMetric: f64 = 1.0e300;
    unsafe {
      for (let u: i32 = 0; u < n; u += 1) {
        if (removed[u] == 0u8 && alias[u] == u) {
          let d: i32 = deg[u];
          let denom: f64 = (d if d > 0 else 1) as f64;
          let metric: f64 = costs[u] / denom;
          if (spillPick < 0 || metric < bestMetric) {
            bestMetric = metric;
            spillPick = u;
          }
        }
      }
    }
    if (spillPick < 0) break;
    unsafe {
      removed[spillPick] = 1u8;
      stk[stkTop] = spillPick;
      stkTop += 1;
      remaining -= 1;
      let row: i32 = spillPick * w;
      for (let wi: i32 = 0; wi < w; wi += 1) {
        let word: i32 = adj[row + wi];
        if (word == 0) continue;
        let base: i32 = wi << 5;
        for (let b: i32 = 0; b < 32; b += 1) {
          if ((word & (1 << b)) == 0) continue;
          let v: i32 = base + b;
          if (v >= n) break;
          if (removed[v] == 0u8 && alias[v] == v && deg[v] > 0) {
            deg[v] = deg[v] - 1;
          }
        }
      }
    }
  }

  // 5. Select: pop in reverse order, assign color respecting allowedMasks,
  //    biased toward move-related neighbors and preferMasks.
  let spills: i32 = 0;
  unsafe {
    for (let u: i32 = 0; u < n; u += 1) {
      if (outSpills[u] != 0) spills += 1;
    }
    while (stkTop > 0) {
      stkTop -= 1;
      let u: i32 = stk[stkTop];
      let forbidden: i32 = 0;
      let row: i32 = u * w;
      for (let wi: i32 = 0; wi < w; wi += 1) {
        let word: i32 = adj[row + wi];
        if (word == 0) continue;
        let base: i32 = wi << 5;
        for (let b: i32 = 0; b < 32; b += 1) {
          if ((word & (1 << b)) == 0) continue;
          let v: i32 = base + b;
          if (v >= n) break;
          let rv: i32 = cgFindAlias(alias, v);
          let cv: i32 = outColors[rv];
          if (cv >= 0 && cv < kColors) {
            forbidden = forbidden | (1 << cv);
          }
        }
      }
      let avail: i32 = allow[u] & (forbidden ^ -1);
      if (avail == 0) {
        outColors[u] = -1;
        outSpills[u] = 1;
        spills += 1;
        continue;
      }
      let chosen: i32 = -1;
      // Biased coloring: prefer color already assigned to a move-related partner.
      if (hasMoveInfo) {
        for (let mi: i32 = 0; mi < moveCount; mi += 1) {
          let ru: i32 = cgFindAlias(alias, moveU[mi]);
          let rv: i32 = cgFindAlias(alias, moveV[mi]);
          if (ru == u && rv != u) {
            let cv: i32 = outColors[rv];
            if (cv >= 0 && (avail & (1 << cv)) != 0) {
              chosen = cv;
              break;
            }
          } else if (rv == u && ru != u) {
            let cu: i32 = outColors[ru];
            if (cu >= 0 && (avail & (1 << cu)) != 0) {
              chosen = cu;
              break;
            }
          }
        }
      }
      if (chosen < 0 && (preferMasks as usize) != 0) {
        let pref: i32 = avail & preferMasks[u];
        if (pref != 0) chosen = cgLowestBit(pref);
      }
      if (chosen < 0) chosen = cgLowestBit(avail);
      outColors[u] = chosen;
      outSpills[u] = 0;
    }
    // Propagate coalesced alias results to all merged vertices.
    for (let u: i32 = 0; u < n; u += 1) {
      let r: i32 = cgFindAlias(alias, u);
      if (r != u) {
        outColors[u] = outColors[r];
        outSpills[u] = outSpills[r];
      }
    }
  }
  return spills;
}

// Standard Chaitin-Briggs k-coloring without move hints or spill weights.
// Writes assigned colors (0..kColors-1, or -1 if spilled) to outColors and 1/0 to outSpills.
// Returns total spilled vertex count.
export function colorGraphSolve(
  g: ColorGraph,
  kColors: i32,
  outColors: i32*,
  outSpills: i32*
): i32 {
  unsafe {
    return colorGraphSolveWeighted(
      g,
      kColors,
      0 as f64*,
      0 as i32*,
      0 as i32*,
      0,
      0 as i32*,
      0 as i32*,
      outColors,
      outSpills
    );
  }
}
