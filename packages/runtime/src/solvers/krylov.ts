// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Preconditioned Iterative Krylov Subspace Solvers & Matrix-Free JFNK Engine.
 *
 * Implements Restarted Generalized Minimal Residual (`GMRES(m)`), Biconjugate Gradient
 * Stabilized (`BiCGStab`), Zero-Fill Incomplete LU (`ILU(0)`), Jacobi preconditioning,
 * and Matrix-Free Jacobian-Free Newton-Krylov (`JFNK`) nonlinear solvers.
 *
 * Academic Citations:
 * - Saad, Y., & Schultz, M. H. (1986). "GMRES: A generalized minimal residual algorithm for
 *   solving nonsymmetric linear systems." SIAM Journal on Scientific and Statistical Computing,
 *   7(3), 856-869. https://doi.org/10.1137/0907058
 * - van der Vorst, H. A. (1992). "Bi-CGSTAB: A fast and smoothly converging variant of Bi-CG
 *   for the solution of nonsymmetric linear systems." SIAM Journal on Scientific and Statistical
 *   Computing, 13(2), 631-644. https://doi.org/10.1137/0913035
 * - Saad, Y. (2003). Iterative Methods for Sparse Linear Systems (2nd ed.). SIAM.
 *   https://doi.org/10.1137/1.9780898718003
 * - Knoll, D. A., & Keyes, D. E. (2004). "Jacobian-free Newton-Krylov methods: a survey of
 *   approaches and applications." Journal of Computational Physics, 193(2), 357-397.
 *   https://doi.org/10.1016/j.jcp.2003.08.010
 */

import { getDefaultWasmExports } from "../dae/wasm_dae.js";
import type { SparseCCSMatrix } from "./sparse_lu.js";

// ─────────────────────────────────────────────────────────────────────────────
// Public Interfaces
// ─────────────────────────────────────────────────────────────────────────────

/** Abstract matrix-vector product operator: computes `out = A * v`. */
export type MatVecOperator = (v: Float64Array, out: Float64Array) => void;

/** Abstract preconditioner operator: computes `out = M^{-1} * r`. */
export type Preconditioner = (r: Float64Array, out: Float64Array) => void;

export interface KrylovOptions {
  /** Relative or absolute residual convergence tolerance (default: 1e-10). */
  tol?: number | undefined;
  /** Maximum total Krylov iterations (default: 200). */
  maxIter?: number | undefined;
  /** Restart dimension `m` for GMRES(m) (default: 30). */
  restart?: number | undefined;
  /** Optional right preconditioner `M^{-1}`. */
  preconditioner?: Preconditioner | undefined;
}

export interface KrylovResult {
  /** Solution vector `x`. */
  x: Float64Array;
  /** True if residual norm reached tolerance within `maxIter`. */
  converged: boolean;
  /** Total matrix-vector product iterations executed. */
  iterations: number;
  /** Final Euclidean residual norm `||b - A x||_2`. */
  residualNorm: number;
}

export interface ILU0Factorization {
  /** Matrix dimension `n`. */
  n: number;
  /** Compressed Sparse Row (CSR) row pointer array of length `n + 1`. */
  rowPtr: Int32Array;
  /** CSR column indices array of length `nnz`. */
  colIndices: Int32Array;
  /** Combined L (strictly lower, unit diagonal implied) and U (diagonal + strictly upper) values. */
  luValues: Float64Array;
  /** Index into `colIndices` / `luValues` of the diagonal entry `(i, i)` for each row `i`. */
  diagPtr: Int32Array;
  /** Scratch vector for forward substitution. */
  scratchY: Float64Array;
}

export interface ILUTOptions {
  /** Maximum fill-in entries retained per row in L and U (default: 15). */
  maxFill?: number | undefined;
  /** Relative drop tolerance τ scaled by row 2-norm (default: 1e-4). */
  dropTol?: number | undefined;
}

export interface ILUTFactorization {
  n: number;
  lRowPtr: Int32Array;
  lColIndices: Int32Array;
  lValues: Float64Array;
  uRowPtr: Int32Array;
  uColIndices: Int32Array;
  uValues: Float64Array;
  scratchY: Float64Array;
}

export interface AMGOptions {
  /** Strength-of-connection threshold θ ∈ (0, 1) (default: 0.25). */
  strengthThreshold?: number | undefined;
  /** Number of pre/post Gauss-Seidel smoothing sweeps (default: 2). */
  smoothingSweeps?: number | undefined;
  /** Maximum multigrid hierarchy levels (default: 4). */
  maxLevels?: number | undefined;
  /** Coarse-grid size cutoff for direct solve (default: 16). */
  coarseCutoff?: number | undefined;
}

export interface JFNKOptions {
  /** Nonlinear residual convergence tolerance `||F(x)||_2` (default: 1e-9). */
  tol?: number | undefined;
  /** Maximum outer Newton iterations (default: 25). */
  maxNewtonIter?: number | undefined;
  /** Inexact Newton relative forcing tolerance for inner GMRES (default: 1e-4). */
  krylovTol?: number | undefined;
  /** Maximum inner GMRES iterations per Newton step (default: 60). */
  maxKrylovIter?: number | undefined;
  /** GMRES restart dimension `m` (default: 25). */
  restart?: number | undefined;
  /** Optional right preconditioner `M^{-1}` for the Jacobian-vector operator. */
  preconditioner?: Preconditioner | undefined;
  /** Enable Armijo backtracking line search (default: true). */
  lineSearch?: boolean | undefined;
}

export interface JFNKResult {
  /** Converged state vector `x`. */
  x: Float64Array;
  /** True if nonlinear residual norm fell below `tol`. */
  converged: boolean;
  /** Outer Newton steps performed. */
  newtonIterations: number;
  /** Total inner Krylov matrix-vector products performed. */
  krylovIterations: number;
  /** Total nonlinear residual evaluations `F(x)` performed. */
  fEvals: number;
  /** Final nonlinear residual Euclidean norm `||F(x)||_2`. */
  residualNorm: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Vector & Matrix-Vector Helpers
// ─────────────────────────────────────────────────────────────────────────────

function vecDot(a: Float64Array, b: Float64Array): number {
  let sum = 0.0;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

function vecNorm2(a: Float64Array): number {
  return Math.sqrt(vecDot(a, a));
}

/**
 * Computes sparse matrix-vector product `out = A * v` for a Compressed Column Storage (CCS) matrix.
 */
export function ccsMatVec(A: SparseCCSMatrix, v: Float64Array, out: Float64Array): void {
  out.fill(0.0);
  const { nCols, colPtr, rowIndices, values } = A;
  for (let col = 0; col < nCols; col++) {
    const vj = v[col]!;
    if (vj === 0.0) continue;
    const start = colPtr[col]!;
    const end = colPtr[col + 1]!;
    for (let p = start; p < end; p++) {
      const row = rowIndices[p]!;
      out[row] = out[row]! + values[p]! * vj;
    }
  }
}

/**
 * Computes dense row-major matrix-vector product `out = A * v` via the WASM kernel.
 */
export function denseMatVec(A: Float64Array, n: number, v: Float64Array, out: Float64Array): void {
  if (n <= 0) return;
  const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
  if (!wasm || typeof wasm.denseMatVecWasm !== "function") {
    throw new Error("Krylov WASM runtime does not export 'denseMatVecWasm'.");
  }
  const s = ensureKrylovScratch(wasm, n, 0, n * n);
  const buf = wasm.memory.buffer;
  new Float64Array(buf, s.densePtr, n * n).set(A.subarray(0, n * n));
  new Float64Array(buf, s.bPtr, n).set(v.subarray(0, n));
  wasm.denseMatVecWasm(n, s.densePtr, s.bPtr, s.xPtr);
  out.set(new Float64Array(wasm.memory.buffer, s.xPtr, n));
}

function normalizeOperator(op: MatVecOperator | SparseCCSMatrix): MatVecOperator {
  if (typeof op === "function") return op;
  return (v, out) => ccsMatVec(op, v, out);
}

// ─────────────────────────────────────────────────────────────────────────────
// WASM Linear-Memory Bridge & Finalization Registries
// ─────────────────────────────────────────────────────────────────────────────

interface KrylovWasmExports {
  memory: WebAssembly.Memory;
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  __new?: (bytes: number, id: number) => number;
  __pin?: (ptr: number) => void;
  __unpin?: (ptr: number) => void;
  denseMatVecWasm?: (n: number, aPtr: number, xPtr: number, yPtr: number) => void;
  jacobiPrecondSetupWasm?: (
    n: number,
    colPtrPtr: number,
    rowIndPtr: number,
    valuesPtr: number,
    outInvDiagPtr: number,
  ) => void;
  jacobiDensePrecondSetupWasm?: (n: number, aPtr: number, outInvDiagPtr: number) => void;
  jacobiPrecondSolveWasm?: (n: number, invDiagPtr: number, rPtr: number, zPtr: number) => void;
  ilu0FreeWasm?: (iluPtr: number) => void;
  ilu0FactorWasm?: (n: number, colPtrPtr: number, rowPtr: number, valPtr: number, metaPtr: number) => number;
  ilu0SolveWasm?: (iluPtr: number, bPtr: number, xPtr: number) => void;
  ilutFreeWasm?: (handlePtr: number) => void;
  ilutFactorWasm?: (
    n: number,
    colPtrPtr: number,
    rowIndPtr: number,
    valuesPtr: number,
    fillFactor: number,
    dropTol: number,
  ) => number;
  ilutGetMetaWasm?: (handlePtr: number, outMetaPtr: number) => void;
  ilutSolveWasm?: (handlePtr: number, n: number, rPtr: number, zPtr: number) => void;
  amgFreeWasm?: (handlePtr: number) => void;
  amgBuildWasm?: (
    n: number,
    colPtrPtr: number,
    rowIndPtr: number,
    valuesPtr: number,
    strengthThreshold: number,
    smoothingSweeps: number,
    maxLevels: number,
    coarseCutoff: number,
  ) => number;
  amgSolveWasm?: (handlePtr: number, n: number, rPtr: number, zPtr: number) => void;
  gmresCcsWasm?: (
    n: number,
    colPtrPtr: number,
    rowPtr: number,
    valPtr: number,
    bPtr: number,
    xPtr: number,
    iluPtr: number,
    tol: number,
    maxIter: number,
    restart: number,
    metaPtr: number,
  ) => number;
  bicgstabCcsWasm?: (
    n: number,
    colPtrPtr: number,
    rowPtr: number,
    valPtr: number,
    bPtr: number,
    xPtr: number,
    iluPtr: number,
    tol: number,
    maxIter: number,
    metaPtr: number,
  ) => number;
}

interface KrylovWasmScratch {
  wasm: KrylovWasmExports;
  rawAlloc: boolean;
  capN: number;
  capNnz: number;
  capDense: number;
  colPtrPtr: number;
  rowPtr: number;
  valPtr: number;
  bPtr: number;
  xPtr: number;
  metaPtr: number;
  densePtr: number;
}

let krylovScratch: KrylovWasmScratch | null = null;
const ilu0WasmHandles = new WeakMap<ILU0Factorization, { wasm: KrylovWasmExports; iluPtr: number }>();
const precondToIlu0 = new WeakMap<Preconditioner, ILU0Factorization>();
const ilutWasmHandles = new WeakMap<ILUTFactorization, { wasm: KrylovWasmExports; handlePtr: number }>();

const ilu0Finalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<{ wasm: KrylovWasmExports; iluPtr: number }>(({ wasm, iluPtr }) => {
        if (typeof wasm?.ilu0FreeWasm === "function") {
          try {
            wasm.ilu0FreeWasm(iluPtr);
          } catch {
            // ignore
          }
        }
      })
    : null;

const ilutFinalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<{ wasm: KrylovWasmExports; handlePtr: number }>(({ wasm, handlePtr }) => {
        if (typeof wasm?.ilutFreeWasm === "function") {
          try {
            wasm.ilutFreeWasm(handlePtr);
          } catch {
            // ignore
          }
        }
      })
    : null;

const amgFinalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<{ wasm: KrylovWasmExports; handlePtr: number }>(({ wasm, handlePtr }) => {
        if (typeof wasm?.amgFreeWasm === "function") {
          try {
            wasm.amgFreeWasm(handlePtr);
          } catch {
            // ignore
          }
        }
      })
    : null;

const wasmBufferFinalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<{ wasm: KrylovWasmExports; ptr: number; rawAlloc: boolean }>(
        ({ wasm, ptr, rawAlloc }) => {
          try {
            freeWasmBytes(wasm, ptr, rawAlloc);
          } catch {
            // ignore
          }
        },
      )
    : null;

function allocWasmBytes(wasm: KrylovWasmExports, bytes: number): { ptr: number; rawAlloc: boolean } {
  const safeBytes = Math.max(4, bytes);
  if (typeof wasm.alloc === "function") {
    return { ptr: wasm.alloc(safeBytes), rawAlloc: true };
  }
  if (typeof wasm.__new === "function") {
    const ptr = wasm.__new(safeBytes, 0);
    if (typeof wasm.__pin === "function") wasm.__pin(ptr);
    return { ptr, rawAlloc: false };
  }
  throw new Error("Krylov WASM runtime does not export an allocator ('alloc' or '__new').");
}

function freeWasmBytes(wasm: KrylovWasmExports, ptr: number, rawAlloc: boolean): void {
  if (!ptr) return;
  if (rawAlloc) {
    wasm.free?.(ptr);
  } else {
    wasm.__unpin?.(ptr);
  }
}

function ensureKrylovScratch(wasm: KrylovWasmExports, n: number, nnz: number, denseLen = 0): KrylovWasmScratch {
  if (
    krylovScratch &&
    krylovScratch.wasm === wasm &&
    krylovScratch.capN >= n &&
    krylovScratch.capNnz >= nnz &&
    krylovScratch.capDense >= denseLen
  ) {
    return krylovScratch;
  }

  const prev = krylovScratch && krylovScratch.wasm === wasm ? krylovScratch : null;
  const capN = Math.max(n, prev?.capN ?? 0, 128);
  const capNnz = Math.max(nnz, prev?.capNnz ?? 0, 1024);
  const capDense = Math.max(denseLen, prev?.capDense ?? 0);

  if (prev) {
    freeWasmBytes(wasm, prev.colPtrPtr, prev.rawAlloc);
    freeWasmBytes(wasm, prev.rowPtr, prev.rawAlloc);
    freeWasmBytes(wasm, prev.valPtr, prev.rawAlloc);
    freeWasmBytes(wasm, prev.bPtr, prev.rawAlloc);
    freeWasmBytes(wasm, prev.xPtr, prev.rawAlloc);
    freeWasmBytes(wasm, prev.metaPtr, prev.rawAlloc);
    if (prev.densePtr) freeWasmBytes(wasm, prev.densePtr, prev.rawAlloc);
  }

  const useRaw = typeof wasm.alloc === "function";
  const alloc = (bytes: number): number => allocWasmBytes(wasm, bytes).ptr;

  krylovScratch = {
    wasm,
    rawAlloc: useRaw,
    capN,
    capNnz,
    capDense,
    colPtrPtr: alloc((capN + 1) * 4),
    rowPtr: alloc(capNnz * 4),
    valPtr: alloc(capNnz * 8),
    bPtr: alloc(capN * 8),
    xPtr: alloc(capN * 8),
    metaPtr: alloc(8 * 4),
    densePtr: capDense > 0 ? alloc(capDense * 8) : 0,
  };
  return krylovScratch;
}

// ─────────────────────────────────────────────────────────────────────────────
// Preconditioners: Jacobi & Incomplete LU with Zero Fill-In (ILU(0))
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds a diagonal (Jacobi) preconditioner `M^{-1} = diag(A)^{-1}` from a sparse CCS or dense matrix.
 */
export function jacobiPreconditioner(A: SparseCCSMatrix | Float64Array, nOverride?: number): Preconditioner {
  const n = A instanceof Float64Array ? (nOverride ?? Math.round(Math.sqrt(A.length))) : A.nRows;
  if (n <= 0) {
    return (_r, _out) => {};
  }

  const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
  if (
    !wasm ||
    typeof wasm.jacobiPrecondSetupWasm !== "function" ||
    typeof wasm.jacobiDensePrecondSetupWasm !== "function" ||
    typeof wasm.jacobiPrecondSolveWasm !== "function"
  ) {
    throw new Error("Krylov WASM runtime does not export Jacobi preconditioner kernels.");
  }

  const invDiagAlloc = allocWasmBytes(wasm, n * 8);
  if (A instanceof Float64Array) {
    const s = ensureKrylovScratch(wasm, n, 0, n * n);
    new Float64Array(wasm.memory.buffer, s.densePtr, n * n).set(A.subarray(0, n * n));
    wasm.jacobiDensePrecondSetupWasm(n, s.densePtr, invDiagAlloc.ptr);
  } else {
    const s = ensureKrylovScratch(wasm, n, A.nnz);
    const buf = wasm.memory.buffer;
    new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
    if (A.nnz > 0) {
      new Int32Array(buf, s.rowPtr, A.nnz).set(A.rowIndices.subarray(0, A.nnz));
      new Float64Array(buf, s.valPtr, A.nnz).set(A.values.subarray(0, A.nnz));
    }
    wasm.jacobiPrecondSetupWasm(n, s.colPtrPtr, s.rowPtr, s.valPtr, invDiagAlloc.ptr);
  }

  const fn: Preconditioner = (r, out) => {
    const s = ensureKrylovScratch(wasm, n, 0);
    new Float64Array(wasm.memory.buffer, s.bPtr, n).set(r.subarray(0, n));
    wasm.jacobiPrecondSolveWasm!(n, invDiagAlloc.ptr, s.bPtr, s.xPtr);
    out.set(new Float64Array(wasm.memory.buffer, s.xPtr, n));
  };
  wasmBufferFinalizer?.register(fn, { wasm, ptr: invDiagAlloc.ptr, rawAlloc: invDiagAlloc.rawAlloc });
  return fn;
}

/**
 * Computes the Zero-Fill Incomplete LU (`ILU(0)`) factorization of a sparse CCS matrix `A`
 * using the AssemblyScript WASM kernel.
 */
export function ilu0Factor(A: SparseCCSMatrix): ILU0Factorization {
  const n = A.nRows;
  const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
  if (!wasm || typeof wasm.ilu0FactorWasm !== "function") {
    throw new Error("Krylov WASM runtime does not export 'ilu0FactorWasm'.");
  }

  const nnz = A.nnz;
  const s = ensureKrylovScratch(wasm, n, nnz);
  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (nnz > 0) {
    new Int32Array(buf, s.rowPtr, nnz).set(A.rowIndices.subarray(0, nnz));
    new Float64Array(buf, s.valPtr, nnz).set(A.values.subarray(0, nnz));
  }

  const iluPtr: number = wasm.ilu0FactorWasm(n, s.colPtrPtr, s.rowPtr, s.valPtr, s.metaPtr);
  if (iluPtr === 0) {
    throw new Error("WASM ilu0FactorWasm returned null handle.");
  }

  const outBuf = wasm.memory.buffer;
  const meta = new Uint32Array(outBuf, s.metaPtr, 5);
  const totalNnz = meta[0]!;
  const rowPtr = new Int32Array(n + 1);
  rowPtr.set(new Int32Array(outBuf, meta[1]!, n + 1));
  const colIndices = new Int32Array(totalNnz);
  if (totalNnz > 0) colIndices.set(new Int32Array(outBuf, meta[2]!, totalNnz));
  const luValues = new Float64Array(totalNnz);
  if (totalNnz > 0) luValues.set(new Float64Array(outBuf, meta[3]!, totalNnz));
  const diagPtr = new Int32Array(n);
  if (n > 0) diagPtr.set(new Int32Array(outBuf, meta[4]!, n));

  const iluObj: ILU0Factorization = {
    n,
    rowPtr,
    colIndices,
    luValues,
    diagPtr,
    scratchY: new Float64Array(n),
  };
  const handle = { wasm, iluPtr };
  ilu0WasmHandles.set(iluObj, handle);
  ilu0Finalizer?.register(iluObj, handle);
  return iluObj;
}

/**
 * Applies an `ILU(0)` factorization to solve `(L * U) out = r` via the WASM kernel.
 */
export function ilu0Solve(ilu: ILU0Factorization, r: Float64Array, out: Float64Array): void {
  const n = ilu.n;
  if (n <= 0) return;
  const handle = ilu0WasmHandles.get(ilu);
  const wasm = handle?.wasm;
  const solveFn = wasm?.ilu0SolveWasm;
  if (!handle || !wasm || typeof solveFn !== "function") {
    throw new Error("ILU(0) factorization has no active WASM handle.");
  }
  const s = ensureKrylovScratch(wasm, n, 0);
  new Float64Array(wasm.memory.buffer, s.bPtr, n).set(r.subarray(0, n));
  solveFn(handle.iluPtr, s.bPtr, s.xPtr);
  out.set(new Float64Array(wasm.memory.buffer, s.xPtr, n));
}

/**
 * Builds a right/left preconditioner closure from an `ILU(0)` factorization of `A`.
 */
export function ilu0Preconditioner(A: SparseCCSMatrix): Preconditioner {
  const ilu = ilu0Factor(A);
  const fn: Preconditioner = (r, out) => ilu0Solve(ilu, r, out);
  precondToIlu0.set(fn, ilu);
  return fn;
}

// ─────────────────────────────────────────────────────────────────────────────
// Restarted GMRES(m) Solver
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Solves the linear system `A x = b` using Restarted Right-Preconditioned GMRES(m).
 *
 * Uses Modified Gram-Schmidt Arnoldi orthogonalization and progressive Givens rotations.
 */
export function gmres(
  matVecOrMatrix: MatVecOperator | SparseCCSMatrix,
  b: Float64Array,
  options: KrylovOptions = {},
  x0?: Float64Array,
): KrylovResult {
  const n = b.length;
  const tol = options.tol ?? 1e-10;
  const maxIter = options.maxIter ?? Math.max(200, n * 2);
  const restart = options.restart ?? 30;
  const precond = options.preconditioner;

  if (typeof matVecOrMatrix !== "function") {
    const ilu = precond ? precondToIlu0.get(precond) : undefined;
    if (!precond || ilu) {
      const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
      if (wasm && typeof wasm.gmresCcsWasm === "function") {
        const A = matVecOrMatrix;
        const iluHandle = ilu ? ilu0WasmHandles.get(ilu) : undefined;
        if (!precond || (iluHandle && iluHandle.wasm === wasm)) {
          const s = ensureKrylovScratch(wasm, n, A.nnz);
          const buf = wasm.memory.buffer;
          new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
          if (A.nnz > 0) {
            new Int32Array(buf, s.rowPtr, A.nnz).set(A.rowIndices.subarray(0, A.nnz));
            new Float64Array(buf, s.valPtr, A.nnz).set(A.values.subarray(0, A.nnz));
          }
          new Float64Array(buf, s.bPtr, n).set(b.subarray(0, n));
          const xView = new Float64Array(buf, s.xPtr, n);
          if (x0) xView.set(x0.subarray(0, n));
          else xView.fill(0);

          const res: number = wasm.gmresCcsWasm(
            n,
            s.colPtrPtr,
            s.rowPtr,
            s.valPtr,
            s.bPtr,
            s.xPtr,
            iluHandle ? iluHandle.iluPtr : 0,
            tol,
            maxIter,
            restart,
            s.metaPtr,
          );
          const outBuf = wasm.memory.buffer;
          const xOut = new Float64Array(n);
          xOut.set(new Float64Array(outBuf, s.xPtr, n));
          const residualNorm = new Float64Array(outBuf, s.metaPtr, 1)[0] ?? 0;
          const converged = res >= 0;
          const iterations = converged ? res : -res - 1;
          return { x: xOut, converged, iterations, residualNorm };
        }
      }
    }
  }

  const matVec = normalizeOperator(matVecOrMatrix);
  const m = Math.min(restart, n, maxIter);

  const x = x0 ? new Float64Array(x0) : new Float64Array(n);
  const r = new Float64Array(n);
  const Ax = new Float64Array(n);
  const z = new Float64Array(n);
  const w = new Float64Array(n);

  const bNorm = vecNorm2(b);
  if (bNorm === 0.0) {
    return { x, converged: true, iterations: 0, residualNorm: 0.0 };
  }
  const stopTol = tol * bNorm;

  // Krylov basis V[0..m] of length n each
  const V: Float64Array[] = Array.from({ length: m + 1 }, () => new Float64Array(n));
  // Upper Hessenberg matrix H of dimension (m + 1) x m (stored column-major or row-major)
  const H = new Float64Array((m + 1) * m);
  const cs = new Float64Array(m);
  const sn = new Float64Array(m);
  const g = new Float64Array(m + 1);
  const y = new Float64Array(m);

  let totalIter = 0;

  while (totalIter < maxIter) {
    // Compute initial residual r = b - A * x
    matVec(x, Ax);
    for (let i = 0; i < n; i++) r[i] = b[i]! - Ax[i]!;
    const beta = vecNorm2(r);

    if (beta <= stopTol) {
      return { x, converged: true, iterations: totalIter, residualNorm: beta };
    }

    // V[0] = r / beta
    const invBeta = 1.0 / beta;
    const v0 = V[0]!;
    for (let i = 0; i < n; i++) v0[i] = r[i]! * invBeta;

    g.fill(0.0);
    g[0] = beta;

    let kReached = 0;
    let resNorm = beta;

    for (let j = 0; j < m && totalIter < maxIter; j++) {
      totalIter++;
      kReached = j + 1;

      // Apply right preconditioner: z = M^{-1} V[j]
      if (precond) {
        precond(V[j]!, z);
      } else {
        z.set(V[j]!);
      }

      // w = A * z
      matVec(z, w);

      // Modified Gram-Schmidt orthogonalization against V[0..j]
      for (let i = 0; i <= j; i++) {
        const vi = V[i]!;
        const hij = vecDot(w, vi);
        H[i * m + j] = hij;
        for (let idx = 0; idx < n; idx++) {
          w[idx] = w[idx]! - hij * vi[idx]!;
        }
      }

      const hNext = vecNorm2(w);
      H[(j + 1) * m + j] = hNext;

      if (hNext > 1e-16) {
        const invH = 1.0 / hNext;
        const vNext = V[j + 1]!;
        for (let idx = 0; idx < n; idx++) vNext[idx] = w[idx]! * invH;
      }

      // Apply previous Givens rotations to column j of H
      for (let i = 0; i < j; i++) {
        const temp = cs[i]! * H[i * m + j]! + sn[i]! * H[(i + 1) * m + j]!;
        H[(i + 1) * m + j] = -sn[i]! * H[i * m + j]! + cs[i]! * H[(i + 1) * m + j]!;
        H[i * m + j] = temp;
      }

      // Compute new Givens rotation to eliminate H[j + 1, j]
      const hDiag = H[j * m + j]!;
      const hSub = H[(j + 1) * m + j]!;
      const denom = Math.hypot(hDiag, hSub);
      if (denom > 1e-16) {
        cs[j] = hDiag / denom;
        sn[j] = hSub / denom;
      } else {
        cs[j] = 1.0;
        sn[j] = 0.0;
      }

      H[j * m + j] = cs[j]! * hDiag + sn[j]! * hSub;
      H[(j + 1) * m + j] = 0.0;

      // Update RHS vector g of least-squares problem
      const gTemp = cs[j]! * g[j]! + sn[j]! * g[j + 1]!;
      g[j + 1] = -sn[j]! * g[j]! + cs[j]! * g[j + 1]!;
      g[j] = gTemp;

      resNorm = Math.abs(g[j + 1]!);
      if (resNorm <= stopTol) {
        break;
      }
    }

    // Solve upper triangular system H[0..kReached-1, 0..kReached-1] * y = g[0..kReached-1]
    for (let i = kReached - 1; i >= 0; i--) {
      let sum = g[i]!;
      for (let j = i + 1; j < kReached; j++) {
        sum -= H[i * m + j]! * y[j]!;
      }
      const diag = H[i * m + i]!;
      y[i] = Math.abs(diag) > 1e-16 ? sum / diag : 0.0;
    }

    // Reconstruct update: w = sum_{i=0}^{kReached-1} V[i] * y[i], then x += M^{-1} w
    w.fill(0.0);
    for (let i = 0; i < kReached; i++) {
      const yi = y[i]!;
      const vi = V[i]!;
      for (let idx = 0; idx < n; idx++) {
        w[idx] = w[idx]! + yi * vi[idx]!;
      }
    }
    if (precond) {
      precond(w, z);
    } else {
      z.set(w);
    }
    for (let idx = 0; idx < n; idx++) {
      x[idx] = x[idx]! + z[idx]!;
    }

    if (resNorm <= stopTol) {
      return { x, converged: true, iterations: totalIter, residualNorm: resNorm };
    }
  }

  // Final residual check
  matVec(x, Ax);
  for (let i = 0; i < n; i++) r[i] = b[i]! - Ax[i]!;
  const finalNorm = vecNorm2(r);
  return {
    x,
    converged: finalNorm <= stopTol,
    iterations: totalIter,
    residualNorm: finalNorm,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Preconditioned BiCGStab Solver
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Solves the nonsymmetric linear system `A x = b` using Right-Preconditioned BiCGStab.
 */
export function bicgstab(
  matVecOrMatrix: MatVecOperator | SparseCCSMatrix,
  b: Float64Array,
  options: KrylovOptions = {},
  x0?: Float64Array,
): KrylovResult {
  const n = b.length;
  const tol = options.tol ?? 1e-10;
  const maxIter = options.maxIter ?? Math.max(200, n * 2);
  const precond = options.preconditioner;

  if (typeof matVecOrMatrix !== "function") {
    const ilu = precond ? precondToIlu0.get(precond) : undefined;
    if (!precond || ilu) {
      const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
      if (wasm && typeof wasm.bicgstabCcsWasm === "function") {
        const A = matVecOrMatrix;
        const iluHandle = ilu ? ilu0WasmHandles.get(ilu) : undefined;
        if (!precond || (iluHandle && iluHandle.wasm === wasm)) {
          const s = ensureKrylovScratch(wasm, n, A.nnz);
          const buf = wasm.memory.buffer;
          new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
          if (A.nnz > 0) {
            new Int32Array(buf, s.rowPtr, A.nnz).set(A.rowIndices.subarray(0, A.nnz));
            new Float64Array(buf, s.valPtr, A.nnz).set(A.values.subarray(0, A.nnz));
          }
          new Float64Array(buf, s.bPtr, n).set(b.subarray(0, n));
          const xView = new Float64Array(buf, s.xPtr, n);
          if (x0) xView.set(x0.subarray(0, n));
          else xView.fill(0);

          const res: number = wasm.bicgstabCcsWasm(
            n,
            s.colPtrPtr,
            s.rowPtr,
            s.valPtr,
            s.bPtr,
            s.xPtr,
            iluHandle ? iluHandle.iluPtr : 0,
            tol,
            maxIter,
            s.metaPtr,
          );
          const outBuf = wasm.memory.buffer;
          const xOut = new Float64Array(n);
          xOut.set(new Float64Array(outBuf, s.xPtr, n));
          const residualNorm = new Float64Array(outBuf, s.metaPtr, 1)[0] ?? 0;
          const converged = res >= 0;
          const iterations = converged ? res : -res - 1;
          return { x: xOut, converged, iterations, residualNorm };
        }
      }
    }
  }

  const matVec = normalizeOperator(matVecOrMatrix);

  const x = x0 ? new Float64Array(x0) : new Float64Array(n);
  const r = new Float64Array(n);
  const rHat = new Float64Array(n);
  const p = new Float64Array(n);
  const pHat = new Float64Array(n);
  const v = new Float64Array(n);
  const s = new Float64Array(n);
  const sHat = new Float64Array(n);
  const t = new Float64Array(n);

  const bNorm = vecNorm2(b);
  if (bNorm === 0.0) {
    return { x, converged: true, iterations: 0, residualNorm: 0.0 };
  }
  const stopTol = tol * bNorm;

  // Initial residual r = b - A * x
  matVec(x, v);
  for (let i = 0; i < n; i++) {
    r[i] = b[i]! - v[i]!;
    rHat[i] = r[i]!;
  }

  let resNorm = vecNorm2(r);
  if (resNorm <= stopTol) {
    return { x, converged: true, iterations: 0, residualNorm: resNorm };
  }

  let rhoPrev = 1.0;
  let alpha = 1.0;
  let omega = 1.0;
  v.fill(0.0);
  p.fill(0.0);

  let iter = 0;
  for (iter = 1; iter <= maxIter; iter++) {
    const rho = vecDot(rHat, r);
    if (Math.abs(rho) < 1e-30) {
      break;
    }

    if (iter === 1) {
      p.set(r);
    } else {
      const beta = (rho / rhoPrev) * (alpha / omega);
      for (let i = 0; i < n; i++) {
        p[i] = r[i]! + beta * (p[i]! - omega * v[i]!);
      }
    }

    // Apply right preconditioner: pHat = M^{-1} p
    if (precond) {
      precond(p, pHat);
    } else {
      pHat.set(p);
    }

    // v = A * pHat
    matVec(pHat, v);

    const rHatDotV = vecDot(rHat, v);
    alpha = Math.abs(rHatDotV) > 1e-30 ? rho / rHatDotV : 0.0;

    // s = r - alpha * v
    for (let i = 0; i < n; i++) {
      s[i] = r[i]! - alpha * v[i]!;
    }

    const sNorm = vecNorm2(s);
    if (sNorm <= stopTol) {
      for (let i = 0; i < n; i++) {
        x[i] = x[i]! + alpha * pHat[i]!;
      }
      return { x, converged: true, iterations: iter, residualNorm: sNorm };
    }

    // Apply right preconditioner: sHat = M^{-1} s
    if (precond) {
      precond(s, sHat);
    } else {
      sHat.set(s);
    }

    // t = A * sHat
    matVec(sHat, t);

    const tDotT = vecDot(t, t);
    omega = tDotT > 1e-30 ? vecDot(t, s) / tDotT : 0.0;

    // Update solution x and residual r
    for (let i = 0; i < n; i++) {
      x[i] = x[i]! + alpha * pHat[i]! + omega * sHat[i]!;
      r[i] = s[i]! - omega * t[i]!;
    }

    resNorm = vecNorm2(r);
    if (resNorm <= stopTol || Math.abs(omega) < 1e-30) {
      return {
        x,
        converged: resNorm <= stopTol,
        iterations: iter,
        residualNorm: resNorm,
      };
    }

    rhoPrev = rho;
  }

  return {
    x,
    converged: resNorm <= stopTol,
    iterations: iter,
    residualNorm: resNorm,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Matrix-Free Jacobian-Free Newton-Krylov (JFNK) Solver
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Solves a nonlinear algebraic system `F(x) = 0` without forming or storing the Jacobian `J(x)`.
 *
 * Uses directional Gateaux finite-difference approximations inside `GMRES(m)`:
 *   `J(x) * v ≈ (F(x + eps * v) - F(x)) / eps`
 * coupled with an Armijo backtracking line search.
 */
export function jfnkSolve(
  residualFn: (x: Float64Array, outF: Float64Array) => void,
  x0: Float64Array,
  options: JFNKOptions = {},
): JFNKResult {
  const n = x0.length;
  const tol = options.tol ?? 1e-9;
  const maxNewtonIter = options.maxNewtonIter ?? 25;
  const krylovTol = options.krylovTol ?? 1e-4;
  const maxKrylovIter = options.maxKrylovIter ?? Math.min(80, Math.max(20, n));
  const restart = options.restart ?? Math.min(25, n);
  const useLineSearch = options.lineSearch ?? true;

  const x = new Float64Array(x0);
  const F0 = new Float64Array(n);
  const Fpert = new Float64Array(n);
  const xPert = new Float64Array(n);
  const rhs = new Float64Array(n);
  const xTrial = new Float64Array(n);

  let fEvals = 0;
  let totalKrylovIter = 0;

  const evalF = (state: Float64Array, out: Float64Array): void => {
    fEvals++;
    residualFn(state, out);
  };

  evalF(x, F0);
  let fNorm = vecNorm2(F0);

  if (fNorm <= tol) {
    return {
      x,
      converged: true,
      newtonIterations: 0,
      krylovIterations: 0,
      fEvals,
      residualNorm: fNorm,
    };
  }

  const sqrtMachEps = 1.4901161193847656e-8; // Math.sqrt(Number.EPSILON)

  // Matrix-free directional Jacobian-vector product J(x) * v
  const jvOperator: MatVecOperator = (v: Float64Array, outJv: Float64Array): void => {
    const vNorm = vecNorm2(v);
    if (vNorm < 1e-20) {
      outJv.fill(0.0);
      return;
    }
    const xNorm = vecNorm2(x);
    const eps = (sqrtMachEps * (1.0 + xNorm)) / vNorm;
    const invEps = 1.0 / eps;

    for (let i = 0; i < n; i++) {
      xPert[i] = x[i]! + eps * v[i]!;
    }
    evalF(xPert, Fpert);
    for (let i = 0; i < n; i++) {
      outJv[i] = (Fpert[i]! - F0[i]!) * invEps;
    }
  };

  let newtonIter = 0;
  for (newtonIter = 1; newtonIter <= maxNewtonIter; newtonIter++) {
    for (let i = 0; i < n; i++) rhs[i] = -F0[i]!;

    const gmresRes = gmres(jvOperator, rhs, {
      tol: krylovTol,
      maxIter: maxKrylovIter,
      restart,
      preconditioner: options.preconditioner,
    });
    totalKrylovIter += gmresRes.iterations;

    const dx = gmresRes.x;

    // Backtracking line search to ensure sufficient decrease in ||F(x)||_2
    let stepAccepted = false;
    let alpha = 1.0;

    if (useLineSearch) {
      for (let ls = 0; ls < 8; ls++) {
        for (let i = 0; i < n; i++) {
          xTrial[i] = x[i]! + alpha * dx[i]!;
        }
        evalF(xTrial, Fpert);
        const trialNorm = vecNorm2(Fpert);
        if (trialNorm < (1.0 - 1e-4 * alpha) * fNorm || trialNorm <= tol) {
          x.set(xTrial);
          F0.set(Fpert);
          fNorm = trialNorm;
          stepAccepted = true;
          break;
        }
        alpha *= 0.5;
      }
    }

    if (!stepAccepted) {
      for (let i = 0; i < n; i++) {
        x[i] = x[i]! + alpha * dx[i]!;
      }
      evalF(x, F0);
      fNorm = vecNorm2(F0);
    }

    if (fNorm <= tol) {
      return {
        x,
        converged: true,
        newtonIterations: newtonIter,
        krylovIterations: totalKrylovIter,
        fEvals,
        residualNorm: fNorm,
      };
    }
  }

  return {
    x,
    converged: fNorm <= tol,
    newtonIterations: newtonIter,
    krylovIterations: totalKrylovIter,
    fEvals,
    residualNorm: fNorm,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Saad Dual-Threshold ILUT(p, τ) & Unsmoothed-Aggregation AMG Preconditioners
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Saad's Dual-Threshold Incomplete LU Factorization (`ILUT(maxFill, dropTol)`).
 *
 * Drops entries smaller than `dropTol * ||A_{i,:}||_2` during row-wise Gaussian elimination
 * and retains at most `maxFill` largest off-diagonal entries in L and U per row.
 */
export function ilutFactor(A: SparseCCSMatrix, options: ILUTOptions = {}): ILUTFactorization {
  const n = A.nRows;
  if (n <= 0) {
    return {
      n: 0,
      lRowPtr: new Int32Array(1),
      lColIndices: new Int32Array(0),
      lValues: new Float64Array(0),
      uRowPtr: new Int32Array(1),
      uColIndices: new Int32Array(0),
      uValues: new Float64Array(0),
      scratchY: new Float64Array(0),
    };
  }

  const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
  if (!wasm || typeof wasm.ilutFactorWasm !== "function" || typeof wasm.ilutGetMetaWasm !== "function") {
    throw new Error("Krylov WASM runtime does not export 'ilutFactorWasm' / 'ilutGetMetaWasm'.");
  }

  const maxFill = Math.max(1, options.maxFill ?? 15);
  const dropTol = options.dropTol ?? 1e-4;
  const s = ensureKrylovScratch(wasm, n, A.nnz);
  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (A.nnz > 0) {
    new Int32Array(buf, s.rowPtr, A.nnz).set(A.rowIndices.subarray(0, A.nnz));
    new Float64Array(buf, s.valPtr, A.nnz).set(A.values.subarray(0, A.nnz));
  }

  const handlePtr = wasm.ilutFactorWasm(n, s.colPtrPtr, s.rowPtr, s.valPtr, maxFill, dropTol);
  if (handlePtr === 0) {
    throw new Error("WASM ilutFactorWasm returned null handle.");
  }

  wasm.ilutGetMetaWasm(handlePtr, s.metaPtr);
  const outBuf = wasm.memory.buffer;
  const meta = new Uint32Array(outBuf, s.metaPtr, 8);
  const lTotal = meta[0]!;
  const lRowPtr = new Int32Array(n + 1);
  lRowPtr.set(new Int32Array(outBuf, meta[1]!, n + 1));
  const lColIndices = new Int32Array(lTotal);
  if (lTotal > 0) lColIndices.set(new Int32Array(outBuf, meta[2]!, lTotal));
  const lValues = new Float64Array(lTotal);
  if (lTotal > 0) lValues.set(new Float64Array(outBuf, meta[3]!, lTotal));

  const uTotal = meta[4]!;
  const uRowPtr = new Int32Array(n + 1);
  uRowPtr.set(new Int32Array(outBuf, meta[5]!, n + 1));
  const uColIndices = new Int32Array(uTotal);
  if (uTotal > 0) uColIndices.set(new Int32Array(outBuf, meta[6]!, uTotal));
  const uValues = new Float64Array(uTotal);
  if (uTotal > 0) uValues.set(new Float64Array(outBuf, meta[7]!, uTotal));

  const fac: ILUTFactorization = {
    n,
    lRowPtr,
    lColIndices,
    lValues,
    uRowPtr,
    uColIndices,
    uValues,
    scratchY: new Float64Array(n),
  };
  const handle = { wasm, handlePtr };
  ilutWasmHandles.set(fac, handle);
  ilutFinalizer?.register(fac, handle);
  return fac;
}

/** Triangular solve `L * U * out = r` using an `ILUTFactorization` via the WASM kernel. */
export function ilutSolve(fac: ILUTFactorization, r: Float64Array, out: Float64Array): void {
  const n = fac.n;
  if (n <= 0) return;
  const handle = ilutWasmHandles.get(fac);
  const wasm = handle?.wasm;
  const solveFn = wasm?.ilutSolveWasm;
  if (!handle || !wasm || typeof solveFn !== "function") {
    throw new Error("ILUT factorization has no active WASM handle.");
  }
  const s = ensureKrylovScratch(wasm, n, 0);
  new Float64Array(wasm.memory.buffer, s.bPtr, n).set(r.subarray(0, n));
  solveFn(handle.handlePtr, n, s.bPtr, s.xPtr);
  out.set(new Float64Array(wasm.memory.buffer, s.xPtr, n));
}

/** Builds a right preconditioner `M^{-1}` from Saad's `ILUT(maxFill, dropTol)`. */
export function ilutPreconditioner(A: SparseCCSMatrix, options: ILUTOptions = {}): Preconditioner {
  const fac = ilutFactor(A, options);
  return (r, out) => ilutSolve(fac, r, out);
}

/**
 * Unsmoothed-Aggregation Algebraic Multigrid (AMG) V-Cycle Preconditioner.
 *
 * Constructs a hierarchy of coarse Galerkin operators `A_c = P^T A P` via strength-of-connection
 * aggregation and applies symmetric Gauss-Seidel V-cycles in WASM linear memory.
 */
export function amgPreconditioner(A: SparseCCSMatrix, options: AMGOptions = {}): Preconditioner {
  const n = A.nRows;
  if (n <= 0) {
    return (_r, out) => {
      out.fill(0);
    };
  }

  const wasm = getDefaultWasmExports() as KrylovWasmExports | null;
  if (!wasm || typeof wasm.amgBuildWasm !== "function" || typeof wasm.amgSolveWasm !== "function") {
    throw new Error("Krylov WASM runtime does not export 'amgBuildWasm' / 'amgSolveWasm'.");
  }

  const theta = options.strengthThreshold ?? 0.25;
  const sweeps = options.smoothingSweeps ?? 2;
  const maxLevels = options.maxLevels ?? 4;
  const coarseCutoff = options.coarseCutoff ?? 16;

  const s = ensureKrylovScratch(wasm, n, A.nnz);
  const buf = wasm.memory.buffer;
  new Int32Array(buf, s.colPtrPtr, n + 1).set(A.colPtr.subarray(0, n + 1));
  if (A.nnz > 0) {
    new Int32Array(buf, s.rowPtr, A.nnz).set(A.rowIndices.subarray(0, A.nnz));
    new Float64Array(buf, s.valPtr, A.nnz).set(A.values.subarray(0, A.nnz));
  }

  const handlePtr = wasm.amgBuildWasm(n, s.colPtrPtr, s.rowPtr, s.valPtr, theta, sweeps, maxLevels, coarseCutoff);
  if (handlePtr === 0) {
    throw new Error("WASM amgBuildWasm returned null handle.");
  }

  const fn: Preconditioner = (r, out) => {
    const sc = ensureKrylovScratch(wasm, n, 0);
    new Float64Array(wasm.memory.buffer, sc.bPtr, n).set(r.subarray(0, n));
    wasm.amgSolveWasm!(handlePtr, n, sc.bPtr, sc.xPtr);
    out.set(new Float64Array(wasm.memory.buffer, sc.xPtr, n));
  };
  amgFinalizer?.register(fn, { wasm, handlePtr });
  return fn;
}
