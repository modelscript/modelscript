// SPDX-License-Identifier: AGPL-3.0-or-later
// CSR sparse matrices, COO triplet builder, and zero-allocation Krylov iterative solvers
// (Conjugate Gradient and BiCGSTAB).
import { Closeable } from "@modelscript/std/core/closeable";
import { Heap } from "@modelscript/std/mem/heap";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { abs, sqrt } from "@modelscript/std/core/math";
import { panic } from "@modelscript/std/core/panic";
import { dotF64 } from "@modelscript/std/math/stats";

const BREAKDOWN_EPS: f64 = 1e-300;

function isFiniteF64(x: f64): bool {
  let inf = 1.0 / 0.0;
  return x == x && x > -inf && x < inf;
}

function insertionSortRow(col: isize*, val: f64*, start: isize, end: isize): void {
  unsafe {
    for (let i: isize = start + 1; i < end; i += 1) {
      let keyCol = col[i];
      let keyVal = val[i];
      let j = i - 1;
      while (j >= start && col[j] > keyCol) {
        col[j + 1] = col[j];
        val[j + 1] = val[j];
        j -= 1;
      }
      col[j + 1] = keyCol;
      val[j + 1] = keyVal;
    }
  }
}

function siftDownRow(col: isize*, val: f64*, base: isize, root: isize, count: isize): void {
  unsafe {
    let idx = root;
    while (true) {
      let left = idx * 2 + 1;
      if (left >= count) break;
      let swapIdx = idx;
      if (col[base + left] > col[base + swapIdx]) {
        swapIdx = left;
      }
      let right = left + 1;
      if (right < count && col[base + right] > col[base + swapIdx]) {
        swapIdx = right;
      }
      if (swapIdx == idx) break;
      let tmpC = col[base + idx];
      col[base + idx] = col[base + swapIdx];
      col[base + swapIdx] = tmpC;
      let tmpV = val[base + idx];
      val[base + idx] = val[base + swapIdx];
      val[base + swapIdx] = tmpV;
      idx = swapIdx;
    }
  }
}

function sortRowByCol(col: isize*, val: f64*, start: isize, end: isize): void {
  let count = end - start;
  if (count <= 1) return;
  if (count <= 16) {
    insertionSortRow(col, val, start, end);
    return;
  }
  let k = count / 2;
  while (k > 0) {
    k -= 1;
    siftDownRow(col, val, start, k, count);
  }
  let heapEnd = count;
  while (heapEnd > 1) {
    heapEnd -= 1;
    unsafe {
      let tmpC = col[start];
      col[start] = col[start + heapEnd];
      col[start + heapEnd] = tmpC;
      let tmpV = val[start];
      val[start] = val[start + heapEnd];
      val[start + heapEnd] = tmpV;
    }
    siftDownRow(col, val, start, 0, heapEnd);
  }
}

export struct IterativeSolveResult {
  iters: i32;
  residualNorm: f64;
  converged: bool;
}

// Compressed Sparse Row (CSR) matrix with sorted column indices within each row.
export class CsrMatrix implements Closeable {
  rows: isize;
  cols: isize;
  nnz: isize;
  rowPtr: isize*;
  colIdx: isize*;
  values: f64*;
  backingHeap: bool;

  constructor(
    rows: isize,
    cols: isize,
    nnz: isize,
    rowPtr: isize*,
    colIdx: isize*,
    values: f64*,
    backingHeap: bool
  ) {
    this.rows = rows;
    this.cols = cols;
    this.nnz = nnz;
    this.rowPtr = rowPtr;
    this.colIdx = colIdx;
    this.values = values;
    this.backingHeap = backingHeap;
  }

  // Wrap caller-owned CSR buffers without transferring ownership (`backingHeap = false`).
  static fromRaw(
    rows: isize,
    cols: isize,
    nnz: isize,
    rowPtr: isize*,
    colIdx: isize*,
    values: f64*
  ): CsrMatrix {
    return new CsrMatrix(rows, cols, nnz, rowPtr, colIdx, values, false);
  }

  // Return entry `(r, c)` via binary search in `[rowPtr[r], rowPtr[r + 1])`, or `0.0` if absent.
  get(r: isize, c: isize): f64 {
    if (r < 0 || r >= this.rows || c < 0 || c >= this.cols) return 0.0;
    if ((this.rowPtr as usize) == 0 || (this.colIdx as usize) == 0 || (this.values as usize) == 0) {
      return 0.0;
    }
    unsafe {
      let lo = this.rowPtr[r];
      let hi = this.rowPtr[r + 1];
      while (lo < hi) {
        let mid = lo + (hi - lo) / 2;
        let col = this.colIdx[mid];
        if (col == c) return this.values[mid];
        if (col < c) lo = mid + 1;
        else hi = mid;
      }
    }
    return 0.0;
  }

  // Idempotent cleanup: frees `rowPtr`, `colIdx`, and `values` via TLSF `Heap` when heap-backed.
  close(): void {
    this.free();
  }

  free(): void {
    if (!this.backingHeap) return;
    if ((this.rowPtr as usize) != 0) {
      Heap.deallocate(this.rowPtr as usize);
      this.rowPtr = 0 as isize*;
    }
    if ((this.colIdx as usize) != 0) {
      Heap.deallocate(this.colIdx as usize);
      this.colIdx = 0 as isize*;
    }
    if ((this.values as usize) != 0) {
      Heap.deallocate(this.values as usize);
      this.values = 0 as f64*;
    }
    this.nnz = 0;
    this.backingHeap = false;
  }
}

// Coordinate (COO) triplet builder that converts unsorted, duplicate-containing triplets into CSR.
export class CooBuilder {
  rows: isize;
  cols: isize;
  rIdx: Vector<isize>;
  cIdx: Vector<isize>;
  vals: Vector<f64>;

  constructor(rows: isize, cols: isize) {
    this.rows = rows;
    this.cols = cols;
    this.rIdx = new Vector<isize>(16);
    this.cIdx = new Vector<isize>(16);
    this.vals = new Vector<f64>(16);
  }

  add(r: isize, c: isize, v: f64): void {
    if (r < 0 || r >= this.rows || c < 0 || c >= this.cols) {
      panic("CooBuilder.add: index out of bounds" as u8*);
    }
    this.rIdx.push(r);
    this.cIdx.push(c);
    this.vals.push(v);
  }

  // Build a heap-backed `CsrMatrix` with sorted column indices per row and summed duplicates.
  toCsr(): CsrMatrix {
    if (this.rows <= 0 || this.cols <= 0) {
      return new CsrMatrix(this.rows, this.cols, 0, 0 as isize*, 0 as isize*, 0 as f64*, false);
    }

    let rowPtrBytes = ((this.rows + 1) as usize) * sizeof(isize);
    unsafe {
      let rowPtr = Heap.allocate(rowPtrBytes) as isize*;
      zeroBytes(rowPtr as usize, rowPtrBytes);

      let m = this.rIdx.len;
      if (m == 0) {
        return new CsrMatrix(this.rows, this.cols, 0, rowPtr, 0 as isize*, 0 as f64*, true);
      }

      // Count entries per row in `rowPtr[r + 1]`.
      for (let i: isize = 0; i < m; i += 1) {
        let r = this.rIdx.getUnchecked(i);
        rowPtr[r + 1] += 1;
      }

      // Prefix sum to row offsets.
      for (let r: isize = 0; r < this.rows; r += 1) {
        rowPtr[r + 1] += rowPtr[r];
      }

      // Scatter triplets into row-grouped temporary buffers.
      let tmpCol = Heap.allocate((m as usize) * sizeof(isize)) as isize*;
      let tmpVal = Heap.allocate((m as usize) * sizeof(f64)) as f64*;
      let cursor = Heap.allocate((this.rows as usize) * sizeof(isize)) as isize*;
      for (let r: isize = 0; r < this.rows; r += 1) {
        cursor[r] = rowPtr[r];
      }
      for (let i: isize = 0; i < m; i += 1) {
        let r = this.rIdx.getUnchecked(i);
        let dst = cursor[r];
        tmpCol[dst] = this.cIdx.getUnchecked(i);
        tmpVal[dst] = this.vals.getUnchecked(i);
        cursor[r] = dst + 1;
      }
      Heap.deallocate(cursor as usize);

      // Sort each row by column index and count unique `(r, c)` entries.
      let uniqueNnz: isize = 0;
      for (let r: isize = 0; r < this.rows; r += 1) {
        let start = rowPtr[r];
        let end = rowPtr[r + 1];
        if (start < end) {
          sortRowByCol(tmpCol, tmpVal, start, end);
          uniqueNnz += 1;
          let prevCol = tmpCol[start];
          for (let k: isize = start + 1; k < end; k += 1) {
            let col = tmpCol[k];
            if (col != prevCol) {
              uniqueNnz += 1;
              prevCol = col;
            }
          }
        }
      }

      // Compact sorted rows into exact-sized CSR arrays, summing duplicates.
      let colIdx = Heap.allocate((uniqueNnz as usize) * sizeof(isize)) as isize*;
      let values = Heap.allocate((uniqueNnz as usize) * sizeof(f64)) as f64*;
      let writePos: isize = 0;
      let start = rowPtr[0];
      rowPtr[0] = 0;
      for (let r: isize = 0; r < this.rows; r += 1) {
        let end = rowPtr[r + 1];
        if (start < end) {
          let curCol = tmpCol[start];
          let curVal = tmpVal[start];
          for (let k: isize = start + 1; k < end; k += 1) {
            let col = tmpCol[k];
            if (col == curCol) {
              curVal += tmpVal[k];
            } else {
              colIdx[writePos] = curCol;
              values[writePos] = curVal;
              writePos += 1;
              curCol = col;
              curVal = tmpVal[k];
            }
          }
          colIdx[writePos] = curCol;
          values[writePos] = curVal;
          writePos += 1;
        }
        start = end;
        rowPtr[r + 1] = writePos;
      }

      Heap.deallocate(tmpCol as usize);
      Heap.deallocate(tmpVal as usize);

      return new CsrMatrix(this.rows, this.cols, uniqueNnz, rowPtr, colIdx, values, true);
    }
  }
}

// Sparse matrix-vector multiply: `y = A * x`. Caller must ensure `y` does not alias `x`.
export function spmv(a: CsrMatrix, x: f64*, y: f64*): void {
  let rows = a.rows;
  if (rows <= 0) return;
  let rowPtr = a.rowPtr;
  let colIdx = a.colIdx;
  let values = a.values;
  unsafe {
    for (let r: isize = 0; r < rows; r += 1) {
      let sum = 0.0;
      let start = rowPtr[r];
      let end = rowPtr[r + 1];
      for (let k: isize = start; k < end; k += 1) {
        sum += values[k] * x[colIdx[k]];
      }
      y[r] = sum;
    }
  }
}

// Conjugate Gradient solver for symmetric positive definite (SPD) systems `A * x = b`.
// `scratch` must have length >= 3 * n (`r, p, ap`).
export function solveCg(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  scratch: f64*,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  let n = a.rows;
  if (n <= 0 || a.cols != n || maxIters < 0) {
    return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: false };
  }

  let r = &scratch[0];
  let p = &scratch[n];
  let ap = &scratch[2 * n];

  unsafe {
    // r0 = b - A * x0, p0 = r0
    spmv(a, x, ap);
    for (let i: isize = 0; i < n; i += 1) {
      let ri = b[i] - ap[i];
      r[i] = ri;
      p[i] = ri;
    }

    let rsOld = dotF64(r, r, n);
    let resNorm = sqrt(rsOld);
    if (!isFiniteF64(resNorm)) {
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: false };
    }
    if (resNorm <= tol) {
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: true };
    }

    for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
      spmv(a, p, ap);
      let pAp = dotF64(p, ap, n);
      if (!isFiniteF64(pAp) || abs(pAp) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      let alpha = rsOld / pAp;
      if (!isFiniteF64(alpha)) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }

      for (let i: isize = 0; i < n; i += 1) {
        x[i] += alpha * p[i];
        r[i] -= alpha * ap[i];
      }

      let rsNew = dotF64(r, r, n);
      resNorm = sqrt(rsNew);
      if (!isFiniteF64(resNorm)) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      if (resNorm <= tol) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: true };
      }
      if (abs(rsOld) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }

      let beta = rsNew / rsOld;
      for (let i: isize = 0; i < n; i += 1) {
        p[i] = r[i] + beta * p[i];
      }
      rsOld = rsNew;
    }

    return IterativeSolveResult { iters: maxIters, residualNorm: resNorm, converged: false };
  }
}

// BiCGSTAB solver for non-symmetric sparse linear systems `A * x = b`.
// `scratch` must have length >= 6 * n (`r, rHat, p, v, s, t`).
export function solveBiCgStab(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  scratch: f64*,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  let n = a.rows;
  if (n <= 0 || a.cols != n || maxIters < 0) {
    return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: false };
  }

  let r = &scratch[0];
  let rHat = &scratch[n];
  let p = &scratch[2 * n];
  let v = &scratch[3 * n];
  let s = &scratch[4 * n];
  let t = &scratch[5 * n];

  unsafe {
    // r0 = b - A * x0, rHat = r0, p0 = v0 = 0
    spmv(a, x, v);
    for (let i: isize = 0; i < n; i += 1) {
      let ri = b[i] - v[i];
      r[i] = ri;
      rHat[i] = ri;
      p[i] = 0.0;
      v[i] = 0.0;
    }

    let resNorm = sqrt(dotF64(r, r, n));
    if (!isFiniteF64(resNorm)) {
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: false };
    }
    if (resNorm <= tol) {
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: true };
    }

    let rhoPrev = 1.0;
    let alpha = 1.0;
    let omega = 1.0;

    for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
      let rho = dotF64(rHat, r, n);
      if (!isFiniteF64(rho) || abs(rho) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }

      if (iter == 1) {
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = r[i];
        }
      } else {
        if (abs(rhoPrev) <= BREAKDOWN_EPS || abs(omega) <= BREAKDOWN_EPS) {
          return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
        }
        let beta = (rho / rhoPrev) * (alpha / omega);
        if (!isFiniteF64(beta)) {
          return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
        }
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = r[i] + beta * (p[i] - omega * v[i]);
        }
      }

      spmv(a, p, v);
      let rHatV = dotF64(rHat, v, n);
      if (!isFiniteF64(rHatV) || abs(rHatV) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }

      alpha = rho / rHatV;
      if (!isFiniteF64(alpha)) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }

      for (let i: isize = 0; i < n; i += 1) {
        s[i] = r[i] - alpha * v[i];
      }

      let sNorm = sqrt(dotF64(s, s, n));
      if (!isFiniteF64(sNorm)) {
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: false };
      }
      if (sNorm <= tol) {
        for (let i: isize = 0; i < n; i += 1) {
          x[i] += alpha * p[i];
        }
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: true };
      }

      spmv(a, s, t);
      let tt = dotF64(t, t, n);
      if (!isFiniteF64(tt) || abs(tt) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: false };
      }

      omega = dotF64(t, s, n) / tt;
      if (!isFiniteF64(omega)) {
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: false };
      }

      for (let i: isize = 0; i < n; i += 1) {
        x[i] += alpha * p[i] + omega * s[i];
        r[i] = s[i] - omega * t[i];
      }

      resNorm = sqrt(dotF64(r, r, n));
      if (!isFiniteF64(resNorm)) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      if (resNorm <= tol) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: true };
      }
      if (abs(omega) <= BREAKDOWN_EPS) {
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      rhoPrev = rho;
    }

    return IterativeSolveResult { iters: maxIters, residualNorm: resNorm, converged: false };
  }
}
