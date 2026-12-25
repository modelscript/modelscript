// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for j-k -> k-j matrix-multiply loop interchange with runtime alias guard:
// tests disjoint i32 matrices across sizes 0, 1, 3, 8, 9, 17, 32, plus aliased c == a and c == b
// cases where the fallback scalar j-k loop must produce bit-exact identical output.
import { alloc } from "@modelscript/std/mem/arena";

function imatmul(a: i32*, b: i32*, c: i32*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let rowA = i * n;
      for (let j = 0; j < n; j += 1) {
        let sum = 0;
        for (let k = 0; k < n; k += 1) {
          sum = sum + a[rowA + k] * b[k * n + j];
        }
        c[rowA + j] = sum;
      }
    }
  }
}

function refMatmul(a: i32*, b: i32*, c: i32*, n: i32): void {
  unsafe {
    let i = 0;
    while (i < n) {
      let rowA = i * n;
      let j = 0;
      while (j < n) {
        let sum = 0;
        let k = 0;
        while (k < n) {
          sum = sum + a[rowA + k] * b[k * n + j];
          k += 1;
        }
        c[rowA + j] = sum;
        j += 1;
      }
      i += 1;
    }
  }
}

function fillMats(a: i32*, b: i32*, total: i32): void {
  unsafe {
    for (let i = 0; i < total; i += 1) {
      a[i] = ((i * 7 + 3) % 31) - 15;
      b[i] = ((i * 11 + 5) % 29) - 14;
    }
  }
}

function checkSize(n: i32, errBase: i32): i32 {
  let total = n * n;
  let cap = total if total > 0 else 1;
  unsafe {
    let a = alloc((cap as usize) * 4) as i32*;
    let b = alloc((cap as usize) * 4) as i32*;
    let c = alloc((cap as usize) * 4) as i32*;
    let r = alloc((cap as usize) * 4) as i32*;
    fillMats(a, b, total);
    for (let i = 0; i < total; i += 1) {
      c[i] = 999999;
      r[i] = -999999;
    }
    imatmul(a, b, c, n);
    refMatmul(a, b, r, n);
    for (let i = 0; i < total; i += 1) {
      if (c[i] != r[i]) return errBase + 1;
    }
  }
  return 0;
}

export function test_matmul_interchange_disjoint(): i32 {
  let rc = 0;
  rc = checkSize(0, 10); if (rc != 0) return rc;
  rc = checkSize(1, 20); if (rc != 0) return rc;
  rc = checkSize(3, 30); if (rc != 0) return rc;
  rc = checkSize(8, 40); if (rc != 0) return rc;
  rc = checkSize(9, 50); if (rc != 0) return rc;
  rc = checkSize(17, 60); if (rc != 0) return rc;
  rc = checkSize(32, 70); if (rc != 0) return rc;
  return 0;
}

export function test_matmul_interchange_aliased(): i32 {
  let n = 12;
  let total = n * n;
  unsafe {
    // Test c == a (in-place overwrite of left operand).
    let a1 = alloc((total as usize) * 4) as i32*;
    let b1 = alloc((total as usize) * 4) as i32*;
    let a2 = alloc((total as usize) * 4) as i32*;
    let b2 = alloc((total as usize) * 4) as i32*;
    fillMats(a1, b1, total);
    fillMats(a2, b2, total);
    imatmul(a1, b1, a1, n);
    refMatmul(a2, b2, a2, n);
    for (let i = 0; i < total; i += 1) {
      if (a1[i] != a2[i]) return 1;
    }

    // Test c == b (in-place overwrite of right operand).
    fillMats(a1, b1, total);
    fillMats(a2, b2, total);
    imatmul(a1, b1, b1, n);
    refMatmul(a2, b2, b2, n);
    for (let i = 0; i < total; i += 1) {
      if (b1[i] != b2[i]) return 2;
    }
  }
  return 0;
}
