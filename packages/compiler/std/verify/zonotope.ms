// SPDX-License-Identifier: AGPL-3.0-or-later
// Zonotope Reachability & Flowpipe Propagation for Hybrid DAEs.

import { stdAlloc } from "../alloc/arena";
import { fabs } from "../math/elementary";

export struct Zonotope {
  n: i32;
  m: i32;
  cPtr: ptr<f64>; // n center coordinates
  gPtr: ptr<f64>; // n * m generator matrix (row i, col j at i*m + j)

  create(n: i32, m: i32): ptr<Zonotope> {
    return zonoNew(n, m) as ptr<Zonotope>;
  }

  dim(): i32 {
    return this.n if (this as usize) != (0usize) else 0;
  }

  numGenerators(): i32 {
    return this.m if (this as usize) != (0usize) else 0;
  }

  center(i: i32): f64 {
    if ((this as usize) == (0usize) || i < 0 || i >= this.n) return 0.0;
    return this.cPtr[i];
  }

  setCenter(i: i32, val: f64): void {
    if ((this as usize) == (0usize) || i < 0 || i >= this.n) return;
    this.cPtr[i] = val;
  }

  generator(i: i32, j: i32): f64 {
    if ((this as usize) == (0usize) || i < 0 || i >= this.n || j < 0 || j >= this.m) return 0.0;
    return this.gPtr[i * this.m + j];
  }

  setGenerator(i: i32, j: i32, val: f64): void {
    if ((this as usize) == (0usize) || i < 0 || i >= this.n || j < 0 || j >= this.m) return;
    this.gPtr[i * this.m + j] = val;
  }

  boxBounds(outLo: ptr<f64>, outHi: ptr<f64>): void {
    zonoBoxBounds(this as usize, outLo, outHi);
  }

  affineMap(aMat: ptr<f64>, bVec: ptr<f64>, out: ptr<Zonotope>): void {
    zonoAffineMap(this as usize, aMat, bVec, out as usize);
  }
}

export function zonoNew(n: i32, m: i32): usize {
  let zp: usize = stdAlloc(sizeof(Zonotope));
  let z: Zonotope = (zp as Zonotope);
  z.n = n;
  z.m = m;
  z.cPtr = stdAlloc((n if n > 0 else 1) * 8) as ptr<f64>;
  z.gPtr = stdAlloc((n * m if n * m > 0 else 1) * 8) as ptr<f64>;
  return zp;
}

export function zonoBoxBounds(zp: usize, outLo: ptr<f64>, outHi: ptr<f64>): void {
  let z: Zonotope = (zp as Zonotope);
  for (let i: i32 = 0; i < z.n; i += 1) {
    let rad: f64 = 0.0;
    for (let j: i32 = 0; j < z.m; j += 1) rad += fabs(z.gPtr[i * z.m + j]);
    let ci: f64 = z.cPtr[i];
    outLo[i] = ci - rad;
    outHi[i] = ci + rad;
  }
}

// Computes Z_out = A * Z + b (n x n matrix A, n vector b).
export function zonoAffineMap(zp: usize, aMat: ptr<f64>, bVec: ptr<f64>, zOutPtr: usize): void {
  let z: Zonotope = (zp as Zonotope);
  let zo: Zonotope = (zOutPtr as Zonotope);
  let n: i32 = z.n;
  let m: i32 = z.m;
  for (let i: i32 = 0; i < n; i += 1) {
    let cs: f64 = bVec[i] if bVec != (0 as ptr<f64>) else 0.0;
    for (let k: i32 = 0; k < n; k += 1) cs += aMat[i * n + k] * z.cPtr[k];
    zo.cPtr[i] = cs;
    for (let j: i32 = 0; j < m; j += 1) {
      let gs: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) gs += aMat[i * n + k] * z.gPtr[k * m + j];
      zo.gPtr[i * m + j] = gs;
    }
  }
}
