// SPDX-License-Identifier: AGPL-3.0-or-later
// Hydraulic Fracturing Digital Twin (re-exported by std/domain/fluids/frac-ran-loaders.ms).

// Zero-GC Niche Physics, Domain Loaders, & Chaotic Adjoint Kernels:
// 1. Hydraulic Fracturing Digital Twin:
//    - SlurryHydraulics, PerforationErosionModel, FracComplianceModel, ScreenoutDetector, ComplianceMhe
// 2. 5G/LTE RAN Coverage & Antenna Tilt Optimizer:
//    - RanCoverageSolver (3GPP TR 38.901, FSPL, ITU-R P.526 diffraction, SINR, downtilt optimization)
// 3. CAD Surface Patch Classifier & STEP Face Tessellator:
//    - SurfacePatchClassifier, StepFaceTessellator, enum PatchKind
// 4. Abaqus INP Parser:
//    - AbaqusInpParser (*NODE, *ELEMENT, *BOUNDARY, *CLOAD, *ELASTIC, *DENSITY -> SoA TetMeshSoA)
// 5. CFD Case Loader, LBM BVH/Primitive Voxelizer, Unstructured Compressible FVM, & NILSS Adjoint:
//    - CfdCaseConfig, LbmVoxelizer, UnstructuredFvmSolver, NilssAdjointSolver

import { ScratchPool } from "../../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64 } from "../../linalg/linalg";
import { floorF64 } from "../../math/ad/dual-unboxed";
import {
  atan2F64,
  ceilF64,
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  log10F64,
  logF64,
  MATH_PI,
  MATH_TWO_PI,
  powF64,
  roundF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
import { eulerHllcFlux3D, eulerRusanovFlux3D, FluxKind } from "../../numeric/fem-cfd";
import { LbfgsbState } from "../../numeric/global-optim";
import { LbmCellKind, TetMeshSoA } from "../../numeric/meshing-fea-cfd";
import { DriftDetector, DriftSeverity } from "../twin/uq-twin";

export * from "./frac-ran-core";

// ============================================================================
// 1. Hydraulic Fracturing Digital Twin
// ============================================================================

@no_gc
export function calculateSlurryDensity(
  proppantConcKgPerM3: f64,
  baseDensity: f64,
  proppantDensity: f64
): f64 {
  let cleanRho: f64 = fmax(800.0, baseDensity);
  if (proppantConcKgPerM3 <= 0.0) return cleanRho;
  let grainRho: f64 = fmax(1200.0, proppantDensity);
  let volumeExpansion: f64 = 1.0 + proppantConcKgPerM3 / grainRho;
  return (cleanRho + proppantConcKgPerM3) / volumeExpansion;
}

@no_gc
export function ppaToKgPerM3(ppa: f64): f64 {
  return ppa * 119.826427;
}

@no_gc
export function bpmToM3PerSec(bpm: f64): f64 {
  return bpm * 0.00264978825;
}

@no_gc
export function psiToPascals(psi: f64): f64 {
  return psi * 6894.757293;
}

@no_gc
export function pascalsToPsi(pa: f64): f64 {
  return pa / 6894.757293;
}

@no_gc
export function calculatePowerLawFanningFriction(reGen: f64, n: f64, roughness: f64): f64 {
  if (reGen <= 1.0e-4) return 0.04;
  if (reGen < 2100.0) return 16.0 / fmax(1.0, reGen);
  let nClamped: f64 = fmax(0.3, fmin(1.0, n));
  let fSmooth: f64 = 0.0791 / (powF64(nClamped, 0.675) * powF64(reGen, 0.25));
  if (roughness > 1.0e-5) {
    let denom: f64 = -4.0 * log10F64(roughness / 3.7);
    let fRough: f64 = 1.0 / (denom * denom);
    return fmax(fSmooth, fRough);
  }
  return fmax(0.0015, fSmooth);
}

export struct WellboreHydraulicsState {
  slurryDensity: f64;
  hydrostaticPa: f64;
  frictionLossPa: f64;
  bhtpPa: f64;
  effectiveDra: f64;
}

export struct SlurryHydraulics {
  numStations: i32;
  stationMd: ptr<f64>;
  stationTvd: ptr<f64>;
  stationId: ptr<f64>;
  stationRoughness: ptr<f64>;
  totalMd: f64;
  totalTvd: f64;
  baseDensity: f64;
  proppantDensity: f64;
  flowBehaviorN: f64;
  consistencyK: f64;
  maxDra: f64;
  draDegradationPerM: f64;
  tmpDra1: ptr<f64>;

  create(pool: ptr<ScratchPool>, numStations: i32, totalMd: f64, totalTvd: f64): ptr<SlurryHydraulics> {
    let h: ptr<SlurryHydraulics> = pool.allocBytes(sizeof(SlurryHydraulics) as i32) as ptr<SlurryHydraulics>;
    let ns: i32 = numStations if numStations > 0 else 0;
    h.numStations = ns;
    h.stationMd = pool.allocF64(ns) if ns > 0 else (0 as ptr<f64>);
    h.stationTvd = pool.allocF64(ns) if ns > 0 else (0 as ptr<f64>);
    h.stationId = pool.allocF64(ns) if ns > 0 else (0 as ptr<f64>);
    h.stationRoughness = pool.allocF64(ns) if ns > 0 else (0 as ptr<f64>);
    h.totalMd = totalMd;
    h.totalTvd = totalTvd;
    h.baseDensity = 1000.0;
    h.proppantDensity = 2650.0;
    h.flowBehaviorN = 0.75;
    h.consistencyK = 0.015;
    h.maxDra = 0.7;
    h.draDegradationPerM = 1.5e-5;
    h.tmpDra1 = pool.allocF64(1);
    return h;
  }

  setStation(idx: i32, md: f64, tvd: f64, innerDiam: f64, roughness: f64): void {
    if (idx < 0 || idx >= this.numStations) return;
    this.stationMd[idx] = md;
    this.stationTvd[idx] = tvd;
    this.stationId[idx] = innerDiam;
    this.stationRoughness[idx] = roughness;
  }

  integrateHydrostatic(avgSlurryDensity: f64, targetMd: f64): f64 {
    return slurryHydrostaticKernel(this, avgSlurryDensity, targetMd);
  }

  computePipeFriction(
    slurryRateM3PerSec: f64,
    slurryDensity: f64,
    targetMd: f64,
    outEffectiveDra: ptr<f64>
  ): f64 {
    return slurryPipeFrictionKernel(this, slurryRateM3PerSec, slurryDensity, targetMd, outEffectiveDra);
  }

  solveWellbore(
    surfacePressurePa: f64,
    slurryRateM3PerSec: f64,
    proppantConcKgPerM3: f64,
    targetMd: f64
  ): WellboreHydraulicsState {
    let md: f64 = targetMd if targetMd > 0.0 else this.totalMd;
    let slurryRho: f64 = calculateSlurryDensity(proppantConcKgPerM3, this.baseDensity, this.proppantDensity);
    let pHyd: f64 = slurryHydrostaticKernel(this, slurryRho, md);
    this.tmpDra1[0] = 0.0;
    let pFric: f64 = slurryPipeFrictionKernel(this, slurryRateM3PerSec, slurryRho, md, this.tmpDra1);
    let draEff: f64 = this.tmpDra1[0];
    let bhtp: f64 = surfacePressurePa + pHyd - pFric;
    return WellboreHydraulicsState {
      slurryDensity: slurryRho,
      hydrostaticPa: pHyd,
      frictionLossPa: pFric,
      bhtpPa: bhtp,
      effectiveDra: draEff,
    };
  }
}

@no_gc
export function slurryHydrostaticKernel(h: ptr<SlurryHydraulics>, avgSlurryDensity: f64, targetMdIn: f64): f64 {
  let targetMd: f64 = targetMdIn if targetMdIn > 0.0 else h.totalMd;
  let ns: i32 = h.numStations;
  if (ns <= 0) {
    return avgSlurryDensity * GRAVITY_MPS2 * h.totalTvd;
  }
  let totalHydro: f64 = 0.0;
  for (let i: i32 = 0; i < ns; i += 1) {
    let currMd: f64 = h.stationMd[i];
    let currTvd: f64 = h.stationTvd[i];
    if (i == 0) {
      let segTvd: f64 = fmin(currTvd, h.totalTvd);
      totalHydro += avgSlurryDensity * GRAVITY_MPS2 * fmax(0.0, segTvd);
    } else {
      let prevMd: f64 = h.stationMd[i - 1];
      let prevTvd: f64 = h.stationTvd[i - 1];
      if (prevMd >= targetMd) break;
      let effMd: f64 = fmin(currMd, targetMd);
      let frac: f64 = (effMd - prevMd) / fmax(1.0e-4, currMd - prevMd);
      let deltaTvd: f64 = frac * (currTvd - prevTvd);
      totalHydro += avgSlurryDensity * GRAVITY_MPS2 * fmax(0.0, deltaTvd);
    }
    if (currMd >= targetMd) break;
  }
  return totalHydro;
}

@no_gc
export function slurryPipeFrictionKernel(
  h: ptr<SlurryHydraulics>,
  slurryRateM3PerSec: f64,
  slurryDensity: f64,
  targetMdIn: f64,
  outEffectiveDra: ptr<f64>
): f64 {
  let q: f64 = fabs(slurryRateM3PerSec);
  if (q < 1.0e-6) {
    if ((outEffectiveDra as usize) != 0) outEffectiveDra[0] = 0.0;
    return 0.0;
  }
  let targetMd: f64 = targetMdIn if targetMdIn > 0.0 else h.totalMd;
  let n: f64 = h.flowBehaviorN;
  let k: f64 = h.consistencyK;
  let maxDra: f64 = h.maxDra;
  let draDeg: f64 = h.draDegradationPerM;
  let metznerFactor: f64 = powF64((3.0 * n + 1.0) / (4.0 * n), n) * powF64(8.0, n - 1.0);

  let ns: i32 = h.numStations;
  if (ns <= 0) {
    let d: f64 = 0.1214;
    let area: f64 = (MATH_PI * 0.25) * d * d;
    let v: f64 = q / area;
    let reGen: f64 = (powF64(d, n) * powF64(v, 2.0 - n) * slurryDensity) / (k * metznerFactor);
    let fFan: f64 = calculatePowerLawFanningFriction(reGen, n, 4.5e-5 / d);
    let draEff: f64 = maxDra * expF64(-draDeg * (targetMd * 0.5));
    let fEff: f64 = fFan * (1.0 - draEff);
    if ((outEffectiveDra as usize) != 0) outEffectiveDra[0] = draEff;
    return 2.0 * fEff * (targetMd / d) * slurryDensity * v * v;
  }

  let totalLen: f64 = 0.0;
  let totalFric: f64 = 0.0;
  let weightedDra: f64 = 0.0;
  for (let i: i32 = 0; i < ns; i += 1) {
    let prevMd: f64 = 0.0 if i == 0 else h.stationMd[i - 1];
    if (prevMd >= targetMd) break;
    let segEndMd: f64 = fmin(h.stationMd[i], targetMd);
    let segLen: f64 = fmax(0.0, segEndMd - prevMd);
    if (segLen <= 0.0) continue;
    let d: f64 = h.stationId[i];
    let area: f64 = (MATH_PI * 0.25) * d * d;
    let v: f64 = q / area;
    let reGen: f64 = (powF64(d, n) * powF64(v, 2.0 - n) * slurryDensity) / (k * metznerFactor);
    let relRough: f64 = (h.stationRoughness[i] if h.stationRoughness[i] > 0.0 else 4.5e-5) / d;
    let fFan: f64 = calculatePowerLawFanningFriction(reGen, n, relRough);
    let segMid: f64 = prevMd + segLen * 0.5;
    let draEff: f64 = maxDra * expF64(-draDeg * segMid);
    let fEff: f64 = fFan * (1.0 - draEff);
    totalFric += 2.0 * fEff * (segLen / d) * slurryDensity * v * v;
    totalLen += segLen;
    weightedDra += draEff * segLen;
  }
  if ((outEffectiveDra as usize) != 0) {
    outEffectiveDra[0] = (weightedDra / totalLen) if totalLen > 0.0 else maxDra;
  }
  return totalFric;
}

export struct PerfFrictionResult {
  pressureDropPa: f64;
  velocityMps: f64;
}

@no_gc
export function calculatePerforationFriction(
  rateM3PerSec: f64,
  numPerfs: i32,
  diameterMeters: f64,
  cd: f64,
  slurryDensity: f64
): PerfFrictionResult {
  let q: f64 = fabs(rateM3PerSec);
  let n: f64 = (numPerfs if numPerfs > 1 else 1) as f64;
  let d: f64 = fmax(0.002, diameterMeters);
  let c: f64 = fmax(0.3, fmin(1.0, cd));
  let totalArea: f64 = n * (MATH_PI * 0.25) * d * d;
  let v: f64 = q / totalArea;
  return PerfFrictionResult {
    pressureDropPa: (slurryDensity / (2.0 * c * c)) * (v * v),
    velocityMps: v,
  };
}

export struct PerforationErosionModel {
  numClusters: i32;
  shotCounts: ptr<i32>;
  measuredDepth: ptr<f64>;
  initDiam: ptr<f64>;
  currDiam: ptr<f64>;
  initCd: ptr<f64>;
  currCd: ptr<f64>;
  maxCd: ptr<f64>;
  cdBeta: ptr<f64>;
  kErosion: ptr<f64>;
  cumProppantKg: ptr<f64>;
  allocRate: ptr<f64>;
  rateSharePct: ptr<f64>;
  perfVel: ptr<f64>;
  perfDp: ptr<f64>;
  active: ptr<u8>;
  timeSeconds: f64;
  clusterEfficiencyPct: f64;
  avgPerfFrictionPa: f64;
  totalProppantPumpedKg: f64;

  create(pool: ptr<ScratchPool>, numClusters: i32): ptr<PerforationErosionModel> {
    let m: i32 = numClusters if numClusters > 0 else 1;
    let p: ptr<PerforationErosionModel> = pool.allocBytes(sizeof(PerforationErosionModel) as i32) as ptr<PerforationErosionModel>;
    p.numClusters = m;
    p.shotCounts = pool.allocI32(m);
    p.measuredDepth = pool.allocF64(m);
    p.initDiam = pool.allocF64(m);
    p.currDiam = pool.allocF64(m);
    p.initCd = pool.allocF64(m);
    p.currCd = pool.allocF64(m);
    p.maxCd = pool.allocF64(m);
    p.cdBeta = pool.allocF64(m);
    p.kErosion = pool.allocF64(m);
    p.cumProppantKg = pool.allocF64(m);
    p.allocRate = pool.allocF64(m);
    p.rateSharePct = pool.allocF64(m);
    p.perfVel = pool.allocF64(m);
    p.perfDp = pool.allocF64(m);
    p.active = pool.allocU8(m);
    p.timeSeconds = 0.0;
    p.clusterEfficiencyPct = 100.0;
    p.avgPerfFrictionPa = 0.0;
    p.totalProppantPumpedKg = 0.0;
    let share: f64 = 100.0 / (m as f64);
    for (let i: i32 = 0; i < m; i += 1) {
      p.shotCounts[i] = 6;
      p.measuredDepth[i] = 3000.0 + (i as f64) * 15.0;
      p.initDiam[i] = 0.01;
      p.currDiam[i] = 0.01;
      p.initCd[i] = 0.62;
      p.currCd[i] = 0.62;
      p.maxCd[i] = 0.88;
      p.cdBeta[i] = 0.003;
      p.kErosion[i] = 4.5e-9;
      p.cumProppantKg[i] = 0.0;
      p.allocRate[i] = 0.0;
      p.rateSharePct[i] = share;
      p.perfVel[i] = 0.0;
      p.perfDp[i] = 0.0;
      p.active[i] = 1u8;
    }
    return p;
  }

  initCluster(
    cluster: ClusterId,
    shotCount: i32,
    measuredDepth: f64,
    initialDiamM: f64,
    initialCd: f64
  ): void {
    let idx: i32 = cluster as i32;
    if (idx < 0 || idx >= this.numClusters) return;
    this.shotCounts[idx] = shotCount if shotCount > 1 else 1;
    this.measuredDepth[idx] = measuredDepth;
    this.initDiam[idx] = initialDiamM;
    this.currDiam[idx] = initialDiamM;
    this.initCd[idx] = initialCd;
    this.currCd[idx] = initialCd;
  }

  solveFlowSplit(
    pool: ptr<ScratchPool>,
    totalSlurryRate: f64,
    slurryDensity: f64,
    bhtpPa: f64
  ): f64 {
    let pFrac: f64 = 0.0;
    with (pool.scope()) {
      let m: i32 = this.numClusters;
      let kCond: ptr<f64> = pool.allocF64(m);
      let lossPa: ptr<f64> = pool.allocF64(m);
      let qTmp: ptr<f64> = pool.allocF64(m);
      pFrac = perfSolveFlowSplitKernel(this, totalSlurryRate, slurryDensity, bhtpPa, kCond, lossPa, qTmp);
    }
    return pFrac;
  }

  stepErosion(
    proppantConcKgPerM3: f64,
    slurryDensity: f64,
    dtSeconds: f64
  ): void {
    perfStepErosionKernel(this, proppantConcKgPerM3, slurryDensity, dtSeconds);
  }
}

@no_gc
export function perfSolveFlowSplitKernel(
  p: ptr<PerforationErosionModel>,
  totalSlurryRate: f64,
  slurryDensity: f64,
  bhtpPa: f64,
  kCond: ptr<f64>,
  interLoss: ptr<f64>,
  qTmp: ptr<f64>
): f64 {
  let m: i32 = p.numClusters;
  let qTotal: f64 = fmax(0.0, totalSlurryRate);
  if (m <= 0 || qTotal < 1.0e-6) {
    for (let i: i32 = 0; i < m; i += 1) {
      p.allocRate[i] = 0.0;
      p.rateSharePct[i] = 0.0;
      p.perfVel[i] = 0.0;
      p.perfDp[i] = 0.0;
      p.active[i] = 0u8;
    }
    p.clusterEfficiencyPct = 0.0;
    p.avgPerfFrictionPa = 0.0;
    return bhtpPa;
  }

  let heelMd: f64 = p.measuredDepth[0];
  let pi2: f64 = MATH_PI * MATH_PI;
  for (let i: i32 = 0; i < m; i += 1) {
    let n: f64 = (p.shotCounts[i] if p.shotCounts[i] > 1 else 1) as f64;
    let d: f64 = fmax(0.002, p.currDiam[i]);
    let cd: f64 = fmax(0.3, p.currCd[i]);
    let d4: f64 = d * d * d * d;
    kCond[i] = (8.0 * slurryDensity) / (pi2 * cd * cd * n * n * d4);
    interLoss[i] = fabs(p.measuredDepth[i] - heelMd) * 15.0;
  }

  let pMin: f64 = bhtpPa - 1.0e8;
  let pMax: f64 = bhtpPa;
  let pMid: f64 = bhtpPa;
  for (let iter: i32 = 0; iter < 28; iter += 1) {
    pMid = 0.5 * (pMin + pMax);
    let qSum: f64 = 0.0;
    for (let i: i32 = 0; i < m; i += 1) {
      let pAvail: f64 = fmax(0.0, bhtpPa - interLoss[i] - pMid);
      let qi: f64 = sqrtF64(pAvail / kCond[i]);
      qTmp[i] = qi;
      qSum += qi;
    }
    if (qSum > qTotal) pMin = pMid;
    else pMax = pMid;
  }

  let sumAlloc: f64 = 0.0;
  for (let i: i32 = 0; i < m; i += 1) sumAlloc += qTmp[i];
  let invSum: f64 = (1.0 / sumAlloc) if sumAlloc > 1.0e-12 else 0.0;
  let activeThreshold: f64 = (qTotal / (m as f64)) * 0.2;
  let activeCnt: i32 = 0;
  let dpSum: f64 = 0.0;

  for (let i: i32 = 0; i < m; i += 1) {
    let qi: f64 = (qTmp[i] * invSum * qTotal) if sumAlloc > 1.0e-12 else (qTotal / (m as f64));
    p.allocRate[i] = qi;
    p.rateSharePct[i] = (qi / qTotal) * 100.0 if qTotal > 1.0e-9 else 0.0;
    let pf: PerfFrictionResult = calculatePerforationFriction(qi, p.shotCounts[i], p.currDiam[i], p.currCd[i], slurryDensity);
    p.perfVel[i] = pf.velocityMps;
    p.perfDp[i] = pf.pressureDropPa;
    dpSum += pf.pressureDropPa;
    if (qi > activeThreshold) {
      p.active[i] = 1u8;
      activeCnt += 1;
    } else {
      p.active[i] = 0u8;
    }
  }
  p.clusterEfficiencyPct = ((activeCnt as f64) / (m as f64)) * 100.0;
  p.avgPerfFrictionPa = dpSum / (m as f64);
  return pMid;
}

@no_gc
export function perfStepErosionKernel(
  p: ptr<PerforationErosionModel>,
  proppantConcKgPerM3: f64,
  slurryDensity: f64,
  dtSeconds: f64
): void {
  if (dtSeconds <= 0.0) return;
  let cProp: f64 = fmax(0.0, proppantConcKgPerM3);
  let dpSum: f64 = 0.0;
  let totalProp: f64 = 0.0;
  let m: i32 = p.numClusters;
  for (let i: i32 = 0; i < m; i += 1) {
    let q: f64 = p.allocRate[i];
    if (q > 1.0e-7) {
      let propRate: f64 = cProp * q;
      let newCum: f64 = p.cumProppantKg[i] + propRate * dtSeconds;
      p.cumProppantKg[i] = newCum;
      let cd0: f64 = p.initCd[i];
      let cdMax: f64 = p.maxCd[i];
      let newCd: f64 = fmin(cdMax, cd0 + (cdMax - cd0) * (1.0 - expF64(-p.cdBeta[i] * newCum)));
      p.currCd[i] = newCd;
      let v: f64 = p.perfVel[i];
      let kin: f64 = 0.5 * slurryDensity * v * v;
      let shots: f64 = (p.shotCounts[i] if p.shotCounts[i] > 1 else 1) as f64;
      let dDdt: f64 = p.kErosion[i] * kin * (propRate / shots);
      let maxD: f64 = p.initDiam[i] * 3.0;
      let newD: f64 = fmin(maxD, p.currDiam[i] + dDdt * dtSeconds);
      p.currDiam[i] = newD;
      let pf: PerfFrictionResult = calculatePerforationFriction(q, p.shotCounts[i], newD, newCd, slurryDensity);
      p.perfDp[i] = pf.pressureDropPa;
      p.perfVel[i] = pf.velocityMps;
    }
    dpSum += p.perfDp[i];
    totalProp += p.cumProppantKg[i];
  }
  p.timeSeconds += dtSeconds;
  p.avgPerfFrictionPa = dpSum / (m as f64);
  p.totalProppantPumpedKg = totalProp;
}

@no_gc
export function calculateNetPressure(
  bhtp: f64,
  closureStress: f64,
  perfFriction: f64,
  tortuosityPressure: f64
): f64 {
  return fmax(0.0, bhtp - closureStress - perfFriction - tortuosityPressure);
}

@no_gc
export function theoreticalPknCompliance(
  halfLengthMeters: f64,
  heightMeters: f64,
  youngsModulusPa: f64,
  poissonsRatio: f64
): f64 {
  let l: f64 = fmax(1.0, halfLengthMeters);
  let h: f64 = fmax(5.0, heightMeters);
  let e: f64 = fmax(1.0e8, youngsModulusPa);
  let nu: f64 = fmax(0.1, fmin(0.45, poissonsRatio));
  return (MATH_PI * (1.0 - nu) * h * h * l) / (2.0 * e);
}

@no_gc
export function calculateCarterLeakoffRate(
  carterCoeff: f64,
  fractureAreaM2: f64,
  elapsedTimeSeconds: f64
): f64 {
  let t: f64 = fmax(1.0, elapsedTimeSeconds);
  let area: f64 = fmax(1.0, fractureAreaM2);
  let cl: f64 = fmax(1.0e-6, carterCoeff);
  return (2.0 * cl * area) / sqrtF64(t);
}

export struct FracComplianceModel {
  timeSeconds: f64;
  netPressurePa: f64;
  complianceM3PerPa: f64;
  fractureVolumeM3: f64;
  leakoffRateM3PerSec: f64;
  tortuosityPa: f64;
  closureStressPa: f64;
  tortuosityCoeff: f64;
  carterLeakoffCoeff: f64;
  fractureHeightMeters: f64;

  create(
    pool: ptr<ScratchPool>,
    closureStressPa: f64,
    initialBhtpPa: f64,
    initialRateM3PerSec: f64,
    fractureHeightM: f64
  ): ptr<FracComplianceModel> {
    let f: ptr<FracComplianceModel> = pool.allocBytes(sizeof(FracComplianceModel) as i32) as ptr<FracComplianceModel>;
    let hf: f64 = fractureHeightM if fractureHeightM > 1.0 else 35.0;
    let kTort: f64 = 2.0e7;
    let dpTort: f64 = kTort * initialRateM3PerSec * initialRateM3PerSec;
    f.timeSeconds = 0.0;
    f.netPressurePa = fmax(1.0e4, initialBhtpPa - closureStressPa - dpTort);
    f.complianceM3PerPa = theoreticalPknCompliance(10.0, hf, 3.0e10, 0.25);
    f.fractureVolumeM3 = 0.1;
    f.leakoffRateM3PerSec = 0.0;
    f.tortuosityPa = dpTort;
    f.closureStressPa = closureStressPa;
    f.tortuosityCoeff = kTort;
    f.carterLeakoffCoeff = 2.5e-4;
    f.fractureHeightMeters = hf;
    return f;
  }

  step(
    bhtpPa: f64,
    totalSlurryRate: f64,
    avgPerfFrictionPa: f64,
    dtSeconds: f64
  ): void {
    fracComplianceStepKernel(this, bhtpPa, totalSlurryRate, avgPerfFrictionPa, dtSeconds);
  }
}

@no_gc
export function fracComplianceStepKernel(
  f: ptr<FracComplianceModel>,
  bhtpPa: f64,
  totalSlurryRate: f64,
  avgPerfFrictionPa: f64,
  dtSeconds: f64
): void {
  let dt: f64 = fmax(1.0e-4, dtSeconds);
  let dpTort: f64 = f.tortuosityCoeff * totalSlurryRate * totalSlurryRate;
  let currPnet: f64 = calculateNetPressure(bhtpPa, f.closureStressPa, avgPerfFrictionPa, dpTort);
  let approxWidth: f64 = 0.003;
  let halfLen: f64 = f.fractureVolumeM3 / fmax(1.0, 2.0 * f.fractureHeightMeters * approxWidth);
  let area: f64 = fmax(10.0, 4.0 * halfLen * f.fractureHeightMeters);
  let qLeak: f64 = calculateCarterLeakoffRate(f.carterLeakoffCoeff, area, f.timeSeconds + dt);
  let netFlow: f64 = fmax(0.0, totalSlurryRate - qLeak);
  let newVol: f64 = fmax(0.01, f.fractureVolumeM3 + netFlow * dt);
  let dPnetDt: f64 = (currPnet - f.netPressurePa) / dt;
  let instComp: f64 = f.complianceM3PerPa;
  if (fabs(dPnetDt) > 10.0) {
    instComp = fmax(1.0e-8, fmin(1.0e-2, netFlow / dPnetDt));
  } else if (currPnet > 1.0e4) {
    instComp = newVol / currPnet;
  }
  let smoothed: f64 = 0.85 * f.complianceM3PerPa + 0.15 * instComp;
  f.timeSeconds += dt;
  f.netPressurePa = currPnet;
  f.complianceM3PerPa = fmax(1.0e-8, smoothed);
  f.fractureVolumeM3 = newVol;
  f.leakoffRateM3PerSec = qLeak;
  f.tortuosityPa = dpTort;
}

export struct ScreenoutDiagnostic {
  timeSeconds: f64;
  nolteSmithSlope: f64;
  dNetPressureDt: f64;
  dSurfacePressureDt: f64;
  regime: NolteSmithRegime;
  alarmLevel: ScreenoutAlarmLevel;
  timeToScreenoutSec: f64;
  hasTts: bool;
  driftTriggered: bool;
}

export struct ScreenoutDetector {
  maopPa: f64;
  warningRatio: f64;
  emergencyRatio: f64;
  windowSec: f64;
  cap: i32;
  len: i32;
  timeHist: ptr<f64>;
  pNetHist: ptr<f64>;
  pSurfHist: ptr<f64>;
  cusum: ptr<DriftDetector>;
  tmpBuf4: ptr<f64>;
  tmpTrig1: ptr<i32>;

  create(pool: ptr<ScratchPool>, maopPa: f64, smoothingWindowSec: f64, maxHistory: i32): ptr<ScreenoutDetector> {
    let sd: ptr<ScreenoutDetector> = pool.allocBytes(sizeof(ScreenoutDetector) as i32) as ptr<ScreenoutDetector>;
    let cap: i32 = maxHistory if maxHistory > 8 else 256;
    sd.maopPa = maopPa if maopPa > 0.0 else 7.0e7;
    sd.warningRatio = 0.9;
    sd.emergencyRatio = 0.96;
    sd.windowSec = smoothingWindowSec if smoothingWindowSec > 0.0 else 20.0;
    sd.cap = cap;
    sd.len = 0;
    sd.timeHist = pool.allocF64(cap);
    sd.pNetHist = pool.allocF64(cap);
    sd.pSurfHist = pool.allocF64(cap);
    sd.tmpBuf4 = pool.allocF64(4);
    sd.tmpTrig1 = pool.allocI32(1);
    let dd: ptr<DriftDetector> = DriftDetector.create(pool, 1, 5.0e3, 4.0);
    dd.expectedMean[0] = 0.0;
    dd.expectedStd[0] = 5.0e3;
    dd.minShift[0] = 1.0e4;
    dd.threshold[0] = 4.0;
    sd.cusum = dd;
    return sd;
  }

  reset(): void {
    this.len = 0;
    this.cusum.reset();
  }

  evaluate(timeSeconds: f64, netPressurePa: f64, surfPressurePa: f64): ScreenoutDiagnostic {
    let dOut: ptr<f64> = this.tmpBuf4;
    let ready: bool = screenoutWindowKernel(
      this, timeSeconds, netPressurePa, surfPressurePa,
      dOut, ((dOut as usize) + (8usize)) as ptr<f64>, ((dOut as usize) + (16usize)) as ptr<f64>
    );
    if (!ready) {
      return ScreenoutDiagnostic {
        timeSeconds: timeSeconds,
        nolteSmithSlope: 0.2,
        dNetPressureDt: 0.0,
        dSurfacePressureDt: 0.0,
        regime: NolteSmithRegime.ModeIStable,
        alarmLevel: ScreenoutAlarmLevel.Normal,
        timeToScreenoutSec: 0.0,
        hasTts: false,
        driftTriggered: false,
      };
    }

    let dPnet: f64 = dOut[0];
    let dPsurf: f64 = dOut[1];
    let slope: f64 = dOut[2];
    dOut[3] = dPsurf;
    this.tmpTrig1[0] = -1;
    let sev: DriftSeverity = this.cusum.updateCusum(((dOut as usize) + (24usize)) as ptr<f64>, this.tmpTrig1);
    let driftHit: bool = false;
    switch (sev) {
      None => { driftHit = false; },
      _ => { driftHit = true; }
    }

    let regime: NolteSmithRegime = NolteSmithRegime.ModeIStable;
    if (slope > 1.7) regime = NolteSmithRegime.ModeIVNearWellboreScreenout;
    else if (slope >= 0.75) regime = NolteSmithRegime.ModeIIITipScreenout;
    else if (slope >= 0.08) regime = NolteSmithRegime.ModeIStable;
    else regime = NolteSmithRegime.ModeIIHeightGrowth;

    let margin: f64 = this.maopPa - surfPressurePa;
    let hasTts: bool = false;
    let tts: f64 = 0.0;
    if (dPsurf > 1.0e3 && margin > 0.0) {
      hasTts = true;
      tts = margin / dPsurf;
    }

    let isMode3: bool = false;
    let isMode4: bool = false;
    switch (regime) {
      ModeIIITipScreenout => { isMode3 = true; },
      ModeIVNearWellboreScreenout => { isMode4 = true; },
      _ => {}
    }

    let alarm: ScreenoutAlarmLevel = ScreenoutAlarmLevel.Normal;
    if (surfPressurePa >= this.maopPa * this.emergencyRatio || (hasTts && tts < 60.0 && isMode4)) {
      alarm = ScreenoutAlarmLevel.EmergencyShutdown;
    } else if (
      surfPressurePa >= this.maopPa * this.warningRatio ||
      (hasTts && tts < 180.0 && (isMode3 || isMode4)) ||
      (driftHit && (isMode3 || isMode4))
    ) {
      alarm = ScreenoutAlarmLevel.Warning;
    } else if (isMode3) {
      alarm = ScreenoutAlarmLevel.Watch;
    }

    return ScreenoutDiagnostic {
      timeSeconds: timeSeconds,
      nolteSmithSlope: slope,
      dNetPressureDt: dPnet,
      dSurfacePressureDt: dPsurf,
      regime: regime,
      alarmLevel: alarm,
      timeToScreenoutSec: tts,
      hasTts: hasTts,
      driftTriggered: driftHit,
    };
  }
}

@no_gc
export function screenoutWindowKernel(
  sd: ptr<ScreenoutDetector>,
  timeSeconds: f64,
  netPressurePa: f64,
  surfPressurePa: f64,
  outDPnetDt: ptr<f64>,
  outDPsurfDt: ptr<f64>,
  outSlope: ptr<f64>
): bool {
  if (sd.len >= sd.cap) {
    for (let i: i32 = 1; i < sd.cap; i += 1) {
      sd.timeHist[i - 1] = sd.timeHist[i];
      sd.pNetHist[i - 1] = sd.pNetHist[i];
      sd.pSurfHist[i - 1] = sd.pSurfHist[i];
    }
    sd.len = sd.cap - 1;
  }
  let idx: i32 = sd.len;
  sd.timeHist[idx] = timeSeconds;
  sd.pNetHist[idx] = fmax(1.0e3, netPressurePa);
  sd.pSurfHist[idx] = surfPressurePa;
  sd.len = idx + 1;

  let cutoff: f64 = timeSeconds - 2.5 * sd.windowSec;
  let dropCnt: i32 = 0;
  while (sd.len - dropCnt > 3 && sd.timeHist[dropCnt] < cutoff) {
    dropCnt += 1;
  }
  if (dropCnt > 0) {
    let rem: i32 = sd.len - dropCnt;
    for (let i: i32 = 0; i < rem; i += 1) {
      sd.timeHist[i] = sd.timeHist[i + dropCnt];
      sd.pNetHist[i] = sd.pNetHist[i + dropCnt];
      sd.pSurfHist[i] = sd.pSurfHist[i + dropCnt];
    }
    sd.len = rem;
  }

  let n: i32 = sd.len;
  if (n < 3) return false;

  let t0: f64 = sd.timeHist[0];
  let sumT: f64 = 0.0; let sumT2: f64 = 0.0;
  let sumPn: f64 = 0.0; let sumTPn: f64 = 0.0;
  let sumPs: f64 = 0.0; let sumTPs: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let dt: f64 = sd.timeHist[i] - t0;
    let pn: f64 = sd.pNetHist[i];
    let ps: f64 = sd.pSurfHist[i];
    sumT += dt; sumT2 += dt * dt;
    sumPn += pn; sumTPn += dt * pn;
    sumPs += ps; sumTPs += dt * ps;
  }
  let nf: f64 = n as f64;
  let denom: f64 = nf * sumT2 - sumT * sumT;
  let dPnetDt: f64 = ((nf * sumTPn - sumT * sumPn) / denom) if denom != 0.0 else 0.0;
  let dPsurfDt: f64 = ((nf * sumTPs - sumT * sumPs) / denom) if denom != 0.0 else 0.0;
  let effTime: f64 = fmax(30.0, timeSeconds);
  let avgPnet: f64 = sumPn / nf;
  let slope: f64 = (effTime / fmax(1.0e4, avgPnet)) * dPnetDt;
  outDPnetDt[0] = dPnetDt;
  outDPsurfDt[0] = dPsurfDt;
  outSlope[0] = slope;
  return true;
}

export struct ComplianceMheResult {
  converged: bool;
  iterations: i32;
  complianceM3PerPa: f64;
  closureStressPa: f64;
  tortuosityCoeff: f64;
  residualRmsPa: f64;
  cost: f64;
}

export struct ComplianceMhe {
  priorClosureStressPa: f64;
  priorCompliance: f64;
  priorTortuosity: f64;
  carterCoeff: f64;
  fractureAreaM2: f64;
  regularizationLambda: f64;
  maxIterations: i32;
  tolerance: f64;

  create(
    pool: ptr<ScratchPool>,
    priorClosureStressPa: f64,
    priorCompliance: f64,
    priorTortuosity: f64
  ): ptr<ComplianceMhe> {
    let m: ptr<ComplianceMhe> = pool.allocBytes(sizeof(ComplianceMhe) as i32) as ptr<ComplianceMhe>;
    m.priorClosureStressPa = priorClosureStressPa;
    m.priorCompliance = priorCompliance if priorCompliance > 0.0 else 1.0e-4;
    m.priorTortuosity = priorTortuosity if priorTortuosity >= 0.0 else 2.0e7;
    m.carterCoeff = 2.5e-4;
    m.fractureAreaM2 = 2000.0;
    m.regularizationLambda = 1.0e-3;
    m.maxIterations = 40;
    m.tolerance = 1.0e-4;
    return m;
  }

  estimate(
    pool: ptr<ScratchPool>,
    numSamples: i32,
    timeSec: ptr<f64>,
    bhtpPa: ptr<f64>,
    slurryRateM3s: ptr<f64>,
    perfFrictionPa: ptr<f64>
  ): ComplianceMheResult {
    if (numSamples < 3) {
      return ComplianceMheResult {
        converged: false,
        iterations: 0,
        complianceM3PerPa: this.priorCompliance,
        closureStressPa: this.priorClosureStressPa,
        tortuosityCoeff: this.priorTortuosity,
        residualRmsPa: 0.0,
        cost: 0.0,
      };
    }

    let converged: bool = false;
    let iters: i32 = 0;
    let finalCost: f64 = 0.0;
    let outCf: f64 = this.priorCompliance;
    let outSigma: f64 = this.priorClosureStressPa;
    let outTort: f64 = this.priorTortuosity;

    with (pool.scope()) {
      let lb: ptr<f64> = pool.allocF64(3);
      let ub: ptr<f64> = pool.allocF64(3);
      let x: ptr<f64> = pool.allocF64(3);
      let xOld: ptr<f64> = pool.allocF64(3);
      let xTry: ptr<f64> = pool.allocF64(3);
      let grad: ptr<f64> = pool.allocF64(3);
      let gOld: ptr<f64> = pool.allocF64(3);
      let gTmp: ptr<f64> = pool.allocF64(3);
      let priors: ptr<f64> = pool.allocF64(3);

      lb[0] = -18.42; lb[1] = 10.0; lb[2] = 0.0;
      ub[0] = -2.3;   ub[1] = 150.0; ub[2] = 200.0;

      priors[0] = logF64(fmax(1.0e-9, this.priorCompliance));
      priors[1] = this.priorClosureStressPa / 1.0e6;
      priors[2] = this.priorTortuosity / 1.0e6;
      for (let p: i32 = 0; p < 3; p += 1) {
        x[p] = fmax(lb[p], fmin(ub[p], priors[p]));
      }

      let opt: ptr<LbfgsbState> = LbfgsbState.create(pool, 3, 5, lb, ub);
      finalCost = complianceMheCostGradKernel(
        numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
        this.carterCoeff, this.fractureAreaM2, this.regularizationLambda,
        priors, x, grad
      );

      for (let it: i32 = 0; it < this.maxIterations; it += 1) {
        iters = it + 1;
        let pg: f64 = opt.projectedGradNorm(x, grad);
        if (pg <= this.tolerance) {
          converged = true;
          break;
        }
        let gd: f64 = opt.computeDirection(x, grad);
        if (gd >= 0.0) break;

        for (let p: i32 = 0; p < 3; p += 1) { xOld[p] = x[p]; gOld[p] = grad[p]; }

        let alpha: f64 = 1.0;
        let accepted: bool = false;
        for (let ls: i32 = 0; ls < 12; ls += 1) {
          for (let p: i32 = 0; p < 3; p += 1) {
            let v: f64 = xOld[p] + alpha * opt.d[p];
            if (v < lb[p]) v = lb[p];
            if (v > ub[p]) v = ub[p];
            xTry[p] = v;
          }
          let cTry: f64 = complianceMheCostGradKernel(
            numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
            this.carterCoeff, this.fractureAreaM2, this.regularizationLambda,
            priors, xTry, gTmp
          );
          if (cTry <= finalCost + 1.0e-4 * alpha * gd || alpha <= 1.0e-4) {
            for (let p: i32 = 0; p < 3; p += 1) { x[p] = xTry[p]; grad[p] = gTmp[p]; }
            finalCost = cTry;
            accepted = true;
            break;
          }
          alpha *= 0.5;
        }
        if (!accepted) break;
        opt.pushHistory(x, grad, xOld, gOld);
      }

      outCf = expF64(x[0]);
      outSigma = x[1] * 1.0e6;
      outTort = x[2] * 1.0e6;
    }

    return ComplianceMheResult {
      converged: converged,
      iterations: iters,
      complianceM3PerPa: outCf,
      closureStressPa: outSigma,
      tortuosityCoeff: outTort,
      residualRmsPa: sqrtF64(2.0 * fmax(0.0, finalCost)) * 1.0e6,
      cost: finalCost,
    };
  }
}

@no_gc
export function complianceMheEvalCostKernel(
  numSamples: i32,
  timeSec: ptr<f64>,
  bhtpPa: ptr<f64>,
  slurryRateM3s: ptr<f64>,
  perfFrictionPa: ptr<f64>,
  carterCoeff: f64,
  fractureAreaM2: f64,
  regLambda: f64,
  priors3: ptr<f64>,
  x3: ptr<f64>
): f64 {
  let cf: f64 = expF64(x3[0]);
  let sigmaPa: f64 = x3[1] * 1.0e6;
  let tort: f64 = x3[2] * 1.0e6;
  let sumSqErr: f64 = 0.0;
  let netPressure: f64 = 1.0e5;
  for (let i: i32 = 0; i < numSamples; i += 1) {
    let dt: f64 = 1.0 if i == 0 else fmax(0.1, timeSec[i] - timeSec[i - 1]);
    let qIn: f64 = slurryRateM3s[i];
    let qLeak: f64 = calculateCarterLeakoffRate(carterCoeff, fractureAreaM2, timeSec[i]);
    let netFlow: f64 = fmax(0.0, qIn - qLeak);
    netPressure = fmax(1.0e4, netPressure + (netFlow / cf) * dt);
    let bhtpModel: f64 = sigmaPa + perfFrictionPa[i] + tort * qIn * qIn + netPressure;
    let err: f64 = (bhtpPa[i] - bhtpModel) / 1.0e6;
    sumSqErr += err * err;
  }
  let r0: f64 = x3[0] - priors3[0];
  let r1: f64 = x3[1] - priors3[1];
  let r2: f64 = x3[2] - priors3[2];
  return 0.5 * (sumSqErr / (numSamples as f64)) + regLambda * (r0 * r0 + r1 * r1 + r2 * r2);
}

@no_gc
export function complianceMheCostGradKernel(
  numSamples: i32,
  timeSec: ptr<f64>,
  bhtpPa: ptr<f64>,
  slurryRateM3s: ptr<f64>,
  perfFrictionPa: ptr<f64>,
  carterCoeff: f64,
  fractureAreaM2: f64,
  regLambda: f64,
  priors3: ptr<f64>,
  x3: ptr<f64>,
  outGrad3: ptr<f64>
): f64 {
  let c0: f64 = complianceMheEvalCostKernel(
    numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
    carterCoeff, fractureAreaM2, regLambda, priors3, x3
  );
  let eps: f64 = 1.0e-5;
  let saved0: f64 = x3[0]; let saved1: f64 = x3[1]; let saved2: f64 = x3[2];

  x3[0] = saved0 + eps;
  outGrad3[0] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
  x3[0] = saved0;

  x3[1] = saved1 + eps;
  outGrad3[1] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
  x3[1] = saved1;

  x3[2] = saved2 + eps;
  outGrad3[2] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
  x3[2] = saved2;

  return c0;
}

