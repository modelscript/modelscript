// SPDX-License-Identifier: AGPL-3.0-or-later
// Orthogonal Manhattan / Z-Bend / Obstacle-Avoiding Edge Router.
import { scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { abs, max, min } from "../core/math";
import { DiagNodeKind, DiagramScene, diagPushWaypoint } from "./ir";

const RT_FACE_TOP: i32 = 0;
const RT_FACE_RIGHT: i32 = 1;
const RT_FACE_BOTTOM: i32 = 2;
const RT_FACE_LEFT: i32 = 3;

function diagRtSegHitsBoxV(
  x: f64,
  yA: f64,
  yB: f64,
  bx: f64,
  by: f64,
  bw: f64,
  bh: f64,
  pad: f64
): bool {
  let loY: f64 = min(yA, yB);
  let hiY: f64 = max(yA, yB);
  if (x < bx - pad || x > bx + bw + pad) return false;
  if (hiY < by - pad || loY > by + bh + pad) return false;
  return true;
}

function diagRtSegHitsBoxH(
  y: f64,
  xA: f64,
  xB: f64,
  bx: f64,
  by: f64,
  bw: f64,
  bh: f64,
  pad: f64
): bool {
  let loX: f64 = min(xA, xB);
  let hiX: f64 = max(xA, xB);
  if (y < by - pad || y > by + bh + pad) return false;
  if (hiX < bx - pad || loX > bx + bw + pad) return false;
  return true;
}

function diagRtFindObsV(
  sc: DiagramScene,
  n: i32,
  s: i32,
  d: i32,
  x: f64,
  yA: f64,
  yB: f64,
  pad: f64
): i32 {
  unsafe {
    for (let k: i32 = 0; k < n; k += 1) {
      if (k == s || k == d) continue;
      if (sc.kind[k] == (DiagNodeKind.Container as i32)) continue;
      if (diagRtSegHitsBoxV(x, yA, yB, sc.x[k], sc.y[k], sc.w[k], sc.h[k], pad)) {
        return k;
      }
    }
  }
  return -1;
}

function diagRtFindObsH(
  sc: DiagramScene,
  n: i32,
  s: i32,
  d: i32,
  y: f64,
  xA: f64,
  xB: f64,
  pad: f64
): i32 {
  unsafe {
    for (let k: i32 = 0; k < n; k += 1) {
      if (k == s || k == d) continue;
      if (sc.kind[k] == (DiagNodeKind.Container as i32)) continue;
      if (diagRtSegHitsBoxH(y, xA, xB, sc.x[k], sc.y[k], sc.w[k], sc.h[k], pad)) {
        return k;
      }
    }
  }
  return -1;
}

function diagRtDetourX(sc: DiagramScene, k: i32, xRef: f64, gap: f64): f64 {
  unsafe {
    let leftX: f64 = sc.x[k] - gap;
    let rightX: f64 = sc.x[k] + sc.w[k] + gap;
    return leftX if abs(leftX - xRef) <= abs(rightX - xRef) else rightX;
  }
}

function diagRtDetourY(sc: DiagramScene, k: i32, yRef: f64, gap: f64): f64 {
  unsafe {
    let topY: f64 = sc.y[k] - gap;
    let botY: f64 = sc.y[k] + sc.h[k] + gap;
    return topY if abs(topY - yRef) <= abs(botY - yRef) else botY;
  }
}

function diagRtChooseFaces(sc: DiagramScene, s: i32, d: i32, outFaces: i32*): void {
  unsafe {
    if (s == d) {
      outFaces[0] = RT_FACE_RIGHT;
      outFaces[1] = RT_FACE_TOP;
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
        outFaces[0] = RT_FACE_BOTTOM;
        outFaces[1] = RT_FACE_TOP;
      } else {
        outFaces[0] = RT_FACE_TOP;
        outFaces[1] = RT_FACE_BOTTOM;
      }
      return;
    }
    if (hSep && !vSep) {
      if (dx >= 0.0) {
        outFaces[0] = RT_FACE_RIGHT;
        outFaces[1] = RT_FACE_LEFT;
      } else {
        outFaces[0] = RT_FACE_LEFT;
        outFaces[1] = RT_FACE_RIGHT;
      }
      return;
    }
    if (abs(dy) >= abs(dx) * 0.65) {
      if (dy >= 0.0) {
        outFaces[0] = RT_FACE_BOTTOM;
        outFaces[1] = RT_FACE_TOP;
      } else {
        outFaces[0] = RT_FACE_TOP;
        outFaces[1] = RT_FACE_BOTTOM;
      }
    } else {
      if (dx >= 0.0) {
        outFaces[0] = RT_FACE_RIGHT;
        outFaces[1] = RT_FACE_LEFT;
      } else {
        outFaces[0] = RT_FACE_LEFT;
        outFaces[1] = RT_FACE_RIGHT;
      }
    }
  }
}

function diagRtFaceAnchorX(sc: DiagramScene, node: i32, face: i32, slot: i32, total: i32): f64 {
  let t: f64 = ((slot + 1) as f64) / ((total + 1) as f64);
  unsafe {
    if (face == RT_FACE_TOP || face == RT_FACE_BOTTOM) {
      return sc.x[node] + sc.w[node] * t;
    }
    return (sc.x[node] + sc.w[node]) if face == RT_FACE_RIGHT else sc.x[node];
  }
}

function diagRtFaceAnchorY(sc: DiagramScene, node: i32, face: i32, slot: i32, total: i32): f64 {
  let t: f64 = ((slot + 1) as f64) / ((total + 1) as f64);
  unsafe {
    if (face == RT_FACE_LEFT || face == RT_FACE_RIGHT) {
      return sc.y[node] + sc.h[node] * t;
    }
    return (sc.y[node] + sc.h[node]) if face == RT_FACE_BOTTOM else sc.y[node];
  }
}

@alloc(ManualScratch)
export function diagRouteOrthogonal(sc: DiagramScene, channelGap: f64): i32 {
  if ((sc as usize) == 0) return -1;
  let n: i32 = sc.nodeCount;
  let m: i32 = sc.edgeCount;
  sc.ptsCount = 0;
  if (n <= 0 || m <= 0) return 0;

  let gap: f64 = channelGap if channelGap > 2.0 else 14.0;
  let saved: usize = scratchMark();
  let routed: i32 = 0;

  unsafe {
    let faceCount: i32* = scratchAlloc((n as usize) * 16usize) as i32*;
    let eSrcFace: i32* = scratchAlloc((m as usize) * 4usize) as i32*;
    let eDstFace: i32* = scratchAlloc((m as usize) * 4usize) as i32*;
    let eSrcSlot: i32* = scratchAlloc((m as usize) * 4usize) as i32*;
    let eDstSlot: i32* = scratchAlloc((m as usize) * 4usize) as i32*;
    let pairBuf: i32* = scratchAlloc(8usize) as i32*;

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
      diagRtChooseFaces(sc, s, d, pairBuf);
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
      let x0: f64 = diagRtFaceAnchorX(sc, s, sf, eSrcSlot[e], sTot);
      let y0: f64 = diagRtFaceAnchorY(sc, s, sf, eSrcSlot[e], sTot);
      let x1: f64 = diagRtFaceAnchorX(sc, d, df, eDstSlot[e], dTot);
      let y1: f64 = diagRtFaceAnchorY(sc, d, df, eDstSlot[e], dTot);

      let chanOff: f64 = (((e % 7) - 3) as f64) * (gap * 0.45);
      let off0: i32 = sc.ptsCount;

      if (s == d) {
        let loopX: f64 = sc.x[s] + sc.w[s] + gap * 1.6;
        let loopY: f64 = sc.y[s] - gap * 1.6;
        diagPushWaypoint(sc, x0, y0);
        diagPushWaypoint(sc, loopX, y0);
        diagPushWaypoint(sc, loopX, loopY);
        diagPushWaypoint(sc, x1, loopY);
        diagPushWaypoint(sc, x1, y1);
      } else if ((sf == RT_FACE_BOTTOM && df == RT_FACE_TOP) || (sf == RT_FACE_TOP && df == RT_FACE_BOTTOM)) {
        let aligned: bool = abs(x0 - x1) < 1.0 && diagRtFindObsV(sc, n, s, d, x0, y0, y1, 4.0) < 0;
        if (aligned && ((sf == RT_FACE_BOTTOM && y1 >= y0) || (sf == RT_FACE_TOP && y1 <= y0))) {
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x1, y1);
        } else {
          let midY: f64 = (y0 + y1) * 0.5 + chanOff;
          if (sf == RT_FACE_BOTTOM && y1 > y0 + gap * 0.5) {
            if (midY <= y0 + 4.0) midY = y0 + 6.0;
            if (midY >= y1 - 4.0) midY = y1 - 6.0;
          }
          for (let iter: i32 = 0; iter < 3; iter += 1) {
            let obsH: i32 = diagRtFindObsH(sc, n, s, d, midY, x0, x1, 4.0);
            if (obsH < 0) break;
            midY = diagRtDetourY(sc, obsH, midY, gap);
          }
          let obs1: i32 = diagRtFindObsV(sc, n, s, d, x0, y0, midY, 4.0);
          let obs2: i32 = diagRtFindObsV(sc, n, s, d, x1, midY, y1, 4.0);
          if (obs1 < 0 && obs2 < 0) {
            diagPushWaypoint(sc, x0, y0);
            diagPushWaypoint(sc, x0, midY);
            diagPushWaypoint(sc, x1, midY);
            diagPushWaypoint(sc, x1, y1);
          } else {
            let obs: i32 = obs1 if obs1 >= 0 else obs2;
            let stepY1: f64 = (y0 + gap) if sf == RT_FACE_BOTTOM else (y0 - gap);
            let stepY2: f64 = (y1 - gap) if df == RT_FACE_TOP else (y1 + gap);
            let detX: f64 = diagRtDetourX(sc, obs, (x0 + x1) * 0.5, gap) + chanOff * 0.5;
            for (let iter: i32 = 0; iter < 2; iter += 1) {
              let obsDet: i32 = diagRtFindObsV(sc, n, s, d, detX, stepY1, stepY2, 4.0);
              if (obsDet < 0) break;
              detX = diagRtDetourX(sc, obsDet, detX, gap);
            }
            diagPushWaypoint(sc, x0, y0);
            diagPushWaypoint(sc, x0, stepY1);
            diagPushWaypoint(sc, detX, stepY1);
            diagPushWaypoint(sc, detX, stepY2);
            diagPushWaypoint(sc, x1, stepY2);
            diagPushWaypoint(sc, x1, y1);
          }
        }
      } else if ((sf == RT_FACE_RIGHT && df == RT_FACE_LEFT) || (sf == RT_FACE_LEFT && df == RT_FACE_RIGHT)) {
        let aligned: bool = abs(y0 - y1) < 1.0 && diagRtFindObsH(sc, n, s, d, y0, x0, x1, 4.0) < 0;
        if (aligned && ((sf == RT_FACE_RIGHT && x1 >= x0) || (sf == RT_FACE_LEFT && x1 <= x0))) {
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x1, y1);
        } else {
          let midX: f64 = (x0 + x1) * 0.5 + chanOff;
          if (sf == RT_FACE_RIGHT && x1 > x0 + gap * 0.5) {
            if (midX <= x0 + 4.0) midX = x0 + 6.0;
            if (midX >= x1 - 4.0) midX = x1 - 6.0;
          }
          for (let iter: i32 = 0; iter < 3; iter += 1) {
            let obsV: i32 = diagRtFindObsV(sc, n, s, d, midX, y0, y1, 4.0);
            if (obsV < 0) break;
            midX = diagRtDetourX(sc, obsV, midX, gap);
          }
          let obs1: i32 = diagRtFindObsH(sc, n, s, d, y0, x0, midX, 4.0);
          let obs2: i32 = diagRtFindObsH(sc, n, s, d, y1, midX, x1, 4.0);
          if (obs1 < 0 && obs2 < 0) {
            diagPushWaypoint(sc, x0, y0);
            diagPushWaypoint(sc, midX, y0);
            diagPushWaypoint(sc, midX, y1);
            diagPushWaypoint(sc, x1, y1);
          } else {
            let obs: i32 = obs1 if obs1 >= 0 else obs2;
            let stepX1: f64 = (x0 + gap) if sf == RT_FACE_RIGHT else (x0 - gap);
            let stepX2: f64 = (x1 - gap) if df == RT_FACE_LEFT else (x1 + gap);
            let detY: f64 = diagRtDetourY(sc, obs, (y0 + y1) * 0.5, gap) + chanOff * 0.5;
            for (let iter: i32 = 0; iter < 2; iter += 1) {
              let obsDet: i32 = diagRtFindObsH(sc, n, s, d, detY, stepX1, stepX2, 4.0);
              if (obsDet < 0) break;
              detY = diagRtDetourY(sc, obsDet, detY, gap);
            }
            diagPushWaypoint(sc, x0, y0);
            diagPushWaypoint(sc, stepX1, y0);
            diagPushWaypoint(sc, stepX1, detY);
            diagPushWaypoint(sc, stepX2, detY);
            diagPushWaypoint(sc, stepX2, y1);
            diagPushWaypoint(sc, x1, y1);
          }
        }
      } else if (sf == df) {
        if (sf == RT_FACE_TOP || sf == RT_FACE_BOTTOM) {
          let chY: f64 = (min(y0, y1) - gap - abs(chanOff)) if sf == RT_FACE_TOP else (max(y0, y1) + gap + abs(chanOff));
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x0, chY);
          diagPushWaypoint(sc, x1, chY);
          diagPushWaypoint(sc, x1, y1);
        } else {
          let chX: f64 = (min(x0, x1) - gap - abs(chanOff)) if sf == RT_FACE_LEFT else (max(x0, x1) + gap + abs(chanOff));
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, chX, y0);
          diagPushWaypoint(sc, chX, y1);
          diagPushWaypoint(sc, x1, y1);
        }
      } else if (sf == RT_FACE_TOP || sf == RT_FACE_BOTTOM) {
        let clearV: bool = diagRtFindObsV(sc, n, s, d, x0, y0, y1, 4.0) < 0;
        let clearH: bool = diagRtFindObsH(sc, n, s, d, y1, x0, x1, 4.0) < 0;
        if (clearV && clearH) {
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x0, y1);
          diagPushWaypoint(sc, x1, y1);
        } else {
          let stepY: f64 = (y0 + gap) if sf == RT_FACE_BOTTOM else (y0 - gap);
          let stepX: f64 = (x1 + gap) if df == RT_FACE_RIGHT else (x1 - gap);
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x0, stepY);
          diagPushWaypoint(sc, stepX, stepY);
          diagPushWaypoint(sc, stepX, y1);
          diagPushWaypoint(sc, x1, y1);
        }
      } else {
        let clearH: bool = diagRtFindObsH(sc, n, s, d, y0, x0, x1, 4.0) < 0;
        let clearV: bool = diagRtFindObsV(sc, n, s, d, x1, y0, y1, 4.0) < 0;
        if (clearH && clearV) {
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, x1, y0);
          diagPushWaypoint(sc, x1, y1);
        } else {
          let stepX: f64 = (x0 + gap) if sf == RT_FACE_RIGHT else (x0 - gap);
          let stepY: f64 = (y1 + gap) if df == RT_FACE_BOTTOM else (y1 - gap);
          diagPushWaypoint(sc, x0, y0);
          diagPushWaypoint(sc, stepX, y0);
          diagPushWaypoint(sc, stepX, stepY);
          diagPushWaypoint(sc, x1, stepY);
          diagPushWaypoint(sc, x1, y1);
        }
      }

      sc.routeOff[e] = off0;
      sc.routeLen[e] = sc.ptsCount - off0;
      routed += 1;
    }
  }

  scratchReset(saved);
  return routed;
}
