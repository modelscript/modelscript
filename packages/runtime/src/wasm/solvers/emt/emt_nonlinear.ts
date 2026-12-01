// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedFloat64Array } from "../../core/array";
import { luSolve } from "../matrix";
import { EmtSolverState } from "./emt_state";

/** Adds a two-slope piecewise-linear saturable magnetizing core at `node`. */
export function emtAddSaturableCore(
  s: EmtSolverState,
  node: i32,
  lUnsatH: f64,
  lSatH: f64,
  kneeFluxWb: f64,
  remanentFluxWb: f64
): i32 {
  if (s.nSatCores >= s.maxSatCores) return -1;
  let idx = s.nSatCores++;

  let gInit = s.dt / (2.0 * lUnsatH);

  store<i32>(s.satNodePtr + (((idx as usize)) << 2), node);
  store<f64>(s.satLUnsatPtr + (((idx as usize)) << 3), lUnsatH);
  store<f64>(s.satLSatPtr + (((idx as usize)) << 3), lSatH);
  store<f64>(s.satKneeFluxPtr + (((idx as usize)) << 3), kneeFluxWb);
  store<f64>(s.satFluxPtr + (((idx as usize)) << 3), remanentFluxWb);
  store<f64>(s.satVPrevPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.satGCurrentPtr + (((idx as usize)) << 3), gInit);
  store<f64>(s.satIHistPtr + (((idx as usize)) << 3), 0.0);

  return idx as i32;
}

/** Adds a nonlinear metal-oxide varistor (MOV) surge arrester between `fromNode` and `toNode`. */
export function emtAddSurgeArrester(
  s: EmtSolverState,
  fromNode: i32,
  toNode: i32,
  vRefVolts: f64
): i32 {
  if (s.nArresters >= s.maxArresters) return -1;
  let idx = s.nArresters++;

  let vRef = vRefVolts > 100.0 ? vRefVolts : 100.0;
  let gInit = 1e-3 / (0.85 * vRef);

  store<i32>(s.arrFromPtr + (((idx as usize)) << 2), fromNode);
  store<i32>(s.arrToPtr + (((idx as usize)) << 2), toNode);
  store<f64>(s.arrVRefPtr + (((idx as usize)) << 3), vRef);
  store<f64>(s.arrGCurrentPtr + (((idx as usize)) << 3), gInit);
  store<f64>(s.arrIHistPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.arrCurrentPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.arrEnergyJPtr + (((idx as usize)) << 3), 0.0);
  store<u32>(s.arrUsePowerLawPtr + (((idx as usize)) << 2), 0);
  store<f64>(s.arrIRefAmpPtr + (((idx as usize)) << 3), 500.0);
  store<f64>(s.arrAlphaLeakPtr + (((idx as usize)) << 3), 5.0);
  store<f64>(s.arrAlphaClampPtr + (((idx as usize)) << 3), 26.0);
  store<f64>(s.arrAlphaUpturnPtr + (((idx as usize)) << 3), 40.0);
  store<f64>(s.arrGLeakagePtr + (((idx as usize)) << 3), 1e-6);

  return idx as i32;
}

/** Configures surge arrester `arrIdx` to use the continuous 3-segment power-law V-I curve. */
export function emtSetArresterPowerLaw(
  s: EmtSolverState,
  arrIdx: u32,
  iRefAmp: f64,
  alphaLeakage: f64,
  alphaClamping: f64,
  alphaUpturn: f64
): void {
  if (arrIdx >= s.nArresters) return;
  let off4 = (arrIdx as usize) << 2;
  let off8 = (arrIdx as usize) << 3;
  store<u32>(s.arrUsePowerLawPtr + off4, 1);
  store<f64>(s.arrIRefAmpPtr + off8, iRefAmp > 1.0 ? iRefAmp : 1.0);
  store<f64>(s.arrAlphaLeakPtr + off8, alphaLeakage);
  store<f64>(s.arrAlphaClampPtr + off8, alphaClamping);
  store<f64>(s.arrAlphaUpturnPtr + off8, alphaUpturn);
  store<f64>(s.arrGLeakagePtr + off8, 1e-6);
  store<f64>(s.arrGCurrentPtr + off8, 1e-6);
}

/** Seeds initial saturable core flux linkage and previous primary voltage at $t = 0^-$. */
export function emtSetSatCoreState(s: EmtSolverState, scIdx: u32, fluxWb: f64, vPrev: f64): void {
  if (scIdx >= s.nSatCores) return;
  let off8 = (scIdx as usize) << 3;
  store<f64>(s.satFluxPtr + off8, fluxWb);
  store<f64>(s.satVPrevPtr + off8, vPrev);
}

/**
 * Evaluates MOV arrester V-I curve (6-segment IEEE C62.22 or 3-segment power law).
 * Writes `iCurve` into `s.tmpArrI` and incremental conductance into `s.tmpArrG`.
 */
export function emtEvalArresterCurve(s: EmtSolverState, arr: u32, vBranch: f64): void {
  let off4 = (arr as usize) << 2;
  let off8 = (arr as usize) << 3;
  let absV = Math.abs(vBranch);
  let sign: f64 = vBranch >= 0.0 ? 1.0 : -1.0;
  let vRef = load<f64>(s.arrVRefPtr + off8);

  if (load<u32>(s.arrUsePowerLawPtr + off4) != 0) {
    let gLeak = load<f64>(s.arrGLeakagePtr + off8);
    let vRatio = absV / vRef;
    if (vRatio < 0.5) {
      s.tmpArrI = gLeak * vBranch;
      s.tmpArrG = gLeak;
      return;
    }
    let iRef = load<f64>(s.arrIRefAmpPtr + off8);
    let aLeak = load<f64>(s.arrAlphaLeakPtr + off8);
    let aClamp = load<f64>(s.arrAlphaClampPtr + off8);
    let aUpturn = load<f64>(s.arrAlphaUpturnPtr + off8);
    let alpha = aClamp;
    let scale = iRef;
    if (vRatio < 0.85) {
      alpha = aLeak;
      scale = iRef * Math.pow(0.85, aClamp - aLeak);
    } else if (vRatio > 1.15) {
      alpha = aUpturn;
      scale = iRef * Math.pow(1.15, aClamp - aUpturn);
    }
    let safeRatio = Math.min(1.6, vRatio);
    let absI = scale * Math.pow(safeRatio, alpha) + gLeak * absV;
    s.tmpArrI = sign * absI;
    s.tmpArrG = Math.max(gLeak, (alpha * scale * Math.pow(safeRatio, alpha - 1.0)) / vRef + gLeak);
    return;
  }

  let pu = absV / vRef;
  let pu0: f64 = 0.0;
  let pu1: f64 = 0.85;
  let i0: f64 = 0.0;
  let i1: f64 = 1e-3;
  if (pu > 1.42) {
    pu0 = 1.42; pu1 = 1.65; i0 = 10000.0; i1 = 40000.0;
  } else if (pu > 1.28) {
    pu0 = 1.28; pu1 = 1.42; i0 = 1000.0; i1 = 10000.0;
  } else if (pu > 1.15) {
    pu0 = 1.15; pu1 = 1.28; i0 = 100.0; i1 = 1000.0;
  } else if (pu > 1.00) {
    pu0 = 1.00; pu1 = 1.15; i0 = 1.0; i1 = 100.0;
  } else if (pu > 0.85) {
    pu0 = 0.85; pu1 = 1.00; i0 = 1e-3; i1 = 1.0;
  }
  let gSeg = (i1 - i0) / ((pu1 - pu0) * vRef);
  s.tmpArrI = sign * (i0 + (absV - pu0 * vRef) * gSeg);
  s.tmpArrG = gSeg;
}

/** Subtracts saturable core and MOV surge arrester history currents from `bVec`. */
export function emtSubtractNonlinearHistory(s: EmtSolverState, n: u32): void {
  for (let sc: u32 = 0; sc < s.nSatCores; sc++) {
    let node = load<i32>(s.satNodePtr + (((sc as usize)) << 2));
    let iHist = load<f64>(s.satIHistPtr + (((sc as usize)) << 3));
    if (node >= 0 && (node as u32) < n) {
      let p = s.bVecPtr + (((node as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHist);
    }
  }

  for (let arr: u32 = 0; arr < s.nArresters; arr++) {
    let fromNode = load<i32>(s.arrFromPtr + (((arr as usize)) << 2));
    let toNode = load<i32>(s.arrToPtr + (((arr as usize)) << 2));
    let iHist = load<f64>(s.arrIHistPtr + (((arr as usize)) << 3));
    if (fromNode >= 0 && (fromNode as u32) < n) {
      let p = s.bVecPtr + (((fromNode as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHist);
    }
    if (toNode >= 0 && (toNode as u32) < n) {
      let p = s.bVecPtr + (((toNode as usize)) << 3);
      store<f64>(p, load<f64>(p) + iHist);
    }
  }
}

/** Runs within-step iterative Newton-Raphson compensation for saturable cores and MOV arresters. */
export function emtRunNonlinearNewton(
  s: EmtSolverState,
  n: u32,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  if (s.maxNonlinearIterations <= 1 || (s.nSatCores == 0 && s.nArresters == 0)) return;

  for (let iter: u32 = 1; iter < s.maxNonlinearIterations; iter++) {
    let nlChanged: bool = false;

    for (let i: u32 = 0; i < n; i++) {
      let offset = (i as usize) << 3;
      store<f64>(s.bVecPtr + offset, load<f64>(s.bBaseVecPtr + offset));
    }

    for (let sc: u32 = 0; sc < s.nSatCores; sc++) {
      let node = load<i32>(s.satNodePtr + (((sc as usize)) << 2));
      if (node >= 0 && (node as u32) < n) {
        let vNode = vVec[node];
        let vPrev = load<f64>(s.satVPrevPtr + (((sc as usize)) << 3));
        let fluxCand = load<f64>(s.satFluxPtr + (((sc as usize)) << 3)) + 0.5 * dt * (vNode + vPrev);
        let lUnsat = load<f64>(s.satLUnsatPtr + (((sc as usize)) << 3));
        let lSat = load<f64>(s.satLSatPtr + (((sc as usize)) << 3));
        let kneeFlux = load<f64>(s.satKneeFluxPtr + (((sc as usize)) << 3));
        let prevG = load<f64>(s.satGCurrentPtr + (((sc as usize)) << 3));

        let absFlux = Math.abs(fluxCand);
        let sign: f64 = fluxCand >= 0.0 ? 1.0 : -1.0;
        let iMag: f64 = 0.0;
        let lInc: f64 = lUnsat;
        if (absFlux <= kneeFlux) {
          iMag = fluxCand / lUnsat;
          lInc = lUnsat;
        } else {
          iMag = sign * (kneeFlux / lUnsat + (absFlux - kneeFlux) / lSat);
          lInc = lSat;
        }
        let newG = dt / (2.0 * lInc);
        if (Math.abs(newG - prevG) > 1e-12) {
          s.stampShunt(node, newG - prevG);
          store<f64>(s.satGCurrentPtr + (((sc as usize)) << 3), newG);
          nlChanged = true;
        }
        let iEq = iMag - newG * vNode;
        let p = s.bVecPtr + (((node as usize)) << 3);
        store<f64>(p, load<f64>(p) - iEq);
      }
    }

    for (let arr: u32 = 0; arr < s.nArresters; arr++) {
      let fromNode = load<i32>(s.arrFromPtr + (((arr as usize)) << 2));
      let toNode = load<i32>(s.arrToPtr + (((arr as usize)) << 2));
      let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
      let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;
      let vBranch = vFrom - vTo;
      let prevG = load<f64>(s.arrGCurrentPtr + (((arr as usize)) << 3));

      emtEvalArresterCurve(s, arr, vBranch);
      let iCurve = s.tmpArrI;
      let gSeg = s.tmpArrG;
      let iIntercept = iCurve - gSeg * vBranch;

      if (Math.abs(gSeg - prevG) > 1e-12) {
        s.stampConductance(fromNode, toNode, gSeg - prevG);
        store<f64>(s.arrGCurrentPtr + (((arr as usize)) << 3), gSeg);
        nlChanged = true;
      }
      if (fromNode >= 0 && (fromNode as u32) < n) {
        let p = s.bVecPtr + (((fromNode as usize)) << 3);
        store<f64>(p, load<f64>(p) - iIntercept);
      }
      if (toNode >= 0 && (toNode as u32) < n) {
        let p = s.bVecPtr + (((toNode as usize)) << 3);
        store<f64>(p, load<f64>(p) + iIntercept);
      }
    }

    if (nlChanged) {
      s.factorizeCurrentG();
    }

    luSolve(
      s.luFactoredPtr as u32,
      s.luPivPtr as u32,
      s.luScalePtr as u32,
      s.bVecPtr as u32,
      s.luScratchPtr as u32,
      n
    );
    s.totalNonlinearIterations++;

    let maxDiff: f64 = 0.0;
    for (let i: u32 = 0; i < n; i++) {
      let offset = (i as usize) << 3;
      let vNew = load<f64>(s.bVecPtr + offset);
      let vOld = load<f64>(s.vVecPtr + offset);
      let diff = Math.abs(vNew - vOld);
      if (diff > maxDiff) maxDiff = diff;
      store<f64>(s.vVecPtr + offset, vNew);
    }

    if (maxDiff <= s.nonlinearToleranceVolts && !nlChanged) {
      break;
    }
  }
}

/** Updates piecewise-linear saturable cores and MOV surge arresters after solving `vVec`. Returns true if `[G]` changed. */
export function emtUpdateNonlinearElements(
  s: EmtSolverState,
  n: u32,
  dt: f64,
  vVec: UnmanagedFloat64Array
): bool {
  let satChanged: bool = false;
  for (let sc: u32 = 0; sc < s.nSatCores; sc++) {
    let node = load<i32>(s.satNodePtr + (((sc as usize)) << 2));
    let vNode: f64 = (node >= 0 && (node as u32) < n) ? vVec[node] : 0.0;
    let vPrev = load<f64>(s.satVPrevPtr + (((sc as usize)) << 3));
    let flux = load<f64>(s.satFluxPtr + (((sc as usize)) << 3)) + 0.5 * dt * (vNode + vPrev);
    store<f64>(s.satFluxPtr + (((sc as usize)) << 3), flux);
    store<f64>(s.satVPrevPtr + (((sc as usize)) << 3), vNode);

    let lUnsat = load<f64>(s.satLUnsatPtr + (((sc as usize)) << 3));
    let lSat = load<f64>(s.satLSatPtr + (((sc as usize)) << 3));
    let kneeFlux = load<f64>(s.satKneeFluxPtr + (((sc as usize)) << 3));
    let prevG = load<f64>(s.satGCurrentPtr + (((sc as usize)) << 3));

    let absFlux = Math.abs(flux);
    let sign: f64 = flux >= 0.0 ? 1.0 : -1.0;
    let iMag: f64 = 0.0;
    let lInc: f64 = lUnsat;
    if (absFlux <= kneeFlux) {
      iMag = flux / lUnsat;
      lInc = lUnsat;
    } else {
      iMag = sign * (kneeFlux / lUnsat + (absFlux - kneeFlux) / lSat);
      lInc = lSat;
    }

    let newG = dt / (2.0 * lInc);
    store<f64>(s.satIHistPtr + (((sc as usize)) << 3), iMag + newG * vNode);
    if (Math.abs(newG - prevG) > 1e-12) {
      s.stampShunt(node, newG - prevG);
      store<f64>(s.satGCurrentPtr + (((sc as usize)) << 3), newG);
      satChanged = true;
    }
  }

  for (let arr: u32 = 0; arr < s.nArresters; arr++) {
    let off4 = (arr as usize) << 2;
    let off8 = (arr as usize) << 3;
    let fromNode = load<i32>(s.arrFromPtr + off4);
    let toNode = load<i32>(s.arrToPtr + off4);
    let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
    let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;
    let vBranch = vFrom - vTo;
    let prevG = load<f64>(s.arrGCurrentPtr + off8);

    emtEvalArresterCurve(s, arr, vBranch);
    let iCurve = s.tmpArrI;
    let gSeg = s.tmpArrG;
    let iIntercept = iCurve - gSeg * vBranch;

    let prevEnergy = load<f64>(s.arrEnergyJPtr + off8);
    store<f64>(s.arrEnergyJPtr + off8, prevEnergy + Math.abs(vBranch * iCurve) * dt);
    store<f64>(s.arrCurrentPtr + off8, iCurve);
    store<f64>(s.arrIHistPtr + off8, iIntercept);

    if (Math.abs(gSeg - prevG) > 1e-12) {
      s.stampConductance(fromNode, toNode, gSeg - prevG);
      store<f64>(s.arrGCurrentPtr + off8, gSeg);
      satChanged = true;
    }
  }
  return satChanged;
}
