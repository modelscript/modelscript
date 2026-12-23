// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for 2D 5-point Jacobi stencil (vectorizable) vs scalar reference
// AND 1D Gauss-Seidel in-place recurrence (must NOT be mis-vectorized!).
import { alloc } from "@modelscript/std/mem/arena";

function jacobi2d(src: f64*, dst: f64*, w: i32, h: i32): void {
  unsafe {
    for (let y = 1; y < h - 1; y += 1) {
      let row = y * w;
      for (let x = 1; x < w - 1; x += 1) {
        let idx = row + x;
        dst[idx] = 0.25 * (src[idx - w] + src[idx + w] + src[idx - 1] + src[idx + 1]);
      }
    }
  }
}

function jacobi2dRef(src: f64*, dst: f64*, w: i32, h: i32): void {
  unsafe {
    let y = 1;
    while (y < h - 1) {
      let x = 1;
      while (x < w - 1) {
        let idx = y * w + x;
        let up = src[(y - 1) * w + x];
        let dn = src[(y + 1) * w + x];
        let lf = src[y * w + (x - 1)];
        let rt = src[y * w + (x + 1)];
        dst[idx] = 0.25 * (up + dn + lf + rt);
        x += 1;
      }
      y += 1;
    }
  }
}

function gaussSeidel1d(a: i32*, n: i32): void {
  unsafe {
    for (let i = 1; i < n; i += 1) {
      a[i] = a[i - 1] + 1;
    }
  }
}

export function test_stencil_2d_jacobi(): i32 {
  let w = 19; // Odd width exercises scalar epilogue tail handling
  let h = 13;
  let total = w * h;
  unsafe {
    let src = alloc((total as usize) * 8) as f64*;
    let dst = alloc((total as usize) * 8) as f64*;
    let refDst = alloc((total as usize) * 8) as f64*;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let v = ((y * 7 + x * 3) % 17) as f64;
        src[y * w + x] = v;
        dst[y * w + x] = -999.0;
        refDst[y * w + x] = -999.0;
      }
    }
    jacobi2d(src, dst, w, h);
    jacobi2dRef(src, refDst, w, h);
    for (let i = 0; i < total; i += 1) {
      let diff = dst[i] - refDst[i];
      if (diff < 0.0) diff = -diff;
      if (diff > 1e-12) return i + 1;
    }
  }
  return 0;
}

export function test_gauss_seidel_1d_dependence(): i32 {
  let n = 65;
  unsafe {
    let a = alloc((n as usize) * 4) as i32*;
    a[0] = 100;
    for (let i = 1; i < n; i += 1) {
      a[i] = -777;
    }
    gaussSeidel1d(a, n);
    for (let i = 0; i < n; i += 1) {
      if (a[i] != 100 + i) return i + 1;
    }
  }
  return 0;
}
