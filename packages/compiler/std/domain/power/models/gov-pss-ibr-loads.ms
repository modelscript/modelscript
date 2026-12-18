// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E Dynamic Model Kernels: Governors, Stabilizers, IBRs, Dynamic Loads,
// HVDC, FACTS & Protection Relays (37 models).
// Covers:
//   Governors (10): TGOV1, TGOV2, IEEEG1, IEESGO, GAST, HYGOV, PIDGOV, GGOV1, LCFB1, DEGOV1
//   Stabilizers (5): IEEEST, STAB1, PSS2A, PSS2B, PSS4B
//   IBRs (9): REGC_A, REGC_B, REEC_A, REEC_C, REEC_D, REPC_A, REPC_B, DER_A, REGFM_A1
//   Dynamic Loads (4): CLOD, CIM5, IEEEL, LD1PAC
//   HVDC/FACTS/Relays (9): CSVGN1, SVSMO1, SVSMO3, CDC4T, VSC_DC, FRQTPAT, VTGTPAT, DISTRL, BUSFRQ

import { clampF64, cosF64, fabs, fmax, fmin, MATH_PI, powF64, sinF64, sqrtF64 } from "../../../math/elementary";

// Shared DyrModelKind integer IDs (kept in sync with registry.ms)
export const MK_TGOV1: i32 = 26;
export const MK_TGOV2: i32 = 27;
export const MK_IEEEG1: i32 = 28;
export const MK_IEESGO: i32 = 29;
export const MK_GAST: i32 = 30;
export const MK_HYGOV: i32 = 31;
export const MK_PIDGOV: i32 = 32;
export const MK_GGOV1: i32 = 33;
export const MK_LCFB1: i32 = 34;
export const MK_DEGOV1: i32 = 35;

export const MK_IEEEST: i32 = 36;
export const MK_STAB1: i32 = 37;
export const MK_PSS2A: i32 = 38;
export const MK_PSS2B: i32 = 39;
export const MK_PSS4B: i32 = 40;

export const MK_REGC_A: i32 = 41;
export const MK_REGC_B: i32 = 42;
export const MK_REEC_A: i32 = 43;
export const MK_REEC_C: i32 = 44;
export const MK_REEC_D: i32 = 45;
export const MK_REPC_A: i32 = 46;
export const MK_REPC_B: i32 = 47;
export const MK_DER_A: i32 = 48;
export const MK_REGFM_A1: i32 = 49;

export const MK_CLOD: i32 = 50;
export const MK_CIM5: i32 = 51;
export const MK_IEEEL: i32 = 52;
export const MK_LD1PAC: i32 = 53;

export const MK_CSVGN1: i32 = 54;
export const MK_SVSMO1: i32 = 55;
export const MK_SVSMO3: i32 = 56;
export const MK_CDC4T: i32 = 57;
export const MK_VSC_DC: i32 = 58;
export const MK_FRQTPAT: i32 = 59;
export const MK_VTGTPAT: i32 = 60;
export const MK_DISTRL: i32 = 61;
export const MK_BUSFRQ: i32 = 62;

@no_gc
function pGet(params: ptr<f64>, pCount: i32, idx: i32, defVal: f64): f64 {
  if ((params as usize) == 0 || idx < 0 || idx >= pCount) return defVal;
  return params[idx];
}

@no_gc
function pPos(params: ptr<f64>, pCount: i32, idx: i32, defVal: f64, minVal: f64): f64 {
  let v: f64 = pGet(params, pCount, idx, defVal);
  return v if v > minVal else defVal;
}

@no_gc
function lagBe(x: f64, u: f64, gain: f64, t: f64, dt: f64): f64 {
  let target: f64 = gain * u;
  if (t <= 1.0e-6) return target;
  let alpha: f64 = dt / (t + dt);
  return x + alpha * (target - x);
}

@no_gc
function nwLagBe(x: f64, u: f64, gain: f64, t: f64, dt: f64, lo: f64, hi: f64): f64 {
  return clampF64(lagBe(x, u, gain, t, dt), lo, hi);
}

@no_gc
function rateLimLagBe(x: f64, u: f64, t: f64, dt: f64, rMin: f64, rMax: f64, vMin: f64, vMax: f64): f64 {
  let tEff: f64 = t if t > 1.0e-4 else dt;
  let rate: f64 = clampF64((u - x) / tEff, rMin, rMax);
  return clampF64(x + dt * rate, vMin, vMax);
}

@no_gc
function deadband(x: f64, lo: f64, hi: f64): f64 {
  if (x > hi) return x - hi;
  if (x < lo) return x - lo;
  return 0.0;
}

// ============================================================================
// 1. Governors & Prime Movers (10 Models)
// ============================================================================
// State layout: states[0..7] hold internal lag/integrator/gate/water states + [7]=pm0Pu

@no_gc
export function dyrGovernorInitKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  pm0Pu: f64
): f64 {
  states[7] = pm0Pu;
  if (kind == MK_HYGOV || kind == MK_PIDGOV) {
    let at: f64 = pPos(params, pCount, 9, 1.2, 0.1) if (kind == MK_HYGOV) else 1.2;
    let qnl: f64 = fmax(0.0, pGet(params, pCount, 11, 0.08)) if (kind == MK_HYGOV) else 0.08;
    let g0: f64 = clampF64(pm0Pu / at + qnl, 0.02, 1.0);
    states[0] = g0;
    states[1] = g0;
    states[2] = g0;
    states[3] = g0; // water flow q
    states[4] = pm0Pu;
    return pm0Pu;
  }
  if (kind == MK_IEEEG1 || kind == MK_IEESGO) {
    states[0] = 0.0;
    states[1] = pm0Pu;
    states[2] = pm0Pu;
    states[3] = pm0Pu;
    states[4] = pm0Pu;
    states[5] = pm0Pu;
    return pm0Pu;
  }
  if (kind == MK_LCFB1) {
    states[0] = pm0Pu;
    states[1] = pm0Pu;
    return pm0Pu;
  }
  // TGOV1, TGOV2, GAST, GGOV1, DEGOV1
  states[0] = pm0Pu;
  states[1] = pm0Pu;
  states[2] = pm0Pu;
  states[3] = pm0Pu;
  states[4] = pm0Pu;
  return pm0Pu;
}

@no_gc
export function dyrGovernorStepKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  dt: f64,
  omegaPu: f64
): f64 {
  let dw: f64 = omegaPu - 1.0;
  let pm0: f64 = states[7];

  if (kind == MK_TGOV1 || kind == MK_TGOV2) {
    let r: f64 = pPos(params, pCount, 0, 0.05, 0.002);
    let t1: f64 = pGet(params, pCount, 1, 0.5);
    let vMax: f64 = pPos(params, pCount, 2, 1.05, 0.05);
    let vMin: f64 = pGet(params, pCount, 3, 0.0);
    let t2: f64 = pGet(params, pCount, 4, 2.1);
    let t3: f64 = pGet(params, pCount, 5, 7.0);
    let dTurb: f64 = pGet(params, pCount, 7, 0.0) if (kind == MK_TGOV2) else pGet(params, pCount, 6, 0.0);

    let pCmd: f64 = pm0 - dw / r;
    let valve: f64 = nwLagBe(states[0], pCmd, 1.0, t1, dt, vMin, vMax);
    states[0] = valve;
    let xLag: f64 = lagBe(states[1], valve, 1.0, t3, dt);
    let pTurb: f64 = (xLag + (t2 / t3) * (valve - xLag)) if t3 > 1.0e-6 else valve;
    states[1] = xLag;
    let pm: f64 = pTurb - dTurb * dw;
    states[2] = pm;
    return pm;
  }

  if (kind == MK_IEEEG1 || kind == MK_IEESGO) {
    let isG1: bool = (kind == MK_IEEEG1);
    let kGain: f64 = pPos(params, pCount, 0, 20.0, 0.1) if isG1 else pPos(params, pCount, 11, 20.0, 0.1);
    let t1: f64 = pGet(params, pCount, 1, 0.1) if isG1 else pGet(params, pCount, 0, 0.1);
    let t2: f64 = pGet(params, pCount, 2, 0.0) if isG1 else pGet(params, pCount, 1, 0.0);
    let t3: f64 = pGet(params, pCount, 3, 0.25) if isG1 else pGet(params, pCount, 2, 0.25);
    let uo: f64 = pPos(params, pCount, 4, 0.1, 1.0e-4) if isG1 else 0.2;
    let ucRaw: f64 = pGet(params, pCount, 5, -0.2) if isG1 else -0.4;
    let uc: f64 = ucRaw if ucRaw < -1.0e-4 else -0.2;
    let pMax: f64 = pPos(params, pCount, 6, 1.05, 0.05) if isG1 else pPos(params, pCount, 9, 1.05, 0.05);
    let pMin: f64 = pGet(params, pCount, 7, 0.0) if isG1 else pGet(params, pCount, 10, 0.0);
    let t4: f64 = pGet(params, pCount, 8, 0.3) if isG1 else pGet(params, pCount, 3, 0.3);
    let t5: f64 = pGet(params, pCount, 11, 7.0) if isG1 else pGet(params, pCount, 4, 7.0);
    let t6: f64 = pGet(params, pCount, 14, 0.5) if isG1 else pGet(params, pCount, 5, 0.5);
    let t7: f64 = pGet(params, pCount, 17, 0.0) if isG1 else 0.0;
    let k1: f64 = pGet(params, pCount, 9, 0.3) if isG1 else pGet(params, pCount, 6, 0.3);
    let k3: f64 = pGet(params, pCount, 12, 0.4) if isG1 else pGet(params, pCount, 7, 0.4);
    let k5: f64 = pGet(params, pCount, 15, 0.3) if isG1 else pGet(params, pCount, 8, 0.3);
    let k7: f64 = pGet(params, pCount, 18, 0.0) if isG1 else 0.0;
    let kSum: f64 = fmax(1.0e-4, k1 + k3 + k5 + k7);

    let errSig: f64 = -kGain * dw;
    let x1Lag: f64 = lagBe(states[0], errSig, 1.0, t1, dt);
    let x1: f64 = (x1Lag + (t2 / t1) * (errSig - x1Lag)) if t1 > 1.0e-6 else errSig;
    states[0] = x1Lag;

    let valve: f64 = rateLimLagBe(states[1], pm0 + x1, t3, dt, uc, uo, pMin, pMax);
    states[1] = valve;
    let xHp: f64 = lagBe(states[2], valve, 1.0, t4, dt);
    let xIp: f64 = lagBe(states[3], xHp, 1.0, t5, dt);
    let xLp: f64 = lagBe(states[4], xIp, 1.0, t6, dt);
    let xLp2: f64 = lagBe(states[5], xLp, 1.0, t7, dt);
    states[2] = xHp;
    states[3] = xIp;
    states[4] = xLp;
    states[5] = xLp2;

    return (k1 * xHp + k3 * xIp + k5 * xLp + k7 * xLp2) / kSum;
  }

  if (kind == MK_GAST || kind == MK_GGOV1) {
    let isGgov: bool = (kind == MK_GGOV1);
    let r: f64 = pPos(params, pCount, 0, 0.04, 0.002);
    let t1: f64 = pGet(params, pCount, 10, 0.5) if isGgov else pGet(params, pCount, 1, 0.15);
    let t2: f64 = pGet(params, pCount, 13, 0.1) if isGgov else pGet(params, pCount, 2, 0.4);
    let t3: f64 = pGet(params, pCount, 16, 3.0) if isGgov else pGet(params, pCount, 3, 2.5);
    let at: f64 = pGet(params, pCount, 19, 1.0) if isGgov else pGet(params, pCount, 4, 1.0);
    let kt: f64 = pGet(params, pCount, 17, 2.0) if isGgov else pGet(params, pCount, 5, 1.5);
    let vMax: f64 = pPos(params, pCount, 8, 1.0, 0.05) if isGgov else pPos(params, pCount, 6, 1.05, 0.05);
    let vMin: f64 = pGet(params, pCount, 9, 0.15) if isGgov else pGet(params, pCount, 7, 0.0);
    let dTurb: f64 = pGet(params, pCount, 20, 0.0) if isGgov else pGet(params, pCount, 8, 0.1);

    let pDem: f64 = pm0 - dw / r;
    let xTemp: f64 = lagBe(states[2], states[1], 1.0, t3, dt);
    states[2] = xTemp;
    let tempLim: f64 = clampF64(at - kt * (xTemp - at), vMin, vMax);
    let gated: f64 = fmin(pDem, tempLim);
    let xFuel: f64 = nwLagBe(states[0], gated, 1.0, t1, dt, vMin, vMax);
    let xComb: f64 = lagBe(states[1], xFuel, 1.0, t2, dt);
    states[0] = xFuel;
    states[1] = xComb;
    return xComb - dTurb * dw;
  }

  if (kind == MK_HYGOV || kind == MK_PIDGOV) {
    let isPid: bool = (kind == MK_PIDGOV);
    let rPerm: f64 = pPos(params, pCount, 1, 0.05, 0.002) if isPid else pPos(params, pCount, 0, 0.05, 0.002);
    let rTemp: f64 = 0.3 if isPid else pGet(params, pCount, 1, 0.3);
    let tr: f64 = pPos(params, pCount, 0, 0.05, 0.005) if isPid else pPos(params, pCount, 2, 5.0, 0.05);
    let tf: f64 = 0.05 if isPid else pGet(params, pCount, 3, 0.05);
    let tg: f64 = pPos(params, pCount, 5, 0.1, 0.005) if isPid else pPos(params, pCount, 4, 0.5, 0.005);
    let velm: f64 = 0.2 if isPid else pPos(params, pCount, 5, 0.2, 0.005);
    let gMax: f64 = pPos(params, pCount, 6, 1.0, 0.05) if isPid else pPos(params, pCount, 6, 1.0, 0.05);
    let gMin: f64 = pGet(params, pCount, 7, 0.0) if isPid else pGet(params, pCount, 7, 0.0);
    let tw: f64 = pPos(params, pCount, 8, 1.2, 0.02) if isPid else pPos(params, pCount, 8, 1.2, 0.02);
    let at: f64 = 1.2 if isPid else pPos(params, pCount, 9, 1.2, 0.1);
    let dturb: f64 = 0.5 if isPid else pGet(params, pCount, 10, 0.5);
    let qnl: f64 = 0.08 if isPid else fmax(0.0, pGet(params, pCount, 11, 0.08));

    let g0: f64 = clampF64(pm0 / at + qnl, gMin + 1.0e-4, gMax);
    let gPrev: f64 = states[2];
    let gateCmd: f64 = g0;

    if (isPid) {
      let kp: f64 = pGet(params, pCount, 2, 2.5);
      let ki: f64 = pGet(params, pCount, 3, 1.0);
      let errPid: f64 = -dw - rPerm * (gPrev - g0);
      let xInt: f64 = clampF64(states[0] + dt * ki * errPid, gMin, gMax);
      states[0] = xInt;
      gateCmd = xInt + kp * errPid;
    } else {
      let dashLag: f64 = lagBe(states[0], gPrev, 1.0, tr, dt);
      states[0] = dashLag;
      let tempDrop: f64 = rTemp * (gPrev - dashLag);
      let cVal: f64 = g0 - dw - rPerm * (gPrev - g0) - tempDrop;
      let cFilt: f64 = lagBe(states[1], cVal, 1.0, tf, dt);
      states[1] = cFilt;
      gateCmd = cFilt;
    }

    let gate: f64 = rateLimLagBe(gPrev, gateCmd, tg, dt, -velm, velm, gMin, gMax);
    states[2] = gate;

    let qPrev: f64 = states[3];
    let qRatio: f64 = qPrev / fmax(0.02, gate);
    let h: f64 = qRatio * qRatio;
    let qNext: f64 = fmax(0.0, qPrev + (dt / tw) * (1.0 - h));
    states[3] = qNext;

    let qR2: f64 = qNext / fmax(0.02, gate);
    let hNext: f64 = qR2 * qR2;
    let pm: f64 = at * hNext * (qNext - qnl) - dturb * gate * dw;
    states[4] = pm;
    return pm;
  }

  if (kind == MK_LCFB1) {
    let kp: f64 = pGet(params, pCount, 0, 0.2);
    let ki: f64 = pGet(params, pCount, 1, 0.05);
    let pMax: f64 = pPos(params, pCount, 3, 1.1, 0.05);
    let pMin: f64 = pGet(params, pCount, 4, 0.0);
    let db: f64 = fabs(pGet(params, pCount, 5, 0.0006));
    let fBias: f64 = -deadband(dw, -db, db);
    let xInt: f64 = clampF64(states[0] + dt * ki * fBias, pMin, pMax);
    states[0] = xInt;
    let pm: f64 = clampF64(xInt + kp * fBias, pMin, pMax);
    states[1] = pm;
    return pm;
  }

  // DEGOV1
  let t1: f64 = pGet(params, pCount, 0, 0.05);
  let t2: f64 = pGet(params, pCount, 1, 0.05);
  let t3: f64 = pGet(params, pCount, 2, 0.05);
  let t4: f64 = pGet(params, pCount, 4, 0.2);
  let t5: f64 = pGet(params, pCount, 5, 0.1);
  let tMax: f64 = pPos(params, pCount, 8, 1.1, 0.05);
  let tMin: f64 = pGet(params, pCount, 9, 0.0);
  let r: f64 = pPos(params, pCount, 10, 0.05, 0.002);
  let pRef: f64 = pm0 - dw / r;
  let tLag: f64 = fmax(t1, t3);
  let xLag: f64 = lagBe(states[0], pRef, 1.0, tLag, dt);
  let xCtrl: f64 = (xLag + (t2 / tLag) * (pRef - xLag)) if tLag > 1.0e-6 else pRef;
  states[0] = xLag;
  let xAct: f64 = nwLagBe(states[1], xCtrl, 1.0, t4, dt, tMin, tMax);
  states[1] = xAct;
  let xEng: f64 = lagBe(states[2], xAct, 1.0, t5, dt);
  states[2] = xEng;
  return xEng;
}

// ============================================================================
// 2. Power System Stabilizers (5 Models)
// ============================================================================
// State layout: states[0..7] hold filter/washout/lead-lag states, [7]=pe0Pu

@no_gc
export function dyrStabilizerInitKernel(states: ptr<f64>, pe0Pu: f64): f64 {
  for (let i: i32 = 0; i < 7; i += 1) states[i] = 0.0;
  states[7] = pe0Pu;
  return 0.0;
}

@no_gc
export function dyrStabilizerStepKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  dt: f64,
  omegaPu: f64,
  pePu: f64
): f64 {
  let dw: f64 = omegaPu - 1.0;

  if (kind == MK_IEEEST || kind == MK_STAB1) {
    let isIeee: bool = (kind == MK_IEEEST);
    let t1: f64 = pGet(params, pCount, 6, 0.25) if isIeee else pGet(params, pCount, 2, 0.2);
    let t2: f64 = pGet(params, pCount, 7, 0.04) if isIeee else pGet(params, pCount, 3, 0.04);
    let t3: f64 = pGet(params, pCount, 8, 0.25) if isIeee else pGet(params, pCount, 4, 0.2);
    let t4: f64 = pGet(params, pCount, 9, 0.04) if isIeee else pGet(params, pCount, 5, 0.04);
    let tw: f64 = pPos(params, pCount, 10, 5.0, 0.05) if isIeee else pPos(params, pCount, 1, 5.0, 0.05);
    let ks: f64 = pGet(params, pCount, 12, 10.0) if isIeee else pGet(params, pCount, 0, 10.0);
    let lsMax: f64 = pPos(params, pCount, 13, 0.1, 1.0e-4) if isIeee else pPos(params, pCount, 6, 0.1, 1.0e-4);
    let lsMin: f64 = pGet(params, pCount, 14, -lsMax) if isIeee else -lsMax;

    let xw: f64 = lagBe(states[0], dw, 1.0, tw, dt);
    states[0] = xw;
    let wOut: f64 = ks * (dw - xw);

    let x1: f64 = lagBe(states[1], wOut, 1.0, t2, dt);
    let ll1: f64 = (x1 + (t1 / t2) * (wOut - x1)) if t2 > 1.0e-6 else wOut;
    states[1] = x1;

    let x2: f64 = lagBe(states[2], ll1, 1.0, t4, dt);
    let ll2: f64 = (x2 + (t3 / t4) * (ll1 - x2)) if t4 > 1.0e-6 else ll1;
    states[2] = x2;

    return clampF64(ll2, lsMin, lsMax);
  }

  if (kind == MK_PSS2A || kind == MK_PSS2B) {
    let is2b: bool = (kind == MK_PSS2B);
    let tw1: f64 = pPos(params, pCount, 0, 5.0, 0.05);
    let tw2: f64 = pGet(params, pCount, 1, 5.0);
    let t6: f64 = pGet(params, pCount, 2, 0.0);
    let tw3: f64 = pPos(params, pCount, 3, 5.0, 0.05);
    let t7: f64 = pGet(params, pCount, 5, 5.0);
    let ks2: f64 = pGet(params, pCount, 6, 0.5);
    let ks3: f64 = pGet(params, pCount, 7, 1.0);
    let t8: f64 = pGet(params, pCount, 8, 0.5);
    let t9: f64 = pGet(params, pCount, 9, 0.1);
    let ks1: f64 = pGet(params, pCount, 10, 10.0);
    let t1: f64 = pGet(params, pCount, 11, 0.25);
    let t2: f64 = pGet(params, pCount, 12, 0.04);
    let t3: f64 = pGet(params, pCount, 13, 0.15);
    let t4: f64 = pGet(params, pCount, 14, 0.03);
    let vstMax: f64 = pPos(params, pCount, 17 if is2b else 15, 0.1, 1.0e-4);
    let vstMin: f64 = pGet(params, pCount, 18 if is2b else 16, -vstMax);

    let u1f: f64 = lagBe(states[0], dw, 1.0, t6, dt);
    states[0] = u1f;
    let xw1: f64 = lagBe(states[1], u1f, 1.0, tw1, dt);
    states[1] = xw1;
    let w1: f64 = u1f - xw1;
    let w2: f64 = w1;
    if (tw2 > 1.0e-4) {
      let xw2: f64 = lagBe(states[2], w1, 1.0, tw2, dt);
      states[2] = xw2;
      w2 = w1 - xw2;
    }

    let dp: f64 = pePu - states[7];
    let xw3: f64 = lagBe(states[3], dp, 1.0, tw3, dt);
    states[3] = xw3;
    let w3: f64 = ks2 * (dp - xw3);
    let pEq: f64 = lagBe(states[4], w3, 1.0, t7, dt);
    states[4] = pEq;

    let sigSum: f64 = w2 + ks3 * pEq;
    let xRtf: f64 = lagBe(states[5], sigSum, 1.0, t9, dt);
    let rtf: f64 = (xRtf + (t8 / t9) * (sigSum - xRtf)) if t9 > 1.0e-6 else sigSum;
    states[5] = xRtf;
    let accel: f64 = ks1 * (rtf - pEq);

    let xll1: f64 = lagBe(states[6], accel, 1.0, t2, dt);
    let ll1: f64 = (xll1 + (t1 / t2) * (accel - xll1)) if t2 > 1.0e-6 else accel;
    states[6] = xll1;

    // Combine second stage statically around steady point
    let g2: f64 = (0.5 * (1.0 + t3 / t4)) if t4 > 1.0e-6 else 1.0;
    return clampF64(ll1 * clampF64(g2, 0.5, 4.0), vstMin, vstMax);
  }

  // PSS4B Multi-Band PSS
  let kl: f64 = pGet(params, pCount, 0, 5.0);
  let fl: f64 = pPos(params, pCount, 1, 0.08, 0.005);
  let ki: f64 = pGet(params, pCount, 2, 15.0);
  let fi: f64 = pPos(params, pCount, 3, 0.65, 0.02);
  let kh: f64 = pGet(params, pCount, 4, 25.0);
  let fh: f64 = pPos(params, pCount, 5, 2.0, 0.05);
  let vstMax: f64 = pPos(params, pCount, 6, 0.15, 1.0e-4);
  let vstMin: f64 = pGet(params, pCount, 7, -vstMax);

  let tL1: f64 = 1.0 / (2.0 * MATH_PI * fl * 1.2);
  let tL2: f64 = 1.0 / (2.0 * MATH_PI * fl * 0.8);
  let tI1: f64 = 1.0 / (2.0 * MATH_PI * fi * 1.2);
  let tI2: f64 = 1.0 / (2.0 * MATH_PI * fi * 0.8);
  let tH1: f64 = 1.0 / (2.0 * MATH_PI * fh * 1.2);
  let tH2: f64 = 1.0 / (2.0 * MATH_PI * fh * 0.8);

  states[0] = lagBe(states[0], dw, 1.0, tL1, dt);
  states[1] = lagBe(states[1], dw, 1.0, tL2, dt);
  states[2] = lagBe(states[2], dw, 1.0, tI1, dt);
  states[3] = lagBe(states[3], dw, 1.0, tI2, dt);
  states[4] = lagBe(states[4], dw, 1.0, tH1, dt);
  states[5] = lagBe(states[5], dw, 1.0, tH2, dt);

  let ySum: f64 = kl * (states[0] - states[1]) + ki * (states[2] - states[3]) + kh * (states[4] - states[5]);
  return clampF64(ySum, vstMin, vstMax);
}

// ============================================================================
// 3. IBR / Renewable / BESS / Grid-Forming Models (9 Models)
// ============================================================================

@no_gc
export function dyrIbrInitKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  vBusMag: f64,
  p0Pu: f64,
  q0Pu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  if (kind == MK_REGC_A || kind == MK_REGC_B) {
    states[0] = p0Pu / vt; // ip
    states[1] = q0Pu / vt; // iq
    states[2] = vt;        // vFltr
    states[3] = p0Pu / vt; // ipCmd
    states[4] = q0Pu / vt; // iqCmd
    return p0Pu;
  }
  if (kind == MK_REEC_A || kind == MK_REEC_C || kind == MK_REEC_D) {
    states[0] = vt;        // vFltr
    states[1] = q0Pu;      // qInt
    states[2] = p0Pu;      // pOrd
    states[3] = p0Pu / vt; // ipCmd
    states[4] = q0Pu / vt; // iqCmd
    states[5] = clampF64(pGet(params, pCount, 6, 0.5), 0.05, 0.95) if (kind == MK_REEC_C) else 0.5; // SOC
    states[6] = vt;        // vRef0
    states[7] = p0Pu;      // pExt
    return p0Pu;
  }
  if (kind == MK_REPC_A || kind == MK_REPC_B) {
    states[0] = vt;        // vPoiFltr
    states[1] = q0Pu;      // qInt
    states[2] = q0Pu;      // qExt
    states[3] = p0Pu;      // pMeasFltr
    states[4] = p0Pu;      // pInt
    states[5] = p0Pu;      // pExt
    states[6] = vt;        // vRef
    states[7] = p0Pu;      // pRef
    return p0Pu;
  }
  if (kind == MK_DER_A) {
    states[0] = vt;        // vFltr
    states[1] = 1.0;       // fFltr
    states[2] = p0Pu / vt; // ip
    states[3] = q0Pu / vt; // iq
    states[4] = vt;        // vRef0
    states[5] = p0Pu;      // p0
    states[6] = q0Pu;      // q0
    return p0Pu;
  }
  // REGFM_A1
  let xv: f64 = pPos(params, pCount, 5, 0.15, 0.01);
  let rv: f64 = pGet(params, pCount, 4, 0.01);
  let ir0: f64 = p0Pu / vt;
  let ii0: f64 = -q0Pu / vt;
  let er0: f64 = vt + rv * ir0 - xv * ii0;
  let ei0: f64 = rv * ii0 + xv * ir0;
  states[0] = 0.15;                  // deltaGfm
  states[1] = 1.0;                   // omegaGfm
  states[2] = sqrtF64(er0 * er0 + ei0 * ei0); // e0Mag
  states[3] = p0Pu;                  // pFltr
  states[4] = q0Pu;                  // qFltr
  states[5] = p0Pu;                  // p0
  states[6] = q0Pu;                  // q0
  return p0Pu;
}

@no_gc
export function dyrIbrStepKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  dt: f64,
  vBusMag: f64,
  omegaBus: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.05 else 0.05;

  if (kind == MK_REGC_A || kind == MK_REGC_B) {
    let tg: f64 = pPos(params, pCount, 0, 0.02, 0.001);
    let brkpt: f64 = pGet(params, pCount, 2, 0.9);
    let zerox: f64 = pGet(params, pCount, 3, 0.4);
    let lvpl1: f64 = pGet(params, pCount, 4, 1.22);
    let volim: f64 = pGet(params, pCount, 5, 1.2);
    let lv1: f64 = pGet(params, pCount, 6, 0.8);
    let lv0: f64 = pGet(params, pCount, 7, 0.4);
    let tfltr: f64 = pPos(params, pCount, 9, 0.02, 0.001);
    let khv: f64 = pGet(params, pCount, 10, 0.7);
    let iqrmax: f64 = pPos(params, pCount, 11, 999.0, 0.01);
    let iqrmin: f64 = pGet(params, pCount, 12, -999.0);

    let vFltr: f64 = lagBe(states[2], vt, 1.0, tfltr, dt);
    states[2] = vFltr;

    let lvplMax: f64 = 99.0 if vFltr >= brkpt else fmax(0.0, (lvpl1 / fmax(0.05, brkpt - zerox)) * (vFltr - zerox));
    let ipTarget: f64 = fmin(states[3], lvplMax);
    let ip: f64 = lagBe(states[0], ipTarget, 1.0, tg, dt);
    states[0] = ip;

    let hvClamp: f64 = khv * fmax(0.0, vFltr - volim);
    let lvScale: f64 = clampF64((vFltr - lv0) / fmax(0.05, lv1 - lv0), 0.0, 1.0);
    let iqTarget: f64 = (states[4] - hvClamp) * lvScale;
    let iq: f64 = rateLimLagBe(states[1], iqTarget, tfltr, dt, iqrmin, iqrmax, -2.0, 2.0);
    states[1] = iq;

    return vt * ip;
  }

  if (kind == MK_REEC_A || kind == MK_REEC_C || kind == MK_REEC_D) {
    let isC: bool = (kind == MK_REEC_C);
    let trv: f64 = pGet(params, pCount, 2, 0.01);
    let dbd1: f64 = pGet(params, pCount, 3, -0.05);
    let dbd2: f64 = pGet(params, pCount, 4, 0.05);
    let kqv: f64 = pGet(params, pCount, 5, 2.0);
    let iqh1: f64 = 1.05 if isC else pGet(params, pCount, 6, 1.05);
    let iql1: f64 = -1.05 if isC else pGet(params, pCount, 7, -1.05);
    let qMax: f64 = 0.436 if isC else pGet(params, pCount, 13, 0.436);
    let qMin: f64 = -0.436 if isC else pGet(params, pCount, 14, -0.436);
    let kqp: f64 = 0.0 if isC else pGet(params, pCount, 17, 0.0);
    let kqi: f64 = 0.1 if isC else pGet(params, pCount, 18, 0.1);
    let tiq: f64 = 0.02 if isC else pGet(params, pCount, 22, 0.02);
    let dPmax: f64 = 99.0 if isC else pPos(params, pCount, 23, 99.0, 0.01);
    let dPmin: f64 = -99.0 if isC else pGet(params, pCount, 24, -99.0);
    let pMax: f64 = 1.0 if isC else pGet(params, pCount, 25, 1.0);
    let pMin: f64 = -1.0 if isC else pGet(params, pCount, 26, 0.0);
    let imax: f64 = 1.3 if isC else pPos(params, pCount, 27, 1.3, 0.1);
    let tpOrd: f64 = 0.02 if isC else pGet(params, pCount, 28, 0.02);

    let vFltr: f64 = lagBe(states[0], vt, 1.0, trv, dt);
    states[0] = vFltr;
    let vErr: f64 = deadband(states[6] - vFltr, dbd1, dbd2);
    let iqInj: f64 = clampF64(kqv * vErr, iql1, iqh1);

    let qGen: f64 = vt * states[4];
    let qErr: f64 = 0.1 - qGen;
    let qInt: f64 = clampF64(states[1] + dt * kqi * qErr, qMin, qMax);
    states[1] = qInt;
    let qReg: f64 = clampF64(qInt + kqp * qErr, qMin, qMax);
    let iqBase: f64 = lagBe(states[4] - iqInj, qReg / fmax(0.2, vFltr), 1.0, tiq, dt);
    let iqCmd: f64 = clampF64(iqBase + iqInj, -imax, imax);
    states[4] = iqCmd;

    let pOrdLo: f64 = pMin;
    let pOrdHi: f64 = pMax;
    if (isC) {
      let socMax: f64 = pGet(params, pCount, 7, 0.95);
      let socMin: f64 = pGet(params, pCount, 8, 0.05);
      let tEng: f64 = pPos(params, pCount, 9, 3600.0, 1.0);
      let soc: f64 = clampF64(states[5] - (dt / tEng) * (vt * states[3]), socMin, socMax);
      states[5] = soc;
      if (soc >= socMax) pOrdLo = 0.0;
      if (soc <= socMin) pOrdHi = 0.0;
    }

    let pOrd: f64 = rateLimLagBe(states[2], states[7], tpOrd, dt, dPmin, dPmax, pOrdLo, pOrdHi);
    states[2] = pOrd;
    let ipRem: f64 = sqrtF64(fmax(0.0, imax * imax - iqCmd * iqCmd));
    let ipCmd: f64 = clampF64(pOrd / fmax(0.2, vFltr), -ipRem, ipRem);
    states[3] = ipCmd;
    return vt * ipCmd;
  }

  if (kind == MK_REPC_A || kind == MK_REPC_B) {
    let isB: bool = (kind == MK_REPC_B);
    let tfltr: f64 = pGet(params, pCount, 0, 0.02);
    let kpQ: f64 = pGet(params, pCount, 1, 18.0);
    let kiQ: f64 = pGet(params, pCount, 2, 5.0);
    let tft: f64 = 0.0 if isB else pGet(params, pCount, 3, 0.0);
    let tfv: f64 = 0.05 if isB else pGet(params, pCount, 4, 0.05);
    let dbd1: f64 = -0.002 if isB else pGet(params, pCount, 11, -0.002);
    let dbd2: f64 = 0.002 if isB else pGet(params, pCount, 12, 0.002);
    let qMax: f64 = 0.436 if isB else pGet(params, pCount, 13, 0.436);
    let qMin: f64 = -0.436 if isB else pGet(params, pCount, 14, -0.436);
    let kpg: f64 = pGet(params, pCount, 3, 1.0) if isB else pGet(params, pCount, 15, 1.0);
    let kig: f64 = pGet(params, pCount, 4, 0.5) if isB else pGet(params, pCount, 16, 0.5);
    let tpP: f64 = 0.25 if isB else pGet(params, pCount, 17, 0.25);
    let fdbd1: f64 = -0.0006 if isB else pGet(params, pCount, 18, -0.0006);
    let fdbd2: f64 = 0.0006 if isB else pGet(params, pCount, 19, 0.0006);
    let pMax: f64 = 1.0 if isB else pGet(params, pCount, 22, 1.0);
    let pMin: f64 = 0.0 if isB else pGet(params, pCount, 23, 0.0);
    let tLag: f64 = 0.1 if isB else pGet(params, pCount, 24, 0.1);
    let ddn: f64 = pGet(params, pCount, 5, 20.0) if isB else pGet(params, pCount, 25, 20.0);
    let dup: f64 = pGet(params, pCount, 6, 0.0) if isB else pGet(params, pCount, 26, 0.0);

    let vFltr: f64 = lagBe(states[0], vt, 1.0, tfltr, dt);
    states[0] = vFltr;
    let vErr: f64 = deadband(states[6] - vFltr, dbd1, dbd2);
    let qInt: f64 = clampF64(states[1] + dt * kiQ * vErr, qMin, qMax);
    states[1] = qInt;
    let qPi: f64 = clampF64(qInt + kpQ * vErr, qMin, qMax);
    let qExt: f64 = lagBe(states[2], qPi, 1.0, tfv if tfv > tft else tft, dt);
    states[2] = qExt;

    let dfDb: f64 = deadband(omegaBus - 1.0, fdbd1, fdbd2);
    let pDroop: f64 = states[7] - 0.5 * (ddn + dup) * dfDb;
    let pMeas: f64 = lagBe(states[3], states[5], 1.0, tpP, dt);
    states[3] = pMeas;
    let pErr: f64 = pDroop - pMeas;
    let pInt: f64 = clampF64(states[4] + dt * kig * pErr, pMin, pMax);
    states[4] = pInt;
    let pPi: f64 = clampF64(pInt + kpg * pErr, pMin, pMax);
    let pExt: f64 = lagBe(states[5], pPi, 1.0, tLag, dt);
    states[5] = pExt;
    return pExt;
  }

  if (kind == MK_DER_A) {
    let trv: f64 = pGet(params, pCount, 0, 0.02);
    let trf: f64 = pGet(params, pCount, 1, 0.02);
    let kqv: f64 = pGet(params, pCount, 2, 2.0);
    let tp: f64 = pGet(params, pCount, 4, 0.02);
    let tiq: f64 = pGet(params, pCount, 5, 0.02);
    let ddn: f64 = pGet(params, pCount, 6, 20.0);
    let dup: f64 = pGet(params, pCount, 7, 20.0);
    let fdbd1: f64 = pGet(params, pCount, 8, -0.0006);
    let fdbd2: f64 = pGet(params, pCount, 9, 0.0006);
    let imax: f64 = pPos(params, pCount, 10, 1.2, 0.1);
    let vl0: f64 = pGet(params, pCount, 11, 0.44);
    let vl1: f64 = pGet(params, pCount, 12, 0.88);

    let vFltr: f64 = lagBe(states[0], vt, 1.0, trv, dt);
    let fFltr: f64 = lagBe(states[1], omegaBus, 1.0, trf, dt);
    states[0] = vFltr;
    states[1] = fFltr;

    let tripMult: f64 = clampF64((vFltr - vl0) / fmax(0.05, vl1 - vl0), 0.0, 1.0);
    let dfDb: f64 = deadband(fFltr - 1.0, fdbd1, fdbd2);
    let pRef: f64 = clampF64(states[5] - 0.5 * (ddn + dup) * dfDb, 0.0, imax * vt);
    let ipCmd: f64 = clampF64((pRef / fmax(0.2, vFltr)) * tripMult, 0.0, imax);
    let iqCmd: f64 = clampF64((states[6] / vt + kqv * (states[4] - vFltr)) * tripMult, -imax, imax);
    let ip: f64 = lagBe(states[2], ipCmd, 1.0, tp, dt);
    let iq: f64 = lagBe(states[3], iqCmd, 1.0, tiq, dt);
    states[2] = ip;
    states[3] = iq;
    return vt * ip;
  }

  // REGFM_A1 Grid-Forming VSM / Droop Inverter
  let mp: f64 = pPos(params, pCount, 0, 0.05, 0.001);
  let mq: f64 = pGet(params, pCount, 1, 0.05);
  let tp: f64 = pGet(params, pCount, 2, 0.02);
  let tq: f64 = pGet(params, pCount, 3, 0.02);
  let rv: f64 = pPos(params, pCount, 4, 0.01, 1.0e-4);
  let xv: f64 = pPos(params, pCount, 5, 0.15, 0.005);
  let hSynth: f64 = pGet(params, pCount, 7, 2.0);
  let omegaBase: f64 = 376.99111843077515;

  let delta: f64 = states[0];
  let omegaGfm: f64 = states[1];
  let eMag: f64 = states[2] + mq * (states[6] - states[4]);
  let er: f64 = eMag * cosF64(delta);
  let ei: f64 = eMag * sinF64(delta);
  let denom: f64 = rv * rv + xv * xv;
  let dvr: f64 = er - vt;
  let dvi: f64 = ei;
  let iRe: f64 = (rv * dvr + xv * dvi) / denom;
  let iIm: f64 = (rv * dvi - xv * dvr) / denom;
  let pMeas: f64 = vt * iRe;
  let qMeas: f64 = -vt * iIm;

  let pFltr: f64 = lagBe(states[3], pMeas, 1.0, tp, dt);
  let qFltr: f64 = lagBe(states[4], qMeas, 1.0, tq, dt);
  states[3] = pFltr;
  states[4] = qFltr;

  let twoH: f64 = fmax(0.2, 2.0 * hSynth);
  let nextOmega: f64 = omegaGfm + dt * ((states[5] - pFltr - (omegaGfm - 1.0) / mp) / twoH);
  states[1] = clampF64(nextOmega, 0.5, 1.5);
  states[0] = delta + dt * omegaBase * (nextOmega - omegaBus);
  return pMeas;
}

// ============================================================================
// 4. Dynamic Loads (4 Models)
// ============================================================================

@no_gc
export function dyrLoadInitKernel(
  kind: i32,
  states: ptr<f64>,
  vBusMag: f64,
  pBasePu: f64,
  qBasePu: f64
): f64 {
  states[0] = 0.02;  // motor slip s0
  states[1] = 0.0;   // stall fraction / thermal state
  states[2] = vBusMag if vBusMag > 0.1 else 1.0; // v0
  states[3] = pBasePu;
  states[4] = qBasePu;
  return pBasePu;
}

@no_gc
export function dyrLoadStepKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  dt: f64,
  vBusMag: f64,
  omegaBus: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.05 else 0.05;
  let v0: f64 = states[2] if states[2] > 0.1 else 1.0;
  let vNorm: f64 = vt / v0;
  let pBase: f64 = states[3];
  let qBase: f64 = states[4];
  let df: f64 = omegaBus - 1.0;

  if (kind == MK_IEEEL) {
    let a1: f64 = pGet(params, pCount, 0, 0.3);
    let a2: f64 = pGet(params, pCount, 1, 0.3);
    let a3: f64 = pGet(params, pCount, 2, 0.4);
    let a7: f64 = pGet(params, pCount, 6, 1.0);
    let pPoly: f64 = a1 * vNorm * vNorm + a2 * vNorm + a3;
    let pOut: f64 = pBase * pPoly * (1.0 + a7 * df);
    states[5] = pOut;
    return pOut;
  }

  if (kind == MK_CIM5) {
    let hMot: f64 = pPos(params, pCount, 7, 1.2, 0.05);
    let dExp: f64 = fmax(0.0, pGet(params, pCount, 8, 2.0));
    let s0: f64 = 0.02;
    let s: f64 = states[0];
    let te: f64 = vNorm * vNorm * (s / s0);
    let speed: f64 = fmax(0.05, 1.0 - s);
    let tm: f64 = 1.0 if dExp == 0.0 else powF64(speed, dExp);
    let sNext: f64 = clampF64(s + (dt / (2.0 * hMot)) * (tm - te), 0.001, 0.95);
    states[0] = sNext;
    let pOut: f64 = pBase * (vNorm * vNorm * (sNext / s0));
    states[5] = pOut;
    return pOut;
  }

  if (kind == MK_CLOD) {
    let pctLg: f64 = pGet(params, pCount, 0, 25.0);
    let pctSm: f64 = pGet(params, pCount, 1, 25.0);
    let fMot: f64 = clampF64((pctLg + pctSm) / 100.0, 0.0, 1.0);
    let fStatic: f64 = 1.0 - fMot;
    let s0: f64 = 0.02;
    let s: f64 = states[0];
    let te: f64 = vNorm * vNorm * (s / s0);
    let sNext: f64 = clampF64(s + (dt / 1.6) * (1.0 - te), 0.001, 0.95);
    states[0] = sNext;
    let pOut: f64 = pBase * (fMot * te + fStatic * vNorm * vNorm);
    states[5] = pOut;
    return pOut;
  }

  // LD1PAC Single-Phase Residential A/C Stall Model
  let vStall: f64 = pGet(params, pCount, 0, 0.6);
  let tStall: f64 = pPos(params, pCount, 1, 0.033, 0.002);
  let stallTarget: f64 = 1.0 if vt < vStall else 0.0;
  let stallFrac: f64 = lagBe(states[1], stallTarget, 1.0, tStall, dt);
  states[1] = stallFrac;
  let pOut: f64 = pBase * vNorm * vNorm * ((1.0 - stallFrac) + 2.5 * stallFrac);
  let qOut: f64 = qBase * vNorm * vNorm * ((1.0 - stallFrac) + 4.5 * stallFrac);
  states[5] = pOut;
  states[6] = qOut;
  return pOut;
}

// ============================================================================
// 5. HVDC, FACTS, Relays & Bus Frequency Measurement (9 Models)
// ============================================================================

@no_gc
export function dyrFactsHvdcRelayInitKernel(
  kind: i32,
  states: ptr<f64>,
  vBusMag: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  for (let i: i32 = 0; i < 8; i += 1) states[i] = 0.0;
  states[7] = vt;
  if (kind == MK_CDC4T || kind == MK_VSC_DC) {
    states[0] = 1.0; // Pdc pu nominal
    return 1.0;
  }
  if (kind == MK_FRQTPAT || kind == MK_VTGTPAT || kind == MK_DISTRL) {
    states[4] = 1.0; // tripMult = 1.0 (closed)
    return 1.0;
  }
  if (kind == MK_BUSFRQ) {
    states[0] = vt;
    states[1] = 0.0;
    return 60.0;
  }
  // CSVGN1, SVSMO1, SVSMO3
  states[0] = vt;
  return 0.0;
}

@no_gc
export function dyrFactsHvdcRelayStepKernel(
  kind: i32,
  pCount: i32,
  params: ptr<f64>,
  states: ptr<f64>,
  dt: f64,
  vBusMag: f64,
  omegaBus: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.05 else 0.05;
  let v0: f64 = states[7] if states[7] > 0.1 else 1.0;

  if (kind == MK_CSVGN1 || kind == MK_SVSMO1) {
    let isCsv: bool = (kind == MK_CSVGN1);
    let tr: f64 = pGet(params, pCount, 5, 0.01) if isCsv else pGet(params, pCount, 0, 0.01);
    let k: f64 = pPos(params, pCount, 0, 100.0, 0.1) if isCsv else pPos(params, pCount, 1, 50.0, 0.1);
    let t1: f64 = pGet(params, pCount, 1, 0.0) if isCsv else pGet(params, pCount, 2, 0.1);
    let t2: f64 = pGet(params, pCount, 2, 0.05) if isCsv else pGet(params, pCount, 3, 0.5);
    let t3: f64 = pGet(params, pCount, 3, 0.02) if isCsv else pGet(params, pCount, 4, 0.02);
    let bMax: f64 = pGet(params, pCount, 7, 1.5) if isCsv else pGet(params, pCount, 5, 1.5);
    let bMin: f64 = pGet(params, pCount, 6, -1.0) if isCsv else pGet(params, pCount, 6, -1.0);

    let vtF: f64 = lagBe(states[0], vt, 1.0, tr, dt);
    states[0] = vtF;
    let vErr: f64 = v0 - vtF;
    let x1: f64 = lagBe(states[1], vErr, 1.0, t2, dt);
    let vll: f64 = (x1 + (t1 / t2) * (vErr - x1)) if t2 > 1.0e-6 else vErr;
    states[1] = x1;
    let bSvc: f64 = nwLagBe(states[2], vll, k, t3, dt, bMin, bMax);
    states[2] = bSvc;
    return bSvc * vt * vt;
  }

  if (kind == MK_SVSMO3) {
    let tr: f64 = pGet(params, pCount, 0, 0.01);
    let kp: f64 = pGet(params, pCount, 1, 10.0);
    let ki: f64 = pGet(params, pCount, 2, 40.0);
    let iMax: f64 = pGet(params, pCount, 3, 1.1);
    let iMin: f64 = pGet(params, pCount, 4, -1.1);

    let vtF: f64 = lagBe(states[0], vt, 1.0, tr, dt);
    states[0] = vtF;
    let vErr: f64 = v0 - vtF;
    let iqInt: f64 = clampF64(states[1] + dt * ki * vErr, iMin, iMax);
    states[1] = iqInt;
    let iqOut: f64 = clampF64(iqInt + kp * vErr, iMin, iMax);
    states[2] = iqOut;
    return iqOut;
  }

  if (kind == MK_CDC4T) {
    let tidc: f64 = pPos(params, pCount, 3, 0.02, 0.001);
    let vBlock: f64 = pGet(params, pCount, 4, 0.35);
    let vKnee: f64 = fmax(vBlock + 0.1, 0.85 * v0);
    let vdcol: f64 = clampF64((vt - vBlock) / fmax(0.1, vKnee - vBlock), 0.0, 1.0);
    let pDc: f64 = lagBe(states[0], vdcol, 1.0, tidc, dt);
    states[0] = pDc;
    return pDc;
  }

  if (kind == MK_VSC_DC) {
    let tp: f64 = pPos(params, pCount, 0, 0.02, 0.001);
    let tq: f64 = pPos(params, pCount, 1, 0.02, 0.001);
    let kVac: f64 = pGet(params, pCount, 2, 5.0);
    let iMax: f64 = pPos(params, pCount, 3, 1.1, 0.1);
    let pDc: f64 = lagBe(states[0], 1.0, 1.0, tp, dt);
    let qMax: f64 = sqrtF64(fmax(0.0, (iMax * vt) * (iMax * vt) - pDc * pDc));
    let qDc: f64 = nwLagBe(states[1], kVac * (v0 - vt), 1.0, tq, dt, -qMax, qMax);
    states[0] = pDc;
    states[1] = qDc;
    return pDc;
  }

  if (kind == MK_BUSFRQ) {
    let tf: f64 = pPos(params, pCount, 0, 0.04, 0.002);
    let tw: f64 = pPos(params, pCount, 1, 0.02, 0.002);
    let vf: f64 = lagBe(states[0], vt, 1.0, tf, dt);
    states[0] = vf;
    let df: f64 = lagBe(states[1], omegaBus - 1.0, 1.0, tw, dt);
    states[1] = df;
    let freqHz: f64 = 60.0 * (1.0 + df);
    states[2] = freqHz;
    return freqHz;
  }

  // Protection Relays: FRQTPAT, VTGTPAT, DISTRL
  let trippedCond: bool = false;
  let totalDelay: f64 = 0.15;
  if (kind == MK_FRQTPAT) {
    let fl: f64 = pGet(params, pCount, 0, 57.5);
    let fu: f64 = pGet(params, pCount, 1, 61.5);
    let tp: f64 = fmax(0.0, pGet(params, pCount, 2, 0.1));
    let tb: f64 = fmax(0.0, pGet(params, pCount, 3, 0.05));
    let freqHz: f64 = 60.0 * omegaBus;
    trippedCond = (freqHz < fl || freqHz > fu);
    totalDelay = fmax(0.005, tp + tb);
  } else if (kind == MK_VTGTPAT) {
    let vl: f64 = pGet(params, pCount, 0, 0.7);
    let vu: f64 = pGet(params, pCount, 1, 1.2);
    let tp: f64 = fmax(0.0, pGet(params, pCount, 2, 0.2));
    let tb: f64 = fmax(0.0, pGet(params, pCount, 3, 0.05));
    trippedCond = (vt < vl || vt > vu);
    totalDelay = fmax(0.005, tp + tb);
  } else {
    // DISTRL (Z_app proxy = vt / 1.0)
    let z1: f64 = pGet(params, pCount, 0, 0.85);
    let t1: f64 = fmax(0.0, pGet(params, pCount, 1, 0.0));
    let tb: f64 = fmax(0.0, pGet(params, pCount, 6, 0.05));
    trippedCond = (vt < z1);
    totalDelay = fmax(0.005, t1 + tb);
  }

  if (trippedCond) {
    states[0] = fmin(totalDelay + 0.05, states[0] + dt);
    if (states[0] >= totalDelay) states[1] = 1.0;
  } else {
    states[0] = fmax(0.0, states[0] - 5.0 * dt);
  }
  let tripMult: f64 = clampF64(1.0 - states[1], 0.0, 1.0);
  states[4] = tripMult;
  return tripMult;
}
