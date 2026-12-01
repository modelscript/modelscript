// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../../arena";
import { UnmanagedFloat64Array } from "../../core/array";
import { EmtSolverState } from "./emt_state";

/** Adds a 3-phase power electronics converter bridge (`0`=VSC PWM, `1`=LCC 6-pulse, `2`=MMC Thévenin). */
export function emtAddConverterBridge(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  topology: u32,
  vBaseKvLL: f64,
  vdcKv: f64,
  freqHz: f64,
  carrierFreqHz: f64,
  phaseAngleRad: f64,
  alphaDeg: f64,
  modIndex: f64,
  numSubmodules: u32,
  cSubmoduleF: f64,
  lFilterOrArmH: f64,
  rFilterOrArmOhm: f64,
  dcCapacitanceF: f64,
  dcLoadConductanceS: f64,
  dcCurrentSourceAmp: f64,
  enableCcsc: bool
): i32 {
  if (s.nConverters >= s.maxConverters) return -1;
  let idx = s.nConverters++;

  let isMmc = topology == 2;
  let rF = isMmc ? 0.5 * rFilterOrArmOhm : rFilterOrArmOhm;
  let lF = Math.max(1e-5, isMmc ? 0.5 * lFilterOrArmH : lFilterOrArmH);
  let gFilter = s.dt / (2.0 * lF + rF * s.dt);
  let alphaFilter = (2.0 * lF - rF * s.dt) / (2.0 * lF + rF * s.dt);

  let vBasePeak = (vBaseKvLL > 0.01 ? vBaseKvLL : 230.0) * 1000.0;
  let vdcNomVolts = Math.max(100.0, (vdcKv > 0.1 ? vdcKv : 400.0) * 1000.0);
  let omegaSync = 2.0 * Math.PI * (freqHz > 1.0 ? freqHz : 60.0);
  let alphaRad = (alphaDeg * Math.PI) / 180.0;
  let nSm: u32 = numSubmodules >= 2 ? numSubmodules : 32;
  let vcAvg = vdcNomVolts / <f64>nSm;
  let mEff = modIndex > 0.01 ? modIndex : 0.9;
  let cSm = cSubmoduleF > 1e-4 ? cSubmoduleF : 1e-2;
  let lArm = lFilterOrArmH > 1e-4 ? lFilterOrArmH : 0.01;
  let rArm = rFilterOrArmOhm >= 0.0 ? rFilterOrArmOhm : 0.1;
  let cDc = dcCapacitanceF > 1e-6 ? dcCapacitanceF : 2000e-6;

  let vCapU = atomicChunkAlloc(3 * sizeof<f64>());
  let vCapL = atomicChunkAlloc(3 * sizeof<f64>());
  let iCirc = atomicChunkAlloc(3 * sizeof<f64>());
  let iHistF = atomicChunkAlloc(3 * sizeof<f64>());
  for (let p: i32 = 0; p < 3; p++) {
    let off = (p as usize) << 3;
    store<f64>(vCapU + off, vdcNomVolts);
    store<f64>(vCapL + off, vdcNomVolts);
    store<f64>(iCirc + off, 0.0);
    store<f64>(iHistF + off, 0.0);
  }

  let off4 = (idx as usize) << 2;
  let off8 = (idx as usize) << 3;
  let offP = (idx as usize) * sizeof<usize>();

  store<i32>(s.convNodeAPtr + off4, nodeA);
  store<i32>(s.convNodeBPtr + off4, nodeB);
  store<i32>(s.convNodeCPtr + off4, nodeC);
  store<u32>(s.convTopologyPtr + off4, topology);
  store<f64>(s.convVBasePeakPtr + off8, vBasePeak);
  store<f64>(s.convVdcVoltsPtr + off8, vdcNomVolts);
  store<f64>(s.convVdcNomVoltsPtr + off8, vdcNomVolts);
  store<f64>(s.convOmegaSyncPtr + off8, omegaSync);
  store<f64>(s.convGFilterPtr + off8, gFilter);
  store<f64>(s.convAlphaFilterPtr + off8, alphaFilter);
  store<f64>(s.convCarrierFreqPtr + off8, carrierFreqHz > 60.0 ? carrierFreqHz : 2500.0);
  store<f64>(s.convAlphaRadPtr + off8, alphaRad);
  store<f64>(s.convDeltaRadPtr + off8, phaseAngleRad);
  store<f64>(s.convModIndexPtr + off8, mEff);
  store<u32>(s.convNumSmPtr + off4, nSm);
  store<f64>(s.convCSmPtr + off8, cSm);
  store<f64>(s.convLArmPtr + off8, lArm);
  store<f64>(s.convRArmPtr + off8, rArm);
  store<f64>(s.convLCommPtr + off8, lF);
  store<f64>(s.convCDcPtr + off8, cDc);
  store<f64>(s.convGDcLoadPtr + off8, dcLoadConductanceS);
  store<f64>(s.convIDcExtPtr + off8, dcCurrentSourceAmp);
  store<u32>(s.convEnableCcscPtr + off4, enableCcsc ? 1 : 0);
  store<f64>(s.convVcAvgPtr + off8, vcAvg);
  store<f64>(s.convPllThetaPtr + off8, 0.0);
  store<f64>(s.convIDcAmpPtr + off8, 0.0);
  store<f64>(s.convPAcWattsPtr + off8, 0.0);
  store<f64>(s.convDutyAPtr + off8, 0.5);
  store<f64>(s.convOverlapRadPtr + off8, 0.0);
  store<u32>(s.convActiveSmUpperAPtr + off4, nSm / 2);
  store<f64>(s.convSmSpreadPctPtr + off8, 0.0);
  store<usize>(s.convVCapUpperPtrs + offP, vCapU);
  store<usize>(s.convVCapLowerPtrs + offP, vCapL);
  store<usize>(s.convICircPtrs + offP, iCirc);
  store<usize>(s.convIHistFilterPtrs + offP, iHistF);
  store<f64>(s.convIInjAPtr + off8, 0.0);
  store<f64>(s.convIInjBPtr + off8, 0.0);
  store<f64>(s.convIInjCPtr + off8, 0.0);
  store<f64>(s.convITermAPtr + off8, 0.0);
  store<f64>(s.convITermBPtr + off8, 0.0);
  store<f64>(s.convITermCPtr + off8, 0.0);

  return idx as i32;
}

/** Sub-step interpolated 2-level Sine-Triangle PWM switching function in `[-1, +1]`. */
export function emtEvalSubStepPwm(modRef: f64, t: f64, dt: f64, carrierFreqHz: f64): f64 {
  let clampedRef = Math.max(-1.15, Math.min(1.15, modRef));
  let tCarrier = 1.0 / Math.max(100.0, carrierFreqHz);
  let subDt = dt * 0.25;
  let dutySum: f64 = 0.0;
  for (let k: i32 = 0; k < 4; k++) {
    let tk = t + (<f64>k + 0.5) * subDt;
    let phaseInPeriod = (tk % tCarrier) / tCarrier;
    let vCarrier = phaseInPeriod < 0.5 ? -1.0 + 4.0 * phaseInPeriod : 3.0 - 4.0 * phaseInPeriod;
    let diff = clampedRef - vCarrier;
    let smoothSwitch = Math.max(-1.0, Math.min(1.0, diff * 8.0));
    dutySum += smoothSwitch;
  }
  return dutySum * 0.25;
}

/** Sub-step Nearest-Level Modulation (NLM) arm insertion counts into `s.tmpNlmUpper` / `s.tmpNlmLower`. */
export function emtEvalSubStepNlm(
  s: EmtSolverState,
  ma: f64,
  omega0: f64,
  delta: f64,
  phShift: f64,
  ccscTrim: f64,
  t: f64,
  dt: f64,
  numSubmodules: f64
): void {
  let subDt = dt * 0.25;
  let sumU: f64 = 0.0;
  let sumL: f64 = 0.0;
  for (let k: i32 = 0; k < 4; k++) {
    let tk = t + (<f64>k + 0.5) * subDt;
    let mInst = Math.max(-1.0, Math.min(1.0, ma * Math.sin(omega0 * tk + delta - phShift)));
    let uNorm = Math.max(0.0, Math.min(1.0, 0.5 * (1.0 - mInst) - ccscTrim));
    let lNorm = Math.max(0.0, Math.min(1.0, 0.5 * (1.0 + mInst) - ccscTrim));
    sumU += Math.round(numSubmodules * uNorm);
    sumL += Math.round(numSubmodules * lNorm);
  }
  s.tmpNlmUpper = sumU * 0.25;
  s.tmpNlmLower = sumL * 0.25;
}

/** Injects power electronics converter bridge Norton currents into `bVec`. */
export function emtInjectConverterNortonCurrents(s: EmtSolverState, n: u32): void {
  for (let c: u32 = 0; c < s.nConverters; c++) {
    let nodeA = load<i32>(s.convNodeAPtr + (((c as usize)) << 2));
    let nodeB = load<i32>(s.convNodeBPtr + (((c as usize)) << 2));
    let nodeC = load<i32>(s.convNodeCPtr + (((c as usize)) << 2));
    let iInjA = load<f64>(s.convIInjAPtr + (((c as usize)) << 3));
    let iInjB = load<f64>(s.convIInjBPtr + (((c as usize)) << 3));
    let iInjC = load<f64>(s.convIInjCPtr + (((c as usize)) << 3));

    if (nodeA >= 0 && (nodeA as u32) < n) {
      let p = s.bVecPtr + (((nodeA as usize)) << 3);
      store<f64>(p, load<f64>(p) + iInjA);
    }
    if (nodeB >= 0 && (nodeB as u32) < n) {
      let p = s.bVecPtr + (((nodeB as usize)) << 3);
      store<f64>(p, load<f64>(p) + iInjB);
    }
    if (nodeC >= 0 && (nodeC as u32) < n) {
      let p = s.bVecPtr + (((nodeC as usize)) << 3);
      store<f64>(p, load<f64>(p) + iInjC);
    }
  }
}

/** Advances power electronics converter bridges (`0`=VSC PWM, `1`=LCC 6-pulse, `2`=MMC Thévenin). */
export function emtUpdateConverters(
  s: EmtSolverState,
  n: u32,
  t: f64,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let c: u32 = 0; c < s.nConverters; c++) {
    let off4 = (c as usize) << 2;
    let off8 = (c as usize) << 3;
    let offP = (c as usize) * sizeof<usize>();

    let nodeA = load<i32>(s.convNodeAPtr + off4);
    let nodeB = load<i32>(s.convNodeBPtr + off4);
    let nodeC = load<i32>(s.convNodeCPtr + off4);
    let nPh: i32 = (nodeB >= 0 && nodeC >= 0) ? 3 : 1;

    let topology = load<u32>(s.convTopologyPtr + off4);
    let vBasePeak = load<f64>(s.convVBasePeakPtr + off8);
    let vdcVolts = load<f64>(s.convVdcVoltsPtr + off8);
    let vdcNomVolts = load<f64>(s.convVdcNomVoltsPtr + off8);
    let omegaSync = load<f64>(s.convOmegaSyncPtr + off8);
    let gFilter = load<f64>(s.convGFilterPtr + off8);
    let alphaFilter = load<f64>(s.convAlphaFilterPtr + off8);
    let fc = load<f64>(s.convCarrierFreqPtr + off8);
    let alphaRad = load<f64>(s.convAlphaRadPtr + off8);
    let deltaRad = load<f64>(s.convDeltaRadPtr + off8);
    let modIndex = load<f64>(s.convModIndexPtr + off8);
    let nSm = load<u32>(s.convNumSmPtr + off4);
    let cSm = load<f64>(s.convCSmPtr + off8);
    let lArm = load<f64>(s.convLArmPtr + off8);
    let rArm = load<f64>(s.convRArmPtr + off8);
    let lComm = load<f64>(s.convLCommPtr + off8);
    let cDc = load<f64>(s.convCDcPtr + off8);
    let gDcLoad = load<f64>(s.convGDcLoadPtr + off8);
    let iDcExt = load<f64>(s.convIDcExtPtr + off8);
    let enableCcsc = load<u32>(s.convEnableCcscPtr + off4) != 0;

    let vCapU = load<usize>(s.convVCapUpperPtrs + offP);
    let vCapL = load<usize>(s.convVCapLowerPtrs + offP);
    let iCircPtr = load<usize>(s.convICircPtrs + offP);
    let iHistFPtr = load<usize>(s.convIHistFilterPtrs + offP);

    let tNext = t + dt;
    let pAcTotal: f64 = 0.0;

    if (topology == 2) {
      let nLevels = <f64>nSm;
      let minArmSum: f64 = 1e30;
      let maxArmSum: f64 = -1e30;

      for (let p: i32 = 0; p < nPh; p++) {
        let phOff = (p as usize) << 3;
        let phShift = (<f64>p * 2.0 * Math.PI) / 3.0;
        let nodeP = p == 0 ? nodeA : (p == 1 ? nodeB : nodeC);
        let vGrid: f64 = (nodeP >= 0 && (<u32>nodeP) < n) ? vVec[nodeP] : 0.0;

        let vCuSum = load<f64>(vCapU + phOff);
        let vClSum = load<f64>(vCapL + phOff);
        let iCircPrev = load<f64>(iCircPtr + phOff);
        let iHistF = load<f64>(iHistFPtr + phOff);

        let vSumErr = 0.5 * (vCuSum + vClSum) - vdcVolts;
        let ccscTrim: f64 = enableCcsc
          ? Math.max(-0.08, Math.min(0.08, 0.0005 * iCircPrev + (0.15 * vSumErr) / Math.max(1e3, vdcVolts)))
          : 0.0;

        emtEvalSubStepNlm(s, modIndex, omegaSync, deltaRad, phShift, ccscTrim, t, dt, nLevels);
        let nUpper = s.tmpNlmUpper;
        let nLower = s.tmpNlmLower;

        if (p == 0) {
          store<u32>(s.convActiveSmUpperAPtr + off4, <u32>Math.round(nUpper));
          store<f64>(s.convDutyAPtr + off8, Math.max(0.0, Math.min(1.0, nLower / nLevels)));
        }

        let vUpper = (nUpper / nLevels) * vCuSum;
        let vLower = (nLower / nLevels) * vClSum;
        let vConvPole = 0.5 * (vLower - vUpper);

        let vDiff = vConvPole - vGrid;
        let iPhase = gFilter * vDiff + iHistF;
        let nextIHist = alphaFilter * iPhase + gFilter * vDiff;
        store<f64>(iHistFPtr + phOff, nextIHist);
        pAcTotal += vConvPole * iPhase;

        if (p == 0) store<f64>(s.convITermAPtr + off8, iPhase);
        else if (p == 1) store<f64>(s.convITermBPtr + off8, iPhase);
        else store<f64>(s.convITermCPtr + off8, iPhase);

        let vCm = 0.5 * (vdcVolts - (vUpper + vLower));
        let rEffArm = rArm + (enableCcsc ? 2.5 : 0.0);
        let iCirc = ((lArm - 0.5 * rEffArm * dt) * iCircPrev + dt * vCm) / (lArm + 0.5 * rEffArm * dt);
        store<f64>(iCircPtr + phOff, iCirc);

        let iDcLeg = (vConvPole * iPhase) / Math.max(100.0, vdcVolts);
        let iUpper = iDcLeg + iCirc + 0.5 * iPhase;
        let iLower = iDcLeg + iCirc - 0.5 * iPhase;
        let uFrac = nUpper / nLevels;
        let lFrac = nLower / nLevels;

        let balU: f64 = enableCcsc ? 0.05 * (vdcVolts - vCuSum) : 0.0;
        let balL: f64 = enableCcsc ? 0.05 * (vdcVolts - vClSum) : 0.0;
        let nextCu = Math.max(50.0, vCuSum + ((uFrac * iUpper) / cSm) * dt + balU);
        let nextCl = Math.max(50.0, vClSum + ((lFrac * iLower) / cSm) * dt + balL);
        store<f64>(vCapU + phOff, nextCu);
        store<f64>(vCapL + phOff, nextCl);

        if (nextCu < minArmSum) minArmSum = nextCu;
        if (nextCu > maxArmSum) maxArmSum = nextCu;
        if (nextCl < minArmSum) minArmSum = nextCl;
        if (nextCl > maxArmSum) maxArmSum = nextCl;

        emtEvalSubStepNlm(s, modIndex, omegaSync, deltaRad, phShift, ccscTrim, tNext, dt, nLevels);
        let vConvNext = 0.5 * ((s.tmpNlmLower / nLevels) * nextCl - (s.tmpNlmUpper / nLevels) * nextCu);
        let iInjNext = gFilter * vConvNext + nextIHist;
        if (p == 0) store<f64>(s.convIInjAPtr + off8, iInjNext);
        else if (p == 1) store<f64>(s.convIInjBPtr + off8, iInjNext);
        else store<f64>(s.convIInjCPtr + off8, iInjNext);
      }

      store<f64>(s.convPAcWattsPtr + off8, pAcTotal);
      let iDcFromAc = -pAcTotal / Math.max(100.0, vdcVolts);
      let iDcLoad = gDcLoad * (vdcVolts - vdcNomVolts);
      let iDcAmp = iDcExt + iDcFromAc - iDcLoad;
      let nextVdc = Math.max(50.0, vdcVolts + (iDcAmp / cDc) * dt);
      store<f64>(s.convIDcAmpPtr + off8, iDcAmp);
      store<f64>(s.convVdcVoltsPtr + off8, nextVdc);
      store<f64>(s.convVcAvgPtr + off8, nextVdc / nLevels);
      let spreadPct: f64 = maxArmSum >= minArmSum ? ((maxArmSum - minArmSum) / Math.max(100.0, nextVdc)) * 100.0 : 0.0;
      store<f64>(s.convSmSpreadPctPtr + off8, spreadPct);
    } else if (topology == 1) {
      let vLlRms = nPh == 3 ? (vBasePeak * Math.sqrt(3.0)) / Math.SQRT2 : vBasePeak / Math.SQRT2;
      let ripple6 = 1.0 + 0.057 * Math.cos(6.0 * omegaSync * t - 6.0 * alphaRad);
      let vDcIdeal = ((3.0 * Math.SQRT2) / Math.PI) * vLlRms * Math.cos(alphaRad) * ripple6;
      let rCommEq = (3.0 * omegaSync * lComm) / Math.PI;

      let iDc = Math.max(200.0, (vDcIdeal - vdcVolts * 0.5) / Math.max(0.01, rCommEq) + iDcExt);
      store<f64>(s.convIDcAmpPtr + off8, iDc);
      let cosAlphaPlusMu = Math.max(
        -0.99,
        Math.min(0.99, Math.cos(alphaRad) - (Math.SQRT2 * omegaSync * lComm * iDc) / Math.max(1e3, vLlRms))
      );
      store<f64>(s.convOverlapRadPtr + off8, Math.max(0.0, Math.acos(cosAlphaPlusMu) - alphaRad));

      let iDcLoad = gDcLoad * vdcVolts;
      let nextVdc = Math.max(0.0, vdcVolts + ((iDc - iDcLoad) / cDc) * dt);
      store<f64>(s.convVdcVoltsPtr + off8, nextVdc);
      store<f64>(s.convPAcWattsPtr + off8, nextVdc * iDc);

      let iFundPeak = ((2.0 * Math.sqrt(3.0)) / Math.PI) * iDc;
      for (let p: i32 = 0; p < nPh; p++) {
        let phShift = (<f64>p * 2.0 * Math.PI) / 3.0;
        let nodeP = p == 0 ? nodeA : (p == 1 ? nodeB : nodeC);
        let vGrid: f64 = (nodeP >= 0 && (<u32>nodeP) < n) ? vVec[nodeP] : 0.0;
        let theta = omegaSync * tNext - alphaRad - phShift;
        let iAcRect = -iFundPeak * (Math.sin(theta) - 0.2 * Math.sin(5.0 * theta) - 0.14 * Math.sin(7.0 * theta));
        let iInj = iAcRect + gFilter * vGrid;
        if (p == 0) {
          store<f64>(s.convITermAPtr + off8, iAcRect);
          store<f64>(s.convIInjAPtr + off8, iInj);
        } else if (p == 1) {
          store<f64>(s.convITermBPtr + off8, iAcRect);
          store<f64>(s.convIInjBPtr + off8, iInj);
        } else {
          store<f64>(s.convITermCPtr + off8, iAcRect);
          store<f64>(s.convIInjCPtr + off8, iInj);
        }
      }
    } else {
      for (let p: i32 = 0; p < nPh; p++) {
        let phOff = (p as usize) << 3;
        let phShift = (<f64>p * 2.0 * Math.PI) / 3.0;
        let nodeP = p == 0 ? nodeA : (p == 1 ? nodeB : nodeC);
        let vGrid: f64 = (nodeP >= 0 && (<u32>nodeP) < n) ? vVec[nodeP] : 0.0;

        let mRef = modIndex * Math.sin(omegaSync * t + deltaRad - phShift);
        let swDuty = emtEvalSubStepPwm(mRef, t, dt, fc);
        if (p == 0) {
          store<f64>(s.convDutyAPtr + off8, Math.max(0.0, Math.min(1.0, 0.5 * (1.0 + swDuty))));
        }
        let vConvPole = 0.5 * vdcVolts * swDuty;
        let vDiff = vConvPole - vGrid;
        let iHistF = load<f64>(iHistFPtr + phOff);
        let iPhase = gFilter * vDiff + iHistF;
        let nextIHist = alphaFilter * iPhase + gFilter * vDiff;
        store<f64>(iHistFPtr + phOff, nextIHist);
        pAcTotal += vConvPole * iPhase;

        let mRefNext = modIndex * Math.sin(omegaSync * tNext + deltaRad - phShift);
        let swDutyNext = emtEvalSubStepPwm(mRefNext, tNext, dt, fc);
        let vConvNext = 0.5 * vdcVolts * swDutyNext;
        let iInjNext = gFilter * vConvNext + nextIHist;

        if (p == 0) {
          store<f64>(s.convITermAPtr + off8, iPhase);
          store<f64>(s.convIInjAPtr + off8, iInjNext);
        } else if (p == 1) {
          store<f64>(s.convITermBPtr + off8, iPhase);
          store<f64>(s.convIInjBPtr + off8, iInjNext);
        } else {
          store<f64>(s.convITermCPtr + off8, iPhase);
          store<f64>(s.convIInjCPtr + off8, iInjNext);
        }
      }

      store<f64>(s.convPAcWattsPtr + off8, pAcTotal);
      let iDcFromAc = -pAcTotal / Math.max(100.0, vdcVolts);
      let iDcLoad = gDcLoad * (vdcVolts - vdcNomVolts);
      let iDcAmp = iDcExt + iDcFromAc - iDcLoad;
      let nextVdc = Math.max(50.0, vdcVolts + (iDcAmp / cDc) * dt);
      store<f64>(s.convIDcAmpPtr + off8, iDcAmp);
      store<f64>(s.convVdcVoltsPtr + off8, nextVdc);
    }
  }
}
