// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — In-WASM AssemblyScript Sparse LDL^T Kernel.
 *
 * Executes zero-GC Minimum-Degree Sparse LDL^T Cholesky factorization and
 * forward/backward triangular solves in linear WebAssembly memory.
 */

let arenaBase: usize = 0;
let arenaCapacity: usize = 0;

/**
 * Ensures a contiguous linear-memory workspace of at least `requiredBytes` bytes
 * starting at an 8-byte aligned base above `__heap_base`.
 */
export function epanet_ensure_workspace(requiredBytes: i32): i32 {
  if (arenaBase == 0) {
    arenaBase = (__heap_base + 7) & ~7;
  }
  const needed = <usize>requiredBytes;
  if (needed > arenaCapacity) {
    const endAddr = arenaBase + needed;
    const currentBytes = (<usize>memory.size()) << 16;
    if (endAddr > currentBytes) {
      const extraPages = <i32>(((endAddr - currentBytes) + 65535) >> 16);
      if (memory.grow(extraPages) < 0) {
        return 0;
      }
    }
    arenaCapacity = needed;
  }
  return <i32>arenaBase;
}

/**
 * Factorizes sparse symmetric positive-definite matrix A = L * D * L^T
 * and solves A * x = b in-place using precomputed Minimum-Degree symbolic CSC structure.
 *
 * All pointer arguments are byte offsets in linear memory.
 */
export function epanet_factorize_and_solve_ldlt(
  n: i32,
  permPtr: i32,
  aDiagPtr: i32,
  aColPtrPtr: i32,
  aRowIdxPtr: i32,
  aValsPtr: i32,
  lColPtrPtr: i32,
  lRowIdxPtr: i32,
  lValsPtr: i32,
  dValsPtr: i32,
  bPtr: i32,
  xOutPtr: i32,
  wPtr: i32,
  bPermPtr: i32,
  xPermPtr: i32,
  rowHeadPtr: i32,
  colNextPtr: i32,
  colPosPtr: i32,
): void {
  // Initialize rowHead, colNext, and w
  for (let i: i32 = 0; i < n; i++) {
    const i4 = i << 2;
    const i8 = i << 3;
    store<i32>(rowHeadPtr + i4, -1);
    store<i32>(colNextPtr + i4, -1);
    store<f64>(wPtr + i8, 0.0);
  }

  for (let k: i32 = 0; k < n; k++) {
    const k4 = k << 2;
    const k8 = k << 3;

    // 1. Scatter column k of A into dense workspace w
    store<f64>(wPtr + k8, load<f64>(aDiagPtr + k8));
    const aStart = load<i32>(aColPtrPtr + k4);
    const aEnd = load<i32>(aColPtrPtr + k4 + 4);
    for (let p: i32 = aStart; p < aEnd; p++) {
      const r = load<i32>(aRowIdxPtr + (p << 2));
      store<f64>(wPtr + (r << 3), load<f64>(aValsPtr + (p << 3)));
    }

    // 2. Subtract contributions from all columns j < k where L[k, j] != 0
    let j: i32 = load<i32>(rowHeadPtr + k4);
    while (j != -1) {
      const j4 = j << 2;
      const nextJ = load<i32>(colNextPtr + j4);
      const pStart = load<i32>(colPosPtr + j4);
      const pEnd = load<i32>(lColPtrPtr + j4 + 4);

      const lkj = load<f64>(lValsPtr + (pStart << 3));
      const dj = load<f64>(dValsPtr + (j << 3));
      const factor = lkj * dj;

      store<f64>(wPtr + k8, load<f64>(wPtr + k8) - lkj * factor);
      for (let p: i32 = pStart + 1; p < pEnd; p++) {
        const i = load<i32>(lRowIdxPtr + (p << 2));
        const i8 = i << 3;
        store<f64>(wPtr + i8, load<f64>(wPtr + i8) - load<f64>(lValsPtr + (p << 3)) * factor);
      }

      const nextPos = pStart + 1;
      if (nextPos < pEnd) {
        store<i32>(colPosPtr + j4, nextPos);
        const nextRow = load<i32>(lRowIdxPtr + (nextPos << 2));
        const nr4 = nextRow << 2;
        store<i32>(colNextPtr + j4, load<i32>(rowHeadPtr + nr4));
        store<i32>(rowHeadPtr + nr4, j);
      }

      j = nextJ;
    }

    // 3. Extract D[k] and column k of L
    const dk = load<f64>(wPtr + k8);
    const safeDk = Math.abs(dk) > 1e-12 ? dk : dk >= 0.0 ? 1e-12 : -1e-12;
    store<f64>(dValsPtr + k8, safeDk);
    store<f64>(wPtr + k8, 0.0);

    const lkStart = load<i32>(lColPtrPtr + k4);
    const lkEnd = load<i32>(lColPtrPtr + k4 + 4);
    for (let p: i32 = lkStart; p < lkEnd; p++) {
      const i = load<i32>(lRowIdxPtr + (p << 2));
      const i8 = i << 3;
      store<f64>(lValsPtr + (p << 3), load<f64>(wPtr + i8) / safeDk);
      store<f64>(wPtr + i8, 0.0);
    }

    if (lkStart < lkEnd) {
      store<i32>(colPosPtr + k4, lkStart);
      const firstRow = load<i32>(lRowIdxPtr + (lkStart << 2));
      const fr4 = firstRow << 2;
      store<i32>(colNextPtr + k4, load<i32>(rowHeadPtr + fr4));
      store<i32>(rowHeadPtr + fr4, k);
    }
  }

  // 4. Forward substitution: L * y = b_perm
  for (let k: i32 = 0; k < n; k++) {
    const orig = load<i32>(permPtr + (k << 2));
    store<f64>(bPermPtr + (k << 3), load<f64>(bPtr + (orig << 3)));
  }
  for (let k: i32 = 0; k < n; k++) {
    const k4 = k << 2;
    const yk = load<f64>(bPermPtr + (k << 3));
    const lkStart = load<i32>(lColPtrPtr + k4);
    const lkEnd = load<i32>(lColPtrPtr + k4 + 4);
    for (let p: i32 = lkStart; p < lkEnd; p++) {
      const i = load<i32>(lRowIdxPtr + (p << 2));
      const i8 = i << 3;
      store<f64>(bPermPtr + i8, load<f64>(bPermPtr + i8) - load<f64>(lValsPtr + (p << 3)) * yk);
    }
  }

  // 5. Diagonal scaling: z = D^{-1} * y
  for (let k: i32 = 0; k < n; k++) {
    const k8 = k << 3;
    store<f64>(xPermPtr + k8, load<f64>(bPermPtr + k8) / load<f64>(dValsPtr + k8));
  }

  // 6. Backward substitution: L^T * x_perm = z
  for (let k: i32 = n - 1; k >= 0; k--) {
    const k4 = k << 2;
    const k8 = k << 3;
    let xk = load<f64>(xPermPtr + k8);
    const lkStart = load<i32>(lColPtrPtr + k4);
    const lkEnd = load<i32>(lColPtrPtr + k4 + 4);
    for (let p: i32 = lkStart; p < lkEnd; p++) {
      const i = load<i32>(lRowIdxPtr + (p << 2));
      xk -= load<f64>(lValsPtr + (p << 3)) * load<f64>(xPermPtr + (i << 3));
    }
    store<f64>(xPermPtr + k8, xk);
  }

  // 7. Unpermute back to original node ordering
  for (let k: i32 = 0; k < n; k++) {
    const orig = load<i32>(permPtr + (k << 2));
    store<f64>(xOutPtr + (orig << 3), load<f64>(xPermPtr + (k << 3)));
  }
}

/**
 * Executes one GGM flow update + convergence check in WASM linear memory,
 * returning the maximum |deltaQ| across all `numLinks` links.
 */
export function epanet_ggm_update_flows(
  numLinks: i32,
  qPtr: i32,
  hNewPtr: i32,
  linkJ1Ptr: i32,
  linkJ2Ptr: i32,
  linkH1FixedPtr: i32,
  linkH2FixedPtr: i32,
  a11InvPtr: i32,
  hLossPtr: i32,
  isCvPtr: i32,
  fcvLimitPtr: i32,
): f64 {
  let maxDeltaQ: f64 = 0.0;
  for (let p: i32 = 0; p < numLinks; p++) {
    const p4 = p << 2;
    const p8 = p << 3;
    const j1 = load<i32>(linkJ1Ptr + p4);
    const j2 = load<i32>(linkJ2Ptr + p4);
    const h1 = j1 >= 0 ? load<f64>(hNewPtr + (j1 << 3)) : load<f64>(linkH1FixedPtr + p8);
    const h2 = j2 >= 0 ? load<f64>(hNewPtr + (j2 << 3)) : load<f64>(linkH2FixedPtr + p8);

    const deltaH = h1 - h2;
    const dVal = load<f64>(a11InvPtr + p8);
    const hLoss = load<f64>(hLossPtr + p8);
    const oldQ = load<f64>(qPtr + p8);
    let newQ = oldQ - dVal * (hLoss - deltaH);

    const fcvLim = load<f64>(fcvLimitPtr + p8);
    if (fcvLim > 0.0 && newQ > fcvLim) {
      newQ = fcvLim;
    }
    if (load<i32>(isCvPtr + p4) != 0 && newQ < 0.0) {
      newQ = 0.0;
    }

    const diff = Math.abs(newQ - oldQ);
    if (diff > maxDeltaQ) maxDeltaQ = diff;
    store<f64>(qPtr + p8, newQ);
  }
  return maxDeltaQ;
}

/**
 * Advances interior MOC nodes i = 1..N-1 for a single pipe reach in WASM linear memory.
 * Returns 1 if DVCM vapor cavitation occurred, 0 otherwise.
 */
export function epanet_moc_step_interior(
  nReaches: i32,
  B: f64,
  R: f64,
  vaporHead: f64,
  hPrevPtr: i32,
  qPrevPtr: i32,
  hNextPtr: i32,
  qNextPtr: i32,
): i32 {
  let cavitated: i32 = 0;
  const twoB = 2.0 * B;
  for (let i: i32 = 1; i < nReaches; i++) {
    const prevOff = (i - 1) << 3;
    const nextOff = (i + 1) << 3;
    const curOff = i << 3;

    const qL = load<f64>(qPrevPtr + prevOff);
    const qR = load<f64>(qPrevPtr + nextOff);
    const Cp = load<f64>(hPrevPtr + prevOff) + B * qL - R * qL * Math.abs(qL);
    const Cm = load<f64>(hPrevPtr + nextOff) - B * qR + R * qR * Math.abs(qR);

    let h = 0.5 * (Cp + Cm);
    const q = (Cp - Cm) / twoB;
    if (h < vaporHead) {
      h = vaporHead;
      cavitated = 1;
    }
    store<f64>(hNextPtr + curOff, h);
    store<f64>(qNextPtr + curOff, q);
  }
  return cavitated;
}

/**
 * Vectorized first-order water quality decay step across `count` parcels/nodes.
 */
export function epanet_wq_decay_step(count: i32, concPtr: i32, kTotalPtr: i32, dtSec: f64): void {
  for (let i: i32 = 0; i < count; i++) {
    const off = i << 3;
    const c = load<f64>(concPtr + off);
    const k = load<f64>(kTotalPtr + off);
    store<f64>(concPtr + off, c * Math.exp(k * dtSec));
  }
}

/**
 * Runs the complete Todini GGM Newton-Raphson iteration loop in WASM linear memory
 * (link headloss/gradients, sparse M/RHS scatter, LDL^T solve, flow update, convergence).
 * Returns iterations executed (> 0 if converged, negative if not converged).
 *
 * linkKind: 0=PIPE, 1=PUMP, 2=VALVE (TCV=0, PBV=1, FCV=2, PRV=3, PSV=4)
 * headlossMode: 0=H-W, 1=D-W, 2=C-M
 */
export function epanet_run_ggm_loop(
  numJunctions: i32,
  numLinks: i32,
  maxIter: i32,
  tolerance: f64,
  headlossMode: i32,
  viscosity: f64,
  refHead: f64,
  // Sparse LDL^T plan pointers
  permPtr: i32,
  aDiagPtr: i32,
  aColPtrPtr: i32,
  aRowIdxPtr: i32,
  aValsPtr: i32,
  lColPtrPtr: i32,
  lRowIdxPtr: i32,
  lValsPtr: i32,
  dValsPtr: i32,
  wPtr: i32,
  bPermPtr: i32,
  xPermPtr: i32,
  rowHeadPtr: i32,
  colNextPtr: i32,
  colPosPtr: i32,
  invPermPtr: i32,
  edgeToAValIdxPtr: i32,
  // Junction arrays (len = numJunctions)
  hPtr: i32,
  hNewPtr: i32,
  rhsPtr: i32,
  qDemandPtr: i32,
  juncElevPtr: i32,
  // Link arrays (len = numLinks)
  qPtr: i32,
  linkJ1Ptr: i32,
  linkJ2Ptr: i32,
  linkH1FixedPtr: i32,
  linkH2FixedPtr: i32,
  linkKindPtr: i32,
  linkLengthPtr: i32,
  linkDiamPtr: i32,
  linkEpsMPtr: i32,
  linkRHwPtr: i32,
  linkRCmPtr: i32,
  linkRMinorPtr: i32,
  linkIsCvPtr: i32,
  linkPumpH0Ptr: i32,
  linkPumpRPtr: i32,
  linkPumpNuPtr: i32,
  linkPumpKwPtr: i32,
  linkValveTypePtr: i32,
  linkValveSetPtr: i32,
  a11InvPtr: i32,
  pipeHLossPtr: i32,
): i32 {
  const G_ACCEL: f64 = 9.80665;
  const nExp: f64 = 1.852;
  const ln10: f64 = Math.LN10;
  const aNnz = load<i32>(aColPtrPtr + (numJunctions << 2));

  let iter: i32 = 0;
  let converged: bool = false;

  while (iter < maxIter) {
    iter++;

    // Zero aDiag, aVals, RHS
    for (let j: i32 = 0; j < numJunctions; j++) {
      const j8 = j << 3;
      store<f64>(aDiagPtr + j8, 0.0);
      store<f64>(rhsPtr + j8, -load<f64>(qDemandPtr + j8));
    }
    for (let a: i32 = 0; a < aNnz; a++) {
      store<f64>(aValsPtr + (a << 3), 0.0);
    }

    // 1. Evaluate link hydraulics + scatter into sparse M and RHS
    for (let p: i32 = 0; p < numLinks; p++) {
      const p4 = p << 2;
      const p8 = p << 3;
      const j1 = load<i32>(linkJ1Ptr + p4);
      const j2 = load<i32>(linkJ2Ptr + p4);
      const h1Curr = j1 >= 0 ? load<f64>(hPtr + (j1 << 3)) : load<f64>(linkH1FixedPtr + p8);
      const h2Curr = j2 >= 0 ? load<f64>(hPtr + (j2 << 3)) : load<f64>(linkH2FixedPtr + p8);
      const qVal = load<f64>(qPtr + p8);
      const qAbs = Math.max(1e-4, Math.abs(qVal));
      const qSign: f64 = qVal >= 0.0 ? 1.0 : -1.0;

      const kind = load<i32>(linkKindPtr + p4);
      let hLoss: f64 = 0.0;
      let gTerm: f64 = 1e-7;

      if (kind == 1) {
        // PUMP
        const pKw = load<f64>(linkPumpKwPtr + p8);
        const h0 = load<f64>(linkPumpH0Ptr + p8);
        if (pKw > 0.0 && h0 == 0.0) {
          const qSafe = Math.max(0.5, qAbs);
          const hGain = (1000.0 * pKw) / (G_ACCEL * qSafe);
          hLoss = -hGain;
          gTerm = Math.max(1e-4, (1000.0 * pKw) / (G_ACCEL * qSafe * qSafe));
        } else {
          const rP = load<f64>(linkPumpRPtr + p8);
          const nu = load<f64>(linkPumpNuPtr + p8);
          hLoss = -h0 + qSign * rP * Math.pow(qAbs, nu);
          gTerm = Math.max(1e-4, nu * rP * Math.pow(qAbs, nu - 1.0));
        }
      } else if (kind == 2) {
        // VALVE
        const vType = load<i32>(linkValveTypePtr + p4);
        const vSet = load<f64>(linkValveSetPtr + p8);
        const D = load<f64>(linkDiamPtr + p8);
        const rMin = load<f64>(linkRMinorPtr + p8);
        if (vType == 0) {
          // TCV
          const kTot = Math.max(0.1, vSet);
          const rTcv = (8.0 * kTot) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 4.0) * 1e6);
          hLoss = qSign * rTcv * qAbs * qAbs;
          gTerm = Math.max(1e-5, 2.0 * rTcv * qAbs);
        } else if (vType == 1) {
          // PBV
          const rOpen = Math.max(1e-5, rMin + 1e-4);
          hLoss = vSet + qSign * rOpen * qAbs;
          gTerm = rOpen;
        } else if (vType == 2 && qVal > vSet && vSet > 0.0) {
          // FCV active
          const rHigh: f64 = 1e4;
          hLoss = h1Curr - h2Curr + rHigh * (qVal - vSet);
          gTerm = rHigh;
        } else {
          const rVal = Math.max(1e-5, rMin + 1e-5);
          hLoss = qSign * rVal * qAbs * qAbs;
          gTerm = Math.max(1e-5, 2.0 * rVal * qAbs);
        }
      } else {
        // PIPE
        if (load<i32>(linkIsCvPtr + p4) != 0 && (qVal < -1e-4 || h1Curr < h2Curr - 1e-4)) {
          const rClosed: f64 = 1e6;
          hLoss = qSign * rClosed * qAbs;
          gTerm = rClosed;
        } else {
          let hFric: f64 = 0.0;
          let gFric: f64 = 0.0;
          if (headlossMode == 1) {
            // D-W Colebrook-White
            const D = load<f64>(linkDiamPtr + p8);
            const L = load<f64>(linkLengthPtr + p8);
            const epsM = load<f64>(linkEpsMPtr + p8);
            const area = (Math.PI * D * D) / 4.0;
            const v = qAbs / 1000.0 / Math.max(1e-6, area);
            const Re = (v * D) / Math.max(1e-9, viscosity);
            let fDarcy: f64 = 0.02;
            if (Re < 2000.0) {
              fDarcy = 64.0 / Math.max(10.0, Re);
            } else {
              const relRough = epsM / (3.7 * D);
              const term = relRough + 5.74 / Math.pow(Re, 0.9);
              const logTerm = Math.log10(Math.max(1e-12, term));
              fDarcy = 0.25 / (logTerm * logTerm);
              let x = 1.0 / Math.sqrt(Math.max(1e-6, fDarcy));
              const cRe = 2.51 / Re;
              for (let cw: i32 = 0; cw < 3; cw++) {
                const arg = Math.max(1e-12, relRough + cRe * x);
                const gVal = x + 2.0 * Math.log10(arg);
                const dg = 1.0 + (2.0 * cRe) / (ln10 * arg);
                x -= gVal / dg;
              }
              fDarcy = 1.0 / Math.max(1e-6, x * x);
            }
            const rDw = (8.0 * fDarcy * L) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 5.0) * 1e6);
            hFric = qSign * rDw * qAbs * qAbs;
            gFric = 2.0 * rDw * qAbs;
          } else if (headlossMode == 2) {
            const rCm = load<f64>(linkRCmPtr + p8);
            hFric = qSign * rCm * qAbs * qAbs;
            gFric = 2.0 * rCm * qAbs;
          } else {
            const rHw = load<f64>(linkRHwPtr + p8);
            hFric = qSign * rHw * Math.pow(qAbs, nExp);
            gFric = nExp * rHw * Math.pow(qAbs, nExp - 1.0);
          }
          const rMin = load<f64>(linkRMinorPtr + p8);
          hLoss = hFric + qSign * rMin * qAbs * qAbs;
          gTerm = Math.max(1e-7, gFric + 2.0 * rMin * qAbs);
        }
      }

      const dVal = 1.0 / gTerm;
      store<f64>(a11InvPtr + p8, dVal);
      store<f64>(pipeHLossPtr + p8, hLoss);

      if (j1 >= 0 && j2 >= 0) {
        const pk1 = load<i32>(invPermPtr + (j1 << 2)) << 3;
        const pk2 = load<i32>(invPermPtr + (j2 << 2)) << 3;
        store<f64>(aDiagPtr + pk1, load<f64>(aDiagPtr + pk1) + dVal);
        store<f64>(aDiagPtr + pk2, load<f64>(aDiagPtr + pk2) + dVal);
        const aPos = load<i32>(edgeToAValIdxPtr + p4);
        if (aPos >= 0) {
          const aOff = aPos << 3;
          store<f64>(aValsPtr + aOff, load<f64>(aValsPtr + aOff) - dVal);
        }
        const term = qVal - dVal * hLoss;
        const j1_8 = j1 << 3;
        const j2_8 = j2 << 3;
        store<f64>(rhsPtr + j1_8, load<f64>(rhsPtr + j1_8) - term);
        store<f64>(rhsPtr + j2_8, load<f64>(rhsPtr + j2_8) + term);
      } else if (j1 >= 0) {
        const pk1 = load<i32>(invPermPtr + (j1 << 2)) << 3;
        store<f64>(aDiagPtr + pk1, load<f64>(aDiagPtr + pk1) + dVal);
        const h2Fix = load<f64>(linkH2FixedPtr + p8);
        const j1_8 = j1 << 3;
        store<f64>(rhsPtr + j1_8, load<f64>(rhsPtr + j1_8) - (qVal - dVal * (hLoss + h2Fix)));
      } else if (j2 >= 0) {
        const pk2 = load<i32>(invPermPtr + (j2 << 2)) << 3;
        store<f64>(aDiagPtr + pk2, load<f64>(aDiagPtr + pk2) + dVal);
        const h1Fix = load<f64>(linkH1FixedPtr + p8);
        const j2_8 = j2 << 3;
        store<f64>(rhsPtr + j2_8, load<f64>(rhsPtr + j2_8) + (qVal - dVal * (hLoss - h1Fix)));
      }
    }

    // 2. Sparse LDL^T solve
    epanet_factorize_and_solve_ldlt(
      numJunctions,
      permPtr,
      aDiagPtr,
      aColPtrPtr,
      aRowIdxPtr,
      aValsPtr,
      lColPtrPtr,
      lRowIdxPtr,
      lValsPtr,
      dValsPtr,
      rhsPtr,
      hNewPtr,
      wPtr,
      bPermPtr,
      xPermPtr,
      rowHeadPtr,
      colNextPtr,
      colPosPtr,
    );

    // 3. Update flows and check convergence
    let maxDeltaQ: f64 = 0.0;
    for (let p: i32 = 0; p < numLinks; p++) {
      const p4 = p << 2;
      const p8 = p << 3;
      const j1 = load<i32>(linkJ1Ptr + p4);
      const j2 = load<i32>(linkJ2Ptr + p4);
      const h1 = j1 >= 0 ? load<f64>(hNewPtr + (j1 << 3)) : load<f64>(linkH1FixedPtr + p8);
      const h2 = j2 >= 0 ? load<f64>(hNewPtr + (j2 << 3)) : load<f64>(linkH2FixedPtr + p8);
      const deltaH = h1 - h2;
      const dVal = load<f64>(a11InvPtr + p8);
      const hLoss = load<f64>(pipeHLossPtr + p8);
      const oldQ = load<f64>(qPtr + p8);
      let newQ = oldQ - dVal * (hLoss - deltaH);
      if (load<i32>(linkKindPtr + p4) == 2 && load<i32>(linkValveTypePtr + p4) == 2) {
        const qSet = load<f64>(linkValveSetPtr + p8);
        if (qSet > 0.0 && newQ > qSet) newQ = qSet;
      }
      if (load<i32>(linkIsCvPtr + p4) != 0 && newQ < 0.0) newQ = 0.0;
      const diff = Math.abs(newQ - oldQ);
      if (diff > maxDeltaQ) maxDeltaQ = diff;
      store<f64>(qPtr + p8, newQ);
    }

    for (let j: i32 = 0; j < numJunctions; j++) {
      const j8 = j << 3;
      store<f64>(hPtr + j8, load<f64>(hNewPtr + j8));
    }

    if (maxDeltaQ < tolerance) {
      converged = true;
      break;
    }
  }

  return converged ? iter : -iter;
}
