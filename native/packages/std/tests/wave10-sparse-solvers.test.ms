// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 10A: CSR sparse matrices, COO builder, and zero-alloc Krylov iterative solvers (CG, BiCGSTAB).
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sin, sqrt } from "@modelscript/std/core/math";
import { dotF64 } from "@modelscript/std/math/stats";
import {
  CooBuilder,
  CsrMatrix,
  IterativeSolveResult,
  solveBiCgStab,
  solveCg,
  spmv,
} from "@modelscript/std/math/sparse";

@effects(no_alloc)
function runSpmvKernel(a: CsrMatrix, x: f64*, y: f64*): void {
  spmv(a, x, y);
}

@effects(no_alloc)
function runCgKernel(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  scratch: f64*,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  return solveCg(a, b, x, scratch, tol, maxIters);
}

@effects(no_alloc)
function runBiCgStabKernel(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  scratch: f64*,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  return solveBiCgStab(a, b, x, scratch, tol, maxIters);
}

export function test_coo_csr_and_spmv(): i32 {
  arenaInit(4);

  // Build a 4x4 matrix with out-of-order triplets and duplicates:
  //   [ 4.0   0.0   2.0   0.0 ]
  //   [ 1.0   5.0   0.0   0.0 ]
  //   [ 0.0  -3.0   6.0   1.0 ]
  //   [ 0.0   0.0   2.0   7.0 ]
  let b = new CooBuilder(4, 4);
  b.add(2, 3, 1.0);
  b.add(0, 2, 0.5);
  b.add(0, 0, 1.5);
  b.add(3, 3, 7.0);
  b.add(0, 2, 1.5); // duplicate (0, 2): 0.5 + 1.5 = 2.0
  b.add(1, 1, 5.0);
  b.add(0, 0, 2.5); // duplicate (0, 0): 1.5 + 2.5 = 4.0
  b.add(2, 1, -1.0);
  b.add(1, 0, 1.0);
  b.add(2, 2, 6.0);
  b.add(2, 1, -2.0); // duplicate (2, 1): -1.0 + -2.0 = -3.0
  b.add(3, 2, 2.0);

  let a = b.toCsr();
  if (a.rows != 4 || a.cols != 4 || a.nnz != 9 || !a.backingHeap) return 1;

  // Verify sorted column indices inside every row.
  for (let r: isize = 0; r < a.rows; r += 1) {
    unsafe {
      let start = a.rowPtr[r];
      let end = a.rowPtr[r + 1];
      for (let k: isize = start + 1; k < end; k += 1) {
        if (a.colIdx[k] <= a.colIdx[k - 1]) return 2;
      }
    }
  }

  // Verify CsrMatrix.get hits, structural zeros, and out-of-bounds queries.
  if (abs(a.get(0, 0) - 4.0) > 1e-14) return 3;
  if (abs(a.get(0, 2) - 2.0) > 1e-14) return 4;
  if (abs(a.get(1, 0) - 1.0) > 1e-14) return 5;
  if (abs(a.get(1, 1) - 5.0) > 1e-14) return 6;
  if (abs(a.get(2, 1) - (-3.0)) > 1e-14) return 7;
  if (abs(a.get(2, 2) - 6.0) > 1e-14) return 8;
  if (abs(a.get(2, 3) - 1.0) > 1e-14) return 9;
  if (abs(a.get(3, 2) - 2.0) > 1e-14) return 10;
  if (abs(a.get(3, 3) - 7.0) > 1e-14) return 11;
  if (a.get(0, 1) != 0.0 || a.get(0, 3) != 0.0 || a.get(3, 0) != 0.0) return 12;
  if (a.get(-1, 0) != 0.0 || a.get(4, 0) != 0.0 || a.get(0, -1) != 0.0 || a.get(0, 4) != 0.0) return 13;

  // Verify spmv allocates 0 arena bytes and matches exact values.
  unsafe {
    let x = alloc(4 * 8) as f64*;
    let y = alloc(4 * 8) as f64*;
    x[0] = 1.0;
    x[1] = 2.0;
    x[2] = -1.0;
    x[3] = 3.0;
    let m0 = arenaAllocatedBytes();
    runSpmvKernel(a, x, y);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 14;

    // Expected: [4*1 + 2*(-1), 1*1 + 5*2, -3*2 + 6*(-1) + 1*3, 2*(-1) + 7*3] = [2, 11, -9, 19]
    if (abs(y[0] - 2.0) > 1e-14) return 15;
    if (abs(y[1] - 11.0) > 1e-14) return 16;
    if (abs(y[2] - (-9.0)) > 1e-14) return 17;
    if (abs(y[3] - 19.0) > 1e-14) return 18;
  }

  // Wrap raw buffers via CsrMatrix.fromRaw (non-owning); freeing must leave owner buffers intact.
  let raw = CsrMatrix.fromRaw(a.rows, a.cols, a.nnz, a.rowPtr, a.colIdx, a.values);
  if (raw.backingHeap) return 19;
  raw.free();
  if (abs(a.get(2, 1) - (-3.0)) > 1e-14) return 20;

  // Heap cleanup on owner CSR matrix.
  a.free();

  // Large row (> 16 entries) to exercise heapsort branch in CooBuilder.toCsr.
  let wide = new CooBuilder(1, 24);
  for (let c: isize = 23; c >= 0; c -= 1) {
    wide.add(0, c, (c as f64) + 1.0);
  }
  wide.add(0, 5, 10.0); // duplicate: 6.0 + 10.0 = 16.0
  wide.add(0, 20, -1.0); // duplicate: 21.0 - 1.0 = 20.0
  let wideCsr = wide.toCsr();
  if (wideCsr.nnz != 24) return 22;
  for (let c: isize = 0; c < 24; c += 1) {
    unsafe { if (wideCsr.colIdx[c] != c) return 23; }
  }
  if (abs(wideCsr.get(0, 5) - 16.0) > 1e-14) return 24;
  if (abs(wideCsr.get(0, 20) - 20.0) > 1e-14) return 25;
  wideCsr.free();

  return 0;
}

export function test_cg_poisson_50x50_no_alloc(): i32 {
  arenaInit(4);
  let n: isize = 50;

  // 50x50 SPD 1D Poisson tridiagonal matrix: diag = 2, off-diags = -1.
  let builder = new CooBuilder(n, n);
  for (let i: isize = 0; i < n; i += 1) {
    if (i < n - 1) builder.add(i, i + 1, -1.0);
    builder.add(i, i, 2.0);
    if (i > 0) builder.add(i, i - 1, -1.0);
  }
  let a = builder.toCsr();
  if (a.nnz != 3 * n - 2) {
    a.free();
    return 1;
  }

  unsafe {
    let xExact = alloc((n as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let x = alloc((n as usize) * 8) as f64*;
    let ax = alloc((n as usize) * 8) as f64*;
    let scratch = alloc(((3 * n) as usize) * 8) as f64*;

    for (let i: isize = 0; i < n; i += 1) {
      let t = ((i + 1) as f64) / ((n + 1) as f64);
      xExact[i] = sin(3.141592653589793 * t) + 0.5 * t;
      x[i] = 0.0;
    }
    spmv(a, xExact, b);

    let m0 = arenaAllocatedBytes();
    let res = runCgKernel(a, b, x, scratch, 1e-12, 500);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) {
      a.free();
      return 99;
    }

    if (!res.converged) {
      a.free();
      return 2;
    }
    if (res.residualNorm >= 1e-10) {
      a.free();
      return 3;
    }
    if (res.iters <= 0 || res.iters > 500) {
      a.free();
      return 4;
    }

    // Verify true residual ||b - A*x||_2 and solution accuracy.
    spmv(a, x, ax);
    let resSq = 0.0;
    let maxErr = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let r = b[i] - ax[i];
      resSq += r * r;
      let err = abs(x[i] - xExact[i]);
      if (err > maxErr) maxErr = err;
    }
    if (sqrt(resSq) >= 1e-10) {
      a.free();
      return 5;
    }
    if (maxErr >= 1e-8) {
      a.free();
      return 6;
    }
  }

  a.free();
  return 0;
}

export function test_bicgstab_convdiff_40x40_no_alloc(): i32 {
  arenaInit(4);
  let n: isize = 40;

  // 40x40 non-symmetric convection-diffusion tridiagonal matrix:
  // diag = 4.0, sub = -1.5, super = -0.5.
  let builder = new CooBuilder(n, n);
  for (let i: isize = 0; i < n; i += 1) {
    if (i > 0) builder.add(i, i - 1, -1.5);
    if (i < n - 1) builder.add(i, i + 1, -0.5);
    builder.add(i, i, 4.0);
  }
  let a = builder.toCsr();
  if (a.nnz != 3 * n - 2) {
    a.free();
    return 1;
  }

  unsafe {
    let xExact = alloc((n as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let x = alloc((n as usize) * 8) as f64*;
    let ax = alloc((n as usize) * 8) as f64*;
    let scratch = alloc(((6 * n) as usize) * 8) as f64*;

    for (let i: isize = 0; i < n; i += 1) {
      let t = ((i + 1) as f64) / ((n + 1) as f64);
      xExact[i] = 1.0 + 2.0 * t - t * t;
      x[i] = 0.0;
    }
    spmv(a, xExact, b);

    let m0 = arenaAllocatedBytes();
    let res = runBiCgStabKernel(a, b, x, scratch, 1e-12, 400);
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) {
      a.free();
      return 99;
    }

    if (!res.converged) {
      a.free();
      return 2;
    }
    if (res.residualNorm >= 1e-10) {
      a.free();
      return 3;
    }
    if (res.iters <= 0 || res.iters > 400) {
      a.free();
      return 4;
    }

    // Verify true residual ||b - A*x||_2 and solution accuracy.
    spmv(a, x, ax);
    let resSq = 0.0;
    let maxErr = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let r = b[i] - ax[i];
      resSq += r * r;
      let err = abs(x[i] - xExact[i]);
      if (err > maxErr) maxErr = err;
    }
    if (sqrt(resSq) >= 1e-10) {
      a.free();
      return 5;
    }
    if (maxErr >= 1e-10) {
      a.free();
      return 6;
    }
  }

  a.free();
  return 0;
}

export function test_breakdown_and_edge_cases(): i32 {
  arenaInit(4);

  // Empty COO matrix -> CSR with nnz == 0.
  let emptyBuilder = new CooBuilder(3, 3);
  let emptyMat = emptyBuilder.toCsr();
  if (emptyMat.nnz != 0 || emptyMat.get(1, 1) != 0.0) {
    emptyMat.free();
    return 1;
  }

  unsafe {
    let b = alloc(3 * 8) as f64*;
    let x = alloc(3 * 8) as f64*;
    let scratch = alloc(18 * 8) as f64*; // 6 * 3
    b[0] = 1.0; b[1] = 2.0; b[2] = 3.0;
    x[0] = 0.0; x[1] = 0.0; x[2] = 0.0;

    // Zero matrix triggers clean breakdown in both CG and BiCGSTAB.
    let cgZero = runCgKernel(emptyMat, b, x, scratch, 1e-10, 20);
    if (cgZero.converged) {
      emptyMat.free();
      return 2;
    }
    let biZero = runBiCgStabKernel(emptyMat, b, x, scratch, 1e-10, 20);
    if (biZero.converged) {
      emptyMat.free();
      return 3;
    }

    // Zero RHS with zero initial guess converges immediately in 0 iterations.
    b[0] = 0.0; b[1] = 0.0; b[2] = 0.0;
    let cgTriv = runCgKernel(emptyMat, b, x, scratch, 1e-10, 20);
    if (!cgTriv.converged || cgTriv.iters != 0 || cgTriv.residualNorm != 0.0) {
      emptyMat.free();
      return 4;
    }
    let biTriv = runBiCgStabKernel(emptyMat, b, x, scratch, 1e-10, 20);
    if (!biTriv.converged || biTriv.iters != 0 || biTriv.residualNorm != 0.0) {
      emptyMat.free();
      return 5;
    }
    emptyMat.free();

    // Rectangular matrix rejected cleanly.
    let rectBuilder = new CooBuilder(2, 3);
    rectBuilder.add(0, 0, 1.0);
    let rectMat = rectBuilder.toCsr();
    let cgRect = runCgKernel(rectMat, b, x, scratch, 1e-10, 10);
    let biRect = runBiCgStabKernel(rectMat, b, x, scratch, 1e-10, 10);
    rectMat.free();
    if (cgRect.converged || biRect.converged) return 6;

    // Double-check dotF64 odd-length view sanity on BiCGSTAB scratch (n=3).
    let d = dotF64(b, b, 3);
    if (d != 0.0) return 7;
  }

  return 0;
}
