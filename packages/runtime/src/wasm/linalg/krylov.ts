// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-GC AssemblyScript Krylov Subspace Solvers & ILU(0) Preconditioner.
 *
 * Implements:
 *  - CCS sparse matrix-vector product (`ccsMatVecWasm`)
 *  - Saad's IKJ static-pattern ILU(0) factorization and triangular solve (`ilu0FactorWasm`, `ilu0SolveWasm`)
 *  - Restarted GMRES(m) with Givens rotations (`gmresCcsWasm`)
 *  - BiCGStab (`bicgstabCcsWasm`)
 *  - Two-pass Modified Gram-Schmidt Arnoldi orthogonalization (`mgsOrthogonalizeWasm`)
 */

@unmanaged
export class FlatILU0 {
  n: u32;
  totalNnz: u32;
  rowPtr: usize;
  colIndices: usize;
  luValues: usize;
  diagPtr: usize;
  scratchY: usize;
}

export function ilu0FreeWasm(iluPtr: u32): void {
  if (iluPtr == 0) return;
  let ilu = changetype<FlatILU0>(iluPtr as usize);
  if (ilu.rowPtr != 0) heap.free(ilu.rowPtr);
  if (ilu.colIndices != 0) heap.free(ilu.colIndices);
  if (ilu.luValues != 0) heap.free(ilu.luValues);
  if (ilu.diagPtr != 0) heap.free(ilu.diagPtr);
  if (ilu.scratchY != 0) heap.free(ilu.scratchY);
  heap.free(iluPtr as usize);
}

export function ccsMatVecWasm(
  nRows: u32,
  nCols: u32,
  colPtrPtr: u32,
  rowIndicesPtr: u32,
  valuesPtr: u32,
  vPtr: u32,
  outPtr: u32,
): void {
  let colPtr = colPtrPtr as usize;
  let rowIndices = rowIndicesPtr as usize;
  let values = valuesPtr as usize;
  let v = vPtr as usize;
  let out = outPtr as usize;

  memory.fill(out, 0, (nRows as usize) << 3);

  for (let col: u32 = 0; col < nCols; col++) {
    let vj = load<f64>(v + ((col as usize) << 3));
    if (vj == 0.0) continue;
    let start = load<i32>(colPtr + ((col as usize) << 2)) as u32;
    let end = load<i32>(colPtr + (((col + 1) as usize) << 2)) as u32;
    for (let p: u32 = start; p < end; p++) {
      let row = load<i32>(rowIndices + ((p as usize) << 2)) as u32;
      let val = load<f64>(values + ((p as usize) << 3));
      let rOff = (row as usize) << 3;
      store<f64>(out + rOff, load<f64>(out + rOff) + val * vj);
    }
  }
}

export function ilu0FactorWasm(
  n: u32,
  colPtrPtr: u32,
  rowIndicesPtr: u32,
  valuesPtr: u32,
  outMetaPtr: u32,
): u32 {
  let aColPtr = colPtrPtr as usize;
  let aRowIndices = rowIndicesPtr as usize;
  let aValues = valuesPtr as usize;

  let nBytesI32 = (n as usize) << 2;
  let np1BytesI32 = ((n + 1) as usize) << 2;

  let rowCounts = heap.alloc(nBytesI32);
  let hasDiag = heap.alloc(n as usize);
  memory.fill(rowCounts, 0, nBytesI32);
  memory.fill(hasDiag, 0, n as usize);

  for (let col: u32 = 0; col < n; col++) {
    let start = load<i32>(aColPtr + ((col as usize) << 2)) as u32;
    let end = load<i32>(aColPtr + (((col + 1) as usize) << 2)) as u32;
    for (let p: u32 = start; p < end; p++) {
      let row = load<i32>(aRowIndices + ((p as usize) << 2)) as u32;
      let rcOff = (row as usize) << 2;
      store<i32>(rowCounts + rcOff, load<i32>(rowCounts + rcOff) + 1);
      if (row == col) {
        store<u8>(hasDiag + (row as usize), 1);
      }
    }
  }

  for (let i: u32 = 0; i < n; i++) {
    if (load<u8>(hasDiag + (i as usize)) == 0) {
      let rcOff = (i as usize) << 2;
      store<i32>(rowCounts + rcOff, load<i32>(rowCounts + rcOff) + 1);
    }
  }

  let iluPtr = heap.alloc(offsetof<FlatILU0>());
  let ilu = changetype<FlatILU0>(iluPtr);
  ilu.n = n;
  ilu.rowPtr = heap.alloc(np1BytesI32);
  store<i32>(ilu.rowPtr, 0);
  for (let i: u32 = 0; i < n; i++) {
    let prev = load<i32>(ilu.rowPtr + ((i as usize) << 2));
    let cnt = load<i32>(rowCounts + ((i as usize) << 2));
    store<i32>(ilu.rowPtr + (((i + 1) as usize) << 2), prev + cnt);
  }
  heap.free(rowCounts);

  let totalNnz = load<i32>(ilu.rowPtr + ((n as usize) << 2)) as u32;
  ilu.totalNnz = totalNnz;
  ilu.colIndices = heap.alloc((totalNnz as usize) << 2);
  ilu.luValues = heap.alloc((totalNnz as usize) << 3);
  ilu.diagPtr = heap.alloc(nBytesI32);
  ilu.scratchY = heap.alloc((n as usize) << 3);

  let writePos = heap.alloc(nBytesI32);
  memory.copy(writePos, ilu.rowPtr, nBytesI32);

  for (let col: u32 = 0; col < n; col++) {
    if (load<u8>(hasDiag + (col as usize)) == 0) {
      let cOff = (col as usize) << 2;
      let pos = load<i32>(writePos + cOff) as u32;
      store<i32>(ilu.colIndices + ((pos as usize) << 2), col as i32);
      store<f64>(ilu.luValues + ((pos as usize) << 3), 1e-12);
      store<i32>(writePos + cOff, (pos + 1) as i32);
      store<u8>(hasDiag + (col as usize), 1);
    }
    let start = load<i32>(aColPtr + ((col as usize) << 2)) as u32;
    let end = load<i32>(aColPtr + (((col + 1) as usize) << 2)) as u32;
    for (let p: u32 = start; p < end; p++) {
      let row = load<i32>(aRowIndices + ((p as usize) << 2)) as u32;
      let rOff = (row as usize) << 2;
      let pos = load<i32>(writePos + rOff) as u32;
      store<i32>(ilu.colIndices + ((pos as usize) << 2), col as i32);
      store<f64>(ilu.luValues + ((pos as usize) << 3), load<f64>(aValues + ((p as usize) << 3)));
      store<i32>(writePos + rOff, (pos + 1) as i32);
    }
  }
  heap.free(writePos);
  heap.free(hasDiag);

  // Sort each row and locate diagonal
  for (let i: u32 = 0; i < n; i++) {
    let start = load<i32>(ilu.rowPtr + ((i as usize) << 2)) as i32;
    let end = load<i32>(ilu.rowPtr + (((i + 1) as usize) << 2)) as i32;
    for (let p: i32 = start + 1; p < end; p++) {
      let cVal = load<i32>(ilu.colIndices + ((p as usize) << 2));
      let vVal = load<f64>(ilu.luValues + ((p as usize) << 3));
      let q: i32 = p - 1;
      while (q >= start) {
        let qc = load<i32>(ilu.colIndices + ((q as usize) << 2));
        if (qc <= cVal) break;
        store<i32>(ilu.colIndices + (((q + 1) as usize) << 2), qc);
        store<f64>(ilu.luValues + (((q + 1) as usize) << 3), load<f64>(ilu.luValues + ((q as usize) << 3)));
        q--;
      }
      store<i32>(ilu.colIndices + (((q + 1) as usize) << 2), cVal);
      store<f64>(ilu.luValues + (((q + 1) as usize) << 3), vVal);
    }
    for (let p: i32 = start; p < end; p++) {
      if (load<i32>(ilu.colIndices + ((p as usize) << 2)) == (i as i32)) {
        store<i32>(ilu.diagPtr + ((i as usize) << 2), p);
        break;
      }
    }
  }

  // Saad Algorithm 10.4 IKJ ILU(0)
  let iw = heap.alloc(nBytesI32);
  memory.fill(iw, 0xff, nBytesI32);

  for (let i: u32 = 0; i < n; i++) {
    let rowStart = load<i32>(ilu.rowPtr + ((i as usize) << 2));
    let rowEnd = load<i32>(ilu.rowPtr + (((i + 1) as usize) << 2));
    let diagIdx = load<i32>(ilu.diagPtr + ((i as usize) << 2));

    for (let p: i32 = rowStart; p < rowEnd; p++) {
      let c = load<i32>(ilu.colIndices + ((p as usize) << 2)) as u32;
      store<i32>(iw + ((c as usize) << 2), p);
    }

    for (let p: i32 = rowStart; p < diagIdx; p++) {
      let k = load<i32>(ilu.colIndices + ((p as usize) << 2)) as u32;
      let kDiag = load<i32>(ilu.diagPtr + ((k as usize) << 2));
      let ukk = load<f64>(ilu.luValues + ((kDiag as usize) << 3));
      let pivot: f64 = Math.abs(ukk) > 1e-15 ? ukk : ukk >= 0.0 ? 1e-15 : -1e-15;
      let lik = load<f64>(ilu.luValues + ((p as usize) << 3)) / pivot;
      store<f64>(ilu.luValues + ((p as usize) << 3), lik);

      let kEnd = load<i32>(ilu.rowPtr + (((k + 1) as usize) << 2));
      for (let kp: i32 = kDiag + 1; kp < kEnd; kp++) {
        let j = load<i32>(ilu.colIndices + ((kp as usize) << 2)) as u32;
        let ijPos = load<i32>(iw + ((j as usize) << 2));
        if (ijPos != -1) {
          let ijOff = (ijPos as usize) << 3;
          let kVal = load<f64>(ilu.luValues + ((kp as usize) << 3));
          store<f64>(ilu.luValues + ijOff, load<f64>(ilu.luValues + ijOff) - lik * kVal);
        }
      }
    }

    let dOff = (diagIdx as usize) << 3;
    let diagVal = load<f64>(ilu.luValues + dOff);
    if (Math.abs(diagVal) < 1e-15) {
      store<f64>(ilu.luValues + dOff, diagVal >= 0.0 ? 1e-12 : -1e-12);
    }

    for (let p: i32 = rowStart; p < rowEnd; p++) {
      let c = load<i32>(ilu.colIndices + ((p as usize) << 2)) as u32;
      store<i32>(iw + ((c as usize) << 2), -1);
    }
  }
  heap.free(iw);

  if (outMetaPtr != 0) {
    let out = outMetaPtr as usize;
    store<u32>(out, totalNnz);
    store<u32>(out + 4, ilu.rowPtr as u32);
    store<u32>(out + 8, ilu.colIndices as u32);
    store<u32>(out + 12, ilu.luValues as u32);
    store<u32>(out + 16, ilu.diagPtr as u32);
  }

  return iluPtr as u32;
}

export function ilu0SolveWasm(iluPtr: u32, rPtr: u32, outPtr: u32): void {
  let ilu = changetype<FlatILU0>(iluPtr as usize);
  let n = ilu.n;
  let r = rPtr as usize;
  let out = outPtr as usize;
  let y = ilu.scratchY;

  // Forward: L * y = r
  for (let i: u32 = 0; i < n; i++) {
    let sum = load<f64>(r + ((i as usize) << 3));
    let start = load<i32>(ilu.rowPtr + ((i as usize) << 2));
    let diag = load<i32>(ilu.diagPtr + ((i as usize) << 2));
    for (let p: i32 = start; p < diag; p++) {
      let col = load<i32>(ilu.colIndices + ((p as usize) << 2)) as u32;
      let lVal = load<f64>(ilu.luValues + ((p as usize) << 3));
      sum -= lVal * load<f64>(y + ((col as usize) << 3));
    }
    store<f64>(y + ((i as usize) << 3), sum);
  }

  // Backward: U * out = y
  for (let i: i32 = (n as i32) - 1; i >= 0; i--) {
    let uI = i as u32;
    let sum = load<f64>(y + ((uI as usize) << 3));
    let diag = load<i32>(ilu.diagPtr + ((uI as usize) << 2));
    let end = load<i32>(ilu.rowPtr + (((uI + 1) as usize) << 2));
    for (let p: i32 = diag + 1; p < end; p++) {
      let col = load<i32>(ilu.colIndices + ((p as usize) << 2)) as u32;
      let uVal = load<f64>(ilu.luValues + ((p as usize) << 3));
      sum -= uVal * load<f64>(out + ((col as usize) << 3));
    }
    let diagVal = load<f64>(ilu.luValues + ((diag as usize) << 3));
    store<f64>(out + ((uI as usize) << 3), sum / diagVal);
  }
}

@inline
function vecNorm2(ptr: usize, n: u32): f64 {
  let sum: f64 = 0.0;
  for (let i: u32 = 0; i < n; i++) {
    let v = load<f64>(ptr + ((i as usize) << 3));
    sum += v * v;
  }
  return Math.sqrt(sum);
}

@inline
function vecDot(aPtr: usize, bPtr: usize, n: u32): f64 {
  let sum: f64 = 0.0;
  for (let i: u32 = 0; i < n; i++) {
    let off = (i as usize) << 3;
    sum += load<f64>(aPtr + off) * load<f64>(bPtr + off);
  }
  return sum;
}

/**
 * Right-preconditioned Restarted GMRES(m) over a CCS matrix in WASM linear memory.
 * Returns `iterations` (>= 0) if converged, or `-(iterations + 1)` if maxIter reached.
 */
export function gmresCcsWasm(
  n: u32,
  colPtrPtr: u32,
  rowIndicesPtr: u32,
  valuesPtr: u32,
  bPtr: u32,
  xPtr: u32,
  iluPtr: u32,
  tol: f64,
  maxIter: i32,
  restart: i32,
  outResNormPtr: u32,
): i32 {
  if (n == 0) {
    store<f64>(outResNormPtr as usize, 0.0);
    return 0;
  }

  let m: i32 = restart < 1 ? 1 : restart;
  if (m > (n as i32)) m = n as i32;

  let b = bPtr as usize;
  let x = xPtr as usize;
  let nBytes = (n as usize) << 3;

  let r0Ptr = heap.alloc(nBytes);
  let wPtr = heap.alloc(nBytes);
  let zPtr = heap.alloc(nBytes);
  let VPtr = heap.alloc(((m + 1) as usize) * nBytes);
  let HPtr = heap.alloc((((m + 1) * m) as usize) << 3);
  let csPtr = heap.alloc((m as usize) << 3);
  let snPtr = heap.alloc((m as usize) << 3);
  let gPtr = heap.alloc(((m + 1) as usize) << 3);
  let yPtr = heap.alloc((m as usize) << 3);

  let bNorm = vecNorm2(b, n);
  let threshold: f64 = tol * (bNorm > 1.0 ? bNorm : 1.0);
  let totalIters: i32 = 0;
  let finalResNorm: f64 = 0.0;
  let converged = false;

  while (totalIters < maxIter) {
    ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, xPtr, r0Ptr as u32);
    for (let i: u32 = 0; i < n; i++) {
      let off = (i as usize) << 3;
      store<f64>(r0Ptr + off, load<f64>(b + off) - load<f64>(r0Ptr + off));
    }

    let beta = vecNorm2(r0Ptr, n);
    finalResNorm = beta;
    if (beta <= threshold) {
      converged = true;
      break;
    }

    let invBeta = 1.0 / beta;
    for (let i: u32 = 0; i < n; i++) {
      let off = (i as usize) << 3;
      store<f64>(VPtr + off, load<f64>(r0Ptr + off) * invBeta);
    }

    memory.fill(gPtr, 0, ((m + 1) as usize) << 3);
    store<f64>(gPtr, beta);
    memory.fill(HPtr, 0, (((m + 1) * m) as usize) << 3);

    let kReached: i32 = 0;
    for (let j: i32 = 0; j < m && totalIters < maxIter; j++) {
      totalIters++;
      kReached = j + 1;

      let vjPtr = VPtr + (j as usize) * nBytes;
      if (iluPtr != 0) {
        ilu0SolveWasm(iluPtr, vjPtr as u32, zPtr as u32);
      } else {
        memory.copy(zPtr, vjPtr, nBytes);
      }

      ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, zPtr as u32, wPtr as u32);

      // Modified Gram-Schmidt
      for (let i: i32 = 0; i <= j; i++) {
        let viPtr = VPtr + (i as usize) * nBytes;
        let hij = vecDot(wPtr, viPtr, n);
        store<f64>(HPtr + (((i * m + j) as usize) << 3), hij);
        for (let row: u32 = 0; row < n; row++) {
          let off = (row as usize) << 3;
          store<f64>(wPtr + off, load<f64>(wPtr + off) - hij * load<f64>(viPtr + off));
        }
      }

      let hNext = vecNorm2(wPtr, n);
      store<f64>(HPtr + ((((j + 1) * m + j) as usize) << 3), hNext);
      if (hNext > 1e-30) {
        let invH = 1.0 / hNext;
        let vNextPtr = VPtr + ((j + 1) as usize) * nBytes;
        for (let row: u32 = 0; row < n; row++) {
          let off = (row as usize) << 3;
          store<f64>(vNextPtr + off, load<f64>(wPtr + off) * invH);
        }
      }

      // Apply previous Givens rotations
      for (let i: i32 = 0; i < j; i++) {
        let csI = load<f64>(csPtr + ((i as usize) << 3));
        let snI = load<f64>(snPtr + ((i as usize) << 3));
        let h0Off = ((i * m + j) as usize) << 3;
        let h1Off = (((i + 1) * m + j) as usize) << 3;
        let h0 = load<f64>(HPtr + h0Off);
        let h1 = load<f64>(HPtr + h1Off);
        store<f64>(HPtr + h0Off, csI * h0 + snI * h1);
        store<f64>(HPtr + h1Off, -snI * h0 + csI * h1);
      }

      let hjjOff = ((j * m + j) as usize) << 3;
      let hj1Off = (((j + 1) * m + j) as usize) << 3;
      let hjj = load<f64>(HPtr + hjjOff);
      let hj1 = load<f64>(HPtr + hj1Off);
      let denom = Math.hypot(hjj, hj1);
      let csJ: f64 = denom > 1e-30 ? hjj / denom : 1.0;
      let snJ: f64 = denom > 1e-30 ? hj1 / denom : 0.0;
      store<f64>(csPtr + ((j as usize) << 3), csJ);
      store<f64>(snPtr + ((j as usize) << 3), snJ);

      store<f64>(HPtr + hjjOff, csJ * hjj + snJ * hj1);
      store<f64>(HPtr + hj1Off, 0.0);

      let gjOff = (j as usize) << 3;
      let gj = load<f64>(gPtr + gjOff);
      store<f64>(gPtr + gjOff, csJ * gj);
      let gNext = -snJ * gj;
      store<f64>(gPtr + (((j + 1) as usize) << 3), gNext);

      finalResNorm = Math.abs(gNext);
      if (finalResNorm <= threshold) {
        converged = true;
        break;
      }
    }

    // Back-substitution H[0..k-1][0..k-1] * y = g[0..k-1]
    for (let i: i32 = kReached - 1; i >= 0; i--) {
      let sum = load<f64>(gPtr + ((i as usize) << 3));
      for (let j: i32 = i + 1; j < kReached; j++) {
        sum -= load<f64>(HPtr + (((i * m + j) as usize) << 3)) * load<f64>(yPtr + ((j as usize) << 3));
      }
      let diag = load<f64>(HPtr + (((i * m + i) as usize) << 3));
      store<f64>(yPtr + ((i as usize) << 3), Math.abs(diag) > 1e-30 ? sum / diag : 0.0);
    }

    // x += M^{-1} (V * y)
    memory.fill(wPtr, 0, nBytes);
    for (let j: i32 = 0; j < kReached; j++) {
      let yj = load<f64>(yPtr + ((j as usize) << 3));
      let vjPtr = VPtr + (j as usize) * nBytes;
      for (let row: u32 = 0; row < n; row++) {
        let off = (row as usize) << 3;
        store<f64>(wPtr + off, load<f64>(wPtr + off) + yj * load<f64>(vjPtr + off));
      }
    }

    if (iluPtr != 0) {
      ilu0SolveWasm(iluPtr, wPtr as u32, zPtr as u32);
    } else {
      memory.copy(zPtr, wPtr, nBytes);
    }
    for (let row: u32 = 0; row < n; row++) {
      let off = (row as usize) << 3;
      store<f64>(x + off, load<f64>(x + off) + load<f64>(zPtr + off));
    }

    if (converged) break;
  }

  // Recompute exact residual norm on exit
  ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, xPtr, r0Ptr as u32);
  let sumSq: f64 = 0.0;
  for (let i: u32 = 0; i < n; i++) {
    let off = (i as usize) << 3;
    let d = load<f64>(b + off) - load<f64>(r0Ptr + off);
    sumSq += d * d;
  }
  finalResNorm = Math.sqrt(sumSq);

  heap.free(r0Ptr);
  heap.free(wPtr);
  heap.free(zPtr);
  heap.free(VPtr);
  heap.free(HPtr);
  heap.free(csPtr);
  heap.free(snPtr);
  heap.free(gPtr);
  heap.free(yPtr);

  store<f64>(outResNormPtr as usize, finalResNorm);
  return (converged || finalResNorm <= threshold) ? totalIters : -(totalIters + 1);
}

/**
 * Right-preconditioned BiCGStab over a CCS matrix in WASM linear memory.
 * Returns `iterations` (>= 0) if converged, or `-(iterations + 1)` if not converged.
 */
export function bicgstabCcsWasm(
  n: u32,
  colPtrPtr: u32,
  rowIndicesPtr: u32,
  valuesPtr: u32,
  bPtr: u32,
  xPtr: u32,
  iluPtr: u32,
  tol: f64,
  maxIter: i32,
  outResNormPtr: u32,
): i32 {
  if (n == 0) {
    store<f64>(outResNormPtr as usize, 0.0);
    return 0;
  }

  let b = bPtr as usize;
  let x = xPtr as usize;
  let nBytes = (n as usize) << 3;

  let rPtr = heap.alloc(nBytes);
  let rHatPtr = heap.alloc(nBytes);
  let pPtr = heap.alloc(nBytes);
  let vPtr = heap.alloc(nBytes);
  let sPtr = heap.alloc(nBytes);
  let tPtr = heap.alloc(nBytes);
  let yPtr = heap.alloc(nBytes);
  let zPtr = heap.alloc(nBytes);

  memory.fill(pPtr, 0, nBytes);
  memory.fill(vPtr, 0, nBytes);

  let bNorm = vecNorm2(b, n);
  let threshold: f64 = tol * (bNorm > 1.0 ? bNorm : 1.0);

  ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, xPtr, rPtr as u32);
  for (let i: u32 = 0; i < n; i++) {
    let off = (i as usize) << 3;
    let ri = load<f64>(b + off) - load<f64>(rPtr + off);
    store<f64>(rPtr + off, ri);
    store<f64>(rHatPtr + off, ri);
  }

  let resNorm = vecNorm2(rPtr, n);
  if (resNorm <= threshold) {
    heap.free(rPtr);
    heap.free(rHatPtr);
    heap.free(pPtr);
    heap.free(vPtr);
    heap.free(sPtr);
    heap.free(tPtr);
    heap.free(yPtr);
    heap.free(zPtr);
    store<f64>(outResNormPtr as usize, resNorm);
    return 0;
  }

  let rhoPrev: f64 = 1.0;
  let alpha: f64 = 1.0;
  let omega: f64 = 1.0;
  let iters: i32 = 0;
  let converged = false;

  for (let k: i32 = 0; k < maxIter; k++) {
    iters++;
    let rho = vecDot(rHatPtr, rPtr, n);
    if (Math.abs(rho) < 1e-30) break;

    let beta: f64 = (rho / rhoPrev) * (alpha / omega);
    for (let i: u32 = 0; i < n; i++) {
      let off = (i as usize) << 3;
      let pi = load<f64>(rPtr + off) + beta * (load<f64>(pPtr + off) - omega * load<f64>(vPtr + off));
      store<f64>(pPtr + off, pi);
    }

    if (iluPtr != 0) {
      ilu0SolveWasm(iluPtr, pPtr as u32, yPtr as u32);
    } else {
      memory.copy(yPtr, pPtr, nBytes);
    }
    ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, yPtr as u32, vPtr as u32);

    let denom = vecDot(rHatPtr, vPtr, n);
    if (Math.abs(denom) < 1e-30) break;
    alpha = rho / denom;

    for (let i: u32 = 0; i < n; i++) {
      let off = (i as usize) << 3;
      store<f64>(sPtr + off, load<f64>(rPtr + off) - alpha * load<f64>(vPtr + off));
    }

    let sNorm = vecNorm2(sPtr, n);
    if (sNorm <= threshold) {
      for (let i: u32 = 0; i < n; i++) {
        let off = (i as usize) << 3;
        store<f64>(x + off, load<f64>(x + off) + alpha * load<f64>(yPtr + off));
      }
      resNorm = sNorm;
      converged = true;
      break;
    }

    if (iluPtr != 0) {
      ilu0SolveWasm(iluPtr, sPtr as u32, zPtr as u32);
    } else {
      memory.copy(zPtr, sPtr, nBytes);
    }
    ccsMatVecWasm(n, n, colPtrPtr, rowIndicesPtr, valuesPtr, zPtr as u32, tPtr as u32);

    let tt = vecDot(tPtr, tPtr, n);
    if (tt < 1e-30) break;
    omega = vecDot(tPtr, sPtr, n) / tt;

    for (let i: u32 = 0; i < n; i++) {
      let off = (i as usize) << 3;
      store<f64>(x + off, load<f64>(x + off) + alpha * load<f64>(yPtr + off) + omega * load<f64>(zPtr + off));
      store<f64>(rPtr + off, load<f64>(sPtr + off) - omega * load<f64>(tPtr + off));
    }

    resNorm = vecNorm2(rPtr, n);
    if (resNorm <= threshold) {
      converged = true;
      break;
    }
    if (Math.abs(omega) < 1e-30) break;
    rhoPrev = rho;
  }

  heap.free(rPtr);
  heap.free(rHatPtr);
  heap.free(pPtr);
  heap.free(vPtr);
  heap.free(sPtr);
  heap.free(tPtr);
  heap.free(yPtr);
  heap.free(zPtr);

  store<f64>(outResNormPtr as usize, resNorm);
  return converged ? iters : -(iters + 1);
}

/**
 * Two-pass Modified Gram-Schmidt orthogonalization for Arnoldi iteration.
 * Orthogonalizes `w` (length n) against columns 0..k of `qMat` (row-major or column-strided: column j at offset j*n),
 * accumulating projections into `hCol[0..k]` and returning final `||w||_2`.
 */
export function mgsOrthogonalizeWasm(
  n: u32,
  k: u32,
  qMatPtr: u32,
  wPtr: u32,
  hColPtr: u32,
): f64 {
  let qMat = qMatPtr as usize;
  let w = wPtr as usize;
  let hCol = hColPtr as usize;
  let nBytes = (n as usize) << 3;

  for (let i: u32 = 0; i <= k; i++) {
    let qi = qMat + (i as usize) * nBytes;
    let dot = vecDot(w, qi, n);
    store<f64>(hCol + ((i as usize) << 3), dot);
    for (let row: u32 = 0; row < n; row++) {
      let off = (row as usize) << 3;
      store<f64>(w + off, load<f64>(w + off) - dot * load<f64>(qi + off));
    }
  }

  // Second pass (DGKS reorthogonalization)
  for (let i: u32 = 0; i <= k; i++) {
    let qi = qMat + (i as usize) * nBytes;
    let corr = vecDot(w, qi, n);
    let hOff = (i as usize) << 3;
    store<f64>(hCol + hOff, load<f64>(hCol + hOff) + corr);
    for (let row: u32 = 0; row < n; row++) {
      let off = (row as usize) << 3;
      store<f64>(w + off, load<f64>(w + off) - corr * load<f64>(qi + off));
    }
  }

  return vecNorm2(w, n);
}

// ─────────────────────────────────────────────────────────────────────────────
// Dense MatVec & Jacobi Preconditioner
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Dense row-major matrix-vector product `y = A * x` where `A` is `n x n`.
 */
export function denseMatVecWasm(n: i32, aPtr: usize, xPtr: usize, yPtr: usize): void {
  if (n <= 0) return;
  let nU = n as usize;
  for (let i: i32 = 0; i < n; i++) {
    let sum: f64 = 0.0;
    let rowOff: usize = (i as usize) * nU;
    for (let j: i32 = 0; j < n; j++) {
      let aVal = load<f64>(aPtr + ((rowOff + (j as usize)) << 3));
      let xVal = load<f64>(xPtr + ((j as usize) << 3));
      sum += aVal * xVal;
    }
    store<f64>(yPtr + ((i as usize) << 3), sum);
  }
}

/**
 * Extracts inverse diagonal `outInvDiag[i] = 1 / A[i, i]` from a CCS sparse matrix.
 */
export function jacobiPrecondSetupWasm(
  n: i32,
  colPtrPtr: usize,
  rowIndPtr: usize,
  valuesPtr: usize,
  outInvDiagPtr: usize,
): void {
  if (n <= 0) return;
  for (let i: i32 = 0; i < n; i++) {
    store<f64>(outInvDiagPtr + ((i as usize) << 3), 1.0);
  }
  for (let col: i32 = 0; col < n; col++) {
    let start = load<i32>(colPtrPtr + ((col as usize) << 2));
    let end = load<i32>(colPtrPtr + (((col + 1) as usize) << 2));
    for (let p: i32 = start; p < end; p++) {
      let row = load<i32>(rowIndPtr + ((p as usize) << 2));
      if (row == col) {
        let d = load<f64>(valuesPtr + ((p as usize) << 3));
        store<f64>(outInvDiagPtr + ((col as usize) << 3), Math.abs(d) > 1e-15 ? 1.0 / d : 1.0);
        break;
      }
    }
  }
}

/**
 * Extracts inverse diagonal `outInvDiag[i] = 1 / A[i, i]` from a dense row-major `n x n` matrix.
 */
export function jacobiDensePrecondSetupWasm(n: i32, aPtr: usize, outInvDiagPtr: usize): void {
  if (n <= 0) return;
  let nU = n as usize;
  for (let i: i32 = 0; i < n; i++) {
    let d = load<f64>(aPtr + (((i as usize) * nU + (i as usize)) << 3));
    store<f64>(outInvDiagPtr + ((i as usize) << 3), Math.abs(d) > 1e-15 ? 1.0 / d : 1.0);
  }
}

/**
 * Applies Jacobi diagonal preconditioning `z[i] = r[i] * invDiag[i]`.
 */
export function jacobiPrecondSolveWasm(n: i32, invDiagPtr: usize, rPtr: usize, zPtr: usize): void {
  if (n <= 0) return;
  for (let i: i32 = 0; i < n; i++) {
    let off = (i as usize) << 3;
    store<f64>(zPtr + off, load<f64>(rPtr + off) * load<f64>(invDiagPtr + off));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared Sparse Helpers (Dynamic Buffers, Heapsort, CCS -> Compact CSR)
// ─────────────────────────────────────────────────────────────────────────────

function growI32Buf(ptr: usize, usedLen: i32, newCap: i32): usize {
  let nextPtr = heap.alloc((newCap as usize) << 2);
  if (usedLen > 0) {
    memory.copy(nextPtr, ptr, (usedLen as usize) << 2);
  }
  heap.free(ptr);
  return nextPtr;
}

function growF64Buf(ptr: usize, usedLen: i32, newCap: i32): usize {
  let nextPtr = heap.alloc((newCap as usize) << 3);
  if (usedLen > 0) {
    memory.copy(nextPtr, ptr, (usedLen as usize) << 3);
  }
  heap.free(ptr);
  return nextPtr;
}

@inline
function minHeapPushI32(heapPtr: usize, len: i32, val: i32): i32 {
  let idx = len;
  store<i32>(heapPtr + ((idx as usize) << 2), val);
  while (idx > 0) {
    let parent = (idx - 1) >> 1;
    let pVal = load<i32>(heapPtr + ((parent as usize) << 2));
    if (pVal <= val) break;
    store<i32>(heapPtr + ((idx as usize) << 2), pVal);
    store<i32>(heapPtr + ((parent as usize) << 2), val);
    idx = parent;
  }
  return len + 1;
}

@inline
function minHeapPopI32(heapPtr: usize, len: i32): i32 {
  let top = load<i32>(heapPtr);
  let lastIdx = len - 1;
  if (lastIdx > 0) {
    let x = load<i32>(heapPtr + ((lastIdx as usize) << 2));
    store<i32>(heapPtr, x);
    let idx: i32 = 0;
    while (true) {
      let left = (idx << 1) + 1;
      if (left >= lastIdx) break;
      let right = left + 1;
      let smallest = left;
      let leftVal = load<i32>(heapPtr + ((left as usize) << 2));
      if (right < lastIdx) {
        let rightVal = load<i32>(heapPtr + ((right as usize) << 2));
        if (rightVal < leftVal) {
          smallest = right;
          leftVal = rightVal;
        }
      }
      if (x <= leftVal) break;
      store<i32>(heapPtr + ((idx as usize) << 2), leftVal);
      store<i32>(heapPtr + ((smallest as usize) << 2), x);
      idx = smallest;
    }
  }
  return top;
}

@inline
function swapPair(idxPtr: usize, valPtr: usize, a: i32, b: i32): void {
  let aI = (a as usize) << 2;
  let bI = (b as usize) << 2;
  let tmpIdx = load<i32>(idxPtr + aI);
  store<i32>(idxPtr + aI, load<i32>(idxPtr + bI));
  store<i32>(idxPtr + bI, tmpIdx);

  let aF = (a as usize) << 3;
  let bF = (b as usize) << 3;
  let tmpVal = load<f64>(valPtr + aF);
  store<f64>(valPtr + aF, load<f64>(valPtr + bF));
  store<f64>(valPtr + bF, tmpVal);
}

function siftDownMinAbs(idxPtr: usize, valPtr: usize, root: i32, end: i32): void {
  let r = root;
  while ((r << 1) + 1 < end) {
    let left = (r << 1) + 1;
    let right = left + 1;
    let smallest = r;
    let smallestAbs = Math.abs(load<f64>(valPtr + ((smallest as usize) << 3)));
    let leftAbs = Math.abs(load<f64>(valPtr + ((left as usize) << 3)));
    if (leftAbs < smallestAbs) {
      smallest = left;
      smallestAbs = leftAbs;
    }
    if (right < end) {
      let rightAbs = Math.abs(load<f64>(valPtr + ((right as usize) << 3)));
      if (rightAbs < smallestAbs) {
        smallest = right;
      }
    }
    if (smallest == r) break;
    swapPair(idxPtr, valPtr, r, smallest);
    r = smallest;
  }
}

function sortPairsByAbsDesc(idxPtr: usize, valPtr: usize, len: i32): void {
  if (len <= 1) return;
  for (let start: i32 = (len - 2) >> 1; start >= 0; start--) {
    siftDownMinAbs(idxPtr, valPtr, start, len);
  }
  for (let end: i32 = len - 1; end > 0; end--) {
    swapPair(idxPtr, valPtr, 0, end);
    siftDownMinAbs(idxPtr, valPtr, 0, end);
  }
}

function siftDownMaxCol(idxPtr: usize, valPtr: usize, root: i32, end: i32): void {
  let r = root;
  while ((r << 1) + 1 < end) {
    let left = (r << 1) + 1;
    let right = left + 1;
    let largest = r;
    let largestCol = load<i32>(idxPtr + ((largest as usize) << 2));
    let leftCol = load<i32>(idxPtr + ((left as usize) << 2));
    if (leftCol > largestCol) {
      largest = left;
      largestCol = leftCol;
    }
    if (right < end) {
      let rightCol = load<i32>(idxPtr + ((right as usize) << 2));
      if (rightCol > largestCol) {
        largest = right;
      }
    }
    if (largest == r) break;
    swapPair(idxPtr, valPtr, r, largest);
    r = largest;
  }
}

function sortPairsByColAsc(idxPtr: usize, valPtr: usize, len: i32): void {
  if (len <= 1) return;
  for (let start: i32 = (len - 2) >> 1; start >= 0; start--) {
    siftDownMaxCol(idxPtr, valPtr, start, len);
  }
  for (let end: i32 = len - 1; end > 0; end--) {
    swapPair(idxPtr, valPtr, 0, end);
    siftDownMaxCol(idxPtr, valPtr, 0, end);
  }
}

@unmanaged
class CsrMatrixRaw {
  rowPtr: usize;
  colIndices: usize;
  values: usize;
  nnz: i32;
}

/**
 * Converts a square `n x n` CCS matrix into a duplicate-coalesced, column-sorted CSR matrix.
 * Caller owns the returned `CsrMatrixRaw` and its inner arrays.
 */
function ccsToCompactCsr(
  n: i32,
  colPtrPtr: usize,
  rowIndPtr: usize,
  valuesPtr: usize,
): usize {
  let nBytesI32 = (n as usize) << 2;
  let rowCounts = heap.alloc(nBytesI32);
  memory.fill(rowCounts, 0, nBytesI32);

  for (let col: i32 = 0; col < n; col++) {
    let start = load<i32>(colPtrPtr + ((col as usize) << 2));
    let end = load<i32>(colPtrPtr + (((col + 1) as usize) << 2));
    for (let p: i32 = start; p < end; p++) {
      let val = load<f64>(valuesPtr + ((p as usize) << 3));
      if (val != 0.0) {
        let row = load<i32>(rowIndPtr + ((p as usize) << 2));
        if (row >= 0 && row < n) {
          let off = (row as usize) << 2;
          store<i32>(rowCounts + off, load<i32>(rowCounts + off) + 1);
        }
      }
    }
  }

  let rowPtr = heap.alloc(((n + 1) as usize) << 2);
  store<i32>(rowPtr, 0);
  for (let i: i32 = 0; i < n; i++) {
    let prev = load<i32>(rowPtr + ((i as usize) << 2));
    let cnt = load<i32>(rowCounts + ((i as usize) << 2));
    store<i32>(rowPtr + (((i + 1) as usize) << 2), prev + cnt);
  }
  heap.free(rowCounts);

  let rawNnz = load<i32>(rowPtr + ((n as usize) << 2));
  let colIndices = heap.alloc(rawNnz > 0 ? (rawNnz as usize) << 2 : 4);
  let values = heap.alloc(rawNnz > 0 ? (rawNnz as usize) << 3 : 8);

  let writePos = heap.alloc(nBytesI32);
  memory.copy(writePos, rowPtr, nBytesI32);
  let hasCoalesced = false;

  for (let col: i32 = 0; col < n; col++) {
    let start = load<i32>(colPtrPtr + ((col as usize) << 2));
    let end = load<i32>(colPtrPtr + (((col + 1) as usize) << 2));
    for (let p: i32 = start; p < end; p++) {
      let val = load<f64>(valuesPtr + ((p as usize) << 3));
      if (val == 0.0) continue;
      let row = load<i32>(rowIndPtr + ((p as usize) << 2));
      if (row < 0 || row >= n) continue;

      let rStart = load<i32>(rowPtr + ((row as usize) << 2));
      let rOff = (row as usize) << 2;
      let pos = load<i32>(writePos + rOff);
      if (pos > rStart && load<i32>(colIndices + (((pos - 1) as usize) << 2)) == col) {
        let vOff = ((pos - 1) as usize) << 3;
        store<f64>(values + vOff, load<f64>(values + vOff) + val);
        hasCoalesced = true;
      } else {
        store<i32>(colIndices + ((pos as usize) << 2), col);
        store<f64>(values + ((pos as usize) << 3), val);
        store<i32>(writePos + rOff, pos + 1);
      }
    }
  }

  let finalNnz = rawNnz;
  if (hasCoalesced) {
    let compactPos: i32 = 0;
    for (let i: i32 = 0; i < n; i++) {
      let rStart = load<i32>(rowPtr + ((i as usize) << 2));
      let rEnd = load<i32>(writePos + ((i as usize) << 2));
      store<i32>(rowPtr + ((i as usize) << 2), compactPos);
      for (let p: i32 = rStart; p < rEnd; p++) {
        if (compactPos != p) {
          store<i32>(colIndices + ((compactPos as usize) << 2), load<i32>(colIndices + ((p as usize) << 2)));
          store<f64>(values + ((compactPos as usize) << 3), load<f64>(values + ((p as usize) << 3)));
        }
        compactPos++;
      }
    }
    store<i32>(rowPtr + ((n as usize) << 2), compactPos);
    finalNnz = compactPos;
  }
  heap.free(writePos);

  let csrPtr = heap.alloc(offsetof<CsrMatrixRaw>());
  let csr = changetype<CsrMatrixRaw>(csrPtr);
  csr.rowPtr = rowPtr;
  csr.colIndices = colIndices;
  csr.values = values;
  csr.nnz = finalNnz;
  return csrPtr;
}

// ─────────────────────────────────────────────────────────────────────────────
// Saad Dual-Threshold ILUT(p, tau) Preconditioner
// ─────────────────────────────────────────────────────────────────────────────

@unmanaged
export class FlatILUT {
  n: i32;
  lTotal: i32;
  uTotal: i32;
  lRowPtr: usize;
  lColIndices: usize;
  lValues: usize;
  uRowPtr: usize;
  uColIndices: usize;
  uValues: usize;
  scratchY: usize;
}

export function ilutFreeWasm(handlePtr: usize): void {
  if (handlePtr == 0) return;
  let fac = changetype<FlatILUT>(handlePtr);
  if (fac.lRowPtr != 0) heap.free(fac.lRowPtr);
  if (fac.lColIndices != 0) heap.free(fac.lColIndices);
  if (fac.lValues != 0) heap.free(fac.lValues);
  if (fac.uRowPtr != 0) heap.free(fac.uRowPtr);
  if (fac.uColIndices != 0) heap.free(fac.uColIndices);
  if (fac.uValues != 0) heap.free(fac.uValues);
  if (fac.scratchY != 0) heap.free(fac.scratchY);
  heap.free(handlePtr);
}

export function ilutGetMetaWasm(handlePtr: usize, outMetaPtr: usize): void {
  if (handlePtr == 0 || outMetaPtr == 0) return;
  let fac = changetype<FlatILUT>(handlePtr);
  store<u32>(outMetaPtr, fac.lTotal as u32);
  store<u32>(outMetaPtr + 4, fac.lRowPtr as u32);
  store<u32>(outMetaPtr + 8, fac.lColIndices as u32);
  store<u32>(outMetaPtr + 12, fac.lValues as u32);
  store<u32>(outMetaPtr + 16, fac.uTotal as u32);
  store<u32>(outMetaPtr + 20, fac.uRowPtr as u32);
  store<u32>(outMetaPtr + 24, fac.uColIndices as u32);
  store<u32>(outMetaPtr + 28, fac.uValues as u32);
}

/**
 * Saad's Dual-Threshold Incomplete LU Factorization `ILUT(fillFactor, dropTol)` on a CCS matrix.
 * Returns a pointer to `FlatILUT` (freed via `ilutFreeWasm`), or `0` if `n <= 0`.
 */
export function ilutFactorWasm(
  n: i32,
  colPtrPtr: usize,
  rowIndPtr: usize,
  valuesPtr: usize,
  fillFactor: i32,
  dropTol: f64,
): usize {
  if (n <= 0) return 0;

  let maxFill: i32 = fillFactor < 1 ? 1 : fillFactor;
  let csrPtr = ccsToCompactCsr(n, colPtrPtr, rowIndPtr, valuesPtr);
  let csr = changetype<CsrMatrixRaw>(csrPtr);
  let srcRowPtr = csr.rowPtr;
  let srcCols = csr.colIndices;
  let srcVals = csr.values;
  let srcNnz = csr.nnz;
  heap.free(csrPtr);

  let np1BytesI32 = ((n + 1) as usize) << 2;
  let nBytesI32 = (n as usize) << 2;
  let nBytesF64 = (n as usize) << 3;

  let lRowPtr = heap.alloc(np1BytesI32);
  let uRowPtr = heap.alloc(np1BytesI32);
  store<i32>(lRowPtr, 0);
  store<i32>(uRowPtr, 0);

  let lCap: i32 = srcNnz > 256 ? srcNnz * 2 : 256;
  let uCap: i32 = srcNnz + n > 256 ? (srcNnz + n) * 2 : 256;
  let lColIndices = heap.alloc((lCap as usize) << 2);
  let lValues = heap.alloc((lCap as usize) << 3);
  let uColIndices = heap.alloc((uCap as usize) << 2);
  let uValues = heap.alloc((uCap as usize) << 3);

  let lTotal: i32 = 0;
  let uTotal: i32 = 0;

  let uDiag = heap.alloc(nBytesF64);
  let iw = heap.alloc(nBytesI32);
  memory.fill(iw, 0xff, nBytesI32);

  let initRowCap: i32 = n < 256 ? n : 256;
  if (initRowCap < 16) initRowCap = 16;

  let wCap: i32 = initRowCap;
  let wIdx = heap.alloc((wCap as usize) << 2);
  let wVal = heap.alloc((wCap as usize) << 3);

  let heapCap: i32 = initRowCap;
  let lowerHeap = heap.alloc((heapCap as usize) << 2);

  let lTempCap: i32 = initRowCap;
  let lTempIdx = heap.alloc((lTempCap as usize) << 2);
  let lTempVal = heap.alloc((lTempCap as usize) << 3);

  let uTempCap: i32 = initRowCap;
  let uTempIdx = heap.alloc((uTempCap as usize) << 2);
  let uTempVal = heap.alloc((uTempCap as usize) << 3);

  for (let i: i32 = 0; i < n; i++) {
    let rStart = load<i32>(srcRowPtr + ((i as usize) << 2));
    let rEnd = load<i32>(srcRowPtr + (((i + 1) as usize) << 2));

    let rowNormSq: f64 = 0.0;
    let wLen: i32 = 0;
    let lowerHeapLen: i32 = 0;

    for (let p: i32 = rStart; p < rEnd; p++) {
      let col = load<i32>(srcCols + ((p as usize) << 2));
      let val = load<f64>(srcVals + ((p as usize) << 3));
      rowNormSq += val * val;

      if (wLen >= wCap) {
        let nextCap = wCap * 2;
        if (nextCap > n) nextCap = n;
        if (nextCap <= wLen) nextCap = wLen + 1;
        wIdx = growI32Buf(wIdx, wLen, nextCap);
        wVal = growF64Buf(wVal, wLen, nextCap);
        wCap = nextCap;
      }
      store<i32>(wIdx + ((wLen as usize) << 2), col);
      store<f64>(wVal + ((wLen as usize) << 3), val);
      store<i32>(iw + ((col as usize) << 2), wLen);
      wLen++;

      if (col < i) {
        if (lowerHeapLen >= heapCap) {
          let nextCap = heapCap * 2;
          if (nextCap > n) nextCap = n;
          if (nextCap <= lowerHeapLen) nextCap = lowerHeapLen + 1;
          lowerHeap = growI32Buf(lowerHeap, lowerHeapLen, nextCap);
          heapCap = nextCap;
        }
        lowerHeapLen = minHeapPushI32(lowerHeap, lowerHeapLen, col);
      }
    }

    let thresh = dropTol * Math.sqrt(rowNormSq);
    let lTempLen: i32 = 0;

    while (lowerHeapLen > 0) {
      let k = minHeapPopI32(lowerHeap, lowerHeapLen);
      lowerHeapLen--;

      let kPos = load<i32>(iw + ((k as usize) << 2));
      let wik = load<f64>(wVal + ((kPos as usize) << 3));
      if (Math.abs(wik) <= thresh) continue;

      let ukk = load<f64>(uDiag + ((k as usize) << 3));
      let lik: f64 = Math.abs(ukk) > 1e-15 ? wik / ukk : 0.0;
      if (Math.abs(lik) <= thresh) continue;

      if (lTempLen >= lTempCap) {
        let nextCap = lTempCap * 2;
        if (nextCap > n) nextCap = n;
        if (nextCap <= lTempLen) nextCap = lTempLen + 1;
        lTempIdx = growI32Buf(lTempIdx, lTempLen, nextCap);
        lTempVal = growF64Buf(lTempVal, lTempLen, nextCap);
        lTempCap = nextCap;
      }
      store<i32>(lTempIdx + ((lTempLen as usize) << 2), k);
      store<f64>(lTempVal + ((lTempLen as usize) << 3), lik);
      lTempLen++;

      let ukStart = load<i32>(uRowPtr + ((k as usize) << 2));
      let ukEnd = load<i32>(uRowPtr + (((k + 1) as usize) << 2));
      for (let kp: i32 = ukStart + 1; kp < ukEnd; kp++) {
        let j = load<i32>(uColIndices + ((kp as usize) << 2));
        let ukj = load<f64>(uValues + ((kp as usize) << 3));
        let jPos = load<i32>(iw + ((j as usize) << 2));
        if (jPos == -1) {
          if (wLen >= wCap) {
            let nextCap = wCap * 2;
            if (nextCap > n) nextCap = n;
            if (nextCap <= wLen) nextCap = wLen + 1;
            wIdx = growI32Buf(wIdx, wLen, nextCap);
            wVal = growF64Buf(wVal, wLen, nextCap);
            wCap = nextCap;
          }
          store<i32>(wIdx + ((wLen as usize) << 2), j);
          store<f64>(wVal + ((wLen as usize) << 3), -lik * ukj);
          store<i32>(iw + ((j as usize) << 2), wLen);
          wLen++;

          if (j < i) {
            if (lowerHeapLen >= heapCap) {
              let nextCap = heapCap * 2;
              if (nextCap > n) nextCap = n;
              if (nextCap <= lowerHeapLen) nextCap = lowerHeapLen + 1;
              lowerHeap = growI32Buf(lowerHeap, lowerHeapLen, nextCap);
              heapCap = nextCap;
            }
            lowerHeapLen = minHeapPushI32(lowerHeap, lowerHeapLen, j);
          }
        } else {
          let jOff = (jPos as usize) << 3;
          store<f64>(wVal + jOff, load<f64>(wVal + jOff) - lik * ukj);
        }
      }
    }

    // Apply dual-threshold truncation to L row
    if (lTempLen > maxFill) {
      sortPairsByAbsDesc(lTempIdx, lTempVal, lTempLen);
      lTempLen = maxFill;
    }
    sortPairsByColAsc(lTempIdx, lTempVal, lTempLen);

    if (lTotal + lTempLen > lCap) {
      let nextCap = lCap * 2;
      while (nextCap < lTotal + lTempLen) nextCap *= 2;
      lColIndices = growI32Buf(lColIndices, lTotal, nextCap);
      lValues = growF64Buf(lValues, lTotal, nextCap);
      lCap = nextCap;
    }
    for (let k: i32 = 0; k < lTempLen; k++) {
      store<i32>(lColIndices + ((lTotal as usize) << 2), load<i32>(lTempIdx + ((k as usize) << 2)));
      store<f64>(lValues + ((lTotal as usize) << 3), load<f64>(lTempVal + ((k as usize) << 3)));
      lTotal++;
    }
    store<i32>(lRowPtr + (((i + 1) as usize) << 2), lTotal);

    // Diagonal + U row (j > i)
    let diagPos = load<i32>(iw + ((i as usize) << 2));
    let diag: f64 = diagPos != -1 ? load<f64>(wVal + ((diagPos as usize) << 3)) : 0.0;
    if (Math.abs(diag) < 1e-15) {
      diag = diag >= 0.0 ? 1e-12 : -1e-12;
    }
    store<f64>(uDiag + ((i as usize) << 3), diag);

    let uTempLen: i32 = 0;
    for (let p: i32 = 0; p < wLen; p++) {
      let j = load<i32>(wIdx + ((p as usize) << 2));
      if (j > i) {
        let val = load<f64>(wVal + ((p as usize) << 3));
        if (Math.abs(val) > thresh) {
          if (uTempLen >= uTempCap) {
            let nextCap = uTempCap * 2;
            if (nextCap > n) nextCap = n;
            if (nextCap <= uTempLen) nextCap = uTempLen + 1;
            uTempIdx = growI32Buf(uTempIdx, uTempLen, nextCap);
            uTempVal = growF64Buf(uTempVal, uTempLen, nextCap);
            uTempCap = nextCap;
          }
          store<i32>(uTempIdx + ((uTempLen as usize) << 2), j);
          store<f64>(uTempVal + ((uTempLen as usize) << 3), val);
          uTempLen++;
        }
      }
      // Reset SPA marker for column j
      store<i32>(iw + ((j as usize) << 2), -1);
    }

    if (uTempLen > maxFill) {
      sortPairsByAbsDesc(uTempIdx, uTempVal, uTempLen);
      uTempLen = maxFill;
    }
    sortPairsByColAsc(uTempIdx, uTempVal, uTempLen);

    if (uTotal + 1 + uTempLen > uCap) {
      let nextCap = uCap * 2;
      while (nextCap < uTotal + 1 + uTempLen) nextCap *= 2;
      uColIndices = growI32Buf(uColIndices, uTotal, nextCap);
      uValues = growF64Buf(uValues, uTotal, nextCap);
      uCap = nextCap;
    }
    // Store diagonal first in U row
    store<i32>(uColIndices + ((uTotal as usize) << 2), i);
    store<f64>(uValues + ((uTotal as usize) << 3), diag);
    uTotal++;
    for (let k: i32 = 0; k < uTempLen; k++) {
      store<i32>(uColIndices + ((uTotal as usize) << 2), load<i32>(uTempIdx + ((k as usize) << 2)));
      store<f64>(uValues + ((uTotal as usize) << 3), load<f64>(uTempVal + ((k as usize) << 3)));
      uTotal++;
    }
    store<i32>(uRowPtr + (((i + 1) as usize) << 2), uTotal);
  }

  // Free all temporary scratch buffers
  heap.free(srcRowPtr);
  heap.free(srcCols);
  heap.free(srcVals);
  heap.free(uDiag);
  heap.free(iw);
  heap.free(wIdx);
  heap.free(wVal);
  heap.free(lowerHeap);
  heap.free(lTempIdx);
  heap.free(lTempVal);
  heap.free(uTempIdx);
  heap.free(uTempVal);

  let handlePtr = heap.alloc(offsetof<FlatILUT>());
  memory.fill(handlePtr, 0, offsetof<FlatILUT>());
  let fac = changetype<FlatILUT>(handlePtr);
  fac.n = n;
  fac.lTotal = lTotal;
  fac.uTotal = uTotal;
  fac.lRowPtr = lRowPtr;
  fac.lColIndices = lColIndices;
  fac.lValues = lValues;
  fac.uRowPtr = uRowPtr;
  fac.uColIndices = uColIndices;
  fac.uValues = uValues;
  fac.scratchY = heap.alloc(nBytesF64);
  return handlePtr;
}

/**
 * Solves `(L * U) * z = r` using an `ILUT(p, tau)` factorization.
 */
export function ilutSolveWasm(handlePtr: usize, n: i32, rPtr: usize, zPtr: usize): void {
  if (handlePtr == 0 || n <= 0) return;
  let fac = changetype<FlatILUT>(handlePtr);
  let m: i32 = n < fac.n ? n : fac.n;
  let y = fac.scratchY;
  let lRowPtr = fac.lRowPtr;
  let lColIndices = fac.lColIndices;
  let lValues = fac.lValues;
  let uRowPtr = fac.uRowPtr;
  let uColIndices = fac.uColIndices;
  let uValues = fac.uValues;

  // Forward solve L * y = r (unit diagonal)
  for (let i: i32 = 0; i < m; i++) {
    let s = load<f64>(rPtr + ((i as usize) << 3));
    let start = load<i32>(lRowPtr + ((i as usize) << 2));
    let end = load<i32>(lRowPtr + (((i + 1) as usize) << 2));
    for (let p: i32 = start; p < end; p++) {
      let col = load<i32>(lColIndices + ((p as usize) << 2));
      s -= load<f64>(lValues + ((p as usize) << 3)) * load<f64>(y + ((col as usize) << 3));
    }
    store<f64>(y + ((i as usize) << 3), s);
  }

  // Backward solve U * z = y (diagonal stored first at uRowPtr[i])
  for (let i: i32 = m - 1; i >= 0; i--) {
    let start = load<i32>(uRowPtr + ((i as usize) << 2));
    let end = load<i32>(uRowPtr + (((i + 1) as usize) << 2));
    let s = load<f64>(y + ((i as usize) << 3));
    for (let p: i32 = start + 1; p < end; p++) {
      let col = load<i32>(uColIndices + ((p as usize) << 2));
      s -= load<f64>(uValues + ((p as usize) << 3)) * load<f64>(zPtr + ((col as usize) << 3));
    }
    let diag = load<f64>(uValues + ((start as usize) << 3));
    store<f64>(zPtr + ((i as usize) << 3), s / diag);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Unsmoothed-Aggregation Algebraic Multigrid (AMG) V-Cycle Preconditioner
// ─────────────────────────────────────────────────────────────────────────────

@unmanaged
class FlatAmgLevel {
  n: i32;
  rowPtr: usize;
  colIndices: usize;
  values: usize;
  diag: usize;
  aggOf: usize;
  nCoarse: i32;
  bBuf: usize;
  xBuf: usize;
}

@unmanaged
class FlatAMG {
  numLevels: i32;
  sweeps: i32;
  levelsPtr: usize;
}

export function amgFreeWasm(handlePtr: usize): void {
  if (handlePtr == 0) return;
  let amg = changetype<FlatAMG>(handlePtr);
  if (amg.levelsPtr != 0) {
    for (let l: i32 = 0; l < amg.numLevels; l++) {
      let lvlPtr = load<usize>(amg.levelsPtr + ((l as usize) * sizeof<usize>()));
      if (lvlPtr != 0) {
        let lvl = changetype<FlatAmgLevel>(lvlPtr);
        if (lvl.rowPtr != 0) heap.free(lvl.rowPtr);
        if (lvl.colIndices != 0) heap.free(lvl.colIndices);
        if (lvl.values != 0) heap.free(lvl.values);
        if (lvl.diag != 0) heap.free(lvl.diag);
        if (lvl.aggOf != 0) heap.free(lvl.aggOf);
        if (lvl.bBuf != 0) heap.free(lvl.bBuf);
        if (lvl.xBuf != 0) heap.free(lvl.xBuf);
        heap.free(lvlPtr);
      }
    }
    heap.free(amg.levelsPtr);
  }
  heap.free(handlePtr);
}

/**
 * Builds an Unsmoothed-Aggregation AMG V-cycle hierarchy from a CCS matrix `A`.
 * Returns a handle pointer (freed via `amgFreeWasm`), or `0` if `n <= 0`.
 */
export function amgBuildWasm(
  n: i32,
  colPtrPtr: usize,
  rowIndPtr: usize,
  valuesPtr: usize,
  strengthThreshold: f64,
  smoothingSweeps: i32,
  maxLevels: i32,
  coarseCutoff: i32,
): usize {
  if (n <= 0) return 0;

  let theta = strengthThreshold;
  let sweeps: i32 = smoothingSweeps < 0 ? 0 : smoothingSweeps;
  let maxLvls: i32 = maxLevels < 1 ? 1 : maxLevels;
  let cutoffN: i32 = coarseCutoff < 1 ? 1 : coarseCutoff;

  let csrPtr = ccsToCompactCsr(n, colPtrPtr, rowIndPtr, valuesPtr);
  let csr = changetype<CsrMatrixRaw>(csrPtr);
  let curRowPtr = csr.rowPtr;
  let curColIndices = csr.colIndices;
  let curValues = csr.values;
  heap.free(csrPtr);

  let curN: i32 = n;
  let curDiag = heap.alloc((curN as usize) << 3);
  for (let i: i32 = 0; i < curN; i++) {
    let start = load<i32>(curRowPtr + ((i as usize) << 2));
    let end = load<i32>(curRowPtr + (((i + 1) as usize) << 2));
    let d: f64 = 0.0;
    for (let p: i32 = start; p < end; p++) {
      if (load<i32>(curColIndices + ((p as usize) << 2)) == i) {
        d = load<f64>(curValues + ((p as usize) << 3));
        break;
      }
    }
    store<f64>(curDiag + ((i as usize) << 3), Math.abs(d) < 1e-15 ? 1.0 : d);
  }

  let levelsPtr = heap.alloc((maxLvls as usize) * sizeof<usize>());
  let numLevels: i32 = 0;

  for (let lvl: i32 = 0; lvl < maxLvls; lvl++) {
    let lvlPtr = heap.alloc(offsetof<FlatAmgLevel>());
    memory.fill(lvlPtr, 0, offsetof<FlatAmgLevel>());
    let level = changetype<FlatAmgLevel>(lvlPtr);
    level.n = curN;
    level.rowPtr = curRowPtr;
    level.colIndices = curColIndices;
    level.values = curValues;
    level.diag = curDiag;
    level.bBuf = heap.alloc((curN as usize) << 3);
    level.xBuf = heap.alloc((curN as usize) << 3);

    if (lvl == maxLvls - 1 || curN <= cutoffN) {
      level.aggOf = 0;
      level.nCoarse = 0;
      store<usize>(levelsPtr + ((numLevels as usize) * sizeof<usize>()), lvlPtr);
      numLevels++;
      break;
    }

    // Greedy pairwise/neighborhood strength-of-connection aggregation
    let curNBytesI32 = (curN as usize) << 2;
    let aggOf = heap.alloc(curNBytesI32);
    memory.fill(aggOf, 0xff, curNBytesI32);
    let nCoarse: i32 = 0;

    for (let i: i32 = 0; i < curN; i++) {
      if (load<i32>(aggOf + ((i as usize) << 2)) != -1) continue;
      let start = load<i32>(curRowPtr + ((i as usize) << 2));
      let end = load<i32>(curRowPtr + (((i + 1) as usize) << 2));
      let maxOff: f64 = 0.0;
      for (let p: i32 = start; p < end; p++) {
        let j = load<i32>(curColIndices + ((p as usize) << 2));
        if (j != i) {
          let av = Math.abs(load<f64>(curValues + ((p as usize) << 3)));
          if (av > maxOff) maxOff = av;
        }
      }
      let aggId = nCoarse++;
      store<i32>(aggOf + ((i as usize) << 2), aggId);
      let cutoff = theta * maxOff;
      for (let p: i32 = start; p < end; p++) {
        let j = load<i32>(curColIndices + ((p as usize) << 2));
        if (j != i && load<i32>(aggOf + ((j as usize) << 2)) == -1) {
          let av = Math.abs(load<f64>(curValues + ((p as usize) << 3)));
          if (av >= cutoff) {
            store<i32>(aggOf + ((j as usize) << 2), aggId);
          }
        }
      }
    }

    let stagnationLimit = Math.floor(0.85 * (curN as f64)) as i32;
    if (nCoarse >= stagnationLimit || nCoarse <= 0) {
      heap.free(aggOf);
      level.aggOf = 0;
      level.nCoarse = 0;
      store<usize>(levelsPtr + ((numLevels as usize) * sizeof<usize>()), lvlPtr);
      numLevels++;
      break;
    }

    level.aggOf = aggOf;
    level.nCoarse = nCoarse;
    store<usize>(levelsPtr + ((numLevels as usize) * sizeof<usize>()), lvlPtr);
    numLevels++;

    // Build Galerkin coarse operator A_c[I, J] = sum_{i in I, j in J} A[i, j]
    let fineNnz = load<i32>(curRowPtr + ((curN as usize) << 2));
    let nCoarseBytesI32 = (nCoarse as usize) << 2;
    let aggHead = heap.alloc(nCoarseBytesI32);
    memory.fill(aggHead, 0xff, nCoarseBytesI32);
    let aggNext = heap.alloc(curNBytesI32);
    for (let i: i32 = curN - 1; i >= 0; i--) {
      let aggI = load<i32>(aggOf + ((i as usize) << 2));
      store<i32>(aggNext + ((i as usize) << 2), load<i32>(aggHead + ((aggI as usize) << 2)));
      store<i32>(aggHead + ((aggI as usize) << 2), i);
    }

    let nextRowPtr = heap.alloc(((nCoarse + 1) as usize) << 2);
    store<i32>(nextRowPtr, 0);
    let nextCols = heap.alloc(fineNnz > 0 ? (fineNnz as usize) << 2 : 4);
    let nextVals = heap.alloc(fineNnz > 0 ? (fineNnz as usize) << 3 : 8);
    let nextDiag = heap.alloc((nCoarse as usize) << 3);

    let colMark = heap.alloc(nCoarseBytesI32);
    memory.fill(colMark, 0xff, nCoarseBytesI32);
    let rowCols = heap.alloc(nCoarseBytesI32);
    let rowVals = heap.alloc((nCoarse as usize) << 3);

    let nextNnz: i32 = 0;
    for (let aggI: i32 = 0; aggI < nCoarse; aggI++) {
      let rLen: i32 = 0;
      let i = load<i32>(aggHead + ((aggI as usize) << 2));
      while (i != -1) {
        let start = load<i32>(curRowPtr + ((i as usize) << 2));
        let end = load<i32>(curRowPtr + (((i + 1) as usize) << 2));
        for (let p: i32 = start; p < end; p++) {
          let j = load<i32>(curColIndices + ((p as usize) << 2));
          let aggJ = load<i32>(aggOf + ((j as usize) << 2));
          let v = load<f64>(curValues + ((p as usize) << 3));
          let pos = load<i32>(colMark + ((aggJ as usize) << 2));
          if (pos == -1) {
            store<i32>(colMark + ((aggJ as usize) << 2), rLen);
            store<i32>(rowCols + ((rLen as usize) << 2), aggJ);
            store<f64>(rowVals + ((rLen as usize) << 3), v);
            rLen++;
          } else {
            let vOff = (pos as usize) << 3;
            store<f64>(rowVals + vOff, load<f64>(rowVals + vOff) + v);
          }
        }
        i = load<i32>(aggNext + ((i as usize) << 2));
      }

      let diagVal: f64 = 0.0;
      for (let k: i32 = 0; k < rLen; k++) {
        let aggJ = load<i32>(rowCols + ((k as usize) << 2));
        let v = load<f64>(rowVals + ((k as usize) << 3));
        store<i32>(colMark + ((aggJ as usize) << 2), -1);
        if (aggJ == aggI) diagVal = v;
        store<i32>(nextCols + ((nextNnz as usize) << 2), aggJ);
        store<f64>(nextVals + ((nextNnz as usize) << 3), v);
        nextNnz++;
      }
      store<i32>(nextRowPtr + (((aggI + 1) as usize) << 2), nextNnz);
      store<f64>(nextDiag + ((aggI as usize) << 3), Math.abs(diagVal) < 1e-15 ? 1.0 : diagVal);
    }

    heap.free(aggHead);
    heap.free(aggNext);
    heap.free(colMark);
    heap.free(rowCols);
    heap.free(rowVals);

    curN = nCoarse;
    curRowPtr = nextRowPtr;
    curColIndices = nextCols;
    curValues = nextVals;
    curDiag = nextDiag;
  }

  let handlePtr = heap.alloc(offsetof<FlatAMG>());
  memory.fill(handlePtr, 0, offsetof<FlatAMG>());
  let amg = changetype<FlatAMG>(handlePtr);
  amg.numLevels = numLevels;
  amg.sweeps = sweeps;
  amg.levelsPtr = levelsPtr;
  return handlePtr;
}

function amgGaussSeidel(
  level: FlatAmgLevel,
  bPtr: usize,
  xPtr: usize,
  sweeps: i32,
  reverse: bool,
): void {
  let n = level.n;
  let rowPtr = level.rowPtr;
  let colIndices = level.colIndices;
  let values = level.values;
  let diag = level.diag;
  for (let s: i32 = 0; s < sweeps; s++) {
    if (!reverse) {
      for (let i: i32 = 0; i < n; i++) {
        let sum = load<f64>(bPtr + ((i as usize) << 3));
        let start = load<i32>(rowPtr + ((i as usize) << 2));
        let end = load<i32>(rowPtr + (((i + 1) as usize) << 2));
        for (let p: i32 = start; p < end; p++) {
          let c = load<i32>(colIndices + ((p as usize) << 2));
          if (c != i) {
            sum -= load<f64>(values + ((p as usize) << 3)) * load<f64>(xPtr + ((c as usize) << 3));
          }
        }
        store<f64>(xPtr + ((i as usize) << 3), sum / load<f64>(diag + ((i as usize) << 3)));
      }
    } else {
      for (let i: i32 = n - 1; i >= 0; i--) {
        let sum = load<f64>(bPtr + ((i as usize) << 3));
        let start = load<i32>(rowPtr + ((i as usize) << 2));
        let end = load<i32>(rowPtr + (((i + 1) as usize) << 2));
        for (let p: i32 = start; p < end; p++) {
          let c = load<i32>(colIndices + ((p as usize) << 2));
          if (c != i) {
            sum -= load<f64>(values + ((p as usize) << 3)) * load<f64>(xPtr + ((c as usize) << 3));
          }
        }
        store<f64>(xPtr + ((i as usize) << 3), sum / load<f64>(diag + ((i as usize) << 3)));
      }
    }
  }
}

function amgVCycle(amg: FlatAMG, lvlIdx: i32, bPtr: usize, xPtr: usize): void {
  let lvlPtr = load<usize>(amg.levelsPtr + ((lvlIdx as usize) * sizeof<usize>()));
  let level = changetype<FlatAmgLevel>(lvlPtr);
  if (lvlIdx == amg.numLevels - 1 || level.aggOf == 0) {
    amgGaussSeidel(level, bPtr, xPtr, 12, false);
    amgGaussSeidel(level, bPtr, xPtr, 12, true);
    return;
  }

  amgGaussSeidel(level, bPtr, xPtr, amg.sweeps, false);

  let nextLvlPtr = load<usize>(amg.levelsPtr + (((lvlIdx + 1) as usize) * sizeof<usize>()));
  let nextLevel = changetype<FlatAmgLevel>(nextLvlPtr);
  let rCoarse = nextLevel.bBuf;
  let eCoarse = nextLevel.xBuf;
  let nCoarseBytes = (level.nCoarse as usize) << 3;
  memory.fill(rCoarse, 0, nCoarseBytes);
  memory.fill(eCoarse, 0, nCoarseBytes);

  let n = level.n;
  let rowPtr = level.rowPtr;
  let colIndices = level.colIndices;
  let values = level.values;
  let aggOf = level.aggOf;

  for (let i: i32 = 0; i < n; i++) {
    let ax: f64 = 0.0;
    let start = load<i32>(rowPtr + ((i as usize) << 2));
    let end = load<i32>(rowPtr + (((i + 1) as usize) << 2));
    for (let p: i32 = start; p < end; p++) {
      let c = load<i32>(colIndices + ((p as usize) << 2));
      ax += load<f64>(values + ((p as usize) << 3)) * load<f64>(xPtr + ((c as usize) << 3));
    }
    let agg = load<i32>(aggOf + ((i as usize) << 2));
    let cOff = (agg as usize) << 3;
    store<f64>(rCoarse + cOff, load<f64>(rCoarse + cOff) + (load<f64>(bPtr + ((i as usize) << 3)) - ax));
  }

  amgVCycle(amg, lvlIdx + 1, rCoarse, eCoarse);

  for (let i: i32 = 0; i < n; i++) {
    let agg = load<i32>(aggOf + ((i as usize) << 2));
    let xOff = (i as usize) << 3;
    store<f64>(xPtr + xOff, load<f64>(xPtr + xOff) + load<f64>(eCoarse + ((agg as usize) << 3)));
  }

  amgGaussSeidel(level, bPtr, xPtr, amg.sweeps, true);
}

/**
 * Applies a single AMG V-cycle `z = M^{-1} * r` using a hierarchy built by `amgBuildWasm`.
 */
export function amgSolveWasm(handlePtr: usize, n: i32, rPtr: usize, zPtr: usize): void {
  if (handlePtr == 0 || n <= 0) return;
  let amg = changetype<FlatAMG>(handlePtr);
  if (amg.numLevels <= 0) return;
  let lvl0Ptr = load<usize>(amg.levelsPtr);
  let lvl0 = changetype<FlatAmgLevel>(lvl0Ptr);
  let m: i32 = n < lvl0.n ? n : lvl0.n;
  memory.fill(zPtr, 0, (m as usize) << 3);
  amgVCycle(amg, 0, rPtr, zPtr);
}
