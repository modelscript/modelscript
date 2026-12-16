// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProductionObservationPoint, SurveillanceAlert, SurveillanceReport } from "../types.js";

function groupAndSortByWell(points: ProductionObservationPoint[]): Map<string, ProductionObservationPoint[]> {
  const grouped = new Map<string, ProductionObservationPoint[]>();
  for (const pt of points) {
    let list = grouped.get(pt.wellName);
    if (!list) {
      list = [];
      grouped.set(pt.wellName, list);
    }
    list.push(pt);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => a.timeDays - b.timeDays);
  }
  return grouped;
}

function interpolatePredictedPoint(
  series: ProductionObservationPoint[] | undefined,
  timeDays: number,
): ProductionObservationPoint | undefined {
  if (!series || series.length === 0) return undefined;
  const first = series[0]!;
  if (timeDays <= first.timeDays) return first;
  const last = series[series.length - 1]!;
  if (timeDays >= last.timeDays) return last;

  for (let i = 0; i < series.length - 1; i++) {
    const p1 = series[i]!;
    const p2 = series[i + 1]!;
    if (timeDays >= p1.timeDays && timeDays <= p2.timeDays) {
      const span = p2.timeDays - p1.timeDays;
      if (span <= 1e-9) return p1;
      const alpha = (timeDays - p1.timeDays) / span;
      const inj1 = p1.injectionRate ?? 0;
      const inj2 = p2.injectionRate ?? 0;
      const hasInj = p1.injectionRate !== undefined || p2.injectionRate !== undefined;
      return {
        timeDays,
        wellName: p1.wellName,
        oilRate: p1.oilRate + alpha * (p2.oilRate - p1.oilRate),
        waterRate: p1.waterRate + alpha * (p2.waterRate - p1.waterRate),
        gasRate: p1.gasRate + alpha * (p2.gasRate - p1.gasRate),
        bhp: p1.bhp + alpha * (p2.bhp - p1.bhp),
        ...(hasInj ? { injectionRate: inj1 + alpha * (inj2 - inj1) } : {}),
      };
    }
  }
  return last;
}

function olsSlope(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i]!;
    sumY += ys[i]!;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    num += dx * dy;
    den += dx * dx;
  }
  if (den <= 1e-12) return 0;
  return num / den;
}

function computeWorDerivativeSlope(points: ProductionObservationPoint[]): {
  latestWor: number;
  slope: number;
} {
  if (points.length === 0) return { latestWor: 0, slope: 0 };

  const worSeries = points.map((pt) => ({
    timeDays: pt.timeDays,
    wor: Math.max(0, pt.waterRate) / Math.max(1e-3, pt.oilRate),
  }));
  const latestWor = worSeries[worSeries.length - 1]!.wor;

  const active = worSeries.filter((p) => p.timeDays > 0 && p.wor > 0);
  if (active.length === 0) {
    return { latestWor, slope: 0 };
  }

  let sample = active;
  if (active.length === 1) {
    const single = active[0]!;
    const prior = worSeries.find((p) => p.timeDays > 0 && p.timeDays < single.timeDays);
    if (!prior) {
      return { latestWor, slope: 0 };
    }
    sample = [{ timeDays: prior.timeDays, wor: Math.max(1e-4, prior.wor) }, single];
  } else if (active.length >= 4) {
    // Use the recent half of the active water-production window to distinguish
    // sustained fracture channeling from coning that plateaus at late times.
    const windowSize = Math.max(3, Math.ceil(active.length * 0.5));
    sample = active.slice(active.length - windowSize);
  }

  const logT = sample.map((p) => Math.log10(p.timeDays));
  const logWor = sample.map((p) => Math.log10(Math.max(1e-6, p.wor)));
  const slope = olsSlope(logT, logWor);
  return { latestWor, slope };
}

function getEffectiveInjectionRate(pt: ProductionObservationPoint): number {
  if (pt.injectionRate !== undefined && pt.injectionRate > 0) {
    return pt.injectionRate;
  }
  if (pt.oilRate <= 0 && pt.waterRate < 0) {
    return -pt.waterRate;
  }
  return 0;
}

function computeHallSlope(points: ProductionObservationPoint[]): {
  hallSlope: number;
  earlyInstantSlope: number;
  lateInstantSlope: number;
} {
  let sumBhpDt = 0;
  let sumInjDt = 0;
  const instantSlopes: number[] = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const injRate = getEffectiveInjectionRate(pt);
    if (injRate <= 0) continue;

    let dt = 0;
    if (i === 0) {
      dt = pt.timeDays > 0 ? pt.timeDays : points.length === 1 ? 1 : 0;
    } else {
      dt = Math.max(0, pt.timeDays - points[i - 1]!.timeDays);
    }

    if (dt > 0) {
      sumBhpDt += pt.bhp * dt;
      sumInjDt += injRate * dt;
    }
    instantSlopes.push(pt.bhp / Math.max(1e-6, injRate));
  }

  const hallSlope = sumInjDt > 0 ? sumBhpDt / sumInjDt : 0;
  if (instantSlopes.length < 2) {
    return {
      hallSlope,
      earlyInstantSlope: instantSlopes[0] ?? hallSlope,
      lateInstantSlope: instantSlopes[0] ?? hallSlope,
    };
  }

  const mid = Math.floor(instantSlopes.length / 2);
  const earlySlice = instantSlopes.slice(0, mid);
  const lateSlice = instantSlopes.slice(mid);
  const earlyAvg = earlySlice.reduce((s, v) => s + v, 0) / Math.max(1, earlySlice.length);
  const lateAvg = lateSlice.reduce((s, v) => s + v, 0) / Math.max(1, lateSlice.length);

  return {
    hallSlope,
    earlyInstantSlope: earlyAvg,
    lateInstantSlope: lateAvg,
  };
}

/**
 * Analyze predicted vs observed production/injection surveillance time series.
 *
 * Implements Chan (1995) WOR log-log derivative diagnostics for producers,
 * Hall plot injectivity slope diagnostics for injectors, and anomaly alerts
 * for fracture breakthrough, gas cusping, Hall plugging, and BHP divergence.
 */
export function analyzeProductionSurveillance(
  predicted: ProductionObservationPoint[],
  observed: ProductionObservationPoint[],
): SurveillanceReport {
  const obsByWell = groupAndSortByWell(observed);
  const predByWell = groupAndSortByWell(predicted);

  const allWellNames = new Set<string>([...obsByWell.keys(), ...predByWell.keys()]);

  const chanDiagnostics: SurveillanceReport["chanDiagnostics"] = [];
  const hallDiagnostics: SurveillanceReport["hallDiagnostics"] = [];
  const alerts: SurveillanceAlert[] = [];

  for (const [wellName, obsSeries] of obsByWell) {
    if (obsSeries.length === 0) continue;
    const predSeries = predByWell.get(wellName);
    const latestObs = obsSeries[obsSeries.length - 1]!;

    const isInjector = obsSeries.some((pt) => getEffectiveInjectionRate(pt) > 0);
    const isProducer = obsSeries.some((pt) => pt.oilRate > 0 || pt.waterRate > 0);

    if (isInjector) {
      const { hallSlope, earlyInstantSlope, lateInstantSlope } = computeHallSlope(obsSeries);
      const predHall = predSeries ? computeHallSlope(predSeries).hallSlope : 0;

      const ratioToPred = predHall > 0 ? hallSlope / predHall : 1.0;
      const trendRatio = earlyInstantSlope > 0 ? lateInstantSlope / earlyInstantSlope : 1.0;

      let injectivityTrend: "improving" | "stable" | "plugging" = "stable";
      if (trendRatio > 1.15 || (predHall > 0 && ratioToPred > 1.25)) {
        injectivityTrend = "plugging";
      } else if (trendRatio < 0.85 || (predHall > 0 && ratioToPred < 0.85)) {
        injectivityTrend = "improving";
      }

      hallDiagnostics.push({
        wellName,
        hallSlope,
        injectivityTrend,
      });

      if (injectivityTrend === "plugging") {
        const severityRatio = Math.max(trendRatio, ratioToPred);
        alerts.push({
          severity: severityRatio > 1.5 ? "critical" : "warning",
          kind: "hall-plugging",
          wellName,
          timeDays: latestObs.timeDays,
          metricValue: hallSlope,
          message: `Injector '${wellName}' exhibits Hall plot plugging trend (slope=${hallSlope.toFixed(3)}, late/early=${trendRatio.toFixed(2)}x).`,
        });
      }
    }

    if (isProducer) {
      const { latestWor, slope } = computeWorDerivativeSlope(obsSeries);
      let flowRegime: "matrix-coning" | "fracture-channeling" | "normal-depletion" = "normal-depletion";
      if (slope > 0.7 && latestWor > 0.02) {
        flowRegime = "fracture-channeling";
      } else if (latestWor >= 0.05) {
        flowRegime = "matrix-coning";
      }

      chanDiagnostics.push({
        wellName,
        latestWor,
        worDerivativeSlope: slope,
        flowRegime,
      });

      if (flowRegime === "fracture-channeling") {
        alerts.push({
          severity: slope > 1.2 || latestWor > 1.0 ? "critical" : "warning",
          kind: "fracture-water-breakthrough",
          wellName,
          timeDays: latestObs.timeDays,
          metricValue: slope,
          message: `Producer '${wellName}' shows fracture water channeling (Chan WOR log-log slope=${slope.toFixed(2)}, WOR=${latestWor.toFixed(2)}).`,
        });
      }

      // Gas cusping check: GOR spike > 1.5x predicted
      let peakGorSpike: { timeDays: number; ratio: number; obsGor: number; predGor: number } | undefined;
      for (const pt of obsSeries) {
        const predPt = interpolatePredictedPoint(predSeries, pt.timeDays);
        if (!predPt || pt.gasRate <= 0) continue;
        const obsGor = pt.gasRate / Math.max(1e-3, pt.oilRate);
        const predGor = predPt.gasRate / Math.max(1e-3, predPt.oilRate);
        if (predGor > 1e-6) {
          const ratio = obsGor / predGor;
          if (ratio > 1.5 && (!peakGorSpike || ratio > peakGorSpike.ratio)) {
            peakGorSpike = { timeDays: pt.timeDays, ratio, obsGor, predGor };
          }
        }
      }
      if (peakGorSpike) {
        alerts.push({
          severity: peakGorSpike.ratio > 2.5 ? "critical" : "warning",
          kind: "gas-cusping",
          wellName,
          timeDays: peakGorSpike.timeDays,
          metricValue: peakGorSpike.ratio,
          message: `Producer '${wellName}' experienced gas cusping (GOR=${peakGorSpike.obsGor.toFixed(2)} vs predicted ${peakGorSpike.predGor.toFixed(2)}, ${peakGorSpike.ratio.toFixed(2)}x).`,
        });
      }
    }

    // Pressure divergence check across all wells with predicted BHP
    let peakPressureDiv: { timeDays: number; absDiff: number; relDiff: number } | undefined;
    for (const pt of obsSeries) {
      const predPt = interpolatePredictedPoint(predSeries, pt.timeDays);
      if (!predPt) continue;
      const absDiff = Math.abs(pt.bhp - predPt.bhp);
      const relDiff = absDiff / Math.max(1.0, Math.abs(predPt.bhp));
      if (relDiff > 0.15 && (!peakPressureDiv || relDiff > peakPressureDiv.relDiff)) {
        peakPressureDiv = { timeDays: pt.timeDays, absDiff, relDiff };
      }
    }
    if (peakPressureDiv) {
      alerts.push({
        severity: peakPressureDiv.relDiff > 0.3 ? "critical" : "warning",
        kind: "pressure-divergence",
        wellName,
        timeDays: peakPressureDiv.timeDays,
        metricValue: peakPressureDiv.absDiff,
        message: `Well '${wellName}' BHP diverged by ${peakPressureDiv.absDiff.toFixed(1)} (${(peakPressureDiv.relDiff * 100).toFixed(1)}%) from forecast.`,
      });
    }
  }

  return {
    wellCount: allWellNames.size,
    chanDiagnostics,
    hallDiagnostics,
    alerts,
  };
}
