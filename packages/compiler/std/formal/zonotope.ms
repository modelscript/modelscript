// SPDX-License-Identifier: AGPL-3.0-or-later
// Zonotope Reachability & Flowpipe Propagation for Hybrid DAEs.

import { stdAlloc } from "../alloc/arena";
import { fabs } from "../math/elementary";

export struct Zonotope {
  n: i32;
  m: i32;
  cPtr: ptr<f64>; // n center coordinates
  gPtr: ptr<f64>; // n * m generator matrix (row i, col j at i*m + j)

  fn create(n: i32, m: i32): ptr<Zonotope> {
    return zonoNew(n, m) as ptr<Zonotope>;
  }

  fn dim(self: ptr<Zonotope>): i32 {
    return (self as usize) != (0 as usize) ? self.n : 0;
  }

  fn numGenerators(self: ptr<Zonotope>): i32 {
    return (self as usize) != (0 as usize) ? self.m : 0;
  }

  fn center(self: ptr<Zonotope>, i: i32): f64 {
    if ((self as usize) == (0 as usize) || i < 0 || i >= self.n) return 0.0;
    return self.cPtr[i];
  }

  fn setCenter(self: ptr<Zonotope>, i: i32, val: f64): void {
    if ((self as usize) == (0 as usize) || i < 0 || i >= self.n) return;
    self.cPtr[i] = val;
  }

  fn generator(self: ptr<Zonotope>, i: i32, j: i32): f64 {
    if ((self as usize) == (0 as usize) || i < 0 || i >= self.n || j < 0 || j >= self.m) return 0.0;
    return self.gPtr[i * self.m + j];
  }

  fn setGenerator(self: ptr<Zonotope>, i: i32, j: i32, val: f64): void {
    if ((self as usize) == (0 as usize) || i < 0 || i >= self.n || j < 0 || j >= self.m) return;
    self.gPtr[i * self.m + j] = val;
  }

  fn boxBounds(self: ptr<Zonotope>, outLo: ptr<f64>, outHi: ptr<f64>): void {
    zonoBoxBounds(self as usize, outLo, outHi);
  }

  fn affineMap(self: ptr<Zonotope>, aMat: ptr<f64>, bVec: ptr<f64>, out: ptr<Zonotope>): void {
    zonoAffineMap(self as usize, aMat, bVec, out as usize);
  }
}

export fn zonoNew(n: i32, m: i32): usize {
  let zp: usize = stdAlloc(sizeof(Zonotope));
  let z: Zonotope = changetype<Zonotope>(zp);
  z.n = n;
  z.m = m;
  z.cPtr = stdAlloc((n > 0 ? n : 1) * 8) as ptr<f64>;
  z.gPtr = stdAlloc((n * m > 0 ? n * m : 1) * 8) as ptr<f64>;
  return zp;
}

export fn zonoBoxBounds(zp: usize, outLo: ptr<f64>, outHi: ptr<f64>): void {
  let z: Zonotope = changetype<Zonotope>(zp);
  for (let i: i32 = 0; i < z.n; i += 1) {
    let rad: f64 = 0.0;
    for (let j: i32 = 0; j < z.m; j += 1) rad += fabs(z.gPtr[i * z.m + j]);
    let ci: f64 = z.cPtr[i];
    outLo[i] = ci - rad;
    outHi[i] = ci + rad;
  }
}

// Computes Z_out = A * Z + b (n x n matrix A, n vector b).
export fn zonoAffineMap(zp: usize, aMat: ptr<f64>, bVec: ptr<f64>, zOutPtr: usize): void {
  let z: Zonotope = changetype<Zonotope>(zp);
  let zo: Zonotope = changetype<Zonotope>(zOutPtr);
  let n: i32 = z.n;
  let m: i32 = z.m;
  for (let i: i32 = 0; i < n; i += 1) {
    let cs: f64 = bVec != (0 as ptr<f64>) ? bVec[i] : 0.0;
    for (let k: i32 = 0; k < n; k += 1) cs += aMat[i * n + k] * z.cPtr[k];
    zo.cPtr[i] = cs;
    for (let j: i32 = 0; j < m; j += 1) {
      let gs: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) gs += aMat[i * n + k] * z.gPtr[k * m + j];
      zo.gPtr[i * m + j] = gs;
    }
  }
}
