// SPDX-License-Identifier: AGPL-3.0-or-later
// High-level strided Matrix ergonomics over zero-alloc LAPACK-class kernels in `dense.ms`,
// `numeric.ms`, `sparse-lu.ms`, and `ndview.ms`.
// Supports O(1) zero-copy transpose (`.T`) and adjoint (`.H`) views, block concatenation,
// and automatic linear-solve dispatch:
//   1. Square symmetric positive definite -> Cholesky (`choleskyDecompose` / `choleskySolve`)
//   2. General square                    -> LU with partial pivoting (single factorization)
//   3. Tall overdetermined (`m > n`)     -> Householder QR least squares (`qrLeastSquares`)
//   4. Wide underdetermined (`m < n`)    -> Householder QR minimum-norm (`qrDecompose` on `A^T`)
import { abs, max } from "../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { Complex } from "./complex";
import { choleskyDecompose, choleskySolve, qrDecompose, qrLeastSquares } from "./dense";
import { NdView2, nd2Matmul } from "./ndview";
import { CsrMatrix } from "./sparse";
import { sparseLuSolveCsr } from "./sparse-lu";

// Solver dispatch tags reported by `Matrix.solveWithKind`.
export const SOLVE_KIND_FAILED: i32 = 0;
export const SOLVE_KIND_CHOLESKY: i32 = 1;
export const SOLVE_KIND_LU: i32 = 2;
export const SOLVE_KIND_QR_LS: i32 = 3;
export const SOLVE_KIND_QR_MIN_NORM: i32 = 4;

const SYM_REL_TOL: f64 = 1e-12;
const LU_SING_REL_TOL: f64 = 1e-14;

function isFiniteF64(x: f64): bool {
  let inf = 1.0 / 0.0;
  return x == x && x > -inf && x < inf;
}

// Multi-RHS partial-pivoted LU solve for square `n x n` row-major `a` and `n x rhs` `b`.
// Does not mutate `a` or `b`; writes solution into `xOut` (`n x rhs`).
// Scratch requirements: `lu` >= `n * n`, `piv` >= `n`, `bWork` >= `n * rhs`.
function luSolveMultiRhs(
  a: f64*,
  b: f64*,
  xOut: f64*,
  lu: f64*,
  piv: isize*,
  bWork: f64*,
  n: isize,
  rhs: isize
): bool {
  unsafe {
    if (n <= 0 || rhs <= 0) return false;

    let totalA = n * n;
    let maxA = 0.0;
    for (let i: isize = 0; i < totalA; i += 1) {
      let v = a[i];
      if (!isFiniteF64(v)) return false;
      let av = abs(v);
      if (av > maxA) maxA = av;
      lu[i] = v;
    }
    if (maxA == 0.0) return false;

    let totalB = n * rhs;
    for (let i: isize = 0; i < totalB; i += 1) {
      let v = b[i];
      if (!isFiniteF64(v)) return false;
      bWork[i] = v;
    }
    for (let i: isize = 0; i < n; i += 1) {
      piv[i] = i;
    }

    let singTol = LU_SING_REL_TOL * maxA;
    for (let k: isize = 0; k < n; k += 1) {
      let bestRow = k;
      let bestAbs = abs(lu[k * n + k]);
      for (let r: isize = k + 1; r < n; r += 1) {
        let cand = abs(lu[r * n + k]);
        if (cand > bestAbs) {
          bestAbs = cand;
          bestRow = r;
        }
      }
      if (!isFiniteF64(bestAbs) || bestAbs <= singTol) return false;

      if (bestRow != k) {
        let rowK = k * n;
        let rowP = bestRow * n;
        for (let c: isize = 0; c < n; c += 1) {
          let tmp = lu[rowK + c];
          lu[rowK + c] = lu[rowP + c];
          lu[rowP + c] = tmp;
        }
        let tp = piv[k];
        piv[k] = piv[bestRow];
        piv[bestRow] = tp;
      }

      let rowK = k * n;
      let diag = lu[rowK + k];
      for (let r: isize = k + 1; r < n; r += 1) {
        let rowR = r * n;
        let factor = lu[rowR + k] / diag;
        lu[rowR + k] = factor;
        for (let c: isize = k + 1; c < n; c += 1) {
          lu[rowR + c] -= factor * lu[rowK + c];
        }
      }
    }

    // Solve for each RHS column: P * b -> forward substitution -> back substitution.
    for (let col: isize = 0; col < rhs; col += 1) {
      for (let i: isize = 0; i < n; i += 1) {
        xOut[i * rhs + col] = bWork[piv[i] * rhs + col];
      }
      for (let i: isize = 1; i < n; i += 1) {
        let rowI = i * n;
        let sum = xOut[i * rhs + col];
        for (let k: isize = 0; k < i; k += 1) {
          sum -= lu[rowI + k] * xOut[k * rhs + col];
        }
        xOut[i * rhs + col] = sum;
      }
      let i = n - 1;
      while (i >= 0) {
        let rowI = i * n;
        let sum = xOut[i * rhs + col];
        for (let k: isize = i + 1; k < n; k += 1) {
          sum -= lu[rowI + k] * xOut[k * rhs + col];
        }
        let xv = sum / lu[rowI + i];
        if (!isFiniteF64(xv)) return false;
        xOut[i * rhs + col] = xv;
        i -= 1;
      }
    }
    return true;
  }
}

function isSymmetricContig(a: f64*, n: isize): bool {
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      let rowI = i * n;
      for (let j: isize = i + 1; j < n; j += 1) {
        let aij = a[rowI + j];
        let aji = a[j * n + i];
        let scale = max(1.0, max(abs(aij), abs(aji)));
        if (abs(aij - aji) > SYM_REL_TOL * scale) return false;
      }
    }
    return true;
  }
}

// Generic zero-copy strided matrix buffer/view over any element type `T`.
// `.T` and `.H` return O(1) transposed / adjointed views sharing the backing pointer.
export class TypedMatrix<T> {
  rows: isize;
  cols: isize;
  rowStride: isize;
  colStride: isize;
  offset: isize;
  isConj: bool;
  data: T*;

  constructor(
    rows: isize,
    cols: isize,
    rowStride: isize,
    colStride: isize,
    offset: isize,
    isConj: bool,
    data: T*
  ) {
    this.rows = rows;
    this.cols = cols;
    this.rowStride = rowStride;
    this.colStride = colStride;
    this.offset = offset;
    this.isConj = isConj;
    this.data = data;
  }

  static fromPtr(rows: isize, cols: isize, data: T*): TypedMatrix<T> {
    return new TypedMatrix<T>(rows, cols, cols, 1, 0, false, data);
  }

  static fromNdView(v: NdView2<T>): TypedMatrix<T> {
    return new TypedMatrix<T>(v.rows, v.cols, v.rowStride, v.colStride, v.offset, false, v.data);
  }

  toNdView(): NdView2<T> {
    return NdView2<T> {
      data: this.data,
      offset: this.offset,
      rows: this.rows,
      cols: this.cols,
      rowStride: this.rowStride,
      colStride: this.colStride,
    };
  }

  isContiguous(): bool {
    return this.colStride == 1 && this.rowStride == this.cols;
  }

  get(r: isize, c: isize): T {
    unsafe {
      return this.data[this.offset + r * this.rowStride + c * this.colStride];
    }
  }

  set(r: isize, c: isize, val: T): void {
    unsafe {
      this.data[this.offset + r * this.rowStride + c * this.colStride] = val;
    }
  }

  transpose(): TypedMatrix<T> {
    return new TypedMatrix<T>(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      this.isConj,
      this.data
    );
  }

  adjoint(): TypedMatrix<T> {
    return new TypedMatrix<T>(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      !this.isConj,
      this.data
    );
  }

  get T(): TypedMatrix<T> {
    return this.transpose();
  }

  get H(): TypedMatrix<T> {
    return this.adjoint();
  }

  submatrix(r0: isize, r1: isize, c0: isize, c1: isize): TypedMatrix<T> {
    let nr = r1 - r0;
    let nc = c1 - c0;
    if (nr < 0) nr = 0;
    if (nc < 0) nc = 0;
    return new TypedMatrix<T>(
      nr,
      nc,
      this.rowStride,
      this.colStride,
      this.offset + r0 * this.rowStride + c0 * this.colStride,
      this.isConj,
      this.data
    );
  }
}

// Complex strided matrix with zero-copy Hermitian conjugate transpose `.H`.
export class ComplexMatrix {
  rows: isize;
  cols: isize;
  rowStride: isize;
  colStride: isize;
  offset: isize;
  isConj: bool;
  data: Complex*;

  constructor(
    rows: isize,
    cols: isize,
    rowStride: isize,
    colStride: isize,
    offset: isize,
    isConj: bool,
    data: Complex*
  ) {
    this.rows = rows;
    this.cols = cols;
    this.rowStride = rowStride;
    this.colStride = colStride;
    this.offset = offset;
    this.isConj = isConj;
    this.data = data;
  }

  static zeros(rows: isize, cols: isize): ComplexMatrix {
    unsafe {
      if (rows <= 0 || cols <= 0) {
        return new ComplexMatrix(0, 0, 0, 0, 0, false, 0 as Complex*);
      }
      let total = rows * cols;
      let buf = alloc((total * (sizeof(Complex) as isize)) as usize) as Complex*;
      for (let i: isize = 0; i < total; i += 1) {
        buf[i] = Complex.zero();
      }
      return new ComplexMatrix(rows, cols, cols, 1, 0, false, buf);
    }
  }

  get(r: isize, c: isize): Complex {
    unsafe {
      let v = this.data[this.offset + r * this.rowStride + c * this.colStride];
      return v.conj() if this.isConj else v;
    }
  }

  set(r: isize, c: isize, val: Complex): void {
    unsafe {
      let v = val.conj() if this.isConj else val;
      this.data[this.offset + r * this.rowStride + c * this.colStride] = v;
    }
  }

  transpose(): ComplexMatrix {
    return new ComplexMatrix(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      this.isConj,
      this.data
    );
  }

  adjoint(): ComplexMatrix {
    return new ComplexMatrix(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      !this.isConj,
      this.data
    );
  }

  get T(): ComplexMatrix {
    return this.transpose();
  }

  get H(): ComplexMatrix {
    return this.adjoint();
  }
}

// High-level strided `f64` matrix with zero-copy `.T`/`.H`, block concatenation,
// and automatic linear-solve dispatch across Cholesky, LU, and Householder QR.
export class Matrix {
  rows: isize;
  cols: isize;
  rowStride: isize;
  colStride: isize;
  offset: isize;
  isConj: bool;
  data: f64*;

  constructor(
    rows: isize,
    cols: isize,
    rowStride: isize,
    colStride: isize,
    offset: isize,
    isConj: bool,
    data: f64*
  ) {
    this.rows = rows;
    this.cols = cols;
    this.rowStride = rowStride;
    this.colStride = colStride;
    this.offset = offset;
    this.isConj = isConj;
    this.data = data;
  }

  static empty(): Matrix {
    unsafe {
      return new Matrix(0, 0, 0, 0, 0, false, 0 as f64*);
    }
  }

  static zeros(rows: isize, cols: isize): Matrix {
    unsafe {
      if (rows <= 0 || cols <= 0) return Matrix.empty();
      let total = rows * cols;
      let buf = alloc((total * 8) as usize) as f64*;
      for (let i: isize = 0; i < total; i += 1) {
        buf[i] = 0.0;
      }
      return new Matrix(rows, cols, cols, 1, 0, false, buf);
    }
  }

  static identity(n: isize): Matrix {
    let m = Matrix.zeros(n, n);
    unsafe {
      for (let i: isize = 0; i < n; i += 1) {
        m.data[i * n + i] = 1.0;
      }
    }
    return m;
  }

  static fromRows(rows: isize, cols: isize, src: f64*): Matrix {
    unsafe {
      if (rows <= 0 || cols <= 0 || (src as usize) == 0) return Matrix.empty();
      let total = rows * cols;
      let buf = alloc((total * 8) as usize) as f64*;
      for (let i: isize = 0; i < total; i += 1) {
        buf[i] = src[i];
      }
      return new Matrix(rows, cols, cols, 1, 0, false, buf);
    }
  }

  static fromPtr(rows: isize, cols: isize, data: f64*): Matrix {
    return new Matrix(rows, cols, cols, 1, 0, false, data);
  }

  static fromSlice(rows: isize, cols: isize, vals: f64[]): Matrix {
    unsafe {
      if (rows <= 0 || cols <= 0 || vals.len < rows * cols) return Matrix.empty();
      return Matrix.fromRows(rows, cols, vals.data);
    }
  }

  static fromNdView(v: NdView2<f64>): Matrix {
    return new Matrix(v.rows, v.cols, v.rowStride, v.colStride, v.offset, false, v.data);
  }

  static hcat(a: Matrix, b: Matrix): Matrix {
    if (a.rows <= 0 || a.cols <= 0) return b;
    if (b.rows <= 0 || b.cols <= 0) return a;
    if (a.rows != b.rows) return Matrix.empty();
    let out = Matrix.zeros(a.rows, a.cols + b.cols);
    for (let r: isize = 0; r < a.rows; r += 1) {
      for (let c: isize = 0; c < a.cols; c += 1) {
        out.set(r, c, a.get(r, c));
      }
      for (let c: isize = 0; c < b.cols; c += 1) {
        out.set(r, a.cols + c, b.get(r, c));
      }
    }
    return out;
  }

  static vcat(a: Matrix, b: Matrix): Matrix {
    if (a.rows <= 0 || a.cols <= 0) return b;
    if (b.rows <= 0 || b.cols <= 0) return a;
    if (a.cols != b.cols) return Matrix.empty();
    let out = Matrix.zeros(a.rows + b.rows, a.cols);
    for (let c: isize = 0; c < a.cols; c += 1) {
      for (let r: isize = 0; r < a.rows; r += 1) {
        out.set(r, c, a.get(r, c));
      }
      for (let r: isize = 0; r < b.rows; r += 1) {
        out.set(a.rows + r, c, b.get(r, c));
      }
    }
    return out;
  }

  static concatBlocks(tl: Matrix, tr: Matrix, bl: Matrix, br: Matrix): Matrix {
    return Matrix.vcat(Matrix.hcat(tl, tr), Matrix.hcat(bl, br));
  }

  toNdView(): NdView2<f64> {
    return NdView2<f64> {
      data: this.data,
      offset: this.offset,
      rows: this.rows,
      cols: this.cols,
      rowStride: this.rowStride,
      colStride: this.colStride,
    };
  }

  isEmpty(): bool {
    unsafe {
      return this.rows <= 0 || this.cols <= 0 || (this.data as usize) == 0;
    }
  }

  isContiguous(): bool {
    return this.offset == 0 && this.colStride == 1 && this.rowStride == this.cols;
  }

  toContiguous(): Matrix {
    if (this.isEmpty()) return Matrix.empty();
    let out = Matrix.zeros(this.rows, this.cols);
    for (let r: isize = 0; r < this.rows; r += 1) {
      for (let c: isize = 0; c < this.cols; c += 1) {
        out.set(r, c, this.get(r, c));
      }
    }
    return out;
  }

  get(r: isize, c: isize): f64 {
    unsafe {
      return this.data[this.offset + r * this.rowStride + c * this.colStride];
    }
  }

  set(r: isize, c: isize, val: f64): void {
    unsafe {
      this.data[this.offset + r * this.rowStride + c * this.colStride] = val;
    }
  }

  transpose(): Matrix {
    return new Matrix(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      this.isConj,
      this.data
    );
  }

  adjoint(): Matrix {
    return new Matrix(
      this.cols,
      this.rows,
      this.colStride,
      this.rowStride,
      this.offset,
      !this.isConj,
      this.data
    );
  }

  // O(1) zero-copy transpose getter (`A.T`).
  get T(): Matrix {
    return this.transpose();
  }

  // O(1) zero-copy adjoint getter (`A.H`; conjugate is identity for real `f64`).
  get H(): Matrix {
    return this.adjoint();
  }

  submatrix(r0: isize, r1: isize, c0: isize, c1: isize): Matrix {
    let nr = r1 - r0;
    let nc = c1 - c0;
    if (nr < 0) nr = 0;
    if (nc < 0) nc = 0;
    return new Matrix(
      nr,
      nc,
      this.rowStride,
      this.colStride,
      this.offset + r0 * this.rowStride + c0 * this.colStride,
      this.isConj,
      this.data
    );
  }

  add(other: Matrix): Matrix {
    if (this.rows != other.rows || this.cols != other.cols || this.isEmpty() || other.isEmpty()) {
      return Matrix.empty();
    }
    let out = Matrix.zeros(this.rows, this.cols);
    for (let r: isize = 0; r < this.rows; r += 1) {
      for (let c: isize = 0; c < this.cols; c += 1) {
        out.set(r, c, this.get(r, c) + other.get(r, c));
      }
    }
    return out;
  }

  sub(other: Matrix): Matrix {
    if (this.rows != other.rows || this.cols != other.cols || this.isEmpty() || other.isEmpty()) {
      return Matrix.empty();
    }
    let out = Matrix.zeros(this.rows, this.cols);
    for (let r: isize = 0; r < this.rows; r += 1) {
      for (let c: isize = 0; c < this.cols; c += 1) {
        out.set(r, c, this.get(r, c) - other.get(r, c));
      }
    }
    return out;
  }

  scale(s: f64): Matrix {
    if (this.isEmpty()) return Matrix.empty();
    let out = Matrix.zeros(this.rows, this.cols);
    for (let r: isize = 0; r < this.rows; r += 1) {
      for (let c: isize = 0; c < this.cols; c += 1) {
        out.set(r, c, this.get(r, c) * s);
      }
    }
    return out;
  }

  mul(other: Matrix): Matrix {
    if (this.isEmpty() || other.isEmpty() || this.cols != other.rows) {
      return Matrix.empty();
    }
    let out = Matrix.zeros(this.rows, other.cols);
    nd2Matmul(this.toNdView(), other.toNdView(), out.toNdView());
    return out;
  }

  // Copy dense row-major elements into caller-provided `dst`.
  private copyToContig(dst: f64*): void {
    unsafe {
      for (let r: isize = 0; r < this.rows; r += 1) {
        let base = r * this.cols;
        for (let c: isize = 0; c < this.cols; c += 1) {
          dst[base + c] = this.get(r, c);
        }
      }
    }
  }

  // Automatic linear-solve dispatch (`A \ b`) reporting chosen solver path in `kindOut[0]`.
  static solveWithKind(a: Matrix, b: Matrix, kindOut: i32*): Matrix? {
    unsafe {
      if ((kindOut as usize) != 0) kindOut[0] = SOLVE_KIND_FAILED;
      if (a.isEmpty() || b.isEmpty() || a.rows != b.rows) {
        return null;
      }
      let m = a.rows;
      let n = a.cols;
      let rhs = b.cols;
      let sc = scratchMark();

      let aBuf = scratchAlloc((m * n * 8) as usize) as f64*;
      let bBuf = scratchAlloc((m * rhs * 8) as usize) as f64*;
      a.copyToContig(aBuf);
      b.copyToContig(bBuf);

      let out = Matrix.zeros(n, rhs);

      // Square system: prefer Cholesky for SPD, else partial-pivoted LU.
      if (m == n) {
        if (isSymmetricContig(aBuf, n)) {
          let lBuf = scratchAlloc((n * n * 8) as usize) as f64*;
          if (choleskyDecompose(aBuf, lBuf, n)) {
            let bCol = scratchAlloc((n * 8) as usize) as f64*;
            let xCol = scratchAlloc((n * 8) as usize) as f64*;
            let yWork = scratchAlloc((n * 8) as usize) as f64*;
            for (let col: isize = 0; col < rhs; col += 1) {
              for (let i: isize = 0; i < n; i += 1) {
                bCol[i] = bBuf[i * rhs + col];
              }
              choleskySolve(lBuf, bCol, xCol, yWork, n);
              for (let i: isize = 0; i < n; i += 1) {
                out.data[i * rhs + col] = xCol[i];
              }
            }
            if ((kindOut as usize) != 0) kindOut[0] = SOLVE_KIND_CHOLESKY;
            scratchReset(sc);
            return out;
          }
        }

        let luBuf = scratchAlloc((n * n * 8) as usize) as f64*;
        let pivBuf = scratchAlloc((n * (sizeof(isize) as isize)) as usize) as isize*;
        let bWork = scratchAlloc((n * rhs * 8) as usize) as f64*;
        if (luSolveMultiRhs(aBuf, bBuf, out.data, luBuf, pivBuf, bWork, n, rhs)) {
          if ((kindOut as usize) != 0) kindOut[0] = SOLVE_KIND_LU;
          scratchReset(sc);
          return out;
        }
        scratchReset(sc);
        return null;
      }

      // Tall overdetermined system (m > n): Householder QR least squares.
      if (m > n) {
        let bCol = scratchAlloc((m * 8) as usize) as f64*;
        let xCol = scratchAlloc((n * 8) as usize) as f64*;
        let qrWork = scratchAlloc(((m * n + m) * 8) as usize) as f64*;
        for (let col: isize = 0; col < rhs; col += 1) {
          for (let i: isize = 0; i < m; i += 1) {
            bCol[i] = bBuf[i * rhs + col];
          }
          if (!qrLeastSquares(aBuf, bCol, xCol, qrWork, m, n)) {
            scratchReset(sc);
            return null;
          }
          for (let i: isize = 0; i < n; i += 1) {
            out.data[i * rhs + col] = xCol[i];
          }
        }
        if ((kindOut as usize) != 0) kindOut[0] = SOLVE_KIND_QR_LS;
        scratchReset(sc);
        return out;
      }

      // Wide underdetermined system (m < n): minimum-norm via Householder QR of A^T.
      let aT = scratchAlloc((n * m * 8) as usize) as f64*;
      for (let r: isize = 0; r < m; r += 1) {
        for (let c: isize = 0; c < n; c += 1) {
          aT[c * m + r] = aBuf[r * n + c];
        }
      }
      let qBuf = scratchAlloc((n * n * 8) as usize) as f64*;
      let rBuf = scratchAlloc((n * m * 8) as usize) as f64*;
      let qScratch = scratchAlloc((n * 8) as usize) as f64*;
      if (!qrDecompose(aT, qBuf, rBuf, qScratch, n, m)) {
        scratchReset(sc);
        return null;
      }

      // Scale-relative rank check on diagonal of R_1 (upper m x m block of R).
      let maxR = 0.0;
      for (let i: isize = 0; i < m; i += 1) {
        let av = abs(rBuf[i * m + i]);
        if (av > maxR) maxR = av;
      }
      let rankTol = 1e-12 * maxR;
      if (maxR == 0.0) {
        scratchReset(sc);
        return null;
      }

      let yCol = scratchAlloc((m * 8) as usize) as f64*;
      for (let col: isize = 0; col < rhs; col += 1) {
        // Forward substitution: R_1^T * y = bCol
        for (let i: isize = 0; i < m; i += 1) {
          let diag = rBuf[i * m + i];
          if (abs(diag) <= rankTol || !isFiniteF64(diag)) {
            scratchReset(sc);
            return null;
          }
          let sum = bBuf[i * rhs + col];
          for (let k: isize = 0; k < i; k += 1) {
            sum -= rBuf[k * m + i] * yCol[k];
          }
          yCol[i] = sum / diag;
        }
        // x = Q_1 * y
        for (let i: isize = 0; i < n; i += 1) {
          let sum = 0.0;
          let qRow = i * n;
          for (let k: isize = 0; k < m; k += 1) {
            sum += qBuf[qRow + k] * yCol[k];
          }
          out.data[i * rhs + col] = sum;
        }
      }
      if ((kindOut as usize) != 0) kindOut[0] = SOLVE_KIND_QR_MIN_NORM;
      scratchReset(sc);
      return out;
    }
  }

  static trySolve(a: Matrix, b: Matrix): Matrix? {
    unsafe {
      return Matrix.solveWithKind(a, b, 0 as i32*);
    }
  }

  static solve(a: Matrix, b: Matrix): Matrix {
    let res = Matrix.trySolve(a, b);
    if (res != null) return res;
    return Matrix.empty();
  }

  static solveSparse(a: CsrMatrix, b: f64*, xOut: f64*): bool {
    return sparseLuSolveCsr(a, b, xOut);
  }
}

export function solve(a: Matrix, b: Matrix): Matrix {
  return Matrix.solve(a, b);
}

export function solveSparse(a: CsrMatrix, b: f64*, xOut: f64*): bool {
  return sparseLuSolveCsr(a, b, xOut);
}
