// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — Nonlinear EMT Network Elements
 *
 * Implements:
 * - Multi-port Metal Oxide Surge Arrester (MOV) Thévenin response precomputation
 *   and coupled Newton-Raphson compensation
 * - Saturable transformer magnetic core updates (piecewise-linear & Jiles-Atherton hysteresis)
 * - Automatic On-Load Tap Changer (OLTC) voltage regulation stepping
 */

import { solveSmallDenseSystem } from "./emt-linear-algebra.js";
import type {
  CompanionBranch,
  EmtSolveLoopState,
  OltcState,
  SatXfmrRuntimeState,
  SurgeArresterState,
} from "./emt-solver-types.js";

/**
 * Precomputes Thévenin driving-point impedances `zTh`, response vectors `xTh = G3^-1 * e_uv`,
 * and coupled multi-port `Z_ports` matrix for all registered Metal Oxide Surge Arresters (MOVs).
 */
export function updateSurgeArresterTheveninVectors(
  surgeArresters: readonly SurgeArresterState[],
  nPhaseNodes: number,
  solveLinear: (rhs: Float64Array, out: Float64Array) => void,
  zArresterPorts: Float64Array,
): Float64Array {
  const nArr = surgeArresters.length;
  if (nArr === 0) return zArresterPorts;
  const e = new Float64Array(nPhaseNodes);

  for (const arr of surgeArresters) {
    for (let p = 0; p < 3; p++) {
      const u = arr.fromIdx >= 0 ? 3 * arr.fromIdx + p : -1;
      const v = arr.toIdx >= 0 ? 3 * arr.toIdx + p : -1;
      if (u < 0 && v < 0) continue;

      e.fill(0);
      if (u >= 0) e[u] = 1.0;
      if (v >= 0) e[v] = -1.0;

      const x = arr.xThPhase[p]!;
      solveLinear(e, x);

      const zTh = (u >= 0 ? x[u]! : 0.0) - (v >= 0 ? x[v]! : 0.0);
      arr.zThPhase[p] = Math.max(1e-4, zTh);
    }
  }

  const M = nArr * 3;
  const ports = zArresterPorts.length === M * M ? zArresterPorts : new Float64Array(M * M);
  for (let a = 0; a < nArr; a++) {
    const arrA = surgeArresters[a]!;
    for (let pA = 0; pA < 3; pA++) {
      const row = a * 3 + pA;
      const uA = arrA.fromIdx >= 0 ? 3 * arrA.fromIdx + pA : -1;
      const vA = arrA.toIdx >= 0 ? 3 * arrA.toIdx + pA : -1;
      for (let b = 0; b < nArr; b++) {
        const arrB = surgeArresters[b]!;
        for (let pB = 0; pB < 3; pB++) {
          const col = b * 3 + pB;
          const xB = arrB.xThPhase[pB]!;
          const zAb = (uA >= 0 ? xB[uA]! : 0.0) - (vA >= 0 ? xB[vA]! : 0.0);
          ports[row * M + col] = zAb;
        }
      }
    }
  }
  return ports;
}

/**
 * Applies coupled multi-port nonlinear Thévenin Newton-Raphson compensation for Surge Arresters (MOVs)
 * directly to `v3Step` in-place, returning the number of Newton iterations executed.
 */
export function applySurgeArresterCompensation(
  surgeArresters: readonly SurgeArresterState[],
  zArresterPorts: Float64Array,
  nPhaseNodes: number,
  timeStepSec: number,
  v3Step: Float64Array,
  loopState: EmtSolveLoopState,
): number {
  const { nArr, arrM, v0Step, arrV0, arrCurr, arrRes, arrDelta, arrJac } = loopState;
  if (arrM <= 0 || !v0Step || !arrV0 || !arrCurr || !arrRes || !arrDelta || !arrJac) {
    return 0;
  }

  let anyConducting = false;
  for (let a = 0; a < nArr; a++) {
    const arr = surgeArresters[a]!;
    for (let p = 0; p < 3; p++) {
      const row = a * 3 + p;
      const u = arr.fromIdx >= 0 ? 3 * arr.fromIdx + p : -1;
      const v = arr.toIdx >= 0 ? 3 * arr.toIdx + p : -1;
      const vOpen = (u >= 0 ? v3Step[u]! : 0.0) - (v >= 0 ? v3Step[v]! : 0.0);
      arrV0[row] = vOpen;
      if (Math.abs(vOpen) > arr.vRefVolts) {
        anyConducting = true;
        arrCurr[row] = Math.sign(vOpen) * ((Math.abs(vOpen) - arr.vRefVolts) / (arr.zThPhase[p]! + arr.rClampOhm));
      } else {
        arrCurr[row] = 0.0;
      }
    }
  }

  if (!anyConducting) return 0;

  let iterations = 0;
  v0Step.set(v3Step);
  const Z = zArresterPorts;
  for (let iter = 0; iter < 12; iter++) {
    let maxRes = 0.0;
    for (let row = 0; row < arrM; row++) {
      const arr = surgeArresters[Math.floor(row / 3)]!;
      let zI = 0.0;
      const zRowOff = row * arrM;
      for (let col = 0; col < arrM; col++) {
        zI += Z[zRowOff + col]! * arrCurr[col]!;
      }
      const vPort = arrV0[row]! - zI;
      const vAbs = Math.abs(vPort);
      let iTarget = 0.0;
      let gSlope = 0.0;
      if (vAbs > 0.5 * arr.vRefVolts) {
        const ratio = Math.min(vAbs / Math.max(1.0, arr.vRefVolts), 2.0);
        const q = 22.0;
        const iRefA = 500.0;
        const iPow = iRefA * Math.pow(ratio, q);
        const gPow = (q * iPow) / Math.max(1.0, vAbs);
        const excessV = Math.max(0.0, vAbs - arr.vRefVolts);
        const gLin = excessV > 0 ? 1.0 / arr.rClampOhm : 0.0;
        gSlope = gPow + gLin;
        iTarget = Math.sign(vPort) * (iPow + excessV * gLin);
      }
      const rVal = arrCurr[row]! - iTarget;
      arrRes[row] = -rVal;
      if (Math.abs(rVal) > maxRes) maxRes = Math.abs(rVal);
      for (let col = 0; col < arrM; col++) {
        arrJac[zRowOff + col] = (row === col ? 1.0 : 0.0) + gSlope * Z[zRowOff + col]!;
      }
    }
    if (maxRes < 1e-4) break;
    iterations++;
    if (!solveSmallDenseSystem(arrJac, arrRes, arrDelta, arrM)) break;
    for (let row = 0; row < arrM; row++) {
      arrCurr[row] = arrCurr[row]! + arrDelta[row]!;
    }
  }

  for (let a = 0; a < nArr; a++) {
    const arr = surgeArresters[a]!;
    for (let p = 0; p < 3; p++) {
      const row = a * 3 + p;
      const iCorr = arrCurr[row]!;
      if (Math.abs(iCorr) <= 1e-12) continue;
      const xTh = arr.xThPhase[p]!;
      for (let j = 0; j < nPhaseNodes; j++) {
        v3Step[j] = v3Step[j]! - xTh[j]! * iCorr;
      }
      let zI = 0.0;
      const zRowOff = row * arrM;
      for (let col = 0; col < arrM; col++) zI += Z[zRowOff + col]! * arrCurr[col]!;
      const vClamped = arrV0[row]! - zI;
      arr.energyJoules += Math.abs(vClamped * iCorr) * timeStepSec;
    }
  }

  return iterations;
}

/**
 * Steps OLTC automatic transformer tap changers and returns the number of tap switching events
 * (nonzero indicates LU invalidation is required).
 */
export function stepOltcTapChangers(
  oltcStates: readonly OltcState[],
  companionBranches: readonly CompanionBranch[],
  vaStep: Float64Array,
  vbStep: Float64Array,
  vcStep: Float64Array,
  timeStepSec: number,
  k: number,
): number {
  let tapSwitchingEvents = 0;
  for (const oltc of oltcStates) {
    if (oltc.targetBusIdx >= 0 && oltc.vRefVoltsPeak > 0) {
      const va = vaStep[oltc.targetBusIdx] ?? 0;
      const vb = vbStep[oltc.targetBusIdx] ?? 0;
      const vc = vcStep[oltc.targetBusIdx] ?? 0;
      const vMag = Math.sqrt((2.0 / 3.0) * (va * va + vb * vb + vc * vc));
      const errPu = (oltc.vRefVoltsPeak - vMag) / oltc.vRefVoltsPeak;
      if (Math.abs(errPu) > oltc.deadbandPu) {
        oltc.timerSec += timeStepSec;
        if (oltc.timerSec >= oltc.delaySec) {
          const dir = errPu > 0 ? 1 : -1;
          const nextTap = Math.max(oltc.tapMin, Math.min(oltc.tapMax, oltc.tapPu + dir * oltc.tapStepPu));
          if (Math.abs(nextTap - oltc.tapPu) > 1e-6) {
            oltc.tapPu = nextTap;
            const br = companionBranches[oltc.branchIdx];
            if (br) {
              br.tapRatio = oltc.baseTapRatio * oltc.tapPu;
              tapSwitchingEvents++;
            }
          }
          oltc.timerSec = 0;
        }
      } else {
        oltc.timerSec = 0;
      }
    }
    oltc.tapTraj[k] = oltc.tapPu;
  }
  return tapSwitchingEvents;
}

/**
 * Precomputes coupled multi-port Thévenin response vectors `xThPhase` and impedance matrix `zSatPorts`
 * for all registered saturable transformers (supporting both grounded Yg and phase-to-phase Delta primaries).
 */
export function updateSatXfmrTheveninVectors(
  satXfmrStates: readonly SatXfmrRuntimeState[],
  nPhaseNodes: number,
  solveLinear: (rhs: Float64Array, out: Float64Array) => void,
  zSatPorts: Float64Array,
): Float64Array {
  const nSat = satXfmrStates.length;
  if (nSat === 0) return zSatPorts;
  const e = new Float64Array(nPhaseNodes);

  for (const xf of satXfmrStates) {
    if (!xf.xThPhase) {
      xf.xThPhase = [new Float64Array(nPhaseNodes), new Float64Array(nPhaseNodes), new Float64Array(nPhaseNodes)];
    }
    if (!xf.zThPhase) {
      xf.zThPhase = [50.0, 50.0, 50.0];
    }
    for (let p = 0; p < 3; p++) {
      const u = xf.primIdx >= 0 ? 3 * xf.primIdx + p : -1;
      const v = xf.isDeltaPrimary && xf.primIdx >= 0 ? 3 * xf.primIdx + ((p + 1) % 3) : -1;
      if (u < 0) continue;
      e.fill(0);
      e[u] = 1.0;
      if (v >= 0) e[v] = -1.0;
      const x = xf.xThPhase[p]!;
      solveLinear(e, x);
      const zTh = x[u]! - (v >= 0 ? x[v]! : 0.0);
      xf.zThPhase[p] = Math.max(1e-6, zTh);
    }
  }

  const M = nSat * 3;
  const ports = zSatPorts.length === M * M ? zSatPorts : new Float64Array(M * M);
  for (let a = 0; a < nSat; a++) {
    const xfA = satXfmrStates[a]!;
    for (let pA = 0; pA < 3; pA++) {
      const row = a * 3 + pA;
      const uA = xfA.primIdx >= 0 ? 3 * xfA.primIdx + pA : -1;
      const vA = xfA.isDeltaPrimary && xfA.primIdx >= 0 ? 3 * xfA.primIdx + ((pA + 1) % 3) : -1;
      for (let b = 0; b < nSat; b++) {
        const xfB = satXfmrStates[b]!;
        for (let pB = 0; pB < 3; pB++) {
          const col = b * 3 + pB;
          const xB = xfB.xThPhase![pB]!;
          const zAb = (uA >= 0 ? xB[uA]! : 0.0) - (vA >= 0 ? xB[vA]! : 0.0);
          ports[row * M + col] = zAb;
        }
      }
    }
  }
  return ports;
}

function stepJilesAthertonFluxOde(
  xf: SatXfmrRuntimeState,
  fluxPrev: number,
  fluxCand: number,
  mPrev: number,
  hPrev: number,
): { iMag: number; lInc: number; mNext: number; hNext: number } {
  const hTotScale = (0.9 * xf.jaMs) / Math.max(1e-6, xf.lambdaKnee);
  const lSat = Math.max(1e-6, xf.lSatH);
  const kI = 1.0 / (lSat * hTotScale);
  const dFlux = fluxCand - fluxPrev;
  const delta = dFlux >= 0 ? 1.0 : -1.0;

  const diffSuscept = (hVal: number, mVal: number): number => {
    const hEff = hVal + xf.jaAlpha * mVal;
    const x = hEff / Math.max(1e-3, xf.jaA);
    let mAn: number;
    let dManDh: number;
    if (Math.abs(x) < 1e-3) {
      mAn = xf.jaMs * (x / 3.0 - (x * x * x) / 45.0);
      dManDh = (xf.jaMs / Math.max(1e-3, xf.jaA)) * (1.0 / 3.0 - (x * x) / 15.0);
    } else {
      const tanhX = Math.tanh(x);
      const sinhX = Math.sinh(x);
      mAn = xf.jaMs * (1.0 / tanhX - 1.0 / x);
      dManDh = (xf.jaMs / Math.max(1e-3, xf.jaA)) * (1.0 / (x * x) - 1.0 / (sinhX * sinhX));
    }
    const diffM = mAn - mVal;
    const pin = delta * diffM > 0.0 ? 1.0 : 0.0;
    const denomIrr = delta * xf.jaK - xf.jaAlpha * diffM;
    const chiIrr = pin > 0 && Math.abs(denomIrr) > 1e-6 ? Math.max(0.0, diffM / denomIrr) : 0.0;
    const num = chiIrr + xf.jaC * dManDh;
    const denomRev = 1.0 + xf.jaC - xf.jaC * xf.jaAlpha * dManDh;
    const chi = denomRev > 1e-6 ? Math.max(0.0, num / denomRev) : 0.0;
    return Math.min(1e5, chi);
  };

  let m = mPrev;
  let h = hPrev;
  const nSub = 4;
  const df = dFlux / nSub;
  if (Math.abs(dFlux) > 1e-18) {
    for (let s = 0; s < nSub; s++) {
      const chi1 = diffSuscept(h, m);
      const dh1 = (hTotScale * df) / (1.0 + chi1);
      const dm1 = (chi1 * hTotScale * df) / (1.0 + chi1);
      const mTrial = Math.max(-xf.jaMs, Math.min(xf.jaMs, m + dm1));
      const chi2 = diffSuscept(h + dh1, mTrial);
      const dh2 = (hTotScale * df) / (1.0 + chi2);
      const dm2 = (chi2 * hTotScale * df) / (1.0 + chi2);
      h += 0.5 * (dh1 + dh2);
      m = Math.max(-xf.jaMs, Math.min(xf.jaMs, m + 0.5 * (dm1 + dm2)));
    }
  }
  const chiEnd = diffSuscept(h, m);
  const lInc = lSat * (1.0 + chiEnd);
  return { iMag: kI * h, lInc, mNext: m, hNext: h };
}

function evaluateSatCorePhase(
  xf: SatXfmrRuntimeState,
  fluxPrev: number,
  fluxCand: number,
  mPrev: number,
  hPrev: number,
): { iMag: number; lInc: number; mNext: number; hNext: number } {
  if (xf.coreModel === "JILES_ATHERTON") {
    return stepJilesAthertonFluxOde(xf, fluxPrev, fluxCand, mPrev, hPrev);
  }
  const lSat = Math.max(1e-6, xf.lSatH);
  const lUnsat = Math.max(lSat * 10.0, xf.lUnsatH ?? lSat * 100.0);
  const absF = Math.abs(fluxCand);
  if (absF <= xf.lambdaKnee) {
    return { iMag: fluxCand / lUnsat, lInc: lUnsat, mNext: mPrev, hNext: hPrev };
  }
  const sign = Math.sign(fluxCand);
  const iMag = (sign * xf.lambdaKnee) / lUnsat + (fluxCand - sign * xf.lambdaKnee) / lSat;
  return { iMag, lInc: lSat, mNext: mPrev, hNext: hPrev };
}

/**
 * Solves saturable transformer nonlinear magnetizing branches implicitly within the time step
 * via coupled multi-port Thévenin Newton-Raphson compensation (`J = I + diag(G_sat) * Z_sat`).
 * Unconditionally stable even when `L_th > L_sat`. Updates `v3Step` and commits flux / JA states.
 */
export function applySaturableXfmrCompensation(
  satXfmrStates: readonly SatXfmrRuntimeState[],
  zSatPorts: Float64Array,
  nPhaseNodes: number,
  timeStepSec: number,
  v3Step: Float64Array,
  loopState: EmtSolveLoopState,
): number {
  const { nSat, satM, satV0, satCurr, satRes, satDelta, satJac } = loopState;
  if (satM <= 0 || zSatPorts.length < satM * satM || !satV0 || !satCurr || !satRes || !satDelta || !satJac) {
    return 0;
  }

  for (let s = 0; s < nSat; s++) {
    const xf = satXfmrStates[s]!;
    for (let p = 0; p < 3; p++) {
      const row = s * 3 + p;
      const u = xf.primIdx >= 0 ? 3 * xf.primIdx + p : -1;
      const v = xf.isDeltaPrimary && xf.primIdx >= 0 ? 3 * xf.primIdx + ((p + 1) % 3) : -1;
      const vOpen = (u >= 0 ? v3Step[u]! : 0.0) - (v >= 0 ? v3Step[v]! : 0.0);
      satV0[row] = vOpen;
      satCurr[row] = p === 0 ? xf.iMagA : p === 1 ? xf.iMagB : xf.iMagC;
    }
  }

  let iterations = 0;
  const Z = zSatPorts;
  const evalResiduals = (currVec: Float64Array, outRes: Float64Array, outJac?: Float64Array): number => {
    let maxR = 0.0;
    for (let row = 0; row < satM; row++) {
      const s = Math.floor(row / 3);
      const p = row % 3;
      const xf = satXfmrStates[s]!;
      let zI = 0.0;
      const zOff = row * satM;
      for (let col = 0; col < satM; col++) {
        zI += Z[zOff + col]! * currVec[col]!;
      }
      const vPort = satV0[row]! - zI;
      const fluxPrev = p === 0 ? xf.fluxA : p === 1 ? xf.fluxB : xf.fluxC;
      const vPrev = p === 0 ? xf.vPrevA : p === 1 ? xf.vPrevB : xf.vPrevC;
      const mPrev = p === 0 ? xf.mA : p === 1 ? xf.mB : xf.mC;
      const hPrev = p === 0 ? xf.hPrevA : p === 1 ? xf.hPrevB : xf.hPrevC;
      const fluxCand = fluxPrev + 0.5 * timeStepSec * (vPrev + vPort);
      const evalCore = evaluateSatCorePhase(xf, fluxPrev, fluxCand, mPrev, hPrev);
      const rVal = currVec[row]! - evalCore.iMag;
      outRes[row] = -rVal;
      const absR = Math.abs(rVal);
      if (absR > maxR) maxR = absR;
      if (outJac) {
        const gSat = (0.5 * timeStepSec) / Math.max(1e-9, evalCore.lInc);
        for (let col = 0; col < satM; col++) {
          outJac[zOff + col] = (row === col ? 1.0 : 0.0) + gSat * Z[zOff + col]!;
        }
      }
    }
    return maxR;
  };

  const trialCurr = new Float64Array(satM);
  const trialRes = new Float64Array(satM);
  let curMaxRes = evalResiduals(satCurr, satRes, satJac);
  for (let iter = 0; iter < 40 && curMaxRes >= 1e-6; iter++) {
    iterations++;
    if (!solveSmallDenseSystem(satJac, satRes, satDelta, satM)) break;
    // Damped Armijo backtracking line search so steep knee transitions never overshoot into limit cycles
    let stepScale = 1.0;
    let accepted = false;
    let nextMaxRes = curMaxRes;
    for (let ls = 0; ls < 12; ls++) {
      for (let row = 0; row < satM; row++) {
        trialCurr[row] = satCurr[row]! + stepScale * satDelta[row]!;
      }
      nextMaxRes = evalResiduals(trialCurr, trialRes);
      if (Number.isFinite(nextMaxRes) && nextMaxRes < curMaxRes * (1.0 - 1e-4 * stepScale)) {
        accepted = true;
        break;
      }
      stepScale *= 0.5;
    }
    if (accepted) {
      satCurr.set(trialCurr);
    } else {
      for (let row = 0; row < satM; row++) {
        satCurr[row] = satCurr[row]! + stepScale * satDelta[row]!;
      }
    }
    curMaxRes = evalResiduals(satCurr, satRes, satJac);
  }

  for (let s = 0; s < nSat; s++) {
    const xf = satXfmrStates[s]!;
    for (let p = 0; p < 3; p++) {
      const row = s * 3 + p;
      const iCorr = satCurr[row]!;
      let zI = 0.0;
      const zOff = row * satM;
      for (let col = 0; col < satM; col++) {
        zI += Z[zOff + col]! * satCurr[col]!;
      }
      const vPort = satV0[row]! - zI;
      if (xf.xThPhase && Math.abs(iCorr) > 1e-15) {
        const xTh = xf.xThPhase[p]!;
        for (let j = 0; j < nPhaseNodes; j++) {
          v3Step[j] = v3Step[j]! - xTh[j]! * iCorr;
        }
      }
      const fluxPrev = p === 0 ? xf.fluxA : p === 1 ? xf.fluxB : xf.fluxC;
      const vPrev = p === 0 ? xf.vPrevA : p === 1 ? xf.vPrevB : xf.vPrevC;
      const mPrev = p === 0 ? xf.mA : p === 1 ? xf.mB : xf.mC;
      const hPrev = p === 0 ? xf.hPrevA : p === 1 ? xf.hPrevB : xf.hPrevC;
      const fluxNext = fluxPrev + 0.5 * timeStepSec * (vPrev + vPort);
      const evalFinal = evaluateSatCorePhase(xf, fluxPrev, fluxNext, mPrev, hPrev);
      if (p === 0) {
        xf.fluxA = fluxNext;
        xf.vPrevA = vPort;
        xf.iMagA = evalFinal.iMag;
        xf.mA = evalFinal.mNext;
        xf.hPrevA = evalFinal.hNext;
      } else if (p === 1) {
        xf.fluxB = fluxNext;
        xf.vPrevB = vPort;
        xf.iMagB = evalFinal.iMag;
        xf.mB = evalFinal.mNext;
        xf.hPrevB = evalFinal.hNext;
      } else {
        xf.fluxC = fluxNext;
        xf.vPrevC = vPort;
        xf.iMagC = evalFinal.iMag;
        xf.mC = evalFinal.mNext;
        xf.hPrevC = evalFinal.hNext;
      }
    }
  }
  return iterations;
}

/**
 * Updates saturable transformer flux linkages and nonlinear magnetizing currents
 * (piecewise-linear saturation curve or Jiles-Atherton ferromagnetic hysteresis core).
 */
export function stepSaturableTransformers(
  satXfmrStates: readonly SatXfmrRuntimeState[],
  vaStep: Float64Array,
  vbStep: Float64Array,
  vcStep: Float64Array,
  timeStepSec: number,
): void {
  for (const xf of satXfmrStates) {
    const vaBus = vaStep[xf.primIdx] ?? 0;
    const vbBus = vbStep[xf.primIdx] ?? 0;
    const vcBus = vcStep[xf.primIdx] ?? 0;
    const va = xf.isDeltaPrimary ? vaBus - vbBus : vaBus;
    const vb = xf.isDeltaPrimary ? vbBus - vcBus : vbBus;
    const vc = xf.isDeltaPrimary ? vcBus - vaBus : vcBus;
    const fluxPrevA = xf.fluxA;
    const fluxPrevB = xf.fluxB;
    const fluxPrevC = xf.fluxC;
    xf.fluxA += 0.5 * (va + xf.vPrevA) * timeStepSec;
    xf.fluxB += 0.5 * (vb + xf.vPrevB) * timeStepSec;
    xf.fluxC += 0.5 * (vc + xf.vPrevC) * timeStepSec;
    xf.vPrevA = va;
    xf.vPrevB = vb;
    xf.vPrevC = vc;

    const rA = evaluateSatCorePhase(xf, fluxPrevA, xf.fluxA, xf.mA, xf.hPrevA);
    xf.iMagA = rA.iMag;
    xf.mA = rA.mNext;
    xf.hPrevA = rA.hNext;
    const rB = evaluateSatCorePhase(xf, fluxPrevB, xf.fluxB, xf.mB, xf.hPrevB);
    xf.iMagB = rB.iMag;
    xf.mB = rB.mNext;
    xf.hPrevB = rB.hNext;
    const rC = evaluateSatCorePhase(xf, fluxPrevC, xf.fluxC, xf.mC, xf.hPrevC);
    xf.iMagC = rC.iMag;
    xf.mC = rC.mNext;
    xf.hPrevC = rC.hNext;
  }
}
