// SPDX-License-Identifier: AGPL-3.0-or-later
// 2D Geometric Constraint Solver (GCS) via Damped Levenberg-Marquardt & SoA Arenas.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { copyBytes } from "../mem/bytes";
import { abs, max, sqrt } from "../core/math";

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

export class GcsSystem {
  px: f64*;
  py: f64*;
  fixedMask: i32*;
  ptCount: i32;
  ptCap: i32;
  cKind: i32*;
  cP0: i32*;
  cP1: i32*;
  cP2: i32*;
  cP3: i32*;
  cVal: f64*;
  conCount: i32;
  conCap: i32;
}

export function gcsNew(maxPts: i32, maxCons: i32): GcsSystem {
  let pc: i32 = maxPts if maxPts > 0 else 32;
  let cc: i32 = maxCons if maxCons > 0 else 64;
  let g: GcsSystem = 0 as GcsSystem;
  unsafe {
    g = alloc(sizeof(GcsSystem)) as GcsSystem;
    if ((g as usize) == 0) return 0 as GcsSystem;
    g.ptCap = pc;
    g.ptCount = 0;
    g.px = alloc((pc as usize) * 8usize) as f64*;
    g.py = alloc((pc as usize) * 8usize) as f64*;
    g.fixedMask = alloc((pc as usize) * 4usize) as i32*;
    g.conCap = cc;
    g.conCount = 0;
    g.cKind = alloc((cc as usize) * 4usize) as i32*;
    g.cP0 = alloc((cc as usize) * 4usize) as i32*;
    g.cP1 = alloc((cc as usize) * 4usize) as i32*;
    g.cP2 = alloc((cc as usize) * 4usize) as i32*;
    g.cP3 = alloc((cc as usize) * 4usize) as i32*;
    g.cVal = alloc((cc as usize) * 8usize) as f64*;
  }
  return g;
}

function gcsGrowPoints(g: GcsSystem): void {
  let oldCap: i32 = g.ptCap;
  let nc: i32 = oldCap * 2;
  let oldF: usize = (oldCap as usize) * 8usize;
  let oldI: usize = (oldCap as usize) * 4usize;
  unsafe {
    let npx: f64* = alloc((nc as usize) * 8usize) as f64*;
    let npy: f64* = alloc((nc as usize) * 8usize) as f64*;
    let nf: i32* = alloc((nc as usize) * 4usize) as i32*;
    copyBytes(npx as usize, g.px as usize, oldF);
    copyBytes(npy as usize, g.py as usize, oldF);
    copyBytes(nf as usize, g.fixedMask as usize, oldI);
    g.px = npx;
    g.py = npy;
    g.fixedMask = nf;
  }
  g.ptCap = nc;
}

function gcsGrowCons(g: GcsSystem): void {
  let oldCap: i32 = g.conCap;
  let nc: i32 = oldCap * 2;
  let oldI: usize = (oldCap as usize) * 4usize;
  let oldF: usize = (oldCap as usize) * 8usize;
  let ni: usize = (nc as usize) * 4usize;
  let nf: usize = (nc as usize) * 8usize;
  unsafe {
    let nk: i32* = alloc(ni) as i32*;
    let np0: i32* = alloc(ni) as i32*;
    let np1: i32* = alloc(ni) as i32*;
    let np2: i32* = alloc(ni) as i32*;
    let np3: i32* = alloc(ni) as i32*;
    let nv: f64* = alloc(nf) as f64*;
    copyBytes(nk as usize, g.cKind as usize, oldI);
    copyBytes(np0 as usize, g.cP0 as usize, oldI);
    copyBytes(np1 as usize, g.cP1 as usize, oldI);
    copyBytes(np2 as usize, g.cP2 as usize, oldI);
    copyBytes(np3 as usize, g.cP3 as usize, oldI);
    copyBytes(nv as usize, g.cVal as usize, oldF);
    g.cKind = nk;
    g.cP0 = np0;
    g.cP1 = np1;
    g.cP2 = np2;
    g.cP3 = np3;
    g.cVal = nv;
  }
  g.conCap = nc;
}

export function gcsAddPoint(g: GcsSystem, x: f64, y: f64, fixed: i32): i32 {
  if ((g as usize) == 0) return -1;
  if (g.ptCount >= g.ptCap) gcsGrowPoints(g);
  let id: i32 = g.ptCount;
  unsafe {
    g.px[id] = x;
    g.py[id] = y;
    g.fixedMask[id] = 1 if fixed != 0 else 0;
  }
  g.ptCount = id + 1;
  return id;
}

export function gcsAddConstraint(
  g: GcsSystem,
  kind: GcsKind,
  p0: i32,
  p1: i32,
  p2: i32,
  p3: i32,
  targetVal: f64
): i32 {
  if ((g as usize) == 0) return -1;
  if (g.conCount >= g.conCap) gcsGrowCons(g);
  let id: i32 = g.conCount;
  let kInt: i32 = kind as i32;
  unsafe {
    g.cKind[id] = kInt;
    g.cP0[id] = p0;
    g.cP1[id] = p1;
    g.cP2[id] = p2;
    g.cP3[id] = p3;
    g.cVal[id] = targetVal;
    if (kInt == 0 && p0 >= 0 && p0 < g.ptCount) {
      g.fixedMask[p0] = 1;
    }
  }
  g.conCount = id + 1;
  return id;
}

export function gcsGetX(g: GcsSystem, pid: i32): f64 {
  if ((g as usize) == 0 || pid < 0 || pid >= g.ptCount) return 0.0;
  let v: f64 = 0.0;
  unsafe {
    v = g.px[pid];
  }
  return v;
}

export function gcsGetY(g: GcsSystem, pid: i32): f64 {
  if ((g as usize) == 0 || pid < 0 || pid >= g.ptCount) return 0.0;
  let v: f64 = 0.0;
  unsafe {
    v = g.py[pid];
  }
  return v;
}

function gcsValidPt(g: GcsSystem, p: i32): bool {
  return p >= 0 && p < g.ptCount;
}

function gcsEvalTangentResidual(g: GcsSystem, p0: i32, p1: i32, p2: i32, p3: i32, val: f64): f64 {
  if (!gcsValidPt(g, p0)) return 0.0;
  let rad: f64 = abs(val);
  unsafe {
    if (!gcsValidPt(g, p2)) {
      if (!gcsValidPt(g, p1)) return 0.0;
      let dx: f64 = g.px[p1] - g.px[p0];
      let dy: f64 = g.py[p1] - g.py[p0];
      return sqrt(dx * dx + dy * dy) - rad;
    }
    let cx: f64 = 0.0;
    let cy: f64 = 0.0;
    let ax: f64 = 0.0;
    let ay: f64 = 0.0;
    let bx: f64 = 0.0;
    let by: f64 = 0.0;
    if (!gcsValidPt(g, p3)) {
      if (!gcsValidPt(g, p1)) return 0.0;
      cx = g.px[p0]; cy = g.py[p0];
      ax = g.px[p1]; ay = g.py[p1];
      bx = g.px[p2]; by = g.py[p2];
    } else if (!gcsValidPt(g, p1) || p1 == p0) {
      cx = g.px[p0]; cy = g.py[p0];
      ax = g.px[p2]; ay = g.py[p2];
      bx = g.px[p3]; by = g.py[p3];
    } else {
      ax = g.px[p0]; ay = g.py[p0];
      bx = g.px[p1]; by = g.py[p1];
      cx = g.px[p2]; cy = g.py[p2];
      if (rad <= 1.0e-12) {
        let rx: f64 = g.px[p3] - cx;
        let ry: f64 = g.py[p3] - cy;
        rad = sqrt(rx * rx + ry * ry);
      }
    }
    let vx: f64 = bx - ax;
    let vy: f64 = by - ay;
    let len: f64 = sqrt(vx * vx + vy * vy);
    if (len <= 1.0e-12) {
      let dx: f64 = cx - ax;
      let dy: f64 = cy - ay;
      return sqrt(dx * dx + dy * dy) - rad;
    }
    let cross: f64 = (cx - ax) * (-vy) + (cy - ay) * vx;
    return abs(cross) / len - rad;
  }
}

function gcsAccumSparseRow(
  n: i32,
  matA: f64*,
  gVec: f64*,
  cols: i32*,
  vals: f64*,
  kLen: i32,
  r: f64
): void {
  unsafe {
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
}

function gcsEvalSystem(
  g: GcsSystem,
  n: i32,
  varMap: i32*,
  buildNormalEq: bool,
  matA: f64*,
  gVec: f64*,
  cols: i32*,
  vals: f64*,
  outMaxAbs: f64*
): f64 {
  let sumSq: f64 = 0.0;
  let maxAbs: f64 = 0.0;
  unsafe {
    if (buildNormalEq) {
      let nn: i32 = n * n;
      for (let i: i32 = 0; i < nn; i += 1) matA[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) gVec[i] = 0.0;
    }

    for (let ci: i32 = 0; ci < g.conCount; ci += 1) {
      let k: i32 = g.cKind[ci];
      let p0: i32 = g.cP0[ci];
      let p1: i32 = g.cP1[ci];
      let p2: i32 = g.cP2[ci];
      let p3: i32 = g.cP3[ci];
      let tv: f64 = g.cVal[ci];

      let c0x: i32 = varMap[p0] if gcsValidPt(g, p0) else -1;
      let c0y: i32 = c0x + 1 if c0x >= 0 else -1;
      let c1x: i32 = varMap[p1] if gcsValidPt(g, p1) else -1;
      let c1y: i32 = c1x + 1 if c1x >= 0 else -1;
      let c2x: i32 = varMap[p2] if gcsValidPt(g, p2) else -1;
      let c2y: i32 = c2x + 1 if c2x >= 0 else -1;
      let c3x: i32 = varMap[p3] if gcsValidPt(g, p3) else -1;
      let c3y: i32 = c3x + 1 if c3x >= 0 else -1;

      if (k == 1) {
        // Distance
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && p0 != p1) {
          let dx: f64 = g.px[p1] - g.px[p0];
          let dy: f64 = g.py[p1] - g.py[p0];
          let dist: f64 = sqrt(dx * dx + dy * dy);
          let r: f64 = dist - tv;
          sumSq += r * r;
          let ar: f64 = abs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            let ux: f64 = dx / dist if dist > 1.0e-12 else 1.0;
            let uy: f64 = dy / dist if dist > 1.0e-12 else 0.0;
            cols[0] = c0x; vals[0] = -ux;
            cols[1] = c0y; vals[1] = -uy;
            cols[2] = c1x; vals[2] = ux;
            cols[3] = c1y; vals[3] = uy;
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 4, r);
          }
        }
      } else if (k == 2) {
        // Coincident
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && p0 != p1) {
          let rx: f64 = g.px[p0] - g.px[p1];
          let ry: f64 = g.py[p0] - g.py[p1];
          sumSq += rx * rx + ry * ry;
          let ax: f64 = abs(rx);
          let ay: f64 = abs(ry);
          if (ax > maxAbs) maxAbs = ax;
          if (ay > maxAbs) maxAbs = ay;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = 1.0;
            cols[1] = c1x; vals[1] = -1.0;
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 2, rx);
            cols[0] = c0y; vals[0] = 1.0;
            cols[1] = c1y; vals[1] = -1.0;
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 2, ry);
          }
        }
      } else if (k == 3) {
        // Horizontal
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && p0 != p1) {
          let r: f64 = g.py[p1] - g.py[p0];
          sumSq += r * r;
          let ar: f64 = abs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0y; vals[0] = -1.0;
            cols[1] = c1y; vals[1] = 1.0;
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 2, r);
          }
        }
      } else if (k == 4) {
        // Vertical
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && p0 != p1) {
          let r: f64 = g.px[p1] - g.px[p0];
          sumSq += r * r;
          let ar: f64 = abs(r);
          if (ar > maxAbs) maxAbs = ar;
          if (buildNormalEq) {
            cols[0] = c0x; vals[0] = -1.0;
            cols[1] = c1x; vals[1] = 1.0;
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 2, r);
          }
        }
      } else if (k == 5) {
        // Parallel
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && gcsValidPt(g, p2) && gcsValidPt(g, p3)) {
          let ux: f64 = g.px[p1] - g.px[p0];
          let uy: f64 = g.py[p1] - g.py[p0];
          let vx: f64 = g.px[p3] - g.px[p2];
          let vy: f64 = g.py[p3] - g.py[p2];
          let r: f64 = ux * vy - uy * vx;
          sumSq += r * r;
          let ar: f64 = abs(r);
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
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 8, r);
          }
        }
      } else if (k == 6) {
        // Perpendicular
        if (gcsValidPt(g, p0) && gcsValidPt(g, p1) && gcsValidPt(g, p2) && gcsValidPt(g, p3)) {
          let ux: f64 = g.px[p1] - g.px[p0];
          let uy: f64 = g.py[p1] - g.py[p0];
          let vx: f64 = g.px[p3] - g.px[p2];
          let vy: f64 = g.py[p3] - g.py[p2];
          let r: f64 = ux * vx + uy * vy;
          sumSq += r * r;
          let ar: f64 = abs(r);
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
            gcsAccumSparseRow(n, matA, gVec, cols, vals, 8, r);
          }
        }
      } else if (k == 7) {
        // Tangent
        let r: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
        sumSq += r * r;
        let ar: f64 = abs(r);
        if (ar > maxAbs) maxAbs = ar;
        if (buildNormalEq) {
          let eps: f64 = 1.0e-7;
          let inv2e: f64 = 0.5 / eps;
          cols[0] = c0x; cols[1] = c0y;
          cols[2] = c1x; cols[3] = c1y;
          cols[4] = c2x; cols[5] = c2y;
          cols[6] = c3x; cols[7] = c3y;
          for (let q: i32 = 0; q < 8; q += 1) vals[q] = 0.0;
          if (c0x >= 0) {
            let ox0: f64 = g.px[p0];
            g.px[p0] = ox0 + eps; let rp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p0] = ox0 - eps; let rm: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p0] = ox0;
            vals[0] = (rp - rm) * inv2e;
            let oy0: f64 = g.py[p0];
            g.py[p0] = oy0 + eps; let ryp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p0] = oy0 - eps; let rym: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p0] = oy0;
            vals[1] = (ryp - rym) * inv2e;
          }
          if (c1x >= 0 && p1 != p0) {
            let ox1: f64 = g.px[p1];
            g.px[p1] = ox1 + eps; let rp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p1] = ox1 - eps; let rm: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p1] = ox1;
            vals[2] = (rp - rm) * inv2e;
            let oy1: f64 = g.py[p1];
            g.py[p1] = oy1 + eps; let ryp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p1] = oy1 - eps; let rym: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p1] = oy1;
            vals[3] = (ryp - rym) * inv2e;
          }
          if (c2x >= 0 && p2 != p0 && p2 != p1) {
            let ox2: f64 = g.px[p2];
            g.px[p2] = ox2 + eps; let rp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p2] = ox2 - eps; let rm: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p2] = ox2;
            vals[4] = (rp - rm) * inv2e;
            let oy2: f64 = g.py[p2];
            g.py[p2] = oy2 + eps; let ryp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p2] = oy2 - eps; let rym: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p2] = oy2;
            vals[5] = (ryp - rym) * inv2e;
          }
          if (c3x >= 0 && p3 != p0 && p3 != p1 && p3 != p2) {
            let ox3: f64 = g.px[p3];
            g.px[p3] = ox3 + eps; let rp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p3] = ox3 - eps; let rm: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.px[p3] = ox3;
            vals[6] = (rp - rm) * inv2e;
            let oy3: f64 = g.py[p3];
            g.py[p3] = oy3 + eps; let ryp: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p3] = oy3 - eps; let rym: f64 = gcsEvalTangentResidual(g, p0, p1, p2, p3, tv);
            g.py[p3] = oy3;
            vals[7] = (ryp - rym) * inv2e;
          }
          gcsAccumSparseRow(n, matA, gVec, cols, vals, 8, r);
        }
      }
    }

    if ((outMaxAbs as usize) != 0) outMaxAbs[0] = maxAbs;
  }
  return 0.5 * sumSq;
}

function gcsSolveDenseLinear(n: i32, a: f64*, b: f64*, x: f64*): bool {
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) x[i] = b[i];
    for (let col: i32 = 0; col < n; col += 1) {
      let pivRow: i32 = col;
      let pivAbs: f64 = abs(a[col * n + col]);
      for (let r: i32 = col + 1; r < n; r += 1) {
        let v: f64 = abs(a[r * n + col]);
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
  }
  return true;
}

@alloc(ManualScratch)
export function gcsSolve(g: GcsSystem, maxItersIn: i32, tolIn: f64, outResidual: f64*): i32 {
  if ((g as usize) == 0) return 0;
  let tol: f64 = tolIn if tolIn > 0.0 else 1.0e-9;
  let maxIters: i32 = maxItersIn if maxItersIn > 0 else 50;

  let saved: usize = scratchMark();
  let converged: i32 = 0;
  let resNorm: f64 = 0.0;

  unsafe {
    let varMap: i32* = scratchAlloc((g.ptCount as usize) * 4usize + 4usize) as i32*;
    let n: i32 = 0;
    for (let i: i32 = 0; i < g.ptCount; i += 1) {
      if (g.fixedMask[i] != 0) {
        varMap[i] = -1;
      } else {
        varMap[i] = n;
        n += 2;
      }
    }

    let maxAbsBox: f64* = scratchAlloc(8usize) as f64*;
    let cols: i32* = scratchAlloc(32usize) as i32*;
    let vals: f64* = scratchAlloc(64usize) as f64*;

    if (n == 0 || g.conCount == 0) {
      let cost0: f64 = gcsEvalSystem(g, 0, varMap, false, 0 as f64*, 0 as f64*, cols, vals, maxAbsBox);
      resNorm = sqrt(2.0 * cost0);
      if ((outResidual as usize) != 0) outResidual[0] = resNorm;
      scratchReset(saved);
      return 1 if (resNorm <= tol || maxAbsBox[0] <= tol) else 0;
    }

    let nnBytes: usize = (n as usize) * (n as usize) * 8usize;
    let nBytes: usize = (n as usize) * 8usize;
    let ptBytes: usize = (g.ptCount as usize) * 8usize;
    let matA: f64* = scratchAlloc(nnBytes) as f64*;
    let matDamped: f64* = scratchAlloc(nnBytes) as f64*;
    let gVec: f64* = scratchAlloc(nBytes) as f64*;
    let delta: f64* = scratchAlloc(nBytes) as f64*;
    let saveX: f64* = scratchAlloc(ptBytes) as f64*;
    let saveY: f64* = scratchAlloc(ptBytes) as f64*;

    let lambda: f64 = 1.0e-4;
    let cost: f64 = gcsEvalSystem(g, n, varMap, true, matA, gVec, cols, vals, maxAbsBox);
    resNorm = sqrt(2.0 * cost);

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
            let diagScale: f64 = max(1.0, matA[i * n + i]);
            matDamped[i * n + i] = matDamped[i * n + i] + lambda * diagScale;
          }

          if (gcsSolveDenseLinear(n, matDamped, gVec, delta)) {
            let stepSq: f64 = 0.0;
            for (let i: i32 = 0; i < g.ptCount; i += 1) {
              let vi: i32 = varMap[i];
              if (vi >= 0) {
                g.px[i] = saveX[i] + delta[vi];
                g.py[i] = saveY[i] + delta[vi + 1];
                stepSq += delta[vi] * delta[vi] + delta[vi + 1] * delta[vi + 1];
              }
            }
            let newCost: f64 = gcsEvalSystem(g, n, varMap, false, matA, gVec, cols, vals, maxAbsBox);
            if (newCost < cost || newCost <= 0.5 * tol * tol) {
              cost = newCost;
              resNorm = sqrt(2.0 * cost);
              lambda = max(lambda * 0.3, 1.0e-12);
              accepted = true;
              if (resNorm <= tol || maxAbsBox[0] <= tol) {
                converged = 1;
              } else if (sqrt(stepSq) < tol * 1.0e-3) {
                if (resNorm <= tol * 10.0) converged = 1;
              }
              break;
            }
          }
          for (let i: i32 = 0; i < g.ptCount; i += 1) {
            g.px[i] = saveX[i];
            g.py[i] = saveY[i];
          }
          lambda = lambda * 10.0;
          if (lambda > 1.0e12) break;
        }

        if (converged != 0) break;
        if (!accepted) break;
        cost = gcsEvalSystem(g, n, varMap, true, matA, gVec, cols, vals, maxAbsBox);
        resNorm = sqrt(2.0 * cost);
        if (resNorm <= tol || maxAbsBox[0] <= tol) {
          converged = 1;
          break;
        }
      }
    }

    if ((outResidual as usize) != 0) outResidual[0] = resNorm;
  }

  scratchReset(saved);
  return converged;
}
