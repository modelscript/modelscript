// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Gilbert-Peierls Left-Looking Sparse LU Factorization.
 *
 * Implements high-performance sparse LU decomposition with partial pivoting
 * for Compressed Column Storage (CCS) matrices in WebAssembly linear memory and typed arrays,
 * with automatic fallback to SIMD dense LU.
 *
 * Academic Citations:
 *   - Gilbert, J. R., & Peierls, T. (1988). "Sparse partial pivoting in time proportional
 *     to arithmetic operations." SIAM Journal on Scientific and Statistical Computing, 9(5),
 *     pp. 862–874. DOI: 10.1137/0909058.
 *   - Davis, T. A. (2006). Direct Methods for Sparse Linear Systems. SIAM.
 *     ISBN: 978-0-898716-13-9. (CSparse / KLU Sparse Factorization Algorithms)
 */

import { getDefaultWasmExports } from "../dae/wasm_dae.js";
import { luFactor, luSolve } from "./wasm_gaussian.js";

/**
 * Numerical Compressed Column Storage (CCS) sparse matrix with 64-bit float values.
 */
export interface SparseCCSMatrix {
  nRows: number;
  nCols: number;
  colPtr: Int32Array;
  rowIndices: Int32Array;
  values: Float64Array;
  nnz: number;
}

/**
 * Precomputed Gilbert-Peierls Sparse LU factorized structure (P * A * Q = L * U).
 */
export interface SparseLU {
  n: number;
  lColPtr: Int32Array;
  lRowIndices: Int32Array;
  lValues: Float64Array;
  uColPtr: Int32Array;
  uRowIndices: Int32Array;
  uValues: Float64Array;
  uDiagInv: Float64Array;
  perm: Int32Array;
  permInv: Int32Array;
  colPerm?: Int32Array | undefined;
  scratchY: Float64Array;
  /** Pre-allocated workspace vector for zero-GC in-place numerical refactorization. */
  scratchX?: Float64Array | undefined;
  /** True when L and U retain all structurally reachable slots for fast in-place refactorization. */
  hasSymbolicPattern?: boolean | undefined;
}

/** Backwards-compatible alias for SparseLU factors. */
export type SparseLUFactors = SparseLU;

/**
 * Symbolic analysis and pre-allocated factor structure for repeated in-place numerical refactorizations
 * of matrices sharing a static sparsity pattern (e.g., Newton-Raphson power flow & EMT switching).
 */
export type SparseSymbolicAnalysis = SparseLU;

export interface SparseLuOptions {
  /** Whether to perturb near-zero pivots (< 1e-14) to 1e-6 instead of returning null. */
  allowPerturbation?: boolean | undefined;
  /** Whether to apply Approximate Minimum Degree (AMD / Tinney-2) column pre-ordering. Default: true for n >= 48. */
  useAmdOrdering?: boolean | undefined;
  /** Optional precomputed column permutation Q of length n. */
  colPerm?: Int32Array | undefined;
  /** Threshold partial pivoting tolerance in (0, 1]. Default: 0.1 when AMD ordering is active, 1.0 otherwise. */
  pivotThreshold?: number | undefined;
  /** Retain all structurally reachable slots in L and U to enable O(nnz) zero-allocation refactorization. */
  keepStructuralPattern?: boolean | undefined;
}

export interface FactorizedLinearSolver {
  isSparse: boolean;
  solve(rhs: Float64Array): void;
}

/**
 * Zero-GC Triplet (COO) sparse matrix accumulator that converts directly to Compressed Column Storage (CCS)
 * in O(n + nnz) time without allocating an N x N dense buffer. Duplicate (row, col) entries are summed.
 */
export class SparseTripletBuilder {
  public readonly nRows: number;
  public readonly nCols: number;
  private rows: Int32Array;
  private cols: Int32Array;
  private vals: Float64Array;
  private count = 0;

  constructor(nRows: number, nCols: number, initialCapacity = Math.max(64, 6 * Math.max(nRows, nCols))) {
    this.nRows = nRows;
    this.nCols = nCols;
    const cap = Math.max(16, initialCapacity);
    this.rows = new Int32Array(cap);
    this.cols = new Int32Array(cap);
    this.vals = new Float64Array(cap);
  }

  public clear(): void {
    this.count = 0;
  }

  public get length(): number {
    return this.count;
  }

  public add(row: number, col: number, value: number): void {
    if (Math.abs(value) <= 1e-16) return;
    if (row < 0 || row >= this.nRows || col < 0 || col >= this.nCols) return;
    this.addStructural(row, col, value);
  }

  /**
   * Appends a triplet entry unconditionally (preserving structural zeros when assembling fixed-pattern matrices).
   */
  public addStructural(row: number, col: number, value: number): void {
    if (row < 0 || row >= this.nRows || col < 0 || col >= this.nCols) return;
    const idx = this.count;
    if (idx >= this.rows.length) {
      const nextCap = this.rows.length * 2;
      const nextRows = new Int32Array(nextCap);
      const nextCols = new Int32Array(nextCap);
      const nextVals = new Float64Array(nextCap);
      nextRows.set(this.rows);
      nextCols.set(this.cols);
      nextVals.set(this.vals);
      this.rows = nextRows;
      this.cols = nextCols;
      this.vals = nextVals;
    }
    this.rows[idx] = row;
    this.cols[idx] = col;
    this.vals[idx] = value;
    this.count = idx + 1;
  }

  /**
   * Compresses accumulated triplets into a deduplicated, row-sorted CCS matrix in O(nCols + nRows + nnz) time
   * using contiguous typed arrays with zero JS array allocations.
   */
  public toCCS(tol = 1e-15): SparseCCSMatrix {
    const nRows = this.nRows;
    const nCols = this.nCols;
    const m = this.count;

    // 1. Bucket triplets by column using counting sort
    const colCounts = new Int32Array(nCols + 1);
    for (let k = 0; k < m; k++) {
      colCounts[this.cols[k]! + 1]!++;
    }
    for (let c = 0; c < nCols; c++) {
      colCounts[c + 1] = colCounts[c + 1]! + colCounts[c]!;
    }

    const sortedRows = new Int32Array(m);
    const sortedVals = new Float64Array(m);
    const cursor = new Int32Array(colCounts);
    for (let k = 0; k < m; k++) {
      const c = this.cols[k]!;
      const dest = cursor[c]!;
      cursor[c] = dest + 1;
      sortedRows[dest] = this.rows[k]!;
      sortedVals[dest] = this.vals[k]!;
    }

    // 2. Deduplicate and sum entries within each column, sorting row indices
    const colPtr = new Int32Array(nCols + 1);
    const rowWorkspace = new Float64Array(nRows);
    const rowMarker = new Int32Array(nRows).fill(-1);
    const activeRows = new Int32Array(nRows);

    const outRowsBuf = new Int32Array(m);
    const outValsBuf = new Float64Array(m);
    let outPos = 0;

    for (let c = 0; c < nCols; c++) {
      colPtr[c] = outPos;
      const start = colCounts[c]!;
      const end = colCounts[c + 1]!;
      let nActive = 0;

      for (let p = start; p < end; p++) {
        const r = sortedRows[p]!;
        const v = sortedVals[p]!;
        if (rowMarker[r] !== c) {
          rowMarker[r] = c;
          rowWorkspace[r] = v;
          activeRows[nActive++] = r;
        } else {
          rowWorkspace[r] = rowWorkspace[r]! + v;
        }
      }

      // Sort active rows in ascending order for canonical CCS layout
      const sub = activeRows.subarray(0, nActive);
      sub.sort();

      for (let k = 0; k < nActive; k++) {
        const r = sub[k]!;
        const v = rowWorkspace[r]!;
        if (Math.abs(v) > tol) {
          outRowsBuf[outPos] = r;
          outValsBuf[outPos] = v;
          outPos++;
        }
      }
    }
    colPtr[nCols] = outPos;

    return {
      nRows,
      nCols,
      colPtr,
      rowIndices: outRowsBuf.subarray(0, outPos),
      values: outValsBuf.subarray(0, outPos),
      nnz: outPos,
    };
  }

  /**
   * Compresses accumulated triplets into a canonical CCS matrix and returns an index map `tripletToCcsIdx`
   * so subsequent iterations with the same triplet sequence can update `ccs.values` in-place in O(m) time.
   */
  public buildCCSWithMap(): { ccs: SparseCCSMatrix; tripletToCcsIdx: Int32Array } {
    const nRows = this.nRows;
    const nCols = this.nCols;
    const m = this.count;

    const colCounts = new Int32Array(nCols + 1);
    for (let k = 0; k < m; k++) {
      colCounts[this.cols[k]! + 1]!++;
    }
    for (let c = 0; c < nCols; c++) {
      colCounts[c + 1] = colCounts[c + 1]! + colCounts[c]!;
    }

    const sortedRows = new Int32Array(m);
    const sortedVals = new Float64Array(m);
    const sortedOrigIdx = new Int32Array(m);
    const cursor = new Int32Array(colCounts);
    for (let k = 0; k < m; k++) {
      const c = this.cols[k]!;
      const dest = cursor[c]!;
      cursor[c] = dest + 1;
      sortedRows[dest] = this.rows[k]!;
      sortedVals[dest] = this.vals[k]!;
      sortedOrigIdx[dest] = k;
    }

    const colPtr = new Int32Array(nCols + 1);
    const rowMarker = new Int32Array(nRows).fill(-1);
    const rowToCcsPos = new Int32Array(nRows);
    const activeRows = new Int32Array(nRows);

    const outRowsBuf = new Int32Array(m);
    const outValsBuf = new Float64Array(m);
    const tripletToCcsIdx = new Int32Array(m);
    let outPos = 0;

    for (let c = 0; c < nCols; c++) {
      colPtr[c] = outPos;
      const start = colCounts[c]!;
      const end = colCounts[c + 1]!;
      let nActive = 0;

      for (let p = start; p < end; p++) {
        const r = sortedRows[p]!;
        if (rowMarker[r] !== c) {
          rowMarker[r] = c;
          activeRows[nActive++] = r;
        }
      }

      const sub = activeRows.subarray(0, nActive);
      sub.sort();

      for (let k = 0; k < nActive; k++) {
        const r = sub[k]!;
        const ccsIdx = outPos + k;
        outRowsBuf[ccsIdx] = r;
        rowToCcsPos[r] = ccsIdx;
      }

      for (let p = start; p < end; p++) {
        const r = sortedRows[p]!;
        const ccsIdx = rowToCcsPos[r]!;
        outValsBuf[ccsIdx] = outValsBuf[ccsIdx]! + sortedVals[p]!;
        tripletToCcsIdx[sortedOrigIdx[p]!] = ccsIdx;
      }

      outPos += nActive;
    }
    colPtr[nCols] = outPos;

    return {
      ccs: {
        nRows,
        nCols,
        colPtr,
        rowIndices: outRowsBuf.subarray(0, outPos),
        values: outValsBuf.subarray(0, outPos),
        nnz: outPos,
      },
      tripletToCcsIdx,
    };
  }

  /**
   * Accumulates the current triplets directly into an existing `ccs.values` buffer using `tripletToCcsIdx`
   * with zero memory allocations. Returns false if the triplet count has changed.
   */
  public updateCCSValues(ccs: SparseCCSMatrix, tripletToCcsIdx: Int32Array): boolean {
    const m = this.count;
    if (m !== tripletToCcsIdx.length) return false;
    const vals = ccs.values;
    vals.fill(0.0);
    const tVals = this.vals;
    for (let k = 0; k < m; k++) {
      const dest = tripletToCcsIdx[k]!;
      vals[dest] = vals[dest]! + tVals[k]!;
    }
    return true;
  }
}

interface SparseLuWasmExports {
  memory: WebAssembly.Memory;
  __new?: (size: number, id: number) => number;
  __pin?: (ptr: number) => number;
  computeAmdOrderingWasm?: (n: number, colPtrPtr: number, rowIndPtr: number, outPermPtr: number) => void;
  flatSparseLuFree?: (luPtr: number) => void;
  flatSparseLuAlloc?: (n: number, lLen: number, uLen: number, colPermPtr: number, hasSymbolic: number) => number;
  flatSparseLuFactor?: (
    n: number,
    nnz: number,
    colPtrPtr: number,
    rowPtr: number,
    valPtr: number,
    colPermArg: number,
    allowPerturbation: number,
    pivotThreshold: number,
    keepStructural: number,
  ) => number;
  flatSparseLuGetMeta?: (luPtr: number, metaPtr: number) => void;
  flatSparseLuRefactorize?: (
    luPtr: number,
    colPtrPtr: number,
    rowPtr: number,
    valPtr: number,
    allowPerturbation: number,
    maxGrowth: number,
  ) => number;
  flatSparseLuSolve?: (luPtr: number, bPtr: number, xPtr: number) => boolean | number;
}

interface SparseLuWasmScratch {
  wasm: SparseLuWasmExports;
  capN: number;
  capNnz: number;
  colPtrPtr: number;
  rowPtr: number;
  valPtr: number;
  colPermPtr: number;
  bPtr: number;
  xPtr: number;
  metaPtr: number;
}

let sparseLuScratch: SparseLuWasmScratch | null = null;
const sparseLuWasmHandles = new WeakMap<SparseLU, { wasm: SparseLuWasmExports; luPtr: number }>();
const sparseLuFinalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<{ wasm: SparseLuWasmExports; luPtr: number }>(({ wasm, luPtr }) => {
        if (typeof wasm?.flatSparseLuFree === "function") {
          try {
            wasm.flatSparseLuFree(luPtr);
          } catch {
            // ignore if WASM instance already torn down
          }
        }
      })
    : null;

function ensureSparseLuScratch(wasm: SparseLuWasmExports | null, n: number, nnz: number): SparseLuWasmScratch | null {
  if (!wasm || typeof wasm.__new !== "function") return null;
  if (sparseLuScratch && sparseLuScratch.wasm === wasm && sparseLuScratch.capN >= n && sparseLuScratch.capNnz >= nnz) {
    return sparseLuScratch;
  }
  const capN = Math.max(n, 128);
  const capNnz = Math.max(nnz, 1024);
  const newFn = wasm.__new;
  const alloc = (bytes: number): number => {
    const ptr = newFn(bytes, 0);
    if (typeof wasm.__pin === "function") wasm.__pin(ptr);
    return ptr;
  };
  sparseLuScratch = {
    wasm,
    capN,
    capNnz,
    colPtrPtr: alloc((capN + 1) * 4),
    rowPtr: alloc(capNnz * 4),
    valPtr: alloc(capNnz * 8),
    colPermPtr: alloc(capN * 4),
    bPtr: alloc(capN * 8),
    xPtr: alloc(capN * 8),
    metaPtr: alloc(12 * 4),
  };
  return sparseLuScratch;
}

function ensureSparseLuHandle(lu: SparseLU): { wasm: SparseLuWasmExports; luPtr: number } {
  const existing = sparseLuWasmHandles.get(lu);
  if (existing) return existing;

  const wasm = getDefaultWasmExports() as SparseLuWasmExports | null;
  if (!wasm || typeof wasm.flatSparseLuAlloc !== "function" || typeof wasm.flatSparseLuGetMeta !== "function") {
    throw new Error("WASM sparse LU handle missing and flatSparseLuAlloc kernel is not available");
  }
  const n = lu.n;
  const lLen = lu.lValues.length;
  const uLen = lu.uValues.length;
  const s = ensureSparseLuScratch(wasm, n, Math.max(lLen, uLen));
  if (!s) {
    throw new Error("WASM sparse LU scratch allocation failed; ensure runtime WASM exports __new");
  }

  let colPermArg = 0;
  if (lu.colPerm && n > 0) {
    new Int32Array(wasm.memory.buffer, s.colPermPtr, n).set(lu.colPerm.subarray(0, n));
    colPermArg = s.colPermPtr;
  }
  const luPtr = wasm.flatSparseLuAlloc(n, lLen, uLen, colPermArg, lu.hasSymbolicPattern ? 1 : 0);
  if (luPtr === 0) {
    throw new Error("WASM flatSparseLuAlloc failed");
  }

  wasm.flatSparseLuGetMeta(luPtr, s.metaPtr);
  const buf = wasm.memory.buffer;
  const meta = new Uint32Array(buf, s.metaPtr, 12);
  new Int32Array(buf, meta[3]!, n + 1).set(lu.lColPtr.subarray(0, n + 1));
  if (lLen > 0) {
    new Int32Array(buf, meta[4]!, lLen).set(lu.lRowIndices.subarray(0, lLen));
    new Float64Array(buf, meta[5]!, lLen).set(lu.lValues.subarray(0, lLen));
  }
  new Int32Array(buf, meta[6]!, n + 1).set(lu.uColPtr.subarray(0, n + 1));
  if (uLen > 0) {
    new Int32Array(buf, meta[7]!, uLen).set(lu.uRowIndices.subarray(0, uLen));
    new Float64Array(buf, meta[8]!, uLen).set(lu.uValues.subarray(0, uLen));
  }
  if (n > 0) {
    new Float64Array(buf, meta[9]!, n).set(lu.uDiagInv.subarray(0, n));
    new Int32Array(buf, meta[10]!, n).set(lu.perm.subarray(0, n));
    new Int32Array(buf, meta[11]!, n).set(lu.permInv.subarray(0, n));
  }

  const handle = { wasm, luPtr };
  sparseLuWasmHandles.set(lu, handle);
  sparseLuFinalizer?.register(lu, handle);
  return handle;
}

/**
 * Computes a Tinney Scheme-2 / Approximate Minimum Degree (AMD) column ordering permutation `colPerm`
 * on the symmetrized sparsity pattern |A| + |A|^T to minimize LU fill-in on power grid and circuit matrices.
 */
export function computeAmdOrdering(A: SparseCCSMatrix): Int32Array {
  const n = A.nCols;
  const colPerm = new Int32Array(n);
  if (n <= 4) {
    for (let i = 0; i < n; i++) colPerm[i] = i;
    return colPerm;
  }

  const wasm = getDefaultWasmExports() as SparseLuWasmExports | null;
  if (!wasm || typeof wasm.computeAmdOrderingWasm !== "function") {
    throw new Error("WASM computeAmdOrderingWasm kernel not available; ensure runtime WASM is initialized");
  }
  const nnz = Math.min(A.rowIndices.length, Math.max(A.nnz, A.colPtr[n] ?? 0));
  const s = ensureSparseLuScratch(wasm, n, nnz);
  if (!s) {
    throw new Error("WASM sparse LU scratch allocation failed; ensure runtime WASM exports __new");
  }

  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (nnz > 0) {
    new Int32Array(buf, s.rowPtr, nnz).set(A.rowIndices.subarray(0, nnz));
  }
  wasm.computeAmdOrderingWasm(n, s.colPtrPtr, s.rowPtr, s.colPermPtr);
  colPerm.set(new Int32Array(wasm.memory.buffer, s.colPermPtr, n));
  return colPerm;
}

/**
 * Converts a dense square matrix Float64Array[] to a Compressed Column Storage (CCS) matrix.
 */
export function denseToCCS(dense: Float64Array[], n: number, tol = 1e-15): SparseCCSMatrix {
  let nnz = 0;
  for (let r = 0; r < n; r++) {
    const row = dense[r];
    if (!row) continue;
    for (let c = 0; c < n; c++) {
      if (Math.abs(row[c] ?? 0) > tol) nnz++;
    }
  }

  const colPtr = new Int32Array(n + 1);
  const rowIndices = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  let pos = 0;

  for (let col = 0; col < n; col++) {
    colPtr[col] = pos;
    for (let row = 0; row < n; row++) {
      const val = dense[row]?.[col] ?? 0;
      if (Math.abs(val) > tol) {
        rowIndices[pos] = row;
        values[pos] = val;
        pos++;
      }
    }
  }
  colPtr[n] = pos;

  return {
    nRows: n,
    nCols: n,
    colPtr,
    rowIndices,
    values,
    nnz,
  };
}

/**
 * Converts a contiguous row-major flat 1D Float64Array (n x n) to a Compressed Column Storage (CCS) matrix.
 */
export function flatToCCS(A: Float64Array, n: number, tol = 1e-15): SparseCCSMatrix {
  let nnz = 0;
  const total = n * n;
  for (let i = 0; i < total; i++) {
    if (Math.abs(A[i] ?? 0) > tol) nnz++;
  }

  const colPtr = new Int32Array(n + 1);
  const rowIndices = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  let pos = 0;

  for (let col = 0; col < n; col++) {
    colPtr[col] = pos;
    for (let row = 0; row < n; row++) {
      const val = A[row * n + col] ?? 0;
      if (Math.abs(val) > tol) {
        rowIndices[pos] = row;
        values[pos] = val;
        pos++;
      }
    }
  }
  colPtr[n] = pos;

  return {
    nRows: n,
    nCols: n,
    colPtr,
    rowIndices,
    values,
    nnz,
  };
}

/**
 * Gilbert-Peierls left-looking Sparse LU Factorization with Reachability DFS (`cs_spsolve`),
 * Threshold Partial Pivoting, and optional Tinney-2 / AMD Column Ordering.
 * Computes P * A * Q = L * U in time proportional to arithmetic operations O(flops + nnz(L+U))
 * using WebAssembly linear memory buffers.
 *
 * @param A Sparse CCS matrix
 * @param allowPerturbationOrOptions Boolean perturbation flag or SparseLuOptions object
 * @returns SparseLU factors or null if singular (when perturbation is disabled)
 */
export function sparseLuFactor(
  A: SparseCCSMatrix,
  allowPerturbationOrOptions: boolean | SparseLuOptions = true,
): SparseLU | null {
  const n = A.nCols;
  const opts: SparseLuOptions =
    typeof allowPerturbationOrOptions === "boolean"
      ? { allowPerturbation: allowPerturbationOrOptions }
      : allowPerturbationOrOptions;

  const allowPerturbation = opts.allowPerturbation ?? true;
  const useAmd = opts.useAmdOrdering ?? n >= 48;
  const colPerm = opts.colPerm ?? (useAmd ? computeAmdOrdering(A) : undefined);
  const pivotThreshold = opts.pivotThreshold ?? (colPerm ? 0.1 : 1.0);
  const keepStructural = opts.keepStructuralPattern ?? false;

  const wasm = getDefaultWasmExports() as SparseLuWasmExports | null;
  if (!wasm || typeof wasm.flatSparseLuFactor !== "function" || typeof wasm.flatSparseLuGetMeta !== "function") {
    throw new Error("WASM flatSparseLuFactor kernel not available; ensure runtime WASM is initialized");
  }
  const nnz = A.nnz;
  const s = ensureSparseLuScratch(wasm, n, nnz);
  if (!s) {
    throw new Error("WASM sparse LU scratch allocation failed; ensure runtime WASM exports __new");
  }

  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (nnz > 0) {
    new Int32Array(buf, s.rowPtr, nnz).set(A.rowIndices.subarray(0, nnz));
    new Float64Array(buf, s.valPtr, nnz).set(A.values.subarray(0, nnz));
  }
  let colPermArg = 0;
  if (colPerm && n > 0) {
    new Int32Array(buf, s.colPermPtr, n).set(colPerm.subarray(0, n));
    colPermArg = s.colPermPtr;
  }
  const luPtr: number = wasm.flatSparseLuFactor(
    n,
    nnz,
    s.colPtrPtr,
    s.rowPtr,
    s.valPtr,
    colPermArg,
    allowPerturbation ? 1 : 0,
    pivotThreshold,
    keepStructural ? 1 : 0,
  );
  if (luPtr === 0) return null;

  wasm.flatSparseLuGetMeta(luPtr, s.metaPtr);
  const outBuf = wasm.memory.buffer;
  const meta = new Uint32Array(outBuf, s.metaPtr, 12);
  const lLen = meta[1]!;
  const uLen = meta[2]!;

  const lColPtr = new Int32Array(n + 1);
  lColPtr.set(new Int32Array(outBuf, meta[3]!, n + 1));
  const lRowIndices = new Int32Array(lLen);
  const lValues = new Float64Array(lLen);
  if (lLen > 0) {
    lRowIndices.set(new Int32Array(outBuf, meta[4]!, lLen));
    lValues.set(new Float64Array(outBuf, meta[5]!, lLen));
  }

  const uColPtr = new Int32Array(n + 1);
  uColPtr.set(new Int32Array(outBuf, meta[6]!, n + 1));
  const uRowIndices = new Int32Array(uLen);
  const uValues = new Float64Array(uLen);
  if (uLen > 0) {
    uRowIndices.set(new Int32Array(outBuf, meta[7]!, uLen));
    uValues.set(new Float64Array(outBuf, meta[8]!, uLen));
  }

  const uDiagInv = new Float64Array(n);
  const perm = new Int32Array(n);
  const permInv = new Int32Array(n);
  if (n > 0) {
    uDiagInv.set(new Float64Array(outBuf, meta[9]!, n));
    perm.set(new Int32Array(outBuf, meta[10]!, n));
    permInv.set(new Int32Array(outBuf, meta[11]!, n));
  }

  const luObj: SparseLU = {
    n,
    lColPtr,
    lRowIndices,
    lValues,
    uColPtr,
    uRowIndices,
    uValues,
    uDiagInv,
    perm,
    permInv,
    colPerm,
    scratchY: new Float64Array(n),
    hasSymbolicPattern: keepStructural,
  };
  const handle = { wasm, luPtr };
  sparseLuWasmHandles.set(luObj, handle);
  sparseLuFinalizer?.register(luObj, handle);
  return luObj;
}

/**
 * Performs combined symbolic reachability analysis, AMD ordering, threshold pivoting, and initial numerical
 * factorization, retaining all structurally reachable slots in L and U so subsequent iterations can invoke
 * `sparseLuRefactorize(A, analysis)` in-place with zero memory allocations.
 */
export function sparseLuAnalyze(A: SparseCCSMatrix, options: SparseLuOptions = {}): SparseSymbolicAnalysis | null {
  return sparseLuFactor(A, { ...options, keepStructuralPattern: true });
}

/**
 * Re-computes numerical L and U factor values in-place inside `lu` for a matrix `A` with the same sparsity
 * pattern, reusing the symbolic elimination order (`uRowIndices` / `lRowIndices`), row permutation (`permInv`),
 * and column permutation (`colPerm`) in WASM linear memory without re-running DFS reachability.
 *
 * Automatically checks for numerical pivot stability and off-diagonal growth; returns `false` if re-pivoting
 * via `sparseLuAnalyze` / `sparseLuFactor` is required.
 */
export function sparseLuRefactorize(
  A: SparseCCSMatrix,
  lu: SparseLU,
  options: { allowPerturbation?: boolean; maxMultiplierGrowth?: number } = {},
): boolean {
  if (!lu.hasSymbolicPattern) {
    return false;
  }
  const n = lu.n;
  if (A.nCols !== n) return false;

  const allowPerturbation = options.allowPerturbation ?? false;
  const maxGrowth = options.maxMultiplierGrowth ?? 1e4;

  const handle = ensureSparseLuHandle(lu);
  const wasm = handle.wasm;
  if (typeof wasm.flatSparseLuRefactorize !== "function") {
    throw new Error("WASM flatSparseLuRefactorize kernel not available; ensure runtime WASM is initialized");
  }

  const nnz = A.nnz;
  const s = ensureSparseLuScratch(wasm, n, nnz);
  if (!s) {
    throw new Error("WASM sparse LU scratch allocation failed; ensure runtime WASM exports __new");
  }

  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (nnz > 0) {
    new Int32Array(buf, s.rowPtr, nnz).set(A.rowIndices.subarray(0, nnz));
    new Float64Array(buf, s.valPtr, nnz).set(A.values.subarray(0, nnz));
  }
  const ok = Boolean(
    wasm.flatSparseLuRefactorize(handle.luPtr, s.colPtrPtr, s.rowPtr, s.valPtr, allowPerturbation ? 1 : 0, maxGrowth),
  );
  if (ok && typeof wasm.flatSparseLuGetMeta === "function") {
    wasm.flatSparseLuGetMeta(handle.luPtr, s.metaPtr);
    const outBuf = wasm.memory.buffer;
    const meta = new Uint32Array(outBuf, s.metaPtr, 12);
    const lLen = meta[1]!;
    const uLen = meta[2]!;
    if (lLen > 0 && lu.lValues.length >= lLen) {
      lu.lValues.set(new Float64Array(outBuf, meta[5]!, lLen));
    }
    if (uLen > 0 && lu.uValues.length >= uLen) {
      lu.uValues.set(new Float64Array(outBuf, meta[8]!, uLen));
    }
    if (n > 0 && lu.uDiagInv.length >= n) {
      lu.uDiagInv.set(new Float64Array(outBuf, meta[9]!, n));
    }
  }
  return ok;
}

/**
 * Solves (P * A * Q) (Q^T * x) = L * U * (Q^T * x) = P * b using the precomputed Sparse LU factors
 * in WASM linear memory.
 */
export function sparseLuSolve(lu: SparseLU, b: Float64Array, outX?: Float64Array): Float64Array {
  const n = lu.n;
  const x = outX && outX.length >= n ? outX : new Float64Array(n);
  if (n === 0) return x;

  const handle = ensureSparseLuHandle(lu);
  const wasm = handle.wasm;
  if (typeof wasm.flatSparseLuSolve !== "function") {
    throw new Error("WASM flatSparseLuSolve kernel not available; ensure runtime WASM is initialized");
  }
  const s = ensureSparseLuScratch(wasm, n, 0);
  if (!s) {
    throw new Error("WASM sparse LU scratch allocation failed; ensure runtime WASM exports __new");
  }

  new Float64Array(wasm.memory.buffer, s.bPtr, n).set(b.subarray(0, n));
  wasm.flatSparseLuSolve(handle.luPtr, s.bPtr, s.xPtr);
  x.set(new Float64Array(wasm.memory.buffer, s.xPtr, n));
  return x;
}

/**
 * Solves a sparse linear system A * x = b directly from a SparseCCSMatrix in-place (overwriting b with x)
 * without allocating any dense N x N matrix.
 */
export function solveSparseCCS(A: SparseCCSMatrix, b: Float64Array, options?: SparseLuOptions): boolean {
  const lu = sparseLuFactor(A, options ?? { allowPerturbation: false });
  if (!lu) return false;
  const scratchX = new Float64Array(A.nCols);
  sparseLuSolve(lu, b, scratchX);
  b.set(scratchX);
  return true;
}

/**
 * Universal linear matrix factorization factory.
 * Automatically chooses between dense SIMD LU and Gilbert-Peierls Sparse LU
 * based on matrix dimension and sparsity pattern.
 */
export function factorizeLinearMatrix(
  W: Float64Array[],
  n: number,
  options: {
    linearSolver?: "auto" | "dense" | "sparse" | undefined;
    sparseThreshold?: number | undefined;
  } = {},
): FactorizedLinearSolver {
  const solverType = options.linearSolver ?? "auto";
  const sparseThreshold = options.sparseThreshold ?? 25;

  const useSparse = solverType === "sparse" || (solverType === "auto" && n >= sparseThreshold);

  if (useSparse) {
    const ccs = denseToCCS(W, n);
    const lu = sparseLuFactor(ccs);
    if (lu) {
      const scratchX = new Float64Array(n);
      return {
        isSparse: true,
        solve(rhs: Float64Array): void {
          sparseLuSolve(lu, rhs, scratchX);
          rhs.set(scratchX);
        },
      };
    }
  }

  // Fallback to dense LU
  const denseLu = luFactor(W, n);
  return {
    isSparse: false,
    solve(rhs: Float64Array): void {
      luSolve(denseLu, rhs);
    },
  };
}

/**
 * Solves a linear system A * x = b in-place (overwriting b with x),
 * automatically selecting between dense Gaussian elimination and Gilbert-Peierls Sparse LU
 * based on the matrix dimension.
 *
 * @param A Row-major flat Float64Array (n x n)
 * @param b Float64Array RHS vector of length n (overwritten with solution)
 * @param n Dimension of square matrix
 * @param options Configuration options
 * @returns true if solved successfully, false if singular
 */
export function solveLinearSystemSparse(
  A: Float64Array,
  b: Float64Array,
  n: number,
  options: {
    sparseThreshold?: number | undefined;
    linearSolver?: "auto" | "dense" | "sparse" | undefined;
  } = {},
): boolean {
  const solver = options.linearSolver ?? "auto";
  const threshold = options.sparseThreshold ?? 30;
  const useSparse = solver === "sparse" || (solver === "auto" && n >= threshold);

  if (useSparse) {
    const ccs = flatToCCS(A, n);
    const lu = sparseLuFactor(ccs, false);
    if (lu) {
      const scratchX = new Float64Array(n);
      sparseLuSolve(lu, b, scratchX);
      b.set(scratchX);
      return true;
    }
    // If sparse factorization reports singularity, fall back to dense check
  }

  // Dense LU with partial pivoting
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    let maxVal = Math.abs(A[i * n + i] ?? 0);
    for (let k = i + 1; k < n; k++) {
      const val = Math.abs(A[k * n + i] ?? 0);
      if (val > maxVal) {
        maxVal = val;
        maxRow = k;
      }
    }

    if (maxVal < 1e-12) return false;

    if (maxRow !== i) {
      for (let c = i; c < n; c++) {
        const tmpA = A[i * n + c] ?? 0;
        A[i * n + c] = A[maxRow * n + c] ?? 0;
        A[maxRow * n + c] = tmpA;
      }
      const tmpB = b[i] ?? 0;
      b[i] = b[maxRow] ?? 0;
      b[maxRow] = tmpB;
    }

    const pivot = A[i * n + i]!;
    for (let k = i + 1; k < n; k++) {
      const factor = (A[k * n + i] ?? 0) / pivot;
      for (let c = i; c < n; c++) {
        const curA = A[k * n + c] ?? 0;
        const subA = A[i * n + c] ?? 0;
        A[k * n + c] = curA - factor * subA;
      }
      const curB = b[k] ?? 0;
      const subB = b[i] ?? 0;
      b[k] = curB - factor * subB;
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i] ?? 0;
    for (let c = i + 1; c < n; c++) {
      sum -= (A[i * n + c] ?? 0) * (b[c] ?? 0);
    }
    const diag = A[i * n + i]!;
    b[i] = Math.abs(diag) > 1e-12 ? sum / diag : 0;
  }

  return true;
}
