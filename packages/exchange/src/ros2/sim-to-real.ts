// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-TS Sim-to-Real Trajectory Comparison & Calibration Advisor.
 */

export interface TimeSeriesSample {
  readonly t: number;
  readonly value: number;
}

export interface ChannelSimToRealMetrics {
  readonly channel: string;
  readonly sampleCount: number;
  readonly rmse: number;
  readonly maxAbsError: number;
  readonly meanBias: number;
  readonly correlation: number;
  readonly calibrationHints: readonly string[];
}

export interface SimToRealDiffResult {
  readonly passed: boolean;
  readonly rmseThreshold: number;
  readonly overlapWindow: readonly [number, number] | null;
  readonly channels: readonly ChannelSimToRealMetrics[];
  readonly maxRmse: number;
  readonly summaryHints: readonly string[];
}

function interpolateSeriesAt(sorted: readonly TimeSeriesSample[], t: number): number {
  if (sorted.length === 0) return 0;
  if (t <= sorted[0]!.t) return sorted[0]!.value;
  if (t >= sorted[sorted.length - 1]!.t) return sorted[sorted.length - 1]!.value;

  let lo = 0;
  let hi = sorted.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.t <= t) lo = mid;
    else hi = mid;
  }
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  const dt = b.t - a.t;
  if (dt <= 1e-12) return a.value;
  const alpha = (t - a.t) / dt;
  return a.value + alpha * (b.value - a.value);
}

/**
 * Aligns simulated and measured time-series channels over their overlapping time window
 * via linear interpolation and computes RMSE, max absolute error, mean bias, Pearson
 * correlation, and actionable physical calibration hints.
 */
export function computeSimToRealDiff(
  simulated: Record<string, readonly TimeSeriesSample[]>,
  measured: Record<string, readonly TimeSeriesSample[]>,
  rmseThreshold = 0.05,
): SimToRealDiffResult {
  const channels: ChannelSimToRealMetrics[] = [];
  let globalMinT = Infinity;
  let globalMaxT = -Infinity;
  const summaryHintSet = new Set<string>();

  for (const [channel, simRaw] of Object.entries(simulated)) {
    const measRaw = measured[channel];
    if (!measRaw || simRaw.length === 0 || measRaw.length === 0) continue;

    const simSorted = [...simRaw].sort((a, b) => a.t - b.t);
    const measSorted = [...measRaw].sort((a, b) => a.t - b.t);

    const tStart = Math.max(simSorted[0]!.t, measSorted[0]!.t);
    const tEnd = Math.min(simSorted[simSorted.length - 1]!.t, measSorted[measSorted.length - 1]!.t);
    if (tEnd <= tStart) continue;

    if (tStart < globalMinT) globalMinT = tStart;
    if (tEnd > globalMaxT) globalMaxT = tEnd;

    const evalPoints = measSorted.filter((s) => s.t >= tStart && s.t <= tEnd);
    if (evalPoints.length === 0) continue;

    let sumSq = 0;
    let sumErr = 0;
    let maxAbsError = 0;
    const simVals: number[] = [];
    const measVals: number[] = [];

    for (const m of evalPoints) {
      const simVal = interpolateSeriesAt(simSorted, m.t);
      const err = m.value - simVal;
      sumSq += err * err;
      sumErr += err;
      const absErr = Math.abs(err);
      if (absErr > maxAbsError) maxAbsError = absErr;
      simVals.push(simVal);
      measVals.push(m.value);
    }

    const n = evalPoints.length;
    const rmse = Math.sqrt(sumSq / n);
    const meanBias = sumErr / n;

    // Pearson correlation
    const meanSim = simVals.reduce((a, b) => a + b, 0) / n;
    const meanMeas = measVals.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let denSim = 0;
    let denMeas = 0;
    for (let i = 0; i < n; i++) {
      const ds = simVals[i]! - meanSim;
      const dm = measVals[i]! - meanMeas;
      num += ds * dm;
      denSim += ds * ds;
      denMeas += dm * dm;
    }
    const denom = Math.sqrt(denSim * denMeas);
    const correlation = denom > 1e-12 ? num / denom : rmse < 1e-9 ? 1 : 0;

    const hints: string[] = [];
    if (Math.abs(meanBias) > rmseThreshold * 0.5 && Math.abs(meanBias) > 1e-4) {
      hints.push(
        `Significant static bias (${meanBias.toFixed(4)}): check joint zero-offset, payload mass, or gravity compensation.`,
      );
    }
    if (correlation < 0.85 && rmse > rmseThreshold) {
      hints.push(
        `Low dynamic correlation (${correlation.toFixed(3)}): tune joint damping, Coulomb/viscous friction, or actuator time delay.`,
      );
    }
    if (maxAbsError > rmse * 3 && maxAbsError > rmseThreshold) {
      hints.push(
        `Transient peak error (${maxAbsError.toFixed(4)}): inspect contact stiffness, backlash, or torque saturation.`,
      );
    }
    for (const h of hints) summaryHintSet.add(h);

    channels.push({
      channel,
      sampleCount: n,
      rmse,
      maxAbsError,
      meanBias,
      correlation,
      calibrationHints: hints,
    });
  }

  const maxRmse = channels.reduce((acc, c) => Math.max(acc, c.rmse), 0);
  const passed = channels.length > 0 && maxRmse <= rmseThreshold;

  return {
    passed,
    rmseThreshold,
    overlapWindow: Number.isFinite(globalMinT) && Number.isFinite(globalMaxT) ? [globalMinT, globalMaxT] : null,
    channels,
    maxRmse,
    summaryHints: Array.from(summaryHintSet),
  };
}
