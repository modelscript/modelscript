// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom AssemblyScript UQ, History Matching & Grid Arithmetic runtime
 * for `@modelscript/tnavigator-std-lib`.
 *
 * Implements public-literature numerical formulations (McKay, Beckman & Conover 1979 LHS;
 * Acklam 2003 inverse normal CDF quantile transform; weighted least-squares RMSE history matching;
 * bounded affine-power grid arithmetic evaluation) using a zero-GC 2048-byte aligned slot ABI:
 *   - `0x000..0x07F` (128 B):  `META[32]`   (`i32`)
 *   - `0x080..0x57F` (1280 B): `CON[160]`   (`f64`) — model parameter vector
 *   - `0x580..0x67F` (256 B):  `STATE[32]`  (`f64`) — accumulated ensemble / HM / arithmetic state
 *   - `0x680..0x77F` (256 B):  `DSTATE[32]` (`f64`) — step increments / residuals
 *   - `0x780..0x7FF` (128 B):  `IO[16]`     (`f64`) — I/O bus:
 *       Inputs:
 *         IO[0] = u (LHS quantile in (0, 1))
 *         IO[1] = simValue (simulated metric for HM_RMSE)
 *         IO[2] = obsValue (observed override for HM_RMSE; NaN falls back to CON[0])
 *         IO[3] = weight (weight override for HM_RMSE; NaN falls back to CON[1])
 *         IO[4] = baseValue (grid array cell value for ARITH_MULT)
 *         IO[5] = multiplier (realization multiplier for ARITH_MULT)
 *         IO[6] = dt (time step)
 *         IO[7] = aux (auxiliary scalar)
 *       Outputs:
 *         IO[8] = out0, IO[9] = out1, IO[10] = out2, IO[11] = out3
 */

const OFF_CON: usize = 0x080;
const OFF_STATE: usize = 0x580;
const OFF_DSTATE: usize = 0x680;
const OFF_IO: usize = 0x780;

// Archetype IDs (must match `TNavigatorArchetypeId` in tnavigator-std-schemas.ts)
const ARCH_TNAV_LHS_QUANTILE: i32 = 10;
const ARCH_TNAV_HM_RMSE: i32 = 11;
const ARCH_TNAV_ARITH_MULT: i32 = 12;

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
 * Acklam's rational approximation for the inverse standard normal CDF (zero-GC scalar implementation).
 */
function inverseNormalCdf(pRaw: f64): f64 {
  const p = clamp(pRaw, 1e-12, 1.0 - 1e-12);

  const a0: f64 = -3.969683028665376e1;
  const a1: f64 = 2.209460984245205e2;
  const a2: f64 = -2.759285104469687e2;
  const a3: f64 = 1.38357751867269e2;
  const a4: f64 = -3.066479806614716e1;
  const a5: f64 = 2.506628277459239;

  const b0: f64 = -5.447609879822406e1;
  const b1: f64 = 1.615858368580409e2;
  const b2: f64 = -1.556989798598866e2;
  const b3: f64 = 6.680131188771972e1;
  const b4: f64 = -1.328068155288572e1;

  const c0: f64 = -7.784894002430293e-3;
  const c1: f64 = -3.223964580411365e-1;
  const c2: f64 = -2.400758277161838;
  const c3: f64 = -2.549732539343734;
  const c4: f64 = 4.374664141464968;
  const c5: f64 = 2.938163982698783;

  const d0: f64 = 7.784695709041462e-3;
  const d1: f64 = 3.224671290700398e-1;
  const d2: f64 = 2.445134137142996;
  const d3: f64 = 3.754408661907416;

  const pLow: f64 = 0.02425;
  const pHigh: f64 = 1.0 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2.0 * Math.log(p));
    return (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) / ((((d0 * q + d1) * q + d2) * q + d3) * q + 1.0);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) / (((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1.0);
  }
  const q = Math.sqrt(-2.0 * Math.log(1.0 - p));
  return -(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) / ((((d0 * q + d1) * q + d2) * q + d3) * q + 1.0);
}

/**
 * Returns first safe 64-byte-aligned linear-memory offset above AssemblyScript's static data.
 */
export function tnavGetArenaBase(): usize {
  return (__heap_base + 63) & ~(<usize>63);
}

/**
 * Initializes model state vector for the specified tNavigator archetype.
 * Returns the number of active internal states (or `-1` if unknown archetype).
 */
export function tnavModelInit(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  if (archetypeId == ARCH_TNAV_LHS_QUANTILE) {
    setState(slotPtr, 0, 0.0); // sampleCount
    setState(slotPtr, 1, 0.0); // runningSum
    setState(slotPtr, 2, 0.0); // runningSqSum
    setDState(slotPtr, 0, 0.0);
    return 3;
  }

  if (archetypeId == ARCH_TNAV_HM_RMSE) {
    setState(slotPtr, 0, 0.0); // weightedSqSum
    setState(slotPtr, 1, 0.0); // totalWeight
    setState(slotPtr, 2, 0.0); // evalCount
    setState(slotPtr, 3, 0.0); // normalizedSqSum
    setDState(slotPtr, 0, 0.0);
    return 4;
  }

  if (archetypeId == ARCH_TNAV_ARITH_MULT) {
    const initVal = getCon(slotPtr, conCount, 3, 1e-4);
    setState(slotPtr, 0, initVal); // lastOutput
    setState(slotPtr, 1, 0.0); // evalCount
    setDState(slotPtr, 0, 0.0);
    return 2;
  }

  return -1;
}

/**
 * Evaluates a tNavigator cleanroom model at the current I/O vector and updates `STATE`/`DSTATE`/`IO[8..11]`.
 */
export function tnavModelEval(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  if (archetypeId == ARCH_TNAV_LHS_QUANTILE) {
    const distKind = <i32>Math.round(getCon(slotPtr, conCount, 0, 0.0));
    const minRaw = getCon(slotPtr, conCount, 1, 0.5);
    const maxRaw = getCon(slotPtr, conCount, 2, 1.5);
    const lo = Math.min(minRaw, maxRaw);
    const hi = Math.max(minRaw, maxRaw);
    const meanOrMode = getCon(slotPtr, conCount, 3, 0.5 * (lo + hi));
    const stdDevIn = getCon(slotPtr, conCount, 4, (hi - lo) / 6.0);

    const uRaw = getIo(slotPtr, 0);
    const u = clamp(isNaN(uRaw) ? 0.5 : uRaw, 1e-12, 1.0 - 1e-12);
    const z = inverseNormalCdf(u);

    let val: f64 = lo;
    if (hi > lo) {
      if (distKind == 1) {
        // Triangular distribution inverse CDF
        const mode = clamp(meanOrMode, lo, hi);
        const fc = (mode - lo) / (hi - lo);
        if (u <= fc) {
          val = lo + Math.sqrt(u * (hi - lo) * Math.max(1e-12, mode - lo));
        } else {
          val = hi - Math.sqrt((1.0 - u) * (hi - lo) * Math.max(1e-12, hi - mode));
        }
      } else if (distKind == 2) {
        // Truncated Normal distribution
        const std = stdDevIn > 0.0 ? stdDevIn : (hi - lo) / 6.0;
        val = meanOrMode + std * z;
      } else if (distKind == 3) {
        // Truncated Lognormal distribution
        const meanPos = meanOrMode > 0.0 ? meanOrMode : Math.max(1e-6, 0.5 * (lo + hi));
        const stdPos = stdDevIn > 0.0 ? stdDevIn : Math.max(1e-6, (hi - lo) / 6.0);
        const varianceRatio = (stdPos * stdPos) / (meanPos * meanPos);
        const sigma2 = Math.log(1.0 + varianceRatio);
        const sigma = Math.sqrt(sigma2);
        const mu = Math.log(meanPos) - 0.5 * sigma2;
        val = Math.exp(mu + sigma * z);
      } else {
        // Uniform distribution
        val = lo + u * (hi - lo);
      }
      val = clamp(val, lo, hi);
    }

    const count = getState(slotPtr, 0) + 1.0;
    const sum = getState(slotPtr, 1) + val;
    const sqSum = getState(slotPtr, 2) + val * val;
    setState(slotPtr, 0, count);
    setState(slotPtr, 1, sum);
    setState(slotPtr, 2, sqSum);
    setDState(slotPtr, 0, val);

    const runningMean = sum / count;
    const variance = Math.max(0.0, sqSum / count - runningMean * runningMean);
    const runningStd = Math.sqrt(variance);

    setIo(slotPtr, 8, val);
    setIo(slotPtr, 9, z);
    setIo(slotPtr, 10, runningMean);
    setIo(slotPtr, 11, runningStd);
    return 0;
  }

  if (archetypeId == ARCH_TNAV_HM_RMSE) {
    const simRaw = getIo(slotPtr, 1);
    const sim = isNaN(simRaw) ? 0.0 : simRaw;
    const obsIo = getIo(slotPtr, 2);
    const obs = isNaN(obsIo) ? getCon(slotPtr, conCount, 0, 1800.0) : obsIo;
    const weightIo = getIo(slotPtr, 3);
    const w = Math.max(0.0, isNaN(weightIo) ? getCon(slotPtr, conCount, 1, 1.0) : weightIo);
    const sigma = Math.max(1e-9, getCon(slotPtr, conCount, 2, 100.0));
    const singleStep = getCon(slotPtr, conCount, 3, 0.0) > 0.5;

    const residual = sim - obs;
    const stepSq = w * residual * residual;
    const stepNormSq = w * (residual / sigma) * (residual / sigma);

    let weightedSqSum = singleStep ? stepSq : getState(slotPtr, 0) + stepSq;
    let totalWeight = singleStep ? w : getState(slotPtr, 1) + w;
    const evalCount = singleStep ? 1.0 : getState(slotPtr, 2) + 1.0;
    let normSqSum = singleStep ? stepNormSq : getState(slotPtr, 3) + stepNormSq;

    setState(slotPtr, 0, weightedSqSum);
    setState(slotPtr, 1, totalWeight);
    setState(slotPtr, 2, evalCount);
    setState(slotPtr, 3, normSqSum);
    setDState(slotPtr, 0, residual);

    const rmse = totalWeight > 0.0 ? Math.sqrt(weightedSqSum / totalWeight) : 0.0;

    setIo(slotPtr, 8, rmse);
    setIo(slotPtr, 9, residual);
    setIo(slotPtr, 10, stepSq);
    setIo(slotPtr, 11, stepNormSq);
    return 0;
  }

  if (archetypeId == ARCH_TNAV_ARITH_MULT) {
    const xRaw = getIo(slotPtr, 4);
    const x = isNaN(xRaw) ? 0.0 : xRaw;
    const multRaw = getIo(slotPtr, 5);
    const uqMult = isNaN(multRaw) ? 1.0 : Math.max(0.0, multRaw);

    const scale = getCon(slotPtr, conCount, 0, 1.0);
    const offset = getCon(slotPtr, conCount, 1, 0.0);
    const exponent = getCon(slotPtr, conCount, 2, 1.0);
    const minBound = getCon(slotPtr, conCount, 3, 1e-4);
    const maxBound = Math.max(minBound, getCon(slotPtr, conCount, 4, 1.0e6));

    let powered = x;
    if (exponent != 1.0) {
      powered = x >= 0.0 ? Math.pow(x, exponent) : -Math.pow(-x, exponent);
    }

    const raw = scale * uqMult * powered + offset;
    const clamped = clamp(raw, minBound, maxBound);
    const ratio = Math.abs(x) > 1e-12 ? clamped / x : clamped;
    const wasClamped: f64 = clamped != raw ? 1.0 : 0.0;

    setState(slotPtr, 0, clamped);
    setState(slotPtr, 1, getState(slotPtr, 1) + 1.0);
    setDState(slotPtr, 0, clamped - x);

    setIo(slotPtr, 8, clamped);
    setIo(slotPtr, 9, raw);
    setIo(slotPtr, 10, ratio);
    setIo(slotPtr, 11, wasClamped);
    return 0;
  }

  return -1;
}
