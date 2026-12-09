// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Smoothed-Aggregation Algebraic Multigrid (SA-AMG) Preconditioner
 * and Preconditioned Conjugate Gradient (PCG) Solvers for Large-Scale FEA.
 *
 * Implements:
 *   1. Sparse CSR matrix representation (`CsrMatrix`) and sparse linear algebra kernels
 *   2. Strength-of-connection graph: |A_ij| >= theta * sqrt(|A_ii * A_jj|)
 *   3. Greedy root/pairwise aggregation building tentative prolongator P_0
 *   4. Damped-Jacobi prolongator smoothing: P = (I - omega_P * D^{-1} * A) * P_0
 *   5. Recursive Galerkin coarse operator: A_c = P^T * A * P down to n_c <= 64
 *   6. Direct Cholesky / Gaussian elimination coarse-grid solver
 *   7. Symmetric V-cycle (`applyVcycle`) with GPU-parallelizable damped-Jacobi / Chebyshev smoothers
 *   8. `solvePcgAmg` and `solvePcgJacobi` solvers
 */

import { dotFloat64 } from "@modelscript/runtime";
import { wasmJacobiSmoothF64, wasmPcgJacobiSolve, wasmSpmvCsrF64 } from "../wasm/simulate-wasm.js";

export interface CsrMatrix {
  readonly n: number;
  readonly rowOffsets: Int32Array;
  readonly colIndices: Int32Array;
  readonly values: Float64Array;
}

/** Rectangular CSR matrix (rows x cols), used internally for P, R, and sparse products. */
export interface RectCsrMatrix {
  readonly rows: number;
  readonly cols: number;
  readonly rowOffsets: Int32Array;
  readonly colIndices: Int32Array;
  readonly values: Float64Array;
}

export interface AmgOptions {
  /** Strength-of-connection threshold theta (default: 0.25). */
  strengthThreshold?: number;
  /** Damping factor for damped-Jacobi smoother (default: auto from spectral radius). */
  omega?: number;
  /** Maximum coarse grid size solved directly (default: 64). */
  maxCoarseSize?: number;
  /** Maximum number of multigrid levels (default: 12). */
  maxLevels?: number;
  /** Number of pre- and post-smoothing sweeps per V-cycle level (default: 2). */
  smootherSweeps?: number;
  /** GPU-parallelizable smoother type (default: "chebyshev"). */
  smoother?: "jacobi" | "chebyshev";
  /** Number of DOFs per node (set to 3 for 3D elasticity rigid-body near-nullspace). */
  dofPerNode?: number;
  /** Interleaved node coordinates [x0, y0, z0, ...] (length === numNodes * 3) for 3D elasticity near-nullspace. */
  nodeCoords?: Float64Array | Float32Array;
}

export interface PcgOptions {
  /** Relative residual convergence tolerance ||b - A x||_2 / ||b||_2 (default: 1e-8). */
  tolerance?: number;
  /** Maximum PCG iterations (default: 1000). */
  maxIterations?: number;
  /** Optional initial guess (length n). */
  x0?: Float64Array;
}

export interface PcgAmgOptions extends PcgOptions {
  amg?: AmgOptions;
}

export interface PcgSolveResult {
  x: Float64Array;
  iterations: number;
  residualNorm: number;
  converged: boolean;
}

export interface AmgLevel {
  A: CsrMatrix;
  invDiag: Float64Array;
  rhoEst: number;
  omegaSmooth: number;
  P?: RectCsrMatrix;
  R?: RectCsrMatrix;
  /** Preallocated workspace vectors for zero-allocation V-cycle execution. */
  res: Float64Array;
  tmp: Float64Array;
  tmp2: Float64Array;
  coarseRhs?: Float64Array;
  coarseSol?: Float64Array;
  /** Coarse direct solver factorization (populated only on the coarsest level). */
  coarseCholeskyL?: Float64Array;
  coarseDenseLU?: { lu: Float64Array; piv: Int32Array };
}

/** Sparse matrix-vector product y = A * x for square CSR matrix A. */
export function spmvCsr(A: CsrMatrix, x: Float64Array, y: Float64Array): void {
  const { n, rowOffsets, colIndices, values } = A;
  if (n >= 64 && wasmSpmvCsrF64(n, rowOffsets, colIndices, values, x, y)) {
    return;
  }
  for (let i = 0; i < n; i++) {
    let sum = 0.0;
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      sum += values[k]! * x[colIndices[k]!]!;
    }
    y[i] = sum;
  }
}

/** Rectangular sparse matrix-vector product y = M * x. */
export function spmvRect(M: RectCsrMatrix, x: Float64Array, y: Float64Array): void {
  const { rows, rowOffsets, colIndices, values } = M;
  for (let i = 0; i < rows; i++) {
    let sum = 0.0;
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      sum += values[k]! * x[colIndices[k]!]!;
    }
    y[i] = sum;
  }
}

/** Rectangular sparse matrix-vector accumulate y += M * x. */
export function spmvRectAdd(M: RectCsrMatrix, x: Float64Array, y: Float64Array): void {
  const { rows, rowOffsets, colIndices, values } = M;
  for (let i = 0; i < rows; i++) {
    let sum = 0.0;
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      sum += values[k]! * x[colIndices[k]!]!;
    }
    y[i] = y[i]! + sum;
  }
}

/** Extract diagonal entries of CSR matrix A. */
export function extractDiagonal(A: CsrMatrix): Float64Array {
  const { n, rowOffsets, colIndices, values } = A;
  const diag = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      if (colIndices[k] === i) {
        diag[i] = values[k]!;
        break;
      }
    }
  }
  return diag;
}

/** Estimate spectral radius rho(D^{-1} A) via power iteration (deterministic seed). */
function estimateSpectralRadius(A: CsrMatrix, invDiag: Float64Array, iters = 15): number {
  const n = A.n;
  if (n === 0) return 1.0;
  const v = new Float64Array(n);
  const w = new Float64Array(n);
  // Deterministic non-uniform initial vector to avoid symmetries with constant/alternating modes
  let normSq = 0.0;
  for (let i = 0; i < n; i++) {
    const val = Math.sin(1.7 * (i + 1)) + 0.5 * Math.cos(3.1 * (i + 1));
    v[i] = val;
    normSq += val * val;
  }
  const invNorm0 = normSq > 0 ? 1.0 / Math.sqrt(normSq) : 1.0;
  for (let i = 0; i < n; i++) v[i] = v[i]! * invNorm0;

  let lambda = 1.0;
  for (let it = 0; it < iters; it++) {
    spmvCsr(A, v, w);
    let rayleigh = 0.0;
    let wNormSq = 0.0;
    for (let i = 0; i < n; i++) {
      const wi = w[i]! * invDiag[i]!;
      w[i] = wi;
      rayleigh += v[i]! * wi;
      wNormSq += wi * wi;
    }
    if (wNormSq <= 1e-30) break;
    const invW = 1.0 / Math.sqrt(wNormSq);
    for (let i = 0; i < n; i++) v[i] = w[i]! * invW;
    lambda = Math.abs(rayleigh);
  }
  return lambda > 1e-12 ? lambda : 1.0;
}

/** Transpose a rectangular CSR matrix M (rows x cols) -> M^T (cols x rows). */
function transposeRectCsr(M: RectCsrMatrix): RectCsrMatrix {
  const { rows, cols, rowOffsets, colIndices, values } = M;
  const nnz = rowOffsets[rows]!;
  const counts = new Int32Array(cols);
  for (let k = 0; k < nnz; k++) {
    const c = colIndices[k]!;
    counts[c] = counts[c]! + 1;
  }
  const tOffsets = new Int32Array(cols + 1);
  for (let j = 0; j < cols; j++) {
    tOffsets[j + 1] = tOffsets[j]! + counts[j]!;
  }
  const tCols = new Int32Array(nnz);
  const tVals = new Float64Array(nnz);
  const cursor = tOffsets.slice(0, cols);
  for (let i = 0; i < rows; i++) {
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      const col = colIndices[k]!;
      const pos = cursor[col]!;
      cursor[col] = pos + 1;
      tCols[pos] = i;
      tVals[pos] = values[k]!;
    }
  }
  return { rows: cols, cols: rows, rowOffsets: tOffsets, colIndices: tCols, values: tVals };
}

/**
 * Sparse-sparse matrix multiplication C = A * B in CSR format using Gustavson's algorithm.
 * Drops entries smaller than dropTol.
 */
function spgemmRectCsr(A: RectCsrMatrix, B: RectCsrMatrix, dropTol = 1e-15): RectCsrMatrix {
  const m = A.rows;
  const n = B.cols;
  const marker = new Int32Array(n).fill(-1);
  const accum = new Float64Array(n);
  const rowCols: number[] = [];

  const outOffsets = new Int32Array(m + 1);
  const outColsList: number[] = [];
  const outValsList: number[] = [];

  for (let i = 0; i < m; i++) {
    rowCols.length = 0;
    const aStart = A.rowOffsets[i]!;
    const aEnd = A.rowOffsets[i + 1]!;
    for (let ka = aStart; ka < aEnd; ka++) {
      const k = A.colIndices[ka]!;
      const aik = A.values[ka]!;
      if (aik === 0.0) continue;
      const bStart = B.rowOffsets[k]!;
      const bEnd = B.rowOffsets[k + 1]!;
      for (let kb = bStart; kb < bEnd; kb++) {
        const j = B.colIndices[kb]!;
        const prod = aik * B.values[kb]!;
        if (marker[j]! !== i) {
          marker[j] = i;
          accum[j] = prod;
          rowCols.push(j);
        } else {
          accum[j] = accum[j]! + prod;
        }
      }
    }
    rowCols.sort((a, b) => a - b);
    for (let idx = 0; idx < rowCols.length; idx++) {
      const j = rowCols[idx]!;
      const val = accum[j]!;
      if (Math.abs(val) > dropTol) {
        outColsList.push(j);
        outValsList.push(val);
      }
    }
    outOffsets[i + 1] = outColsList.length;
  }

  return {
    rows: m,
    cols: n,
    rowOffsets: outOffsets,
    colIndices: Int32Array.from(outColsList),
    values: Float64Array.from(outValsList),
  };
}

/**
 * Shared 3-phase Vanek-Mandel-Brezina greedy root/pairwise aggregation on a graph.
 */
function greedyRootAggregation(
  numItems: number,
  strongNeighbors: number[][],
  strongWeights: number[][],
): { aggId: Int32Array; numAggs: number } {
  const aggId = new Int32Array(numItems).fill(-1);
  let numAggs = 0;

  // Phase 1: Greedy root aggregation
  // Pick unaggregated node i whose strong neighbors are all unaggregated -> form aggregate
  for (let i = 0; i < numItems; i++) {
    if (aggId[i]! !== -1) continue;
    const nbrs = strongNeighbors[i]!;
    let allFree = true;
    for (let k = 0; k < nbrs.length; k++) {
      if (aggId[nbrs[k]!]! !== -1) {
        allFree = false;
        break;
      }
    }
    if (allFree && nbrs.length > 0) {
      const id = numAggs++;
      aggId[i] = id;
      for (let k = 0; k < nbrs.length; k++) {
        aggId[nbrs[k]!] = id;
      }
    }
  }

  // Phase 2: Attach remaining unaggregated nodes to strongest-coupled existing aggregate
  // (using a snapshot so aggregates don't chain arbitrarily in a single pass)
  const phase1Agg = aggId.slice();
  for (let i = 0; i < numItems; i++) {
    if (aggId[i]! !== -1) continue;
    let bestAgg = -1;
    let bestWeight = -1.0;
    const nbrs = strongNeighbors[i]!;
    const wts = strongWeights[i]!;
    for (let k = 0; k < nbrs.length; k++) {
      const a = phase1Agg[nbrs[k]!]!;
      if (a === -1) continue;
      const w = wts[k]!;
      if (w > bestWeight) {
        bestWeight = w;
        bestAgg = a;
      }
    }
    if (bestAgg !== -1) {
      aggId[i] = bestAgg;
    }
  }

  // Phase 3: Group any still-unaggregated nodes pairwise with unaggregated strong neighbors,
  // or form singleton aggregates for isolated items
  for (let i = 0; i < numItems; i++) {
    if (aggId[i]! !== -1) continue;
    const id = numAggs++;
    aggId[i] = id;
    const nbrs = strongNeighbors[i]!;
    for (let k = 0; k < nbrs.length; k++) {
      const j = nbrs[k]!;
      if (aggId[j] === -1) {
        aggId[j] = id;
      }
    }
  }

  return { aggId, numAggs };
}

/**
 * Build strength-of-connection graph and perform greedy root/pairwise aggregation.
 * Returns aggregate ID per fine DOF (0 .. numAggregates - 1) and numAggregates.
 */
function aggregateGraph(A: CsrMatrix, diag: Float64Array, theta: number): { aggId: Int32Array; numAggs: number } {
  const { n, rowOffsets, colIndices, values } = A;
  const absDiag = new Float64Array(n);
  for (let i = 0; i < n; i++) absDiag[i] = Math.abs(diag[i]!);

  // Build strength-of-connection adjacency lists: |A_ij| >= theta * sqrt(|A_ii * A_jj|)
  const strongNeighbors: number[][] = new Array(n);
  const strongWeights: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const list: number[] = [];
    const wList: number[] = [];
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    const di = absDiag[i]!;
    for (let k = start; k < end; k++) {
      const j = colIndices[k]!;
      if (j === i) continue;
      const thresh = theta * Math.sqrt(di * absDiag[j]!);
      const w = Math.abs(values[k]!);
      if (w >= thresh) {
        list.push(j);
        wList.push(w);
      }
    }
    strongNeighbors[i] = list;
    strongWeights[i] = wList;
  }

  return greedyRootAggregation(n, strongNeighbors, strongWeights);
}

/**
 * Block strength-of-connection & greedy aggregation over supernode blocks (e.g. 3 DOFs/node).
 * Coupling strength uses block Frobenius norm: ||A_IJ||_F >= theta * sqrt(||A_II||_F * ||A_JJ||_F).
 */
function aggregateBlocks(
  A: CsrMatrix,
  numBlocks: number,
  dofToBlock: Int32Array,
  blockOffsets: Int32Array,
  theta: number,
): { aggId: Int32Array; numAggs: number } {
  const { rowOffsets, colIndices, values } = A;
  const blockDiagNorm = new Float64Array(numBlocks);

  // 1. Diagonal block Frobenius norms ||A_II||_F
  for (let b = 0; b < numBlocks; b++) {
    let sumSq = 0.0;
    const rStart = blockOffsets[b]!;
    const rEnd = blockOffsets[b + 1]!;
    for (let r = rStart; r < rEnd; r++) {
      const start = rowOffsets[r]!;
      const end = rowOffsets[r + 1]!;
      for (let k = start; k < end; k++) {
        if (dofToBlock[colIndices[k]!] === b) {
          const v = values[k]!;
          sumSq += v * v;
        }
      }
    }
    blockDiagNorm[b] = Math.sqrt(sumSq);
  }

  // 2. Off-diagonal block coupling norms ||A_IJ||_F
  const marker = new Int32Array(numBlocks).fill(-1);
  const accumSq = new Float64Array(numBlocks);
  const nbrBlocks: number[] = [];
  const strongNeighbors: number[][] = new Array(numBlocks);
  const strongWeights: number[][] = new Array(numBlocks);

  for (let b = 0; b < numBlocks; b++) {
    nbrBlocks.length = 0;
    const rStart = blockOffsets[b]!;
    const rEnd = blockOffsets[b + 1]!;
    for (let r = rStart; r < rEnd; r++) {
      const start = rowOffsets[r]!;
      const end = rowOffsets[r + 1]!;
      for (let k = start; k < end; k++) {
        const j = dofToBlock[colIndices[k]!]!;
        if (j === b) continue;
        const v = values[k]!;
        const vSq = v * v;
        if (marker[j] !== b) {
          marker[j] = b;
          accumSq[j] = vSq;
          nbrBlocks.push(j);
        } else {
          accumSq[j] = accumSq[j]! + vSq;
        }
      }
    }

    const list: number[] = [];
    const wList: number[] = [];
    const di = blockDiagNorm[b]!;
    for (let idx = 0; idx < nbrBlocks.length; idx++) {
      const j = nbrBlocks[idx]!;
      const w = Math.sqrt(accumSq[j]!);
      const thresh = theta * Math.sqrt(di * blockDiagNorm[j]!);
      if (w >= thresh && w > 0.0) {
        list.push(j);
        wList.push(w);
      }
    }
    strongNeighbors[b] = list;
    strongWeights[b] = wList;
  }

  return greedyRootAggregation(numBlocks, strongNeighbors, strongWeights);
}

/**
 * Construct the 6 global 3D elasticity rigid-body near-nullspace modes (3 translations + 3 linearized rotations r x e_k)
 * stored row-major as (numNodes * 3) x 6.
 */
function buildInitialRigidBodyModes(nodeCoords: Float64Array | Float32Array, numNodes: number): Float64Array {
  const n = numNodes * 3;
  const B = new Float64Array(n * 6);
  if (numNodes === 0) return B;

  let cx = 0.0;
  let cy = 0.0;
  let cz = 0.0;
  for (let i = 0; i < numNodes; i++) {
    cx += nodeCoords[i * 3 + 0]!;
    cy += nodeCoords[i * 3 + 1]!;
    cz += nodeCoords[i * 3 + 2]!;
  }
  cx /= numNodes;
  cy /= numNodes;
  cz /= numNodes;

  let rSqSum = 0.0;
  for (let i = 0; i < numNodes; i++) {
    const dx = nodeCoords[i * 3 + 0]! - cx;
    const dy = nodeCoords[i * 3 + 1]! - cy;
    const dz = nodeCoords[i * 3 + 2]! - cz;
    rSqSum += dx * dx + dy * dy + dz * dz;
  }
  const scale = Math.max(1e-12, Math.sqrt(rSqSum / numNodes));

  for (let i = 0; i < numNodes; i++) {
    const dx = (nodeCoords[i * 3 + 0]! - cx) / scale;
    const dy = (nodeCoords[i * 3 + 1]! - cy) / scale;
    const dz = (nodeCoords[i * 3 + 2]! - cz) / scale;
    const r0 = (i * 3 + 0) * 6;
    const r1 = (i * 3 + 1) * 6;
    const r2 = (i * 3 + 2) * 6;

    // 3 rigid-body translations
    B[r0 + 0] = 1.0;
    B[r1 + 1] = 1.0;
    B[r2 + 2] = 1.0;

    // 3 linearized rotations r x e_k:
    // r x e_0 = (0, dz, -dy)
    B[r1 + 3] = dz;
    B[r2 + 3] = -dy;
    // r x e_1 = (-dz, 0, dx)
    B[r0 + 4] = -dz;
    B[r2 + 4] = dx;
    // r x e_2 = (dy, -dx, 0)
    B[r0 + 5] = dy;
    B[r1 + 5] = -dx;
  }
  return B;
}

/**
 * Build block-3/rigid-body tentative prolongator P_0 and coarse near-nullspace B_next
 * by QR-orthonormalizing the 6 rigid-body modes over each aggregate block.
 */
function buildBlockTentativeProlongator(
  n: number,
  numBlocks: number,
  blockOffsets: Int32Array,
  aggId: Int32Array,
  numAggs: number,
  B: Float64Array,
  nodeCoordsForLevel0?: Float64Array | Float32Array,
): {
  P0: RectCsrMatrix;
  nextB: Float64Array;
  nextBlockOffsets: Int32Array;
  nextDofToBlock: Int32Array;
} {
  const aggBlocks: number[][] = Array.from({ length: numAggs }, () => []);
  for (let b = 0; b < numBlocks; b++) {
    aggBlocks[aggId[b]!]!.push(b);
  }

  const dofToAgg = new Int32Array(n);
  const dofLocalRow = new Int32Array(n);
  const aggDofs: number[][] = new Array(numAggs);

  for (let a = 0; a < numAggs; a++) {
    const blocks = aggBlocks[a]!;
    const dofs: number[] = [];
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi]!;
      const start = blockOffsets[b]!;
      const end = blockOffsets[b + 1]!;
      for (let d = start; d < end; d++) {
        dofToAgg[d] = a;
        dofLocalRow[d] = dofs.length;
        dofs.push(d);
      }
    }
    aggDofs[a] = dofs;
  }

  const aggQ: Float64Array[] = new Array(numAggs);
  const aggRank = new Int32Array(numAggs);
  const nextBlockOffsets = new Int32Array(numAggs + 1);
  const nextBList: number[] = [];

  for (let a = 0; a < numAggs; a++) {
    const dofs = aggDofs[a]!;
    const m = dofs.length;
    const V = new Float64Array(m * 6);

    if (nodeCoordsForLevel0) {
      // Level 0: build local rigid-body modes relative to aggregate centroid for numerical conditioning
      const nodes = aggBlocks[a]!;
      const numAggNodes = nodes.length;
      let ax = 0.0;
      let ay = 0.0;
      let az = 0.0;
      for (let ni = 0; ni < numAggNodes; ni++) {
        const node = nodes[ni]!;
        ax += nodeCoordsForLevel0[node * 3 + 0]!;
        ay += nodeCoordsForLevel0[node * 3 + 1]!;
        az += nodeCoordsForLevel0[node * 3 + 2]!;
      }
      ax /= numAggNodes;
      ay /= numAggNodes;
      az /= numAggNodes;

      let hAgg = 0.0;
      for (let ni = 0; ni < numAggNodes; ni++) {
        const node = nodes[ni]!;
        const dx = nodeCoordsForLevel0[node * 3 + 0]! - ax;
        const dy = nodeCoordsForLevel0[node * 3 + 1]! - ay;
        const dz = nodeCoordsForLevel0[node * 3 + 2]! - az;
        const r = Math.hypot(dx, dy, dz);
        if (r > hAgg) hAgg = r;
      }
      const invH = hAgg > 1e-15 ? 1.0 / hAgg : 0.0;

      for (let ni = 0; ni < numAggNodes; ni++) {
        const node = nodes[ni]!;
        const dx = (nodeCoordsForLevel0[node * 3 + 0]! - ax) * invH;
        const dy = (nodeCoordsForLevel0[node * 3 + 1]! - ay) * invH;
        const dz = (nodeCoordsForLevel0[node * 3 + 2]! - az) * invH;
        const r0 = ni * 3;
        const r1 = r0 + 1;
        const r2 = r0 + 2;

        V[r0 * 6 + 0] = 1.0;
        V[r1 * 6 + 1] = 1.0;
        V[r2 * 6 + 2] = 1.0;

        V[r1 * 6 + 3] = dz;
        V[r2 * 6 + 3] = -dy;

        V[r0 * 6 + 4] = -dz;
        V[r2 * 6 + 4] = dx;

        V[r0 * 6 + 5] = dy;
        V[r1 * 6 + 5] = -dx;
      }
    } else {
      for (let r = 0; r < m; r++) {
        const dof = dofs[r]!;
        for (let c = 0; c < 6; c++) {
          V[r * 6 + c] = B[dof * 6 + c]!;
        }
      }
    }

    // Two-pass Modified Gram-Schmidt QR orthonormalization
    const Q = new Float64Array(m * 6);
    const colVec = new Float64Array(m);
    let rank = 0;

    for (let c = 0; c < 6; c++) {
      let initSq = 0.0;
      for (let r = 0; r < m; r++) {
        const val = V[r * 6 + c]!;
        colVec[r] = val;
        initSq += val * val;
      }
      const initNorm = Math.sqrt(initSq);
      if (initNorm <= 1e-14) continue;

      for (let pass = 0; pass < 2; pass++) {
        for (let j = 0; j < rank; j++) {
          let dot = 0.0;
          for (let r = 0; r < m; r++) {
            dot += Q[r * 6 + j]! * colVec[r]!;
          }
          for (let r = 0; r < m; r++) {
            colVec[r] = colVec[r]! - dot * Q[r * 6 + j]!;
          }
        }
      }

      let remSq = 0.0;
      for (let r = 0; r < m; r++) {
        remSq += colVec[r]! * colVec[r]!;
      }
      const remNorm = Math.sqrt(remSq);
      if (remNorm > 1e-10 * initNorm && remNorm > 1e-14) {
        const invNorm = 1.0 / remNorm;
        for (let r = 0; r < m; r++) {
          Q[r * 6 + rank] = colVec[r]! * invNorm;
        }
        rank++;
      }
    }

    if (rank === 0 && m > 0) {
      const invSqrt = 1.0 / Math.sqrt(m);
      for (let r = 0; r < m; r++) {
        Q[r * 6] = invSqrt;
      }
      rank = 1;
    }

    // Compact Q to (m x rank) row-major
    const Qcompact = new Float64Array(m * rank);
    for (let r = 0; r < m; r++) {
      for (let j = 0; j < rank; j++) {
        Qcompact[r * rank + j] = Q[r * 6 + j]!;
      }
    }
    aggQ[a] = Qcompact;
    aggRank[a] = rank;
    nextBlockOffsets[a + 1] = nextBlockOffsets[a]! + rank;

    // Coarse near-nullspace B_next = Q^T * B_loc
    for (let j = 0; j < rank; j++) {
      for (let c = 0; c < 6; c++) {
        let sum = 0.0;
        for (let r = 0; r < m; r++) {
          sum += Qcompact[r * rank + j]! * B[dofs[r]! * 6 + c]!;
        }
        nextBList.push(sum);
      }
    }
  }

  const totalCoarseDofs = nextBlockOffsets[numAggs]!;
  const pOffsets = new Int32Array(n + 1);
  const pColsList: number[] = [];
  const pValsList: number[] = [];

  for (let row = 0; row < n; row++) {
    const a = dofToAgg[row]!;
    const localR = dofLocalRow[row]!;
    const rank = aggRank[a]!;
    const Qcompact = aggQ[a]!;
    const colBase = nextBlockOffsets[a]!;
    for (let j = 0; j < rank; j++) {
      const val = Qcompact[localR * rank + j]!;
      if (Math.abs(val) > 1e-15) {
        pColsList.push(colBase + j);
        pValsList.push(val);
      }
    }
    pOffsets[row + 1] = pColsList.length;
  }

  const nextDofToBlock = new Int32Array(totalCoarseDofs);
  for (let a = 0; a < numAggs; a++) {
    const start = nextBlockOffsets[a]!;
    const end = nextBlockOffsets[a + 1]!;
    for (let d = start; d < end; d++) {
      nextDofToBlock[d] = a;
    }
  }

  return {
    P0: {
      rows: n,
      cols: totalCoarseDofs,
      rowOffsets: pOffsets,
      colIndices: Int32Array.from(pColsList),
      values: Float64Array.from(pValsList),
    },
    nextB: Float64Array.from(nextBList),
    nextBlockOffsets,
    nextDofToBlock,
  };
}

/** Build tentative prolongator P_0 (n x numAggs) with unit-normalized piecewise-constant columns. */
function buildTentativeProlongator(aggId: Int32Array, numAggs: number): RectCsrMatrix {
  const n = aggId.length;
  const aggSize = new Int32Array(numAggs);
  for (let i = 0; i < n; i++) {
    const a = aggId[i]!;
    aggSize[a] = aggSize[a]! + 1;
  }

  const invSqrtSize = new Float64Array(numAggs);
  for (let a = 0; a < numAggs; a++) {
    const sz = aggSize[a]!;
    invSqrtSize[a] = sz > 0 ? 1.0 / Math.sqrt(sz) : 1.0;
  }

  const rowOffsets = new Int32Array(n + 1);
  const colIndices = new Int32Array(n);
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = aggId[i]!;
    rowOffsets[i] = i;
    colIndices[i] = a;
    values[i] = invSqrtSize[a]!;
  }
  rowOffsets[n] = n;
  return { rows: n, cols: numAggs, rowOffsets, colIndices, values };
}

/** Build smoothed prolongator P = (I - omegaP * D^{-1} * A) * P_0. */
function smoothProlongator(A: CsrMatrix, invDiag: Float64Array, P0: RectCsrMatrix, omegaP: number): RectCsrMatrix {
  const { n, rowOffsets, colIndices, values } = A;
  const nnz = rowOffsets[n]!;
  // Construct smoother operator S = I - omegaP * D^{-1} * A in CSR
  const sValues = new Float64Array(nnz);
  for (let i = 0; i < n; i++) {
    const scale = -omegaP * invDiag[i]!;
    const start = rowOffsets[i]!;
    const end = rowOffsets[i + 1]!;
    for (let k = start; k < end; k++) {
      const j = colIndices[k]!;
      sValues[k] = (j === i ? 1.0 : 0.0) + scale * values[k]!;
    }
  }
  const S: RectCsrMatrix = { rows: n, cols: n, rowOffsets, colIndices, values: sValues };
  return spgemmRectCsr(S, P0);
}

/** Dense Cholesky factorization A = L * L^T (lower triangular stored row-major). Returns null if not SPD. */
function factorizeDenseCholesky(A: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * n + j]!;
      for (let k = 0; k < j; k++) {
        sum -= L[i * n + k]! * L[j * n + k]!;
      }
      if (i === j) {
        if (sum <= 1e-14) return null;
        L[i * n + j] = Math.sqrt(sum);
      } else {
        L[i * n + j] = sum / L[j * n + j]!;
      }
    }
  }
  return L;
}

function solveDenseCholesky(L: Float64Array, n: number, b: Float64Array, x: Float64Array): void {
  // Forward substitution L * y = b
  for (let i = 0; i < n; i++) {
    let sum = b[i]!;
    const row = i * n;
    for (let j = 0; j < i; j++) sum -= L[row + j]! * x[j]!;
    x[i] = sum / L[row + i]!;
  }
  // Backward substitution L^T * x = y
  for (let i = n - 1; i >= 0; i--) {
    let sum = x[i]!;
    for (let j = i + 1; j < n; j++) sum -= L[j * n + i]! * x[j]!;
    x[i] = sum / L[i * n + i]!;
  }
}

/** Dense LU factorization with partial pivoting (fallback if coarse matrix is near-singular). */
function factorizeDenseLU(A: Float64Array, n: number): { lu: Float64Array; piv: Int32Array } {
  const lu = new Float64Array(A);
  const piv = new Int32Array(n);
  for (let i = 0; i < n; i++) piv[i] = i;

  for (let k = 0; k < n; k++) {
    let maxRow = k;
    let maxVal = Math.abs(lu[k * n + k]!);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(lu[i * n + k]!);
      if (v > maxVal) {
        maxVal = v;
        maxRow = i;
      }
    }
    if (maxRow !== k) {
      const tmpP = piv[k]!;
      piv[k] = piv[maxRow]!;
      piv[maxRow] = tmpP;
      for (let j = 0; j < n; j++) {
        const tmp = lu[k * n + j]!;
        lu[k * n + j] = lu[maxRow * n + j]!;
        lu[maxRow * n + j] = tmp;
      }
    }
    const diag = lu[k * n + k]!;
    if (Math.abs(diag) < 1e-15) continue;
    for (let i = k + 1; i < n; i++) {
      const factor = lu[i * n + k]! / diag;
      lu[i * n + k] = factor;
      for (let j = k + 1; j < n; j++) {
        lu[i * n + j] = lu[i * n + j]! - factor * lu[k * n + j]!;
      }
    }
  }
  return { lu, piv };
}

function solveDenseLU(lu: Float64Array, piv: Int32Array, n: number, b: Float64Array, x: Float64Array): void {
  for (let i = 0; i < n; i++) x[i] = b[piv[i]!]!;
  for (let i = 0; i < n; i++) {
    let sum = x[i]!;
    const row = i * n;
    for (let j = 0; j < i; j++) sum -= lu[row + j]! * x[j]!;
    x[i] = sum;
  }
  for (let i = n - 1; i >= 0; i--) {
    let sum = x[i]!;
    const row = i * n;
    for (let j = i + 1; j < n; j++) sum -= lu[row + j]! * x[j]!;
    const d = lu[row + i]!;
    x[i] = Math.abs(d) > 1e-15 ? sum / d : 0.0;
  }
}

/**
 * Smoothed-Aggregation Algebraic Multigrid (SA-AMG) Preconditioner.
 *
 * Builds a multigrid hierarchy recursively and exposes a symmetric V-cycle
 * (`applyVcycle`) suitable as a preconditioner for Conjugate Gradient (PCG).
 */
export class SmoothedAggregationAmg {
  public readonly levels: AmgLevel[] = [];
  private readonly smootherSweeps: number;
  private readonly smootherType: "jacobi" | "chebyshev";

  constructor(A: CsrMatrix, options: AmgOptions = {}) {
    const useBlockElasticity =
      options.dofPerNode === 3 &&
      options.nodeCoords !== undefined &&
      A.n > 0 &&
      A.n % 3 === 0 &&
      options.nodeCoords.length === A.n;
    const theta = options.strengthThreshold ?? (useBlockElasticity ? 0.08 : 0.25);
    const maxCoarseSize = options.maxCoarseSize ?? 64;
    const maxLevels = options.maxLevels ?? 12;
    this.smootherSweeps = options.smootherSweeps ?? 2;
    this.smootherType = options.smoother ?? "chebyshev";

    // Block-3 elasticity near-nullspace state across levels
    let numBlocks = useBlockElasticity ? A.n / 3 : 0;
    let blockOffsets: Int32Array = new Int32Array(0);
    let dofToBlock: Int32Array = new Int32Array(0);
    let currentB: Float64Array = new Float64Array(0);
    if (useBlockElasticity && options.nodeCoords) {
      blockOffsets = new Int32Array(numBlocks + 1);
      dofToBlock = new Int32Array(A.n);
      for (let i = 0; i < numBlocks; i++) {
        blockOffsets[i] = i * 3;
        dofToBlock[i * 3 + 0] = i;
        dofToBlock[i * 3 + 1] = i;
        dofToBlock[i * 3 + 2] = i;
      }
      blockOffsets[numBlocks] = A.n;
      currentB = buildInitialRigidBodyModes(options.nodeCoords, numBlocks);
    }

    let currentA = A;
    for (let lvl = 0; lvl < maxLevels; lvl++) {
      const n = currentA.n;
      const diag = extractDiagonal(currentA);
      const invDiag = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const d = diag[i]!;
        invDiag[i] = Math.abs(d) > 1e-30 ? 1.0 / d : 1.0;
      }
      const rhoEst = estimateSpectralRadius(currentA, invDiag);
      // Optimal damped-Jacobi relaxation weight strictly < 2 / rho(D^{-1} A)
      const omegaSmooth = options.omega ?? Math.min(0.8, 4.0 / (3.0 * Math.max(rhoEst, 1.0)));

      const level: AmgLevel = {
        A: currentA,
        invDiag,
        rhoEst,
        omegaSmooth,
        res: new Float64Array(n),
        tmp: new Float64Array(n),
        tmp2: new Float64Array(n),
      };
      this.levels.push(level);

      if (n <= maxCoarseSize || lvl === maxLevels - 1) {
        this.factorizeCoarsest(level);
        break;
      }

      // 1. Strength-of-connection & greedy aggregation
      // On coarser levels, Galerkin Dirichlet boundary dominance can reduce off-diagonal/diagonal
      // ratios; if coarsening stalls, progressively relax theta so hierarchy reaches maxCoarseSize.
      let P0: RectCsrMatrix;
      let numCoarseDofs: number;

      if (useBlockElasticity) {
        let effectiveTheta = theta;
        let { aggId, numAggs } = aggregateBlocks(currentA, numBlocks, dofToBlock, blockOffsets, effectiveTheta);
        while (numAggs > Math.floor(0.85 * numBlocks) && effectiveTheta > 1e-6) {
          effectiveTheta *= 0.25;
          ({ aggId, numAggs } = aggregateBlocks(currentA, numBlocks, dofToBlock, blockOffsets, effectiveTheta));
        }
        if (numAggs > Math.floor(0.85 * numBlocks)) {
          ({ aggId, numAggs } = aggregateBlocks(currentA, numBlocks, dofToBlock, blockOffsets, 0.0));
        }
        if (numAggs === 0) {
          this.factorizeCoarsest(level);
          break;
        }
        const built = buildBlockTentativeProlongator(
          n,
          numBlocks,
          blockOffsets,
          aggId,
          numAggs,
          currentB,
          lvl === 0 ? options.nodeCoords : undefined,
        );
        P0 = built.P0;
        numCoarseDofs = P0.cols;
        if (numCoarseDofs >= n || numCoarseDofs === 0) {
          this.factorizeCoarsest(level);
          break;
        }
        numBlocks = numAggs;
        blockOffsets = built.nextBlockOffsets;
        dofToBlock = built.nextDofToBlock;
        currentB = built.nextB;
      } else {
        let effectiveTheta = theta;
        let { aggId, numAggs } = aggregateGraph(currentA, diag, effectiveTheta);
        while (numAggs > Math.floor(0.85 * n) && effectiveTheta > 1e-6) {
          effectiveTheta *= 0.25;
          ({ aggId, numAggs } = aggregateGraph(currentA, diag, effectiveTheta));
        }
        if (numAggs > Math.floor(0.85 * n)) {
          ({ aggId, numAggs } = aggregateGraph(currentA, diag, 0.0));
        }
        if (numAggs >= n || numAggs === 0) {
          this.factorizeCoarsest(level);
          break;
        }
        P0 = buildTentativeProlongator(aggId, numAggs);
        numCoarseDofs = numAggs;
      }

      // 3. Damped-Jacobi prolongator smoothing: P = (I - (4 / (3 * rho)) D^{-1} A) P_0
      const omegaP = 4.0 / (3.0 * Math.max(rhoEst, 1.0));
      const P = smoothProlongator(currentA, invDiag, P0, omegaP);
      const R = transposeRectCsr(P);

      // 4. Galerkin coarse operator: A_c = P^T * A * P
      const ARect: RectCsrMatrix = {
        rows: n,
        cols: n,
        rowOffsets: currentA.rowOffsets,
        colIndices: currentA.colIndices,
        values: currentA.values,
      };
      const AP = spgemmRectCsr(ARect, P);
      const AcRect = spgemmRectCsr(R, AP);
      const Ac: CsrMatrix = {
        n: numCoarseDofs,
        rowOffsets: AcRect.rowOffsets,
        colIndices: AcRect.colIndices,
        values: AcRect.values,
      };

      level.P = P;
      level.R = R;
      level.coarseRhs = new Float64Array(numCoarseDofs);
      level.coarseSol = new Float64Array(numCoarseDofs);
      currentA = Ac;
    }
  }

  /** Number of multigrid levels in the hierarchy. */
  public get numLevels(): number {
    return this.levels.length;
  }

  /** Number of DOFs at the coarsest level. */
  public get coarseSize(): number {
    return this.levels[this.levels.length - 1]!.A.n;
  }

  /** Number of pre/post smoother sweeps per level. */
  public get numSmootherSweeps(): number {
    return this.smootherSweeps;
  }

  /** Solve the coarsest level direct factorization (used by GPU V-cycle runner). */
  public solveCoarsestLevel(level: AmgLevel, b: Float64Array, x: Float64Array): void {
    const n = level.A.n;
    if (level.coarseCholeskyL) {
      solveDenseCholesky(level.coarseCholeskyL, n, b, x);
    } else if (level.coarseDenseLU) {
      solveDenseLU(level.coarseDenseLU.lu, level.coarseDenseLU.piv, n, b, x);
    }
  }

  private factorizeCoarsest(level: AmgLevel): void {
    const { n, rowOffsets, colIndices, values } = level.A;
    const dense = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      const start = rowOffsets[i]!;
      const end = rowOffsets[i + 1]!;
      for (let k = start; k < end; k++) {
        dense[i * n + colIndices[k]!] = values[k]!;
      }
    }
    const L = factorizeDenseCholesky(dense, n);
    if (L) {
      level.coarseCholeskyL = L;
    } else {
      level.coarseDenseLU = factorizeDenseLU(dense, n);
    }
  }

  /**
   * Apply one symmetric V-cycle: computes z = M^{-1} * r.
   * Safe for use as an SPD preconditioner inside Conjugate Gradient (PCG).
   */
  public applyVcycle(r: Float64Array, z: Float64Array): void {
    z.fill(0.0);
    this.vcycleRecursive(0, r, z);
  }

  private vcycleRecursive(lvlIdx: number, b: Float64Array, x: Float64Array): void {
    const level = this.levels[lvlIdx]!;
    const n = level.A.n;

    // Coarsest level: exact direct solve
    if (lvlIdx === this.levels.length - 1 || !level.P || !level.R) {
      if (level.coarseCholeskyL) {
        solveDenseCholesky(level.coarseCholeskyL, n, b, x);
      } else if (level.coarseDenseLU) {
        solveDenseLU(level.coarseDenseLU.lu, level.coarseDenseLU.piv, n, b, x);
      }
      return;
    }

    // 1. Pre-smoothing
    this.smooth(level, b, x);

    // 2. Compute residual res = b - A * x
    spmvCsr(level.A, x, level.res);
    for (let i = 0; i < n; i++) {
      level.res[i] = b[i]! - level.res[i]!;
    }

    // 3. Restrict residual to coarse grid: r_c = R * res
    const coarseRhs = level.coarseRhs!;
    const coarseSol = level.coarseSol!;
    spmvRect(level.R, level.res, coarseRhs);
    coarseSol.fill(0.0);

    // 4. Coarse-grid correction
    this.vcycleRecursive(lvlIdx + 1, coarseRhs, coarseSol);

    // 5. Prolongate and update: x += P * e_c
    spmvRectAdd(level.P, coarseSol, x);

    // 6. Post-smoothing (symmetric to pre-smoothing)
    this.smooth(level, b, x);
  }

  /**
   * GPU-parallelizable symmetric smoother:
   *   - "jacobi": damped Jacobi sweeps x <- x + omega * D^{-1} * (b - A x)
   *   - "chebyshev": 1st-kind Chebyshev polynomial smoother on [0.2 * rho, 1.05 * rho]
   */
  private smooth(level: AmgLevel, b: Float64Array, x: Float64Array): void {
    const { A, invDiag, res, tmp } = level;
    const n = A.n;

    if (this.smootherType === "jacobi") {
      const omega = level.omegaSmooth;
      if (
        n >= 64 &&
        wasmJacobiSmoothF64(n, A.rowOffsets, A.colIndices, A.values, invDiag, b, x, omega, this.smootherSweeps)
      ) {
        return;
      }
      for (let s = 0; s < this.smootherSweeps; s++) {
        spmvCsr(A, x, res);
        for (let i = 0; i < n; i++) {
          x[i] = x[i]! + omega * invDiag[i]! * (b[i]! - res[i]!);
        }
      }
      return;
    }

    // Chebyshev polynomial smoother (degree = smootherSweeps)
    // Targets high-frequency spectrum [lambdaMin, lambdaMax] = [0.2 * rho, 1.05 * rho]
    const lambdaMax = 1.05 * level.rhoEst;
    const lambdaMin = 0.2 * level.rhoEst;
    const theta = 0.5 * (lambdaMax + lambdaMin);
    const delta = 0.5 * (lambdaMax - lambdaMin);
    const invTheta = 1.0 / theta;

    // Step 0: d_0 = (1 / theta) * D^{-1} * (b - A x), x += d_0
    spmvCsr(A, x, res);
    for (let i = 0; i < n; i++) {
      const di = invTheta * invDiag[i]! * (b[i]! - res[i]!);
      tmp[i] = di;
      x[i] = x[i]! + di;
    }

    if (this.smootherSweeps <= 1) return;

    const sigma1 = theta / delta;
    let rhoPrev = 1.0 / sigma1;
    for (let k = 1; k < this.smootherSweeps; k++) {
      const rhoCurr = 1.0 / (2.0 * sigma1 - rhoPrev);
      const beta = rhoCurr * rhoPrev;
      const alpha = (2.0 * rhoCurr) / delta;
      spmvCsr(A, x, res);
      for (let i = 0; i < n; i++) {
        const di = beta * tmp[i]! + alpha * invDiag[i]! * (b[i]! - res[i]!);
        tmp[i] = di;
        x[i] = x[i]! + di;
      }
      rhoPrev = rhoCurr;
    }
  }
}

function norm2(a: Float64Array): number {
  return Math.sqrt(dotFloat64(a, a));
}

/** Internal PCG driver shared by AMG-PCG and Jacobi-PCG. */
function runPcg(
  A: CsrMatrix,
  b: Float64Array,
  applyPreconditioner: (r: Float64Array, z: Float64Array) => void,
  options: PcgOptions = {},
): PcgSolveResult {
  const n = A.n;
  const tol = options.tolerance ?? 1e-8;
  const maxIter = options.maxIterations ?? 1000;
  const x = options.x0 ? new Float64Array(options.x0) : new Float64Array(n);

  const bNorm = norm2(b);
  if (bNorm === 0.0) {
    return { x, iterations: 0, residualNorm: 0.0, converged: true };
  }

  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const Ap = new Float64Array(n);

  // r = b - A * x
  spmvCsr(A, x, Ap);
  for (let i = 0; i < n; i++) r[i] = b[i]! - Ap[i]!;

  let relRes = norm2(r) / bNorm;
  if (relRes <= tol) {
    return { x, iterations: 0, residualNorm: relRes, converged: true };
  }

  applyPreconditioner(r, z);
  p.set(z);
  let rz = dotFloat64(r, z);

  let iter = 0;
  for (iter = 1; iter <= maxIter; iter++) {
    spmvCsr(A, p, Ap);
    const pAp = dotFloat64(p, Ap);
    if (pAp <= 1e-30) break;

    const alpha = rz / pAp;
    for (let i = 0; i < n; i++) {
      x[i] = x[i]! + alpha * p[i]!;
      r[i] = r[i]! - alpha * Ap[i]!;
    }

    relRes = norm2(r) / bNorm;
    if (relRes <= tol) {
      return { x, iterations: iter, residualNorm: relRes, converged: true };
    }

    applyPreconditioner(r, z);
    const rzNew = dotFloat64(r, z);
    if (Math.abs(rz) <= 1e-30) break;
    const beta = rzNew / rz;
    for (let i = 0; i < n; i++) {
      p[i] = z[i]! + beta * p[i]!;
    }
    rz = rzNew;
  }

  return { x, iterations: iter, residualNorm: relRes, converged: relRes <= tol };
}

/**
 * Solve SPD linear system A * x = b using Preconditioned Conjugate Gradient (PCG)
 * with Smoothed-Aggregation Algebraic Multigrid (SA-AMG) V-cycle preconditioning.
 */
export function solvePcgAmg(A: CsrMatrix, b: Float64Array, options: PcgAmgOptions = {}): PcgSolveResult {
  const amg = new SmoothedAggregationAmg(A, options.amg);
  return runPcg(A, b, (r, z) => amg.applyVcycle(r, z), options);
}

/**
 * Solve SPD linear system A * x = b using Preconditioned Conjugate Gradient (PCG)
 * with diagonal Jacobi preconditioning (baseline comparison).
 */
export function solvePcgJacobi(A: CsrMatrix, b: Float64Array, options: PcgOptions = {}): PcgSolveResult {
  const diag = extractDiagonal(A);
  const invDiag = new Float64Array(A.n);
  for (let i = 0; i < A.n; i++) {
    const d = diag[i]!;
    invDiag[i] = Math.abs(d) > 1e-30 ? 1.0 / d : 1.0;
  }
  if (A.n >= 64) {
    const x = options.x0 ? new Float64Array(options.x0) : new Float64Array(A.n);
    const tol = options.tolerance ?? 1e-8;
    const maxIter = options.maxIterations ?? 1000;
    const wasmRes = wasmPcgJacobiSolve(A.n, A.rowOffsets, A.colIndices, A.values, invDiag, b, x, tol, maxIter);
    if (wasmRes) return wasmRes;
  }
  return runPcg(
    A,
    b,
    (r, z) => {
      for (let i = 0; i < A.n; i++) z[i] = invDiag[i]! * r[i]!;
    },
    options,
  );
}
