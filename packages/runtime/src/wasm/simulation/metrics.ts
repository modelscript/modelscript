// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly In-Place Trajectory Scoring & Verification Metrics.
 *
 * Operates directly over linear-memory strided trajectory buffers
 * `(timePtr, trajPtr, numSteps, numOuts)` with zero heap allocations:
 *   1. Time-aligned Back-to-Back (B2B) RMSE, NMSE, max relative error,
 *      max absolute error, and tolerance discrepancy count against a reference buffer.
 *   2. Control step-response metrics: rise time, settling time, percent overshoot,
 *      steady-state error, steady-state value, and peak value.
 *   3. Energy / passivity bound check: max overall and step-to-step energy growth ratios.
 */

@inline
function readTraj(trajPtr: usize, step: i32, sigIdx: i32, numOuts: i32): f64 {
  return load<f64>(trajPtr + ((((step as usize) * (numOuts as usize)) + (sigIdx as usize)) << 3));
}

@inline
function readTime(timePtr: usize, step: i32): f64 {
  return load<f64>(timePtr + ((step as usize) << 3));
}

/**
 * Computes time-aligned Back-to-Back (B2B) error metrics between a simulated trajectory
 * `(timePtr, trajPtr, numSteps, numOuts)` and a reference trajectory
 * `(refTimePtr, refTrajPtr, refSteps, refOuts)`, matching `B2BEquivalenceVerifier`.
 *
 * @param sigMapPtr Optional `i32[numCols]` mapping test column `c` -> reference column index (0 = 1:1 up to min(numOuts, refOuts))
 * @param numCols Number of columns to compare (<= 0 defaults to min(numOuts, refOuts))
 * @param absTol Absolute tolerance for discrepancy counting (default 1e-4 if <= 0)
 * @param relTol Relative tolerance for discrepancy counting (default 1e-3 if <= 0)
 * @param outMetricsPtr Optional `f64[7]` output:
 *   `[0]`: RMSE
 *   `[1]`: NMSE (`sumSqErr / (sumSqRef + 1e-18)`)
 *   `[2]`: Max relative error (`|sim - ref| / (|ref| + 1e-9)`)
 *   `[3]`: Max absolute error
 *   `[4]`: Time of max absolute error
 *   `[5]`: Signal index of max absolute error
 *   `[6]`: Discrepancy count (`|sim - ref| > absTol + relTol * |ref|`)
 * @returns Overall RMSE across all time-aligned samples and compared signals
 */
export function sim_scoreB2BMetrics(
  timePtr: usize,
  trajPtr: usize,
  numSteps: i32,
  numOuts: i32,
  refTimePtr: usize,
  refTrajPtr: usize,
  refSteps: i32,
  refOuts: i32,
  sigMapPtr: usize = 0,
  numCols: i32 = 0,
  absTol: f64 = 1e-4,
  relTol: f64 = 1e-3,
  outMetricsPtr: usize = 0,
): f64 {
  if (
    timePtr == 0 ||
    trajPtr == 0 ||
    refTimePtr == 0 ||
    refTrajPtr == 0 ||
    numSteps <= 0 ||
    numOuts <= 0 ||
    refSteps <= 0 ||
    refOuts <= 0
  ) {
    if (outMetricsPtr != 0) {
      for (let k: usize = 0; k < 7; k++) {
        store<f64>(outMetricsPtr + (k << 3), 0.0);
      }
    }
    return 0.0;
  }

  let cols = numCols > 0 ? numCols : (numOuts < refOuts ? numOuts : refOuts);
  if (cols > numOuts) cols = numOuts;
  let aTol = absTol > 0.0 ? absTol : 1e-4;
  let rTol = relTol >= 0.0 ? relTol : 1e-3;

  let tRef0 = readTime(refTimePtr, 0);
  let tRefEnd = readTime(refTimePtr, refSteps - 1);

  let sumSqErr: f64 = 0.0;
  let sumSqRef: f64 = 0.0;
  let maxRelErr: f64 = 0.0;
  let maxAbsErr: f64 = 0.0;
  let maxErrTime: f64 = 0.0;
  let maxErrCol: i32 = 0;
  let discrepancies: i32 = 0;
  let sampleCount: i64 = 0;

  // Monotonic bracket hint for O(1) amortized lookup on sorted timestamps
  let hintLow: i32 = 0;

  for (let i: i32 = 0; i < numSteps; i++) {
    let t = readTime(timePtr, i);
    if (t < tRef0 - 1e-9 || t > tRefEnd + 1e-9) {
      continue;
    }

    let low: i32 = 0;
    let high: i32 = refSteps - 1;
    let alpha: f64 = 0.0;

    if (t <= tRef0 || refSteps == 1) {
      low = 0;
      high = 0;
      alpha = 0.0;
    } else if (t >= tRefEnd) {
      low = refSteps - 1;
      high = refSteps - 1;
      alpha = 0.0;
    } else {
      if (hintLow >= 0 && hintLow < refSteps - 1) {
        let th0 = readTime(refTimePtr, hintLow);
        let th1 = readTime(refTimePtr, hintLow + 1);
        if (t >= th0 && t <= th1) {
          low = hintLow;
          high = hintLow + 1;
        } else {
          // Advance hint if slightly ahead, otherwise binary search
          while (hintLow + 1 < refSteps - 1 && readTime(refTimePtr, hintLow + 1) < t) {
            hintLow++;
          }
          if (readTime(refTimePtr, hintLow) <= t && readTime(refTimePtr, hintLow + 1) >= t) {
            low = hintLow;
            high = hintLow + 1;
          } else {
            let bLo: i32 = 0;
            let bHi: i32 = refSteps - 1;
            while (bHi - bLo > 1) {
              let mid = (bLo + bHi) >> 1;
              if (readTime(refTimePtr, mid) <= t) {
                bLo = mid;
              } else {
                bHi = mid;
              }
            }
            low = bLo;
            high = bHi;
            hintLow = low;
          }
        }
      }
      let t0 = readTime(refTimePtr, low);
      let t1 = readTime(refTimePtr, high);
      let dtSpan = t1 - t0;
      alpha = dtSpan > 1e-12 ? (t - t0) / dtSpan : 0.0;
    }

    for (let c: i32 = 0; c < cols; c++) {
      let refCol = sigMapPtr != 0 ? load<i32>(sigMapPtr + ((c as usize) << 2)) : c;
      if (refCol < 0 || refCol >= refOuts) continue;

      let simVal = readTraj(trajPtr, i, c, numOuts);
      let y0 = readTraj(refTrajPtr, low, refCol, refOuts);
      let y1 = readTraj(refTrajPtr, high, refCol, refOuts);
      let refVal = y0 + alpha * (y1 - y0);

      let err = simVal - refVal;
      let absErr = Math.abs(err);
      let relErr = absErr / (Math.abs(refVal) + 1e-9);
      let allowedTol = aTol + rTol * Math.abs(refVal);

      sumSqErr += err * err;
      sumSqRef += refVal * refVal;
      sampleCount++;

      if (relErr > maxRelErr) maxRelErr = relErr;
      if (absErr > maxAbsErr) {
        maxAbsErr = absErr;
        maxErrTime = t;
        maxErrCol = c;
      }
      if (absErr > allowedTol) {
        discrepancies++;
      }
    }
  }

  let rmse: f64 = sampleCount > 0 ? Math.sqrt(sumSqErr / (sampleCount as f64)) : 0.0;
  let nmse: f64 = sampleCount > 0 ? sumSqErr / (sumSqRef + 1e-18) : 0.0;

  if (outMetricsPtr != 0) {
    store<f64>(outMetricsPtr, rmse);
    store<f64>(outMetricsPtr + 8, nmse);
    store<f64>(outMetricsPtr + 16, maxRelErr);
    store<f64>(outMetricsPtr + 24, maxAbsErr);
    store<f64>(outMetricsPtr + 32, maxErrTime);
    store<f64>(outMetricsPtr + 40, maxErrCol as f64);
    store<f64>(outMetricsPtr + 48, discrepancies as f64);
  }

  return rmse;
}

/**
 * Computes control step-response metrics for output column `signalIdx` in-place in linear memory.
 *
 * @param hasTarget Non-zero to score against `targetVal`; 0 uses final trajectory sample `x[numSteps - 1]`
 * @param targetVal Reference step target value (used when `hasTarget != 0`)
 * @param settlingBand Tolerance band fraction (e.g. 0.02 for 2%)
 * @param steadyWindowFrac Tail window fraction for steady-state error mean (e.g. 0.1 for last 10%)
 * @param outMetricsPtr Optional `f64[6]` output:
 *   `[0]`: riseTime (10% -> 90% crossing interval with linear interpolation)
 *   `[1]`: settlingTime (first time after which signal remains within tolerance band)
 *   `[2]`: percentOvershoot (%)
 *   `[3]`: steadyStateError (`|steadyStateMean - ref|`)
 *   `[4]`: peakValue
 *   `[5]`: steadyStateValue
 * @returns settlingTime
 */
export function sim_scoreStepResponse(
  timePtr: usize,
  trajPtr: usize,
  numSteps: i32,
  numOuts: i32,
  signalIdx: i32,
  hasTarget: i32 = 0,
  targetVal: f64 = 0.0,
  settlingBand: f64 = 0.02,
  steadyWindowFrac: f64 = 0.1,
  outMetricsPtr: usize = 0,
): f64 {
  if (timePtr == 0 || trajPtr == 0 || numSteps <= 0 || numOuts <= 0 || signalIdx < 0 || signalIdx >= numOuts) {
    if (outMetricsPtr != 0) {
      for (let k: usize = 0; k < 6; k++) {
        store<f64>(outMetricsPtr + (k << 3), 0.0);
      }
    }
    return 0.0;
  }

  let t0 = readTime(timePtr, 0);
  let tEnd = readTime(timePtr, numSteps - 1);
  let x0 = readTraj(trajPtr, 0, signalIdx, numOuts);
  let xEnd = readTraj(trajPtr, numSteps - 1, signalIdx, numOuts);
  let ref = hasTarget != 0 ? targetVal : xEnd;
  let band = settlingBand > 0.0 ? settlingBand : 0.02;
  let winFrac = steadyWindowFrac > 0.0 ? steadyWindowFrac : 0.1;

  // 1. Peak, min/max, and settling band tracking
  let minVal = x0;
  let maxVal = x0;
  let absRefBand = Math.abs(ref) * band;
  let settleTol = absRefBand > band ? absRefBand : band;
  let lastOutOfBand: i32 = Math.abs(x0 - ref) > settleTol ? 0 : -1;

  // Rise time (10% -> 90%)
  let amp = ref - x0;
  let hasRise = Math.abs(amp) > 1e-12;
  let v10 = x0 + 0.1 * amp;
  let v90 = x0 + 0.9 * amp;
  let found10 = false;
  let found90 = false;
  let t10 = t0;
  let t90 = tEnd;
  let prevX = x0;
  let prevT = t0;

  if (hasRise) {
    if ((amp > 0.0 && x0 >= v10) || (amp < 0.0 && x0 <= v10)) {
      found10 = true;
      t10 = t0;
    }
    if ((amp > 0.0 && x0 >= v90) || (amp < 0.0 && x0 <= v90)) {
      found90 = true;
      t90 = t0;
    }
  }

  for (let i: i32 = 1; i < numSteps; i++) {
    let xi = readTraj(trajPtr, i, signalIdx, numOuts);
    let ti = readTime(timePtr, i);

    if (xi < minVal) minVal = xi;
    if (xi > maxVal) maxVal = xi;

    if (Math.abs(xi - ref) > settleTol) {
      lastOutOfBand = i;
    }

    if (hasRise) {
      if (!found10) {
        let crossed10 = amp > 0.0 ? (prevX < v10 && xi >= v10) : (prevX > v10 && xi <= v10);
        if (crossed10) {
          let denom = xi - prevX;
          let alpha = Math.abs(denom) > 1e-15 ? (v10 - prevX) / denom : 0.0;
          t10 = prevT + alpha * (ti - prevT);
          found10 = true;
        }
      }
      if (!found90) {
        let crossed90 = amp > 0.0 ? (prevX < v90 && xi >= v90) : (prevX > v90 && xi <= v90);
        if (crossed90) {
          let denom = xi - prevX;
          let alpha = Math.abs(denom) > 1e-15 ? (v90 - prevX) / denom : 0.0;
          t90 = prevT + alpha * (ti - prevT);
          found90 = true;
        }
      }
    }

    prevX = xi;
    prevT = ti;
  }

  let riseTime: f64 = 0.0;
  if (hasRise) {
    riseTime = (found10 && found90 && t90 >= t10) ? (t90 - t10) : (tEnd - t0);
  }

  let settlingTime: f64;
  if (lastOutOfBand == -1) {
    settlingTime = t0;
  } else if (lastOutOfBand >= numSteps - 1) {
    settlingTime = tEnd;
  } else {
    settlingTime = readTime(timePtr, lastOutOfBand + 1);
  }

  // Percent overshoot
  let overshoot: f64 = 0.0;
  let denom = Math.abs(amp) > 1e-12 ? Math.abs(amp) : (Math.abs(ref) > 1e-12 ? Math.abs(ref) : 1.0);
  if (ref > x0) {
    let diff = maxVal - ref;
    overshoot = diff <= 0.0 ? 0.0 : (diff / denom) * 100.0;
  } else if (ref < x0) {
    let diff = ref - minVal;
    overshoot = diff <= 0.0 ? 0.0 : (diff / denom) * 100.0;
  } else {
    let d1 = Math.abs(maxVal - ref);
    let d2 = Math.abs(ref - minVal);
    overshoot = ((d1 > d2 ? d1 : d2) / denom) * 100.0;
  }

  // Steady-state mean & error over final windowFrac
  let winCount = Math.floor((numSteps as f64) * winFrac) as i32;
  if (winCount < 1) winCount = 1;
  if (winCount > numSteps) winCount = numSteps;
  let ssSum: f64 = 0.0;
  for (let i: i32 = numSteps - winCount; i < numSteps; i++) {
    ssSum += readTraj(trajPtr, i, signalIdx, numOuts);
  }
  let steadyStateVal = ssSum / (winCount as f64);
  let steadyStateError = Math.abs(steadyStateVal - ref);

  let peakValue: f64;
  if (amp > 0.0) {
    peakValue = maxVal;
  } else if (amp < 0.0) {
    peakValue = minVal;
  } else {
    peakValue = Math.abs(maxVal) >= Math.abs(minVal) ? maxVal : minVal;
  }

  if (outMetricsPtr != 0) {
    store<f64>(outMetricsPtr, riseTime);
    store<f64>(outMetricsPtr + 8, settlingTime);
    store<f64>(outMetricsPtr + 16, overshoot);
    store<f64>(outMetricsPtr + 24, steadyStateError);
    store<f64>(outMetricsPtr + 32, peakValue);
    store<f64>(outMetricsPtr + 40, steadyStateVal);
  }

  return settlingTime;
}

/**
 * Computes energy / passivity bound metrics across simulation steps.
 *
 * @param energySigIdx >= 0 uses `|traj[step, energySigIdx]|`; < 0 uses L2 energy proxy `sum_j traj[step, j]^2`
 * @param maxGrowthRatio Maximum allowable overall energy growth ratio (`eMax / max(1e-9, e0)`); <= 0 defaults to 1.05
 * @param outMetricsPtr Optional `f64[5]` output:
 *   `[0]`: overallGrowthRatio (`eMax / max(1e-9, e0)`)
 *   `[1]`: maxStepGrowthRatio (`max_{i>=1} e[i] / max(1e-9, e[i-1])`)
 *   `[2]`: initialEnergy (`e0`)
 *   `[3]`: maxEnergy (`eMax`)
 *   `[4]`: passivitySatisfied (`1.0` if `overallGrowthRatio <= maxGrowthRatio`, else `0.0`)
 * @returns overallGrowthRatio
 */
export function sim_scorePassivity(
  trajPtr: usize,
  numSteps: i32,
  numOuts: i32,
  energySigIdx: i32 = -1,
  maxGrowthRatio: f64 = 1.05,
  outMetricsPtr: usize = 0,
): f64 {
  if (trajPtr == 0 || numSteps <= 0 || numOuts <= 0) {
    if (outMetricsPtr != 0) {
      store<f64>(outMetricsPtr, 1.0);
      store<f64>(outMetricsPtr + 8, 1.0);
      store<f64>(outMetricsPtr + 16, 0.0);
      store<f64>(outMetricsPtr + 24, 0.0);
      store<f64>(outMetricsPtr + 32, 1.0);
    }
    return 1.0;
  }

  let limit = maxGrowthRatio > 0.0 ? maxGrowthRatio : 1.05;
  let useSingle = energySigIdx >= 0 && energySigIdx < numOuts;

  let e0: f64 = 0.0;
  if (useSingle) {
    e0 = Math.abs(readTraj(trajPtr, 0, energySigIdx, numOuts));
  } else {
    for (let j: i32 = 0; j < numOuts; j++) {
      let v = readTraj(trajPtr, 0, j, numOuts);
      e0 += v * v;
    }
  }

  let eMax = e0;
  let prevE = e0;
  let maxStepRatio: f64 = 1.0;

  for (let i: i32 = 1; i < numSteps; i++) {
    let ei: f64 = 0.0;
    if (useSingle) {
      ei = Math.abs(readTraj(trajPtr, i, energySigIdx, numOuts));
    } else {
      for (let j: i32 = 0; j < numOuts; j++) {
        let v = readTraj(trajPtr, i, j, numOuts);
        ei += v * v;
      }
    }
    if (ei > eMax) eMax = ei;
    let denomPrev = prevE > 1e-9 ? prevE : 1e-9;
    let stepRatio = ei / denomPrev;
    if (stepRatio > maxStepRatio) maxStepRatio = stepRatio;
    prevE = ei;
  }

  let denom0 = e0 > 1e-9 ? e0 : 1e-9;
  let overallRatio = eMax / denom0;
  let satisfied = overallRatio <= limit ? 1.0 : 0.0;

  if (outMetricsPtr != 0) {
    store<f64>(outMetricsPtr, overallRatio);
    store<f64>(outMetricsPtr + 8, maxStepRatio);
    store<f64>(outMetricsPtr + 16, e0);
    store<f64>(outMetricsPtr + 24, eMax);
    store<f64>(outMetricsPtr + 32, satisfied);
  }

  return overallRatio;
}
