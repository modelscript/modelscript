// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  KIND_D, KIND_Q, KIND_M,
  WAVE_PULSE, WAVE_SINE, WAVE_PWL, WAVE_EXP, WAVE_SFFM,
  THERMAL_VOLTAGE_VT,
  nlNumComps, nlKindPtr, nlNAPtr, nlNBPtr, nlNCPtr, nlNDPtr,
  nlValuePtr, nlModelParamOffPtr, nlModelParamsPtr,
  getKind, getI32, getF64, matAdd, vecAdd,
} from "./state";

// ─────────────────────────────────────────────────────────────────────────────
// Matrix & Semiconductor Companion Stamping
// ─────────────────────────────────────────────────────────────────────────────

@inline
export function stampConductance(matPtr: usize, stride: i32, i1: i32, i2: i32, g: f64): void {
  if (i1 >= 0) matAdd(matPtr, stride, i1, i1, g);
  if (i2 >= 0) matAdd(matPtr, stride, i2, i2, g);
  if (i1 >= 0 && i2 >= 0) {
    matAdd(matPtr, stride, i1, i2, -g);
    matAdd(matPtr, stride, i2, i1, -g);
  }
}

@inline
export function stampCurrentSource(rhsPtr: usize, i1: i32, i2: i32, current: f64): void {
  if (i1 >= 0) vecAdd(rhsPtr, i1, -current);
  if (i2 >= 0) vecAdd(rhsPtr, i2, current);
}

@inline
export function stampDiode(
  matPtr: usize,
  stride: i32,
  rhsPtr: usize,
  iAnode: i32,
  iCathode: i32,
  Is: f64,
  nVt: f64,
  solPtr: usize,
  stampRhs: bool,
): void {
  const vAnode = iAnode >= 0 ? getF64(solPtr, iAnode) : 0.0;
  const vCathode = iCathode >= 0 ? getF64(solPtr, iCathode) : 0.0;
  let vd = vAnode - vCathode;

  if (vd > 0.8) vd = 0.8;
  if (vd < -10.0) vd = -10.0;

  const expTerm = Math.exp(vd / nVt);
  const id = Is * (expTerm - 1.0);
  const gd = (Is / nVt) * expTerm + 1e-12;
  const ieq = id - gd * vd;

  stampConductance(matPtr, stride, iAnode, iCathode, gd);

  if (stampRhs) {
    if (iAnode >= 0) vecAdd(rhsPtr, iAnode, -ieq);
    if (iCathode >= 0) vecAdd(rhsPtr, iCathode, ieq);
  }
}

@inline
export function stampBjt(
  matPtr: usize,
  stride: i32,
  rhsPtr: usize,
  iCol: i32,
  iBase: i32,
  iEmit: i32,
  isPnp: bool,
  betaF: f64,
  betaR: f64,
  Is: f64,
  solPtr: usize,
  stampRhs: bool,
): void {
  const vCol = iCol >= 0 ? getF64(solPtr, iCol) : 0.0;
  const vBase = iBase >= 0 ? getF64(solPtr, iBase) : 0.0;
  const vEmit = iEmit >= 0 ? getF64(solPtr, iEmit) : 0.0;

  const sign: f64 = isPnp ? -1.0 : 1.0;
  let vbe = sign * (vBase - vEmit);
  if (vbe > 0.8) vbe = 0.8;
  if (vbe < -5.0) vbe = -5.0;

  let vbc = sign * (vBase - vCol);
  if (vbc > 0.8) vbc = 0.8;
  if (vbc < -5.0) vbc = -5.0;

  const expVbe = Math.exp(vbe / THERMAL_VOLTAGE_VT);
  const iF = Is * (expVbe - 1.0);
  const gF = (Is / THERMAL_VOLTAGE_VT) * expVbe;

  const expVbc = Math.exp(vbc / THERMAL_VOLTAGE_VT);
  const iR = Is * (expVbc - 1.0);
  const gR = (Is / THERMAL_VOLTAGE_VT) * expVbc;

  const gpi = gF / betaF + 1e-12;
  const gmu = gR / betaR + 1e-12;
  const gm = gF;
  const gmr = gR;

  // Base-emitter conductance gpi
  stampConductance(matPtr, stride, iBase, iEmit, gpi);
  // Base-collector conductance gmu
  stampConductance(matPtr, stride, iBase, iCol, gmu);

  // Forward transconductance gm * (Vb - Ve) from C to E
  if (iCol >= 0 && iBase >= 0) matAdd(matPtr, stride, iCol, iBase, gm);
  if (iCol >= 0 && iEmit >= 0) matAdd(matPtr, stride, iCol, iEmit, -gm);
  if (iEmit >= 0 && iBase >= 0) matAdd(matPtr, stride, iEmit, iBase, -gm);
  if (iEmit >= 0) matAdd(matPtr, stride, iEmit, iEmit, gm);

  // Reverse transconductance -gmr * (Vb - Vc) from C to E
  if (iCol >= 0 && iBase >= 0) matAdd(matPtr, stride, iCol, iBase, -gmr);
  if (iCol >= 0) matAdd(matPtr, stride, iCol, iCol, gmr);
  if (iEmit >= 0 && iBase >= 0) matAdd(matPtr, stride, iEmit, iBase, gmr);
  if (iEmit >= 0 && iCol >= 0) matAdd(matPtr, stride, iEmit, iCol, -gmr);

  if (stampRhs) {
    const ibe = iF / betaF;
    const ibc = iR / betaR;
    const ice = iF - iR;

    const ieqBe = sign * (ibe - gpi * vbe);
    const ieqBc = sign * (ibc - gmu * vbc);
    const ieqCe = sign * (ice - gm * vbe + gmr * vbc);

    if (iBase >= 0) vecAdd(rhsPtr, iBase, -(ieqBe + ieqBc));
    if (iCol >= 0) vecAdd(rhsPtr, iCol, -(ieqCe - ieqBc));
    if (iEmit >= 0) vecAdd(rhsPtr, iEmit, ieqBe + ieqCe);
  }
}

@inline
export function stampMosfet(
  matPtr: usize,
  stride: i32,
  rhsPtr: usize,
  iDrain: i32,
  iGate: i32,
  iSource: i32,
  isPmos: bool,
  absVth: f64,
  beta: f64,
  solPtr: usize,
  stampRhs: bool,
): void {
  const vDrain = iDrain >= 0 ? getF64(solPtr, iDrain) : 0.0;
  const vGate = iGate >= 0 ? getF64(solPtr, iGate) : 0.0;
  const vSource = iSource >= 0 ? getF64(solPtr, iSource) : 0.0;

  const vgs = isPmos ? vSource - vGate : vGate - vSource;
  const vds = isPmos ? vSource - vDrain : vDrain - vSource;
  const vov = vgs - absVth;

  let id: f64 = 0.0;
  let gm: f64 = 0.0;
  let gds: f64 = 1e-8;

  if (vov <= 0.0 || vds <= 0.0) {
    id = 0.0;
    gm = 0.0;
  } else if (vds < vov) {
    id = beta * (vov * vds - 0.5 * vds * vds);
    gm = beta * vds;
    gds += beta * (vov - vds);
  } else {
    id = 0.5 * beta * vov * vov;
    gm = beta * vov;
  }

  stampConductance(matPtr, stride, iDrain, iSource, gds);

  if (iDrain >= 0 && iGate >= 0) matAdd(matPtr, stride, iDrain, iGate, gm);
  if (iDrain >= 0 && iSource >= 0) matAdd(matPtr, stride, iDrain, iSource, -gm);
  if (iSource >= 0 && iGate >= 0) matAdd(matPtr, stride, iSource, iGate, -gm);
  if (iSource >= 0) matAdd(matPtr, stride, iSource, iSource, gm);

  if (stampRhs) {
    const ieq = id - gm * vgs - gds * vds;
    const ieqSigned = isPmos ? -ieq : ieq;
    if (iDrain >= 0) vecAdd(rhsPtr, iDrain, -ieqSigned);
    if (iSource >= 0) vecAdd(rhsPtr, iSource, ieqSigned);
  }
}

export function stampAllNonlinear(
  netPtr: usize,
  matPtr: usize,
  stride: i32,
  rhsPtr: usize,
  solPtr: usize,
  stampRhs: bool,
): void {
  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  const nAPtr = nlNAPtr(netPtr);
  const nBPtr = nlNBPtr(netPtr);
  const nCPtr = nlNCPtr(netPtr);
  const mpOffPtr = nlModelParamOffPtr(netPtr);
  const mpPtr = nlModelParamsPtr(netPtr);

  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    if (k == KIND_D) {
      const mOff = getI32(mpOffPtr, i);
      const Is = mOff >= 0 ? getF64(mpPtr, mOff + 0) : 1e-14;
      const nVt = mOff >= 0 ? getF64(mpPtr, mOff + 1) : THERMAL_VOLTAGE_VT;
      stampDiode(matPtr, stride, rhsPtr, getI32(nAPtr, i), getI32(nBPtr, i), Is, nVt, solPtr, stampRhs);
    } else if (k == KIND_Q) {
      const mOff = getI32(mpOffPtr, i);
      const isPnp = mOff >= 0 ? getF64(mpPtr, mOff + 0) != 0.0 : false;
      const betaF = mOff >= 0 ? getF64(mpPtr, mOff + 1) : 100.0;
      const betaR = mOff >= 0 ? getF64(mpPtr, mOff + 2) : 1.0;
      const Is = mOff >= 0 ? getF64(mpPtr, mOff + 3) : 1e-14;
      stampBjt(
        matPtr,
        stride,
        rhsPtr,
        getI32(nAPtr, i),
        getI32(nBPtr, i),
        getI32(nCPtr, i),
        isPnp,
        betaF,
        betaR,
        Is,
        solPtr,
        stampRhs,
      );
    } else if (k == KIND_M) {
      const mOff = getI32(mpOffPtr, i);
      const isPmos = mOff >= 0 ? getF64(mpPtr, mOff + 0) != 0.0 : false;
      const absVth = mOff >= 0 ? getF64(mpPtr, mOff + 1) : 0.7;
      const beta = mOff >= 0 ? getF64(mpPtr, mOff + 2) : 1e-3;
      stampMosfet(
        matPtr,
        stride,
        rhsPtr,
        getI32(nAPtr, i),
        getI32(nBPtr, i),
        getI32(nCPtr, i),
        isPmos,
        absVth,
        beta,
        solPtr,
        stampRhs,
      );
    }
  }
}

export function hasNonlinearDevices(netPtr: usize): bool {
  const numComps = nlNumComps(netPtr);
  const kindPtr = nlKindPtr(netPtr);
  for (let i: i32 = 0; i < numComps; i++) {
    const k = getKind(kindPtr, i);
    if (k == KIND_D || k == KIND_Q || k == KIND_M) return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic Waveform Evaluator
// ─────────────────────────────────────────────────────────────────────────────

export function evalWaveform(waveParamsPtr: usize, waveOff: i32, dcValue: f64, t: f64): f64 {
  if (waveOff < 0) return dcValue;

  const wKind = <i32>getF64(waveParamsPtr, waveOff);

  if (wKind == WAVE_PULSE) {
    const v1 = getF64(waveParamsPtr, waveOff + 1);
    const v2 = getF64(waveParamsPtr, waveOff + 2);
    const td = getF64(waveParamsPtr, waveOff + 3);
    const tr = getF64(waveParamsPtr, waveOff + 4);
    const tf = getF64(waveParamsPtr, waveOff + 5);
    const pw = getF64(waveParamsPtr, waveOff + 6);
    const per = getF64(waveParamsPtr, waveOff + 7);

    if (t < td) return v1;
    const tRel = per > 0.0 ? (t - td) % per : t - td;
    if (tRel < tr) {
      return tr > 0.0 ? v1 + (v2 - v1) * (tRel / tr) : v2;
    }
    if (tRel < tr + pw) {
      return v2;
    }
    if (tRel < tr + pw + tf) {
      const tFall = tRel - (tr + pw);
      return tf > 0.0 ? v2 - (v2 - v1) * (tFall / tf) : v1;
    }
    return v1;
  }

  if (wKind == WAVE_SINE) {
    const vo = getF64(waveParamsPtr, waveOff + 1);
    const va = getF64(waveParamsPtr, waveOff + 2);
    const freq = getF64(waveParamsPtr, waveOff + 3);
    const td = getF64(waveParamsPtr, waveOff + 4);
    const theta = getF64(waveParamsPtr, waveOff + 5);
    const phi = getF64(waveParamsPtr, waveOff + 6);

    const phiRad = (phi * Math.PI) / 180.0;
    if (t < td) return vo + va * Math.sin(phiRad);
    const edamp = theta != 0.0 ? Math.exp(-(t - td) * theta) : 1.0;
    const arg = 2.0 * Math.PI * freq * (t - td) + phiRad;
    return vo + va * edamp * Math.sin(arg);
  }

  if (wKind == WAVE_PWL) {
    const numPts = <i32>getF64(waveParamsPtr, waveOff + 1);
    if (numPts <= 0) return 0.0;
    const firstT = getF64(waveParamsPtr, waveOff + 2);
    const firstV = getF64(waveParamsPtr, waveOff + 3);
    if (t <= firstT) return firstV;
    const lastIdx = waveOff + 2 + (numPts - 1) * 2;
    const lastT = getF64(waveParamsPtr, lastIdx);
    const lastV = getF64(waveParamsPtr, lastIdx + 1);
    if (t >= lastT) return lastV;

    for (let i: i32 = 0; i < numPts - 1; i++) {
      const idx = waveOff + 2 + i * 2;
      const t1 = getF64(waveParamsPtr, idx);
      const v1 = getF64(waveParamsPtr, idx + 1);
      const t2 = getF64(waveParamsPtr, idx + 2);
      const v2 = getF64(waveParamsPtr, idx + 3);
      if (t >= t1 && t <= t2) {
        const dt = t2 - t1;
        if (dt == 0.0) return v2;
        const frac = (t - t1) / dt;
        return v1 + frac * (v2 - v1);
      }
    }
    return dcValue;
  }

  if (wKind == WAVE_EXP) {
    const v1 = getF64(waveParamsPtr, waveOff + 1);
    const v2 = getF64(waveParamsPtr, waveOff + 2);
    const td1 = getF64(waveParamsPtr, waveOff + 3);
    const tau1 = getF64(waveParamsPtr, waveOff + 4);
    const td2 = getF64(waveParamsPtr, waveOff + 5);
    const tau2 = getF64(waveParamsPtr, waveOff + 6);

    if (t <= td1) return v1;
    const d1 = tau1 > 1e-15 ? tau1 : 1e-15;
    const term1 = (v2 - v1) * (1.0 - Math.exp(-(t - td1) / d1));
    if (t <= td2) return v1 + term1;
    const d2 = tau2 > 1e-15 ? tau2 : 1e-15;
    const term2 = (v1 - v2) * (1.0 - Math.exp(-(t - td2) / d2));
    return v1 + term1 + term2;
  }

  if (wKind == WAVE_SFFM) {
    const vo = getF64(waveParamsPtr, waveOff + 1);
    const va = getF64(waveParamsPtr, waveOff + 2);
    const fc = getF64(waveParamsPtr, waveOff + 3);
    const modIndex = getF64(waveParamsPtr, waveOff + 4);
    const fs = getF64(waveParamsPtr, waveOff + 5);
    return vo + va * Math.sin(2.0 * Math.PI * fc * t + modIndex * Math.sin(2.0 * Math.PI * fs * t));
  }

  return dcValue;
}

