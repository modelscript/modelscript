// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  KIND_R, KIND_C, KIND_L, KIND_K, KIND_V, KIND_I, KIND_E, KIND_F, KIND_G, KIND_H,
  METHOD_TRAPEZOIDAL, METHOD_EULER,
  AC_DEC, AC_OCT, AC_LIN,
  ANALYSIS_OP, ANALYSIS_AC, ANALYSIS_TRAN,
  METRIC_VALUE, METRIC_MIN, METRIC_MAX, METRIC_AVG, METRIC_AC_MAX_DB, METRIC_AC_MIN_DB,
  alloc, free,
  nlNumComps, nlNumNodes, nlTotalSize, nlKindPtr, nlNAPtr, nlNBPtr, nlNCPtr, nlNDPtr,
  nlBranchIdxPtr, nlValuePtr, nlModelParamOffPtr, nlModelParamsPtr, nlWaveOffPtr, nlWaveParamsPtr, nlIcPtr, nlHasIc,
  getKind, getI32, getF64, setF64, zeroF64, copyF64, matAdd, vecAdd,
  luFactorize, luSolve,
} from "./state";
import { stampConductance, stampCurrentSource, stampAllNonlinear, hasNonlinearDevices, evalWaveform } from "./devices";
import { solveOpCore } from "./dc_op";

// ─────────────────────────────────────────────────────────────────────────────
// Inductor / Coupling Precomputation Helper (shared by .AC and .TRAN)
// ─────────────────────────────────────────────────────────────────────────────

// Builds inductor arrays:
// indCompIdx: i32[numInds], indGammaSelf: f64[numInds]
// coupSrc: i32[2*numK], coupDst: i32[2*numK], coupGammaMut: f64[2*numK]
function buildCoupledInductors(
  netPtr: usize,
  outNumIndsPtr: usize,
  outNumCoupPtr: usize,
  outIndCompIdxPtrPtr: usize,
  outIndGammaSelfPtrPtr: usize,
  outCoupSrcPtrPtr: usize,
  outCoupDstPtrPtr: usize,
  outCoupGammaMutPtrPtr: usize,
): void {
  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  const nAPtr = nlNAPtr(netPtr);
  const nBPtr = nlNBPtr(netPtr);
  const valPtr = nlValuePtr(netPtr);

  let numInds: i32 = 0;
  let numK: i32 = 0;
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    if (k == KIND_L) numInds++;
    else if (k == KIND_K) numK++;
  }

  store<i32>(outNumIndsPtr, numInds);
  if (numInds == 0) {
    store<i32>(outNumCoupPtr, 0);
    store<u32>(outIndCompIdxPtrPtr, 0);
    store<u32>(outIndGammaSelfPtrPtr, 0);
    store<u32>(outCoupSrcPtrPtr, 0);
    store<u32>(outCoupDstPtrPtr, 0);
    store<u32>(outCoupGammaMutPtrPtr, 0);
    return;
  }

  const indCompIdxPtr = alloc(<usize>numInds << 2);
  const indGammaSelfPtr = alloc(<usize>numInds << 3);
  const indLPtr = alloc(<usize>numInds << 3);
  const compToIndPtr = alloc(<usize>numComps << 2);
  for (let i: i32 = 0; i < numComps; i++) {
    store<i32>(compToIndPtr + (<usize>i << 2), -1);
  }

  let idx: i32 = 0;
  for (let i: i32 = 0; i < numComps; i++) {
    if (getKind(kindPtr, i) == KIND_L) {
      const lVal = getF64(valPtr, i);
      store<i32>(indCompIdxPtr + (<usize>idx << 2), i);
      store<i32>(compToIndPtr + (<usize>i << 2), idx);
      setF64(indLPtr, idx, lVal);
      setF64(indGammaSelfPtr, idx, lVal > 0.0 ? 1.0 / lVal : 1e12);
      idx++;
    }
  }

  let numCoup: i32 = 0;
  let coupSrcPtr: usize = 0;
  let coupDstPtr: usize = 0;
  let coupGammaMutPtr: usize = 0;

  if (numK > 0) {
    const cap = numK * 2;
    coupSrcPtr = alloc(<usize>cap << 2);
    coupDstPtr = alloc(<usize>cap << 2);
    coupGammaMutPtr = alloc(<usize>cap << 3);

    for (let i: i32 = 0; i < numComps; i++) {
      if (getKind(kindPtr, i) == KIND_K) {
        const c1 = getI32(nAPtr, i);
        const c2 = getI32(nBPtr, i);
        if (c1 >= 0 && c1 < numComps && c2 >= 0 && c2 < numComps) {
          const i1 = getI32(compToIndPtr, c1);
          const i2 = getI32(compToIndPtr, c2);
          if (i1 >= 0 && i2 >= 0 && i1 != i2) {
            const L1 = getF64(indLPtr, i1);
            const L2 = getF64(indLPtr, i2);
            const rawK = getF64(valPtr, i);
            const kSign: f64 = rawK < 0.0 ? -1.0 : 1.0;
            const absK = Math.abs(rawK);
            const kEff = kSign * (absK < 0.9999 ? absK : 0.9999);
            const M = kEff * Math.sqrt(L1 * L2);
            const det = L1 * L2 - M * M;
            if (det > 1e-30) {
              setF64(indGammaSelfPtr, i1, L2 / det);
              setF64(indGammaSelfPtr, i2, L1 / det);
              const gammaMut = -M / det;
              store<i32>(coupSrcPtr + (<usize>numCoup << 2), i1);
              store<i32>(coupDstPtr + (<usize>numCoup << 2), i2);
              setF64(coupGammaMutPtr, numCoup, gammaMut);
              numCoup++;
              store<i32>(coupSrcPtr + (<usize>numCoup << 2), i2);
              store<i32>(coupDstPtr + (<usize>numCoup << 2), i1);
              setF64(coupGammaMutPtr, numCoup, gammaMut);
              numCoup++;
            }
          }
        }
      }
    }
  }

  free(compToIndPtr);
  free(indLPtr);

  store<i32>(outNumCoupPtr, numCoup);
  store<u32>(outIndCompIdxPtrPtr, <u32>indCompIdxPtr);
  store<u32>(outIndGammaSelfPtrPtr, <u32>indGammaSelfPtr);
  store<u32>(outCoupSrcPtrPtr, <u32>coupSrcPtr);
  store<u32>(outCoupDstPtrPtr, <u32>coupDstPtr);
  store<u32>(outCoupGammaMutPtrPtr, <u32>coupGammaMutPtr);
}

// ─────────────────────────────────────────────────────────────────────────────
// .AC Small-Signal Complex Sweep Solver
// ─────────────────────────────────────────────────────────────────────────────

@inline
function addG(matPtr: usize, augSize: i32, n: i32, r: i32, c: i32, val: f64): void {
  matAdd(matPtr, augSize, r, c, val);
  matAdd(matPtr, augSize, n + r, n + c, val);
}

@inline
function addB(matPtr: usize, augSize: i32, n: i32, r: i32, c: i32, val: f64): void {
  matAdd(matPtr, augSize, n + r, c, val);
  matAdd(matPtr, augSize, r, n + c, -val);
}

export function solve_ac_wasm(
  netPtr: usize,
  freqsPtr: usize,
  numFreqs: i32,
  outRealPtr: usize,
  outImagPtr: usize,
  outSolvedPtr: usize,
): i32 {
  const n = nlTotalSize(netPtr);
  if (n <= 0 || numFreqs <= 0) {
    return 0;
  }

  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  const nAPtr = nlNAPtr(netPtr);
  const nBPtr = nlNBPtr(netPtr);
  const nCPtr = nlNCPtr(netPtr);
  const nDPtr = nlNDPtr(netPtr);
  const bIdxPtr = nlBranchIdxPtr(netPtr);
  const valPtr = nlValuePtr(netPtr);
  const mpOffPtr = nlModelParamOffPtr(netPtr);
  const mpPtr = nlModelParamsPtr(netPtr);

  const augSize = 2 * n;
  const aa = augSize * augSize;

  const baseMat = alloc(<usize>aa << 3);
  const baseRhs = alloc(<usize>augSize << 3);
  const workMat = alloc(<usize>aa << 3);
  const workRhs = alloc(<usize>augSize << 3);
  const sol = alloc(<usize>augSize << 3);
  const luPtr = alloc(<usize>aa << 3);
  const pivPtr = alloc(<usize>augSize << 2);

  zeroF64(baseMat, aa);
  zeroF64(baseRhs, augSize);

  // 1. Pre-stamp R, E, G, F, H
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    const i1 = getI32(nAPtr, i);
    const i2 = getI32(nBPtr, i);

    if (k == KIND_R) {
      const val = getF64(valPtr, i);
      const g = val > 0.0 ? 1.0 / val : 1e12;
      if (i1 >= 0) addG(baseMat, augSize, n, i1, i1, g);
      if (i2 >= 0) addG(baseMat, augSize, n, i2, i2, g);
      if (i1 >= 0 && i2 >= 0) {
        addG(baseMat, augSize, n, i1, i2, -g);
        addG(baseMat, augSize, n, i2, i1, -g);
      }
    } else if (k == KIND_E) {
      const bIdx = getI32(bIdxPtr, i);
      const c1 = getI32(nCPtr, i);
      const c2 = getI32(nDPtr, i);
      if (bIdx >= 0 && (c1 != -2 || c2 != -2)) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) {
          addG(baseMat, augSize, n, i1, bIdx, 1.0);
          addG(baseMat, augSize, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          addG(baseMat, augSize, n, i2, bIdx, -1.0);
          addG(baseMat, augSize, n, bIdx, i2, -1.0);
        }
        if (c1 >= 0) addG(baseMat, augSize, n, bIdx, c1, -gain);
        if (c2 >= 0) addG(baseMat, augSize, n, bIdx, c2, gain);
      }
    } else if (k == KIND_G) {
      const c1 = getI32(nCPtr, i);
      const c2 = getI32(nDPtr, i);
      if (c1 != -2 || c2 != -2) {
        const gm = getF64(valPtr, i);
        if (i1 >= 0 && c1 >= 0) addG(baseMat, augSize, n, i1, c1, gm);
        if (i1 >= 0 && c2 >= 0) addG(baseMat, augSize, n, i1, c2, -gm);
        if (i2 >= 0 && c1 >= 0) addG(baseMat, augSize, n, i2, c1, -gm);
        if (i2 >= 0 && c2 >= 0) addG(baseMat, augSize, n, i2, c2, gm);
      }
    } else if (k == KIND_F) {
      const cBranch = getI32(nCPtr, i);
      if (cBranch >= 0) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) addG(baseMat, augSize, n, i1, cBranch, gain);
        if (i2 >= 0) addG(baseMat, augSize, n, i2, cBranch, -gain);
      }
    } else if (k == KIND_H) {
      const bIdx = getI32(bIdxPtr, i);
      const cBranch = getI32(nCPtr, i);
      if (bIdx >= 0) {
        const gain = getF64(valPtr, i);
        if (i1 >= 0) {
          addG(baseMat, augSize, n, i1, bIdx, 1.0);
          addG(baseMat, augSize, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          addG(baseMat, augSize, n, i2, bIdx, -1.0);
          addG(baseMat, augSize, n, bIdx, i2, -1.0);
        }
        if (cBranch >= 0) addG(baseMat, augSize, n, bIdx, cBranch, -gain);
      }
    }
  }

  // 1b. Linearize nonlinear devices around .OP
  if (hasNonlinearDevices(netPtr)) {
    const opSol = alloc(<usize>n << 3);
    const iterTmp = alloc(4);
    solveOpCore(netPtr, 100, 1e-6, 0.8, opSol, iterTmp);
    free(iterTmp);

    const smallG = alloc(<usize>(n * n) << 3);
    zeroF64(smallG, n * n);
    stampAllNonlinear(netPtr, smallG, n, 0, opSol, false);

    for (let r: i32 = 0; r < n; r++) {
      for (let c: i32 = 0; c < n; c++) {
        const gVal = load<f64>(smallG + (<usize>(r * n + c) << 3));
        if (gVal != 0.0) {
          addG(baseMat, augSize, n, r, c, gVal);
        }
      }
    }
    free(smallG);
    free(opSol);
  }

  // 2. Pre-stamp AC independent sources (V, I)
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    const i1 = getI32(nAPtr, i);
    const i2 = getI32(nBPtr, i);

    if (k == KIND_V) {
      const mOff = getI32(mpOffPtr, i);
      const realVal = mOff >= 0 ? getF64(mpPtr, mOff + 0) : 0.0;
      const imagVal = mOff >= 0 ? getF64(mpPtr, mOff + 1) : 0.0;
      const bIdx = getI32(bIdxPtr, i);
      if (bIdx >= 0) {
        if (i1 >= 0) {
          addG(baseMat, augSize, n, i1, bIdx, 1.0);
          addG(baseMat, augSize, n, bIdx, i1, 1.0);
        }
        if (i2 >= 0) {
          addG(baseMat, augSize, n, i2, bIdx, -1.0);
          addG(baseMat, augSize, n, bIdx, i2, -1.0);
        }
        setF64(baseRhs, bIdx, realVal);
        setF64(baseRhs, n + bIdx, imagVal);
      }
    } else if (k == KIND_I) {
      const mOff = getI32(mpOffPtr, i);
      const realVal = mOff >= 0 ? getF64(mpPtr, mOff + 0) : 0.0;
      const imagVal = mOff >= 0 ? getF64(mpPtr, mOff + 1) : 0.0;
      if (i1 >= 0) {
        vecAdd(baseRhs, i1, -realVal);
        vecAdd(baseRhs, n + i1, -imagVal);
      }
      if (i2 >= 0) {
        vecAdd(baseRhs, i2, realVal);
        vecAdd(baseRhs, n + i2, imagVal);
      }
    }
  }

  // 3. Coupled inductors
  const metaBuf = alloc(28);
  buildCoupledInductors(
    netPtr,
    metaBuf + 0,
    metaBuf + 4,
    metaBuf + 8,
    metaBuf + 12,
    metaBuf + 16,
    metaBuf + 20,
    metaBuf + 24,
  );
  const numInds = load<i32>(metaBuf + 0);
  const numCoup = load<i32>(metaBuf + 4);
  const indCompIdxPtr = <usize>load<u32>(metaBuf + 8);
  const indGammaSelfPtr = <usize>load<u32>(metaBuf + 12);
  const coupSrcPtr = <usize>load<u32>(metaBuf + 16);
  const coupDstPtr = <usize>load<u32>(metaBuf + 20);
  const coupGammaMutPtr = <usize>load<u32>(metaBuf + 24);
  free(metaBuf);

  // 4. Frequency sweep loop
  for (let fIdx: i32 = 0; fIdx < numFreqs; fIdx++) {
    const freq = getF64(freqsPtr, fIdx);
    const omega = 2.0 * Math.PI * freq;

    copyF64(workMat, baseMat, aa);
    copyF64(workRhs, baseRhs, augSize);

    // Stamp Capacitors
    for (let i: i32 = 0; i < numComps; i++) {
      if (getKind(kindPtr, i) == KIND_C) {
        const i1 = getI32(nAPtr, i);
        const i2 = getI32(nBPtr, i);
        const b = omega * getF64(valPtr, i);
        if (i1 >= 0) addB(workMat, augSize, n, i1, i1, b);
        if (i2 >= 0) addB(workMat, augSize, n, i2, i2, b);
        if (i1 >= 0 && i2 >= 0) {
          addB(workMat, augSize, n, i1, i2, -b);
          addB(workMat, augSize, n, i2, i1, -b);
        }
      }
    }

    // Stamp Inductors & Couplings
    for (let idx: i32 = 0; idx < numInds; idx++) {
      const compIdx = getI32(indCompIdxPtr, idx);
      const i1 = getI32(nAPtr, compIdx);
      const i2 = getI32(nBPtr, compIdx);
      const bSelf = -getF64(indGammaSelfPtr, idx) / omega;
      if (i1 >= 0) addB(workMat, augSize, n, i1, i1, bSelf);
      if (i2 >= 0) addB(workMat, augSize, n, i2, i2, bSelf);
      if (i1 >= 0 && i2 >= 0) {
        addB(workMat, augSize, n, i1, i2, -bSelf);
        addB(workMat, augSize, n, i2, i1, -bSelf);
      }
    }
    for (let cIdx: i32 = 0; cIdx < numCoup; cIdx++) {
      const sInd = getI32(coupSrcPtr, cIdx);
      const dInd = getI32(coupDstPtr, cIdx);
      const sComp = getI32(indCompIdxPtr, sInd);
      const dComp = getI32(indCompIdxPtr, dInd);
      const i1 = getI32(nAPtr, sComp);
      const i2 = getI32(nBPtr, sComp);
      const c1 = getI32(nAPtr, dComp);
      const c2 = getI32(nBPtr, dComp);
      const bMut = -getF64(coupGammaMutPtr, cIdx) / omega;
      if (i1 >= 0 && c1 >= 0) addB(workMat, augSize, n, i1, c1, bMut);
      if (i1 >= 0 && c2 >= 0) addB(workMat, augSize, n, i1, c2, -bMut);
      if (i2 >= 0 && c1 >= 0) addB(workMat, augSize, n, i2, c1, -bMut);
      if (i2 >= 0 && c2 >= 0) addB(workMat, augSize, n, i2, c2, bMut);
    }

    const rowOutOff = fIdx * n;
    if (!luFactorize(workMat, luPtr, pivPtr, augSize)) {
      if (outSolvedPtr != 0) store<u8>(outSolvedPtr + <usize>fIdx, 0);
      continue;
    }
    luSolve(luPtr, pivPtr, augSize, workRhs, sol);
    if (outSolvedPtr != 0) store<u8>(outSolvedPtr + <usize>fIdx, 1);

    for (let j: i32 = 0; j < n; j++) {
      setF64(outRealPtr, rowOutOff + j, getF64(sol, j));
      setF64(outImagPtr, rowOutOff + j, getF64(sol, n + j));
    }
  }

  if (indCompIdxPtr != 0) free(indCompIdxPtr);
  if (indGammaSelfPtr != 0) free(indGammaSelfPtr);
  if (coupSrcPtr != 0) free(coupSrcPtr);
  if (coupDstPtr != 0) free(coupDstPtr);
  if (coupGammaMutPtr != 0) free(coupGammaMutPtr);

  free(pivPtr);
  free(luPtr);
  free(sol);
  free(workRhs);
  free(workMat);
  free(baseRhs);
  free(baseMat);

  return numFreqs;
}

// ─────────────────────────────────────────────────────────────────────────────
// .TRAN Transient Numerical Integration Solver
// ─────────────────────────────────────────────────────────────────────────────

function solveTranCore(
  netPtr: usize,
  h: f64,
  stopTime: f64,
  tstart: f64,
  uic: i32,
  method: i32,
  outTimePtrPtr: usize,
  outSolsPtrPtr: usize,
): i32 {
  const n = nlTotalSize(netPtr);
  if (h <= 0.0 || stopTime < 0.0) {
    store<u32>(outTimePtrPtr, 0);
    store<u32>(outSolsPtrPtr, 0);
    return 0;
  }

  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  const nAPtr = nlNAPtr(netPtr);
  const nBPtr = nlNBPtr(netPtr);
  const nCPtr = nlNCPtr(netPtr);
  const nDPtr = nlNDPtr(netPtr);
  const bIdxPtr = nlBranchIdxPtr(netPtr);
  const valPtr = nlValuePtr(netPtr);
  const waveOffPtr = nlWaveOffPtr(netPtr);
  const waveParamsPtr = nlWaveParamsPtr(netPtr);

  // Count capacitors
  let numCaps: i32 = 0;
  for (let i: i32 = 0; i < numComps; i++) {
    if (getKind(kindPtr, i) == KIND_C) numCaps++;
  }
  const capCompIdxPtr = numCaps > 0 ? alloc(<usize>numCaps << 2) : 0;
  const capVPrevPtr = numCaps > 0 ? alloc(<usize>numCaps << 3) : 0;
  const capIPrevPtr = numCaps > 0 ? alloc(<usize>numCaps << 3) : 0;
  {
    let cIdx: i32 = 0;
    for (let i: i32 = 0; i < numComps; i++) {
      if (getKind(kindPtr, i) == KIND_C) {
        store<i32>(capCompIdxPtr + (<usize>cIdx << 2), i);
        cIdx++;
      }
    }
  }

  // Inductors & coupled inductors
  const metaBuf = alloc(28);
  buildCoupledInductors(
    netPtr,
    metaBuf + 0,
    metaBuf + 4,
    metaBuf + 8,
    metaBuf + 12,
    metaBuf + 16,
    metaBuf + 20,
    metaBuf + 24,
  );
  const numInds = load<i32>(metaBuf + 0);
  const numCoup = load<i32>(metaBuf + 4);
  const indCompIdxPtr = <usize>load<u32>(metaBuf + 8);
  const indGammaSelfPtr = <usize>load<u32>(metaBuf + 12);
  const coupSrcPtr = <usize>load<u32>(metaBuf + 16);
  const coupDstPtr = <usize>load<u32>(metaBuf + 20);
  const coupGammaMutPtr = <usize>load<u32>(metaBuf + 24);
  free(metaBuf);

  const indVPrevPtr = numInds > 0 ? alloc(<usize>numInds << 3) : 0;
  const indIPrevPtr = numInds > 0 ? alloc(<usize>numInds << 3) : 0;
  const indVNewPtr = numInds > 0 ? alloc(<usize>numInds << 3) : 0;
  const indINewPtr = numInds > 0 ? alloc(<usize>numInds << 3) : 0;

  const currentSol = n > 0 ? alloc(<usize>n << 3) : 0;
  if (n > 0) {
    if (uic == 0) {
      const iterTmp = alloc(4);
      solveOpCore(netPtr, 100, 1e-6, 0.8, currentSol, iterTmp);
      free(iterTmp);
    } else if (nlHasIc(netPtr) != 0 && nlIcPtr(netPtr) != 0) {
      copyF64(currentSol, nlIcPtr(netPtr), n);
    } else {
      zeroF64(currentSol, n);
    }
  }

  // Init cap and ind states
  for (let idx: i32 = 0; idx < numCaps; idx++) {
    const compIdx = getI32(capCompIdxPtr, idx);
    const i1 = getI32(nAPtr, compIdx);
    const i2 = getI32(nBPtr, compIdx);
    const v1 = i1 >= 0 ? getF64(currentSol, i1) : 0.0;
    const v2 = i2 >= 0 ? getF64(currentSol, i2) : 0.0;
    setF64(capVPrevPtr, idx, v1 - v2);
    setF64(capIPrevPtr, idx, 0.0);
  }
  for (let idx: i32 = 0; idx < numInds; idx++) {
    const compIdx = getI32(indCompIdxPtr, idx);
    const i1 = getI32(nAPtr, compIdx);
    const i2 = getI32(nBPtr, compIdx);
    const v1 = i1 >= 0 ? getF64(currentSol, i1) : 0.0;
    const v2 = i2 >= 0 ? getF64(currentSol, i2) : 0.0;
    setF64(indVPrevPtr, idx, v1 - v2);
    setF64(indIPrevPtr, idx, uic != 0 ? 0.0 : (v1 - v2) * 1e6);
  }

  const nn = n * n;
  const baseMat = n > 0 ? alloc(<usize>nn << 3) : 0;
  const rhs = n > 0 ? alloc(<usize>n << 3) : 0;
  const nextSol = n > 0 ? alloc(<usize>n << 3) : 0;
  const luPtr = n > 0 ? alloc(<usize>nn << 3) : 0;
  const pivPtr = n > 0 ? alloc(<usize>n << 2) : 0;

  if (n > 0) zeroF64(baseMat, nn);

  const isTrap = method == METHOD_TRAPEZOIDAL;
  const alphaInd: f64 = isTrap ? 0.5 * h : h;
  const betaInd: f64 = isTrap ? 1.0 : 0.0;

  // 1. Resistors
  for (let i: i32 = 0; i < numComps; i++) {
    if (getKind(kindPtr, i) == KIND_R) {
      const val = getF64(valPtr, i);
      const g = val > 0.0 ? 1.0 / val : 1e12;
      stampConductance(baseMat, n, getI32(nAPtr, i), getI32(nBPtr, i), g);
    }
  }

  // 2. Capacitors
  for (let idx: i32 = 0; idx < numCaps; idx++) {
    const compIdx = getI32(capCompIdxPtr, idx);
    const C = getF64(valPtr, compIdx);
    const Gc = isTrap ? (2.0 * C) / h : C / h;
    stampConductance(baseMat, n, getI32(nAPtr, compIdx), getI32(nBPtr, compIdx), Gc);
  }

  // 3. Inductors & Couplings
  for (let idx: i32 = 0; idx < numInds; idx++) {
    const compIdx = getI32(indCompIdxPtr, idx);
    const Gl = alphaInd * getF64(indGammaSelfPtr, idx);
    stampConductance(baseMat, n, getI32(nAPtr, compIdx), getI32(nBPtr, compIdx), Gl);
  }
  for (let cIdx: i32 = 0; cIdx < numCoup; cIdx++) {
    const sInd = getI32(coupSrcPtr, cIdx);
    const dInd = getI32(coupDstPtr, cIdx);
    const sComp = getI32(indCompIdxPtr, sInd);
    const dComp = getI32(indCompIdxPtr, dInd);
    const i1 = getI32(nAPtr, sComp);
    const i2 = getI32(nBPtr, sComp);
    const c1 = getI32(nAPtr, dComp);
    const c2 = getI32(nBPtr, dComp);
    const Gm = alphaInd * getF64(coupGammaMutPtr, cIdx);
    if (i1 >= 0 && c1 >= 0) matAdd(baseMat, n, i1, c1, Gm);
    if (i1 >= 0 && c2 >= 0) matAdd(baseMat, n, i1, c2, -Gm);
    if (i2 >= 0 && c1 >= 0) matAdd(baseMat, n, i2, c1, -Gm);
    if (i2 >= 0 && c2 >= 0) matAdd(baseMat, n, i2, c2, Gm);
  }

  // 4. V, E, G, F, H
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    const i1 = getI32(nAPtr, i);
    const i2 = getI32(nBPtr, i);

    if (k == KIND_V) {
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
      }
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
        if (cBranch >= 0) matAdd(baseMat, n, bIdx, cBranch, -gain);
      }
    }
  }

  const isNonlin = hasNonlinearDevices(netPtr);
  const iterMat = isNonlin && n > 0 ? alloc(<usize>nn << 3) : 0;
  const iterRhs = isNonlin && n > 0 ? alloc(<usize>n << 3) : 0;
  const iterSol = isNonlin && n > 0 ? alloc(<usize>n << 3) : 0;
  const candSol = isNonlin && n > 0 ? alloc(<usize>n << 3) : 0;

  let failedLinear = false;
  if (!isNonlin && n > 0) {
    if (!luFactorize(baseMat, luPtr, pivPtr, n)) {
      failedLinear = true;
    }
  }

  let numRecorded: i32 = 0;
  let outTimePtr: usize = 0;
  let outSolsPtr: usize = 0;

  if (!failedLinear) {
    const estRaw = Math.floor((stopTime + 1e-15) / h) + 8;
    let capSteps: i32 = estRaw > 2000000 ? 2000000 : <i32>estRaw;
    if (capSteps < 16) capSteps = 16;

    outTimePtr = alloc(<usize>capSteps << 3);
    outSolsPtr = n > 0 ? alloc(<usize>(capSteps * n) << 3) : 0;

    let t: f64 = 0.0;
    while (t <= stopTime + 1e-15) {
      if (t >= tstart - 1e-15) {
        if (numRecorded >= capSteps) {
          const newCap = capSteps * 2;
          const newTimePtr = alloc(<usize>newCap << 3);
          copyF64(newTimePtr, outTimePtr, numRecorded);
          free(outTimePtr);
          outTimePtr = newTimePtr;
          if (n > 0) {
            const newSolsPtr = alloc(<usize>(newCap * n) << 3);
            copyF64(newSolsPtr, outSolsPtr, numRecorded * n);
            free(outSolsPtr);
            outSolsPtr = newSolsPtr;
          }
          capSteps = newCap;
        }

        setF64(outTimePtr, numRecorded, t);
        if (n > 0) {
          copyF64(outSolsPtr + (<usize>(numRecorded * n) << 3), currentSol, n);
        }
        numRecorded++;
      }

      t += h;

      if (n > 0) zeroF64(rhs, n);

      // 1. Cap history currents
      for (let idx: i32 = 0; idx < numCaps; idx++) {
        const compIdx = getI32(capCompIdxPtr, idx);
        const C = getF64(valPtr, compIdx);
        const Gc = isTrap ? (2.0 * C) / h : C / h;
        const vPrev = getF64(capVPrevPtr, idx);
        const iPrev = getF64(capIPrevPtr, idx);
        const Ieq = isTrap ? Gc * vPrev + iPrev : Gc * vPrev;

        const i1 = getI32(nAPtr, compIdx);
        const i2 = getI32(nBPtr, compIdx);
        if (i1 >= 0) vecAdd(rhs, i1, Ieq);
        if (i2 >= 0) vecAdd(rhs, i2, -Ieq);
      }

      // 2. Ind history currents
      for (let idx: i32 = 0; idx < numInds; idx++) {
        const compIdx = getI32(indCompIdxPtr, idx);
        let dIdtPrev = getF64(indGammaSelfPtr, idx) * getF64(indVPrevPtr, idx);
        for (let cIdx: i32 = 0; cIdx < numCoup; cIdx++) {
          if (getI32(coupSrcPtr, cIdx) == idx) {
            const dst = getI32(coupDstPtr, cIdx);
            dIdtPrev += getF64(coupGammaMutPtr, cIdx) * getF64(indVPrevPtr, dst);
          }
        }
        const Ieq = getF64(indIPrevPtr, idx) + betaInd * alphaInd * dIdtPrev;
        const i1 = getI32(nAPtr, compIdx);
        const i2 = getI32(nBPtr, compIdx);
        if (i1 >= 0) vecAdd(rhs, i1, -Ieq);
        if (i2 >= 0) vecAdd(rhs, i2, Ieq);
      }

      // 3. Time-varying sources
      for (let i: i32 = 0; i < numComps; i++) {
        const k = getKind(kindPtr, i);
        if (k == KIND_V) {
          const bIdx = getI32(bIdxPtr, i);
          if (bIdx >= 0) {
            const val = evalWaveform(waveParamsPtr, getI32(waveOffPtr, i), getF64(valPtr, i), t);
            setF64(rhs, bIdx, val);
          }
        } else if (k == KIND_I) {
          const iNow = evalWaveform(waveParamsPtr, getI32(waveOffPtr, i), getF64(valPtr, i), t);
          stampCurrentSource(rhs, getI32(nAPtr, i), getI32(nBPtr, i), iNow);
        }
      }

      // 4. Solve
      if (n > 0) {
        if (!isNonlin) {
          luSolve(luPtr, pivPtr, n, rhs, nextSol);
        } else {
          copyF64(iterSol, currentSol, n);
          const maxNrIters: i32 = 50;
          const nrTol: f64 = 1e-6;
          const damping: f64 = 0.8;

          for (let nr: i32 = 0; nr < maxNrIters; nr++) {
            copyF64(iterMat, baseMat, nn);
            copyF64(iterRhs, rhs, n);

            stampAllNonlinear(netPtr, iterMat, n, iterRhs, iterSol, true);

            if (!luFactorize(iterMat, luPtr, pivPtr, n)) break;
            luSolve(luPtr, pivPtr, n, iterRhs, candSol);

            let maxDiff: f64 = 0.0;
            for (let j: i32 = 0; j < n; j++) {
              const diff = Math.abs(getF64(candSol, j) - getF64(iterSol, j));
              if (diff > maxDiff) maxDiff = diff;
            }

            if (maxDiff < nrTol) {
              copyF64(iterSol, candSol, n);
              break;
            }

            const alpha: f64 = nr < 10 ? 1.0 : damping;
            const oneMinus = 1.0 - alpha;
            for (let j: i32 = 0; j < n; j++) {
              setF64(iterSol, j, alpha * getF64(candSol, j) + oneMinus * getF64(iterSol, j));
            }
          }
          copyF64(nextSol, iterSol, n);
        }
      }

      // 5. Update cap & ind states
      for (let idx: i32 = 0; idx < numCaps; idx++) {
        const compIdx = getI32(capCompIdxPtr, idx);
        const i1 = getI32(nAPtr, compIdx);
        const i2 = getI32(nBPtr, compIdx);
        const v1 = i1 >= 0 ? getF64(nextSol, i1) : 0.0;
        const v2 = i2 >= 0 ? getF64(nextSol, i2) : 0.0;
        const vNew = v1 - v2;
        const C = getF64(valPtr, compIdx);
        let iNew: f64;
        if (isTrap) {
          const Gc = (2.0 * C) / h;
          iNew = Gc * (vNew - getF64(capVPrevPtr, idx)) - getF64(capIPrevPtr, idx);
        } else {
          const Gc = C / h;
          iNew = Gc * (vNew - getF64(capVPrevPtr, idx));
        }
        setF64(capVPrevPtr, idx, vNew);
        setF64(capIPrevPtr, idx, iNew);
      }

      for (let idx: i32 = 0; idx < numInds; idx++) {
        const compIdx = getI32(indCompIdxPtr, idx);
        const i1 = getI32(nAPtr, compIdx);
        const i2 = getI32(nBPtr, compIdx);
        const v1 = i1 >= 0 ? getF64(nextSol, i1) : 0.0;
        const v2 = i2 >= 0 ? getF64(nextSol, i2) : 0.0;
        setF64(indVNewPtr, idx, v1 - v2);
      }
      for (let idx: i32 = 0; idx < numInds; idx++) {
        const gammaSelf = getF64(indGammaSelfPtr, idx);
        const vNew = getF64(indVNewPtr, idx);
        let dIdtNew = gammaSelf * vNew;
        let dIdtPrev = gammaSelf * getF64(indVPrevPtr, idx);
        for (let cIdx: i32 = 0; cIdx < numCoup; cIdx++) {
          if (getI32(coupSrcPtr, cIdx) == idx) {
            const dst = getI32(coupDstPtr, cIdx);
            const gMut = getF64(coupGammaMutPtr, cIdx);
            dIdtNew += gMut * getF64(indVNewPtr, dst);
            dIdtPrev += gMut * getF64(indVPrevPtr, dst);
          }
        }
        setF64(indINewPtr, idx, getF64(indIPrevPtr, idx) + alphaInd * (dIdtNew + betaInd * dIdtPrev));
      }
      for (let idx: i32 = 0; idx < numInds; idx++) {
        setF64(indVPrevPtr, idx, getF64(indVNewPtr, idx));
        setF64(indIPrevPtr, idx, getF64(indINewPtr, idx));
      }

      if (n > 0) copyF64(currentSol, nextSol, n);
    }
  }

  if (iterMat != 0) free(iterMat);
  if (iterRhs != 0) free(iterRhs);
  if (iterSol != 0) free(iterSol);
  if (candSol != 0) free(candSol);

  if (pivPtr != 0) free(pivPtr);
  if (luPtr != 0) free(luPtr);
  if (nextSol != 0) free(nextSol);
  if (rhs != 0) free(rhs);
  if (baseMat != 0) free(baseMat);
  if (currentSol != 0) free(currentSol);

  if (indINewPtr != 0) free(indINewPtr);
  if (indVNewPtr != 0) free(indVNewPtr);
  if (indIPrevPtr != 0) free(indIPrevPtr);
  if (indVPrevPtr != 0) free(indVPrevPtr);
  if (coupGammaMutPtr != 0) free(coupGammaMutPtr);
  if (coupDstPtr != 0) free(coupDstPtr);
  if (coupSrcPtr != 0) free(coupSrcPtr);
  if (indGammaSelfPtr != 0) free(indGammaSelfPtr);
  if (indCompIdxPtr != 0) free(indCompIdxPtr);

  if (capIPrevPtr != 0) free(capIPrevPtr);
  if (capVPrevPtr != 0) free(capVPrevPtr);
  if (capCompIdxPtr != 0) free(capCompIdxPtr);

  store<u32>(outTimePtrPtr, <u32>outTimePtr);
  store<u32>(outSolsPtrPtr, <u32>outSolsPtr);
  return numRecorded;
}

export function solve_tran_wasm(
  netPtr: usize,
  tstep: f64,
  tstop: f64,
  tstart: f64,
  uic: i32,
  method: i32,
  outHandlePtr: usize,
): i32 {
  const ptrsBuf = alloc(8);
  const numSteps = solveTranCore(netPtr, tstep, tstop, tstart, uic, method, ptrsBuf + 0, ptrsBuf + 4);
  const timePtr = load<u32>(ptrsBuf + 0);
  const solsPtr = load<u32>(ptrsBuf + 4);
  free(ptrsBuf);

  if (outHandlePtr != 0) {
    store<u32>(outHandlePtr + 0, timePtr);
    store<u32>(outHandlePtr + 4, solsPtr);
    store<i32>(outHandlePtr + 8, numSteps);
    store<i32>(outHandlePtr + 12, nlTotalSize(netPtr));
  }
  return numSteps;
}

// ─────────────────────────────────────────────────────────────────────────────
// Flat C-ABI Batch Corner Evaluator (RLVR / PVT Sweep)
// ─────────────────────────────────────────────────────────────────────────────
//
// cornersPtr (20-byte header):
//   0:  i32 numOverridesPerCorner (K)
//   4:  i32 reserved
//   8:  u32 targetCompIdxPtr -> i32[K]
//   12: u32 targetFieldPtr   -> i32[K] (0 = value[c], 1..99 = modelParams[mpOff + f - 1], >=100 = waveParams[wOff + f - 100])
//   16: u32 valuesPtr        -> f64[numCorners * K]
//
// specPtr (104-byte struct):
//   0:  i32 analysisMode    (0 = OP, 1 = AC, 2 = TRAN)
//   4:  i32 targetIdx       (node/branch idx in [0..totalSize-1]; -1 => ground 0.0)
//   8:  i32 metricKind      (0 = OP/final value, 1 = min, 2 = max, 3 = avg, 4 = AC max dB, 5 = AC min dB)
//   12: i32 opMaxIters      (default 100)
//   16: f64 opTol           (default 1e-6)
//   24: f64 opDamping       (default 0.8)
//   32: f64 acFstart
//   40: f64 acFstop
//   48: i32 acVariation     (0 = DEC, 1 = OCT, 2 = LIN)
//   52: i32 acPoints
//   56: f64 tranTstep
//   64: f64 tranTstop
//   72: f64 tranTstart
//   80: i32 tranUic
//   84: i32 tranMethod
//   88: f64 minBound
//   96: f64 maxBound
//
// outVerdictsPtr (stride 16 bytes per corner):
//   0: i32 passed (0 or 1)
//   4: i32 converged (0 or 1)
//   8: f64 measuredValue

export function rlvr_eval_spice_batch(
  netlistPtr: usize,
  cornersPtr: usize,
  numCorners: i32,
  specPtr: usize,
  outVerdictsPtr: usize,
): i32 {
  if (netlistPtr == 0 || specPtr == 0 || outVerdictsPtr == 0 || numCorners <= 0) {
    return -1;
  }

  const n = nlTotalSize(netlistPtr);
  const numComps = nlNumComps(netlistPtr);
  const valPtr = nlValuePtr(netlistPtr);
  const mpOffPtr = nlModelParamOffPtr(netlistPtr);
  const mpPtr = nlModelParamsPtr(netlistPtr);
  const waveOffPtr = nlWaveOffPtr(netlistPtr);
  const waveParamsPtr = nlWaveParamsPtr(netlistPtr);

  // Corner table
  const kOverrides = cornersPtr != 0 ? load<i32>(cornersPtr + 0) : 0;
  const targetCompIdxPtr = cornersPtr != 0 ? <usize>load<u32>(cornersPtr + 8) : 0;
  const targetFieldPtr = cornersPtr != 0 ? <usize>load<u32>(cornersPtr + 12) : 0;
  const cornerValuesPtr = cornersPtr != 0 ? <usize>load<u32>(cornersPtr + 16) : 0;

  // Save original values for restoration
  const savedPtr = kOverrides > 0 ? alloc(<usize>kOverrides << 3) : 0;
  for (let j: i32 = 0; j < kOverrides; j++) {
    const compIdx = getI32(targetCompIdxPtr, j);
    const field = getI32(targetFieldPtr, j);
    let orig: f64 = 0.0;
    if (compIdx >= 0 && compIdx < numComps) {
      if (field == 0) {
        orig = getF64(valPtr, compIdx);
      } else if (field > 0 && field < 100) {
        const mOff = getI32(mpOffPtr, compIdx);
        if (mOff >= 0) orig = getF64(mpPtr, mOff + (field - 1));
      } else if (field >= 100) {
        const wOff = getI32(waveOffPtr, compIdx);
        if (wOff >= 0) orig = getF64(waveParamsPtr, wOff + (field - 100));
      }
    }
    setF64(savedPtr, j, orig);
  }

  // Read spec
  const mode = load<i32>(specPtr + 0);
  const targetIdx = load<i32>(specPtr + 4);
  const metricKind = load<i32>(specPtr + 8);
  const rawMaxIters = load<i32>(specPtr + 12);
  const opMaxIters = rawMaxIters > 0 ? rawMaxIters : 100;
  const rawTol = load<f64>(specPtr + 16);
  const opTol = rawTol > 0.0 ? rawTol : 1e-6;
  const rawDamp = load<f64>(specPtr + 24);
  const opDamping = rawDamp > 0.0 ? rawDamp : 0.8;
  const acFstart = load<f64>(specPtr + 32);
  const acFstop = load<f64>(specPtr + 40);
  const acVar = load<i32>(specPtr + 48);
  const acPts = load<i32>(specPtr + 52);
  const tranTstep = load<f64>(specPtr + 56);
  const tranTstop = load<f64>(specPtr + 64);
  const tranTstart = load<f64>(specPtr + 72);
  const tranUic = load<i32>(specPtr + 80);
  const tranMethod = load<i32>(specPtr + 84);
  const minBound = load<f64>(specPtr + 88);
  const maxBound = load<f64>(specPtr + 96);

  // Pre-build AC frequencies if AC mode
  let numFreqs: i32 = 0;
  let freqsPtr: usize = 0;
  let acRealPtr: usize = 0;
  let acImagPtr: usize = 0;
  let acSolvedPtr: usize = 0;

  if (mode == ANALYSIS_AC) {
    const pts = acPts > 0 ? acPts : 10;
    const f0 = acFstart > 0.0 ? acFstart : 10.0;
    const f1 = acFstop > 0.0 ? acFstop : 1e6;
    if (acVar == AC_DEC) {
      const decades = Math.log10(f1 / f0);
      const total = <i32>Math.round(decades * <f64>pts) + 1;
      const nAlloc: i32 = total > 0 ? total : 1;
      freqsPtr = alloc(<usize>nAlloc << 3);
      for (let i: i32 = 0; i < total; i++) {
        const f = f0 * Math.pow(10.0, <f64>i / <f64>pts);
        if (f <= f1 * 1.0001) {
          setF64(freqsPtr, numFreqs, f);
          numFreqs++;
        }
      }
    } else if (acVar == AC_OCT) {
      const octaves = Math.log2(f1 / f0);
      const total = <i32>Math.round(octaves * <f64>pts) + 1;
      const nAlloc: i32 = total > 0 ? total : 1;
      freqsPtr = alloc(<usize>nAlloc << 3);
      for (let i: i32 = 0; i < total; i++) {
        const f = f0 * Math.pow(2.0, <f64>i / <f64>pts);
        if (f <= f1 * 1.0001) {
          setF64(freqsPtr, numFreqs, f);
          numFreqs++;
        }
      }
    } else {
      const total = pts > 0 ? pts : 1;
      const denom: f64 = <f64>(total > 1 ? total - 1 : 1);
      const step = (f1 - f0) / denom;
      freqsPtr = alloc(<usize>total << 3);
      for (let i: i32 = 0; i < total; i++) {
        setF64(freqsPtr, i, f0 + <f64>i * step);
      }
      numFreqs = total;
    }

    if (numFreqs > 0 && n > 0) {
      acRealPtr = alloc(<usize>(numFreqs * n) << 3);
      acImagPtr = alloc(<usize>(numFreqs * n) << 3);
      acSolvedPtr = alloc(<usize>numFreqs);
    }
  }

  const opSolPtr = mode == ANALYSIS_OP && n > 0 ? alloc(<usize>n << 3) : 0;
  const iterTmp = alloc(4);
  const tranPtrs = alloc(8);

  let passCount: i32 = 0;

  for (let c: i32 = 0; c < numCorners; c++) {
    // Apply corner overrides
    for (let j: i32 = 0; j < kOverrides; j++) {
      const compIdx = getI32(targetCompIdxPtr, j);
      const field = getI32(targetFieldPtr, j);
      const newVal = getF64(cornerValuesPtr, c * kOverrides + j);
      if (compIdx >= 0 && compIdx < numComps) {
        if (field == 0) {
          setF64(valPtr, compIdx, newVal);
        } else if (field > 0 && field < 100) {
          const mOff = getI32(mpOffPtr, compIdx);
          if (mOff >= 0) setF64(mpPtr, mOff + (field - 1), newVal);
        } else if (field >= 100) {
          const wOff = getI32(waveOffPtr, compIdx);
          if (wOff >= 0) setF64(waveParamsPtr, wOff + (field - 100), newVal);
        }
      }
    }

    let converged: i32 = 0;
    let measured: f64 = 0.0;

    if (mode == ANALYSIS_OP) {
      converged = solveOpCore(netlistPtr, opMaxIters, opTol, opDamping, opSolPtr, iterTmp);
      if (targetIdx >= 0 && targetIdx < n) {
        measured = getF64(opSolPtr, targetIdx);
      }
    } else if (mode == ANALYSIS_AC) {
      if (numFreqs > 0 && n > 0) {
        solve_ac_wasm(netlistPtr, freqsPtr, numFreqs, acRealPtr, acImagPtr, acSolvedPtr);
        let anySolved: i32 = 0;
        let minVal: f64 = 1e300;
        let maxVal: f64 = -1e300;
        let sumVal: f64 = 0.0;
        let countSolved: i32 = 0;

        for (let fIdx: i32 = 0; fIdx < numFreqs; fIdx++) {
          if (load<u8>(acSolvedPtr + <usize>fIdx) == 0) continue;
          anySolved = 1;
          let mag: f64 = 0.0;
          if (targetIdx >= 0 && targetIdx < n) {
            const re = getF64(acRealPtr, fIdx * n + targetIdx);
            const im = getF64(acImagPtr, fIdx * n + targetIdx);
            mag = Math.sqrt(re * re + im * im);
          }
          const v =
            metricKind == METRIC_AC_MAX_DB || metricKind == METRIC_AC_MIN_DB
              ? mag > 1e-20
                ? 20.0 * Math.log10(mag)
                : -400.0
              : mag;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
          sumVal += v;
          countSolved++;
          if (fIdx == numFreqs - 1 && metricKind == METRIC_VALUE) {
            measured = v;
          }
        }
        converged = anySolved;
        if (countSolved > 0) {
          if (metricKind == METRIC_MIN || metricKind == METRIC_AC_MIN_DB) measured = minVal;
          else if (metricKind == METRIC_MAX || metricKind == METRIC_AC_MAX_DB) measured = maxVal;
          else if (metricKind == METRIC_AVG) measured = sumVal / <f64>countSolved;
        }
      }
    } else if (mode == ANALYSIS_TRAN) {
      const numSteps = solveTranCore(
        netlistPtr,
        tranTstep,
        tranTstop,
        tranTstart,
        tranUic,
        tranMethod,
        tranPtrs + 0,
        tranPtrs + 4,
      );
      const tPtr = <usize>load<u32>(tranPtrs + 0);
      const sPtr = <usize>load<u32>(tranPtrs + 4);

      if (numSteps > 0) {
        converged = 1;
        let minVal: f64 = 1e300;
        let maxVal: f64 = -1e300;
        let sumVal: f64 = 0.0;
        for (let s: i32 = 0; s < numSteps; s++) {
          const v = targetIdx >= 0 && targetIdx < n ? getF64(sPtr, s * n + targetIdx) : 0.0;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
          sumVal += v;
          if (s == numSteps - 1) measured = v;
        }
        if (metricKind == METRIC_MIN) measured = minVal;
        else if (metricKind == METRIC_MAX) measured = maxVal;
        else if (metricKind == METRIC_AVG) measured = sumVal / <f64>numSteps;
      }

      if (tPtr != 0) free(tPtr);
      if (sPtr != 0) free(sPtr);
    }

    const passed: i32 = converged != 0 && measured >= minBound && measured <= maxBound ? 1 : 0;
    if (passed != 0) passCount++;

    const vOff = outVerdictsPtr + (<usize>c << 4);
    store<i32>(vOff + 0, passed);
    store<i32>(vOff + 4, converged);
    store<f64>(vOff + 8, measured);
  }

  // Restore original netlist values
  for (let j: i32 = 0; j < kOverrides; j++) {
    const compIdx = getI32(targetCompIdxPtr, j);
    const field = getI32(targetFieldPtr, j);
    const orig = getF64(savedPtr, j);
    if (compIdx >= 0 && compIdx < numComps) {
      if (field == 0) {
        setF64(valPtr, compIdx, orig);
      } else if (field > 0 && field < 100) {
        const mOff = getI32(mpOffPtr, compIdx);
        if (mOff >= 0) setF64(mpPtr, mOff + (field - 1), orig);
      } else if (field >= 100) {
        const wOff = getI32(waveOffPtr, compIdx);
        if (wOff >= 0) setF64(waveParamsPtr, wOff + (field - 100), orig);
      }
    }
  }

  if (savedPtr != 0) free(savedPtr);
  if (tranPtrs != 0) free(tranPtrs);
  if (iterTmp != 0) free(iterTmp);
  if (opSolPtr != 0) free(opSolPtr);
  if (acSolvedPtr != 0) free(acSolvedPtr);
  if (acImagPtr != 0) free(acImagPtr);
  if (acRealPtr != 0) free(acRealPtr);
  if (freqsPtr != 0) free(freqsPtr);

  return passCount;
}

