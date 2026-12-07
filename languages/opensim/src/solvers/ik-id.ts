// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opensim — Marker-Tracking Inverse Kinematics (IK),
 * Trajectory Inverse Dynamics (ID), and Muscle Static Optimization.
 */

import { solveDenseLinear } from "@modelscript/runtime";
import type { MotData, TrcData } from "../parser/motion-files.js";
import type { OpenSimDocument } from "../types.js";
import {
  computeMuscleMomentArms,
  computeOpenSimForwardKinematics,
  computeOpenSimInverseDynamics,
  getOrderedCoordinates,
  transformLocalPointToWorld,
} from "./multibody.js";

export interface OpenSimIkOptions {
  readonly markerWeights?: Record<string, number> | undefined;
  readonly maxIterations?: number | undefined;
  readonly damping?: number | undefined;
  readonly toleranceM?: number | undefined;
  readonly inDegrees?: boolean | undefined;
}

export interface OpenSimIkResult {
  readonly motion: MotData;
  readonly frameRmsErrorM: number[];
  readonly maxRmsErrorM: number;
}

export interface StaticOptimizationOptions {
  readonly torquePenaltyWeight?: number | undefined;
  readonly maxIterations?: number | undefined;
  readonly minActivation?: number | undefined;
  readonly maxActivation?: number | undefined;
}

export interface StaticOptimizationResult {
  readonly activations: Record<string, number>;
  readonly muscleForces: Record<string, number>;
  readonly residualTorqueNorm: number;
  readonly achievedTorques: Record<string, number>;
}

/**
 * Solves weighted marker-tracking Inverse Kinematics across every frame of a `.trc`
 * motion-capture recording via damped Levenberg-Marquardt least squares.
 */
export function solveOpenSimInverseKinematics(
  doc: OpenSimDocument,
  trc: TrcData,
  opts?: OpenSimIkOptions,
): OpenSimIkResult {
  const coords = getOrderedCoordinates(doc);
  const n = coords.length;
  const maxIter = opts?.maxIterations ?? 40;
  const lambda = opts?.damping ?? 1e-4;
  const tol = opts?.toleranceM ?? 1e-6;
  const unitScale = trc.units === "mm" ? 0.001 : 1.0;
  const inDegrees = opts?.inDegrees ?? false;

  const matchedMarkers = doc.markers.filter((m) => trc.markerNames.includes(m.name));
  const qCurr = coords.map((c) => c.defaultValue);

  const columns: Record<string, number[]> = {};
  for (const c of coords) {
    columns[c.name] = [];
  }
  const time: number[] = [];
  const frameRmsErrorM: number[] = [];
  let maxRmsErrorM = 0;

  const clampQ = (vec: number[]): void => {
    for (let i = 0; i < n; i++) {
      const c = coords[i]!;
      if (c.locked) {
        vec[i] = c.defaultValue;
      } else if (c.clamped) {
        vec[i] = Math.max(c.rangeMin, Math.min(c.rangeMax, vec[i]!));
      }
    }
  };

  for (const frame of trc.frames) {
    time.push(frame.time);

    const activeMarkers = matchedMarkers.filter((m) => frame.markers[m.name] !== undefined);
    const mCount = activeMarkers.length;

    if (n > 0 && mCount > 0) {
      const eps = 1e-5;
      for (let iter = 0; iter < maxIter; iter++) {
        const qMap = new Map<string, number>(coords.map((c, idx) => [c.name, qCurr[idx]!]));
        const tfs = computeOpenSimForwardKinematics(doc, qMap);

        const residuals = new Float64Array(mCount * 3);
        const weights = new Float64Array(mCount);
        let weightedSq = 0;
        let totalW = 0;

        for (let k = 0; k < mCount; k++) {
          const mk = activeMarkers[k]!;
          const obsRaw = frame.markers[mk.name]!;
          const obs: [number, number, number] = [obsRaw[0] * unitScale, obsRaw[1] * unitScale, obsRaw[2] * unitScale];
          const pred = transformLocalPointToWorld(tfs, mk.bodyFrame, mk.location);
          const w = opts?.markerWeights?.[mk.name] ?? 1.0;
          weights[k] = w;
          const rx = pred[0] - obs[0];
          const ry = pred[1] - obs[1];
          const rz = pred[2] - obs[2];
          residuals[k * 3] = rx;
          residuals[k * 3 + 1] = ry;
          residuals[k * 3 + 2] = rz;
          weightedSq += w * (rx * rx + ry * ry + rz * rz);
          totalW += w;
        }

        const rms = Math.sqrt(weightedSq / Math.max(1e-12, totalW));
        if (rms < tol) break;

        // Build Jacobian J (3*mCount x n) via central finite differences
        const J = new Float64Array(mCount * 3 * n);
        for (let j = 0; j < n; j++) {
          if (coords[j]!.locked) continue;
          const pMap = new Map(qMap);
          pMap.set(coords[j]!.name, qCurr[j]! + eps);
          const mMap = new Map(qMap);
          mMap.set(coords[j]!.name, qCurr[j]! - eps);
          const tfsP = computeOpenSimForwardKinematics(doc, pMap);
          const tfsM = computeOpenSimForwardKinematics(doc, mMap);

          for (let k = 0; k < mCount; k++) {
            const mk = activeMarkers[k]!;
            const pp = transformLocalPointToWorld(tfsP, mk.bodyFrame, mk.location);
            const pm = transformLocalPointToWorld(tfsM, mk.bodyFrame, mk.location);
            const inv2Eps = 1.0 / (2.0 * eps);
            J[k * 3 * n + j] = (pp[0] - pm[0]) * inv2Eps;
            J[(k * 3 + 1) * n + j] = (pp[1] - pm[1]) * inv2Eps;
            J[(k * 3 + 2) * n + j] = (pp[2] - pm[2]) * inv2Eps;
          }
        }

        // Normal equations: (J^T W J + lambda * I) dq = -J^T W r
        const H = new Float64Array(n * n);
        const g = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          H[i * n + i] = lambda;
          if (coords[i]!.locked) {
            H[i * n + i] = 1.0;
            continue;
          }
          let gi = 0;
          for (let row = 0; row < mCount * 3; row++) {
            const w = weights[Math.floor(row / 3)]!;
            gi -= w * J[row * n + i]! * residuals[row]!;
          }
          g[i] = gi;

          for (let j = i; j < n; j++) {
            if (coords[j]!.locked) continue;
            let hij = i === j ? lambda : 0;
            for (let row = 0; row < mCount * 3; row++) {
              const w = weights[Math.floor(row / 3)]!;
              hij += w * J[row * n + i]! * J[row * n + j]!;
            }
            H[i * n + j] = hij;
            H[j * n + i] = hij;
          }
        }

        const dq = solveDenseLinear(H, g, n);
        let stepNorm = 0;
        for (let i = 0; i < n; i++) {
          if (coords[i]!.locked) continue;
          qCurr[i] = qCurr[i]! + dq[i]!;
          stepNorm = Math.max(stepNorm, Math.abs(dq[i]!));
        }
        clampQ(qCurr);
        if (stepNorm < 1e-7) break;
      }
    }

    // Evaluate final frame RMS marker error
    const finalMap = new Map<string, number>(coords.map((c, idx) => [c.name, qCurr[idx]!]));
    const finalTfs = computeOpenSimForwardKinematics(doc, finalMap);
    let sqErr = 0;
    for (const mk of activeMarkers) {
      const obsRaw = frame.markers[mk.name]!;
      const obs: [number, number, number] = [obsRaw[0] * unitScale, obsRaw[1] * unitScale, obsRaw[2] * unitScale];
      const pred = transformLocalPointToWorld(finalTfs, mk.bodyFrame, mk.location);
      sqErr += (pred[0] - obs[0]) ** 2 + (pred[1] - obs[1]) ** 2 + (pred[2] - obs[2]) ** 2;
    }
    const rmsFinal = mCount > 0 ? Math.sqrt(sqErr / mCount) : 0;
    frameRmsErrorM.push(rmsFinal);
    if (rmsFinal > maxRmsErrorM) maxRmsErrorM = rmsFinal;

    for (let i = 0; i < n; i++) {
      const c = coords[i]!;
      const outVal = inDegrees && c.motionType === "rotational" ? (qCurr[i]! * 180) / Math.PI : qCurr[i]!;
      columns[c.name]!.push(outVal);
    }
  }

  return {
    motion: {
      name: `${doc.modelName}_ik`,
      nRows: time.length,
      nColumns: coords.length + 1,
      inDegrees,
      columnHeaders: coords.map((c) => c.name),
      time,
      columns,
    },
    frameRmsErrorM,
    maxRmsErrorM,
  };
}

/**
 * Evaluates coupled Inverse Dynamics across a `.mot` coordinate trajectory using central
 * finite-difference velocities and accelerations.
 */
export function solveOpenSimInverseDynamicsTrajectory(doc: OpenSimDocument, mot: MotData): MotData {
  const coords = getOrderedCoordinates(doc);
  const n = coords.length;
  const numFrames = mot.time.length;
  const degToRad = mot.inDegrees ? Math.PI / 180 : 1;

  const qSeries: number[][] = Array.from({ length: numFrames }, (_, f) =>
    coords.map((c) => {
      const raw = mot.columns[c.name]?.[f] ?? c.defaultValue;
      return c.motionType === "rotational" ? raw * degToRad : raw;
    }),
  );

  const columns: Record<string, number[]> = {};
  const torqueNames = coords.map((c) => `${c.name}_moment`);
  for (const name of torqueNames) {
    columns[name] = [];
  }

  for (let f = 0; f < numFrames; f++) {
    const q = qSeries[f]!;
    const qd = new Array<number>(n).fill(0);
    const qdd = new Array<number>(n).fill(0);

    if (numFrames >= 2) {
      const prevIdx = Math.max(0, f - 1);
      const nextIdx = Math.min(numFrames - 1, f + 1);
      const dtSpan = Math.max(1e-9, mot.time[nextIdx]! - mot.time[prevIdx]!);
      for (let i = 0; i < n; i++) {
        qd[i] = (qSeries[nextIdx]![i]! - qSeries[prevIdx]![i]!) / dtSpan;
      }

      if (f > 0 && f < numFrames - 1) {
        const dt1 = Math.max(1e-9, mot.time[f]! - mot.time[f - 1]!);
        const dt2 = Math.max(1e-9, mot.time[f + 1]! - mot.time[f]!);
        const dtAvg = 0.5 * (dt1 + dt2);
        for (let i = 0; i < n; i++) {
          const vPlus = (qSeries[f + 1]![i]! - qSeries[f]![i]!) / dt2;
          const vMinus = (qSeries[f]![i]! - qSeries[f - 1]![i]!) / dt1;
          qdd[i] = (vPlus - vMinus) / dtAvg;
        }
      }
    }

    const id = computeOpenSimInverseDynamics(doc, q, qd, qdd);
    for (let i = 0; i < n; i++) {
      columns[torqueNames[i]!]!.push(id.tau[i]!);
    }
  }

  return {
    name: `${doc.modelName}_inverse_dynamics`,
    nRows: numFrames,
    nColumns: torqueNames.length + 1,
    inDegrees: false,
    columnHeaders: torqueNames,
    time: [...mot.time],
    columns,
  };
}

/**
 * Solves Static Optimization at configuration `qByCoord` for `targetTorques`:
 *   min_{a in [minA, maxA]^m}  sum_m a_m^2 + rho * || R(q) * diag(F_max) * a - tau_target ||^2
 */
export function solveOpenSimStaticOptimization(
  doc: OpenSimDocument,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
  targetTorques: Record<string, number>,
  opts?: StaticOptimizationOptions,
): StaticOptimizationResult {
  const coords = getOrderedCoordinates(doc);
  const muscles = doc.muscles;
  const n = coords.length;
  const m = muscles.length;
  const rho = opts?.torquePenaltyWeight ?? 1e4;
  const maxIter = opts?.maxIterations ?? 25;
  const minA = opts?.minActivation ?? 0.01;
  const maxA = opts?.maxActivation ?? 1.0;

  if (m === 0) {
    let sq = 0;
    const achievedTorques: Record<string, number> = {};
    for (const c of coords) {
      achievedTorques[c.name] = 0;
      const t = targetTorques[c.name] ?? 0;
      sq += t * t;
    }
    return { activations: {}, muscleForces: {}, residualTorqueNorm: Math.sqrt(sq), achievedTorques };
  }

  const momentArms = computeMuscleMomentArms(doc, qByCoord); // m x n
  // Build torque matrix T (n x m): T[i][k] = r_{k,i} * F_max_k
  const T: number[][] = Array.from({ length: n }, (_, i) =>
    muscles.map((musc, k) => (momentArms[k]?.[i] ?? 0) * Math.max(0, musc.maxIsometricForce)),
  );
  const tauTarget = coords.map((c) => targetTorques[c.name] ?? 0);

  // Active-set projected Gauss-Newton for box-constrained quadratic program:
  // min 0.5 * a^T (I + rho * T^T T) a - (rho * T^T tauTarget)^T a  s.t. minA <= a <= maxA
  let a = new Array<number>(m).fill(0.1);
  const clampA = (vec: number[]) => vec.map((v) => Math.max(minA, Math.min(maxA, v)));

  for (let iter = 0; iter < maxIter; iter++) {
    const grad = new Array<number>(m).fill(0);
    for (let k = 0; k < m; k++) {
      let g = a[k]!;
      for (let i = 0; i < n; i++) {
        let tauAch = 0;
        for (let l = 0; l < m; l++) tauAch += T[i]![l]! * a[l]!;
        g += rho * T[i]![k]! * (tauAch - tauTarget[i]!);
      }
      grad[k] = g;
    }

    // Identify free variables (not pinned at bounds with outward gradient)
    const freeIdx: number[] = [];
    for (let k = 0; k < m; k++) {
      const atLower = a[k]! <= minA + 1e-12 && grad[k]! >= 0;
      const atUpper = a[k]! >= maxA - 1e-12 && grad[k]! <= 0;
      if (!atLower && !atUpper) freeIdx.push(k);
    }
    if (freeIdx.length === 0) break;

    const kFree = freeIdx.length;
    const H = new Float64Array(kFree * kFree);
    const rhs = new Float64Array(kFree);
    for (let fi = 0; fi < kFree; fi++) {
      const k1 = freeIdx[fi]!;
      rhs[fi] = -grad[k1]!;
      for (let fj = fi; fj < kFree; fj++) {
        const k2 = freeIdx[fj]!;
        let hVal = k1 === k2 ? 1.0 : 0.0;
        for (let i = 0; i < n; i++) {
          hVal += rho * T[i]![k1]! * T[i]![k2]!;
        }
        H[fi * kFree + fj] = hVal;
        H[fj * kFree + fi] = hVal;
      }
    }

    const da = solveDenseLinear(H, rhs, kFree);
    const cand = [...a];
    for (let fi = 0; fi < kFree; fi++) {
      cand[freeIdx[fi]!] = cand[freeIdx[fi]!]! + da[fi]!;
    }
    const nextA = clampA(cand);
    let diff = 0;
    for (let k = 0; k < m; k++) diff = Math.max(diff, Math.abs(nextA[k]! - a[k]!));
    a = nextA;
    if (diff < 1e-8) break;
  }

  const activations: Record<string, number> = {};
  const muscleForces: Record<string, number> = {};
  for (let k = 0; k < m; k++) {
    activations[muscles[k]!.name] = a[k]!;
    muscleForces[muscles[k]!.name] = a[k]! * Math.max(0, muscles[k]!.maxIsometricForce);
  }

  const achievedTorques: Record<string, number> = {};
  let resSq = 0;
  for (let i = 0; i < n; i++) {
    let ach = 0;
    for (let k = 0; k < m; k++) ach += T[i]![k]! * a[k]!;
    achievedTorques[coords[i]!.name] = ach;
    const diff = ach - tauTarget[i]!;
    resSq += diff * diff;
  }

  return {
    activations,
    muscleForces,
    residualTorqueNorm: Math.sqrt(resSq),
    achievedTorques,
  };
}
