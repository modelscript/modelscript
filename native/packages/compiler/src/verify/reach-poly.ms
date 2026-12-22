// SPDX-License-Identifier: AGPL-3.0-or-later
// Support-function / polyhedral zonotope & halfspace reachability (`verify/reach-poly.ms`).
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { Interval, ivRange, nextDown, nextUp } from "./interval";

export const POLY_INSIDE: i32 = 1;
export const POLY_STRADDLE: i32 = 0;
export const POLY_OUTSIDE: i32 = -1;

function rpAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function rpMax(a: f64, b: f64): f64 {
  if (a > b) return a;
  return b;
}

function rpMin(a: f64, b: f64): f64 {
  if (a < b) return a;
  return b;
}

function rpZeroF64(dst: f64*, len: i32): void {
  let i: i32 = 0;
  while (i < len) {
    unsafe { dst[i] = 0.0; }
    i += 1;
  }
}

function rpZeroI32(dst: i32*, len: i32): void {
  let i: i32 = 0;
  while (i < len) {
    unsafe { dst[i] = 0; }
    i += 1;
  }
}

// ============================================================================
// 1. Halfspace: `normal . x <= rhs`
// ============================================================================

export class Halfspace {
  dim: i32;
  normal: f64*;
  rhs: f64;

  constructor(dimIn: i32, normalIn: f64*, rhsIn: f64) {
    let n = dimIn if dimIn > 0 else 1;
    this.dim = n;
    this.rhs = rhsIn;
    unsafe {
      this.normal = alloc((n * 8) as usize) as f64*;
      let i: i32 = 0;
      while (i < n) {
        this.normal[i] = normalIn[i];
        i += 1;
      }
    }
  }

  evalPoint(pt: f64*): f64 {
    let acc: f64 = 0.0;
    let i: i32 = 0;
    unsafe {
      while (i < this.dim) {
        acc = acc + this.normal[i] * pt[i];
        i += 1;
      }
    }
    return acc;
  }
}

// ============================================================================
// 2. Multidimensional Vector Zonotope: { c + sum_j g_j * eps_j | |eps_j| <= 1 }
// ============================================================================

export class VecZonotope {
  dim: i32;
  numGens: i32;
  genCap: i32;
  cPtr: f64*; // dim
  gPtr: f64*; // genCap * dim (column col at col * dim + row)

  constructor(dimIn: i32, genCapIn: i32) {
    let n = dimIn if dimIn > 0 else 1;
    let gc = genCapIn if genCapIn > 0 else 1;
    this.dim = n;
    this.numGens = 0;
    this.genCap = gc;
    unsafe {
      this.cPtr = alloc((n * 8) as usize) as f64*;
      this.gPtr = alloc((gc * n * 8) as usize) as f64*;
    }
    rpZeroF64(this.cPtr, n);
    rpZeroF64(this.gPtr, gc * n);
  }

  clone(): VecZonotope {
    let out = new VecZonotope(this.dim, this.numGens if this.numGens > 0 else 1);
    out.numGens = this.numGens;
    unsafe {
      let i: i32 = 0;
      while (i < this.dim) {
        out.cPtr[i] = this.cPtr[i];
        i += 1;
      }
      let total = this.numGens * this.dim;
      i = 0;
      while (i < total) {
        out.gPtr[i] = this.gPtr[i];
        i += 1;
      }
    }
    return out;
  }

  addGenerator(genVec: f64*): void {
    let n = this.dim;
    if (this.numGens >= this.genCap) {
      let newCap = this.genCap * 2;
      unsafe {
        let ng = alloc((newCap * n * 8) as usize) as f64*;
        let total = this.numGens * n;
        let k: i32 = 0;
        while (k < total) {
          ng[k] = this.gPtr[k];
          k += 1;
        }
        this.gPtr = ng;
      }
      this.genCap = newCap;
    }
    let off = this.numGens * n;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        this.gPtr[off + i] = genVec[i];
        i += 1;
      }
    }
    this.numGens = this.numGens + 1;
  }

  encloseBox(outLo: f64*, outHi: f64*): void {
    let n = this.dim;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        let r: f64 = 0.0;
        let j: i32 = 0;
        while (j < this.numGens) {
          r = nextUp(r + rpAbs(this.gPtr[j * n + i]));
          j += 1;
        }
        outLo[i] = nextDown(this.cPtr[i] - r);
        outHi[i] = nextUp(this.cPtr[i] + r);
        i += 1;
      }
    }
  }

  // Exact upper support function: rho_Z(dir) = dir . c + sum_j |dir . g_j|.
  supportFunction(dir: f64*): f64 {
    let n = this.dim;
    let centerDot: f64 = 0.0;
    let radDot: f64 = 0.0;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        centerDot = centerDot + dir[i] * this.cPtr[i];
        i += 1;
      }
      let j: i32 = 0;
      while (j < this.numGens) {
        let d: f64 = 0.0;
        i = 0;
        let off = j * n;
        while (i < n) {
          d = d + dir[i] * this.gPtr[off + i];
          i += 1;
        }
        radDot = nextUp(radDot + rpAbs(d));
        j += 1;
      }
    }
    return nextUp(centerDot + radDot);
  }

  // Outward-rounded support interval [min_{x in Z} dir.x, max_{x in Z} dir.x].
  supportInterval(dir: f64*): Interval {
    let n = this.dim;
    let centerDot: f64 = 0.0;
    let radDot: f64 = 0.0;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        centerDot = centerDot + dir[i] * this.cPtr[i];
        i += 1;
      }
      let j: i32 = 0;
      while (j < this.numGens) {
        let d: f64 = 0.0;
        i = 0;
        let off = j * n;
        while (i < n) {
          d = d + dir[i] * this.gPtr[off + i];
          i += 1;
        }
        radDot = nextUp(radDot + rpAbs(d));
        j += 1;
      }
    }
    return ivRange(nextDown(centerDot - radDot), nextUp(centerDot + radDot));
  }

  // Returns POLY_INSIDE (1) if Z <= {normal.x <= rhs}, POLY_OUTSIDE (-1) if disjoint, POLY_STRADDLE (0) otherwise.
  checkHalfspace(normal: f64*, rhs: f64): i32 {
    let iv = this.supportInterval(normal);
    if (iv.hi <= rhs) return POLY_INSIDE;
    if (iv.lo > rhs) return POLY_OUTSIDE;
    return POLY_STRADDLE;
  }

  linearMap(outDim: i32, mat: f64*, offset: f64*): VecZonotope {
    let n = this.dim;
    let m = outDim if outDim > 0 else 1;
    let res = new VecZonotope(m, this.numGens if this.numGens > 0 else 1);
    res.numGens = this.numGens;
    unsafe {
      let i: i32 = 0;
      while (i < m) {
        let s: f64 = offset[i] if (offset as usize) != (0 as usize) else 0.0;
        let j: i32 = 0;
        while (j < n) {
          s = s + mat[i * n + j] * this.cPtr[j];
          j += 1;
        }
        res.cPtr[i] = s;
        i += 1;
      }
      let col: i32 = 0;
      while (col < this.numGens) {
        let srcOff = col * n;
        let dstOff = col * m;
        i = 0;
        while (i < m) {
          let s: f64 = 0.0;
          let j: i32 = 0;
          while (j < n) {
            s = s + mat[i * n + j] * this.gPtr[srcOff + j];
            j += 1;
          }
          res.gPtr[dstOff + i] = s;
          i += 1;
        }
        col += 1;
      }
    }
    return res;
  }

  minkowskiSum(other: VecZonotope): VecZonotope {
    let n = this.dim;
    let totalG = this.numGens + other.numGens;
    let res = new VecZonotope(n, totalG if totalG > 0 else 1);
    res.numGens = totalG;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        res.cPtr[i] = this.cPtr[i] + other.cPtr[i];
        i += 1;
      }
      let aLen = this.numGens * n;
      i = 0;
      while (i < aLen) {
        res.gPtr[i] = this.gPtr[i];
        i += 1;
      }
      let bLen = other.numGens * n;
      i = 0;
      while (i < bLen) {
        res.gPtr[aLen + i] = other.gPtr[i];
        i += 1;
      }
    }
    return res;
  }

  addBoxError(rad: f64*): void {
    let n = this.dim;
    unsafe {
      let vec = alloc((n * 8) as usize) as f64*;
      let i: i32 = 0;
      while (i < n) {
        let r = rpAbs(rad[i]);
        if (r > 0.0) {
          let k: i32 = 0;
          while (k < n) {
            vec[k] = r if k == i else 0.0;
            k += 1;
          }
          this.addGenerator(vec);
        }
        i += 1;
      }
    }
  }

  // Girard order reduction: collapses excess generators with smallest (||g||_1 - ||g||_inf) into a box.
  reduce(maxGens: i32): VecZonotope {
    let target = maxGens if maxGens >= this.dim else this.dim;
    if (this.numGens <= target) return this.clone();
    let n = this.dim;
    let keepCount = target - n;
    if (keepCount < 0) keepCount = 0;
    let dropCount = this.numGens - keepCount;

    let res = new VecZonotope(n, keepCount + n + 1);
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        res.cPtr[i] = this.cPtr[i];
        i += 1;
      }
      let scores = alloc((this.numGens * 8) as usize) as f64*;
      let used = alloc(this.numGens as usize) as u8*;
      let j: i32 = 0;
      while (j < this.numGens) {
        let l1: f64 = 0.0;
        let linf: f64 = 0.0;
        let off = j * n;
        i = 0;
        while (i < n) {
          let av = rpAbs(this.gPtr[off + i]);
          l1 = l1 + av;
          if (av > linf) linf = av;
          i += 1;
        }
        scores[j] = l1 - linf;
        used[j] = 0 as u8;
        j += 1;
      }
      let boxRad = alloc((n * 8) as usize) as f64*;
      rpZeroF64(boxRad, n);
      let d: i32 = 0;
      while (d < dropCount) {
        let bestIdx: i32 = -1;
        let bestScore: f64 = 1.0e300;
        j = 0;
        while (j < this.numGens) {
          if (used[j] == (0 as u8) && scores[j] < bestScore) {
            bestScore = scores[j];
            bestIdx = j;
          }
          j += 1;
        }
        if (bestIdx < 0) break;
        used[bestIdx] = 1 as u8;
        let off = bestIdx * n;
        i = 0;
        while (i < n) {
          boxRad[i] = nextUp(boxRad[i] + rpAbs(this.gPtr[off + i]));
          i += 1;
        }
        d += 1;
      }
      j = 0;
      while (j < this.numGens) {
        if (used[j] == (0 as u8)) {
          let colPtr = ((this.gPtr as usize) + ((j * n * 8) as usize)) as f64*;
          res.addGenerator(colPtr);
        }
        j += 1;
      }
      res.addBoxError(boxRad);
    }
    return res;
  }

  // Sound zonotope-halfspace intersection clipping `Z cap { normal . x <= rhs }`.
  // Returns null if provably empty. Uses optimal single-direction shift (Althoff strip clipping)
  // and tightens axis-aligned normal boxes directly.
  intersectHalfspace(normal: f64*, rhs: f64): VecZonotope? {
    let iv = this.supportInterval(normal);
    if (iv.lo > rhs) return null;
    if (iv.hi <= rhs) return this.clone();

    let n = this.dim;
    let res = this.clone();
    unsafe {
      // Compute norm^2 of normal
      let normSq: f64 = 0.0;
      let i: i32 = 0;
      while (i < n) {
        normSq = normSq + normal[i] * normal[i];
        i += 1;
      }
      if (normSq <= 1.0e-30) return res;

      // Exact half-slice interval for normal.x in [iv.lo, rhs]
      let loClip = iv.lo;
      let hiClip = rhs;
      let cDot: f64 = 0.0;
      i = 0;
      while (i < n) {
        cDot = cDot + normal[i] * this.cPtr[i];
        i += 1;
      }
      let targetMid = 0.5 * (loClip + hiClip);
      let targetRad = nextUp(0.5 * (hiClip - loClip));
      let oldRad = nextUp(0.5 * (iv.hi - iv.lo));
      let invN2 = 1.0 / normSq;

      // Lambda optimal projection factor: shift center toward slice midpoint along weighted normal
      // When normal is axis-aligned, shrink axis generators proportionally for tight clipping.
      let nzCount: i32 = 0;
      let nzIdx: i32 = -1;
      i = 0;
      while (i < n) {
        if (rpAbs(normal[i]) > 1.0e-15) {
          nzCount += 1;
          nzIdx = i;
        }
        i += 1;
      }

      if (nzCount == 1 && nzIdx >= 0 && oldRad > 1.0e-15) {
        // Check if all generators that touch nzIdx are purely along nzIdx
        let pureAxis = true;
        let j: i32 = 0;
        while (j < res.numGens) {
          let off = j * n;
          if (rpAbs(res.gPtr[off + nzIdx]) > 1.0e-15) {
            i = 0;
            while (i < n) {
              if (i != nzIdx && rpAbs(res.gPtr[off + i]) > 1.0e-15) {
                pureAxis = false;
                break;
              }
              i += 1;
            }
          }
          if (!pureAxis) break;
          j += 1;
        }
        if (pureAxis) {
          let na = normal[nzIdx];
          let newCenter = targetMid / na;
          let scale = targetRad / oldRad;
          if (scale > 1.0) scale = 1.0;
          if (scale < 0.0) scale = 0.0;
          res.cPtr[nzIdx] = newCenter;
          j = 0;
          while (j < res.numGens) {
            let off = j * n;
            res.gPtr[off + nzIdx] = nextUp(res.gPtr[off + nzIdx] * scale);
            j += 1;
          }
          return res;
        }
      }

      // General Althoff zonotope-strip intersection:
      // Strip S = { x | |n.x - targetMid| <= targetRad }
      // Use lambda = (sum_j (n.g_j) g_j) / (norm_weighted) approximated by standard lambda = alpha * n / ||n||^2
      let alpha: f64 = 0.5;
      // Pick alpha reducing strip width: c' = c + lambda * (targetMid - n.c), G' = [(I - lambda n^T) G, lambda * targetRad]
      let lam = alloc((n * 8) as usize) as f64*;
      let numVec = alloc((n * 8) as usize) as f64*;
      rpZeroF64(numVec, n);
      let den: f64 = targetRad * targetRad;
      let j: i32 = 0;
      while (j < this.numGens) {
        let off = j * n;
        let ng: f64 = 0.0;
        i = 0;
        while (i < n) {
          ng = ng + normal[i] * this.gPtr[off + i];
          i += 1;
        }
        den = den + ng * ng;
        i = 0;
        while (i < n) {
          numVec[i] = numVec[i] + ng * this.gPtr[off + i];
          i += 1;
        }
        j += 1;
      }
      if (den > 1.0e-24) {
        i = 0;
        while (i < n) {
          lam[i] = numVec[i] / den;
          i += 1;
        }
      } else {
        i = 0;
        while (i < n) {
          lam[i] = alpha * normal[i] * invN2;
          i += 1;
        }
      }

      let shift = targetMid - cDot;
      i = 0;
      while (i < n) {
        res.cPtr[i] = this.cPtr[i] + lam[i] * shift;
        i += 1;
      }
      j = 0;
      while (j < this.numGens) {
        let off = j * n;
        let ng: f64 = 0.0;
        i = 0;
        while (i < n) {
          ng = ng + normal[i] * this.gPtr[off + i];
          i += 1;
        }
        i = 0;
        while (i < n) {
          res.gPtr[off + i] = this.gPtr[off + i] - lam[i] * ng;
          i += 1;
        }
        j += 1;
      }
      let extra = alloc((n * 8) as usize) as f64*;
      i = 0;
      while (i < n) {
        extra[i] = lam[i] * targetRad;
        i += 1;
      }
      res.addGenerator(extra);
      // Guard numerical containment: intersect against original bounding box in case strip projection grew
      let origLo = alloc((n * 8) as usize) as f64*;
      let origHi = alloc((n * 8) as usize) as f64*;
      this.encloseBox(origLo, origHi);
      let newLo = alloc((n * 8) as usize) as f64*;
      let newHi = alloc((n * 8) as usize) as f64*;
      res.encloseBox(newLo, newHi);
      let origVol: f64 = 1.0;
      let newVol: f64 = 1.0;
      i = 0;
      while (i < n) {
        origVol = origVol * rpMax(1.0e-12, origHi[i] - origLo[i]);
        newVol = newVol * rpMax(1.0e-12, newHi[i] - newLo[i]);
        i += 1;
      }
      if (newVol > origVol * 1.05 && nzCount == 1 && nzIdx >= 0) {
        // Clamp bounding box soundly along the clipped axis
        let clampedLo = alloc((n * 8) as usize) as f64*;
        let clampedHi = alloc((n * 8) as usize) as f64*;
        i = 0;
        while (i < n) {
          clampedLo[i] = origLo[i];
          clampedHi[i] = origHi[i];
          i += 1;
        }
        let na = normal[nzIdx];
        if (na > 0.0) clampedHi[nzIdx] = rpMin(clampedHi[nzIdx], rhs / na);
        else clampedLo[nzIdx] = rpMax(clampedLo[nzIdx], rhs / na);
        if (clampedLo[nzIdx] > clampedHi[nzIdx]) return null;
        return vzFromBox(n, clampedLo, clampedHi);
      }
    }
    return res;
  }
}

export function vzFromBox(dim: i32, lo: f64*, hi: f64*): VecZonotope {
  let n = dim if dim > 0 else 1;
  let z = new VecZonotope(n, n);
  unsafe {
    let vec = alloc((n * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < n) {
      z.cPtr[i] = 0.5 * (lo[i] + hi[i]);
      let rad = nextUp(0.5 * (hi[i] - lo[i]));
      if (rad > 0.0) {
        let k: i32 = 0;
        while (k < n) {
          vec[k] = rad if k == i else 0.0;
          k += 1;
        }
        z.addGenerator(vec);
      }
      i += 1;
    }
  }
  return z;
}

export function vzBoxHull(a: VecZonotope, b: VecZonotope): VecZonotope {
  let n = a.dim;
  unsafe {
    let aLo = alloc((n * 8) as usize) as f64*;
    let aHi = alloc((n * 8) as usize) as f64*;
    let bLo = alloc((n * 8) as usize) as f64*;
    let bHi = alloc((n * 8) as usize) as f64*;
    a.encloseBox(aLo, aHi);
    b.encloseBox(bLo, bHi);
    let mLo = alloc((n * 8) as usize) as f64*;
    let mHi = alloc((n * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < n) {
      mLo[i] = rpMin(aLo[i], bLo[i]);
      mHi[i] = rpMax(aHi[i], bHi[i]);
      i += 1;
    }
    return vzFromBox(n, mLo, mHi);
  }
}

// ============================================================================
// 3. Support-Function Polyhedral Set
// ============================================================================

export class SupportPolySet {
  dim: i32;
  numDirs: i32;
  dirCap: i32;
  dirs: f64*;   // dirCap * dim
  bounds: f64*; // dirCap: dir . x <= bounds[k]

  constructor(dimIn: i32, dirCapIn: i32) {
    let n = dimIn if dimIn > 0 else 1;
    let dc = dirCapIn if dirCapIn > 0 else 8;
    this.dim = n;
    this.numDirs = 0;
    this.dirCap = dc;
    unsafe {
      this.dirs = alloc((dc * n * 8) as usize) as f64*;
      this.bounds = alloc((dc * 8) as usize) as f64*;
    }
    rpZeroF64(this.dirs, dc * n);
    rpZeroF64(this.bounds, dc);
  }

  addHalfspace(normal: f64*, rhs: f64): void {
    let n = this.dim;
    if (this.numDirs >= this.dirCap) {
      let nc = this.dirCap * 2;
      unsafe {
        let nd = alloc((nc * n * 8) as usize) as f64*;
        let nb = alloc((nc * 8) as usize) as f64*;
        let k: i32 = 0;
        while (k < this.numDirs * n) { nd[k] = this.dirs[k]; k += 1; }
        k = 0;
        while (k < this.numDirs) { nb[k] = this.bounds[k]; k += 1; }
        this.dirs = nd;
        this.bounds = nb;
      }
      this.dirCap = nc;
    }
    let idx = this.numDirs;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        this.dirs[idx * n + i] = normal[i];
        i += 1;
      }
      this.bounds[idx] = rhs;
    }
    this.numDirs = idx + 1;
  }

  containsPoint(pt: f64*, tol: f64): bool {
    let n = this.dim;
    let k: i32 = 0;
    unsafe {
      while (k < this.numDirs) {
        let s: f64 = 0.0;
        let i: i32 = 0;
        while (i < n) {
          s = s + this.dirs[k * n + i] * pt[i];
          i += 1;
        }
        if (s > this.bounds[k] + tol) return false;
        k += 1;
      }
    }
    return true;
  }

  // Checks if zonotope Z is completely enclosed in this polyhedron.
  enclosesZonotope(z: VecZonotope): bool {
    let n = this.dim;
    unsafe {
      let dir = alloc((n * 8) as usize) as f64*;
      let k: i32 = 0;
      while (k < this.numDirs) {
        let i: i32 = 0;
        while (i < n) {
          dir[i] = this.dirs[k * n + i];
          i += 1;
        }
        if (z.supportFunction(dir) > this.bounds[k]) return false;
        k += 1;
      }
    }
    return true;
  }

  // Returns true if zonotope Z may intersect this polyhedron (sound over-approximation).
  mayIntersectZonotope(z: VecZonotope): bool {
    let n = this.dim;
    unsafe {
      let dir = alloc((n * 8) as usize) as f64*;
      let k: i32 = 0;
      while (k < this.numDirs) {
        let i: i32 = 0;
        while (i < n) {
          dir[i] = this.dirs[k * n + i];
          i += 1;
        }
        if (z.checkHalfspace(dir, this.bounds[k]) == POLY_OUTSIDE) return false;
        k += 1;
      }
    }
    return true;
  }
}

export function sfFromBox(dim: i32, lo: f64*, hi: f64*): SupportPolySet {
  let n = dim if dim > 0 else 1;
  let s = new SupportPolySet(n, 2 * n);
  unsafe {
    let dir = alloc((n * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < n) {
      let k: i32 = 0;
      while (k < n) { dir[k] = 1.0 if k == i else 0.0; k += 1; }
      s.addHalfspace(dir, hi[i]);
      dir[i] = -1.0;
      s.addHalfspace(dir, -lo[i]);
      i += 1;
    }
  }
  return s;
}

// ============================================================================
// 4. Sparse Polynomial Zonotope (PolyZonotope)
// ============================================================================

export class PolyZonotope {
  dim: i32;
  numFactors: i32;
  numDep: i32;
  numIndep: i32;
  cPtr: f64*;  // dim
  gPtr: f64*;  // numDep * dim
  giPtr: f64*; // numIndep * dim
  ePtr: i32*;  // numDep * numFactors

  constructor(dimIn: i32, numFactorsIn: i32, numDepIn: i32, numIndepIn: i32) {
    let n = dimIn if dimIn > 0 else 1;
    let p = numFactorsIn if numFactorsIn > 0 else 1;
    let h = numDepIn if numDepIn > 0 else 0;
    let q = numIndepIn if numIndepIn > 0 else 0;
    this.dim = n;
    this.numFactors = p;
    this.numDep = h;
    this.numIndep = q;
    let gLen = h * n if h * n > 0 else 1;
    let giLen = q * n if q * n > 0 else 1;
    let eLen = h * p if h * p > 0 else 1;
    unsafe {
      this.cPtr = alloc((n * 8) as usize) as f64*;
      this.gPtr = alloc((gLen * 8) as usize) as f64*;
      this.giPtr = alloc((giLen * 8) as usize) as f64*;
      this.ePtr = alloc((eLen * 4) as usize) as i32*;
    }
    rpZeroF64(this.cPtr, n);
    rpZeroF64(this.gPtr, gLen);
    rpZeroF64(this.giPtr, giLen);
    rpZeroI32(this.ePtr, eLen);
  }

  encloseBox(outLo: f64*, outHi: f64*): void {
    let n = this.dim;
    let p = this.numFactors;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        outLo[i] = this.cPtr[i];
        outHi[i] = this.cPtr[i];
        i += 1;
      }
      let col: i32 = 0;
      while (col < this.numDep) {
        let allEven = true;
        let eOff = col * p;
        let f: i32 = 0;
        while (f < p) {
          if ((this.ePtr[eOff + f] & 1) == 1) {
            allEven = false;
            break;
          }
          f += 1;
        }
        let gOff = col * n;
        if (allEven) {
          i = 0;
          while (i < n) {
            let v = this.gPtr[gOff + i];
            if (v >= 0.0) outHi[i] = nextUp(outHi[i] + v);
            else outLo[i] = nextDown(outLo[i] + v);
            i += 1;
          }
        } else {
          i = 0;
          while (i < n) {
            let av = rpAbs(this.gPtr[gOff + i]);
            outLo[i] = nextDown(outLo[i] - av);
            outHi[i] = nextUp(outHi[i] + av);
            i += 1;
          }
        }
        col += 1;
      }
      col = 0;
      while (col < this.numIndep) {
        let giOff = col * n;
        i = 0;
        while (i < n) {
          let av = rpAbs(this.giPtr[giOff + i]);
          outLo[i] = nextDown(outLo[i] - av);
          outHi[i] = nextUp(outHi[i] + av);
          i += 1;
        }
        col += 1;
      }
    }
  }

  supportFunction(dir: f64*): f64 {
    let n = this.dim;
    let p = this.numFactors;
    let acc: f64 = 0.0;
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        acc = acc + dir[i] * this.cPtr[i];
        i += 1;
      }
      let col: i32 = 0;
      while (col < this.numDep) {
        let proj: f64 = 0.0;
        i = 0;
        while (i < n) {
          proj = proj + dir[i] * this.gPtr[col * n + i];
          i += 1;
        }
        let allEven = true;
        let f: i32 = 0;
        while (f < p) {
          if ((this.ePtr[col * p + f] & 1) == 1) {
            allEven = false;
            break;
          }
          f += 1;
        }
        if (allEven) {
          if (proj > 0.0) acc = nextUp(acc + proj);
        } else {
          acc = nextUp(acc + rpAbs(proj));
        }
        col += 1;
      }
      col = 0;
      while (col < this.numIndep) {
        let proj: f64 = 0.0;
        i = 0;
        while (i < n) {
          proj = proj + dir[i] * this.giPtr[col * n + i];
          i += 1;
        }
        acc = nextUp(acc + rpAbs(proj));
        col += 1;
      }
    }
    return acc;
  }

  linearMap(outDim: i32, mat: f64*, offset: f64*): PolyZonotope {
    let n = this.dim;
    let m = outDim if outDim > 0 else 1;
    let res = new PolyZonotope(m, this.numFactors, this.numDep, this.numIndep);
    unsafe {
      let i: i32 = 0;
      while (i < m) {
        let s: f64 = offset[i] if (offset as usize) != (0 as usize) else 0.0;
        let j: i32 = 0;
        while (j < n) {
          s = s + mat[i * n + j] * this.cPtr[j];
          j += 1;
        }
        res.cPtr[i] = s;
        i += 1;
      }
      let col: i32 = 0;
      while (col < this.numDep) {
        i = 0;
        while (i < m) {
          let s: f64 = 0.0;
          let j: i32 = 0;
          while (j < n) {
            s = s + mat[i * n + j] * this.gPtr[col * n + j];
            j += 1;
          }
          res.gPtr[col * m + i] = s;
          i += 1;
        }
        let f: i32 = 0;
        while (f < this.numFactors) {
          res.ePtr[col * this.numFactors + f] = this.ePtr[col * this.numFactors + f];
          f += 1;
        }
        col += 1;
      }
      col = 0;
      while (col < this.numIndep) {
        i = 0;
        while (i < m) {
          let s: f64 = 0.0;
          let j: i32 = 0;
          while (j < n) {
            s = s + mat[i * n + j] * this.giPtr[col * n + j];
            j += 1;
          }
          res.giPtr[col * m + i] = s;
          i += 1;
        }
        col += 1;
      }
    }
    return res;
  }

  minkowskiSum(other: PolyZonotope): PolyZonotope {
    let n = this.dim;
    let p1 = this.numFactors;
    let p2 = other.numFactors;
    let pOut = p1 + p2;
    let res = new PolyZonotope(n, pOut, this.numDep + other.numDep, this.numIndep + other.numIndep);
    unsafe {
      let i: i32 = 0;
      while (i < n) {
        res.cPtr[i] = this.cPtr[i] + other.cPtr[i];
        i += 1;
      }
      let col: i32 = 0;
      while (col < this.numDep) {
        i = 0;
        while (i < n) { res.gPtr[col * n + i] = this.gPtr[col * n + i]; i += 1; }
        let f: i32 = 0;
        while (f < p1) { res.ePtr[col * pOut + f] = this.ePtr[col * p1 + f]; f += 1; }
        col += 1;
      }
      col = 0;
      while (col < other.numDep) {
        let dc = this.numDep + col;
        i = 0;
        while (i < n) { res.gPtr[dc * n + i] = other.gPtr[col * n + i]; i += 1; }
        let f: i32 = 0;
        while (f < p2) { res.ePtr[dc * pOut + p1 + f] = other.ePtr[col * p2 + f]; f += 1; }
        col += 1;
      }
      col = 0;
      while (col < this.numIndep) {
        i = 0;
        while (i < n) { res.giPtr[col * n + i] = this.giPtr[col * n + i]; i += 1; }
        col += 1;
      }
      col = 0;
      while (col < other.numIndep) {
        let dc = this.numIndep + col;
        i = 0;
        while (i < n) { res.giPtr[dc * n + i] = other.giPtr[col * n + i]; i += 1; }
        col += 1;
      }
    }
    return res;
  }
}

export function pzFromBox(dim: i32, lo: f64*, hi: f64*): PolyZonotope {
  let n = dim if dim > 0 else 1;
  let depCnt: i32 = 0;
  unsafe {
    let i: i32 = 0;
    while (i < n) {
      if (0.5 * (hi[i] - lo[i]) > 0.0) depCnt += 1;
      i += 1;
    }
  }
  let pz = new PolyZonotope(n, n, depCnt, 0);
  let col: i32 = 0;
  unsafe {
    let i: i32 = 0;
    while (i < n) {
      pz.cPtr[i] = 0.5 * (lo[i] + hi[i]);
      let rad = nextUp(0.5 * (hi[i] - lo[i]));
      if (rad > 0.0) {
        pz.gPtr[col * n + i] = rad;
        pz.ePtr[col * n + i] = 1;
        col += 1;
      }
      i += 1;
    }
  }
  return pz;
}
