// SPDX-License-Identifier: AGPL-3.0-or-later
// Orthogonal Manhattan / Z-Bend / Obstacle-Avoiding Edge Router.
// Pure GC-free ModelScript using scratchMark/scratchReset; safe on WASM32 & x86-64 ELF64.

import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";
import { DiagNodeKind, DiagramScene, diagPushWaypoint } from "./ir";

const FACE_TOP: i32 = 0;
const FACE_RIGHT: i32 = 1;
const FACE_BOTTOM: i32 = 2;
const FACE_LEFT: i32 = 3;

function segIntersectsBoxV(
  x: f64,
  yA: f64,
  yB: f64,
  bx: f64,
  by: f64,
  bw: f64,
  bh: f64,
  pad: f64
): bool {
  let loY: f64 = fmin(yA, yB);
  let hiY: f64 = fmax(yA, yB);
  if (x < bx - pad || x > bx + bw + pad) return false;
  if (hiY < by - pad || loY > by + bh + pad) return false;
  return true;
}

function segIntersectsBoxH(
  y: f64,
  xA: f64,
  xB: f64,
  bx: f64,
  by: f64,
  bw: f64,
  bh: f64,
  pad: f64
): bool {
  let loX: f64 = fmin(xA, xB);
  let hiX: f64 = fmax(xA, xB);
  if (y < by - pad || y > by + bh + pad) return false;
  if (hiX < bx - pad || loX > bx + bw + pad) return false;
  return true;
}

function findObstacleV(
  sc: DiagramScene,
  n: i32,
  s: i32,
  d: i32,
  x: f64,
  yA: f64,
  yB: f64,
  pad: f64
): i32 {
  for (let k: i32 = 0; k < n; k += 1) {
    if (k == s || k == d) continue;
    if (sc.kind[k] == (DiagNodeKind.Container as i32)) continue;
    if (segIntersectsBoxV(x, yA, yB, sc.x[k], sc.y[k], sc.w[k], sc.h[k], pad)) {
      return k;
    }
  }
  return -1;
}

function findObstacleH(
  sc: DiagramScene,
  n: i32,
  s: i32,
  d: i32,
  y: f64,
  xA: f64,
  xB: f64,
  pad: f64
): i32 {
  for (let k: i32 = 0; k < n; k += 1) {
    if (k == s || k == d) continue;
    if (sc.kind[k] == (DiagNodeKind.Container as i32)) continue;
    if (segIntersectsBoxH(y, xA, xB, sc.x[k], sc.y[k], sc.w[k], sc.h[k], pad)) {
      return k;
    }
  }
  return -1;
}

function chooseDetourX(sc: DiagramScene, k: i32, xRef: f64, gap: f64): f64 {
  let leftX: f64 = sc.x[k] - gap;
  let rightX: f64 = sc.x[k] + sc.w[k] + gap;
  return leftX if fabs(leftX - xRef) <= fabs(rightX - xRef) else rightX;
}

function chooseDetourY(sc: DiagramScene, k: i32, yRef: f64, gap: f64): f64 {
  let topY: f64 = sc.y[k] - gap;
  let botY: f64 = sc.y[k] + sc.h[k] + gap;
  return topY if fabs(topY - yRef) <= fabs(botY - yRef) else botY;
}

function chooseFaces(sc: DiagramScene, s: i32, d: i32, outFaces: ptr<i32>): void {
  if (s == d) {
    outFaces[0] = FACE_RIGHT;
    outFaces[1] = FACE_TOP;
    return;
  }
  let sx1: f64 = sc.x[s];
  let sy1: f64 = sc.y[s];
  let sx2: f64 = sx1 + sc.w[s];
  let sy2: f64 = sy1 + sc.h[s];
  let dx1: f64 = sc.x[d];
  let dy1: f64 = sc.y[d];
  let dx2: f64 = dx1 + sc.w[d];
  let dy2: f64 = dy1 + sc.h[d];

  let scx: f64 = sx1 + sc.w[s] * 0.5;
  let scy: f64 = sy1 + sc.h[s] * 0.5;
  let dcx: f64 = dx1 + sc.w[d] * 0.5;
  let dcy: f64 = dy1 + sc.h[d] * 0.5;
  let dx: f64 = dcx - scx;
  let dy: f64 = dcy - scy;

  let vSep: bool = dy1 >= sy2 + 4.0 || sy1 >= dy2 + 4.0;
  let hSep: bool = dx1 >= sx2 + 4.0 || sx1 >= dx2 + 4.0;

  if (vSep && !hSep) {
    if (dy >= 0.0) {
      outFaces[0] = FACE_BOTTOM;
      outFaces[1] = FACE_TOP;
    } else {
      outFaces[0] = FACE_TOP;
      outFaces[1] = FACE_BOTTOM;
    }
    return;
  }
  if (hSep && !vSep) {
    if (dx >= 0.0) {
      outFaces[0] = FACE_RIGHT;
      outFaces[1] = FACE_LEFT;
    } else {
      outFaces[0] = FACE_LEFT;
      outFaces[1] = FACE_RIGHT;
    }
    return;
  }
  if (fabs(dy) >= fabs(dx) * 0.65) {
    if (dy >= 0.0) {
      outFaces[0] = FACE_BOTTOM;
      outFaces[1] = FACE_TOP;
    } else {
      outFaces[0] = FACE_TOP;
      outFaces[1] = FACE_BOTTOM;
    }
  } else {
    if (dx >= 0.0) {
      outFaces[0] = FACE_RIGHT;
      outFaces[1] = FACE_LEFT;
    } else {
      outFaces[0] = FACE_LEFT;
      outFaces[1] = FACE_RIGHT;
    }
  }
}

function faceAnchorX(sc: DiagramScene, node: i32, face: i32, slot: i32, total: i32): f64 {
  let t: f64 = ((slot + 1) as f64) / ((total + 1) as f64);
  if (face == FACE_TOP || face == FACE_BOTTOM) {
    return sc.x[node] + sc.w[node] * t;
  }
  return (sc.x[node] + sc.w[node]) if face == FACE_RIGHT else sc.x[node];
}

function faceAnchorY(sc: DiagramScene, node: i32, face: i32, slot: i32, total: i32): f64 {
  let t: f64 = ((slot + 1) as f64) / ((total + 1) as f64);
  if (face == FACE_LEFT || face == FACE_RIGHT) {
    return sc.y[node] + sc.h[node] * t;
  }
  return (sc.y[node] + sc.h[node]) if face == FACE_BOTTOM else sc.y[node];
}

export function diagRouteOrthogonal(scPtr: usize, channelGap: f64): i32 {
  if (scPtr == 0) return -1;
  let sc: DiagramScene = (scPtr as DiagramScene);
  let n: i32 = sc.nodeCount;
  let m: i32 = sc.edgeCount;
  sc.ptsCount = 0;
  if (n <= 0 || m <= 0) return 0;

  let gap: f64 = channelGap if channelGap > 2.0 else 14.0;
  let mark: usize = scratchMark();
  let i32Stride: i32 = 4;

  let faceCount: ptr<i32> = scratchAlloc(n * 4 * i32Stride) as ptr<i32>;
  let eSrcFace: ptr<i32> = scratchAlloc(m * i32Stride) as ptr<i32>;
  let eDstFace: ptr<i32> = scratchAlloc(m * i32Stride) as ptr<i32>;
  let eSrcSlot: ptr<i32> = scratchAlloc(m * i32Stride) as ptr<i32>;
  let eDstSlot: ptr<i32> = scratchAlloc(m * i32Stride) as ptr<i32>;
  let pairBuf: ptr<i32> = scratchAlloc(2 * i32Stride) as ptr<i32>;

  for (let i: i32 = 0; i < n * 4; i += 1) faceCount[i] = 0;

  // Pass 1: assign exit/entry faces and port slots per face
  for (let e: i32 = 0; e < m; e += 1) {
    let s: i32 = sc.edgeSrc[e];
    let d: i32 = sc.edgeDst[e];
    if (s < 0 || s >= n || d < 0 || d >= n) {
      eSrcFace[e] = -1;
      eDstFace[e] = -1;
      continue;
    }
    chooseFaces(sc, s, d, pairBuf);
    let sf: i32 = pairBuf[0];
    let df: i32 = pairBuf[1];
    eSrcFace[e] = sf;
    eDstFace[e] = df;

    let sKey: i32 = s * 4 + sf;
    eSrcSlot[e] = faceCount[sKey];
    faceCount[sKey] = faceCount[sKey] + 1;

    let dKey: i32 = d * 4 + df;
    eDstSlot[e] = faceCount[dKey];
    faceCount[dKey] = faceCount[dKey] + 1;
  }

  let routed: i32 = 0;

  // Pass 2: generate orthogonal obstacle-avoiding polylines
  for (let e: i32 = 0; e < m; e += 1) {
    let s: i32 = sc.edgeSrc[e];
    let d: i32 = sc.edgeDst[e];
    let sf: i32 = eSrcFace[e];
    let df: i32 = eDstFace[e];
    if (sf < 0 || df < 0) {
      sc.routeOff[e] = sc.ptsCount;
      sc.routeLen[e] = 0;
      continue;
    }

    let sTot: i32 = faceCount[s * 4 + sf];
    let dTot: i32 = faceCount[d * 4 + df];
    let x0: f64 = faceAnchorX(sc, s, sf, eSrcSlot[e], sTot);
    let y0: f64 = faceAnchorY(sc, s, sf, eSrcSlot[e], sTot);
    let x1: f64 = faceAnchorX(sc, d, df, eDstSlot[e], dTot);
    let y1: f64 = faceAnchorY(sc, d, df, eDstSlot[e], dTot);

    let chanOff: f64 = (((e % 7) - 3) as f64) * (gap * 0.45);
    let off0: i32 = sc.ptsCount;

    if (s == d) {
      let loopX: f64 = sc.x[s] + sc.w[s] + gap * 1.6;
      let loopY: f64 = sc.y[s] - gap * 1.6;
      diagPushWaypoint(scPtr, x0, y0);
      diagPushWaypoint(scPtr, loopX, y0);
      diagPushWaypoint(scPtr, loopX, loopY);
      diagPushWaypoint(scPtr, x1, loopY);
      diagPushWaypoint(scPtr, x1, y1);
    } else if ((sf == FACE_BOTTOM && df == FACE_TOP) || (sf == FACE_TOP && df == FACE_BOTTOM)) {
      let aligned: bool = fabs(x0 - x1) < 1.0 && findObstacleV(sc, n, s, d, x0, y0, y1, 4.0) < 0;
      if (aligned && ((sf == FACE_BOTTOM && y1 >= y0) || (sf == FACE_TOP && y1 <= y0))) {
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x1, y1);
      } else {
        let midY: f64 = (y0 + y1) * 0.5 + chanOff;
        if (sf == FACE_BOTTOM && y1 > y0 + gap * 0.5) {
          if (midY <= y0 + 4.0) midY = y0 + 6.0;
          if (midY >= y1 - 4.0) midY = y1 - 6.0;
        }
        for (let iter: i32 = 0; iter < 3; iter += 1) {
          let obsH: i32 = findObstacleH(sc, n, s, d, midY, x0, x1, 4.0);
          if (obsH < 0) break;
          midY = chooseDetourY(sc, obsH, midY, gap);
        }
        let obs1: i32 = findObstacleV(sc, n, s, d, x0, y0, midY, 4.0);
        let obs2: i32 = findObstacleV(sc, n, s, d, x1, midY, y1, 4.0);
        if (obs1 < 0 && obs2 < 0) {
          diagPushWaypoint(scPtr, x0, y0);
          diagPushWaypoint(scPtr, x0, midY);
          diagPushWaypoint(scPtr, x1, midY);
          diagPushWaypoint(scPtr, x1, y1);
        } else {
          let obs: i32 = obs1 if obs1 >= 0 else obs2;
          let stepY1: f64 = (y0 + gap) if sf == FACE_BOTTOM else (y0 - gap);
          let stepY2: f64 = (y1 - gap) if df == FACE_TOP else (y1 + gap);
          let detX: f64 = chooseDetourX(sc, obs, (x0 + x1) * 0.5, gap) + chanOff * 0.5;
          for (let iter: i32 = 0; iter < 2; iter += 1) {
            let obsDet: i32 = findObstacleV(sc, n, s, d, detX, stepY1, stepY2, 4.0);
            if (obsDet < 0) break;
            detX = chooseDetourX(sc, obsDet, detX, gap);
          }
          diagPushWaypoint(scPtr, x0, y0);
          diagPushWaypoint(scPtr, x0, stepY1);
          diagPushWaypoint(scPtr, detX, stepY1);
          diagPushWaypoint(scPtr, detX, stepY2);
          diagPushWaypoint(scPtr, x1, stepY2);
          diagPushWaypoint(scPtr, x1, y1);
        }
      }
    } else if ((sf == FACE_RIGHT && df == FACE_LEFT) || (sf == FACE_LEFT && df == FACE_RIGHT)) {
      let aligned: bool = fabs(y0 - y1) < 1.0 && findObstacleH(sc, n, s, d, y0, x0, x1, 4.0) < 0;
      if (aligned && ((sf == FACE_RIGHT && x1 >= x0) || (sf == FACE_LEFT && x1 <= x0))) {
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x1, y1);
      } else {
        let midX: f64 = (x0 + x1) * 0.5 + chanOff;
        if (sf == FACE_RIGHT && x1 > x0 + gap * 0.5) {
          if (midX <= x0 + 4.0) midX = x0 + 6.0;
          if (midX >= x1 - 4.0) midX = x1 - 6.0;
        }
        for (let iter: i32 = 0; iter < 3; iter += 1) {
          let obsV: i32 = findObstacleV(sc, n, s, d, midX, y0, y1, 4.0);
          if (obsV < 0) break;
          midX = chooseDetourX(sc, obsV, midX, gap);
        }
        let obs1: i32 = findObstacleH(sc, n, s, d, y0, x0, midX, 4.0);
        let obs2: i32 = findObstacleH(sc, n, s, d, y1, midX, x1, 4.0);
        if (obs1 < 0 && obs2 < 0) {
          diagPushWaypoint(scPtr, x0, y0);
          diagPushWaypoint(scPtr, midX, y0);
          diagPushWaypoint(scPtr, midX, y1);
          diagPushWaypoint(scPtr, x1, y1);
        } else {
          let obs: i32 = obs1 if obs1 >= 0 else obs2;
          let stepX1: f64 = (x0 + gap) if sf == FACE_RIGHT else (x0 - gap);
          let stepX2: f64 = (x1 - gap) if df == FACE_LEFT else (x1 + gap);
          let detY: f64 = chooseDetourY(sc, obs, (y0 + y1) * 0.5, gap) + chanOff * 0.5;
          for (let iter: i32 = 0; iter < 2; iter += 1) {
            let obsDet: i32 = findObstacleH(sc, n, s, d, detY, stepX1, stepX2, 4.0);
            if (obsDet < 0) break;
            detY = chooseDetourY(sc, obsDet, detY, gap);
          }
          diagPushWaypoint(scPtr, x0, y0);
          diagPushWaypoint(scPtr, stepX1, y0);
          diagPushWaypoint(scPtr, stepX1, detY);
          diagPushWaypoint(scPtr, stepX2, detY);
          diagPushWaypoint(scPtr, stepX2, y1);
          diagPushWaypoint(scPtr, x1, y1);
        }
      }
    } else if (sf == df) {
      // Same-face U-turn channel
      if (sf == FACE_TOP || sf == FACE_BOTTOM) {
        let chY: f64 = (fmin(y0, y1) - gap - fabs(chanOff)) if sf == FACE_TOP else (fmax(y0, y1) + gap + fabs(chanOff));
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x0, chY);
        diagPushWaypoint(scPtr, x1, chY);
        diagPushWaypoint(scPtr, x1, y1);
      } else {
        let chX: f64 = (fmin(x0, x1) - gap - fabs(chanOff)) if sf == FACE_LEFT else (fmax(x0, x1) + gap + fabs(chanOff));
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, chX, y0);
        diagPushWaypoint(scPtr, chX, y1);
        diagPushWaypoint(scPtr, x1, y1);
      }
    } else if (sf == FACE_TOP || sf == FACE_BOTTOM) {
      // Vertical exit -> Horizontal entry
      let clearV: bool = findObstacleV(sc, n, s, d, x0, y0, y1, 4.0) < 0;
      let clearH: bool = findObstacleH(sc, n, s, d, y1, x0, x1, 4.0) < 0;
      if (clearV && clearH) {
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x0, y1);
        diagPushWaypoint(scPtr, x1, y1);
      } else {
        let stepY: f64 = (y0 + gap) if sf == FACE_BOTTOM else (y0 - gap);
        let stepX: f64 = (x1 + gap) if df == FACE_RIGHT else (x1 - gap);
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x0, stepY);
        diagPushWaypoint(scPtr, stepX, stepY);
        diagPushWaypoint(scPtr, stepX, y1);
        diagPushWaypoint(scPtr, x1, y1);
      }
    } else {
      // Horizontal exit -> Vertical entry
      let clearH: bool = findObstacleH(sc, n, s, d, y0, x0, x1, 4.0) < 0;
      let clearV: bool = findObstacleV(sc, n, s, d, x1, y0, y1, 4.0) < 0;
      if (clearH && clearV) {
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, x1, y0);
        diagPushWaypoint(scPtr, x1, y1);
      } else {
        let stepX: f64 = (x0 + gap) if sf == FACE_RIGHT else (x0 - gap);
        let stepY: f64 = (y1 + gap) if df == FACE_BOTTOM else (y1 - gap);
        diagPushWaypoint(scPtr, x0, y0);
        diagPushWaypoint(scPtr, stepX, y0);
        diagPushWaypoint(scPtr, stepX, stepY);
        diagPushWaypoint(scPtr, x1, stepY);
        diagPushWaypoint(scPtr, x1, y1);
      }
    }

    sc.routeOff[e] = off0;
    sc.routeLen[e] = sc.ptsCount - off0;
    routed += 1;
  }

  scratchReset(mark);
  return routed;
}
