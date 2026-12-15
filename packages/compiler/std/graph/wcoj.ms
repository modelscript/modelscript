// SPDX-License-Identifier: AGPL-3.0-or-later
// Worst-Case Optimal Join (WCOJ / Leapfrog Triejoin) for Binary Graph Relations.
import { stdAlloc } from "../alloc/arena";

export struct WcojRel {
  aPtr: usize;
  bPtr: usize;
  count: i32;
  cap: i32;
}

export function wcojNewRel(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 128;
  let rp: usize = stdAlloc(sizeof(WcojRel));
  let r: WcojRel = changetype<WcojRel>(rp);
  r.cap = c;
  r.count = 0;
  r.aPtr = stdAlloc(c * 4);
  r.bPtr = stdAlloc(c * 4);
  return rp;
}

export function wcojAddTuple(relPtr: usize, a: i32, b: i32): bool {
  if (relPtr == 0) return false;
  let r: WcojRel = changetype<WcojRel>(relPtr);
  if (r.count >= r.cap) {
    let newCap: i32 = r.cap * 2;
    let na: usize = stdAlloc(newCap * 4);
    let nb: usize = stdAlloc(newCap * 4);
    let oa: ptr<i32> = r.aPtr as ptr<i32>;
    let ob: ptr<i32> = r.bPtr as ptr<i32>;
    let pa: ptr<i32> = na as ptr<i32>;
    let pb: ptr<i32> = nb as ptr<i32>;
    for (let i: i32 = 0; i < r.count; i++) {
      pa[i] = oa[i];
      pb[i] = ob[i];
    }
    r.aPtr = na;
    r.bPtr = nb;
    r.cap = newCap;
  }
  let pa: ptr<i32> = r.aPtr as ptr<i32>;
  let pb: ptr<i32> = r.bPtr as ptr<i32>;
  pa[r.count] = a;
  pb[r.count] = b;
  r.count += 1;
  return true;
}

// Sort tuples lexicographically by (a, b) and deduplicate identical pairs.
export function wcojSort(relPtr: usize): void {
  if (relPtr == 0) return;
  let r: WcojRel = changetype<WcojRel>(relPtr);
  let n: i32 = r.count;
  if (n <= 1) return;
  let pa: ptr<i32> = r.aPtr as ptr<i32>;
  let pb: ptr<i32> = r.bPtr as ptr<i32>;

  for (let i: i32 = 1; i < n; i++) {
    let ka: i32 = pa[i];
    let kb: i32 = pb[i];
    let j: i32 = i - 1;
    while (j >= 0 && (pa[j] > ka || (pa[j] == ka && pb[j] > kb))) {
      pa[j + 1] = pa[j];
      pb[j + 1] = pb[j];
      j -= 1;
    }
    pa[j + 1] = ka;
    pb[j + 1] = kb;
  }

  let w: i32 = 1;
  for (let i: i32 = 1; i < n; i++) {
    if (pa[i] != pa[w - 1] || pb[i] != pb[w - 1]) {
      pa[w] = pa[i];
      pb[w] = pb[i];
      w += 1;
    }
  }
  r.count = w;
}

function lbIdx(arr: ptr<i32>, lo: i32, hi: i32, target: i32): i32 {
  let l: i32 = lo;
  let h: i32 = hi;
  while (l < h) {
    let mid: i32 = l + ((h - l) >> 1);
    if (arr[mid] < target) l = mid + 1;
    else h = mid;
  }
  return l;
}

// Leapfrog Triejoin over triangle query R1(a, b) /\ R2(b, c) /\ R3(a, c).
// Writes matching (a, b, c) triples into outA/outB/outC and returns match count.
export function wcojJoinTriangles(
  r1Ptr: usize,
  r2Ptr: usize,
  r3Ptr: usize,
  outA: ptr<i32>,
  outB: ptr<i32>,
  outC: ptr<i32>,
  maxOut: i32
): i32 {
  if (r1Ptr == 0 || r2Ptr == 0 || r3Ptr == 0 || maxOut <= 0) return 0;
  wcojSort(r1Ptr);
  wcojSort(r2Ptr);
  wcojSort(r3Ptr);

  let r1: WcojRel = changetype<WcojRel>(r1Ptr);
  let r2: WcojRel = changetype<WcojRel>(r2Ptr);
  let r3: WcojRel = changetype<WcojRel>(r3Ptr);
  let a1p: ptr<i32> = r1.aPtr as ptr<i32>;
  let b1p: ptr<i32> = r1.bPtr as ptr<i32>;
  let a2p: ptr<i32> = r2.aPtr as ptr<i32>;
  let b2p: ptr<i32> = r2.bPtr as ptr<i32>;
  let a3p: ptr<i32> = r3.aPtr as ptr<i32>;
  let b3p: ptr<i32> = r3.bPtr as ptr<i32>;

  let matches: i32 = 0;
  let i1: i32 = 0;
  let i3: i32 = 0;

  while (i1 < r1.count && i3 < r3.count && matches < maxOut) {
    let va1: i32 = a1p[i1];
    let va3: i32 = a3p[i3];
    if (va1 < va3) {
      i1 = lbIdx(a1p, i1, r1.count, va3);
      continue;
    }
    if (va3 < va1) {
      i3 = lbIdx(a3p, i3, r3.count, va1);
      continue;
    }

    let a: i32 = va1;
    let end1: i32 = lbIdx(a1p, i1, r1.count, a + 1);
    let end3: i32 = lbIdx(a3p, i3, r3.count, a + 1);

    let j1: i32 = i1;
    let j2: i32 = 0;
    while (j1 < end1 && j2 < r2.count && matches < maxOut) {
      let vb1: i32 = b1p[j1];
      let vb2: i32 = a2p[j2];
      if (vb1 < vb2) {
        j1 = lbIdx(b1p, j1, end1, vb2);
        continue;
      }
      if (vb2 < vb1) {
        j2 = lbIdx(a2p, j2, r2.count, vb1);
        continue;
      }

      let b: i32 = vb1;
      let end2: i32 = lbIdx(a2p, j2, r2.count, b + 1);

      let k2: i32 = j2;
      let k3: i32 = i3;
      while (k2 < end2 && k3 < end3 && matches < maxOut) {
        let vc2: i32 = b2p[k2];
        let vc3: i32 = b3p[k3];
        if (vc2 < vc3) {
          k2 = lbIdx(b2p, k2, end2, vc3);
          continue;
        }
        if (vc3 < vc2) {
          k3 = lbIdx(b3p, k3, end3, vc2);
          continue;
        }
        outA[matches] = a;
        outB[matches] = b;
        outC[matches] = vc2;
        matches += 1;
        k2 += 1;
        k3 += 1;
      }

      j1 = lbIdx(b1p, j1, end1, b + 1);
      j2 = end2;
    }

    i1 = end1;
    i3 = end3;
  }

  return matches;
}
