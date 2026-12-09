// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Compressible Finite-Volume (FVM) CFD WebAssembly Kernels (`@modelscript/simulate`).
 * Backs `packages/simulate/src/cfd/compressible-fvm.ts`.
 */

import { ensureScratchSlot } from "../../wasm-core/assembly/memory/buffer";

/** Computes maximum CFL acoustic + convective + viscous wave rate across `totalCells`. */
export function cfd_computeMaxWaveSpeed(
  totalCells: i32,
  invDx: f64,
  invDy: f64,
  invDz: f64,
  statePtr: usize,
  gamma: f64,
  minRho: f64,
  minP: f64,
  viscous: i32,
  gasConstantR: f64,
  muRef: f64,
  tRef: f64,
  suthS: f64,
  prandtl: f64,
  invD2Sum: f64,
): f64 {
  const gm1 = gamma - 1.0;
  const tc = <usize>totalCells;
  let maxRate: f64 = 1e-12;

  for (let idx: i32 = 0; idx < totalCells; idx++) {
    const i = <usize>idx;
    let rho = load<f64>(statePtr + (i << 3));
    if (rho < minRho) rho = minRho;
    const invRho = 1.0 / rho;
    const u = load<f64>(statePtr + ((tc + i) << 3)) * invRho;
    const v = load<f64>(statePtr + ((2 * tc + i) << 3)) * invRho;
    const w = load<f64>(statePtr + ((3 * tc + i) << 3)) * invRho;
    const rE = load<f64>(statePtr + ((4 * tc + i) << 3));
    let p = gm1 * (rE - 0.5 * rho * (u * u + v * v + w * w));
    if (p < minP) p = minP;
    const c = Math.sqrt((gamma * p) * invRho);

    let rate = (Math.abs(u) + c) * invDx + (Math.abs(v) + c) * invDy + (Math.abs(w) + c) * invDz;
    if (viscous != 0) {
      let tTemp = p / (rho * gasConstantR);
      if (tTemp < 1.0) tTemp = 1.0;
      const ratio = tTemp / tRef;
      const mu = muRef * ratio * Math.sqrt(ratio) * ((tRef + suthS) / (tTemp + suthS));
      const nuEff = (mu * invRho) * (gamma / prandtl);
      rate += 2.0 * nuEff * invD2Sum;
    }
    if (rate > maxRate) maxRate = rate;
  }

  return maxRate;
}

/** Enforces density, internal energy, and optional Spalart-Allmaras positivity in place. */
export function cfd_enforcePositivity(
  totalCells: i32,
  nVars: i32,
  gamma: f64,
  minRho: f64,
  minP: f64,
  statePtr: usize,
): void {
  const invGm1 = 1.0 / (gamma - 1.0);
  const tc = <usize>totalCells;
  const offRu = tc << 3;
  const offRv = (2 * tc) << 3;
  const offRw = (3 * tc) << 3;
  const offRe = (4 * tc) << 3;
  const offSa = (5 * tc) << 3;

  for (let idx: i32 = 0; idx < totalCells; idx++) {
    const iOff = <usize>idx << 3;
    let rho = load<f64>(statePtr + iOff);
    const ru = load<f64>(statePtr + offRu + iOff);
    const rv = load<f64>(statePtr + offRv + iOff);
    const rw = load<f64>(statePtr + offRw + iOff);
    const rE = load<f64>(statePtr + offRe + iOff);
    if (isNaN(rho) || !isFinite(rho) || isNaN(ru) || !isFinite(ru) || isNaN(rv) || !isFinite(rv) || isNaN(rw) || !isFinite(rw) || isNaN(rE) || !isFinite(rE)) {
      abort("Non-finite conserved state detected in cfd_enforcePositivity");
    }
    if (rho < minRho) {
      rho = minRho;
      store<f64>(statePtr + iOff, rho);
    }
    const ke = (0.5 * (ru * ru + rv * rv + rw * rw)) / rho;
    const minE = ke + minP * invGm1;
    if (rE < minE) {
      store<f64>(statePtr + offRe + iOff, minE);
    }
    if (nVars >= 6) {
      const sa = load<f64>(statePtr + offSa + iOff);
      if (isNaN(sa) || !isFinite(sa)) {
        abort("Non-finite turbulence state detected in cfd_enforcePositivity");
      }
      if (sa < 0.0) {
        store<f64>(statePtr + offSa + iOff, 0.0);
      }
    }
  }
}

/**
 * Fused SSP-RK3 stage update:
 * - stage 1: `u1 = u0 + dt * rhs`
 * - stage 2: `state = 0.75 * u0 + 0.25 * u1 + 0.25 * dt * rhs`
 * - stage 3: `state = (1/3) * u0 + (2/3) * state + (2/3) * dt * rhs`
 */
export function cfd_sspRk3Update(
  totalLen: i32,
  stage: i32,
  dt: f64,
  u0Ptr: usize,
  u1Ptr: usize,
  statePtr: usize,
  rhsPtr: usize,
): void {
  if (stage == 1) {
    for (let i: i32 = 0; i < totalLen; i++) {
      const off = <usize>i << 3;
      store<f64>(u1Ptr + off, load<f64>(u0Ptr + off) + dt * load<f64>(rhsPtr + off));
    }
  } else if (stage == 2) {
    const qdt = 0.25 * dt;
    for (let i: i32 = 0; i < totalLen; i++) {
      const off = <usize>i << 3;
      const val = 0.75 * load<f64>(u0Ptr + off) + 0.25 * load<f64>(u1Ptr + off) + qdt * load<f64>(rhsPtr + off);
      store<f64>(statePtr + off, val);
    }
  } else {
    const c0: f64 = 1.0 / 3.0;
    const c1: f64 = 2.0 / 3.0;
    const cdt = c1 * dt;
    for (let i: i32 = 0; i < totalLen; i++) {
      const off = <usize>i << 3;
      const val = c0 * load<f64>(u0Ptr + off) + c1 * load<f64>(statePtr + off) + cdt * load<f64>(rhsPtr + off);
      store<f64>(statePtr + off, val);
    }
  }
}

/** Batched 3D HLLC Riemann flux evaluation across `nFaces` packed face pairs of stride `stride`. */
export function cfd_hllcFluxSweep1D(
  nFaces: i32,
  uLPtr: usize,
  uRPtr: usize,
  stride: i32,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  hasSa: i32,
  outFluxPtr: usize,
): void {
  const gm1 = gamma - 1.0;
  const fStride = <usize>stride << 3;

  for (let f: i32 = 0; f < nFaces; f++) {
    const lOff = uLPtr + <usize>f * fStride;
    const rOff = uRPtr + <usize>f * fStride;
    const oOff = outFluxPtr + <usize>f * fStride;

    let rhoL = load<f64>(lOff);
    if (rhoL < minRho) rhoL = minRho;
    const uLx = load<f64>(lOff + 8) / rhoL;
    const uLy = load<f64>(lOff + 16) / rhoL;
    const uLz = load<f64>(lOff + 24) / rhoL;
    const rEL = load<f64>(lOff + 32);
    let pL = gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz));
    if (pL < minP) pL = minP;
    const cL = Math.sqrt((gamma * pL) / rhoL);
    const qnL = uLx * nx + uLy * ny + uLz * nz;
    const HL = (rEL + pL) / rhoL;

    let rhoR = load<f64>(rOff);
    if (rhoR < minRho) rhoR = minRho;
    const uRx = load<f64>(rOff + 8) / rhoR;
    const uRy = load<f64>(rOff + 16) / rhoR;
    const uRz = load<f64>(rOff + 24) / rhoR;
    const rER = load<f64>(rOff + 32);
    let pR = gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz));
    if (pR < minP) pR = minP;
    const cR = Math.sqrt((gamma * pR) / rhoR);
    const qnR = uRx * nx + uRy * ny + uRz * nz;
    const HR = (rER + pR) / rhoR;

    const srL = Math.sqrt(rhoL);
    const srR = Math.sqrt(rhoR);
    const invSr = 1.0 / (srL + srR);
    const uT = (srL * uLx + srR * uRx) * invSr;
    const vT = (srL * uLy + srR * uRy) * invSr;
    const wT = (srL * uLz + srR * uRz) * invSr;
    const HT = (srL * HL + srR * HR) * invSr;
    const q2T = uT * uT + vT * vT + wT * wT;
    let c2T = gm1 * (HT - 0.5 * q2T);
    if (c2T < 1e-12) c2T = 1e-12;
    const cT = Math.sqrt(c2T);
    const qnT = uT * nx + vT * ny + wT * nz;

    const sL = Math.min(qnL - cL, qnT - cT);
    const sR = Math.max(qnR + cR, qnT + cT);

    if (sL >= 0.0) {
      store<f64>(oOff, rhoL * qnL);
      store<f64>(oOff + 8, rhoL * uLx * qnL + pL * nx);
      store<f64>(oOff + 16, rhoL * uLy * qnL + pL * ny);
      store<f64>(oOff + 24, rhoL * uLz * qnL + pL * nz);
      store<f64>(oOff + 32, (rEL + pL) * qnL);
      if (hasSa != 0) store<f64>(oOff + 40, load<f64>(lOff + 40) * qnL);
      continue;
    }

    if (sR <= 0.0) {
      store<f64>(oOff, rhoR * qnR);
      store<f64>(oOff + 8, rhoR * uRx * qnR + pR * nx);
      store<f64>(oOff + 16, rhoR * uRy * qnR + pR * ny);
      store<f64>(oOff + 24, rhoR * uRz * qnR + pR * nz);
      store<f64>(oOff + 32, (rER + pR) * qnR);
      if (hasSa != 0) store<f64>(oOff + 40, load<f64>(rOff + 40) * qnR);
      continue;
    }

    const denom = rhoL * (sL - qnL) - rhoR * (sR - qnR);
    const sStar = Math.abs(denom) > 1e-30
      ? (pR - pL + rhoL * qnL * (sL - qnL) - rhoR * qnR * (sR - qnR)) / denom
      : 0.5 * (qnL + qnR);

    if (sStar >= 0.0) {
      const dSL = sL - sStar;
      const dQnL = sL - qnL;
      const factor = Math.abs(dSL) > 1e-30 ? (rhoL * dQnL) / dSL : rhoL;
      const pTermL = Math.abs(dQnL) > 1e-30 ? pL / (rhoL * dQnL) : 0.0;
      const uStar1 = factor * (uLx + (sStar - qnL) * nx);
      const uStar2 = factor * (uLy + (sStar - qnL) * ny);
      const uStar3 = factor * (uLz + (sStar - qnL) * nz);
      const uStar4 = factor * (rEL / rhoL + (sStar - qnL) * (sStar + pTermL));

      store<f64>(oOff, rhoL * qnL + sL * (factor - rhoL));
      store<f64>(oOff + 8, rhoL * uLx * qnL + pL * nx + sL * (uStar1 - rhoL * uLx));
      store<f64>(oOff + 16, rhoL * uLy * qnL + pL * ny + sL * (uStar2 - rhoL * uLy));
      store<f64>(oOff + 24, rhoL * uLz * qnL + pL * nz + sL * (uStar3 - rhoL * uLz));
      store<f64>(oOff + 32, (rEL + pL) * qnL + sL * (uStar4 - rEL));
      if (hasSa != 0) store<f64>(oOff + 40, factor * (load<f64>(lOff + 40) / rhoL) * sStar);
    } else {
      const dSR = sR - sStar;
      const dQnR = sR - qnR;
      const factor = Math.abs(dSR) > 1e-30 ? (rhoR * dQnR) / dSR : rhoR;
      const pTermR = Math.abs(dQnR) > 1e-30 ? pR / (rhoR * dQnR) : 0.0;
      const uStar1 = factor * (uRx + (sStar - qnR) * nx);
      const uStar2 = factor * (uRy + (sStar - qnR) * ny);
      const uStar3 = factor * (uRz + (sStar - qnR) * nz);
      const uStar4 = factor * (rER / rhoR + (sStar - qnR) * (sStar + pTermR));

      store<f64>(oOff, rhoR * qnR + sR * (factor - rhoR));
      store<f64>(oOff + 8, rhoR * uRx * qnR + pR * nx + sR * (uStar1 - rhoR * uRx));
      store<f64>(oOff + 16, rhoR * uRy * qnR + pR * ny + sR * (uStar2 - rhoR * uRy));
      store<f64>(oOff + 24, rhoR * uRz * qnR + pR * nz + sR * (uStar3 - rhoR * uRz));
      store<f64>(oOff + 32, (rER + pR) * qnR + sR * (uStar4 - rER));
      if (hasSa != 0) store<f64>(oOff + 40, factor * (load<f64>(rOff + 40) / rhoR) * sStar);
    }
  }
}

const _cfdScratchSlot: usize = memory.data(16);
const _cfdFluxTmp: usize = memory.data(40); // 5 x f64 static buffer (40 bytes)

@inline
function evalEulerFlux5(
  rhoIn: f64,
  ru: f64,
  rv: f64,
  rw: f64,
  rE: f64,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  outPtr: usize,
): void {
  const rho = rhoIn < minRho ? minRho : rhoIn;
  const invRho = 1.0 / rho;
  const vx = ru * invRho;
  const vy = rv * invRho;
  const vz = rw * invRho;
  let p = (gamma - 1.0) * (rE - 0.5 * rho * (vx * vx + vy * vy + vz * vz));
  if (p < minP) p = minP;
  const qn = vx * nx + vy * ny + vz * nz;

  store<f64>(outPtr, rho * qn);
  store<f64>(outPtr + 8, rho * vx * qn + p * nx);
  store<f64>(outPtr + 16, rho * vy * qn + p * ny);
  store<f64>(outPtr + 24, rho * vz * qn + p * nz);
  store<f64>(outPtr + 32, (rE + p) * qn);
}

@inline
function evalHllcFlux5(
  rhoLIn: f64,
  ruL: f64,
  rvL: f64,
  rwL: f64,
  rEL: f64,
  rhoRIn: f64,
  ruR: f64,
  rvR: f64,
  rwR: f64,
  rER: f64,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  outPtr: usize,
): void {
  const gm1 = gamma - 1.0;

  const rhoL = rhoLIn < minRho ? minRho : rhoLIn;
  const uLx = ruL / rhoL;
  const uLy = rvL / rhoL;
  const uLz = rwL / rhoL;
  let pL = gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz));
  if (pL < minP) pL = minP;
  const cL = Math.sqrt((gamma * pL) / rhoL);
  const qnL = uLx * nx + uLy * ny + uLz * nz;
  const HL = (rEL + pL) / rhoL;

  const rhoR = rhoRIn < minRho ? minRho : rhoRIn;
  const uRx = ruR / rhoR;
  const uRy = rvR / rhoR;
  const uRz = rwR / rhoR;
  let pR = gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz));
  if (pR < minP) pR = minP;
  const cR = Math.sqrt((gamma * pR) / rhoR);
  const qnR = uRx * nx + uRy * ny + uRz * nz;
  const HR = (rER + pR) / rhoR;

  const srL = Math.sqrt(rhoL);
  const srR = Math.sqrt(rhoR);
  const invSr = 1.0 / (srL + srR);
  const uT = (srL * uLx + srR * uRx) * invSr;
  const vT = (srL * uLy + srR * uRy) * invSr;
  const wT = (srL * uLz + srR * uRz) * invSr;
  const HT = (srL * HL + srR * HR) * invSr;
  const q2T = uT * uT + vT * vT + wT * wT;
  let c2T = gm1 * (HT - 0.5 * q2T);
  if (c2T < 1e-12) c2T = 1e-12;
  const cT = Math.sqrt(c2T);
  const qnT = uT * nx + vT * ny + wT * nz;

  const sL = Math.min(qnL - cL, qnT - cT);
  const sR = Math.max(qnR + cR, qnT + cT);

  if (sL >= 0.0) {
    store<f64>(outPtr, rhoL * qnL);
    store<f64>(outPtr + 8, rhoL * uLx * qnL + pL * nx);
    store<f64>(outPtr + 16, rhoL * uLy * qnL + pL * ny);
    store<f64>(outPtr + 24, rhoL * uLz * qnL + pL * nz);
    store<f64>(outPtr + 32, (rEL + pL) * qnL);
    return;
  }

  if (sR <= 0.0) {
    store<f64>(outPtr, rhoR * qnR);
    store<f64>(outPtr + 8, rhoR * uRx * qnR + pR * nx);
    store<f64>(outPtr + 16, rhoR * uRy * qnR + pR * ny);
    store<f64>(outPtr + 24, rhoR * uRz * qnR + pR * nz);
    store<f64>(outPtr + 32, (rER + pR) * qnR);
    return;
  }

  const denom = rhoL * (sL - qnL) - rhoR * (sR - qnR);
  const sStar = Math.abs(denom) > 1e-30
    ? (pR - pL + rhoL * qnL * (sL - qnL) - rhoR * qnR * (sR - qnR)) / denom
    : 0.5 * (qnL + qnR);

  if (sStar >= 0.0) {
    const dSL = sL - sStar;
    const dQnL = sL - qnL;
    const factor = Math.abs(dSL) > 1e-30 ? (rhoL * dQnL) / dSL : rhoL;
    const pTermL = Math.abs(dQnL) > 1e-30 ? pL / (rhoL * dQnL) : 0.0;
    const uStar1 = factor * (uLx + (sStar - qnL) * nx);
    const uStar2 = factor * (uLy + (sStar - qnL) * ny);
    const uStar3 = factor * (uLz + (sStar - qnL) * nz);
    const uStar4 = factor * (rEL / rhoL + (sStar - qnL) * (sStar + pTermL));

    store<f64>(outPtr, rhoL * qnL + sL * (factor - rhoL));
    store<f64>(outPtr + 8, rhoL * uLx * qnL + pL * nx + sL * (uStar1 - rhoL * uLx));
    store<f64>(outPtr + 16, rhoL * uLy * qnL + pL * ny + sL * (uStar2 - rhoL * uLy));
    store<f64>(outPtr + 24, rhoL * uLz * qnL + pL * nz + sL * (uStar3 - rhoL * uLz));
    store<f64>(outPtr + 32, (rEL + pL) * qnL + sL * (uStar4 - rEL));
  } else {
    const dSR = sR - sStar;
    const dQnR = sR - qnR;
    const factor = Math.abs(dSR) > 1e-30 ? (rhoR * dQnR) / dSR : rhoR;
    const pTermR = Math.abs(dQnR) > 1e-30 ? pR / (rhoR * dQnR) : 0.0;
    const uStar1 = factor * (uRx + (sStar - qnR) * nx);
    const uStar2 = factor * (uRy + (sStar - qnR) * ny);
    const uStar3 = factor * (uRz + (sStar - qnR) * nz);
    const uStar4 = factor * (rER / rhoR + (sStar - qnR) * (sStar + pTermR));

    store<f64>(outPtr, rhoR * qnR + sR * (factor - rhoR));
    store<f64>(outPtr + 8, rhoR * uRx * qnR + pR * nx + sR * (uStar1 - rhoR * uRx));
    store<f64>(outPtr + 16, rhoR * uRy * qnR + pR * ny + sR * (uStar2 - rhoR * uRy));
    store<f64>(outPtr + 24, rhoR * uRz * qnR + pR * nz + sR * (uStar3 - rhoR * uRz));
    store<f64>(outPtr + 32, (rER + pR) * qnR + sR * (uStar4 - rER));
  }
}

@inline
function hartenEntropyFix(lam: f64, delta: f64): f64 {
  const a = Math.abs(lam);
  return a < delta && delta > 0.0 ? (a * a + delta * delta) / (2.0 * delta) : a;
}

@inline
function evalRoeFlux5(
  rhoLIn: f64,
  ruL: f64,
  rvL: f64,
  rwL: f64,
  rEL: f64,
  rhoRIn: f64,
  ruR: f64,
  rvR: f64,
  rwR: f64,
  rER: f64,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  entropyFixDelta: f64,
  outPtr: usize,
): void {
  const gm1 = gamma - 1.0;

  const rhoL = rhoLIn < minRho ? minRho : rhoLIn;
  const uLx = ruL / rhoL;
  const uLy = rvL / rhoL;
  const uLz = rwL / rhoL;
  let pL = gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz));
  if (pL < minP) pL = minP;
  const qnL = uLx * nx + uLy * ny + uLz * nz;
  const HL = (rEL + pL) / rhoL;

  const rhoR = rhoRIn < minRho ? minRho : rhoRIn;
  const uRx = ruR / rhoR;
  const uRy = rvR / rhoR;
  const uRz = rwR / rhoR;
  let pR = gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz));
  if (pR < minP) pR = minP;
  const qnR = uRx * nx + uRy * ny + uRz * nz;
  const HR = (rER + pR) / rhoR;

  const fL0 = rhoL * qnL;
  const fL1 = rhoL * uLx * qnL + pL * nx;
  const fL2 = rhoL * uLy * qnL + pL * ny;
  const fL3 = rhoL * uLz * qnL + pL * nz;
  const fL4 = (rEL + pL) * qnL;

  const fR0 = rhoR * qnR;
  const fR1 = rhoR * uRx * qnR + pR * nx;
  const fR2 = rhoR * uRy * qnR + pR * ny;
  const fR3 = rhoR * uRz * qnR + pR * nz;
  const fR4 = (rER + pR) * qnR;

  const srL = Math.sqrt(rhoL);
  const srR = Math.sqrt(rhoR);
  const invSr = 1.0 / (srL + srR);
  const rhoT = srL * srR;
  const uT = (srL * uLx + srR * uRx) * invSr;
  const vT = (srL * uLy + srR * uRy) * invSr;
  const wT = (srL * uLz + srR * uRz) * invSr;
  const HT = (srL * HL + srR * HR) * invSr;
  const q2T = uT * uT + vT * vT + wT * wT;
  let c2T = gm1 * (HT - 0.5 * q2T);
  if (c2T < 1e-12) c2T = 1e-12;
  const cT = Math.sqrt(c2T);
  const qnT = uT * nx + vT * ny + wT * nz;

  const delta = entropyFixDelta * cT;
  const lam1 = hartenEntropyFix(qnT - cT, delta);
  const lam2 = Math.abs(qnT);
  const lam5 = hartenEntropyFix(qnT + cT, delta);

  const dRho = rhoR - rhoL;
  const dP = pR - pL;
  const dU = uRx - uLx;
  const dV = uRy - uLy;
  const dW = uRz - uLz;
  const dQn = qnR - qnL;

  const alpha1 = (dP - rhoT * cT * dQn) / (2.0 * c2T);
  const alpha5 = (dP + rhoT * cT * dQn) / (2.0 * c2T);
  const alpha2 = dRho - dP / c2T;

  const c1 = lam1 * alpha1;
  const c2 = lam2 * alpha2;
  const c5 = lam5 * alpha5;
  const cs = lam2 * rhoT;

  const diss0 = c1 + c2 + c5;
  const diss1 = c1 * (uT - cT * nx) + c2 * uT + c5 * (uT + cT * nx) + cs * (dU - dQn * nx);
  const diss2 = c1 * (vT - cT * ny) + c2 * vT + c5 * (vT + cT * ny) + cs * (dV - dQn * ny);
  const diss3 = c1 * (wT - cT * nz) + c2 * wT + c5 * (wT + cT * nz) + cs * (dW - dQn * nz);
  const diss4 =
    c1 * (HT - cT * qnT) + c2 * (0.5 * q2T) + c5 * (HT + cT * qnT) + cs * (uT * dU + vT * dV + wT * dW - qnT * dQn);

  store<f64>(outPtr, 0.5 * (fL0 + fR0 - diss0));
  store<f64>(outPtr + 8, 0.5 * (fL1 + fR1 - diss1));
  store<f64>(outPtr + 16, 0.5 * (fL2 + fR2 - diss2));
  store<f64>(outPtr + 24, 0.5 * (fL3 + fR3 - diss3));
  store<f64>(outPtr + 32, 0.5 * (fL4 + fR4 - diss4));
}

@inline
function evalRusanovFlux5(
  rhoLIn: f64,
  ruL: f64,
  rvL: f64,
  rwL: f64,
  rEL: f64,
  rhoRIn: f64,
  ruR: f64,
  rvR: f64,
  rwR: f64,
  rER: f64,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  outPtr: usize,
): void {
  const gm1 = gamma - 1.0;

  const rhoL = rhoLIn < minRho ? minRho : rhoLIn;
  const uLx = ruL / rhoL;
  const uLy = rvL / rhoL;
  const uLz = rwL / rhoL;
  let pL = gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz));
  if (pL < minP) pL = minP;
  const cL = Math.sqrt((gamma * pL) / rhoL);
  const qnL = uLx * nx + uLy * ny + uLz * nz;

  const rhoR = rhoRIn < minRho ? minRho : rhoRIn;
  const uRx = ruR / rhoR;
  const uRy = rvR / rhoR;
  const uRz = rwR / rhoR;
  let pR = gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz));
  if (pR < minP) pR = minP;
  const cR = Math.sqrt((gamma * pR) / rhoR);
  const qnR = uRx * nx + uRy * ny + uRz * nz;

  const lambdaMax = Math.max(Math.abs(qnL) + cL, Math.abs(qnR) + cR);

  const fL0 = rhoL * qnL;
  const fL1 = rhoL * uLx * qnL + pL * nx;
  const fL2 = rhoL * uLy * qnL + pL * ny;
  const fL3 = rhoL * uLz * qnL + pL * nz;
  const fL4 = (rEL + pL) * qnL;

  const fR0 = rhoR * qnR;
  const fR1 = rhoR * uRx * qnR + pR * nx;
  const fR2 = rhoR * uRy * qnR + pR * ny;
  const fR3 = rhoR * uRz * qnR + pR * nz;
  const fR4 = (rER + pR) * qnR;

  store<f64>(outPtr, 0.5 * (fL0 + fR0) - 0.5 * lambdaMax * (rhoR - rhoL));
  store<f64>(outPtr + 8, 0.5 * (fL1 + fR1) - 0.5 * lambdaMax * (ruR - ruL));
  store<f64>(outPtr + 16, 0.5 * (fL2 + fR2) - 0.5 * lambdaMax * (rvR - rvL));
  store<f64>(outPtr + 24, 0.5 * (fL3 + fR3) - 0.5 * lambdaMax * (rwR - rwL));
  store<f64>(outPtr + 32, 0.5 * (fL4 + fR4) - 0.5 * lambdaMax * (rER - rEL));
}

@inline
function divideRhsByVolumes(numCells: i32, volumesPtr: usize, rhsPtr: usize): void {
  const tc = <usize>numCells;
  for (let i: i32 = 0; i < numCells; i++) {
    const ui = <usize>i;
    const invVol = 1.0 / load<f64>(volumesPtr + (ui << 3));
    for (let m: i32 = 0; m < 5; m++) {
      const off = rhsPtr + ((<usize>m * tc + ui) << 3);
      store<f64>(off, load<f64>(off) * invVol);
    }
  }
}

/**
 * Unstructured 3D FVM face flux sweep over interior and/or pre-evaluated face pairs.
 * - `fluxKind`: `0` = HLLC, `1` = Roe (with Harten entropy fix), `2` = Rusanov.
 * - When `uLPtr != 0 && uRPtr != 0`, reads packed AoS `[numFaces * 5]` left/right conserved states.
 *   Otherwise reads directly from SoA `statePtr[5 * numCells]` via `ownerPtr` / `neighborPtr`.
 * - Accumulates `-flux * area` into `owner` and (when `neighbor >= 0`) `+flux * area` into `neighbor`.
 * - If `volumesPtr != 0`, divides `rhsPtr` by `volumesPtr` after the sweep.
 */
export function cfd_unstructuredFaceFluxSweep(
  numCells: i32,
  numFaces: i32,
  fluxKind: i32,
  gamma: f64,
  minRho: f64,
  minP: f64,
  entropyFixDelta: f64,
  statePtr: usize,
  uLPtr: usize,
  uRPtr: usize,
  ownerPtr: usize,
  neighborPtr: usize,
  nxPtr: usize,
  nyPtr: usize,
  nzPtr: usize,
  areaPtr: usize,
  volumesPtr: usize,
  rhsPtr: usize,
): void {
  const tc = <usize>numCells;
  const off1 = tc << 3;
  const off2 = (2 * tc) << 3;
  const off3 = (3 * tc) << 3;
  const off4 = (4 * tc) << 3;
  const usePackedPairs = uLPtr != 0 && uRPtr != 0;

  for (let f: i32 = 0; f < numFaces; f++) {
    const uf = <usize>f;
    const f8 = uf << 3;
    const f4 = uf << 2;
    const owner = load<i32>(ownerPtr + f4);
    const neighbor = load<i32>(neighborPtr + f4);
    const area = load<f64>(areaPtr + f8);
    const nx = load<f64>(nxPtr + f8);
    const ny = load<f64>(nyPtr + f8);
    const nz = load<f64>(nzPtr + f8);

    let rhoL: f64;
    let ruL: f64;
    let rvL: f64;
    let rwL: f64;
    let rEL: f64;
    let rhoR: f64;
    let ruR: f64;
    let rvR: f64;
    let rwR: f64;
    let rER: f64;

    if (usePackedPairs) {
      const pairOff = (uf * 5) << 3;
      rhoL = load<f64>(uLPtr + pairOff);
      ruL = load<f64>(uLPtr + pairOff + 8);
      rvL = load<f64>(uLPtr + pairOff + 16);
      rwL = load<f64>(uLPtr + pairOff + 24);
      rEL = load<f64>(uLPtr + pairOff + 32);

      rhoR = load<f64>(uRPtr + pairOff);
      ruR = load<f64>(uRPtr + pairOff + 8);
      rvR = load<f64>(uRPtr + pairOff + 16);
      rwR = load<f64>(uRPtr + pairOff + 24);
      rER = load<f64>(uRPtr + pairOff + 32);
    } else {
      const iLOff = <usize>owner << 3;
      rhoL = load<f64>(statePtr + iLOff);
      ruL = load<f64>(statePtr + off1 + iLOff);
      rvL = load<f64>(statePtr + off2 + iLOff);
      rwL = load<f64>(statePtr + off3 + iLOff);
      rEL = load<f64>(statePtr + off4 + iLOff);

      if (neighbor >= 0) {
        const iROff = <usize>neighbor << 3;
        rhoR = load<f64>(statePtr + iROff);
        ruR = load<f64>(statePtr + off1 + iROff);
        rvR = load<f64>(statePtr + off2 + iROff);
        rwR = load<f64>(statePtr + off3 + iROff);
        rER = load<f64>(statePtr + off4 + iROff);
      } else {
        rhoR = rhoL;
        ruR = ruL;
        rvR = rvL;
        rwR = rwL;
        rER = rEL;
      }
    }

    if (fluxKind == 1) {
      evalRoeFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, entropyFixDelta, _cfdFluxTmp,
      );
    } else if (fluxKind == 2) {
      evalRusanovFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, _cfdFluxTmp,
      );
    } else {
      evalHllcFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, _cfdFluxTmp,
      );
    }

    const f0 = load<f64>(_cfdFluxTmp) * area;
    const f1 = load<f64>(_cfdFluxTmp + 8) * area;
    const f2 = load<f64>(_cfdFluxTmp + 16) * area;
    const f3 = load<f64>(_cfdFluxTmp + 24) * area;
    const f4Val = load<f64>(_cfdFluxTmp + 32) * area;

    const lOff = <usize>owner << 3;
    store<f64>(rhsPtr + lOff, load<f64>(rhsPtr + lOff) - f0);
    store<f64>(rhsPtr + off1 + lOff, load<f64>(rhsPtr + off1 + lOff) - f1);
    store<f64>(rhsPtr + off2 + lOff, load<f64>(rhsPtr + off2 + lOff) - f2);
    store<f64>(rhsPtr + off3 + lOff, load<f64>(rhsPtr + off3 + lOff) - f3);
    store<f64>(rhsPtr + off4 + lOff, load<f64>(rhsPtr + off4 + lOff) - f4Val);

    if (neighbor >= 0) {
      const rOff = <usize>neighbor << 3;
      store<f64>(rhsPtr + rOff, load<f64>(rhsPtr + rOff) + f0);
      store<f64>(rhsPtr + off1 + rOff, load<f64>(rhsPtr + off1 + rOff) + f1);
      store<f64>(rhsPtr + off2 + rOff, load<f64>(rhsPtr + off2 + rOff) + f2);
      store<f64>(rhsPtr + off3 + rOff, load<f64>(rhsPtr + off3 + rOff) + f3);
      store<f64>(rhsPtr + off4 + rOff, load<f64>(rhsPtr + off4 + rOff) + f4Val);
    }
  }

  if (volumesPtr != 0) {
    divideRhsByVolumes(numCells, volumesPtr, rhsPtr);
  }
}

/**
 * Unstructured 3D FVM boundary face flux sweep directly from `statePtr`.
 * Evaluates ghost states according to `bcTypePtr` (0=farfield, 1=slip_wall, 2=inlet, 3=outlet),
 * computes Riemann fluxes, accumulates `-flux * area` into `rhsPtr`, and optionally divides by `volumesPtr`.
 */
export function cfd_unstructuredBoundaryFluxSweep(
  numCells: i32,
  numFaces: i32,
  fluxKind: i32,
  gamma: f64,
  minRho: f64,
  minP: f64,
  entropyFixDelta: f64,
  statePtr: usize,
  cellPtr: usize,
  nxPtr: usize,
  nyPtr: usize,
  nzPtr: usize,
  areaPtr: usize,
  bcTypePtr: usize,
  hasFarfield: i32,
  farfieldPtr: usize,
  hasInlet: i32,
  inletPtr: usize,
  hasOutletP: i32,
  outletPressure: f64,
  volumesPtr: usize,
  rhsPtr: usize,
): void {
  const tc = <usize>numCells;
  const off1 = tc << 3;
  const off2 = (2 * tc) << 3;
  const off3 = (3 * tc) << 3;
  const off4 = (4 * tc) << 3;
  const gm1 = gamma - 1.0;
  const invGm1 = 1.0 / gm1;

  for (let f: i32 = 0; f < numFaces; f++) {
    const uf = <usize>f;
    const f8 = uf << 3;
    const cell = load<i32>(cellPtr + (uf << 2));
    const area = load<f64>(areaPtr + f8);
    const nx = load<f64>(nxPtr + f8);
    const ny = load<f64>(nyPtr + f8);
    const nz = load<f64>(nzPtr + f8);
    const bcCode = load<u8>(bcTypePtr + uf);

    const cOff = <usize>cell << 3;
    const rhoL = load<f64>(statePtr + cOff);
    const ruL = load<f64>(statePtr + off1 + cOff);
    const rvL = load<f64>(statePtr + off2 + cOff);
    const rwL = load<f64>(statePtr + off3 + cOff);
    const rEL = load<f64>(statePtr + off4 + cOff);

    let rhoR = rhoL;
    let ruR = ruL;
    let rvR = rvL;
    let rwR = rwL;
    let rER = rEL;

    if (bcCode == 1) {
      const rqn = ruL * nx + rvL * ny + rwL * nz;
      ruR = ruL - 2.0 * rqn * nx;
      rvR = rvL - 2.0 * rqn * ny;
      rwR = rwL - 2.0 * rqn * nz;
    } else if (bcCode == 2) {
      const srcPtr = hasInlet != 0 ? inletPtr : hasFarfield != 0 ? farfieldPtr : 0;
      if (srcPtr != 0) {
        rhoR = load<f64>(srcPtr);
        ruR = load<f64>(srcPtr + 8);
        rvR = load<f64>(srcPtr + 16);
        rwR = load<f64>(srcPtr + 24);
        rER = load<f64>(srcPtr + 32);
      }
    } else if (bcCode == 3) {
      if (hasOutletP != 0) {
        const rhoSafe = rhoL < minRho ? minRho : rhoL;
        const u = ruL / rhoSafe;
        const v = rvL / rhoSafe;
        const w = rwL / rhoSafe;
        const ke = 0.5 * rhoSafe * (u * u + v * v + w * w);
        let pInt = gm1 * (rEL - ke);
        if (pInt < minP) pInt = minP;
        const c = Math.sqrt((gamma * pInt) / rhoSafe);
        const qn = u * nx + v * ny + w * nz;
        if (qn < c) {
          rhoR = rhoSafe;
          rER = outletPressure * invGm1 + ke;
        }
      }
    } else if (hasFarfield != 0) {
      rhoR = load<f64>(farfieldPtr);
      ruR = load<f64>(farfieldPtr + 8);
      rvR = load<f64>(farfieldPtr + 16);
      rwR = load<f64>(farfieldPtr + 24);
      rER = load<f64>(farfieldPtr + 32);
    }

    if (fluxKind == 1) {
      evalRoeFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, entropyFixDelta, _cfdFluxTmp,
      );
    } else if (fluxKind == 2) {
      evalRusanovFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, _cfdFluxTmp,
      );
    } else {
      evalHllcFlux5(
        rhoL, ruL, rvL, rwL, rEL,
        rhoR, ruR, rvR, rwR, rER,
        nx, ny, nz, gamma, minRho, minP, _cfdFluxTmp,
      );
    }

    store<f64>(rhsPtr + cOff, load<f64>(rhsPtr + cOff) - load<f64>(_cfdFluxTmp) * area);
    store<f64>(rhsPtr + off1 + cOff, load<f64>(rhsPtr + off1 + cOff) - load<f64>(_cfdFluxTmp + 8) * area);
    store<f64>(rhsPtr + off2 + cOff, load<f64>(rhsPtr + off2 + cOff) - load<f64>(_cfdFluxTmp + 16) * area);
    store<f64>(rhsPtr + off3 + cOff, load<f64>(rhsPtr + off3 + cOff) - load<f64>(_cfdFluxTmp + 24) * area);
    store<f64>(rhsPtr + off4 + cOff, load<f64>(rhsPtr + off4 + cOff) - load<f64>(_cfdFluxTmp + 32) * area);
  }

  if (volumesPtr != 0) {
    divideRhsByVolumes(numCells, volumesPtr, rhsPtr);
  }
}

/** Batched 3D Rusanov (local Lax-Friedrichs) numerical interface flux evaluation for DG/FVM. */
export function cfd_dgRusanovFluxBatch(
  nFaces: i32,
  uLPtr: usize,
  uRPtr: usize,
  stride: i32,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  minRho: f64,
  minP: f64,
  outFluxPtr: usize,
): void {
  const fStride = <usize>stride << 3;
  for (let f: i32 = 0; f < nFaces; f++) {
    const off = <usize>f * fStride;
    const lOff = uLPtr + off;
    const rOff = uRPtr + off;
    const oOff = outFluxPtr + off;
    evalRusanovFlux5(
      load<f64>(lOff), load<f64>(lOff + 8), load<f64>(lOff + 16), load<f64>(lOff + 24), load<f64>(lOff + 32),
      load<f64>(rOff), load<f64>(rOff + 8), load<f64>(rOff + 16), load<f64>(rOff + 24), load<f64>(rOff + 32),
      nx, ny, nz, gamma, minRho, minP, oOff,
    );
  }
}

/**
 * Strong-form Nodal DG Lagrange differentiation contraction + surface penalty accumulation
 * across `nLines` 1D nodal lines of `n1` GLL nodes and `nVars` conserved variables.
 */
export function cfd_dgLagrangeDerivContract(
  nLines: i32,
  n1: i32,
  nVars: i32,
  dPtr: usize,
  lineFluxPtr: usize,
  numFluxLPtr: usize,
  numFluxRPtr: usize,
  invW0: f64,
  invWn: f64,
  scale: f64,
  outRhsPtr: usize,
): void {
  const last = n1 - 1;
  const lineStride = <usize>nVars * <usize>n1;
  const ifaceStride = <usize>nVars;

  for (let line: i32 = 0; line < nLines; line++) {
    const lFluxBase = lineFluxPtr + (<usize>line * lineStride << 3);
    const lOutBase = outRhsPtr + (<usize>line * lineStride << 3);
    const lNumL = numFluxLPtr + (<usize>line * ifaceStride << 3);
    const lNumR = numFluxRPtr + (<usize>line * ifaceStride << 3);

    for (let k: i32 = 0; k < n1; k++) {
      const dRowOff = dPtr + ((<usize>k * <usize>n1) << 3);
      for (let m: i32 = 0; m < nVars; m++) {
        const fBase = lFluxBase + ((<usize>m * <usize>n1) << 3);
        let dF: f64 = 0.0;
        for (let j: i32 = 0; j < n1; j++) {
          dF += load<f64>(dRowOff + (<usize>j << 3)) * load<f64>(fBase + (<usize>j << 3));
        }
        if (k == 0) {
          dF -= invW0 * (load<f64>(lNumL + (<usize>m << 3)) - load<f64>(fBase));
        }
        if (k == last) {
          dF += invWn * (load<f64>(lNumR + (<usize>m << 3)) - load<f64>(fBase + (<usize>last << 3)));
        }
        const outOff = lOutBase + ((<usize>m * <usize>n1 + <usize>k) << 3);
        store<f64>(outOff, load<f64>(outOff) + scale * dF);
      }
    }
  }
}

@inline
function dgEvalLinePass(
  nElemDir: i32,
  n1: i32,
  elemStride: usize,
  nodeStride: usize,
  baseElem: usize,
  baseLoc: usize,
  nxDir: f64,
  nyDir: f64,
  nzDir: f64,
  scale: f64,
  bcPeriodic: bool,
  useHllc: bool,
  gamma: f64,
  minRho: f64,
  minP: f64,
  td: usize,
  dPtr: usize,
  invW0: f64,
  invWn: f64,
  statePtr: usize,
  rhsPtr: usize,
  lineFluxPtr: usize,
  numFluxLPtr: usize,
  numFluxRPtr: usize,
): void {
  const last = n1 - 1;
  const off1 = td << 3;
  const off2 = (2 * td) << 3;
  const off3 = (3 * td) << 3;
  const off4 = (4 * td) << 3;

  for (let e: i32 = 0; e < nElemDir; e++) {
    const eLeft: i32 = e > 0 ? e - 1 : bcPeriodic ? nElemDir - 1 : -1;
    const eRight: i32 = e < nElemDir - 1 ? e + 1 : bcPeriodic ? 0 : -1;
    const lineDof0 = baseElem + <usize>e * elemStride + baseLoc;

    // 1. Physical fluxes along 1D nodal line
    for (let k: i32 = 0; k < n1; k++) {
      const dofOff = (lineDof0 + <usize>k * nodeStride) << 3;
      evalEulerFlux5(
        load<f64>(statePtr + dofOff),
        load<f64>(statePtr + off1 + dofOff),
        load<f64>(statePtr + off2 + dofOff),
        load<f64>(statePtr + off3 + dofOff),
        load<f64>(statePtr + off4 + dofOff),
        nxDir, nyDir, nzDir, gamma, minRho, minP, _cfdFluxTmp,
      );
      for (let m: i32 = 0; m < 5; m++) {
        store<f64>(
          lineFluxPtr + ((<usize>m * <usize>n1 + <usize>k) << 3),
          load<f64>(_cfdFluxTmp + (<usize>m << 3)),
        );
      }
    }

    // 2. Left interface numerical flux (k = 0)
    const r0Off = lineDof0 << 3;
    const rhoR0 = load<f64>(statePtr + r0Off);
    const ruR0 = load<f64>(statePtr + off1 + r0Off);
    const rvR0 = load<f64>(statePtr + off2 + r0Off);
    const rwR0 = load<f64>(statePtr + off3 + r0Off);
    const rER0 = load<f64>(statePtr + off4 + r0Off);

    let rhoL0 = rhoR0;
    let ruL0 = ruR0;
    let rvL0 = rvR0;
    let rwL0 = rwR0;
    let rEL0 = rER0;
    if (eLeft >= 0) {
      const l0Off = (baseElem + <usize>eLeft * elemStride + baseLoc + <usize>last * nodeStride) << 3;
      rhoL0 = load<f64>(statePtr + l0Off);
      ruL0 = load<f64>(statePtr + off1 + l0Off);
      rvL0 = load<f64>(statePtr + off2 + l0Off);
      rwL0 = load<f64>(statePtr + off3 + l0Off);
      rEL0 = load<f64>(statePtr + off4 + l0Off);
    }
    if (useHllc) {
      evalHllcFlux5(rhoL0, ruL0, rvL0, rwL0, rEL0, rhoR0, ruR0, rvR0, rwR0, rER0, nxDir, nyDir, nzDir, gamma, minRho, minP, numFluxLPtr);
    } else {
      evalRusanovFlux5(rhoL0, ruL0, rvL0, rwL0, rEL0, rhoR0, ruR0, rvR0, rwR0, rER0, nxDir, nyDir, nzDir, gamma, minRho, minP, numFluxLPtr);
    }

    // 3. Right interface numerical flux (k = last)
    const l1Off = (lineDof0 + <usize>last * nodeStride) << 3;
    const rhoL1 = load<f64>(statePtr + l1Off);
    const ruL1 = load<f64>(statePtr + off1 + l1Off);
    const rvL1 = load<f64>(statePtr + off2 + l1Off);
    const rwL1 = load<f64>(statePtr + off3 + l1Off);
    const rEL1 = load<f64>(statePtr + off4 + l1Off);

    let rhoR1 = rhoL1;
    let ruR1 = ruL1;
    let rvR1 = rvL1;
    let rwR1 = rwL1;
    let rER1 = rEL1;
    if (eRight >= 0) {
      const r1Off = (baseElem + <usize>eRight * elemStride + baseLoc) << 3;
      rhoR1 = load<f64>(statePtr + r1Off);
      ruR1 = load<f64>(statePtr + off1 + r1Off);
      rvR1 = load<f64>(statePtr + off2 + r1Off);
      rwR1 = load<f64>(statePtr + off3 + r1Off);
      rER1 = load<f64>(statePtr + off4 + r1Off);
    }
    if (useHllc) {
      evalHllcFlux5(rhoL1, ruL1, rvL1, rwL1, rEL1, rhoR1, ruR1, rvR1, rwR1, rER1, nxDir, nyDir, nzDir, gamma, minRho, minP, numFluxRPtr);
    } else {
      evalRusanovFlux5(rhoL1, ruL1, rvL1, rwL1, rEL1, rhoR1, ruR1, rvR1, rwR1, rER1, nxDir, nyDir, nzDir, gamma, minRho, minP, numFluxRPtr);
    }

    // 4. Lagrange derivative contraction + surface penalty
    for (let k: i32 = 0; k < n1; k++) {
      const dofOff = (lineDof0 + <usize>k * nodeStride) << 3;
      const dRowOff = dPtr + ((<usize>k * <usize>n1) << 3);
      for (let m: i32 = 0; m < 5; m++) {
        const fBase = lineFluxPtr + ((<usize>m * <usize>n1) << 3);
        let dF: f64 = 0.0;
        for (let j: i32 = 0; j < n1; j++) {
          dF += load<f64>(dRowOff + (<usize>j << 3)) * load<f64>(fBase + (<usize>j << 3));
        }
        if (k == 0) {
          dF -= invW0 * (load<f64>(numFluxLPtr + (<usize>m << 3)) - load<f64>(fBase));
        }
        if (k == last) {
          dF += invWn * (load<f64>(numFluxRPtr + (<usize>m << 3)) - load<f64>(fBase + (<usize>last << 3)));
        }
        const outOff = rhsPtr + (<usize>m * td << 3) + dofOff;
        store<f64>(outOff, load<f64>(outOff) + scale * dF);
      }
    }
  }
}

/**
 * Full 1D/3D Nodal DG strong-form volume flux derivative + surface Riemann penalty kernel.
 * Matches `CompressibleDgSolver.computeResidual` for both Rusanov (`fluxKind == 0`) and HLLC (`fluxKind == 1`).
 */
export function cfd_dgVolumeFluxDeriv3D(
  nx: i32,
  ny: i32,
  nz: i32,
  dx: f64,
  dy: f64,
  dz: f64,
  n1: i32,
  is3D: i32,
  fluxKind: i32,
  bcX: i32,
  bcY: i32,
  bcZ: i32,
  gamma: f64,
  minRho: f64,
  minP: f64,
  dPtr: usize,
  weightsPtr: usize,
  statePtr: usize,
  rhsPtr: usize,
): void {
  const is3DBool = is3D != 0;
  const nyNodes: i32 = is3DBool ? n1 : 1;
  const nzNodes: i32 = is3DBool ? n1 : 1;
  const nodesPerElem: usize = <usize>n1 * <usize>nyNodes * <usize>nzNodes;
  const td: usize = <usize>nx * <usize>ny * <usize>nz * nodesPerElem;

  memory.fill(rhsPtr, 0, (5 * td) << 3);

  const scratch = ensureScratchSlot(_cfdScratchSlot, (<usize>(5 * n1 + 10)) << 3);
  const lineFluxPtr = scratch;
  const numFluxLPtr = lineFluxPtr + (<usize>(5 * n1) << 3);
  const numFluxRPtr = numFluxLPtr + 40;

  const invW0 = 1.0 / load<f64>(weightsPtr);
  const invWn = 1.0 / load<f64>(weightsPtr + (<usize>(n1 - 1) << 3));
  const useHllc = fluxKind == 1;

  // X-direction pass
  const scaleX = -2.0 / dx;
  const bcXPer = bcX == 0;
  for (let ez: i32 = 0; ez < nz; ez++) {
    for (let ey: i32 = 0; ey < ny; ey++) {
      const baseElem = (<usize>ez * <usize>ny + <usize>ey) * <usize>nx * nodesPerElem;
      for (let iz: i32 = 0; iz < nzNodes; iz++) {
        for (let iy: i32 = 0; iy < nyNodes; iy++) {
          const baseLoc = (<usize>iz * <usize>nyNodes + <usize>iy) * <usize>n1;
          dgEvalLinePass(
            nx, n1, nodesPerElem, 1, baseElem, baseLoc,
            1.0, 0.0, 0.0, scaleX, bcXPer, useHllc, gamma, minRho, minP,
            td, dPtr, invW0, invWn, statePtr, rhsPtr,
            lineFluxPtr, numFluxLPtr, numFluxRPtr,
          );
        }
      }
    }
  }

  // Y-direction pass
  if (is3DBool && ny > 1) {
    const scaleY = -2.0 / dy;
    const bcYPer = bcY == 0;
    const elemStrideY = <usize>nx * nodesPerElem;
    const nodeStrideY = <usize>n1;
    for (let ez: i32 = 0; ez < nz; ez++) {
      for (let ex: i32 = 0; ex < nx; ex++) {
        const baseElem = (<usize>ez * <usize>ny * <usize>nx + <usize>ex) * nodesPerElem;
        for (let iz: i32 = 0; iz < nzNodes; iz++) {
          for (let ix: i32 = 0; ix < n1; ix++) {
            const baseLoc = <usize>iz * <usize>nyNodes * <usize>n1 + <usize>ix;
            dgEvalLinePass(
              ny, n1, elemStrideY, nodeStrideY, baseElem, baseLoc,
              0.0, 1.0, 0.0, scaleY, bcYPer, useHllc, gamma, minRho, minP,
              td, dPtr, invW0, invWn, statePtr, rhsPtr,
              lineFluxPtr, numFluxLPtr, numFluxRPtr,
            );
          }
        }
      }
    }
  }

  // Z-direction pass
  if (is3DBool && nz > 1) {
    const scaleZ = -2.0 / dz;
    const bcZPer = bcZ == 0;
    const elemStrideZ = <usize>nx * <usize>ny * nodesPerElem;
    const nodeStrideZ = <usize>n1 * <usize>nyNodes;
    for (let ey: i32 = 0; ey < ny; ey++) {
      for (let ex: i32 = 0; ex < nx; ex++) {
        const baseElem = (<usize>ey * <usize>nx + <usize>ex) * nodesPerElem;
        for (let iy: i32 = 0; iy < nyNodes; iy++) {
          for (let ix: i32 = 0; ix < n1; ix++) {
            const baseLoc = <usize>iy * <usize>n1 + <usize>ix;
            dgEvalLinePass(
              nz, n1, elemStrideZ, nodeStrideZ, baseElem, baseLoc,
              0.0, 0.0, 1.0, scaleZ, bcZPer, useHllc, gamma, minRho, minP,
              td, dPtr, invW0, invWn, statePtr, rhsPtr,
              lineFluxPtr, numFluxLPtr, numFluxRPtr,
            );
          }
        }
      }
    }
  }
}
