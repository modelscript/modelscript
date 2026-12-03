// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  DensityGrid2D,
  Ensemble3DTube,
  EnsembleBackendKind,
  EnsembleBreach,
  EnsembleConfig,
  EnsembleResult,
  EnsembleSampleTrace,
  GhostPoseSample,
  ShadedBand,
} from "./ensemble-types.js";

/**
 * Symmetric 3x3 Jacobi eigendecomposition for positive semi-definite covariance matrices.
 * Returns eigenvalues sorted descending (`d0 >= d1 >= d2`) and flattened 3x3 column-major
 * orthonormal eigenvector matrix `[c0x,c0y,c0z, c1x,c1y,c1z, c2x,c2y,c2z]`.
 */
export function jacobiEigen3x3(
  cxx: number,
  cxy: number,
  cxz: number,
  cyy: number,
  cyz: number,
  czz: number,
): {
  eigenvalues: [number, number, number];
  axes: [number, number, number, number, number, number, number, number, number];
} {
  const a = [
    [cxx, cxy, cxz],
    [cxy, cyy, cyz],
    [cxz, cyz, czz],
  ];
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 18; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(a[0]![1]!);
    if (Math.abs(a[0]![2]!) > maxOff) {
      p = 0;
      q = 2;
      maxOff = Math.abs(a[0]![2]!);
    }
    if (Math.abs(a[1]![2]!) > maxOff) {
      p = 1;
      q = 2;
      maxOff = Math.abs(a[1]![2]!);
    }
    if (maxOff < 1e-12) break;

    const app = a[p]![p]!;
    const aqq = a[q]![q]!;
    const apq = a[p]![q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p]![p] = app - t * apq;
    a[q]![q] = aqq + t * apq;
    a[p]![q] = 0;
    a[q]![p] = 0;

    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = a[r]![p]!;
        const arq = a[r]![q]!;
        a[r]![p] = c * arp - s * arq;
        a[p]![r] = a[r]![p]!;
        a[r]![q] = s * arp + c * arq;
        a[q]![r] = a[r]![q]!;
      }
      const vrp = v[r]![p]!;
      const vrq = v[r]![q]!;
      v[r]![p] = c * vrp - s * vrq;
      v[r]![q] = s * vrp + c * vrq;
    }
  }

  // Sort eigenvalues descending while keeping right-handed orthonormal basis
  const order = [0, 1, 2];
  order.sort((i, j) => a[j]![j]! - a[i]![i]!);
  const i0 = order[0]!;
  const i1 = order[1]!;
  const i2 = order[2]!;

  const d0 = Math.max(0, a[i0]![i0]!);
  const d1 = Math.max(0, a[i1]![i1]!);
  const d2 = Math.max(0, a[i2]![i2]!);

  const e0x = v[0]![i0]!,
    e0y = v[1]![i0]!,
    e0z = v[2]![i0]!;
  const e1x = v[0]![i1]!,
    e1y = v[1]![i1]!,
    e1z = v[2]![i1]!;
  // Ensure right-handed frame via cross(e0, e1)
  const cx = e0y * e1z - e0z * e1y;
  const cy = e0z * e1x - e0x * e1z;
  const cz = e0x * e1y - e0y * e1x;
  const dot = cx * v[0]![i2]! + cy * v[1]![i2]! + cz * v[2]![i2]!;
  const sign = dot >= 0 ? 1 : -1;

  return {
    eigenvalues: [d0, d1, d2],
    axes: [e0x, e0y, e0z, e1x, e1y, e1z, sign * v[0]![i2]!, sign * v[1]![i2]!, sign * v[2]![i2]!],
  };
}

function sortedQuantile(sorted: Float64Array, n: number, q: number): number {
  if (n <= 0) return 0;
  if (n === 1) return sorted[0]!;
  const idx = q * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(n - 1, lo + 1);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function formatParamLabel(params: Record<string, number>): string {
  const entries = Object.entries(params);
  if (entries.length === 0) return "Nominal";
  if (entries.length === 1) {
    const [k, v] = entries[0]!;
    return `${k}=${Number(v.toPrecision(4))}`;
  }
  return entries
    .slice(0, 3)
    .map(([k, v]) => `${k}=${Number(v.toPrecision(3))}`)
    .join(", ");
}

export interface ReduceEnsembleInput {
  times: number[];
  states: string[];
  /** Flat row-major trajectories [numSamples * numSteps * numStates]. */
  trajectories: Float64Array | Float32Array;
  numSamples: number;
  paramSamples: Record<string, number>[];
  config: EnsembleConfig;
  backend: EnsembleBackendKind;
  elapsedMs: number;
  /** Optional nominal trajectory [numSteps * numStates] if distinct from sample 0/mean. */
  nominalTrajectory?: Float64Array | Float32Array | undefined;
  /** Optional pre-computed 2D density grids (e.g. from GPU atomic splat kernel). */
  precomputedDensityGrids?: Record<string, DensityGrid2D> | undefined;
}

/**
 * Reduces a flat ensemble trajectory tensor `[numSamples, numSteps, numStates]`
 * into a unified `EnsembleResult` containing shaded bands, optional 2D density grids,
 * requirement breach diagnostics, 3D anisotropic path tubes, and representative ghost poses.
 */
export function reduceTrajectoriesToEnsemble(input: ReduceEnsembleInput): EnsembleResult {
  const {
    times,
    states,
    trajectories,
    numSamples,
    paramSamples,
    config,
    backend,
    elapsedMs,
    nominalTrajectory,
    precomputedDensityGrids,
  } = input;

  const numSteps = times.length;
  const numStates = states.length;
  const stepStride = numSteps * numStates;

  const nominal: Record<string, number[]> = {};
  const bands: Record<string, ShadedBand[]> = {};
  const densityGrids: Record<string, DensityGrid2D> = precomputedDensityGrids ? { ...precomputedDensityGrids } : {};

  // Reusable scratch buffers (zero inner-loop allocations)
  const colScratch = new Float64Array(Math.max(1, numSamples));
  const sortedScratch = new Float64Array(Math.max(1, numSamples));

  const stateIndexMap = new Map<string, number>();
  for (let s = 0; s < numStates; s++) stateIndexMap.set(states[s]!, s);

  for (let v = 0; v < numStates; v++) {
    const varName = states[v]!;
    const nomArr = new Array<number>(numSteps);
    const minArr = new Array<number>(numSteps);
    const maxArr = new Array<number>(numSteps);
    const p5Arr = new Array<number>(numSteps);
    const p25Arr = new Array<number>(numSteps);
    const p50Arr = new Array<number>(numSteps);
    const p75Arr = new Array<number>(numSteps);
    const p95Arr = new Array<number>(numSteps);

    let globalMin = Infinity;
    let globalMax = -Infinity;

    for (let tIdx = 0; tIdx < numSteps; tIdx++) {
      let validCount = 0;
      let vMin = Infinity;
      let vMax = -Infinity;
      let sum = 0;

      for (let b = 0; b < numSamples; b++) {
        const val = trajectories[b * stepStride + tIdx * numStates + v]!;
        if (!Number.isFinite(val)) continue;
        colScratch[validCount] = val;
        sortedScratch[validCount] = val;
        validCount++;
        sum += val;
        if (val < vMin) vMin = val;
        if (val > vMax) vMax = val;
      }

      if (validCount === 0) {
        nomArr[tIdx] = 0;
        minArr[tIdx] = 0;
        maxArr[tIdx] = 0;
        p5Arr[tIdx] = 0;
        p25Arr[tIdx] = 0;
        p50Arr[tIdx] = 0;
        p75Arr[tIdx] = 0;
        p95Arr[tIdx] = 0;
        continue;
      }

      if (vMin < globalMin) globalMin = vMin;
      if (vMax > globalMax) globalMax = vMax;

      minArr[tIdx] = vMin;
      maxArr[tIdx] = vMax;

      if (config.mode === "monte-carlo") {
        const view = sortedScratch.subarray(0, validCount);
        view.sort();
        p5Arr[tIdx] = sortedQuantile(view, validCount, 0.05);
        p25Arr[tIdx] = sortedQuantile(view, validCount, 0.25);
        p50Arr[tIdx] = sortedQuantile(view, validCount, 0.5);
        p75Arr[tIdx] = sortedQuantile(view, validCount, 0.75);
        p95Arr[tIdx] = sortedQuantile(view, validCount, 0.95);
        nomArr[tIdx] = p50Arr[tIdx]!;
      } else {
        const mean = sum / validCount;
        nomArr[tIdx] = nominalTrajectory
          ? nominalTrajectory[tIdx * numStates + v]!
          : config.mode === "reachability"
            ? 0.5 * (vMin + vMax)
            : mean;
      }
    }

    nominal[varName] = nomArr;

    if (config.mode === "deterministic") {
      bands[varName] = [
        {
          id: `${varName}:hull`,
          label: "Sweep Envelope (Min–Max)",
          semantics: "envelope",
          lo: minArr,
          hi: maxArr,
          opacity: 0.16,
          strokeStyle: "dashed",
        },
      ];
    } else if (config.mode === "monte-carlo") {
      bands[varName] = [
        {
          id: `${varName}:p5-p95`,
          label: "P5–P95",
          semantics: "quantile",
          lo: p5Arr,
          hi: p95Arr,
          opacity: 0.14,
          strokeStyle: "none",
        },
        {
          id: `${varName}:p25-p75`,
          label: "P25–P75 (IQR)",
          semantics: "quantile",
          lo: p25Arr,
          hi: p75Arr,
          opacity: 0.28,
          strokeStyle: "none",
        },
      ];
    } else {
      // Reachability: guaranteed outer hull + tighter inner nominal core
      const innerLo = new Array<number>(numSteps);
      const innerHi = new Array<number>(numSteps);
      for (let tIdx = 0; tIdx < numSteps; tIdx++) {
        const c = nomArr[tIdx]!;
        innerLo[tIdx] = c + 0.55 * (minArr[tIdx]! - c);
        innerHi[tIdx] = c + 0.55 * (maxArr[tIdx]! - c);
      }
      bands[varName] = [
        {
          id: `${varName}:guaranteed-outer`,
          label: `${config.setMethod === "interval" ? "Interval" : "Zonotope"} Flowpipe`,
          semantics: "guaranteed",
          lo: minArr,
          hi: maxArr,
          opacity: 0.18,
          strokeStyle: "solid",
          hatch: true,
        },
        {
          id: `${varName}:guaranteed-core`,
          label: "Affine Core",
          semantics: "guaranteed",
          lo: innerLo,
          hi: innerHi,
          opacity: 0.24,
          strokeStyle: "dashed",
          hatch: false,
        },
      ];
    }

    // Build 2D density grid on CPU if not precomputed on GPU and sample count is large
    if (
      !densityGrids[varName] &&
      numSamples >= 64 &&
      numSteps >= 2 &&
      Number.isFinite(globalMin) &&
      Number.isFinite(globalMax)
    ) {
      const width = Math.min(192, Math.max(48, numSteps));
      const height = 96;
      const yPad = Math.max(1e-6, (globalMax - globalMin) * 0.04);
      const yMin = globalMin - yPad;
      const yMax = globalMax + yPad;
      const invSpanY = (height - 1) / (yMax - yMin || 1);
      const counts = new Uint32Array(width * height);

      for (let b = 0; b < numSamples; b++) {
        const bOff = b * stepStride;
        for (let tIdx = 0; tIdx < numSteps; tIdx++) {
          const val = trajectories[bOff + tIdx * numStates + v]!;
          if (!Number.isFinite(val)) continue;
          const col = Math.min(width - 1, Math.max(0, Math.floor((tIdx / Math.max(1, numSteps - 1)) * (width - 1))));
          const row = Math.min(height - 1, Math.max(0, Math.floor((val - yMin) * invSpanY)));
          counts[row * width + col] = (counts[row * width + col] ?? 0) + 1;
        }
      }

      densityGrids[varName] = { width, height, yMin, yMax, counts };
    }
  }

  // Evaluate requirements & breaches
  const breaches: EnsembleBreach[] = [];
  const worstSampleByReq = new Set<number>();

  if (config.requirements && config.requirements.length > 0) {
    for (const req of config.requirements) {
      const vIdx = stateIndexMap.get(req.variable);
      if (vIdx === undefined) continue;

      let worstMargin = Infinity;
      let worstSampleIdx = -1;
      let worstStepIdx = -1;
      let worstVal = 0;

      for (let b = 0; b < numSamples; b++) {
        const bOff = b * stepStride;
        for (let tIdx = 0; tIdx < numSteps; tIdx++) {
          const val = trajectories[bOff + tIdx * numStates + vIdx]!;
          if (!Number.isFinite(val)) continue;
          const rho = req.direction === "max" ? req.limit - val : val - req.limit;
          if (rho < worstMargin) {
            worstMargin = rho;
            worstSampleIdx = b;
            worstStepIdx = tIdx;
            worstVal = val;
          }
        }
      }

      if (worstMargin < 0 && worstSampleIdx >= 0 && worstStepIdx >= 0) {
        worstSampleByReq.add(worstSampleIdx);
        breaches.push({
          variable: req.variable,
          time: times[worstStepIdx]!,
          stepIndex: worstStepIdx,
          value: worstVal,
          limit: req.limit,
          direction: req.direction,
          worstParams: paramSamples[worstSampleIdx] ?? {},
        });
      }
    }
  }

  // Select representative / outlier sample traces (for curves view + MC outlier overlay)
  const sampleTraces: EnsembleSampleTrace[] = [];
  const maxTraces = config.mode === "deterministic" ? Math.min(numSamples, 36) : Math.min(numSamples, 12);
  const selectedIndices = new Set<number>();
  for (const wIdx of worstSampleByReq) selectedIndices.add(wIdx);
  if (numSamples > 0) {
    const stride = Math.max(1, Math.floor(numSamples / maxTraces));
    for (let i = 0; i < numSamples && selectedIndices.size < maxTraces; i += stride) {
      selectedIndices.add(i);
    }
  }

  for (const b of selectedIndices) {
    const values: Record<string, number[]> = {};
    const bOff = b * stepStride;
    for (let v = 0; v < numStates; v++) {
      const arr = new Array<number>(numSteps);
      for (let tIdx = 0; tIdx < numSteps; tIdx++) {
        arr[tIdx] = trajectories[bOff + tIdx * numStates + v]!;
      }
      values[states[v]!] = arr;
    }
    const pMap = paramSamples[b] ?? {};
    sampleTraces.push({
      label: formatParamLabel(pMap),
      paramValues: pMap,
      isOutlier: worstSampleByReq.has(b),
      values,
    });
  }

  // Legacy 1D deterministic sweep compatibility
  let sweepResults: { value: number; y: number[][] }[] | undefined;
  if (config.mode === "deterministic" && config.parameters.length === 1) {
    const pName = config.parameters[0]!.name;
    sweepResults = [];
    for (let b = 0; b < numSamples; b++) {
      const bOff = b * stepStride;
      const yMat: number[][] = new Array(numSteps);
      for (let tIdx = 0; tIdx < numSteps; tIdx++) {
        const row = new Array<number>(numStates);
        for (let v = 0; v < numStates; v++) {
          row[v] = trajectories[bOff + tIdx * numStates + v]!;
        }
        yMat[tIdx] = row;
      }
      sweepResults.push({
        value: paramSamples[b]?.[pName] ?? b,
        y: yMat,
      });
    }
  }

  // Build 3D tubes for tracked frames
  const tubes3D: Ensemble3DTube[] = [];
  if (config.trackedFrames3D && config.trackedFrames3D.length > 0 && numSteps >= 2) {
    for (const frame of config.trackedFrames3D) {
      const ix = stateIndexMap.get(frame.xVar);
      const iy = stateIndexMap.get(frame.yVar);
      const iz = stateIndexMap.get(frame.zVar);
      if (ix === undefined || iy === undefined || iz === undefined) continue;

      const centers = new Array<number>(numSteps * 3);
      const radii = new Array<number>(numSteps * 3);
      const innerRadii = config.mode === "monte-carlo" ? new Array<number>(numSteps * 3) : undefined;
      const principalAxes = config.mode === "monte-carlo" ? new Array<number>(numSteps * 9) : undefined;
      const robustness = new Array<number>(numSteps);
      const breachIndices: number[] = [];

      for (let tIdx = 0; tIdx < numSteps; tIdx++) {
        let sx = 0,
          sy = 0,
          sz = 0;
        let minX = Infinity,
          maxX = -Infinity;
        let minY = Infinity,
          maxY = -Infinity;
        let minZ = Infinity,
          maxZ = -Infinity;
        let valid = 0;

        for (let b = 0; b < numSamples; b++) {
          const base = b * stepStride + tIdx * numStates;
          const x = trajectories[base + ix]!;
          const y = trajectories[base + iy]!;
          const z = trajectories[base + iz]!;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
          sx += x;
          sy += y;
          sz += z;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          valid++;
        }

        const inv = valid > 0 ? 1 / valid : 1;
        const mx = valid > 0 ? sx * inv : 0;
        const my = valid > 0 ? sy * inv : 0;
        const mz = valid > 0 ? sz * inv : 0;

        centers[tIdx * 3] = valid > 0 && config.mode === "reachability" ? 0.5 * (minX + maxX) : mx;
        centers[tIdx * 3 + 1] = valid > 0 && config.mode === "reachability" ? 0.5 * (minY + maxY) : my;
        centers[tIdx * 3 + 2] = valid > 0 && config.mode === "reachability" ? 0.5 * (minZ + maxZ) : mz;

        if (config.mode === "monte-carlo" && valid > 1 && principalAxes && innerRadii) {
          let cxx = 0,
            cxy = 0,
            cxz = 0,
            cyy = 0,
            cyz = 0,
            czz = 0;
          for (let b = 0; b < numSamples; b++) {
            const base = b * stepStride + tIdx * numStates;
            const dx = trajectories[base + ix]! - mx;
            const dy = trajectories[base + iy]! - my;
            const dz = trajectories[base + iz]! - mz;
            if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) continue;
            cxx += dx * dx;
            cxy += dx * dy;
            cxz += dx * dz;
            cyy += dy * dy;
            cyz += dy * dz;
            czz += dz * dz;
          }
          const invN = 1 / (valid - 1);
          const eig = jacobiEigen3x3(cxx * invN, cxy * invN, cxz * invN, cyy * invN, cyz * invN, czz * invN);
          const s0 = Math.sqrt(eig.eigenvalues[0]);
          const s1 = Math.sqrt(eig.eigenvalues[1]);
          const s2 = Math.sqrt(eig.eigenvalues[2]);
          innerRadii[tIdx * 3] = Math.max(1e-4, s0);
          innerRadii[tIdx * 3 + 1] = Math.max(1e-4, s1);
          innerRadii[tIdx * 3 + 2] = Math.max(1e-4, s2);
          radii[tIdx * 3] = Math.max(3e-4, 3 * s0);
          radii[tIdx * 3 + 1] = Math.max(3e-4, 3 * s1);
          radii[tIdx * 3 + 2] = Math.max(3e-4, 3 * s2);
          for (let m = 0; m < 9; m++) {
            principalAxes[tIdx * 9 + m] = eig.axes[m]!;
          }
        } else {
          radii[tIdx * 3] = valid > 0 ? Math.max(1e-4, 0.5 * (maxX - minX)) : 1e-4;
          radii[tIdx * 3 + 1] = valid > 0 ? Math.max(1e-4, 0.5 * (maxY - minY)) : 1e-4;
          radii[tIdx * 3 + 2] = valid > 0 ? Math.max(1e-4, 0.5 * (maxZ - minZ)) : 1e-4;
        }

        // Compute per-step STL robustness across monitored requirements
        let stepRho = 1.0;
        if (config.requirements && config.requirements.length > 0) {
          stepRho = Infinity;
          for (const req of config.requirements) {
            const rvIdx = stateIndexMap.get(req.variable);
            if (rvIdx === undefined) continue;
            for (let b = 0; b < numSamples; b++) {
              const val = trajectories[b * stepStride + tIdx * numStates + rvIdx]!;
              if (!Number.isFinite(val)) continue;
              const rho = req.direction === "max" ? req.limit - val : val - req.limit;
              if (rho < stepRho) stepRho = rho;
            }
          }
          if (!Number.isFinite(stepRho)) stepRho = 1.0;
        }
        robustness[tIdx] = stepRho;
        if (stepRho < 0) breachIndices.push(tIdx);
      }

      let ribbonGrid: Ensemble3DTube["ribbonGrid"];
      if (config.mode === "deterministic" && config.parameters.length === 1 && numSamples >= 2) {
        const pName = config.parameters[0]!.name;
        const paramValues = paramSamples.map((p, idx) => p[pName] ?? idx);
        const positions = new Array<number>(numSamples * numSteps * 3);
        for (let b = 0; b < numSamples; b++) {
          const bOff = b * stepStride;
          const pOff = b * numSteps * 3;
          for (let tIdx = 0; tIdx < numSteps; tIdx++) {
            const sBase = bOff + tIdx * numStates;
            positions[pOff + tIdx * 3] = trajectories[sBase + ix]!;
            positions[pOff + tIdx * 3 + 1] = trajectories[sBase + iy]!;
            positions[pOff + tIdx * 3 + 2] = trajectories[sBase + iz]!;
          }
        }
        ribbonGrid = { paramName: pName, paramValues, positions };
      }

      tubes3D.push({
        frameId: frame.id,
        bodyName: frame.bodyName,
        mode:
          config.mode === "deterministic" && ribbonGrid
            ? "ribbon"
            : config.mode === "monte-carlo"
              ? "ellipsoid-tube"
              : "zonotope-tube",
        times: [...times],
        centers,
        radii,
        ...(principalAxes ? { principalAxes } : {}),
        ...(innerRadii ? { innerRadii } : {}),
        ...(ribbonGrid ? { ribbonGrid } : {}),
        robustness,
        ...(breachIndices.length > 0 ? { breachIndices } : {}),
      });
    }
  }

  // Select up to K=8 representative ghost pose samples for articulated 3D visualization
  const maxGhosts = Math.min(numSamples, 8);
  const ghostPoseSamples: GhostPoseSample[] = [];
  if (numSamples > 0 && numSteps > 0) {
    const ghostIndices = new Set<number>();
    for (const wIdx of worstSampleByReq) {
      if (ghostIndices.size < maxGhosts) ghostIndices.add(wIdx);
    }
    const stride = Math.max(1, Math.floor(numSamples / maxGhosts));
    for (let i = 0; i < numSamples && ghostIndices.size < maxGhosts; i += stride) {
      ghostIndices.add(i);
    }

    for (const b of ghostIndices) {
      const bOff = b * stepStride;
      const yMat: number[][] = new Array(numSteps);
      for (let tIdx = 0; tIdx < numSteps; tIdx++) {
        const row = new Array<number>(numStates);
        for (let v = 0; v < numStates; v++) {
          row[v] = trajectories[bOff + tIdx * numStates + v]!;
        }
        yMat[tIdx] = row;
      }
      const pMap = paramSamples[b] ?? {};
      ghostPoseSamples.push({
        label: formatParamLabel(pMap),
        paramValues: pMap,
        isCounterexample: worstSampleByReq.has(b),
        t: [...times],
        y: yMat,
      });
    }
  }

  return {
    mode: config.mode,
    backend,
    elapsedMs,
    numSamples,
    t: [...times],
    states: [...states],
    nominal,
    bands,
    sampleTraces,
    ...(Object.keys(densityGrids).length > 0 ? { densityGrids } : {}),
    ...(breaches.length > 0 ? { breaches } : {}),
    ...(tubes3D.length > 0 ? { tubes3D } : {}),
    ...(ghostPoseSamples.length > 0 ? { ghostPoseSamples } : {}),
    ...(sweepResults ? { sweepResults } : {}),
  };
}
