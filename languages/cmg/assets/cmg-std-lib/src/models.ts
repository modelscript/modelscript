// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom AssemblyScript reservoir physics runtime for `@modelscript/cmg-std-lib`.
 *
 * Implements public-literature formulations for CMG (GEM / STARS / Dual-Porosity)
 * physics kernels:
 *   - `ARCH_CMG_PR_EOS_Z = 10`: Peng-Robinson (1976) / SRK (1972) cubic EOS Z-factor
 *   - `ARCH_CMG_STARS_ARRHENIUS = 11`: Arrhenius thermal reaction kinetics & Andrade viscosity thinning
 *   - `ARCH_CMG_WARREN_ROOT_TRANSFER = 12`: Warren-Root (1963) / Kazemi matrix-fracture transfer
 *
 * Zero-GC 2048-byte aligned slot ABI:
 *   - `0x000..0x07F` (128 B):  `META[32]`   (`i32`)
 *   - `0x080..0x57F` (1280 B): `CON[160]`   (`f64`) — CMG model parameter vector
 *   - `0x580..0x67F` (256 B):  `STATE[32]`  (`f64`) — internal state vector
 *   - `0x680..0x77F` (256 B):  `DSTATE[32]` (`f64`) — state derivatives / rates
 *   - `0x780..0x7FF` (128 B):  `IO[16]`     (`f64`) — I/O bus (`IO[0..7]` in, `IO[8..11]` out)
 */

const OFF_CON: usize = 0x080;
const OFF_STATE: usize = 0x580;
const OFF_DSTATE: usize = 0x680;
const OFF_IO: usize = 0x780;

// Archetype IDs (must match `CmgArchetypeId` in cmg-std-schemas.ts)
const ARCH_CMG_PR_EOS_Z: i32 = 10;
const ARCH_CMG_STARS_ARRHENIUS: i32 = 11;
const ARCH_CMG_WARREN_ROOT_TRANSFER: i32 = 12;

@inline
function clamp(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

@inline
function getCon(slotPtr: usize, conCount: i32, idx: i32, fallback: f64): f64 {
  if (idx >= conCount) return fallback;
  const v = load<f64>(slotPtr + OFF_CON + (<usize>idx << 3));
  return isNaN(v) ? fallback : v;
}

@inline
function getState(slotPtr: usize, idx: i32): f64 {
  return load<f64>(slotPtr + OFF_STATE + (<usize>idx << 3));
}

@inline
function setState(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_STATE + (<usize>idx << 3), v);
}

@inline
function setDState(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_DSTATE + (<usize>idx << 3), v);
}

@inline
function getIo(slotPtr: usize, idx: i32): f64 {
  return load<f64>(slotPtr + OFF_IO + (<usize>idx << 3));
}

@inline
function setIo(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_IO + (<usize>idx << 3), v);
}

/**
 * Returns first safe 64-byte-aligned linear-memory offset above AssemblyScript's static data.
 */
export function cmgGetArenaBase(): usize {
  return (__heap_base + 63) & ~(<usize>63);
}

/**
 * Initializes model state vector for the specified CMG archetype.
 * Returns the number of active internal states.
 */
export function cmgModelInit(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  if (archetypeId == ARCH_CMG_STARS_ARRHENIUS) {
    setState(slotPtr, 0, 0.0); // cumulative reaction extent
    setDState(slotPtr, 0, 0.0);
    return 1;
  }

  if (archetypeId == ARCH_CMG_WARREN_ROOT_TRANSFER) {
    const pMatInit = getCon(slotPtr, conCount, 8, 15000.0);
    setState(slotPtr, 0, pMatInit); // matrix pressure (kPa or psia)
    setState(slotPtr, 1, 0.0); // cumulative matrix-fracture transfer volume
    setDState(slotPtr, 0, 0.0);
    return 2;
  }

  // Stateless algebraic EOS kernel
  setState(slotPtr, 0, 0.0);
  setDState(slotPtr, 0, 0.0);
  return 0;
}

/**
 * Evaluates the cleanroom CMG reservoir physics kernel for a single archetype slot.
 * Returns 0 on success, -1 if archetypeId is unknown.
 */
export function cmgModelEval(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  const pressure = getIo(slotPtr, 0) > 1e-6 ? getIo(slotPtr, 0) : 22000.0;
  const tempK = getIo(slotPtr, 1) > 1.0 ? getIo(slotPtr, 1) : 340.0;
  const bhpOrMat = getIo(slotPtr, 4);
  const dt = getIo(slotPtr, 5);
  const rateIn = getIo(slotPtr, 7);

  if (archetypeId == ARCH_CMG_PR_EOS_Z) {
    const pcKpa = Math.max(100.0, getCon(slotPtr, conCount, 0, 4600.0));
    const tcK = Math.max(50.0, getCon(slotPtr, conCount, 1, 304.2));
    const acentric = getCon(slotPtr, conCount, 2, 0.225);
    const eosType = getCon(slotPtr, conCount, 3, 0.0);
    const isSrk = eosType >= 0.5;

    const omegaA = isSrk ? 0.42748 : 0.45724;
    const omegaB = isSrk ? 0.08664 : 0.0778;
    const tr = Math.max(0.1, tempK / tcK);
    const m = isSrk
      ? 0.48 + 1.574 * acentric - 0.176 * acentric * acentric
      : 0.37464 + 1.54226 * acentric - 0.26992 * acentric * acentric;
    const alpha = Math.pow(1.0 + m * (1.0 - Math.sqrt(tr)), 2.0);
    const aParam = omegaA * ((tcK * tcK) / pcKpa) * alpha;
    const bParam = omegaB * (tcK / pcKpa);

    const pSafe = Math.max(10.0, pressure);
    const bigA = (aParam * pSafe) / Math.max(1.0, tempK * tempK);
    const bigB = (bParam * pSafe) / Math.max(1.0, tempK);

    const c2 = isSrk ? -1.0 : -(1.0 - bigB);
    const c1 = isSrk ? bigA - bigB - bigB * bigB : bigA - 3.0 * bigB * bigB - 2.0 * bigB;
    const c0 = isSrk ? -(bigA * bigB) : -(bigA * bigB - bigB * bigB - bigB * bigB * bigB);

    let z = 0.9;
    for (let iter: i32 = 0; iter < 24; iter++) {
      const f = ((z + c2) * z + c1) * z + c0;
      const df = (3.0 * z + 2.0 * c2) * z + c1;
      if (Math.abs(df) < 1e-12) break;
      const step = clamp(f / df, -0.25, 0.25);
      z = clamp(z - step, bigB + 0.05, 1.5);
    }
    z = clamp(z, 0.15, 1.5);

    const rhoMol = pSafe / (8.3144626 * Math.max(1.0, tempK) * z);

    setIo(slotPtr, 8, z);
    setIo(slotPtr, 9, bigA);
    setIo(slotPtr, 10, bigB);
    setIo(slotPtr, 11, rhoMol);
    return 0;
  }

  if (archetypeId == ARCH_CMG_STARS_ARRHENIUS) {
    const freqFactor = Math.max(0.0, getCon(slotPtr, conCount, 0, 1.0e5));
    const activationEnergy = Math.max(0.0, getCon(slotPtr, conCount, 1, 42000.0));
    const enthalpy = getCon(slotPtr, conCount, 2, 180000.0);
    const muBase = Math.max(0.01, getCon(slotPtr, conCount, 3, 25.0));
    const tRefK = Math.max(200.0, getCon(slotPtr, conCount, 4, 338.15));
    const viscBeta = getCon(slotPtr, conCount, 5, 2200.0);

    const tSafe = Math.max(200.0, tempK);
    const rGas = 8.3144626;
    const kArr = freqFactor * Math.exp(-activationEnergy / (rGas * tSafe));
    const conc = rateIn > 0.0 ? rateIn : 1.0;
    const rxnRate = kArr * conc;
    const qHeat = rxnRate * enthalpy;
    const muOil = Math.max(0.2, muBase * Math.exp(viscBeta * (1.0 / tSafe - 1.0 / tRefK)));

    let cumExtent = getState(slotPtr, 0);
    if (dt > 0.0) {
      cumExtent += rxnRate * dt;
      setState(slotPtr, 0, cumExtent);
    }
    setDState(slotPtr, 0, rxnRate);

    setIo(slotPtr, 8, kArr);
    setIo(slotPtr, 9, qHeat);
    setIo(slotPtr, 10, muOil);
    setIo(slotPtr, 11, cumExtent);
    return 0;
  }

  if (archetypeId == ARCH_CMG_WARREN_ROOT_TRANSFER) {
    const kMatrix = Math.max(1e-4, getCon(slotPtr, conCount, 0, 5.0));
    const dxFrac = Math.max(1e-3, getCon(slotPtr, conCount, 1, 4.0));
    const dyFrac = Math.max(1e-3, getCon(slotPtr, conCount, 2, 4.0));
    const dzFrac = Math.max(1e-3, getCon(slotPtr, conCount, 3, 2.0));
    const muOil = Math.max(0.05, getCon(slotPtr, conCount, 4, 1.5));
    const vBulk = Math.max(1e-3, getCon(slotPtr, conCount, 5, 6250.0));
    const cDarcy = Math.max(1e-9, getCon(slotPtr, conCount, 6, 8.527e-5));
    const vpMatCt = Math.max(1e-9, getCon(slotPtr, conCount, 7, 0.002));
    const pMatInit = Math.max(1.0, getCon(slotPtr, conCount, 8, 15000.0));

    const sigma = 4.0 * (1.0 / (dxFrac * dxFrac) + 1.0 / (dyFrac * dyFrac) + 1.0 / (dzFrac * dzFrac));
    const alpha = (sigma * cDarcy * kMatrix * vBulk) / muOil;

    let pMat = bhpOrMat > 0.0 ? bhpOrMat : getState(slotPtr, 0);
    if (pMat <= 0.0) pMat = pMatInit;

    let qTransfer: f64 = 0.0;
    if (dt > 0.0) {
      const cMat = vpMatCt / dt;
      const nextPMat = (cMat * pMat + alpha * pressure) / Math.max(1e-12, cMat + alpha);
      qTransfer = alpha * (nextPMat - pressure);
      const cumTrans = getState(slotPtr, 1) + qTransfer * dt;
      pMat = nextPMat;
      setState(slotPtr, 0, pMat);
      setState(slotPtr, 1, cumTrans);
      setDState(slotPtr, 0, -qTransfer / vpMatCt);
    } else {
      qTransfer = alpha * (pMat - pressure);
      setDState(slotPtr, 0, -qTransfer / vpMatCt);
    }

    setIo(slotPtr, 8, qTransfer);
    setIo(slotPtr, 9, sigma);
    setIo(slotPtr, 10, pMat);
    setIo(slotPtr, 11, alpha);
    return 0;
  }

  return -1;
}
