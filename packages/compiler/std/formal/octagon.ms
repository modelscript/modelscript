// SPDX-License-Identifier: AGPL-3.0-or-later
// Octagon Abstract Domain (+/- x_i +/- x_j <= c) with Strong Closure.
import { stdAlloc } from "../alloc/arena";

export const OCT_INF: i32 = 1000000000;

export struct Octagon {
  numVars: i32;
  dim: i32;
  matPtr: usize;

  fn create(numVars: i32): ptr<Octagon> {
    return octNew(numVars) as ptr<Octagon>;
  }

  fn addConstraint(self: ptr<Octagon>, i: i32, j: i32, c: i32): void {
    octAddConstraint(self as usize, i, j, c);
  }

  fn addUpper(self: ptr<Octagon>, v: i32, c: i32): void {
    octAddUpper(self as usize, v, c);
  }

  fn addLower(self: ptr<Octagon>, v: i32, c: i32): void {
    octAddLower(self as usize, v, c);
  }

  fn addDiff(self: ptr<Octagon>, v: i32, u: i32, c: i32): void {
    octAddDiff(self as usize, v, u, c);
  }

  fn close(self: ptr<Octagon>): bool {
    return octClose(self as usize);
  }

  fn get(self: ptr<Octagon>, i: i32, j: i32): i32 {
    return octGet(self as usize, i, j);
  }

  fn upperBound(self: ptr<Octagon>, v: i32): i32 {
    return octUpperBound(self as usize, v);
  }

  fn joinWith(self: ptr<Octagon>, other: ptr<Octagon>): ptr<Octagon> {
    return octJoin(self as usize, other as usize) as ptr<Octagon>;
  }

  fn widen(self: ptr<Octagon>, next: ptr<Octagon>): ptr<Octagon> {
    return octWiden(self as usize, next as usize) as ptr<Octagon>;
  }
}

export function octNew(numVars: i32): usize {
  let nv: i32 = numVars > 0 ? numVars : 1;
  let dim: i32 = nv * 2;
  let op: usize = stdAlloc(sizeof(Octagon));
  let o: Octagon = changetype<Octagon>(op);
  o.numVars = nv;
  o.dim = dim;
  o.matPtr = stdAlloc(dim * dim * 4);
  let m: ptr<i32> = o.matPtr as ptr<i32>;
  for (let i: i32 = 0; i < dim; i++) {
    for (let j: i32 = 0; j < dim; j++) {
      m[i * dim + j] = i == j ? 0 : OCT_INF;
    }
  }
  return op;
}

export function octAddConstraint(octPtr: usize, i: i32, j: i32, c: i32): void {
  if (octPtr == 0) return;
  let o: Octagon = changetype<Octagon>(octPtr);
  if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return;
  let m: ptr<i32> = o.matPtr as ptr<i32>;
  let idx1: i32 = i * o.dim + j;
  if (c < m[idx1]) m[idx1] = c;
  let bi: i32 = j ^ 1;
  let bj: i32 = i ^ 1;
  let idx2: i32 = bi * o.dim + bj;
  if (c < m[idx2]) m[idx2] = c;
}

// x_v <= c  =>  +x_v - (-x_v) <= 2*c
export function octAddUpper(octPtr: usize, v: i32, c: i32): void {
  octAddConstraint(octPtr, v * 2 + 1, v * 2, c * 2);
}

// x_v >= c  =>  -x_v - (+x_v) <= -2*c
export function octAddLower(octPtr: usize, v: i32, c: i32): void {
  octAddConstraint(octPtr, v * 2, v * 2 + 1, -2 * c);
}

// x_v - x_u <= c
export function octAddDiff(octPtr: usize, v: i32, u: i32, c: i32): void {
  octAddConstraint(octPtr, u * 2, v * 2, c);
}

function floorDiv2(val: i32): i32 {
  return val >= 0 ? (val / 2) : ((val - 1) / 2);
}

// Strong Floyd-Warshall + Mine tightening closure. Returns false if inconsistent.
export function octClose(octPtr: usize): bool {
  if (octPtr == 0) return false;
  let o: Octagon = changetype<Octagon>(octPtr);
  let dim: i32 = o.dim;
  let m: ptr<i32> = o.matPtr as ptr<i32>;
  let halfInf: i32 = OCT_INF / 2;

  for (let k: i32 = 0; k < dim; k++) {
    for (let i: i32 = 0; i < dim; i++) {
      let mik: i32 = m[i * dim + k];
      if (mik >= halfInf) continue;
      for (let j: i32 = 0; j < dim; j++) {
        let mkj: i32 = m[k * dim + j];
        if (mkj >= halfInf) continue;
        let cand: i32 = mik + mkj;
        let idx: i32 = i * dim + j;
        if (cand < m[idx]) m[idx] = cand;
      }
    }
  }

  for (let i: i32 = 0; i < dim; i++) {
    let bi: i32 = m[i * dim + (i ^ 1)];
    if (bi >= halfInf) continue;
    for (let j: i32 = 0; j < dim; j++) {
      let bj: i32 = m[(j ^ 1) * dim + j];
      if (bj >= halfInf) continue;
      let tightened: i32 = floorDiv2(bi + bj);
      let idx: i32 = i * dim + j;
      if (tightened < m[idx]) m[idx] = tightened;
    }
  }

  for (let i: i32 = 0; i < dim; i++) {
    if (m[i * dim + i] < 0) return false;
  }
  return true;
}

export function octGet(octPtr: usize, i: i32, j: i32): i32 {
  if (octPtr == 0) return OCT_INF;
  let o: Octagon = changetype<Octagon>(octPtr);
  if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return OCT_INF;
  let m: ptr<i32> = o.matPtr as ptr<i32>;
  return m[i * o.dim + j];
}

export function octUpperBound(octPtr: usize, v: i32): i32 {
  let raw: i32 = octGet(octPtr, v * 2 + 1, v * 2);
  if (raw >= OCT_INF / 2) return OCT_INF;
  return floorDiv2(raw);
}

export function octJoin(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0) return bPtr;
  if (bPtr == 0) return aPtr;
  let a: Octagon = changetype<Octagon>(aPtr);
  let b: Octagon = changetype<Octagon>(bPtr);
  let nv: i32 = a.numVars > b.numVars ? a.numVars : b.numVars;
  let resPtr: usize = octNew(nv);
  let res: Octagon = changetype<Octagon>(resPtr);
  let rDim: i32 = res.dim;
  let rm: ptr<i32> = res.matPtr as ptr<i32>;
  let am: ptr<i32> = a.matPtr as ptr<i32>;
  let bm: ptr<i32> = b.matPtr as ptr<i32>;
  for (let i: i32 = 0; i < rDim; i++) {
    for (let j: i32 = 0; j < rDim; j++) {
      let va: i32 = (i < a.dim && j < a.dim) ? am[i * a.dim + j] : (i == j ? 0 : OCT_INF);
      let vb: i32 = (i < b.dim && j < b.dim) ? bm[i * b.dim + j] : (i == j ? 0 : OCT_INF);
      let mx: i32 = va > vb ? va : vb;
      if (mx >= OCT_INF / 2) mx = OCT_INF;
      rm[i * rDim + j] = i == j ? 0 : mx;
    }
  }
  return resPtr;
}

export function octWiden(prevPtr: usize, nextPtr: usize): usize {
  if (prevPtr == 0) return nextPtr;
  if (nextPtr == 0) return prevPtr;
  let a: Octagon = changetype<Octagon>(prevPtr);
  let b: Octagon = changetype<Octagon>(nextPtr);
  let nv: i32 = a.numVars > b.numVars ? a.numVars : b.numVars;
  let resPtr: usize = octNew(nv);
  let res: Octagon = changetype<Octagon>(resPtr);
  let rDim: i32 = res.dim;
  let rm: ptr<i32> = res.matPtr as ptr<i32>;
  let am: ptr<i32> = a.matPtr as ptr<i32>;
  let bm: ptr<i32> = b.matPtr as ptr<i32>;
  for (let i: i32 = 0; i < rDim; i++) {
    for (let j: i32 = 0; j < rDim; j++) {
      let va: i32 = (i < a.dim && j < a.dim) ? am[i * a.dim + j] : (i == j ? 0 : OCT_INF);
      let vb: i32 = (i < b.dim && j < b.dim) ? bm[i * b.dim + j] : (i == j ? 0 : OCT_INF);
      let w: i32 = vb <= va ? va : OCT_INF;
      rm[i * rDim + j] = i == j ? 0 : w;
    }
  }
  return resPtr;
}
