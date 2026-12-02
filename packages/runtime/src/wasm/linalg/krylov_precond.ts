// SPDX-License-Identifier: AGPL-3.0-or-later

import { growHeapI32Buf, growHeapF64Buf } from "../core/buffer";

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

@inline
function growI32Buf(ptr: usize, usedLen: i32, newCap: i32): usize {
  return growHeapI32Buf(ptr, usedLen > 0 ? (usedLen as u32) : 0, newCap as u32);
}

@inline
function growF64Buf(ptr: usize, usedLen: i32, newCap: i32): usize {
  return growHeapF64Buf(ptr, usedLen > 0 ? (usedLen as u32) : 0, newCap as u32);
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

