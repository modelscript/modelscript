// SPDX-License-Identifier: AGPL-3.0-or-later
// Track B: Matrix literals, zero-copy .T / .H / A' views, block concat, and A \ b dispatch.
import { abs } from "@modelscript/std/core/math";
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { Complex } from "@modelscript/std/math/complex";
import {
  ComplexMatrix,
  Matrix,
  SOLVE_KIND_CHOLESKY,
  SOLVE_KIND_LU,
  SOLVE_KIND_QR_LS,
  SOLVE_KIND_QR_MIN_NORM,
  TypedMatrix,
} from "@modelscript/std/math/matrix";
import { NdView2 } from "@modelscript/std/math/ndview";

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_matrix_literal_and_factories(): i32 {
  let A = [1.0, 2.0; 3.0, 4.0];
  if (A.rows != 2 || A.cols != 2) return 1;
  if (!approxEq(A.get(0, 0), 1.0, 1e-12)) return 2;
  if (!approxEq(A.get(0, 1), 2.0, 1e-12)) return 3;
  if (!approxEq(A.get(1, 0), 3.0, 1e-12)) return 4;
  if (!approxEq(A.get(1, 1), 4.0, 1e-12)) return 5;

  let B = [1, 2, 3; 4, 5, 6];
  if (B.rows != 2 || B.cols != 3) return 6;
  if (!approxEq(B.get(1, 2), 6.0, 1e-12)) return 7;

  unsafe {
    let raw = alloc(4 * 8) as f64*;
    raw[0] = 10.0;
    raw[1] = 20.0;
    raw[2] = 30.0;
    raw[3] = 40.0;
    let C = Matrix.fromRows(2, 2, raw);
    if (!approxEq(C.get(0, 1), 20.0, 1e-12) || !approxEq(C.get(1, 0), 30.0, 1e-12)) return 8;
  }

  let I = Matrix.identity(3);
  if (!approxEq(I.get(0, 0), 1.0, 1e-12) || !approxEq(I.get(1, 1), 1.0, 1e-12) || !approxEq(I.get(2, 2), 1.0, 1e-12)) return 9;
  if (!approxEq(I.get(0, 1), 0.0, 1e-12) || !approxEq(I.get(2, 0), 0.0, 1e-12)) return 10;

  let Z = Matrix.zeros(2, 3);
  if (Z.rows != 2 || Z.cols != 3 || !approxEq(Z.get(1, 2), 0.0, 1e-12)) return 11;

  return 0;
}

export function test_matrix_block_concat(): i32 {
  let tl = [1.0, 2.0; 3.0, 4.0];
  let tr = [5.0; 6.0];
  let bl = [7.0, 8.0;];
  let br = [9.0;];

  let M1 = Matrix.concatBlocks(tl, tr, bl, br);
  if (M1.rows != 3 || M1.cols != 3) return 1;
  if (!approxEq(M1.get(0, 2), 5.0, 1e-12)) return 2;
  if (!approxEq(M1.get(1, 2), 6.0, 1e-12)) return 3;
  if (!approxEq(M1.get(2, 0), 7.0, 1e-12)) return 4;
  if (!approxEq(M1.get(2, 1), 8.0, 1e-12)) return 5;
  if (!approxEq(M1.get(2, 2), 9.0, 1e-12)) return 6;

  let M2 = [tl, tr; bl, br];
  if (M2.rows != 3 || M2.cols != 3) return 7;
  for (let r: isize = 0; r < 3; r += 1) {
    for (let c: isize = 0; c < 3; c += 1) {
      if (!approxEq(M1.get(r, c), M2.get(r, c), 1e-12)) return 8;
    }
  }
  return 0;
}

export function test_matrix_zero_copy_transpose_adjoint_and_prime(): i32 {
  let A = [1.0, 2.0, 3.0; 4.0, 5.0, 6.0];
  let At = A.T;
  let Ah = A.H;
  let Ap = A';
  let App = A'';

  // Zero-copy: backing data pointers match exactly.
  unsafe {
    if ((At.data as usize) != (A.data as usize)) return 1;
    if ((Ah.data as usize) != (A.data as usize)) return 2;
    if ((Ap.data as usize) != (A.data as usize)) return 3;
    if ((App.data as usize) != (A.data as usize)) return 4;
  }

  if (At.rows != 3 || At.cols != 2) return 5;
  if (!approxEq(At.get(2, 0), 3.0, 1e-12) || !approxEq(At.get(1, 1), 5.0, 1e-12)) return 6;
  if (!approxEq(Ap.get(0, 1), 4.0, 1e-12) || !approxEq(Ap.get(2, 1), 6.0, 1e-12)) return 7;
  if (!approxEq(App.get(1, 2), 6.0, 1e-12)) return 8;

  // Mutating through transpose view reflects in original matrix.
  Ap.set(2, 0, 99.0);
  if (!approxEq(A.get(0, 2), 99.0, 1e-12)) return 9;

  // Complex Hermitian adjoint flips imaginary sign in zero copy.
  let Z = ComplexMatrix.zeros(2, 2);
  Z.set(0, 1, Complex { re: 3.0, im: 4.0 });
  let Zh = Z.H;
  unsafe {
    if ((Zh.data as usize) != (Z.data as usize)) return 10;
  }
  let entry = Zh.get(1, 0);
  if (!approxEq(entry.re, 3.0, 1e-12) || !approxEq(entry.im, -4.0, 1e-12)) return 11;

  // Generic TypedMatrix<i32> strided view + transpose + submatrix.
  unsafe {
    let ibuf = alloc(6 * 4) as i32*;
    for (let i: isize = 0; i < 6; i += 1) {
      ibuf[i] = (i + 1) as i32;
    }
    let tm = TypedMatrix<i32>.fromPtr(2, 3, ibuf);
    let tmt = tm.T;
    if (tmt.rows != 3 || tmt.cols != 2) return 12;
    if (tmt.get(1, 0) != 2 || tmt.get(2, 1) != 6) return 13;
    let sub = tm.submatrix(0, 2, 1, 3);
    if (sub.rows != 2 || sub.cols != 2 || sub.get(1, 1) != 6) return 14;
  }

  // NdView2 prime postfix transpose.
  unsafe {
    let vbuf = alloc(6 * 8) as f64*;
    for (let i: isize = 0; i < 6; i += 1) {
      vbuf[i] = (i as f64) + 1.0;
    }
    let v = NdView2<f64>.fromRowMajor(vbuf, 2, 3);
    let vt = v';
    if (vt.rows != 3 || vt.cols != 2) return 15;
    if (!approxEq(vt.get(2, 0), 3.0, 1e-12) || !approxEq(vt.get(0, 1), 4.0, 1e-12)) return 16;
  }

  return 0;
}

export function test_matrix_arithmetic(): i32 {
  let A = [1.0, 2.0; 3.0, 4.0];
  let B = [5.0, 6.0; 7.0, 8.0];
  let sum = A.add(B);
  let diff = B.sub(A);
  let scaled = A.scale(2.0);
  if (!approxEq(sum.get(0, 0), 6.0, 1e-12) || !approxEq(sum.get(1, 1), 12.0, 1e-12)) return 1;
  if (!approxEq(diff.get(0, 1), 4.0, 1e-12) || !approxEq(diff.get(1, 0), 4.0, 1e-12)) return 2;
  if (!approxEq(scaled.get(1, 0), 6.0, 1e-12)) return 3;

  // A * B = [19, 22; 43, 50]
  let P = A.mul(B);
  if (!approxEq(P.get(0, 0), 19.0, 1e-12)) return 4;
  if (!approxEq(P.get(0, 1), 22.0, 1e-12)) return 5;
  if (!approxEq(P.get(1, 0), 43.0, 1e-12)) return 6;
  if (!approxEq(P.get(1, 1), 50.0, 1e-12)) return 7;

  // Transposed multiply: A' * B = [26, 30; 38, 44]
  let Pt = A'.mul(B);
  if (!approxEq(Pt.get(0, 0), 26.0, 1e-12) || !approxEq(Pt.get(1, 1), 44.0, 1e-12)) return 8;
  return 0;
}

export function test_matrix_solve_spd_cholesky(): i32 {
  let A = [4.0, 1.0, 0.0; 1.0, 3.0, 1.0; 0.0, 1.0, 2.0];
  let b = [5.0; 5.0; 3.0];

  unsafe {
    let kindPtr = alloc(4) as i32*;
    kindPtr[0] = 0;
    let xOpt = Matrix.solveWithKind(A, b, kindPtr);
    if (xOpt == null) return 1;
    if (kindPtr[0] != SOLVE_KIND_CHOLESKY) return 2;
    let r = A.mul(xOpt).sub(b);
    for (let i: isize = 0; i < 3; i += 1) {
      if (!approxEq(r.get(i, 0), 0.0, 1e-11)) return 3;
    }
  }

  let x = A \ b;
  if (x.rows != 3 || x.cols != 1) return 4;
  if (!approxEq(x.get(0, 0), 1.0, 1e-11)) return 5;
  if (!approxEq(x.get(1, 0), 1.0, 1e-11)) return 6;
  if (!approxEq(x.get(2, 0), 1.0, 1e-11)) return 7;
  return 0;
}

export function test_matrix_solve_general_square_lu(): i32 {
  let A = [2.0, 1.0, -1.0; -3.0, -1.0, 2.0; -2.0, 1.0, 2.0];
  let B = [8.0, 1.0; -11.0, 0.0; -3.0, 2.0];

  unsafe {
    let kindPtr = alloc(4) as i32*;
    kindPtr[0] = 0;
    let xOpt = Matrix.solveWithKind(A, B, kindPtr);
    if (xOpt == null) return 1;
    if (kindPtr[0] != SOLVE_KIND_LU) return 2;
    // First RHS solution is [2, 3, -1]
    if (!approxEq(xOpt.get(0, 0), 2.0, 1e-11)) return 3;
    if (!approxEq(xOpt.get(1, 0), 3.0, 1e-11)) return 4;
    if (!approxEq(xOpt.get(2, 0), -1.0, 1e-11)) return 5;

    let res = A.mul(xOpt).sub(B);
    for (let r: isize = 0; r < 3; r += 1) {
      for (let c: isize = 0; c < 2; c += 1) {
        if (!approxEq(res.get(r, c), 0.0, 1e-11)) return 6;
      }
    }
  }

  let b1 = [8.0; -11.0; -3.0];
  let x1 = A \ b1;
  if (!approxEq(x1.get(0, 0), 2.0, 1e-11) || !approxEq(x1.get(1, 0), 3.0, 1e-11) || !approxEq(x1.get(2, 0), -1.0, 1e-11)) {
    return 7;
  }
  return 0;
}

export function test_matrix_solve_tall_and_wide_qr(): i32 {
  // Tall least-squares fit: y = 1 + 2*t at t = 0, 1, 2, 3 (with small perturbation).
  let Atall = [1.0, 0.0; 1.0, 1.0; 1.0, 2.0; 1.0, 3.0];
  let btall = [1.1; 2.9; 5.1; 6.9];

  unsafe {
    let kindPtr = alloc(4) as i32*;
    kindPtr[0] = 0;
    let xLs = Matrix.solveWithKind(Atall, btall, kindPtr);
    if (xLs == null) return 1;
    if (kindPtr[0] != SOLVE_KIND_QR_LS) return 2;
    // Normal equations: A' * (A*x - b) == 0
    let grad = Atall'.mul(Atall.mul(xLs).sub(btall));
    if (!approxEq(grad.get(0, 0), 0.0, 1e-11) || !approxEq(grad.get(1, 0), 0.0, 1e-11)) return 3;
  }

  let xTallOp = Atall \ btall;
  if (xTallOp.rows != 2 || xTallOp.cols != 1) return 4;
  let grad2 = Atall'.mul(Atall.mul(xTallOp).sub(btall));
  if (!approxEq(grad2.get(0, 0), 0.0, 1e-11) || !approxEq(grad2.get(1, 0), 0.0, 1e-11)) return 5;

  // Wide underdetermined minimum-norm system: A*x = b (2x3).
  let Awide = [1.0, 2.0, 0.0; 0.0, 1.0, 1.0];
  let bwide = [5.0; 3.0];
  unsafe {
    let kindWPtr = alloc(4) as i32*;
    kindWPtr[0] = 0;
    let xMn = Matrix.solveWithKind(Awide, bwide, kindWPtr);
    if (xMn == null) return 6;
    if (kindWPtr[0] != SOLVE_KIND_QR_MIN_NORM) return 7;
    let resW = Awide.mul(xMn).sub(bwide);
    if (!approxEq(resW.get(0, 0), 0.0, 1e-11) || !approxEq(resW.get(1, 0), 0.0, 1e-11)) return 8;
    // Minimum-norm exact check: x = A^T * (A * A^T)^{-1} * b = [2/3, 13/6, 5/6].
    if (!approxEq(xMn.get(0, 0), 2.0 / 3.0, 1e-11)) return 9;
    if (!approxEq(xMn.get(1, 0), 13.0 / 6.0, 1e-11)) return 10;
    if (!approxEq(xMn.get(2, 0), 5.0 / 6.0, 1e-11)) return 11;
  }

  let xWideOp = Awide \ bwide;
  let resW2 = Awide.mul(xWideOp).sub(bwide);
  if (!approxEq(resW2.get(0, 0), 0.0, 1e-11) || !approxEq(resW2.get(1, 0), 0.0, 1e-11)) return 12;
  return 0;
}
