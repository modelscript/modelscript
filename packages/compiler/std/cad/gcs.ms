// SPDX-License-Identifier: AGPL-3.0-or-later
// 2D Geometric Constraint Solver (GCS) via Damped Levenberg-Marquardt & SoA Arenas.

import { stdAlloc, stdScratchAlloc, scratchMark, scratchReset } from "../alloc/arena";
import { fabs, fmax, sqrtF64 } from "../math/elementary";

export enum GcsKind {
  Fixed = 0,
  Distance = 1,
  Coincident = 2,
  Horizontal = 3,
  Vertical = 4,
  Parallel = 5,
  Perpendicular = 6,
  Tangent = 7,
}

export struct GcsSystem {
  px: ptr<f64>;
  py: ptr<f64>;
  fixedMask: ptr<i32>;
  ptCount: i32;
  ptCap: i32;
  cKind: ptr<i32>;
  cP0: ptr<i32>;
  cP1: ptr<i32>;
  cP2: ptr<i32>;
  cP3: ptr<i32>;
  cVal: ptr<f64>;
  conCount: i32;
  conCap: i32;
}

@inline
function copyF64Buf(dst: ptr<f64>, src: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@inline
function copyI32Buf(dst: ptr<i32>, src: ptr<i32>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

export function gcsNew(maxPts: i32, maxCons: i32): usize {
  let pc: i32 = maxPts if maxPts > 0 else 32;
  let cc: i32 = maxCons if maxCons > 0 else 64;
  let gp: usize = stdAlloc(sizeof(GcsSystem));
  if (gp == 0) return 0;
  let g: GcsSystem = (gp as GcsSystem);
  g.ptCap = pc;
  g.ptCount = 0;
  g.px = stdAlloc(pc * 8) as ptr<f64>;
  g.py = stdAlloc(pc * 8) as ptr<f64>;
  g.fixedMask = stdAlloc(pc * 4) as ptr<i32>;
  g.conCap = cc;
  g.conCount = 0;
  g.cKind = stdAlloc(cc * 4) as ptr<i32>;
  g.cP0 = stdAlloc(cc * 4) as ptr<i32>;
  g.cP1 = stdAlloc(cc * 4) as ptr<i32>;
  g.cP2 = stdAlloc(cc * 4) as ptr<i32>;
  g.cP3 = stdAlloc(cc * 4) as ptr<i32>;
  g.cVal = stdAlloc(cc * 8) as ptr<f64>;
  return gp;
}

function gcsGrowPoints(g: GcsSystem): void {
  let oldCap: i32 = g.ptCap;
  let nc: i32 = oldCap * 2;
  let npx: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npy: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  copyF64Buf(npx, g.px, oldCap);
  copyF64Buf(npy, g.py, oldCap);
  copyI32Buf(nf, g.fixedMask, oldCap);
  g.px = npx;
  g.py = npy;
  g.fixedMask = nf;
  g.ptCap = nc;
}

function gcsGrowCons(g: GcsSystem): void {
  let oldCap: i32 = g.conCap;
  let nc: i32 = oldCap * 2;
  let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np0: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np3: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  copyI32Buf(nk, g.cKind, oldCap);
  copyI32Buf(np0, g.cP0, oldCap);
  copyI32Buf(np1, g.cP1, oldCap);
  copyI32Buf(np2, g.cP2, oldCap);
  copyI32Buf(np3, g.cP3, oldCap);
  copyF64Buf(nv, g.cVal, oldCap);
  g.cKind = nk;
  g.cP0 = np0;
  g.cP1 = np1;
  g.cP2 = np2;
  g.cP3 = np3;
  g.cVal = nv;
  g.conCap = nc;
}

export function gcsAddPoint(gPtr: usize, x: f64, y: f64, fixed: i32): i32 {
  if (gPtr == 0) return -1;
  let g: GcsSystem = (gPtr as GcsSystem);
  if (g.ptCount >= g.ptCap) gcsGrowPoints(g);
  let id: i32 = g.ptCount;
  g.px[id] = x;
  g.py[id] = y;
  g.fixedMask[id] = 1 if fixed != 0 else 0;
  g.ptCount = id + 1;
  return id;
}

export function gcsAddConstraint(
  gPtr: usize,
  kind: GcsKind,
  p0: i32,
  p1: i32,
  p2: i32,
  p3: i32,
  targetVal: f64
): i32 {
  if (gPtr == 0) return -1;
  let g: GcsSystem = (gPtr as GcsSystem);
  if (g.conCount >= g.conCap) gcsGrowCons(g);
  let id: i32 = g.conCount;
  g.cKind[id] = kind as i32;
  g.cP0[id] = p0;
  g.cP1[id] = p1;
  g.cP2[id] = p2;
  g.cP3[id] = p3;
  g.cVal[id] = targetVal;
  g.conCount = id + 1;
  switch (kind as i32) {
    0 => {
      // GcsKind.Fixed
      if (p0 >= 0 && p0 < g.ptCount) {
        g.fixedMask[p0] = 1;
      }
    },
    _ => {}
  }
  return id;
}

export function gcsGetX(gPtr: usize, pid: i32): f64 {
  if (gPtr == 0 || pid < 0) return 0.0;
  let g: GcsSystem = (gPtr as GcsSystem);
  if (pid >= g.ptCount) return 0.0;
  return g.px[pid];
}

export function gcsGetY(gPtr: usize, pid: i32): f64 {
  if (gPtr == 0 || pid < 0) return 0.0;
  let g: GcsSystem = (gPtr as GcsSystem);
  if (pid >= g.ptCount) return 0.0;
  return g.py[pid];
}

@inline
function validPt(g: GcsSystem, p: i32): bool {
  return p >= 0 && p < g.ptCount;
}

function evalTangentResidual(g: GcsSystem, p0: i32, p1: i32, p2: i32, p3: i32, val: f64): f64 {
  if (!validPt(g, p0)) return 0.0;
  let rad: f64 = fabs(val);
  // Case 1: two circles/points distance
  if (!validPt(g, p2)) {
    if (!validPt(g, p1)) return 0.0;
    let dx: f64 = g.px[p1] - g.px[p0];
    let dy: f64 = g.py[p1] - g.py[p0];
    return sqrtF64(dx * dx + dy * dy) - rad;
  }
  // Determine circle center (cx, cy) and line (ax, ay) -> (bx, by)
  let cx: f64 = 0.0;
  let cy: f64 = 0.0;
  let ax: f64 = 0.0;
  let ay: f64 = 0.0;
  let bx: f64 = 0.0;
  let by: f64 = 0.0;
  if (!validPt(g, p3)) {
    // Circle at p0, line (p1, p2)
    if (!validPt(g, p1)) return 0.0;
    cx = g.px[p0]; cy = g.py[p0];
    ax = g.px[p1]; ay = g.py[p1];
    bx = g.px[p2]; by = g.py[p2];
  } else if (!validPt(g, p1) || p1 == p0) {
    // Circle at p0, line (p2, p3)
    cx = g.px[p0]; cy = g.py[p0];
    ax = g.px[p2]; ay = g.py[p2];
    bx = g.px[p3]; by = g.py[p3];
  } else {
    // Line (p0, p1), circle center p2 (rim p3 if val == 0)
    ax = g.px[p0]; ay = g.py[p0];
    bx = g.px[p1]; by = g.py[p1];
    cx = g.px[p2]; cy = g.py[p2];
    if (rad <= 1.0e-12) {
      let rx: f64 = g.px[p3] - cx;
      let ry: f64 = g.py[p3] - cy;
      rad = sqrtF64(rx * rx + ry * ry);
    }
  }
  let vx: f64 = bx - ax;
  let vy: f64 = by - ay;
  let len: f64 = sqrtF64(vx * vx + vy * vy);
  if (len <= 1.0e-12) {
    let dx: f64 = cx - ax;
    let dy: f64 = cy - ay;
    return sqrtF64(dx * dx + dy * dy) - rad;
  }
  let cross: f64 = (cx - ax) * (-vy) + (cy - ay) * vx;
  return fabs(cross) / len - rad;
}

function accumSparseRow(
  n: i32,
  matA: ptr<f64>,
  gVec: ptr<f64>,
  cols: ptr<i32>,
  vals: ptr<f64>,
  kLen: i32,
  r: f64
): void {
  for (let a: i32 = 0; a < kLen; a += 1) {
    let ca: i32 = cols[a];
    if (ca < 0) continue;
    let va: f64 = vals[a];
    if (va == 0.0) continue;
    gVec[ca] = gVec[ca] - va * r;
    for (let b: i32 = 0; b < kLen; b += 1) {
      let cb: i32 = cols[b];
      if (cb < 0) continue;
      matA[ca * n + cb] = matA[ca * n + cb] + va * vals[b];
    }
  }
}

function evalSystem(
  g: GcsSystem,
  n: i32,
  varMap: ptr<i32>,
  buildNormalEq: bool,
  matA: ptr<f64>,
  gVec: ptr<f64>,
  cols: ptr<i32>,
  vals: ptr<f64>,
  outMaxAbs: ptr<f64>
): f64 {
  if (buildNormalEq) {
    let nn: i32 = n * n;
    for (let i: i32 = 0; i < nn; i += 1) matA[i] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) gVec[i] = 0.0;
  }
  let sumSq: f64 = 0.0;
  let maxAbs: f64 = 0.0;

  for (let ci: i32 = 0; ci < g.conCount; ci += 1) {
    let k: i32 = g.cKind[ci];
    let p0: i32 = g.cP0[ci];
    let p1: i32 = g.cP1[ci];
    let p2: i32 = g.cP2[ci];
    let p3: i32 = g.cP3[ci];
    let tv: f64 = g.cVal[ci];

    let c0x: i32 = varMap[p0] if validPt(g, p0) else -1;
    let c0y: i32 = c0x + 1 if c0x >= 0 else -1;
    let c1x: i32 = varMap[p1] if validPt(g, p1) else -1;
    let c1y: i32 = c1x + 1 if c1x >= 0 else -1;
    let c2x: i32 = varMap[p2] if validPt(g, p2) else -1;
    let c2y: i32 = c2x + 1 if c2x >= 0 else -1;
    let c3x: i32 = varMap[p3] if validPt(g, p3) else -1;
    let c3y: i32 = c3x + 1 if c3x >= 0 else -1;

    switch (k) {
      0 => {}, // GcsKind.Fixed
      1 => {
        // GcsKind.Distance
        if (validPt(g, p0) && validPt(g, p1) && p0 != p1) {
          let dx: f64 = g.px[p1] - g.px[p0];
          let dy: f64 = g.py[p1] - g.py[p0];
          let dist: f64 = sqrtF64(dx * dx + dy * dy);
          let r: f64 = dist - tv;
          sumSq += r * r;
          let ar: f64 = fabs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            let ux: f64 = dx / dist if dist > 1.0e-12 else 1.0;
            let uy: f64 = dy / dist if dist > 1.0e-12 else 0.0;
            cols[0] = c0x; vals[0] = -ux;
            cols[1] = c0y; vals[1] = -uy;
            cols[2] = c1x; vals[2] = ux;
            cols[3] = c1y; vals[3] = uy;
            accumSparseRow(n, matA, gVec, cols, vals, 4, r);
          }
        }
      },
      2 => {
        // GcsKind.Coincident
        if (validPt(g, p0) && validPt(g, p1) && p0 != p1) {
          let rx: f64 = g.px[p0] - g.px[p1];
          let ry: f64 = g.py[p0] - g.py[p1];
          sumSq += rx * rx + ry * ry;
          let ax: f64 = fabs(rx);
          let ay: f64 = fabs(ry);
          if (ax > maxAbs) maxAbs = ax;
          if (ay > maxAbs) maxAbs = ay;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = 1.0;
            cols[1] = c1x; vals[1] = -1.0;
            accumSparseRow(n, matA, gVec, cols, vals, 2, rx);
            cols[0] = c0y; vals[0] = 1.0;
            cols[1] = c1y; vals[1] = -1.0;
            accumSparseRow(n, matA, gVec, cols, vals, 2, ry);
          }
        }
      },
      3 => {
        // GcsKind.Horizontal
        if (validPt(g, p0) && validPt(g, p1) && p0 != p1) {
          let r: f64 = g.py[p1] - g.py[p0];
          sumSq += r * r;
          let ar: f64 = fabs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0y; vals[0] = -1.0;
            cols[1] = c1y; vals[1] = 1.0;
            accumSparseRow(n, matA, gVec, cols, vals, 2, r);
          }
        }
      },
      4 => {
        // GcsKind.Vertical
        if (validPt(g, p0) && validPt(g, p1) && p0 != p1) {
          let r: f64 = g.px[p1] - g.px[p0];
          sumSq += r * r;
          let ar: f64 = fabs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = -1.0;
            cols[1] = c1x; vals[1] = 1.0;
            accumSparseRow(n, matA, gVec, cols, vals, 2, r);
          }
        }
      },
      5 => {
        // GcsKind.Parallel
        if (validPt(g, p0) && validPt(g, p1) && validPt(g, p2) && validPt(g, p3)) {
          let ux: f64 = g.px[p1] - g.px[p0];
          let uy: f64 = g.py[p1] - g.py[p0];
          let vx: f64 = g.px[p3] - g.px[p2];
          let vy: f64 = g.py[p3] - g.py[p2];
          let r: f64 = ux * vy - uy * vx;
          sumSq += r * r;
          let ar: f64 = fabs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = -vy;
            cols[1] = c0y; vals[1] = vx;
            cols[2] = c1x; vals[2] = vy;
            cols[3] = c1y; vals[3] = -vx;
            cols[4] = c2x; vals[4] = uy;
            cols[5] = c2y; vals[5] = -ux;
            cols[6] = c3x; vals[6] = -uy;
            cols[7] = c3y; vals[7] = ux;
            accumSparseRow(n, matA, gVec, cols, vals, 8, r);
          }
        }
      },
      6 => {
        // GcsKind.Perpendicular
        if (validPt(g, p0) && validPt(g, p1) && validPt(g, p2) && validPt(g, p3)) {
          let ux: f64 = g.px[p1] - g.px[p0];
          let uy: f64 = g.py[p1] - g.py[p0];
          let vx: f64 = g.px[p3] - g.px[p2];
          let vy: f64 = g.py[p3] - g.py[p2];
          let r: f64 = ux * vx + uy * vy;
          sumSq += r * r;
          let ar: f64 = fabs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = -vx;
            cols[1] = c0y; vals[1] = -vy;
            cols[2] = c1x; vals[2] = vx;
            cols[3] = c1y; vals[3] = vy;
            cols[4] = c2x; vals[4] = -ux;
            cols[5] = c2y; vals[5] = -uy;
            cols[6] = c3x; vals[6] = ux;
            cols[7] = c3y; vals[7] = uy;
            accumSparseRow(n, matA, gVec, cols, vals, 8, r);
          }
        }
      },
      7 => {
        // GcsKind.Tangent
        let r: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
        sumSq += r * r;
        let ar: f64 = fabs(r);
        if (ar > maxAbs) maxAbs = ar;
        if (buildNormalEq) {
          let eps: f64 = 1.0e-7;
          let inv2e: f64 = 0.5 / eps;
          cols[0] = c0x; cols[1] = c0y;
          cols[2] = c1x; cols[3] = c1y;
          cols[4] = c2x; cols[5] = c2y;
          cols[6] = c3x; cols[7] = c3y;
          for (let q: i32 = 0; q < 8; q += 1) vals[q] = 0.0;
          // Central differences for unique active points
          let pts0: i32 = p0;
          let pts1: i32 = p1;
          let pts2: i32 = p2;
          let pts3: i32 = p3;
          if (c0x >= 0) {
            let origX: f64 = g.px[pts0];
            g.px[pts0] = origX + eps; let rp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts0] = origX - eps; let rm: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts0] = origX;
            vals[0] = (rp - rm) * inv2e;
            let origY: f64 = g.py[pts0];
            g.py[pts0] = origY + eps; let ryp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts0] = origY - eps; let rym: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts0] = origY;
            vals[1] = (ryp - rym) * inv2e;
          }
          if (c1x >= 0 && pts1 != pts0) {
            let origX: f64 = g.px[pts1];
            g.px[pts1] = origX + eps; let rp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts1] = origX - eps; let rm: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts1] = origX;
            vals[2] = (rp - rm) * inv2e;
            let origY: f64 = g.py[pts1];
            g.py[pts1] = origY + eps; let ryp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts1] = origY - eps; let rym: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts1] = origY;
            vals[3] = (ryp - rym) * inv2e;
          }
          if (c2x >= 0 && pts2 != pts0 && pts2 != pts1) {
            let origX: f64 = g.px[pts2];
            g.px[pts2] = origX + eps; let rp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts2] = origX - eps; let rm: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts2] = origX;
            vals[4] = (rp - rm) * inv2e;
            let origY: f64 = g.py[pts2];
            g.py[pts2] = origY + eps; let ryp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts2] = origY - eps; let rym: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts2] = origY;
            vals[5] = (ryp - rym) * inv2e;
          }
          if (c3x >= 0 && pts3 != pts0 && pts3 != pts1 && pts3 != pts2) {
            let origX: f64 = g.px[pts3];
            g.px[pts3] = origX + eps; let rp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts3] = origX - eps; let rm: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[pts3] = origX;
            vals[6] = (rp - rm) * inv2e;
            let origY: f64 = g.py[pts3];
            g.py[pts3] = origY + eps; let ryp: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts3] = origY - eps; let rym: f64 = evalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[pts3] = origY;
            vals[7] = (ryp - rym) * inv2e;
          }
          accumSparseRow(n, matA, gVec, cols, vals, 8, r);
        }
      },
      _ => {}
    }
  }

  if ((outMaxAbs as usize) != 0) outMaxAbs[0] = maxAbs;
  return 0.5 * sumSq;
}

function solveDenseLinear(n: i32, a: ptr<f64>, b: ptr<f64>, x: ptr<f64>): bool {
  for (let i: i32 = 0; i < n; i += 1) x[i] = b[i];
  for (let col: i32 = 0; col < n; col += 1) {
    let pivRow: i32 = col;
    let pivAbs: f64 = fabs(a[col * n + col]);
    for (let r: i32 = col + 1; r < n; r += 1) {
      let v: f64 = fabs(a[r * n + col]);
      if (v > pivAbs) {
        pivAbs = v;
        pivRow = r;
      }
    }
    if (pivAbs < 1.0e-15) return false;
    if (pivRow != col) {
      for (let c: i32 = col; c < n; c += 1) {
        let tmp: f64 = a[col * n + c];
        a[col * n + c] = a[pivRow * n + c];
        a[pivRow * n + c] = tmp;
      }
      let tmpB: f64 = x[col];
      x[col] = x[pivRow];
      x[pivRow] = tmpB;
    }
    let diag: f64 = a[col * n + col];
    for (let r: i32 = col + 1; r < n; r += 1) {
      let fac: f64 = a[r * n + col] / diag;
      if (fac == 0.0) continue;
      for (let c: i32 = col; c < n; c += 1) {
        a[r * n + c] = a[r * n + c] - fac * a[col * n + c];
      }
      x[r] = x[r] - fac * x[col];
    }
  }
  for (let r: i32 = n - 1; r >= 0; r -= 1) {
    let acc: f64 = x[r];
    for (let c: i32 = r + 1; c < n; c += 1) {
      acc = acc - a[r * n + c] * x[c];
    }
    x[r] = acc / a[r * n + r];
  }
  return true;
}

export function gcsSolve(gPtr: usize, maxItersIn: i32, tolIn: f64, outResidual: ptr<f64>): i32 {
  if (gPtr == 0) return 0;
  let g: GcsSystem = (gPtr as GcsSystem);
  let tol: f64 = tolIn if tolIn > 0.0 else 1.0e-9;
  let maxIters: i32 = maxItersIn if maxItersIn > 0 else 50;

  let mark: usize = scratchMark();
  let varMap: ptr<i32> = stdScratchAlloc(g.ptCount * 4 + 4) as ptr<i32>;
  let n: i32 = 0;
  for (let i: i32 = 0; i < g.ptCount; i += 1) {
    if (g.fixedMask[i] != 0) {
      varMap[i] = -1;
    } else {
      varMap[i] = n;
      n += 2;
    }
  }

  let maxAbsBox: ptr<f64> = stdScratchAlloc(8) as ptr<f64>;
  let cols: ptr<i32> = stdScratchAlloc(8 * 4) as ptr<i32>;
  let vals: ptr<f64> = stdScratchAlloc(8 * 8) as ptr<f64>;

  if (n == 0 || g.conCount == 0) {
    let cost0: f64 = evalSystem(g, 0, varMap, false, 0 as ptr<f64>, 0 as ptr<f64>, cols, vals, maxAbsBox);
    let res0: f64 = sqrtF64(2.0 * cost0);
    if ((outResidual as usize) != 0) outResidual[0] = res0;
    scratchReset(mark);
    return 1 if (res0 <= tol || maxAbsBox[0] <= tol) else 0;
  }

  let matA: ptr<f64> = stdScratchAlloc(n * n * 8) as ptr<f64>;
  let matDamped: ptr<f64> = stdScratchAlloc(n * n * 8) as ptr<f64>;
  let gVec: ptr<f64> = stdScratchAlloc(n * 8) as ptr<f64>;
  let delta: ptr<f64> = stdScratchAlloc(n * 8) as ptr<f64>;
  let saveX: ptr<f64> = stdScratchAlloc(g.ptCount * 8) as ptr<f64>;
  let saveY: ptr<f64> = stdScratchAlloc(g.ptCount * 8) as ptr<f64>;

  let lambda: f64 = 1.0e-4;
  let converged: i32 = 0;
  let cost: f64 = evalSystem(g, n, varMap, true, matA, gVec, cols, vals, maxAbsBox);
  let resNorm: f64 = sqrtF64(2.0 * cost);

  if (resNorm <= tol || maxAbsBox[0] <= tol) {
    converged = 1;
  } else {
    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      let accepted: bool = false;
      for (let i: i32 = 0; i < g.ptCount; i += 1) {
        saveX[i] = g.px[i];
        saveY[i] = g.py[i];
      }

      for (let lmTry: i32 = 0; lmTry < 12; lmTry += 1) {
        let nn: i32 = n * n;
        for (let k: i32 = 0; k < nn; k += 1) matDamped[k] = matA[k];
        for (let i: i32 = 0; i < n; i += 1) {
          let diagScale: f64 = fmax(1.0, matA[i * n + i]);
          matDamped[i * n + i] = matDamped[i * n + i] + lambda * diagScale;
        }

        if (solveDenseLinear(n, matDamped, gVec, delta)) {
          let stepSq: f64 = 0.0;
          for (let i: i32 = 0; i < g.ptCount; i += 1) {
            let vi: i32 = varMap[i];
            if (vi >= 0) {
              g.px[i] = saveX[i] + delta[vi];
              g.py[i] = saveY[i] + delta[vi + 1];
              stepSq += delta[vi] * delta[vi] + delta[vi + 1] * delta[vi + 1];
            }
          }
          let newCost: f64 = evalSystem(g, n, varMap, false, matA, gVec, cols, vals, maxAbsBox);
          if (newCost < cost || newCost <= 0.5 * tol * tol) {
            cost = newCost;
            resNorm = sqrtF64(2.0 * cost);
            lambda = fmax(lambda * 0.3, 1.0e-12);
            accepted = true;
            if (resNorm <= tol || maxAbsBox[0] <= tol) {
              converged = 1;
            } else if (sqrtF64(stepSq) < tol * 1.0e-3) {
              if (resNorm <= tol * 10.0) converged = 1;
            }
            break;
          }
        }
        // Reject step and increase damping
        for (let i: i32 = 0; i < g.ptCount; i += 1) {
          g.px[i] = saveX[i];
          g.py[i] = saveY[i];
        }
        lambda = lambda * 10.0;
        if (lambda > 1.0e12) break;
      }

      if (converged != 0) break;
      if (!accepted) break;
      cost = evalSystem(g, n, varMap, true, matA, gVec, cols, vals, maxAbsBox);
      resNorm = sqrtF64(2.0 * cost);
      if (resNorm <= tol || maxAbsBox[0] <= tol) {
        converged = 1;
        break;
      }
    }
  }

  if ((outResidual as usize) != 0) outResidual[0] = resNorm;
  scratchReset(mark);
  return converged;
}
