// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom AssemblyScript reservoir & field-management physics runtime for `@modelscript/intersect-std-lib`.
 *
 * Implements cleanroom formulations for Schlumberger INTERSECT completion, field-management
 * rate/BHP/watercut clamping, and VFP tubing lift using a zero-GC 2048-byte aligned slot ABI:
 *   - `0x000..0x07F` (128 B):  `META[32]`   (`i32`)
 *   - `0x080..0x57F` (1280 B): `CON[160]`   (`f64`) — parameter vector
 *   - `0x580..0x67F` (256 B):  `STATE[32]`  (`f64`) — internal state
 *   - `0x680..0x77F` (256 B):  `DSTATE[32]` (`f64`) — state rates / increments
 *   - `0x780..0x7FF` (128 B):  `IO[16]`     (`f64`) — I/O bus:
 *       Inputs:
 *         IO[0] = pressure (psia), IO[1] = bhp (psia), IO[2] = mobility (1/(cP*rb/stb)),
 *         IO[3] = rateIn (stb/d), IO[4] = waterCut (0..1), IO[5] = gor (scf/stb),
 *         IO[6] = thp (psia), IO[7] = dt (days)
 *       Outputs:
 *         IO[8] = out0, IO[9] = out1, IO[10] = out2, IO[11] = out3
 */

const OFF_CON: usize = 0x080;
const OFF_STATE: usize = 0x580;
const OFF_DSTATE: usize = 0x680;
const OFF_IO: usize = 0x780;

// Archetype IDs (must match `IntersectArchetypeId` in intersect-std-schemas.ts)
const ARCH_IX_PEACEMAN_WI: i32 = 10;
const ARCH_IX_FM_RATE_CLAMP: i32 = 11;
const ARCH_IX_VFP_BHP_LIFT: i32 = 12;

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

@inline
function findAxisIdx(slotPtr: usize, conCount: i32, axisBase: i32, len: i32, x: f64): i32 {
  if (len <= 1) return 0;
  const x0 = getCon(slotPtr, conCount, axisBase, 0.0);
  if (x <= x0) return 0;
  const xLast = getCon(slotPtr, conCount, axisBase + len - 1, x0);
  if (x >= xLast) return len - 2;
  for (let i: i32 = 0; i < len - 1; i++) {
    const hi = getCon(slotPtr, conCount, axisBase + i + 1, x0);
    if (x <= hi) return i;
  }
  return len - 2;
}

@inline
function axisWeight(slotPtr: usize, conCount: i32, axisBase: i32, idx: i32, x: f64): f64 {
  const lo = getCon(slotPtr, conCount, axisBase + idx, 0.0);
  const hi = getCon(slotPtr, conCount, axisBase + idx + 1, lo);
  const span = hi - lo;
  return span > 1e-12 ? clamp((x - lo) / span, 0.0, 1.0) : 0.0;
}

/**
 * Returns first safe 64-byte-aligned linear-memory offset above AssemblyScript's static data.
 */
export function ixGetArenaBase(): usize {
  return (__heap_base + 63) & ~(<usize>63);
}

/**
 * Initializes model state vector for the specified INTERSECT archetype.
 * Returns the number of active internal states.
 */
export function ixModelInit(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  if (archetypeId == ARCH_IX_FM_RATE_CLAMP) {
    setState(slotPtr, 0, 0.0);
    setDState(slotPtr, 0, 0.0);
    return 1;
  }
  if (archetypeId == ARCH_IX_PEACEMAN_WI || archetypeId == ARCH_IX_VFP_BHP_LIFT) {
    setState(slotPtr, 0, 0.0);
    setDState(slotPtr, 0, 0.0);
    return 0;
  }
  return conCount >= 0 ? 0 : -1;
}

/**
 * Evaluates the cleanroom INTERSECT physics kernel for a single archetype slot.
 * Returns 0 on success, -1 if archetypeId is unknown.
 */
export function ixModelEval(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  const pressure = getIo(slotPtr, 0) > 1e-6 ? getIo(slotPtr, 0) : 3000.0;
  const bhp = getIo(slotPtr, 1);
  const mobility = getIo(slotPtr, 2) > 0.0 ? getIo(slotPtr, 2) : 1.0;
  const rateIn = getIo(slotPtr, 3);
  const waterCut = clamp(getIo(slotPtr, 4), 0.0, 1.0);
  const gor = Math.max(0.0, getIo(slotPtr, 5));
  const thpIn = getIo(slotPtr, 6) > 0.0 ? getIo(slotPtr, 6) : 200.0;
  const dt = getIo(slotPtr, 7);

  if (archetypeId == ARCH_IX_PEACEMAN_WI) {
    // Peaceman (1978, 1983) anisotropic well productivity index:
    //   r_o = 0.28 * sqrt(sqrt(ky/kx)*dx^2 + sqrt(kx/ky)*dy^2) / ((ky/kx)^(1/4) + (kx/ky)^(1/4))
    //   WI  = unitFactor * 2 * pi * sqrt(kx * ky) * h / (ln(r_o / r_w) + skin)
    const kx = Math.max(1e-6, getCon(slotPtr, conCount, 0, 100.0));
    const ky = Math.max(1e-6, getCon(slotPtr, conCount, 1, 100.0));
    const h = Math.max(1e-6, getCon(slotPtr, conCount, 2, 50.0));
    const dx = Math.max(1e-6, getCon(slotPtr, conCount, 3, 100.0));
    const dy = Math.max(1e-6, getCon(slotPtr, conCount, 4, 100.0));
    const rw = Math.max(1e-6, getCon(slotPtr, conCount, 5, 0.25));
    const skin = getCon(slotPtr, conCount, 6, 0.0);
    const unitFactor = getCon(slotPtr, conCount, 7, 1.0);

    const kRatioYX = Math.sqrt(ky / kx);
    const kRatioXY = Math.sqrt(kx / ky);
    const roNum = 0.28 * Math.sqrt(kRatioYX * dx * dx + kRatioXY * dy * dy);
    const roDen = Math.sqrt(kRatioYX) + Math.sqrt(kRatioXY);
    const ro = Math.max(rw * 1.01, roNum / roDen);

    const kEff = Math.sqrt(kx * ky);
    const denom = Math.max(1e-6, Math.log(ro / rw) + skin);
    const wi = (unitFactor * 2.0 * Math.PI * kEff * h) / denom;
    const qRate = wi * mobility * (pressure - bhp);

    setIo(slotPtr, 8, wi);
    setIo(slotPtr, 9, ro);
    setIo(slotPtr, 10, qRate);
    setIo(slotPtr, 11, kEff);
    return 0;
  }

  if (archetypeId == ARCH_IX_FM_RATE_CLAMP) {
    // Field-management well constraint clamping: MAX_OIL_RATE, MIN_BHP, MAX_WATER_CUT, MAX_GAS_RATE, SHUT
    const maxOilRate = Math.max(0.0, getCon(slotPtr, conCount, 0, 2000.0));
    const minBhp = Math.max(0.0, getCon(slotPtr, conCount, 1, 1500.0));
    const maxWaterCut = clamp(getCon(slotPtr, conCount, 2, 0.8), 0.0, 1.0);
    const maxGasRate = Math.max(0.0, getCon(slotPtr, conCount, 3, 5000.0));
    const wi = Math.max(0.0, getCon(slotPtr, conCount, 4, 10.0));
    const shutFlag = getCon(slotPtr, conCount, 5, 0.0);

    if (shutFlag >= 0.5 || waterCut > maxWaterCut) {
      setState(slotPtr, 0, 2.0);
      setDState(slotPtr, 0, 0.0);
      setIo(slotPtr, 8, 0.0);
      setIo(slotPtr, 9, pressure);
      setIo(slotPtr, 10, 0.0);
      setIo(slotPtr, 11, 2.0); // 2.0 = well shut-in (SHUT or MAX_WATER_CUT)
      return 0;
    }

    const maxPotential = Math.max(0.0, wi * mobility * Math.max(0.0, pressure - minBhp));
    const targetRate = rateIn > 0.0 ? Math.min(rateIn, maxOilRate) : maxOilRate;
    let qOil = Math.min(targetRate, maxPotential);
    let qGas = (qOil * gor) / 1000.0;
    let clamped: f64 = qOil < maxPotential - 1e-9 || qOil >= maxOilRate - 1e-9 ? 1.0 : 0.0;

    if (maxGasRate > 0.0 && qGas > maxGasRate) {
      const scale = maxGasRate / qGas;
      qOil *= scale;
      qGas = maxGasRate;
      clamped = 1.0;
    }

    const effBhp =
      wi * mobility > 1e-12 ? clamp(pressure - qOil / (wi * mobility), minBhp, pressure) : minBhp;
    if (effBhp <= minBhp + 1e-6) {
      clamped = 1.0;
    }

    if (dt > 0.0) {
      setDState(slotPtr, 0, qOil);
    }
    setState(slotPtr, 0, clamped);

    setIo(slotPtr, 8, qOil);
    setIo(slotPtr, 9, effBhp);
    setIo(slotPtr, 10, qGas);
    setIo(slotPtr, 11, clamped); // 1.0 = clamped by FM constraint, 0.0 = unconstrained
    return 0;
  }

  if (archetypeId == ARCH_IX_VFP_BHP_LIFT) {
    // 2D Tabulated VFP bilinear BHP(rate, THP) lookup when CON[4]=nRate >= 2 and CON[5]=nThp >= 2
    const nRate = <i32>Math.floor(getCon(slotPtr, conCount, 4, 0.0));
    const nThp = <i32>Math.floor(getCon(slotPtr, conCount, 5, 0.0));
    if (nRate >= 2 && nThp >= 2 && conCount >= 6 + nRate + nThp + nRate * nThp) {
      const qAxis = 6;
      const thpAxis = 6 + nRate;
      const bhpGrid = thpAxis + nThp;
      const q = Math.max(0.0, rateIn);

      const iq = findAxisIdx(slotPtr, conCount, qAxis, nRate, q);
      const it = findAxisIdx(slotPtr, conCount, thpAxis, nThp, thpIn);
      const wq = axisWeight(slotPtr, conCount, qAxis, iq, q);
      const wt = axisWeight(slotPtr, conCount, thpAxis, it, thpIn);

      const b00 = getCon(slotPtr, conCount, bhpGrid + it * nRate + iq, 0.0);
      const b01 = getCon(slotPtr, conCount, bhpGrid + it * nRate + iq + 1, b00);
      const b10 = getCon(slotPtr, conCount, bhpGrid + (it + 1) * nRate + iq, b00);
      const b11 = getCon(slotPtr, conCount, bhpGrid + (it + 1) * nRate + iq + 1, b00);

      const row0 = b00 + wq * (b01 - b00);
      const row1 = b10 + wq * (b11 - b10);
      const reqBhp = row0 + wt * (row1 - row0);

      const dq = Math.max(
        1e-12,
        getCon(slotPtr, conCount, qAxis + iq + 1, 1.0) - getCon(slotPtr, conCount, qAxis + iq, 0.0),
      );
      const dBhpDq = ((1.0 - wt) * (b01 - b00) + wt * (b11 - b10)) / dq;

      setIo(slotPtr, 8, thpIn);
      setIo(slotPtr, 9, reqBhp);
      setIo(slotPtr, 10, reqBhp - thpIn);
      setIo(slotPtr, 11, dBhpDq);
      return 0;
    }

    // Analytical Beggs-Brill style hydrostatic + quadratic friction lift curve
    const depth = Math.max(0.0, getCon(slotPtr, conCount, 0, 8000.0));
    const gradHydro = Math.max(0.0, getCon(slotPtr, conCount, 1, 0.35));
    const fricCoeff = Math.max(0.0, getCon(slotPtr, conCount, 2, 1.5e-5));
    const thpMin = Math.max(14.7, getCon(slotPtr, conCount, 3, 150.0));

    const q = Math.max(0.0, rateIn);
    const dpHydro = gradHydro * depth;
    const dpFric = fricCoeff * q * q;
    const thpCalc = Math.max(thpMin, bhp - dpHydro - dpFric);
    const reqBhp = Math.max(thpMin, thpIn) + dpHydro + dpFric;

    setIo(slotPtr, 8, thpCalc);
    setIo(slotPtr, 9, reqBhp);
    setIo(slotPtr, 10, dpHydro);
    setIo(slotPtr, 11, dpFric);
    return 0;
  }

  return -1;
}
