// SPDX-License-Identifier: AGPL-3.0-or-later
// Worst-Case Optimal Join (WCOJ / Leapfrog Triejoin) over Sorted Linear-Memory Relations
// Ported from packages/dsl/src/codegen/rewriting/compile_wcoj.ts
import { alloc } from "../stage0/arena";

export struct WcojRelation {
  arity: i32;
  count: i32;
  cap: i32;
  sorted: i32;
  dataPtr: ptr<i32>; // stride = 3 i32s per tuple (k0, k1, k2)
}

export const WCOJ_TUPLE_STRIDE: i32 = 3;

export function wcojRelNew(arity: i32, initCap: i32): usize {
  let a: i32 = arity < 1 ? 1 : (arity > 3 ? 3 : arity);
  let cap: i32 = initCap > 16 ? initCap : 64;
  let ptr: usize = alloc(sizeof(WcojRelation));
  let r: WcojRelation = changetype<WcojRelation>(ptr);
  r.arity = a;
  r.count = 0;
  r.cap = cap;
  r.sorted = 1;
  r.dataPtr = alloc(cap * WCOJ_TUPLE_STRIDE * 4) as ptr<i32>;
  return ptr;
}

export function wcojRelAddTuple(relPtr: usize, k0: i32, k1: i32, k2: i32): i32 {
  if (relPtr == 0) return -1;
  let r: WcojRelation = changetype<WcojRelation>(relPtr);
  if (r.count >= r.cap) {
    let newCap: i32 = r.cap * 2;
    let newBuf: ptr<i32> = alloc(newCap * WCOJ_TUPLE_STRIDE * 4) as ptr<i32>;
    let words: i32 = r.count * WCOJ_TUPLE_STRIDE;
    for (let i: i32 = 0; i < words; i++) {
      newBuf[i] = r.dataPtr[i];
    }
    r.dataPtr = newBuf;
    r.cap = newCap;
  }
  let idx: i32 = r.count;
  r.count += 1;
  let off: i32 = idx * WCOJ_TUPLE_STRIDE;
  r.dataPtr[off + 0] = k0;
  r.dataPtr[off + 1] = k1;
  r.dataPtr[off + 2] = k2;
  r.sorted = 0;
  return idx;
}

function wcojCmpTuple(data: ptr<i32>, i: i32, j: i32, arity: i32): i32 {
  let oi: i32 = i * WCOJ_TUPLE_STRIDE;
  let oj: i32 = j * WCOJ_TUPLE_STRIDE;
  if (data[oi] != data[oj]) return data[oi] < data[oj] ? -1 : 1;
  if (arity >= 2 && data[oi + 1] != data[oj + 1]) return data[oi + 1] < data[oj + 1] ? -1 : 1;
  if (arity >= 3 && data[oi + 2] != data[oj + 2]) return data[oi + 2] < data[oj + 2] ? -1 : 1;
  return 0;
}

function wcojSwapTuple(data: ptr<i32>, i: i32, j: i32): void {
  if (i == j) return;
  let oi: i32 = i * WCOJ_TUPLE_STRIDE;
  let oj: i32 = j * WCOJ_TUPLE_STRIDE;
  let t0: i32 = data[oi + 0];
  let t1: i32 = data[oi + 1];
  let t2: i32 = data[oi + 2];
  data[oi + 0] = data[oj + 0];
  data[oi + 1] = data[oj + 1];
  data[oi + 2] = data[oj + 2];
  data[oj + 0] = t0;
  data[oj + 1] = t1;
  data[oj + 2] = t2;
}

function wcojQuickSort(data: ptr<i32>, lo: i32, hi: i32, arity: i32): void {
  if (lo >= hi) return;
  let mid: i32 = lo + ((hi - lo) >> 1);
  wcojSwapTuple(data, mid, hi);
  let i: i32 = lo;
  for (let j: i32 = lo; j < hi; j++) {
    if (wcojCmpTuple(data, j, hi, arity) <= 0) {
      wcojSwapTuple(data, i, j);
      i += 1;
    }
  }
  wcojSwapTuple(data, i, hi);
  wcojQuickSort(data, lo, i - 1, arity);
  wcojQuickSort(data, i + 1, hi, arity);
}

export function wcojRelSort(relPtr: usize): void {
  if (relPtr == 0) return;
  let r: WcojRelation = changetype<WcojRelation>(relPtr);
  if (r.sorted != 0 || r.count <= 1) {
    r.sorted = 1;
    return;
  }
  wcojQuickSort(r.dataPtr, 0, r.count - 1, r.arity);
  r.sorted = 1;
}

// Binary search for first index >= lo in [lo, hi) with data[idx * 3 + col] >= targetKey
function wcojLowerBoundCol(data: ptr<i32>, lo: i32, hi: i32, col: i32, targetKey: i32): i32 {
  let l: i32 = lo;
  let h: i32 = hi;
  while (l < h) {
    let m: i32 = l + ((h - l) >> 1);
    if (data[m * WCOJ_TUPLE_STRIDE + col] < targetKey) {
      l = m + 1;
    } else {
      h = m;
    }
  }
  return l;
}

// Binary search for first index >= lo in [lo, hi) with data[idx * 3 + col] > targetKey
function wcojUpperBoundCol(data: ptr<i32>, lo: i32, hi: i32, col: i32, targetKey: i32): i32 {
  let l: i32 = lo;
  let h: i32 = hi;
  while (l < h) {
    let m: i32 = l + ((h - l) >> 1);
    if (data[m * WCOJ_TUPLE_STRIDE + col] <= targetKey) {
      l = m + 1;
    } else {
      h = m;
    }
  }
  return l;
}

export function wcojJoin2(relAPtr: usize, relBPtr: usize, outPtr: ptr<i32>, maxOut: i32): i32 {
  if (relAPtr == 0 || relBPtr == 0) return 0;
  wcojRelSort(relAPtr);
  wcojRelSort(relBPtr);
  let ra: WcojRelation = changetype<WcojRelation>(relAPtr);
  let rb: WcojRelation = changetype<WcojRelation>(relBPtr);
  if (ra.count == 0 || rb.count == 0) return 0;

  let ia: i32 = 0;
  let ib: i32 = 0;
  let matches: i32 = 0;

  while (ia < ra.count && ib < rb.count) {
    let ka: i32 = ra.dataPtr[ia * WCOJ_TUPLE_STRIDE];
    let kb: i32 = rb.dataPtr[ib * WCOJ_TUPLE_STRIDE];
    if (ka == kb) {
      let endA: i32 = wcojUpperBoundCol(ra.dataPtr, ia, ra.count, 0, ka);
      let endB: i32 = wcojUpperBoundCol(rb.dataPtr, ib, rb.count, 0, kb);
      if (ra.arity == 1 && rb.arity == 1) {
        if (outPtr != (0 as ptr<i32>) && matches < maxOut) {
          outPtr[matches] = ka;
        }
        matches += 1;
      } else {
        for (let pa: i32 = ia; pa < endA; pa++) {
          let va1: i32 = ra.dataPtr[pa * WCOJ_TUPLE_STRIDE + 1];
          for (let pb: i32 = ib; pb < endB; pb++) {
            let vb1: i32 = rb.dataPtr[pb * WCOJ_TUPLE_STRIDE + 1];
            if (outPtr != (0 as ptr<i32>) && matches < maxOut) {
              outPtr[matches * 3 + 0] = ka;
              outPtr[matches * 3 + 1] = va1;
              outPtr[matches * 3 + 2] = vb1;
            }
            matches += 1;
          }
        }
      }
      ia = endA;
      ib = endB;
    } else if (ka < kb) {
      ia = wcojLowerBoundCol(ra.dataPtr, ia + 1, ra.count, 0, kb);
    } else {
      ib = wcojLowerBoundCol(rb.dataPtr, ib + 1, rb.count, 0, ka);
    }
  }
  return matches;
}

// 3-way Leapfrog Triejoin for triangle query: R(a, b) /\ S(b, c) /\ T(a, c)
export function wcojJoin3(
  relABPtr: usize,
  relBCPtr: usize,
  relACPtr: usize,
  outPtr: ptr<i32>,
  maxOut: i32
): i32 {
  if (relABPtr == 0 || relBCPtr == 0 || relACPtr == 0) return 0;
  wcojRelSort(relABPtr);
  wcojRelSort(relBCPtr);
  wcojRelSort(relACPtr);

  let rab: WcojRelation = changetype<WcojRelation>(relABPtr);
  let rbc: WcojRelation = changetype<WcojRelation>(relBCPtr);
  let rac: WcojRelation = changetype<WcojRelation>(relACPtr);
  if (rab.count == 0 || rbc.count == 0 || rac.count == 0) return 0;

  let matches: i32 = 0;
  let iab: i32 = 0;
  let iac: i32 = 0;

  // Level 1: Leapfrog intersect 'a' across relAB and relAC
  while (iab < rab.count && iac < rac.count) {
    let a1: i32 = rab.dataPtr[iab * WCOJ_TUPLE_STRIDE];
    let a2: i32 = rac.dataPtr[iac * WCOJ_TUPLE_STRIDE];
    if (a1 < a2) {
      iab = wcojLowerBoundCol(rab.dataPtr, iab + 1, rab.count, 0, a2);
      continue;
    }
    if (a2 < a1) {
      iac = wcojLowerBoundCol(rac.dataPtr, iac + 1, rac.count, 0, a1);
      continue;
    }

    let a: i32 = a1;
    let abEnd: i32 = wcojUpperBoundCol(rab.dataPtr, iab, rab.count, 0, a);
    let acEnd: i32 = wcojUpperBoundCol(rac.dataPtr, iac, rac.count, 0, a);

    // Level 2: Leapfrog intersect 'b' across relAB[a] and relBC
    let pb: i32 = iab;
    let ibc: i32 = 0;
    while (pb < abEnd && ibc < rbc.count) {
      let b1: i32 = rab.dataPtr[pb * WCOJ_TUPLE_STRIDE + 1];
      let b2: i32 = rbc.dataPtr[ibc * WCOJ_TUPLE_STRIDE];
      if (b1 < b2) {
        pb = wcojLowerBoundCol(rab.dataPtr, pb + 1, abEnd, 1, b2);
        continue;
      }
      if (b2 < b1) {
        ibc = wcojLowerBoundCol(rbc.dataPtr, ibc + 1, rbc.count, 0, b1);
        continue;
      }

      let b: i32 = b1;
      let pbEnd: i32 = wcojUpperBoundCol(rab.dataPtr, pb, abEnd, 1, b);
      let bcEnd: i32 = wcojUpperBoundCol(rbc.dataPtr, ibc, rbc.count, 0, b);

      // Level 3: Leapfrog intersect 'c' across relBC[b] and relAC[a]
      let pc1: i32 = ibc;
      let pc2: i32 = iac;
      while (pc1 < bcEnd && pc2 < acEnd) {
        let c1: i32 = rbc.dataPtr[pc1 * WCOJ_TUPLE_STRIDE + 1];
        let c2: i32 = rac.dataPtr[pc2 * WCOJ_TUPLE_STRIDE + 1];
        if (c1 < c2) {
          pc1 = wcojLowerBoundCol(rbc.dataPtr, pc1 + 1, bcEnd, 1, c2);
        } else if (c2 < c1) {
          pc2 = wcojLowerBoundCol(rac.dataPtr, pc2 + 1, acEnd, 1, c1);
        } else {
          let c: i32 = c1;
          if (outPtr != (0 as ptr<i32>) && matches < maxOut) {
            outPtr[matches * 3 + 0] = a;
            outPtr[matches * 3 + 1] = b;
            outPtr[matches * 3 + 2] = c;
          }
          matches += 1;
          pc1 = wcojUpperBoundCol(rbc.dataPtr, pc1, bcEnd, 1, c);
          pc2 = wcojUpperBoundCol(rac.dataPtr, pc2, acEnd, 1, c);
        }
      }

      pb = pbEnd;
      ibc = bcEnd;
    }

    iab = abEnd;
    iac = acEnd;
  }

  return matches;
}

export function wcojPlanOrder(numVars: i32, degreesPtr: ptr<i32>, outOrderPtr: ptr<i32>): void {
  if (numVars <= 0 || degreesPtr == (0 as ptr<i32>) || outOrderPtr == (0 as ptr<i32>)) return;
  for (let i: i32 = 0; i < numVars; i++) outOrderPtr[i] = i;
  for (let i: i32 = 0; i < numVars; i++) {
    for (let j: i32 = i + 1; j < numVars; j++) {
      if (degreesPtr[outOrderPtr[j]] > degreesPtr[outOrderPtr[i]]) {
        let tmp: i32 = outOrderPtr[i];
        outOrderPtr[i] = outOrderPtr[j];
        outOrderPtr[j] = tmp;
      }
    }
  }
}
