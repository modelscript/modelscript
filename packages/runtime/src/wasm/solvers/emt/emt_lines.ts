// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../../arena";
import { UnmanagedFloat64Array } from "../../core/array";
import { EmtSolverState } from "./emt_state";

/** Adds a distributed-parameter Bergeron traveling-wave transmission line. */
export function emtAddBergeronLine(
  s: EmtSolverState,
  fromNode: i32,
  toNode: i32,
  zc: f64,
  tauSec: f64,
  rTotal: f64
): i32 {
  if (s.nLines >= s.maxLines) return -1;
  let idx = s.nLines++;

  let exactSteps: f64 = tauSec / s.dt;
  if (exactSteps < 1.0) exactSteps = 1.0;
  let delaySteps: i32 = <i32>Math.floor(exactSteps);
  if (delaySteps < 1) delaySteps = 1;
  let delayFrac: f64 = exactSteps - <f64>delaySteps;
  let bufLen: i32 = delaySteps + 2;

  let gc: f64 = zc > 0.0 ? 1.0 / zc : 1.0 / 300.0;
  let ratio: f64 = rTotal / (4.0 * (zc > 0.0 ? zc : 300.0));
  let eta: f64 = (1.0 - ratio) / (1.0 + ratio);
  if (eta < 0.1) eta = 0.1;

  let bufFrom = atomicChunkAlloc((bufLen as u32) * sizeof<f64>());
  let bufTo = atomicChunkAlloc((bufLen as u32) * sizeof<f64>());
  for (let k: i32 = 0; k < bufLen; k++) {
    store<f64>(bufFrom + (((k as usize)) << 3), 0.0);
    store<f64>(bufTo + (((k as usize)) << 3), 0.0);
  }

  store<i32>(s.lineFromPtr + (((idx as usize)) << 2), fromNode);
  store<i32>(s.lineToPtr + (((idx as usize)) << 2), toNode);
  store<f64>(s.lineGcPtr + (((idx as usize)) << 3), gc);
  store<f64>(s.lineEtaPtr + (((idx as usize)) << 3), eta);
  store<i32>(s.lineDelayStepsPtr + (((idx as usize)) << 2), delaySteps);
  store<f64>(s.lineDelayFracPtr + (((idx as usize)) << 3), delayFrac);
  store<i32>(s.lineBufLenPtr + (((idx as usize)) << 2), bufLen);
  store<i32>(s.lineBufIdxPtr + (((idx as usize)) << 2), 0);
  store<usize>(s.lineBufFromPtrs + ((idx as usize) * sizeof<usize>()), bufFrom);
  store<usize>(s.lineBufToPtrs + ((idx as usize) * sizeof<usize>()), bufTo);

  return idx as i32;
}

/** Adds a Marti / Gustavsen rational pole-residue Frequency-Dependent Transmission Line (FD-Line). */
export function emtAddFrequencyDependentLine(
  s: EmtSolverState,
  fromNode: i32,
  toNode: i32,
  gInf: f64,
  tauSec: f64,
  maxPolesY: u32,
  maxPolesH: u32
): i32 {
  if (s.nFdLines >= s.maxFdLines) return -1;
  let idx = s.nFdLines++;

  let exactSteps: f64 = tauSec / s.dt;
  if (exactSteps < 1.0) exactSteps = 1.0;
  let delaySteps: i32 = <i32>Math.floor(exactSteps);
  if (delaySteps < 1) delaySteps = 1;
  let delayFrac: f64 = exactSteps - <f64>delaySteps;
  let bufLen: i32 = delaySteps + 2;

  let bufFrom = atomicChunkAlloc((bufLen as u32) * sizeof<f64>());
  let bufTo = atomicChunkAlloc((bufLen as u32) * sizeof<f64>());
  for (let k: i32 = 0; k < bufLen; k++) {
    store<f64>(bufFrom + (((k as usize)) << 3), 0.0);
    store<f64>(bufTo + (((k as usize)) << 3), 0.0);
  }

  let capY: u32 = maxPolesY > 0 ? maxPolesY : 16;
  let capH: u32 = maxPolesH > 0 ? maxPolesH : 16;

  let yAlpha = atomicChunkAlloc(capY * sizeof<f64>());
  let yBeta = atomicChunkAlloc(capY * sizeof<f64>());
  let yGamma = atomicChunkAlloc(capY * sizeof<f64>());
  let yStateFrom = atomicChunkAlloc(capY * sizeof<f64>());
  let yStateTo = atomicChunkAlloc(capY * sizeof<f64>());
  for (let k: u32 = 0; k < capY; k++) {
    store<f64>(yStateFrom + (((k as usize)) << 3), 0.0);
    store<f64>(yStateTo + (((k as usize)) << 3), 0.0);
  }

  let hAlpha = atomicChunkAlloc(capH * sizeof<f64>());
  let hBeta = atomicChunkAlloc(capH * sizeof<f64>());
  let hGamma = atomicChunkAlloc(capH * sizeof<f64>());
  let hStateFrom = atomicChunkAlloc(capH * sizeof<f64>());
  let hStateTo = atomicChunkAlloc(capH * sizeof<f64>());
  for (let k: u32 = 0; k < capH; k++) {
    store<f64>(hStateFrom + (((k as usize)) << 3), 0.0);
    store<f64>(hStateTo + (((k as usize)) << 3), 0.0);
  }

  let gInfSafe = gInf > 0.0 ? gInf : 1.0 / 300.0;
  store<i32>(s.fdFromPtr + (((idx as usize)) << 2), fromNode);
  store<i32>(s.fdToPtr + (((idx as usize)) << 2), toNode);
  store<f64>(s.fdGInfPtr + (((idx as usize)) << 3), gInfSafe);
  store<f64>(s.fdGEqPtr + (((idx as usize)) << 3), gInfSafe);
  store<i32>(s.fdDelayStepsPtr + (((idx as usize)) << 2), delaySteps);
  store<f64>(s.fdDelayFracPtr + (((idx as usize)) << 3), delayFrac);
  store<i32>(s.fdBufLenPtr + (((idx as usize)) << 2), bufLen);
  store<i32>(s.fdBufIdxPtr + (((idx as usize)) << 2), 0);
  store<usize>(s.fdBufFromPtrs + ((idx as usize) * sizeof<usize>()), bufFrom);
  store<usize>(s.fdBufToPtrs + ((idx as usize) * sizeof<usize>()), bufTo);
  store<f64>(s.fdVFromPrevPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.fdVToPrevPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.fdIHistFromPtr + (((idx as usize)) << 3), 0.0);
  store<f64>(s.fdIHistToPtr + (((idx as usize)) << 3), 0.0);
  store<u32>(s.fdNYPolesPtr + (((idx as usize)) << 2), 0);
  store<u32>(s.fdNHPolesPtr + (((idx as usize)) << 2), 0);
  store<u32>(s.fdMaxYPolesPtr + (((idx as usize)) << 2), capY);
  store<u32>(s.fdMaxHPolesPtr + (((idx as usize)) << 2), capH);
  store<usize>(s.fdYAlphaPtrs + ((idx as usize) * sizeof<usize>()), yAlpha);
  store<usize>(s.fdYBetaPtrs + ((idx as usize) * sizeof<usize>()), yBeta);
  store<usize>(s.fdYGammaPtrs + ((idx as usize) * sizeof<usize>()), yGamma);
  store<usize>(s.fdYStateFromPtrs + ((idx as usize) * sizeof<usize>()), yStateFrom);
  store<usize>(s.fdYStateToPtrs + ((idx as usize) * sizeof<usize>()), yStateTo);
  store<usize>(s.fdHAlphaPtrs + ((idx as usize) * sizeof<usize>()), hAlpha);
  store<usize>(s.fdHBetaPtrs + ((idx as usize) * sizeof<usize>()), hBeta);
  store<usize>(s.fdHGammaPtrs + ((idx as usize) * sizeof<usize>()), hGamma);
  store<usize>(s.fdHStateFromPtrs + ((idx as usize) * sizeof<usize>()), hStateFrom);
  store<usize>(s.fdHStateToPtrs + ((idx as usize) * sizeof<usize>()), hStateTo);
  store<u32>(s.fdIsModalInternalPtr + (((idx as usize)) << 2), 0);

  return idx as i32;
}

/** Registers a 3-phase coupled modal FD-Line using three already-registered single-phase FD lines. */
export function emtAddModalFdLine(
  s: EmtSolverState,
  fromA: i32,
  fromB: i32,
  fromC: i32,
  toA: i32,
  toB: i32,
  toC: i32,
  mode0Idx: u32,
  modeAlphaIdx: u32,
  modeBetaIdx: u32
): i32 {
  if (s.nModalFdLines >= s.maxModalFdLines) return -1;
  if (mode0Idx >= s.nFdLines || modeAlphaIdx >= s.nFdLines || modeBetaIdx >= s.nFdLines) return -1;
  let idx = s.nModalFdLines++;

  store<u32>(s.fdIsModalInternalPtr + (((mode0Idx as usize)) << 2), 1);
  store<u32>(s.fdIsModalInternalPtr + (((modeAlphaIdx as usize)) << 2), 1);
  store<u32>(s.fdIsModalInternalPtr + (((modeBetaIdx as usize)) << 2), 1);

  let gc0 = load<f64>(s.fdGEqPtr + (((mode0Idx as usize)) << 3));
  let gc1 = load<f64>(s.fdGEqPtr + (((modeAlphaIdx as usize)) << 3));
  let gSelf = (gc0 + 2.0 * gc1) / 3.0;
  let gMutual = (gc0 - gc1) / 3.0;

  let iHistF = atomicChunkAlloc(3 * sizeof<f64>());
  let iHistT = atomicChunkAlloc(3 * sizeof<f64>());
  for (let p: i32 = 0; p < 3; p++) {
    store<f64>(iHistF + (((p as usize)) << 3), 0.0);
    store<f64>(iHistT + (((p as usize)) << 3), 0.0);
  }

  let off4 = (idx as usize) << 2;
  let off8 = (idx as usize) << 3;
  let offP = (idx as usize) * sizeof<usize>();

  store<i32>(s.mfdFromAPtr + off4, fromA);
  store<i32>(s.mfdFromBPtr + off4, fromB);
  store<i32>(s.mfdFromCPtr + off4, fromC);
  store<i32>(s.mfdToAPtr + off4, toA);
  store<i32>(s.mfdToBPtr + off4, toB);
  store<i32>(s.mfdToCPtr + off4, toC);
  store<u32>(s.mfdMode0IdxPtr + off4, mode0Idx);
  store<u32>(s.mfdModeAlphaIdxPtr + off4, modeAlphaIdx);
  store<u32>(s.mfdModeBetaIdxPtr + off4, modeBetaIdx);
  store<f64>(s.mfdGSelfPtr + off8, gSelf);
  store<f64>(s.mfdGMutualPtr + off8, gMutual);
  store<usize>(s.mfdIHistFromPtrs + offP, iHistF);
  store<usize>(s.mfdIHistToPtrs + offP, iHistT);
  store<f64>(s.mfdITermAPtr + off8, 0.0);
  store<f64>(s.mfdITermBPtr + off8, 0.0);
  store<f64>(s.mfdITermCPtr + off8, 0.0);

  return idx as i32;
}

/** Appends a vector-fitted characteristic admittance ($Y_c$) rational pole-residue pair to FD-Line `fdLineIdx`. */
export function emtAddFdLineYPole(
  s: EmtSolverState,
  fdLineIdx: u32,
  poleRad: f64,
  residueSiemens: f64
): i32 {
  if (fdLineIdx >= s.nFdLines) return -1;
  let nY = load<u32>(s.fdNYPolesPtr + (((fdLineIdx as usize)) << 2));
  let maxY = load<u32>(s.fdMaxYPolesPtr + (((fdLineIdx as usize)) << 2));
  if (nY >= maxY) return -1;

  let pdt = poleRad * s.dt;
  let alpha = Math.exp(pdt);
  let beta: f64 = 0.0;
  let gamma: f64 = 0.0;
  if (Math.abs(pdt) < 1e-7) {
    beta = 0.5 * residueSiemens * s.dt;
    gamma = 0.5 * residueSiemens * s.dt;
  } else {
    let invNegP = -1.0 / poleRad;
    let k = (1.0 - pdt - alpha) / -pdt;
    beta = residueSiemens * invNegP * (1.0 - alpha - k);
    gamma = residueSiemens * invNegP * k;
  }

  let yAlpha = load<usize>(s.fdYAlphaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  let yBeta = load<usize>(s.fdYBetaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  let yGamma = load<usize>(s.fdYGammaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  store<f64>(yAlpha + (((nY as usize)) << 3), alpha);
  store<f64>(yBeta + (((nY as usize)) << 3), beta);
  store<f64>(yGamma + (((nY as usize)) << 3), gamma);
  store<u32>(s.fdNYPolesPtr + (((fdLineIdx as usize)) << 2), nY + 1);

  let gEqPtr = s.fdGEqPtr + (((fdLineIdx as usize)) << 3);
  store<f64>(gEqPtr, load<f64>(gEqPtr) + beta);

  return nY as i32;
}

/** Appends a vector-fitted propagation function ($H$) rational pole-residue pair to FD-Line `fdLineIdx`. */
export function emtAddFdLineHPole(
  s: EmtSolverState,
  fdLineIdx: u32,
  poleRad: f64,
  residueDimless: f64
): i32 {
  if (fdLineIdx >= s.nFdLines) return -1;
  let nH = load<u32>(s.fdNHPolesPtr + (((fdLineIdx as usize)) << 2));
  let maxH = load<u32>(s.fdMaxHPolesPtr + (((fdLineIdx as usize)) << 2));
  if (nH >= maxH) return -1;

  let pdt = poleRad * s.dt;
  let alpha = Math.exp(pdt);
  let beta: f64 = 0.0;
  let gamma: f64 = 0.0;
  if (Math.abs(pdt) < 1e-7) {
    beta = 0.5 * residueDimless * s.dt;
    gamma = 0.5 * residueDimless * s.dt;
  } else {
    let invNegP = -1.0 / poleRad;
    let k = (1.0 - pdt - alpha) / -pdt;
    beta = residueDimless * invNegP * (1.0 - alpha - k);
    gamma = residueDimless * invNegP * k;
  }

  let hAlpha = load<usize>(s.fdHAlphaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  let hBeta = load<usize>(s.fdHBetaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  let hGamma = load<usize>(s.fdHGammaPtrs + ((fdLineIdx as usize) * sizeof<usize>()));
  store<f64>(hAlpha + (((nH as usize)) << 3), alpha);
  store<f64>(hBeta + (((nH as usize)) << 3), beta);
  store<f64>(hGamma + (((nH as usize)) << 3), gamma);
  store<u32>(s.fdNHPolesPtr + (((fdLineIdx as usize)) << 2), nH + 1);

  return nH as i32;
}

/** Seeds a Bergeron circular buffer sample at index `sampleIdx`. */
export function emtSetBergeronSample(
  s: EmtSolverState,
  lineIdx: u32,
  sampleIdx: i32,
  valFrom: f64,
  valTo: f64
): void {
  if (lineIdx >= s.nLines) return;
  let bufLen = load<i32>(s.lineBufLenPtr + (((lineIdx as usize)) << 2));
  if (sampleIdx < 0 || sampleIdx >= bufLen) return;
  let bufFrom = load<usize>(s.lineBufFromPtrs + ((lineIdx as usize) * sizeof<usize>()));
  let bufTo = load<usize>(s.lineBufToPtrs + ((lineIdx as usize) * sizeof<usize>()));
  store<f64>(bufFrom + (((sampleIdx as usize)) << 3), valFrom);
  store<f64>(bufTo + (((sampleIdx as usize)) << 3), valTo);
}

/** Sets the circular buffer read/write index for Bergeron line `lineIdx`. */
export function emtSetBergeronIdx(s: EmtSolverState, lineIdx: u32, bufIdx: i32): void {
  if (lineIdx >= s.nLines) return;
  store<i32>(s.lineBufIdxPtr + (((lineIdx as usize)) << 2), bufIdx);
}

/** Injects Bergeron, single-phase FD-line, and 3-phase modal FD-line history currents into `bVec`. */
export function emtInjectLineHistory(s: EmtSolverState, n: u32): void {
  for (let l: u32 = 0; l < s.nLines; l++) {
    let fromNode = load<i32>(s.lineFromPtr + (((l as usize)) << 2));
    let toNode = load<i32>(s.lineToPtr + (((l as usize)) << 2));
    let delaySteps = load<i32>(s.lineDelayStepsPtr + (((l as usize)) << 2));
    let frac = load<f64>(s.lineDelayFracPtr + (((l as usize)) << 3));
    let bufLen = load<i32>(s.lineBufLenPtr + (((l as usize)) << 2));
    let bufIdx = load<i32>(s.lineBufIdxPtr + (((l as usize)) << 2));
    let bufFrom = load<usize>(s.lineBufFromPtrs + ((l as usize) * sizeof<usize>()));
    let bufTo = load<usize>(s.lineBufToPtrs + ((l as usize) * sizeof<usize>()));

    let readIdx1 = (bufIdx - delaySteps + bufLen) % bufLen;
    let readIdx2 = (readIdx1 - 1 + bufLen) % bufLen;

    let waveFromK =
      (1.0 - frac) * load<f64>(bufFrom + (((readIdx1 as usize)) << 3)) +
      frac * load<f64>(bufFrom + (((readIdx2 as usize)) << 3));
    let waveFromM =
      (1.0 - frac) * load<f64>(bufTo + (((readIdx1 as usize)) << 3)) +
      frac * load<f64>(bufTo + (((readIdx2 as usize)) << 3));

    if (toNode >= 0 && (toNode as u32) < n) {
      let p = s.bVecPtr + (((toNode as usize)) << 3);
      store<f64>(p, load<f64>(p) + waveFromK);
    }
    if (fromNode >= 0 && (fromNode as u32) < n) {
      let p = s.bVecPtr + (((fromNode as usize)) << 3);
      store<f64>(p, load<f64>(p) + waveFromM);
    }
  }

  for (let fd: u32 = 0; fd < s.nFdLines; fd++) {
    if (load<u32>(s.fdIsModalInternalPtr + (((fd as usize)) << 2)) != 0) continue;
    let fromNode = load<i32>(s.fdFromPtr + (((fd as usize)) << 2));
    let toNode = load<i32>(s.fdToPtr + (((fd as usize)) << 2));
    let iHistFrom = load<f64>(s.fdIHistFromPtr + (((fd as usize)) << 3));
    let iHistTo = load<f64>(s.fdIHistToPtr + (((fd as usize)) << 3));
    if (fromNode >= 0 && (fromNode as u32) < n) {
      let p = s.bVecPtr + (((fromNode as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHistFrom);
    }
    if (toNode >= 0 && (toNode as u32) < n) {
      let p = s.bVecPtr + (((toNode as usize)) << 3);
      store<f64>(p, load<f64>(p) - iHistTo);
    }
  }

  for (let mfd: u32 = 0; mfd < s.nModalFdLines; mfd++) {
    let off4 = (mfd as usize) << 2;
    let offP = (mfd as usize) * sizeof<usize>();
    let iHistF = load<usize>(s.mfdIHistFromPtrs + offP);
    let iHistT = load<usize>(s.mfdIHistToPtrs + offP);

    let fa = load<i32>(s.mfdFromAPtr + off4);
    let fb = load<i32>(s.mfdFromBPtr + off4);
    let fc = load<i32>(s.mfdFromCPtr + off4);
    let ta = load<i32>(s.mfdToAPtr + off4);
    let tb = load<i32>(s.mfdToBPtr + off4);
    let tc = load<i32>(s.mfdToCPtr + off4);

    if (fa >= 0 && (fa as u32) < n) {
      let p = s.bVecPtr + (((fa as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistF + (0 << 3)));
    }
    if (fb >= 0 && (fb as u32) < n) {
      let p = s.bVecPtr + (((fb as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistF + (1 << 3)));
    }
    if (fc >= 0 && (fc as u32) < n) {
      let p = s.bVecPtr + (((fc as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistF + (2 << 3)));
    }
    if (ta >= 0 && (ta as u32) < n) {
      let p = s.bVecPtr + (((ta as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistT + (0 << 3)));
    }
    if (tb >= 0 && (tb as u32) < n) {
      let p = s.bVecPtr + (((tb as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistT + (1 << 3)));
    }
    if (tc >= 0 && (tc as u32) < n) {
      let p = s.bVecPtr + (((tc as usize)) << 3);
      store<f64>(p, load<f64>(p) - load<f64>(iHistT + (2 << 3)));
    }
  }
}

/** Advances recursive convolutions and circular delay buffers for single-phase FD-Line `fd`. */
export function emtStepSingleFdLine(s: EmtSolverState, fd: u32, vFrom: f64, vTo: f64): void {
  let off4 = (fd as usize) << 2;
  let off8 = (fd as usize) << 3;
  let offP = (fd as usize) * sizeof<usize>();

  let gEq = load<f64>(s.fdGEqPtr + off8);
  let nY = load<u32>(s.fdNYPolesPtr + off4);
  let nH = load<u32>(s.fdNHPolesPtr + off4);
  let yAlpha = load<usize>(s.fdYAlphaPtrs + offP);
  let yBeta = load<usize>(s.fdYBetaPtrs + offP);
  let yGamma = load<usize>(s.fdYGammaPtrs + offP);
  let yStateFrom = load<usize>(s.fdYStateFromPtrs + offP);
  let yStateTo = load<usize>(s.fdYStateToPtrs + offP);

  let iYFrom: f64 = 0.0;
  let iYTo: f64 = 0.0;
  for (let m: u32 = 0; m < nY; m++) {
    let off = (m as usize) << 3;
    let alpha = load<f64>(yAlpha + off);
    let bg = load<f64>(yBeta + off) + load<f64>(yGamma + off);
    let sf = alpha * load<f64>(yStateFrom + off) + bg * vFrom;
    let st = alpha * load<f64>(yStateTo + off) + bg * vTo;
    store<f64>(yStateFrom + off, sf);
    store<f64>(yStateTo + off, st);
    iYFrom += sf;
    iYTo += st;
  }

  let aFrom = 2.0 * vFrom * gEq - iYFrom;
  let aTo = 2.0 * vTo * gEq - iYTo;

  let delaySteps = load<i32>(s.fdDelayStepsPtr + off4);
  let frac = load<f64>(s.fdDelayFracPtr + off8);
  let bufLen = load<i32>(s.fdBufLenPtr + off4);
  let bufIdx = load<i32>(s.fdBufIdxPtr + off4);
  let bufFrom = load<usize>(s.fdBufFromPtrs + offP);
  let bufTo = load<usize>(s.fdBufToPtrs + offP);

  store<f64>(bufFrom + (((bufIdx as usize)) << 3), aFrom);
  store<f64>(bufTo + (((bufIdx as usize)) << 3), aTo);

  let readIdx1 = (bufIdx - delaySteps + bufLen) % bufLen;
  let readIdx2 = (readIdx1 - 1 + bufLen) % bufLen;
  let delayedWaveAtFrom =
    (1.0 - frac) * load<f64>(bufTo + (((readIdx1 as usize)) << 3)) +
    frac * load<f64>(bufTo + (((readIdx2 as usize)) << 3));
  let delayedWaveAtTo =
    (1.0 - frac) * load<f64>(bufFrom + (((readIdx1 as usize)) << 3)) +
    frac * load<f64>(bufFrom + (((readIdx2 as usize)) << 3));

  let hAlpha = load<usize>(s.fdHAlphaPtrs + offP);
  let hBeta = load<usize>(s.fdHBetaPtrs + offP);
  let hGamma = load<usize>(s.fdHGammaPtrs + offP);
  let hStateFrom = load<usize>(s.fdHStateFromPtrs + offP);
  let hStateTo = load<usize>(s.fdHStateToPtrs + offP);

  let bFrom: f64 = 0.0;
  let bTo: f64 = 0.0;
  for (let k: u32 = 0; k < nH; k++) {
    let off = (k as usize) << 3;
    let alpha = load<f64>(hAlpha + off);
    let bg = load<f64>(hBeta + off) + load<f64>(hGamma + off);
    let sf = alpha * load<f64>(hStateFrom + off) + bg * delayedWaveAtFrom;
    let st = alpha * load<f64>(hStateTo + off) + bg * delayedWaveAtTo;
    store<f64>(hStateFrom + off, sf);
    store<f64>(hStateTo + off, st);
    bFrom += sf;
    bTo += st;
  }

  store<f64>(s.fdVFromPrevPtr + off8, vFrom);
  store<f64>(s.fdVToPrevPtr + off8, vTo);
  store<f64>(s.fdIHistFromPtr + off8, -(iYFrom + bFrom));
  store<f64>(s.fdIHistToPtr + off8, -(iYTo + bTo));
  store<i32>(s.fdBufIdxPtr + off4, (bufIdx + 1) % bufLen);
}

/** Advances Bergeron, FD, and 3-phase Modal FD transmission lines for step `t`. */
export function emtUpdateAllLines(s: EmtSolverState, n: u32, vVec: UnmanagedFloat64Array): void {
  for (let l: u32 = 0; l < s.nLines; l++) {
    let fromNode = load<i32>(s.lineFromPtr + (((l as usize)) << 2));
    let toNode = load<i32>(s.lineToPtr + (((l as usize)) << 2));
    let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
    let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;

    let gc = load<f64>(s.lineGcPtr + (((l as usize)) << 3));
    let eta = load<f64>(s.lineEtaPtr + (((l as usize)) << 3));
    let delaySteps = load<i32>(s.lineDelayStepsPtr + (((l as usize)) << 2));
    let frac = load<f64>(s.lineDelayFracPtr + (((l as usize)) << 3));
    let bufLen = load<i32>(s.lineBufLenPtr + (((l as usize)) << 2));
    let bufIdx = load<i32>(s.lineBufIdxPtr + (((l as usize)) << 2));
    let bufFrom = load<usize>(s.lineBufFromPtrs + ((l as usize) * sizeof<usize>()));
    let bufTo = load<usize>(s.lineBufToPtrs + ((l as usize) * sizeof<usize>()));

    let readIdx1 = (bufIdx - delaySteps + bufLen) % bufLen;
    let readIdx2 = (readIdx1 - 1 + bufLen) % bufLen;

    let arrivingAtFrom =
      (1.0 - frac) * load<f64>(bufTo + (((readIdx1 as usize)) << 3)) +
      frac * load<f64>(bufTo + (((readIdx2 as usize)) << 3));
    let arrivingAtTo =
      (1.0 - frac) * load<f64>(bufFrom + (((readIdx1 as usize)) << 3)) +
      frac * load<f64>(bufFrom + (((readIdx2 as usize)) << 3));

    store<f64>(bufFrom + (((bufIdx as usize)) << 3), (2.0 * gc * vFrom - arrivingAtFrom) * eta);
    store<f64>(bufTo + (((bufIdx as usize)) << 3), (2.0 * gc * vTo - arrivingAtTo) * eta);
    store<i32>(s.lineBufIdxPtr + (((l as usize)) << 2), (bufIdx + 1) % bufLen);
  }

  for (let fd: u32 = 0; fd < s.nFdLines; fd++) {
    if (load<u32>(s.fdIsModalInternalPtr + (((fd as usize)) << 2)) != 0) continue;
    let fromNode = load<i32>(s.fdFromPtr + (((fd as usize)) << 2));
    let toNode = load<i32>(s.fdToPtr + (((fd as usize)) << 2));
    let vFrom: f64 = (fromNode >= 0 && (fromNode as u32) < n) ? vVec[fromNode] : 0.0;
    let vTo: f64 = (toNode >= 0 && (toNode as u32) < n) ? vVec[toNode] : 0.0;
    emtStepSingleFdLine(s, fd, vFrom, vTo);
  }

  let invSqrt3: f64 = 1.0 / Math.sqrt(3.0);
  let sqrt2Over3: f64 = Math.sqrt(2.0 / 3.0);
  let invSqrt2: f64 = 1.0 / Math.sqrt(2.0);
  for (let mfd: u32 = 0; mfd < s.nModalFdLines; mfd++) {
    let off4 = (mfd as usize) << 2;
    let off8 = (mfd as usize) << 3;
    let offP = (mfd as usize) * sizeof<usize>();

    let fa = load<i32>(s.mfdFromAPtr + off4);
    let fb = load<i32>(s.mfdFromBPtr + off4);
    let fc = load<i32>(s.mfdFromCPtr + off4);
    let ta = load<i32>(s.mfdToAPtr + off4);
    let tb = load<i32>(s.mfdToBPtr + off4);
    let tc = load<i32>(s.mfdToCPtr + off4);

    let vfa: f64 = (fa >= 0 && (fa as u32) < n) ? vVec[fa] : 0.0;
    let vfb: f64 = (fb >= 0 && (fb as u32) < n) ? vVec[fb] : 0.0;
    let vfc: f64 = (fc >= 0 && (fc as u32) < n) ? vVec[fc] : 0.0;
    let vta: f64 = (ta >= 0 && (ta as u32) < n) ? vVec[ta] : 0.0;
    let vtb: f64 = (tb >= 0 && (tb as u32) < n) ? vVec[tb] : 0.0;
    let vtc: f64 = (tc >= 0 && (tc as u32) < n) ? vVec[tc] : 0.0;

    let gSelf = load<f64>(s.mfdGSelfPtr + off8);
    let gMut = load<f64>(s.mfdGMutualPtr + off8);
    let iHistF = load<usize>(s.mfdIHistFromPtrs + offP);
    let iHistT = load<usize>(s.mfdIHistToPtrs + offP);

    let iTermA = gSelf * vfa + gMut * vfb + gMut * vfc + load<f64>(iHistF + (0 << 3));
    let iTermB = gMut * vfa + gSelf * vfb + gMut * vfc + load<f64>(iHistF + (1 << 3));
    let iTermC = gMut * vfa + gMut * vfb + gSelf * vfc + load<f64>(iHistF + (2 << 3));
    store<f64>(s.mfdITermAPtr + off8, iTermA);
    store<f64>(s.mfdITermBPtr + off8, iTermB);
    store<f64>(s.mfdITermCPtr + off8, iTermC);

    let vf0 = invSqrt3 * (vfa + vfb + vfc);
    let vfAlpha = sqrt2Over3 * (vfa - 0.5 * vfb - 0.5 * vfc);
    let vfBeta = invSqrt2 * (vfb - vfc);
    let vt0 = invSqrt3 * (vta + vtb + vtc);
    let vtAlpha = sqrt2Over3 * (vta - 0.5 * vtb - 0.5 * vtc);
    let vtBeta = invSqrt2 * (vtb - vtc);

    let m0 = load<u32>(s.mfdMode0IdxPtr + off4);
    let ma = load<u32>(s.mfdModeAlphaIdxPtr + off4);
    let mb = load<u32>(s.mfdModeBetaIdxPtr + off4);

    emtStepSingleFdLine(s, m0, vf0, vt0);
    emtStepSingleFdLine(s, ma, vfAlpha, vtAlpha);
    emtStepSingleFdLine(s, mb, vfBeta, vtBeta);

    let if0 = load<f64>(s.fdIHistFromPtr + (((m0 as usize)) << 3));
    let ifA = load<f64>(s.fdIHistFromPtr + (((ma as usize)) << 3));
    let ifB = load<f64>(s.fdIHistFromPtr + (((mb as usize)) << 3));
    store<f64>(iHistF + (0 << 3), invSqrt3 * if0 + sqrt2Over3 * ifA);
    store<f64>(iHistF + (1 << 3), invSqrt3 * if0 - 0.5 * sqrt2Over3 * ifA + invSqrt2 * ifB);
    store<f64>(iHistF + (2 << 3), invSqrt3 * if0 - 0.5 * sqrt2Over3 * ifA - invSqrt2 * ifB);

    let it0 = load<f64>(s.fdIHistToPtr + (((m0 as usize)) << 3));
    let itA = load<f64>(s.fdIHistToPtr + (((ma as usize)) << 3));
    let itB = load<f64>(s.fdIHistToPtr + (((mb as usize)) << 3));
    store<f64>(iHistT + (0 << 3), invSqrt3 * it0 + sqrt2Over3 * itA);
    store<f64>(iHistT + (1 << 3), invSqrt3 * it0 - 0.5 * sqrt2Over3 * itA + invSqrt2 * itB);
    store<f64>(iHistT + (2 << 3), invSqrt3 * it0 - 0.5 * sqrt2Over3 * itA - invSqrt2 * itB);
  }
}
