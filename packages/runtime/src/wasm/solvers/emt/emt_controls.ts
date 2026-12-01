// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../../arena";
import { UnmanagedFloat64Array } from "../../core/array";
import { EmtSolverState } from "./emt_state";

/** Adds a CSMF continuous/discrete control block. */
export function emtAddControlBlock(
  s: EmtSolverState,
  kind: u32,
  in0: i32,
  in1: i32,
  p0: f64,
  p1: f64,
  p2: f64,
  minOut: f64,
  maxOut: f64
): i32 {
  if (s.nCtrlBlocks >= s.maxCtrlBlocks) return -1;
  let idx = s.nCtrlBlocks++;
  let initOut: f64 = kind == 0 ? p0 : 0.0;
  store<u32>(s.ctrlKindPtr + (((idx as usize)) << 2), kind);
  store<i32>(s.ctrlIn0Ptr + (((idx as usize)) << 2), in0);
  store<i32>(s.ctrlIn1Ptr + (((idx as usize)) << 2), in1);
  store<f64>(s.ctrlParam0Ptr + (((idx as usize)) << 3), p0);
  store<f64>(s.ctrlParam1Ptr + (((idx as usize)) << 3), p1);
  store<f64>(s.ctrlParam2Ptr + (((idx as usize)) << 3), p2);
  store<f64>(s.ctrlMinOutPtr + (((idx as usize)) << 3), minOut);
  store<f64>(s.ctrlMaxOutPtr + (((idx as usize)) << 3), maxOut);
  store<f64>(s.ctrlExtIn0Ptr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.ctrlExtIn1Ptr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.ctrlUPrevPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.ctrlYPrevPtr + (((idx as usize)) << 3), initOut);
  store<f64>(s.ctrlIntStatePtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.ctrlOutPtr + (((idx as usize)) << 3), initOut);
  store<u32>(s.ctrlSensorKindPtr + (((idx as usize)) << 2), 0);
  store<u32>(s.ctrlSensorModePtr + (((idx as usize)) << 2), 0);
  store<i32>(s.ctrlRmsWinLenPtr + (((idx as usize)) << 2), 0);
  store<i32>(s.ctrlRmsIdxPtr + (((idx as usize)) << 2), 0);
  store<i32>(s.ctrlRmsCountPtr + (((idx as usize)) << 2), 0);
  store<f64>(s.ctrlRmsSqSumPtr + (((idx as usize)) << 3), 0.0);
  store<usize>(s.ctrlRmsBufPtrs + ((idx as usize) * sizeof<usize>()), 0);
  store<u32>(s.ctrlActTypePtr + (((idx as usize)) << 2), 0);
  store<i32>(s.ctrlActTargetPtr + (((idx as usize)) << 2), -1);
  return idx as i32;
}

/** Configures sensor mode (`0=instant, 1=peak, 2=rms`) and target kind on CSMF sensor block `blockIdx`. */
export function emtConfigControlSensor(
  s: EmtSolverState,
  blockIdx: u32,
  sensorKind: u32,
  sensorMode: u32,
  rmsWinLen: i32
): void {
  if (blockIdx >= s.nCtrlBlocks) return;
  let off4 = (blockIdx as usize) << 2;
  let off8 = (blockIdx as usize) << 3;
  let offP = (blockIdx as usize) * sizeof<usize>();
  store<u32>(s.ctrlSensorKindPtr + off4, sensorKind);
  store<u32>(s.ctrlSensorModePtr + off4, sensorMode);
  if (sensorMode == 2 && rmsWinLen > 1) {
    let bufPtr = atomicChunkAlloc((rmsWinLen as u32) * sizeof<f64>());
    for (let k: i32 = 0; k < rmsWinLen; k++) {
      store<f64>(bufPtr + (((k as usize)) << 3), 0.0);
    }
    store<i32>(s.ctrlRmsWinLenPtr + off4, rmsWinLen);
    store<i32>(s.ctrlRmsIdxPtr + off4, 0);
    store<i32>(s.ctrlRmsCountPtr + off4, 0);
    store<f64>(s.ctrlRmsSqSumPtr + off8, 0.0);
    store<usize>(s.ctrlRmsBufPtrs + offP, bufPtr);
  }
}

/** Binds an actuator (`1=breaker_trip`, `2=breaker_status`, `3=source_v_kv`) to CSMF block `blockIdx`. */
export function emtBindControlActuator(
  s: EmtSolverState,
  blockIdx: u32,
  actType: u32,
  targetIdx: i32
): void {
  if (blockIdx >= s.nCtrlBlocks) return;
  store<u32>(s.ctrlActTypePtr + (((blockIdx as usize)) << 2), actType);
  store<i32>(s.ctrlActTargetPtr + (((blockIdx as usize)) << 2), targetIdx);
}

/** Sets external scalar inputs `(u0, u1)` on CSMF control block `blockIdx`. */
export function emtSetControlInput(s: EmtSolverState, blockIdx: u32, u0: f64, u1: f64): void {
  if (blockIdx >= s.nCtrlBlocks) return;
  store<f64>(s.ctrlExtIn0Ptr + (((blockIdx as usize)) << 3), u0);
  store<f64>(s.ctrlExtIn1Ptr + (((blockIdx as usize)) << 3), u1);
}

/** Returns the current output signal value of CSMF control block `blockIdx`. */
export function emtGetControlOutput(s: EmtSolverState, blockIdx: u32): f64 {
  if (blockIdx >= s.nCtrlBlocks) return 0.0;
  return load<f64>(s.ctrlOutPtr + (((blockIdx as usize)) << 3));
}

/** Adds a 3-phase Synchronous Reference Frame Phase-Locked Loop (SRF-PLL). */
export function emtAddPll(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  vBaseKvLL: f64,
  freqNomHz: f64,
  kp: f64,
  ki: f64
): i32 {
  if (s.nPlls >= s.maxPlls) return -1;
  let idx = s.nPlls++;
  let vBasePeak = Math.max(1.0, (vBaseKvLL * 1000.0 * Math.SQRT2) / Math.sqrt(3.0));
  let omegaNom = 2.0 * Math.PI * (freqNomHz > 0.0 ? freqNomHz : 60.0);
  store<i32>(s.pllNodeAPtr + (((idx as usize)) << 2), nodeA);
  store<i32>(s.pllNodeBPtr + (((idx as usize)) << 2), nodeB);
  store<i32>(s.pllNodeCPtr + (((idx as usize)) << 2), nodeC);
  store<f64>(s.pllVBasePeakPtr + (((idx as usize)) << 3), vBasePeak);
  store<f64>(s.pllOmegaNomPtr + (((idx as usize)) << 3), omegaNom);
  store<f64>(s.pllKpPtr + (((idx as usize)) << 3), kp > 0.0 ? kp : 50.0);
  store<f64>(s.pllKiPtr + (((idx as usize)) << 3), ki > 0.0 ? ki : 500.0);
  store<f64>(s.pllThetaRadPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.pllIntStatePtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.pllFreqHzPtr + (((idx as usize)) << 3), freqNomHz > 0.0 ? freqNomHz : 60.0);
  store<f64>(s.pllVdPuPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.pllVqPuPtr + (((idx as usize)) << 3), 1.0);
  return idx as i32;
}

/** Registers a 3-phase hybrid EMT-TS boundary interface port. */
export function emtAddHybridBoundary(
  s: EmtSolverState,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  gThevenin: f64,
  freqNomHz: f64
): i32 {
  if (s.nBoundaries >= s.maxBoundaries) return -1;
  let idx = s.nBoundaries++;
  let f0 = freqNomHz > 0.0 ? freqNomHz : 60.0;
  let omega = freqNomHz > 0.0 ? 2.0 * Math.PI * freqNomHz : 0.0;
  let winLen = <i32>Math.max(4.0, Math.round(1.0 / (f0 * s.dt)));

  store<i32>(s.bndNodeAPtr + (((idx as usize)) << 2), nodeA);
  store<i32>(s.bndNodeBPtr + (((idx as usize)) << 2), nodeB);
  store<i32>(s.bndNodeCPtr + (((idx as usize)) << 2), nodeC);
  store<f64>(s.bndGThevPtr + (((idx as usize)) << 3), gThevenin > 0.0 ? gThevenin : 0.1);
  store<f64>(s.bndOmegaPtr + (((idx as usize)) << 3), omega);

  store<f64>(s.bndIMagStartAPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIMagEndAPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIAngStartAPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIAngEndAPtr + (((idx as usize)) << 3), 0.0);

  store<f64>(s.bndIMagStartBPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIMagEndBPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIAngStartBPtr + (((idx as usize)) << 3), (-2.0 * Math.PI) / 3.0);
  store<f64>(s.bndIAngEndBPtr + (((idx as usize)) << 3), (-2.0 * Math.PI) / 3.0);

  store<f64>(s.bndIMagStartCPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIMagEndCPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.bndIAngStartCPtr + (((idx as usize)) << 3), (2.0 * Math.PI) / 3.0);
  store<f64>(s.bndIAngEndCPtr + (((idx as usize)) << 3), (2.0 * Math.PI) / 3.0);

  store<u32>(s.bndRampStepPtr + (((idx as usize)) << 2), 0);
  store<u32>(s.bndRampTotalPtr + (((idx as usize)) << 2), 1);
  store<i32>(s.bndWinLenPtr + (((idx as usize)) << 2), winLen);
  store<i32>(s.bndWinIdxPtr + (((idx as usize)) << 2), 0);
  store<i32>(s.bndWinCountPtr + (((idx as usize)) << 2), 0);

  let winBufBytes = (<u32>(winLen * 12)) * sizeof<f64>();
  let winBufPtr = atomicChunkAlloc(winBufBytes);
  let dftSumsPtr = atomicChunkAlloc(12 * sizeof<f64>());
  let seqOutPtr = atomicChunkAlloc(8 * sizeof<f64>());

  for (let k: i32 = 0; k < winLen * 12; k++) {
    store<f64>(winBufPtr + (((k as usize)) << 3), 0.0);
  }
  for (let k: i32 = 0; k < 12; k++) {
    store<f64>(dftSumsPtr + (((k as usize)) << 3), 0.0);
  }
  for (let k: i32 = 0; k < 8; k++) {
    store<f64>(seqOutPtr + (((k as usize)) << 3), 0.0);
  }

  store<usize>(s.bndWinBufPtrs + ((idx as usize) * sizeof<usize>()), winBufPtr);
  store<usize>(s.bndDftSumsPtrs + ((idx as usize) * sizeof<usize>()), dftSumsPtr);
  store<usize>(s.bndSeqOutPtrs + ((idx as usize) * sizeof<usize>()), seqOutPtr);

  return idx as i32;
}

/** Updates the 3-phase Norton injection target magnitudes and phase angles at hybrid boundary `bndIdx`. */
export function emtUpdateBoundaryNorton(
  s: EmtSolverState,
  bndIdx: u32,
  iMagA: f64,
  iAngA: f64,
  iMagB: f64,
  iAngB: f64,
  iMagC: f64,
  iAngC: f64,
  rampSteps: u32
): void {
  if (bndIdx >= s.nBoundaries) return;
  let off8 = (bndIdx as usize) << 3;
  let off4 = (bndIdx as usize) << 2;

  let stepCur = load<u32>(s.bndRampStepPtr + off4);
  let stepTot = load<u32>(s.bndRampTotalPtr + off4);
  let alpha: f64 = stepTot > 0 ? Math.min(1.0, (<f64>stepCur) / (<f64>stepTot)) : 1.0;

  let curMagA = load<f64>(s.bndIMagStartAPtr + off8) + alpha * (load<f64>(s.bndIMagEndAPtr + off8) - load<f64>(s.bndIMagStartAPtr + off8));
  let curAngA = load<f64>(s.bndIAngStartAPtr + off8) + alpha * (load<f64>(s.bndIAngEndAPtr + off8) - load<f64>(s.bndIAngStartAPtr + off8));
  let curMagB = load<f64>(s.bndIMagStartBPtr + off8) + alpha * (load<f64>(s.bndIMagEndBPtr + off8) - load<f64>(s.bndIMagStartBPtr + off8));
  let curAngB = load<f64>(s.bndIAngStartBPtr + off8) + alpha * (load<f64>(s.bndIAngEndBPtr + off8) - load<f64>(s.bndIAngStartBPtr + off8));
  let curMagC = load<f64>(s.bndIMagStartCPtr + off8) + alpha * (load<f64>(s.bndIMagEndCPtr + off8) - load<f64>(s.bndIMagStartCPtr + off8));
  let curAngC = load<f64>(s.bndIAngStartCPtr + off8) + alpha * (load<f64>(s.bndIAngEndCPtr + off8) - load<f64>(s.bndIAngStartCPtr + off8));

  if (rampSteps <= 1 || (s.stepCount == 0 && curMagA == 0.0 && curMagB == 0.0 && curMagC == 0.0)) {
    curMagA = iMagA;
    curAngA = iAngA;
    curMagB = iMagB;
    curAngB = iAngB;
    curMagC = iMagC;
    curAngC = iAngC;
  }

  store<f64>(s.bndIMagStartAPtr + off8, curMagA);
  store<f64>(s.bndIMagEndAPtr + off8, iMagA);
  store<f64>(s.bndIAngStartAPtr + off8, curAngA);
  store<f64>(s.bndIAngEndAPtr + off8, iAngA);

  store<f64>(s.bndIMagStartBPtr + off8, curMagB);
  store<f64>(s.bndIMagEndBPtr + off8, iMagB);
  store<f64>(s.bndIAngStartBPtr + off8, curAngB);
  store<f64>(s.bndIAngEndBPtr + off8, iAngB);

  store<f64>(s.bndIMagStartCPtr + off8, curMagC);
  store<f64>(s.bndIMagEndCPtr + off8, iMagC);
  store<f64>(s.bndIAngStartCPtr + off8, curAngC);
  store<f64>(s.bndIAngEndCPtr + off8, iAngC);

  store<u32>(s.bndRampStepPtr + off4, 0);
  store<u32>(s.bndRampTotalPtr + off4, rampSteps > 0 ? rampSteps : 1);
}

/** Returns the linear memory pointer to the 8-element Fortescue sequence phasors array for `bndIdx`. */
export function emtGetBoundarySequencePtr(s: EmtSolverState, bndIdx: u32): usize {
  if (bndIdx >= s.nBoundaries) return 0;
  return load<usize>(s.bndSeqOutPtrs + ((bndIdx as usize) * sizeof<usize>()));
}

/** Injects interpolated hybrid EMT-TS boundary Norton currents into `bVec`. */
export function emtInjectBoundaryNortonCurrents(s: EmtSolverState, n: u32, t: f64): void {
  for (let bnd: u32 = 0; bnd < s.nBoundaries; bnd++) {
    let off8 = (bnd as usize) << 3;
    let off4 = (bnd as usize) << 2;
    let nodeA = load<i32>(s.bndNodeAPtr + off4);
    let nodeB = load<i32>(s.bndNodeBPtr + off4);
    let nodeC = load<i32>(s.bndNodeCPtr + off4);
    let omega = load<f64>(s.bndOmegaPtr + off8);

    let stepCur = load<u32>(s.bndRampStepPtr + off4);
    let stepTot = load<u32>(s.bndRampTotalPtr + off4);
    let alpha: f64 = stepTot > 0 ? Math.min(1.0, (<f64>stepCur) / (<f64>stepTot)) : 1.0;

    let magA = load<f64>(s.bndIMagStartAPtr + off8) + alpha * (load<f64>(s.bndIMagEndAPtr + off8) - load<f64>(s.bndIMagStartAPtr + off8));
    let angA = load<f64>(s.bndIAngStartAPtr + off8) + alpha * (load<f64>(s.bndIAngEndAPtr + off8) - load<f64>(s.bndIAngStartAPtr + off8));
    let magB = load<f64>(s.bndIMagStartBPtr + off8) + alpha * (load<f64>(s.bndIMagEndBPtr + off8) - load<f64>(s.bndIMagStartBPtr + off8));
    let angB = load<f64>(s.bndIAngStartBPtr + off8) + alpha * (load<f64>(s.bndIAngEndBPtr + off8) - load<f64>(s.bndIAngStartBPtr + off8));
    let magC = load<f64>(s.bndIMagStartCPtr + off8) + alpha * (load<f64>(s.bndIMagEndCPtr + off8) - load<f64>(s.bndIMagStartCPtr + off8));
    let angC = load<f64>(s.bndIAngStartCPtr + off8) + alpha * (load<f64>(s.bndIAngEndCPtr + off8) - load<f64>(s.bndIAngStartCPtr + off8));

    let iNortonA = magA * Math.sin(omega * t + angA);
    let iNortonB = magB * Math.sin(omega * t + angB);
    let iNortonC = magC * Math.sin(omega * t + angC);

    if (nodeA >= 0 && (nodeA as u32) < n) {
      let p = s.bVecPtr + (((nodeA as usize)) << 3);
      store<f64>(p, load<f64>(p) + iNortonA);
    }
    if (nodeB >= 0 && (nodeB as u32) < n) {
      let p = s.bVecPtr + (((nodeB as usize)) << 3);
      store<f64>(p, load<f64>(p) + iNortonB);
    }
    if (nodeC >= 0 && (nodeC as u32) < n) {
      let p = s.bVecPtr + (((nodeC as usize)) << 3);
      store<f64>(p, load<f64>(p) + iNortonC);
    }
  }
}

/** Advances 3-phase Synchronous Reference Frame PLLs (SRF-PLL). */
export function emtUpdatePlls(
  s: EmtSolverState,
  n: u32,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let pll: u32 = 0; pll < s.nPlls; pll++) {
    let nodeA = load<i32>(s.pllNodeAPtr + (((pll as usize)) << 2));
    let nodeB = load<i32>(s.pllNodeBPtr + (((pll as usize)) << 2));
    let nodeC = load<i32>(s.pllNodeCPtr + (((pll as usize)) << 2));
    let va: f64 = (nodeA >= 0 && (nodeA as u32) < n) ? vVec[nodeA] : 0.0;
    let vb: f64 = (nodeB >= 0 && (nodeB as u32) < n) ? vVec[nodeB] : 0.0;
    let vc: f64 = (nodeC >= 0 && (nodeC as u32) < n) ? vVec[nodeC] : 0.0;

    let vBasePeak = load<f64>(s.pllVBasePeakPtr + (((pll as usize)) << 3));
    let omegaNom = load<f64>(s.pllOmegaNomPtr + (((pll as usize)) << 3));
    let kp = load<f64>(s.pllKpPtr + (((pll as usize)) << 3));
    let ki = load<f64>(s.pllKiPtr + (((pll as usize)) << 3));
    let theta = load<f64>(s.pllThetaRadPtr + (((pll as usize)) << 3));
    let intState = load<f64>(s.pllIntStatePtr + (((pll as usize)) << 3));

    let thetaA = theta;
    let thetaB = theta - (2.0 * Math.PI) / 3.0;
    let thetaC = theta + (2.0 * Math.PI) / 3.0;

    let vqPu = (2.0 / 3.0) * ((va * Math.sin(thetaA) + vb * Math.sin(thetaB) + vc * Math.sin(thetaC)) / vBasePeak);
    let vdPu = (2.0 / 3.0) * ((va * Math.cos(thetaA) + vb * Math.cos(thetaB) + vc * Math.cos(thetaC)) / vBasePeak);

    intState = Math.max(-100.0, Math.min(100.0, intState + ki * vdPu * dt));
    let dOmega = kp * vdPu + intState;
    let omegaEst = Math.max(0.2 * omegaNom, Math.min(2.0 * omegaNom, omegaNom + dOmega));
    theta += omegaEst * dt;
    if (theta > 2.0 * Math.PI) theta -= 2.0 * Math.PI;
    else if (theta < 0.0) theta += 2.0 * Math.PI;

    store<f64>(s.pllThetaRadPtr + (((pll as usize)) << 3), theta);
    store<f64>(s.pllIntStatePtr + (((pll as usize)) << 3), intState);
    store<f64>(s.pllFreqHzPtr + (((pll as usize)) << 3), omegaEst / (2.0 * Math.PI));
    store<f64>(s.pllVdPuPtr + (((pll as usize)) << 3), vdPu);
    store<f64>(s.pllVqPuPtr + (((pll as usize)) << 3), vqPu);
  }
}

/** Advances CSMF Control Block Graph (Bilinear Tustin integration + sensors + actuators). */
export function emtUpdateControlBlocks(
  s: EmtSolverState,
  n: u32,
  t: f64,
  dt: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let cb: u32 = 0; cb < s.nCtrlBlocks; cb++) {
    let off4 = (cb as usize) << 2;
    let off8 = (cb as usize) << 3;
    let offP = (cb as usize) * sizeof<usize>();

    let kind = load<u32>(s.ctrlKindPtr + off4);
    let in0 = load<i32>(s.ctrlIn0Ptr + off4);
    let in1 = load<i32>(s.ctrlIn1Ptr + off4);
    let p0 = load<f64>(s.ctrlParam0Ptr + off8);
    let p1 = load<f64>(s.ctrlParam1Ptr + off8);
    let p2 = load<f64>(s.ctrlParam2Ptr + off8);
    let minOut = load<f64>(s.ctrlMinOutPtr + off8);
    let maxOut = load<f64>(s.ctrlMaxOutPtr + off8);
    let uPrev = load<f64>(s.ctrlUPrevPtr + off8);
    let yPrev = load<f64>(s.ctrlYPrevPtr + off8);
    let intState = load<f64>(s.ctrlIntStatePtr + off8);

    let u0: f64 = (in0 >= 0 && (in0 as u32) < s.nCtrlBlocks)
      ? load<f64>(s.ctrlOutPtr + (((in0 as usize)) << 3))
      : load<f64>(s.ctrlExtIn0Ptr + off8);
    let u1: f64 = (in1 >= 0 && (in1 as u32) < s.nCtrlBlocks)
      ? load<f64>(s.ctrlOutPtr + (((in1 as usize)) << 3))
      : load<f64>(s.ctrlExtIn1Ptr + off8);

    let y: f64 = 0.0;
    if (kind == 0) {
      y = p0;
    } else if (kind == 1) {
      y = p0 * u0;
    } else if (kind == 2) {
      let s0 = p0 != 0.0 ? p0 : 1.0;
      let s1 = p1 != 0.0 ? p1 : 1.0;
      y = s0 * u0 + s1 * u1;
    } else if (kind == 3) {
      y = u0 - u1;
    } else if (kind == 4) {
      y = u0 * u1;
    } else if (kind == 5) {
      let den = Math.abs(u1) < 1e-9 ? (u1 >= 0.0 ? 1e-9 : -1e-9) : u1;
      y = u0 / den;
    } else if (kind == 6) {
      y = Math.min(maxOut, Math.max(minOut, u0));
    } else if (kind == 7) {
      let kp = p0;
      let ki = p1;
      let nextInt = intState + 0.5 * ki * dt * (u0 + uPrev);
      nextInt = Math.min(maxOut, Math.max(minOut, nextInt));
      store<f64>(s.ctrlIntStatePtr + off8, nextInt);
      y = Math.min(maxOut, Math.max(minOut, kp * u0 + nextInt));
    } else if (kind == 8) {
      let g = p0 != 0.0 ? p0 : 1.0;
      let T1 = Math.max(1e-9, p1);
      let a = (2.0 * T1 - dt) / (2.0 * T1 + dt);
      let c = (g * dt) / (2.0 * T1 + dt);
      y = a * yPrev + c * (u0 + uPrev);
    } else if (kind == 9) {
      let g = p0 != 0.0 ? p0 : 1.0;
      let T1 = Math.max(0.0, p1);
      let T2 = Math.max(1e-9, p2);
      let denom = 2.0 * T2 + dt;
      let a = (2.0 * T2 - dt) / denom;
      let b0 = (g * (2.0 * T1 + dt)) / denom;
      let b1 = (g * (dt - 2.0 * T1)) / denom;
      y = a * yPrev + b0 * u0 + b1 * uPrev;
    } else if (kind == 10) {
      let highVal = p1 != 0.0 ? p1 : 1.0;
      let lowVal = p2;
      let thresh = in1 >= 0 ? u1 : p0;
      y = u0 >= thresh ? highVal : lowVal;
    } else if (kind == 11 || kind == 12) {
      let rawVal: f64 = 0.0;
      if (kind == 11) {
        rawVal = (in0 >= 0 && (in0 as u32) < n) ? vVec[in0] : 0.0;
      } else {
        let sKind = load<u32>(s.ctrlSensorKindPtr + off4);
        if (sKind == 1 && in0 >= 0 && (in0 as u32) < s.nBreakers) {
          rawVal = load<f64>(s.brkCurrentPtr + (((in0 as usize)) << 3));
        } else if (sKind == 2 && in0 >= 0 && (in0 as u32) < s.nWindings) {
          rawVal = load<f64>(s.xfmrCurrentPPtr + (((in0 as usize)) << 3));
        } else if (in0 >= 0 && (in0 as u32) < s.nBranches) {
          rawVal = load<f64>(s.branchCurrentPtr + (((in0 as usize)) << 3));
        }
      }
      let scale = p0 != 0.0 ? p0 : 1.0;
      let scaled = rawVal * scale;
      let sMode = load<u32>(s.ctrlSensorModePtr + off4);
      if (sMode == 1) {
        y = Math.abs(scaled);
      } else if (sMode == 2) {
        let winLen = load<i32>(s.ctrlRmsWinLenPtr + off4);
        let bufPtr = load<usize>(s.ctrlRmsBufPtrs + offP);
        if (bufPtr != 0 && winLen > 0) {
          let rIdx = load<i32>(s.ctrlRmsIdxPtr + off4);
          let rCount = load<i32>(s.ctrlRmsCountPtr + off4);
          let sqSum = load<f64>(s.ctrlRmsSqSumPtr + off8);
          let sq = scaled * scaled;
          let slotPtr = bufPtr + (((rIdx as usize)) << 3);
          sqSum = Math.max(0.0, sqSum - load<f64>(slotPtr) + sq);
          store<f64>(slotPtr, sq);
          store<i32>(s.ctrlRmsIdxPtr + off4, (rIdx + 1) % winLen);
          let nextCount = rCount < winLen ? rCount + 1 : winLen;
          store<i32>(s.ctrlRmsCountPtr + off4, nextCount);
          store<f64>(s.ctrlRmsSqSumPtr + off8, sqSum);
          y = Math.sqrt(sqSum / <f64>nextCount);
        } else {
          y = Math.abs(scaled);
        }
      } else {
        y = scaled;
      }
    } else if (kind == 13) {
      let nSw: i32 = 0;
      if (p1 >= 0.0 && t >= p1 - 1e-12) nSw++;
      if (p2 >= 0.0 && t >= p2 - 1e-12) nSw++;
      y = (nSw & 1) == 0 ? p0 : (p0 > 0.5 ? 0.0 : 1.0);
    }

    if (kind != 6 && kind != 7) {
      if (y < minOut) y = minOut;
      if (y > maxOut) y = maxOut;
    }

    store<f64>(s.ctrlUPrevPtr + off8, u0);
    store<f64>(s.ctrlYPrevPtr + off8, y);
    store<f64>(s.ctrlOutPtr + off8, y);

    let actType = load<u32>(s.ctrlActTypePtr + off4);
    let actTarget = load<i32>(s.ctrlActTargetPtr + off4);
    if (actType == 1 && actTarget >= 0 && (<u32>actTarget) < s.nBreakers) {
      if (y > 0.5) {
        let bOff4 = (actTarget as usize) << 2;
        if (load<u32>(s.brkStatePtr + bOff4) == 1) {
          store<u32>(s.brkStatePtr + bOff4, 2);
        }
      }
    } else if (actType == 2 && actTarget >= 0 && (<u32>actTarget) < s.nBreakers) {
      let bOff4 = (actTarget as usize) << 2;
      let bSt = load<u32>(s.brkStatePtr + bOff4);
      if (y > 0.5) {
        store<u32>(s.brkPendingClosePtr + bOff4, 0);
        if (bSt == 1) store<u32>(s.brkStatePtr + bOff4, 2);
      } else {
        if (bSt == 2) store<u32>(s.brkStatePtr + bOff4, 1);
        if (bSt == 0 || bSt == 3) store<u32>(s.brkPendingClosePtr + bOff4, 1);
      }
    } else if (actType == 3 && actTarget >= 0 && (<u32>actTarget) < s.nSources) {
      s.setSourceVPeakKv(<u32>actTarget, y);
    }
  }
}

/** Updates Hybrid EMT-TS Boundary Sliding-Window Fundamental DFT & Fortescue Symmetrical Components. */
export function emtUpdateHybridBoundaries(
  s: EmtSolverState,
  n: u32,
  t: f64,
  vVec: UnmanagedFloat64Array
): void {
  for (let bnd: u32 = 0; bnd < s.nBoundaries; bnd++) {
    let off8 = (bnd as usize) << 3;
    let off4 = (bnd as usize) << 2;
    let nodeA = load<i32>(s.bndNodeAPtr + off4);
    let nodeB = load<i32>(s.bndNodeBPtr + off4);
    let nodeC = load<i32>(s.bndNodeCPtr + off4);
    let gThev = load<f64>(s.bndGThevPtr + off8);
    let omega = load<f64>(s.bndOmegaPtr + off8);

    let va: f64 = (nodeA >= 0 && (nodeA as u32) < n) ? vVec[nodeA] : 0.0;
    let vb: f64 = (nodeB >= 0 && (nodeB as u32) < n) ? vVec[nodeB] : 0.0;
    let vc: f64 = (nodeC >= 0 && (nodeC as u32) < n) ? vVec[nodeC] : 0.0;

    let stepCur = load<u32>(s.bndRampStepPtr + off4);
    let stepTot = load<u32>(s.bndRampTotalPtr + off4);
    let alpha: f64 = stepTot > 0 ? Math.min(1.0, (<f64>stepCur) / (<f64>stepTot)) : 1.0;

    let magA = load<f64>(s.bndIMagStartAPtr + off8) + alpha * (load<f64>(s.bndIMagEndAPtr + off8) - load<f64>(s.bndIMagStartAPtr + off8));
    let angA = load<f64>(s.bndIAngStartAPtr + off8) + alpha * (load<f64>(s.bndIAngEndAPtr + off8) - load<f64>(s.bndIAngStartAPtr + off8));
    let magB = load<f64>(s.bndIMagStartBPtr + off8) + alpha * (load<f64>(s.bndIMagEndBPtr + off8) - load<f64>(s.bndIMagStartBPtr + off8));
    let angB = load<f64>(s.bndIAngStartBPtr + off8) + alpha * (load<f64>(s.bndIAngEndBPtr + off8) - load<f64>(s.bndIAngStartBPtr + off8));
    let magC = load<f64>(s.bndIMagStartCPtr + off8) + alpha * (load<f64>(s.bndIMagEndCPtr + off8) - load<f64>(s.bndIMagStartCPtr + off8));
    let angC = load<f64>(s.bndIAngStartCPtr + off8) + alpha * (load<f64>(s.bndIAngEndCPtr + off8) - load<f64>(s.bndIAngStartCPtr + off8));

    let iNortonA = magA * Math.sin(omega * t + angA);
    let iNortonB = magB * Math.sin(omega * t + angB);
    let iNortonC = magC * Math.sin(omega * t + angC);

    let ia = iNortonA - gThev * va;
    let ib = iNortonB - gThev * vb;
    let ic = iNortonC - gThev * vc;

    let sinWt = Math.sin(omega * t);
    let cosWt = Math.cos(omega * t);

    let winLen = load<i32>(s.bndWinLenPtr + off4);
    let winIdx = load<i32>(s.bndWinIdxPtr + off4);
    let winCount = load<i32>(s.bndWinCountPtr + off4);
    let winBufPtr = load<usize>(s.bndWinBufPtrs + ((bnd as usize) * sizeof<usize>()));
    let dftSumsPtr = load<usize>(s.bndDftSumsPtrs + ((bnd as usize) * sizeof<usize>()));
    let seqOutPtr = load<usize>(s.bndSeqOutPtrs + ((bnd as usize) * sizeof<usize>()));

    let slotBase = winBufPtr + (((winIdx * 12) as usize) << 3);
    let s0 = va * sinWt;
    let s1 = va * cosWt;
    let s2 = vb * sinWt;
    let s3 = vb * cosWt;
    let s4 = vc * sinWt;
    let s5 = vc * cosWt;
    let s6 = ia * sinWt;
    let s7 = ia * cosWt;
    let s8 = ib * sinWt;
    let s9 = ib * cosWt;
    let s10 = ic * sinWt;
    let s11 = ic * cosWt;

    store<f64>(dftSumsPtr + (0 << 3), load<f64>(dftSumsPtr + (0 << 3)) - load<f64>(slotBase + (0 << 3)) + s0);
    store<f64>(dftSumsPtr + (1 << 3), load<f64>(dftSumsPtr + (1 << 3)) - load<f64>(slotBase + (1 << 3)) + s1);
    store<f64>(dftSumsPtr + (2 << 3), load<f64>(dftSumsPtr + (2 << 3)) - load<f64>(slotBase + (2 << 3)) + s2);
    store<f64>(dftSumsPtr + (3 << 3), load<f64>(dftSumsPtr + (3 << 3)) - load<f64>(slotBase + (3 << 3)) + s3);
    store<f64>(dftSumsPtr + (4 << 3), load<f64>(dftSumsPtr + (4 << 3)) - load<f64>(slotBase + (4 << 3)) + s4);
    store<f64>(dftSumsPtr + (5 << 3), load<f64>(dftSumsPtr + (5 << 3)) - load<f64>(slotBase + (5 << 3)) + s5);
    store<f64>(dftSumsPtr + (6 << 3), load<f64>(dftSumsPtr + (6 << 3)) - load<f64>(slotBase + (6 << 3)) + s6);
    store<f64>(dftSumsPtr + (7 << 3), load<f64>(dftSumsPtr + (7 << 3)) - load<f64>(slotBase + (7 << 3)) + s7);
    store<f64>(dftSumsPtr + (8 << 3), load<f64>(dftSumsPtr + (8 << 3)) - load<f64>(slotBase + (8 << 3)) + s8);
    store<f64>(dftSumsPtr + (9 << 3), load<f64>(dftSumsPtr + (9 << 3)) - load<f64>(slotBase + (9 << 3)) + s9);
    store<f64>(dftSumsPtr + (10 << 3), load<f64>(dftSumsPtr + (10 << 3)) - load<f64>(slotBase + (10 << 3)) + s10);
    store<f64>(dftSumsPtr + (11 << 3), load<f64>(dftSumsPtr + (11 << 3)) - load<f64>(slotBase + (11 << 3)) + s11);

    store<f64>(slotBase + (0 << 3), s0);
    store<f64>(slotBase + (1 << 3), s1);
    store<f64>(slotBase + (2 << 3), s2);
    store<f64>(slotBase + (3 << 3), s3);
    store<f64>(slotBase + (4 << 3), s4);
    store<f64>(slotBase + (5 << 3), s5);
    store<f64>(slotBase + (6 << 3), s6);
    store<f64>(slotBase + (7 << 3), s7);
    store<f64>(slotBase + (8 << 3), s8);
    store<f64>(slotBase + (9 << 3), s9);
    store<f64>(slotBase + (10 << 3), s10);
    store<f64>(slotBase + (11 << 3), s11);

    let nextIdx = (winIdx + 1) % winLen;
    let nextCount = winCount < winLen ? winCount + 1 : winLen;
    store<i32>(s.bndWinIdxPtr + off4, nextIdx);
    store<i32>(s.bndWinCountPtr + off4, nextCount);
    if (stepCur < stepTot) {
      store<u32>(s.bndRampStepPtr + off4, stepCur + 1);
    }

    let scale = 2.0 / (<f64>nextCount);
    let vaRe = load<f64>(dftSumsPtr + (0 << 3)) * scale;
    let vaIm = load<f64>(dftSumsPtr + (1 << 3)) * scale;
    let vbRe = load<f64>(dftSumsPtr + (2 << 3)) * scale;
    let vbIm = load<f64>(dftSumsPtr + (3 << 3)) * scale;
    let vcRe = load<f64>(dftSumsPtr + (4 << 3)) * scale;
    let vcIm = load<f64>(dftSumsPtr + (5 << 3)) * scale;

    let iaRe = load<f64>(dftSumsPtr + (6 << 3)) * scale;
    let iaIm = load<f64>(dftSumsPtr + (7 << 3)) * scale;
    let ibRe = load<f64>(dftSumsPtr + (8 << 3)) * scale;
    let ibIm = load<f64>(dftSumsPtr + (9 << 3)) * scale;
    let icRe = load<f64>(dftSumsPtr + (10 << 3)) * scale;
    let icIm = load<f64>(dftSumsPtr + (11 << 3)) * scale;

    let aRe: f64 = -0.5;
    let aIm: f64 = 0.8660254037844386;

    let aVbRe = aRe * vbRe - aIm * vbIm;
    let aVbIm = aRe * vbIm + aIm * vbRe;
    let a2VbRe = aRe * vbRe + aIm * vbIm;
    let a2VbIm = aRe * vbIm - aIm * vbRe;

    let aVcRe = aRe * vcRe - aIm * vcIm;
    let aVcIm = aRe * vcIm + aIm * vcRe;
    let a2VcRe = aRe * vcRe + aIm * vcIm;
    let a2VcIm = aRe * vcIm - aIm * vcRe;

    let v1Re = (vaRe + aVbRe + a2VcRe) / 3.0;
    let v1Im = (vaIm + aVbIm + a2VcIm) / 3.0;
    let v2Re = (vaRe + a2VbRe + aVcRe) / 3.0;
    let v2Im = (vaIm + a2VbIm + aVcIm) / 3.0;
    let v0Re = (vaRe + vbRe + vcRe) / 3.0;
    let v0Im = (vaIm + vbIm + vcIm) / 3.0;

    let aIbRe = aRe * ibRe - aIm * ibIm;
    let aIbIm = aRe * ibIm + aIm * ibRe;
    let a2IcRe = aRe * icRe + aIm * icIm;
    let a2IcIm = aRe * icIm - aIm * icRe;
    let i1Re = (iaRe + aIbRe + a2IcRe) / 3.0;
    let i1Im = (iaIm + aIbIm + a2IcIm) / 3.0;

    store<f64>(seqOutPtr + (0 << 3), v1Re);
    store<f64>(seqOutPtr + (1 << 3), v1Im);
    store<f64>(seqOutPtr + (2 << 3), v2Re);
    store<f64>(seqOutPtr + (3 << 3), v2Im);
    store<f64>(seqOutPtr + (4 << 3), v0Re);
    store<f64>(seqOutPtr + (5 << 3), v0Im);
    store<f64>(seqOutPtr + (6 << 3), i1Re);
    store<f64>(seqOutPtr + (7 << 3), i1Im);
  }
}
