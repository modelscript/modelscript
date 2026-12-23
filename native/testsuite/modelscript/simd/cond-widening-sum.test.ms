// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for conditional widening reduction (i32 array -> i64 accumulator)
// across negative, positive, INT_MIN, INT_MAX values and tail lengths 0, 1, 3, 4, 7, 17, 1025.
import { alloc } from "@modelscript/std/mem/arena";

function condWideningSumPos(arr: i32*, n: i32): i64 {
  let acc: i64 = 0 as i64;
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let v = arr[i];
      if (v > 0) {
        acc = acc + (v as i64);
      }
    }
  }
  return acc;
}

function condWideningSumThresh(arr: i32*, n: i32, thresh: i32): i64 {
  let acc: i64 = 0 as i64;
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let v = arr[i];
      if (v >= thresh) {
        acc = acc + (v as i64);
      }
    }
  }
  return acc;
}

function refCondSumPos(arr: i32*, n: i32): i64 {
  let acc: i64 = 0 as i64;
  unsafe {
    let i = 0;
    while (i < n) {
      let v = arr[i];
      acc = acc + ((v as i64) if v > 0 else (0 as i64));
      i += 1;
    }
  }
  return acc;
}

function refCondSumThresh(arr: i32*, n: i32, thresh: i32): i64 {
  let acc: i64 = 0 as i64;
  unsafe {
    let i = 0;
    while (i < n) {
      let v = arr[i];
      acc = acc + ((v as i64) if v >= thresh else (0 as i64));
      i += 1;
    }
  }
  return acc;
}

function checkLen(n: i32, baseErr: i32): i32 {
  let cap = n if n > 0 else 1;
  let minI32 = -2147483647 - 1;
  let maxI32 = 2147483647;
  unsafe {
    let arr = alloc((cap as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      let r = i % 7;
      if (r == 0) arr[i] = maxI32;
      else if (r == 1) arr[i] = minI32;
      else if (r == 2) arr[i] = -i * 13 - 1;
      else if (r == 3) arr[i] = i * 17 + 5;
      else if (r == 4) arr[i] = 0;
      else if (r == 5) arr[i] = -1;
      else arr[i] = 1000000;
    }
    let gotPos = condWideningSumPos(arr, n);
    let wantPos = refCondSumPos(arr, n);
    if (gotPos != wantPos) return baseErr + 1;

    let gotT1 = condWideningSumThresh(arr, n, -100);
    let wantT1 = refCondSumThresh(arr, n, -100);
    if (gotT1 != wantT1) return baseErr + 2;

    let gotT2 = condWideningSumThresh(arr, n, minI32);
    let wantT2 = refCondSumThresh(arr, n, minI32);
    if (gotT2 != wantT2) return baseErr + 3;

    let gotT3 = condWideningSumThresh(arr, n, maxI32);
    let wantT3 = refCondSumThresh(arr, n, maxI32);
    if (gotT3 != wantT3) return baseErr + 4;
  }
  return 0;
}

export function test_cond_widening_sum_lengths(): i32 {
  let rc = 0;
  rc = checkLen(0, 10); if (rc != 0) return rc;
  rc = checkLen(1, 20); if (rc != 0) return rc;
  rc = checkLen(3, 30); if (rc != 0) return rc;
  rc = checkLen(4, 40); if (rc != 0) return rc;
  rc = checkLen(7, 50); if (rc != 0) return rc;
  rc = checkLen(17, 60); if (rc != 0) return rc;
  rc = checkLen(1025, 70); if (rc != 0) return rc;
  return 0;
}
