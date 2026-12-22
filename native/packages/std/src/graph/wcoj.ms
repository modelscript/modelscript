// SPDX-License-Identifier: AGPL-3.0-or-later
// Worst-Case Optimal Join (WCOJ / Leapfrog Triejoin) for Binary Graph Relations.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export class WcojRel {
  aPtr: i32*;
  bPtr: i32*;
  count: i32;
  cap: i32;
}

export function wcojNewRel(cap: i32): WcojRel {
  let c: i32 = cap if cap > 0 else 128;
  let r = new WcojRel();
  r.cap = c;
  r.count = 0;
  unsafe {
    r.aPtr = alloc((c as usize) * 4usize) as i32*;
    r.bPtr = alloc((c as usize) * 4usize) as i32*;
  }
  return r;
}

export function wcojAddTuple(r: WcojRel, a: i32, b: i32): bool {
  unsafe {
    if (r.count >= r.cap) {
      let newCap: i32 = r.cap * 2;
      let pa = alloc((newCap as usize) * 4usize) as i32*;
      let pb = alloc((newCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < r.count; i += 1) {
        pa[i] = r.aPtr[i];
        pb[i] = r.bPtr[i];
      }
      r.aPtr = pa;
      r.bPtr = pb;
      r.cap = newCap;
    }
    r.aPtr[r.count] = a;
    r.bPtr[r.count] = b;
  }
  r.count += 1;
  return true;
}

// Sort tuples lexicographically by (a, b) and deduplicate identical pairs.
export function wcojSort(r: WcojRel): void {
  let n: i32 = r.count;
  if (n <= 1) return;
  unsafe {
    let pa: i32* = r.aPtr;
    let pb: i32* = r.bPtr;

    for (let i: i32 = 1; i < n; i += 1) {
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
    for (let i: i32 = 1; i < n; i += 1) {
      if (pa[i] != pa[w - 1] || pb[i] != pb[w - 1]) {
        pa[w] = pa[i];
        pb[w] = pb[i];
        w += 1;
      }
    }
    r.count = w;
  }
}

function wcojLbIdx(arr: i32*, lo: i32, hi: i32, target: i32): i32 {
  let l: i32 = lo;
  let h: i32 = hi;
  unsafe {
    while (l < h) {
      let mid: i32 = l + ((h - l) >> 1);
      if (arr[mid] < target) l = mid + 1;
      else h = mid;
    }
  }
  return l;
}

// Leapfrog Triejoin over triangle query R1(a, b) /\ R2(b, c) /\ R3(a, c).
// Writes matching (a, b, c) triples into outA/outB/outC and returns match count.
export function wcojJoinTriangles(
  r1: WcojRel,
  r2: WcojRel,
  r3: WcojRel,
  outA: i32*,
  outB: i32*,
  outC: i32*,
  maxOut: i32
): i32 {
  if (maxOut <= 0) return 0;
  wcojSort(r1);
  wcojSort(r2);
  wcojSort(r3);

  let matches: i32 = 0;
  unsafe {
    let a1p: i32* = r1.aPtr;
    let b1p: i32* = r1.bPtr;
    let a2p: i32* = r2.aPtr;
    let b2p: i32* = r2.bPtr;
    let a3p: i32* = r3.aPtr;
    let b3p: i32* = r3.bPtr;

    let i1: i32 = 0;
    let i3: i32 = 0;

    while (i1 < r1.count && i3 < r3.count && matches < maxOut) {
      let va1: i32 = a1p[i1];
      let va3: i32 = a3p[i3];
      if (va1 < va3) {
        i1 = wcojLbIdx(a1p, i1, r1.count, va3);
        continue;
      }
      if (va3 < va1) {
        i3 = wcojLbIdx(a3p, i3, r3.count, va1);
        continue;
      }

      let a: i32 = va1;
      let end1: i32 = wcojLbIdx(a1p, i1, r1.count, a + 1);
      let end3: i32 = wcojLbIdx(a3p, i3, r3.count, a + 1);

      let j1: i32 = i1;
      let j2: i32 = 0;
      while (j1 < end1 && j2 < r2.count && matches < maxOut) {
        let vb1: i32 = b1p[j1];
        let vb2: i32 = a2p[j2];
        if (vb1 < vb2) {
          j1 = wcojLbIdx(b1p, j1, end1, vb2);
          continue;
        }
        if (vb2 < vb1) {
          j2 = wcojLbIdx(a2p, j2, r2.count, vb1);
          continue;
        }

        let b: i32 = vb1;
        let end2: i32 = wcojLbIdx(a2p, j2, r2.count, b + 1);

        let k2: i32 = j2;
        let k3: i32 = i3;
        while (k2 < end2 && k3 < end3 && matches < maxOut) {
          let vc2: i32 = b2p[k2];
          let vc3: i32 = b3p[k3];
          if (vc2 < vc3) {
            k2 = wcojLbIdx(b2p, k2, end2, vc3);
            continue;
          }
          if (vc3 < vc2) {
            k3 = wcojLbIdx(b3p, k3, end3, vc2);
            continue;
          }
          outA[matches] = a;
          outB[matches] = b;
          outC[matches] = vc2;
          matches += 1;
          k2 += 1;
          k3 += 1;
        }

        j1 = wcojLbIdx(b1p, j1, end1, b + 1);
        j2 = end2;
      }

      i1 = end1;
      i3 = end3;
    }
  }

  return matches;
}
