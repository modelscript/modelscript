// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

function dotProduct(n: usize, @noalias x: readonly f32*, @noalias y: readonly f32*): f32 {
  let sum: f32 = 0.0;
  unsafe {
    for (let i: usize = 0; i < n; i += 1) {
      sum += x[i] * y[i];
    }
  }
  return sum;
}

function readFirst(@noalias p: readonly i32*): i32 {
  unsafe { return p[0]; }
}

export function test_readonly_noalias_ptrs(): i32 {
  arenaInit(4);
  unsafe {
    let a = alloc(16) as f32*;
    let b = alloc(16) as f32*;
    a[0] = 2.0; a[1] = 3.0; a[2] = 4.0; a[3] = 5.0;
    b[0] = 1.0; b[1] = 2.0; b[2] = 3.0; b[3] = 4.0;
    // Implicit T* -> readonly T*
    let d = dotProduct(4, a, b);
    if (d != 40.0) return 1;

    let iv = alloc(8) as i32*;
    iv[0] = 99;
    let roIv: readonly i32* = iv;
    if (readFirst(roIv) != 99) return 2;
  }
  return 0;
}
