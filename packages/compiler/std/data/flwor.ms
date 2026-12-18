// SPDX-License-Identifier: AGPL-3.0-or-later
// FLWOR (For-Let-Where-OrderBy-GroupBy-Return) + Commutative Monoid Reduction Engine
// Unifies AMPL set-indexed sums/constraints, SPARQL/JSONiq queries, Fortran WHERE/SUM, & DAEModel sums.
import { stdAlloc } from "../alloc/arena";
import { daeExprAdd, daeExprConst, daeExprMul, daeExprVar } from "../dae/dae-model";

export const FLWOR_SUM: i32 = 1;
export const FLWOR_PROD: i32 = 2;
export const FLWOR_MIN: i32 = 3;
export const FLWOR_MAX: i32 = 4;
export const FLWOR_COUNT: i32 = 5;

export struct FlworTuple {
  k1: i32;
  k2: i32;
  val: f64;
}

export struct FlworGroupTable {
  cap: i32;
  keysPtr: usize;
  valsPtr: usize;
  countsPtr: usize;
  usedPtr: usize;
}

export function flworMonoidInit(op: i32): f64 {
  if (op == FLWOR_SUM || op == FLWOR_COUNT) return 0.0;
  if (op == FLWOR_PROD) return 1.0;
  if (op == FLWOR_MIN) return 1e300;
  if (op == FLWOR_MAX) return -1e300;
  return 0.0;
}

export function flworMonoidStep(op: i32, acc: f64, v: f64): f64 {
  if (op == FLWOR_SUM) return acc + v;
  if (op == FLWOR_PROD) return acc * v;
  if (op == FLWOR_MIN) return v if v < acc else acc;
  if (op == FLWOR_MAX) return v if v > acc else acc;
  if (op == FLWOR_COUNT) return acc + 1.0;
  return acc;
}

// Dense range FLWOR reduction: `for i in lo..hi where mask[i] != 0 return reduce(op, vals[i])`
export function flworReduceDense(op: i32, lo: i32, hi: i32, vals: ptr<f64>, mask: ptr<i32>): f64 {
  let acc: f64 = flworMonoidInit(op);
  for (let i: i32 = lo; i < hi; i++) {
    if (mask != (0 as ptr<i32>) && mask[i] == 0) continue;
    acc = flworMonoidStep(op, acc, vals[i]);
  }
  return acc;
}

// Sparse join FLWOR reduction (AMPL/PSS/E bus-edge join):
// `for a in A, b in B where a.k2 == b.k1 return reduce(op, a.val * b.val)`
export function flworSparseJoinReduce(
  op: i32,
  aPtr: usize,
  aCount: i32,
  bPtr: usize,
  bCount: i32
): f64 {
  let acc: f64 = flworMonoidInit(op);
  for (let i: i32 = 0; i < aCount; i++) {
    let ta: FlworTuple = ((aPtr + ((i * sizeof(FlworTuple)) as usize)) as FlworTuple);
    for (let j: i32 = 0; j < bCount; j++) {
      let tb: FlworTuple = ((bPtr + ((j * sizeof(FlworTuple)) as usize)) as FlworTuple);
      if (ta.k2 == tb.k1) {
        acc = flworMonoidStep(op, acc, ta.val * tb.val);
      }
    }
  }
  return acc;
}

// Linear-memory open-addressing Group-By table for FLWOR `group by key return reduce(op, val)`
export function flworGroupNew(capPow2: i32): usize {
  let cap: i32 = capPow2 if capPow2 > 16 else 64;
  let gp: usize = stdAlloc(sizeof(FlworGroupTable));
  let g: FlworGroupTable = (gp as FlworGroupTable);
  g.cap = cap;
  g.keysPtr = stdAlloc(cap * 4);
  g.valsPtr = stdAlloc(cap * 8);
  g.countsPtr = stdAlloc(cap * 4);
  g.usedPtr = stdAlloc(cap * 4);
  for (let i: i32 = 0; i < cap; i++) {
    store<i32>(g.usedPtr + ((i * 4) as usize), 0);
  }
  return gp;
}

export function flworGroupAdd(gPtr: usize, op: i32, key: i32, val: f64): void {
  if (gPtr == 0) return;
  let g: FlworGroupTable = (gPtr as FlworGroupTable);
  let mask: i32 = g.cap - 1;
  let slot: i32 = ((key * 2654435761) & 0x7fffffff) & mask;
  let keys: ptr<i32> = g.keysPtr as ptr<i32>;
  let vals: ptr<f64> = g.valsPtr as ptr<f64>;
  let cnts: ptr<i32> = g.countsPtr as ptr<i32>;
  let used: ptr<i32> = g.usedPtr as ptr<i32>;

  for (let guard: i32 = 0; guard < g.cap; guard++) {
    if (used[slot] == 0) {
      used[slot] = 1;
      keys[slot] = key;
      vals[slot] = flworMonoidStep(op, flworMonoidInit(op), val);
      cnts[slot] = 1;
      return;
    }
    if (keys[slot] == key) {
      vals[slot] = flworMonoidStep(op, vals[slot], val);
      cnts[slot] += 1;
      return;
    }
    slot = (slot + 1) & mask;
  }
}

export function flworGroupGet(gPtr: usize, key: i32, fallback: f64): f64 {
  if (gPtr == 0) return fallback;
  let g: FlworGroupTable = (gPtr as FlworGroupTable);
  let mask: i32 = g.cap - 1;
  let slot: i32 = ((key * 2654435761) & 0x7fffffff) & mask;
  let keys: ptr<i32> = g.keysPtr as ptr<i32>;
  let vals: ptr<f64> = g.valsPtr as ptr<f64>;
  let used: ptr<i32> = g.usedPtr as ptr<i32>;

  for (let guard: i32 = 0; guard < g.cap; guard++) {
    if (used[slot] == 0) return fallback;
    if (keys[slot] == key) return vals[slot];
    slot = (slot + 1) & mask;
  }
  return fallback;
}

// Symbolic DAEModel FLWOR Sum Reduction:
// Builds `sum_{i in 0..count where mask[i] != 0} coefs[i] * varIds[i]` directly in DAEModel!
export function flworBuildDaeWeightedSum(
  daePtr: usize,
  count: i32,
  varIds: ptr<i32>,
  coefs: ptr<f64>,
  mask: ptr<i32>
): i32 {
  if (daePtr == 0 || count <= 0) return daeExprConst(daePtr, 0.0);
  let accExpr: i32 = -1;
  for (let i: i32 = 0; i < count; i++) {
    if (mask != (0 as ptr<i32>) && mask[i] == 0) continue;
    let term: i32 = daeExprVar(daePtr, varIds[i]);
    if (coefs != (0 as ptr<f64>)) {
      term = daeExprMul(daePtr, daeExprConst(daePtr, coefs[i]), term);
    }
    accExpr = term if accExpr < 0 else daeExprAdd(daePtr, accExpr, term);
  }
  return daeExprConst(daePtr, 0.0) if accExpr < 0 else accExpr;
}
