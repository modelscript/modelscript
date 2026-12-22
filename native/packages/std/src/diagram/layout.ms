// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic Sugiyama Layered Graph Layout & Fruchterman-Reingold Force Layout.
import { scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { abs, cos, max, min, sin, sqrt } from "../core/math";
import { DiagramScene } from "./ir";

function diagLayParentsAndDepth(
  sc: DiagramScene,
  n: i32,
  isParent: u8*,
  depthBuf: i32*
): i32 {
  let maxDepth: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      isParent[i] = 0u8;
      depthBuf[i] = 0;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let p: i32 = sc.parentIdx[i];
      if (p >= 0 && p < n && p != i) {
        isParent[p] = 1u8;
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let d: i32 = 0;
      let cur: i32 = sc.parentIdx[i];
      let guard: i32 = 0;
      while (cur >= 0 && cur < n && guard < 32) {
        d += 1;
        cur = sc.parentIdx[cur];
        guard += 1;
      }
      depthBuf[i] = d;
      if (d > maxDepth) maxDepth = d;
    }
  }
  return maxDepth;
}

function diagLayIsAncestor(sc: DiagramScene, n: i32, anc: i32, node: i32): bool {
  let cur: i32 = node;
  let guard: i32 = 0;
  unsafe {
    while (cur >= 0 && cur < n && guard < 32) {
      if (cur == anc) return true;
      cur = sc.parentIdx[cur];
      guard += 1;
    }
  }
  return false;
}

function diagLayShiftSubtree(sc: DiagramScene, n: i32, root: i32, dx: f64, dy: f64): void {
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      if (diagLayIsAncestor(sc, n, root, i)) {
        sc.x[i] = sc.x[i] + dx;
        sc.y[i] = sc.y[i] + dy;
      }
    }
  }
}

function diagLayFitContainers(
  sc: DiagramScene,
  n: i32,
  isParent: u8*,
  depthBuf: i32*,
  maxDepth: i32
): void {
  let padX: f64 = 24.0;
  let padTop: f64 = 38.0;
  let padBot: f64 = 24.0;

  unsafe {
    let d: i32 = maxDepth;
    while (d >= 0) {
      for (let c: i32 = 0; c < n; c += 1) {
        if ((isParent[c] as i32) == 0 || depthBuf[c] != d) continue;
        let minX: f64 = 1.0e18;
        let minY: f64 = 1.0e18;
        let maxX: f64 = -1.0e18;
        let maxY: f64 = -1.0e18;
        let found: i32 = 0;
        for (let i: i32 = 0; i < n; i += 1) {
          if (sc.parentIdx[i] != c) continue;
          if (sc.x[i] < minX) minX = sc.x[i];
          if (sc.y[i] < minY) minY = sc.y[i];
          if (sc.x[i] + sc.w[i] > maxX) maxX = sc.x[i] + sc.w[i];
          if (sc.y[i] + sc.h[i] > maxY) maxY = sc.y[i] + sc.h[i];
          found += 1;
        }
        if (found > 0) {
          sc.x[c] = minX - padX;
          sc.y[c] = minY - padTop;
          let bw: f64 = (maxX - minX) + 2.0 * padX;
          if (bw < 150.0) bw = 150.0;
          sc.w[c] = bw;
          sc.h[c] = (maxY - minY) + padTop + padBot;
        }
      }
      d -= 1;
    }
  }
}

@alloc(ManualScratch)
function diagLayFinalize(sc: DiagramScene, n: i32): void {
  unsafe {
    let isParent: u8* = scratchAlloc(n as usize) as u8*;
    let depthBuf: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let maxDepth: i32 = diagLayParentsAndDepth(sc, n, isParent, depthBuf);

    diagLayFitContainers(sc, n, isParent, depthBuf, maxDepth);

    let margin: f64 = 24.0;
    for (let pass: i32 = 0; pass < 4; pass += 1) {
      let moved: bool = false;
      for (let a: i32 = 0; a < n; a += 1) {
        if ((isParent[a] as i32) == 0) continue;
        for (let b: i32 = a + 1; b < n; b += 1) {
          if ((isParent[b] as i32) == 0) continue;
          if (diagLayIsAncestor(sc, n, a, b) || diagLayIsAncestor(sc, n, b, a)) continue;
          let ax1: f64 = sc.x[a];
          let ay1: f64 = sc.y[a];
          let ax2: f64 = ax1 + sc.w[a];
          let ay2: f64 = ay1 + sc.h[a];
          let bx1: f64 = sc.x[b];
          let by1: f64 = sc.y[b];
          let bx2: f64 = bx1 + sc.w[b];
          let by2: f64 = by1 + sc.h[b];

          let ox: f64 = min(ax2, bx2) - max(ax1, bx1) + margin;
          let oy: f64 = min(ay2, by2) - max(ay1, by1) + margin;
          if (ox > 0.0 && oy > 0.0) {
            if (ox <= oy) {
              let dirX: f64 = ox if (bx1 + sc.w[b] * 0.5) >= (ax1 + sc.w[a] * 0.5) else -ox;
              diagLayShiftSubtree(sc, n, b, dirX, 0.0);
            } else {
              let dirY: f64 = oy if (by1 + sc.h[b] * 0.5) >= (ay1 + sc.h[a] * 0.5) else -oy;
              diagLayShiftSubtree(sc, n, b, 0.0, dirY);
            }
            moved = true;
          }
        }
      }
      if (!moved) break;
      diagLayFitContainers(sc, n, isParent, depthBuf, maxDepth);
    }

    let minX: f64 = 1.0e18;
    let minY: f64 = 1.0e18;
    for (let i: i32 = 0; i < n; i += 1) {
      if (sc.x[i] < minX) minX = sc.x[i];
      if (sc.y[i] < minY) minY = sc.y[i];
    }
    let shiftX: f64 = (32.0 - minX) if minX < 32.0 else 0.0;
    let shiftY: f64 = (32.0 - minY) if minY < 32.0 else 0.0;
    if (shiftX > 0.0 || shiftY > 0.0) {
      for (let i: i32 = 0; i < n; i += 1) {
        sc.x[i] = sc.x[i] + shiftX;
        sc.y[i] = sc.y[i] + shiftY;
      }
    }
  }
}

function diagLayDagSrc(sc: DiagramScene, revFlag: u8*, e: i32): i32 {
  unsafe {
    return sc.edgeDst[e] if (revFlag[e] as i32) != 0 else sc.edgeSrc[e];
  }
}

function diagLayDagDst(sc: DiagramScene, revFlag: u8*, e: i32): i32 {
  unsafe {
    return sc.edgeSrc[e] if (revFlag[e] as i32) != 0 else sc.edgeDst[e];
  }
}

@alloc(ManualScratch)
export function diagLayoutSugiyama(sc: DiagramScene, hGap: f64, vGap: f64): i32 {
  if ((sc as usize) == 0) return -1;
  let n: i32 = sc.nodeCount;
  if (n <= 0) return 0;
  if (n == 1) {
    unsafe {
      sc.x[0] = 48.0;
      sc.y[0] = 48.0;
      sc.layer[0] = 0;
      sc.order[0] = 0;
    }
    return 1;
  }

  let m: i32 = sc.edgeCount;
  let saved: usize = scratchMark();
  let layerCount: i32 = 1;

  unsafe {
    let isParent: u8* = scratchAlloc(n as usize) as u8*;
    let depthBuf: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    diagLayParentsAndDepth(sc, n, isParent, depthBuf);

    let mAlloc: i32 = m if m > 0 else 1;
    let revFlag: u8* = scratchAlloc(mAlloc as usize) as u8*;
    let edgeActive: u8* = scratchAlloc(mAlloc as usize) as u8*;
    let nextOut: i32* = scratchAlloc((mAlloc as usize) * 4usize) as i32*;
    let headOut: i32* = scratchAlloc((n as usize) * 4usize) as i32*;

    for (let i: i32 = 0; i < n; i += 1) headOut[i] = -1;
    for (let e: i32 = 0; e < m; e += 1) {
      revFlag[e] = 0u8;
      let s: i32 = sc.edgeSrc[e];
      let d: i32 = sc.edgeDst[e];
      if (s >= 0 && s < n && d >= 0 && d < n && s != d && (isParent[s] as i32) == 0 && (isParent[d] as i32) == 0) {
        edgeActive[e] = 1u8;
        nextOut[e] = headOut[s];
        headOut[s] = e;
      } else {
        edgeActive[e] = 0u8;
        nextOut[e] = -1;
      }
    }

    // 1. Cycle breaking via iterative DFS back-edge reversal
    let dfsState: u8* = scratchAlloc(n as usize) as u8*;
    let stkNode: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let stkEdge: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) dfsState[i] = 0u8;

    for (let start: i32 = 0; start < n; start += 1) {
      if ((isParent[start] as i32) != 0 || (dfsState[start] as i32) != 0) continue;
      let sp: i32 = 0;
      dfsState[start] = 1u8;
      stkNode[0] = start;
      stkEdge[0] = headOut[start];
      sp = 1;

      while (sp > 0) {
        let top: i32 = sp - 1;
        let u: i32 = stkNode[top];
        let e: i32 = stkEdge[top];
        if (e < 0) {
          dfsState[u] = 2u8;
          sp -= 1;
        } else {
          stkEdge[top] = nextOut[e];
          let v: i32 = sc.edgeDst[e];
          if ((dfsState[v] as i32) == 1) {
            revFlag[e] = 1u8;
          } else if ((dfsState[v] as i32) == 0) {
            dfsState[v] = 1u8;
            stkNode[sp] = v;
            stkEdge[sp] = headOut[v];
            sp += 1;
          }
        }
      }
    }

    // 2. Longest-path layering on the acyclic graph (Kahn topological sweep)
    for (let i: i32 = 0; i < n; i += 1) {
      headOut[i] = -1;
      sc.layer[i] = 0;
    }
    let inDeg: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) inDeg[i] = 0;

    for (let e: i32 = 0; e < m; e += 1) {
      if ((edgeActive[e] as i32) == 0) continue;
      let u: i32 = diagLayDagSrc(sc, revFlag, e);
      let v: i32 = diagLayDagDst(sc, revFlag, e);
      nextOut[e] = headOut[u];
      headOut[u] = e;
      inDeg[v] = inDeg[v] + 1;
    }

    let queue: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let qHead: i32 = 0;
    let qTail: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      if ((isParent[i] as i32) == 0 && inDeg[i] == 0) {
        queue[qTail] = i;
        qTail += 1;
      }
    }

    let maxLayer: i32 = 0;
    while (qHead < qTail) {
      let u: i32 = queue[qHead];
      qHead += 1;
      let lu: i32 = sc.layer[u];
      if (lu > maxLayer) maxLayer = lu;
      let e: i32 = headOut[u];
      while (e >= 0) {
        let v: i32 = diagLayDagDst(sc, revFlag, e);
        if (sc.layer[v] < lu + 1) {
          sc.layer[v] = lu + 1;
          if (sc.layer[v] > maxLayer) maxLayer = sc.layer[v];
        }
        inDeg[v] = inDeg[v] - 1;
        if (inDeg[v] == 0) {
          queue[qTail] = v;
          qTail += 1;
        }
        e = nextOut[e];
      }
    }
    layerCount = maxLayer + 1;

    // 3. Layer bucketing & barycenter crossing minimization
    let layerCounts: i32* = scratchAlloc((layerCount as usize) * 4usize) as i32*;
    let layerOffsets: i32* = scratchAlloc(((layerCount + 1) as usize) * 4usize) as i32*;
    let layerCursor: i32* = scratchAlloc((layerCount as usize) * 4usize) as i32*;
    let layerNodes: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let bary: f64* = scratchAlloc((n as usize) * 8usize) as f64*;

    for (let l: i32 = 0; l < layerCount; l += 1) layerCounts[l] = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      if ((isParent[i] as i32) != 0) continue;
      let l: i32 = sc.layer[i];
      layerCounts[l] = layerCounts[l] + 1;
    }

    layerOffsets[0] = 0;
    for (let l: i32 = 0; l < layerCount; l += 1) {
      layerOffsets[l + 1] = layerOffsets[l] + layerCounts[l];
      layerCursor[l] = layerOffsets[l];
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if ((isParent[i] as i32) != 0) continue;
      let l: i32 = sc.layer[i];
      let pos: i32 = layerCursor[l];
      layerNodes[pos] = i;
      layerCursor[l] = pos + 1;
    }

    for (let l: i32 = 0; l < layerCount; l += 1) {
      let sOff: i32 = layerOffsets[l];
      let eOff: i32 = layerOffsets[l + 1];
      for (let i: i32 = sOff + 1; i < eOff; i += 1) {
        let key: i32 = layerNodes[i];
        let kp: i32 = sc.parentIdx[key];
        let j: i32 = i - 1;
        while (j >= sOff) {
          let cur: i32 = layerNodes[j];
          let cp: i32 = sc.parentIdx[cur];
          let moveRight: bool = (cp > kp) if cp != kp else (cur > key);
          if (!moveRight) break;
          layerNodes[j + 1] = cur;
          j -= 1;
        }
        layerNodes[j + 1] = key;
      }
      for (let i: i32 = sOff; i < eOff; i += 1) {
        sc.order[layerNodes[i]] = i - sOff;
      }
    }

    let adjHead: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let adjEdgeCount: i32 = (m * 2) if m > 0 else 1;
    let adjTo: i32* = scratchAlloc((adjEdgeCount as usize) * 4usize) as i32*;
    let adjNext: i32* = scratchAlloc((adjEdgeCount as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) adjHead[i] = -1;
    let adjIdx: i32 = 0;
    for (let e: i32 = 0; e < m; e += 1) {
      if ((edgeActive[e] as i32) == 0) continue;
      let u: i32 = sc.edgeSrc[e];
      let v: i32 = sc.edgeDst[e];
      adjTo[adjIdx] = v;
      adjNext[adjIdx] = adjHead[u];
      adjHead[u] = adjIdx;
      adjIdx += 1;

      adjTo[adjIdx] = u;
      adjNext[adjIdx] = adjHead[v];
      adjHead[v] = adjIdx;
      adjIdx += 1;
    }

    for (let sweep: i32 = 0; sweep < 4; sweep += 1) {
      let topDown: bool = (sweep & 1) == 0;
      let step: i32 = 1 if topDown else -1;
      let lStart: i32 = 1 if topDown else (layerCount - 2);
      let lEnd: i32 = layerCount if topDown else -1;
      let l: i32 = lStart;
      while (l != lEnd) {
        let adjLayer: i32 = l - step;
        let sOff: i32 = layerOffsets[l];
        let eOff: i32 = layerOffsets[l + 1];
        for (let i: i32 = sOff; i < eOff; i += 1) {
          let u: i32 = layerNodes[i];
          let sumOrd: f64 = 0.0;
          let deg: i32 = 0;
          let ae: i32 = adjHead[u];
          while (ae >= 0) {
            let nb: i32 = adjTo[ae];
            if (sc.layer[nb] == adjLayer) {
              sumOrd += sc.order[nb] as f64;
              deg += 1;
            }
            ae = adjNext[ae];
          }
          bary[u] = (sumOrd / (deg as f64)) if deg > 0 else (sc.order[u] as f64);
        }

        for (let i: i32 = sOff + 1; i < eOff; i += 1) {
          let key: i32 = layerNodes[i];
          let kb: f64 = bary[key];
          let kp: i32 = sc.parentIdx[key];
          let ko: i32 = sc.order[key];
          let j: i32 = i - 1;
          while (j >= sOff) {
            let cur: i32 = layerNodes[j];
            let cb: f64 = bary[cur];
            let cp: i32 = sc.parentIdx[cur];
            let co: i32 = sc.order[cur];
            let moveRight: bool = false;
            if (abs(cb - kb) > 1.0e-9) {
              moveRight = cb > kb;
            } else if (cp != kp) {
              moveRight = cp > kp;
            } else {
              moveRight = co > ko;
            }
            if (!moveRight) break;
            layerNodes[j + 1] = cur;
            j -= 1;
          }
          layerNodes[j + 1] = key;
        }
        for (let i: i32 = sOff; i < eOff; i += 1) {
          sc.order[layerNodes[i]] = i - sOff;
        }
        l += step;
      }
    }

    // 4. X / Y Coordinate assignment
    let hg: f64 = hGap if hGap > 4.0 else 48.0;
    let vg: f64 = vGap if vGap > 4.0 else 64.0;
    let layerW: f64* = scratchAlloc((layerCount as usize) * 8usize) as f64*;
    let maxRowW: f64 = 0.0;
    let curY: f64 = 48.0;

    for (let l: i32 = 0; l < layerCount; l += 1) {
      let sOff: i32 = layerOffsets[l];
      let eOff: i32 = layerOffsets[l + 1];
      let curX: f64 = 48.0;
      let maxH: f64 = 0.0;
      let prevParent: i32 = -2;
      let cnt: i32 = 0;

      for (let i: i32 = sOff; i < eOff; i += 1) {
        let u: i32 = layerNodes[i];
        let p: i32 = sc.parentIdx[u];
        if (cnt > 0 && p != prevParent && (p >= 0 || prevParent >= 0)) {
          curX += 40.0;
        }
        sc.x[u] = curX;
        sc.y[u] = curY;
        curX += sc.w[u] + hg;
        if (sc.h[u] > maxH) maxH = sc.h[u];
        prevParent = p;
        cnt += 1;
      }
      let rowW: f64 = (curX - hg - 48.0) if cnt > 0 else 0.0;
      layerW[l] = rowW;
      if (rowW > maxRowW) maxRowW = rowW;
      if (cnt > 0) curY += maxH + vg;
    }

    for (let l: i32 = 0; l < layerCount; l += 1) {
      let shift: f64 = (maxRowW - layerW[l]) * 0.5;
      if (shift <= 0.5) continue;
      let sOff: i32 = layerOffsets[l];
      let eOff: i32 = layerOffsets[l + 1];
      for (let i: i32 = sOff; i < eOff; i += 1) {
        let u: i32 = layerNodes[i];
        sc.x[u] = sc.x[u] + shift;
      }
    }

    diagLayFinalize(sc, n);
  }

  scratchReset(saved);
  return layerCount;
}

@alloc(ManualScratch)
export function diagLayoutForce(sc: DiagramScene, iterations: i32): i32 {
  if ((sc as usize) == 0) return -1;
  let n: i32 = sc.nodeCount;
  if (n <= 0) return 0;

  let iters: i32 = iterations if iterations > 0 else 60;
  let saved: usize = scratchMark();

  unsafe {
    let isParent: u8* = scratchAlloc(n as usize) as u8*;
    let depthBuf: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    diagLayParentsAndDepth(sc, n, isParent, depthBuf);

    let activeNodes: i32* = scratchAlloc((n as usize) * 4usize) as i32*;
    let activeCount: i32 = 0;
    let sizeSum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      if ((isParent[i] as i32) != 0) continue;
      activeNodes[activeCount] = i;
      activeCount += 1;
      sizeSum += sqrt(max(1.0, sc.w[i] * sc.h[i]));
    }
    if (activeCount <= 0) {
      scratchReset(saved);
      return 0;
    }

    let goldenAngle: f64 = 2.399963229728653;
    for (let k: i32 = 0; k < activeCount; k += 1) {
      let u: i32 = activeNodes[k];
      let angle: f64 = (k as f64) * goldenAngle;
      let rad: f64 = 60.0 + 42.0 * sqrt((k + 1) as f64);
      sc.x[u] = 420.0 + rad * cos(angle) - sc.w[u] * 0.5;
      sc.y[u] = 320.0 + rad * sin(angle) - sc.h[u] * 0.5;
    }

    let avgSize: f64 = sizeSum / (activeCount as f64);
    let kDist: f64 = max(165.0, avgSize * 1.9);
    let k2: f64 = kDist * kDist;

    let dispX: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let dispY: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let m: i32 = sc.edgeCount;

    for (let it: i32 = 0; it < iters; it += 1) {
      let temp: f64 = kDist * 0.85 * (1.0 - (it as f64) / ((iters + 1) as f64));
      for (let k: i32 = 0; k < activeCount; k += 1) {
        let u: i32 = activeNodes[k];
        dispX[u] = 0.0;
        dispY[u] = 0.0;
      }

      for (let i: i32 = 0; i < activeCount; i += 1) {
        let u: i32 = activeNodes[i];
        let cxu: f64 = sc.x[u] + sc.w[u] * 0.5;
        let cyu: f64 = sc.y[u] + sc.h[u] * 0.5;
        for (let j: i32 = i + 1; j < activeCount; j += 1) {
          let v: i32 = activeNodes[j];
          let dx: f64 = cxu - (sc.x[v] + sc.w[v] * 0.5);
          let dy: f64 = cyu - (sc.y[v] + sc.h[v] * 0.5);
          let dist: f64 = sqrt(dx * dx + dy * dy);
          if (dist < 1.0) {
            dx = 1.0;
            dy = 0.5;
            dist = 1.118033988749895;
          }
          let fRep: f64 = k2 / dist;
          let fx: f64 = (dx / dist) * fRep;
          let fy: f64 = (dy / dist) * fRep;
          dispX[u] = dispX[u] + fx;
          dispY[u] = dispY[u] + fy;
          dispX[v] = dispX[v] - fx;
          dispY[v] = dispY[v] - fy;
        }
      }

      for (let e: i32 = 0; e < m; e += 1) {
        let s: i32 = sc.edgeSrc[e];
        let d: i32 = sc.edgeDst[e];
        if (s < 0 || s >= n || d < 0 || d >= n || s == d) continue;
        if ((isParent[s] as i32) != 0 || (isParent[d] as i32) != 0) continue;
        let dx: f64 = (sc.x[s] + sc.w[s] * 0.5) - (sc.x[d] + sc.w[d] * 0.5);
        let dy: f64 = (sc.y[s] + sc.h[s] * 0.5) - (sc.y[d] + sc.h[d] * 0.5);
        let dist: f64 = sqrt(dx * dx + dy * dy);
        if (dist > 1.0e-4) {
          let fAttr: f64 = (dist * dist) / kDist;
          let fx: f64 = (dx / dist) * fAttr;
          let fy: f64 = (dy / dist) * fAttr;
          dispX[s] = dispX[s] - fx;
          dispY[s] = dispY[s] - fy;
          dispX[d] = dispX[d] + fx;
          dispY[d] = dispY[d] + fy;
        }
      }

      for (let k: i32 = 0; k < activeCount; k += 1) {
        let u: i32 = activeNodes[k];
        let cxu: f64 = sc.x[u] + sc.w[u] * 0.5;
        let cyu: f64 = sc.y[u] + sc.h[u] * 0.5;
        let dx: f64 = dispX[u] + (420.0 - cxu) * 0.05;
        let dy: f64 = dispY[u] + (320.0 - cyu) * 0.05;
        let dLen: f64 = sqrt(dx * dx + dy * dy);
        if (dLen > 1.0e-6) {
          let step: f64 = min(dLen, temp);
          sc.x[u] = sc.x[u] + (dx / dLen) * step;
          sc.y[u] = sc.y[u] + (dy / dLen) * step;
        }
      }
    }

    let pad: f64 = 28.0;
    for (let pass: i32 = 0; pass < 16; pass += 1) {
      let anyOverlap: bool = false;
      for (let i: i32 = 0; i < activeCount; i += 1) {
        let u: i32 = activeNodes[i];
        for (let j: i32 = i + 1; j < activeCount; j += 1) {
          let v: i32 = activeNodes[j];
          let cxu: f64 = sc.x[u] + sc.w[u] * 0.5;
          let cyu: f64 = sc.y[u] + sc.h[u] * 0.5;
          let cxv: f64 = sc.x[v] + sc.w[v] * 0.5;
          let cyv: f64 = sc.y[v] + sc.h[v] * 0.5;

          let dx: f64 = cxu - cxv;
          let dy: f64 = cyu - cyv;
          let ox: f64 = ((sc.w[u] + sc.w[v]) * 0.5 + pad) - abs(dx);
          let oy: f64 = ((sc.h[u] + sc.h[v]) * 0.5 + pad) - abs(dy);

          if (ox > 0.0 && oy > 0.0) {
            anyOverlap = true;
            if (ox < oy) {
              let sx: f64 = (ox * 0.52) if dx >= 0.0 else (-ox * 0.52);
              sc.x[u] = sc.x[u] + sx;
              sc.x[v] = sc.x[v] - sx;
            } else {
              let sy: f64 = (oy * 0.52) if dy >= 0.0 else (-oy * 0.52);
              sc.y[u] = sc.y[u] + sy;
              sc.y[v] = sc.y[v] - sy;
            }
          }
        }
      }
      if (!anyOverlap) break;
    }

    diagLayFinalize(sc, n);
  }

  scratchReset(saved);
  return iters;
}
