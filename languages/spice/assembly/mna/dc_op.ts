// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  KIND_R, KIND_L, KIND_V, KIND_I, KIND_E, KIND_F, KIND_G, KIND_H,
  alloc, free,
  nlNumComps, nlTotalSize, nlKindPtr, nlNAPtr, nlNBPtr, nlNCPtr, nlNDPtr,
  nlBranchIdxPtr, nlValuePtr, nlWaveOffPtr, nlWaveParamsPtr, nlIcPtr, nlHasIc,
  getKind, getI32, getF64, setF64, zeroF64, copyF64, matAdd, vecAdd,
  luFactorize, luSolve,
} from "./state";
import { stampConductance, stampCurrentSource, stampAllNonlinear, hasNonlinearDevices, evalWaveform } from "./devices";

// ─────────────────────────────────────────────────────────────────────────────
// .OP Solver
// ─────────────────────────────────────────────────────────────────────────────

export function solveOpCore(
  netPtr: usize,
  maxIters: i32,
  tol: f64,
  damping: f64,
  outSolPtr: usize,
  outIterPtr: usize,
): i32 {
  const n = nlTotalSize(netPtr);
  if (n <= 0) {
    store<i32>(outIterPtr, 1);
    return 1;
  }

  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  const nAPtr = nlNAPtr(netPtr);
  const nBPtr = nlNBPtr(netPtr);
  const nCPtr = nlNCPtr(netPtr);
  const nDPtr = nlNDPtr(netPtr);
  const bIdxPtr = nlBranchIdxPtr(netPtr);
  const valPtr = nlValuePtr(netPtr);

  if (nlHasIc(netPtr) != 0 && nlIcPtr(netPtr) != 0) {
    copyF64(outSolPtr, nlIcPtr(netPtr), n);
  } else {
    zeroF64(outSolPtr, n);
  }

  const nn = n * n;
  const baseMat = alloc(<usize>nn << 3);
  const baseRhs = alloc(<usize>n << 3);
  const workMat = alloc(<usize>nn << 3);
  const workRhs = alloc(<usize>n << 3);
  const newSol = alloc(<usize>n << 3);
  const luPtr = alloc(<usize>nn << 3);
  const pivPtr = alloc(<usize>n << 2);

  zeroF64(baseMat, nn);
  zeroF64(baseRhs, n);

  // Stamp linear components
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    const i1 = getI32(nAPtr, i);
    const i2 = getI32(nBPtr, i);

    if (k == KIND_R) {
      const val = getF64(valPtr, i);
      const g = val > 0.0 ? 1.0 / val : 1e12;
      stampConductance(baseMat, n, i1, i2, g);
    } else if (k == KIND_L) {
      stampConductance(baseMat, n, i1, i2, 1e6);
    } else if (k == KIND_V) {
      const bIdx = getI32(bIdxPtr, i);
      if (bIdx >= 0) {
        if (i1 >= 0) {
          matAdd(baseMat, n, i1, bIdx, 1.0);
          matAdd(baseMat, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          matAdd(baseMat, n, i2, bIdx, -1.0);
          matAdd(baseMat, n, bIdx, i2, -1.0);
        }
        setF64(baseRhs, bIdx, getF64(valPtr, i));
      }
    } else if (k == KIND_I) {
      stampCurrentSource(baseRhs, i1, i2, getF64(valPtr, i));
    } else if (k == KIND_E) {
      const bIdx = getI32(bIdxPtr, i);
      const c1 = getI32(nCPtr, i);
      const c2 = getI32(nDPtr, i);
      if (bIdx >= 0 && (c1 != -2 || c2 != -2)) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) {
          matAdd(baseMat, n, i1, bIdx, 1.0);
          matAdd(baseMat, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          matAdd(baseMat, n, i2, bIdx, -1.0);
          matAdd(baseMat, n, bIdx, i2, -1.0);
        }
        if (c1 >= 0) matAdd(baseMat, n, bIdx, c1, -gain);
        if (c2 >= 0) matAdd(baseMat, n, bIdx, c2, gain);
      }
    } else if (k == KIND_G) {
      const c1 = getI32(nCPtr, i);
      const c2 = getI32(nDPtr, i);
      if (c1 != -2 || c2 != -2) {
        const gm = getF64(valPtr, i);
        if (i1 >= 0 && c1 >= 0) matAdd(baseMat, n, i1, c1, gm);
        if (i1 >= 0 && c2 >= 0) matAdd(baseMat, n, i1, c2, -gm);
        if (i2 >= 0 && c1 >= 0) matAdd(baseMat, n, i2, c1, -gm);
        if (i2 >= 0 && c2 >= 0) matAdd(baseMat, n, i2, c2, gm);
      }
    } else if (k == KIND_F) {
      const cBranch = getI32(nCPtr, i);
      if (cBranch >= 0) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) matAdd(baseMat, n, i1, cBranch, gain);
        if (i2 >= 0) matAdd(baseMat, n, i2, cBranch, -gain);
      }
    } else if (k == KIND_H) {
      const bIdx = getI32(bIdxPtr, i);
      const cBranch = getI32(nCPtr, i);
      if (bIdx >= 0) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) {
          matAdd(baseMat, n, i1, bIdx, 1.0);
          matAdd(baseMat, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          matAdd(baseMat, n, i2, bIdx, -1.0);
          matAdd(baseMat, n, bIdx, i2, -1.0);
        }
        if (cBranch >= 0) {
          matAdd(baseMat, n, bIdx, cBranch, -gain);
        }
      }
    }
  }

  let converged: i32 = 0;
  let iterations: i32 = 0;

  for (let iter: i32 = 0; iter < maxIters; iter++) {
    iterations++;
    copyF64(workMat, baseMat, nn);
    copyF64(workRhs, baseRhs, n);

    stampAllNonlinear(netPtr, workMat, n, workRhs, outSolPtr, true);

    if (!luFactorize(workMat, luPtr, pivPtr, n)) {
      break;
    }
    luSolve(luPtr, pivPtr, n, workRhs, newSol);

    let maxDiff: f64 = 0.0;
    for (let j: i32 = 0; j < n; j++) {
      const diff = Math.abs(getF64(newSol, j) - getF64(outSolPtr, j));
      if (diff > maxDiff) maxDiff = diff;
    }

    if (maxDiff < tol) {
      converged = 1;
      copyF64(outSolPtr, newSol, n);
      break;
    }

    const oneMinus = 1.0 - damping;
    for (let j: i32 = 0; j < n; j++) {
      setF64(outSolPtr, j, damping * getF64(newSol, j) + oneMinus * getF64(outSolPtr, j));
    }
  }

  store<i32>(outIterPtr, iterations);

  free(pivPtr);
  free(luPtr);
  free(newSol);
  free(workRhs);
  free(workMat);
  free(baseRhs);
  free(baseMat);

  return converged;
}

export function solve_op_wasm(
  netPtr: usize,
  maxIters: i32,
  tol: f64,
  damping: f64,
  outSolPtr: usize,
  outMetaPtr: usize,
): i32 {
  const iterTmp = alloc(4);
  const converged = solveOpCore(netPtr, maxIters, tol, damping, outSolPtr, iterTmp);
  const iters = load<i32>(iterTmp);
  free(iterTmp);
  if (outMetaPtr != 0) {
    store<i32>(outMetaPtr + 0, converged);
    store<i32>(outMetaPtr + 4, iters);
  }
  return converged;
}

