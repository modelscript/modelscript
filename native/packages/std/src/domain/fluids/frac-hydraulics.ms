// SPDX-License-Identifier: AGPL-3.0-or-later
// Hydraulic Fracturing Digital Twin: slurry hydraulics, perforation erosion,
// PKN compliance, screenout detection (local CUSUM), and bound-constrained L-BFGS-B MHE.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { PI, abs, exp, log, log10, max, min, pow, sqrt } from "../../core/math";
import {
  FluidsDriftDetector,
  FluidsDriftSeverity,
  GRAVITY_MPS2,
  NolteSmithRegime,
  ScreenoutAlarmLevel,
  fluidsCusumUpdate,
  fluidsDriftDetectorNew,
  fluidsDriftReset,
} from "./frac-ran-core";

// ============================================================================
// Compact Local Bound-Constrained L-BFGS-B Helper (for ComplianceMhe)
// ============================================================================

export class FluidsLbfgsbState {
  n: i32;
  m: i32;
  iter: i32;
  histLen: i32;
  head: i32;
  sHist: f64*;
  yHist: f64*;
  rho: f64*;
  alpha: f64*;
  q: f64*;
  r: f64*;
  d: f64*;
  lb: f64*;
  ub: f64*;
  active: u8*;
}

export function fluidsLbfgsbNew(n: i32, m: i32, lb: f64*, ub: f64*): FluidsLbfgsbState {
  let dim: i32 = n if n > 0 else 1;
  let mem: i32 = m if m > 0 else 8;
  let mnF: usize = ((mem * dim) as usize) * 8usize;
  let mF: usize = (mem as usize) * 8usize;
  let nF: usize = (dim as usize) * 8usize;
  unsafe {
    let st: FluidsLbfgsbState = alloc(sizeof(FluidsLbfgsbState)) as FluidsLbfgsbState;
    st.n = dim;
    st.m = mem;
    st.iter = 0;
    st.histLen = 0;
    st.head = 0;
    st.sHist = alloc(mnF) as f64*;
    st.yHist = alloc(mnF) as f64*;
    st.rho = alloc(mF) as f64*;
    st.alpha = alloc(mF) as f64*;
    st.q = alloc(nF) as f64*;
    st.r = alloc(nF) as f64*;
    st.d = alloc(nF) as f64*;
    st.lb = alloc(nF) as f64*;
    st.ub = alloc(nF) as f64*;
    st.active = alloc(dim as usize) as u8*;
    for (let i: i32 = 0; i < dim; i += 1) {
      st.lb[i] = lb[i] if (lb as usize) != 0 else -1.0e300;
      st.ub[i] = ub[i] if (ub as usize) != 0 else 1.0e300;
      st.q[i] = 0.0;
      st.r[i] = 0.0;
      st.d[i] = 0.0;
      st.active[i] = 0 as u8;
    }
    for (let i: i32 = 0; i < mem; i += 1) {
      st.rho[i] = 0.0;
      st.alpha[i] = 0.0;
    }
    for (let i: i32 = 0; i < mem * dim; i += 1) {
      st.sHist[i] = 0.0;
      st.yHist[i] = 0.0;
    }
    return st;
  }
}

export function fluidsLbfgsbProjGrad(st: FluidsLbfgsbState, x: f64*, grad: f64*): f64 {
  let maxNorm: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < st.n; i += 1) {
      let p: f64 = x[i] - grad[i];
      if (p < st.lb[i]) p = st.lb[i];
      if (p > st.ub[i]) p = st.ub[i];
      let diff: f64 = abs(p - x[i]);
      if (diff > maxNorm) maxNorm = diff;
    }
  }
  return maxNorm;
}

export function fluidsLbfgsbTwoLoop(st: FluidsLbfgsbState, x: f64*, grad: f64*): f64 {
  let n: i32 = st.n;
  let m: i32 = st.m;
  let gd: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let act: bool = (x[i] <= st.lb[i] + 1.0e-12 && grad[i] > 0.0) || (x[i] >= st.ub[i] - 1.0e-12 && grad[i] < 0.0);
      st.active[i] = (1 as u8) if act else (0 as u8);
      st.q[i] = 0.0 if act else grad[i];
    }
    let cnt: i32 = st.histLen;
    for (let k: i32 = 0; k < cnt; k += 1) {
      let idx: i32 = (st.head - 1 - k + 2 * m) % m;
      let sOff: i32 = idx * n;
      let dotSq: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        if ((st.active[j] as i32) == 0) dotSq += st.sHist[sOff + j] * st.q[j];
      }
      let a: f64 = st.rho[idx] * dotSq;
      st.alpha[k] = a;
      for (let j: i32 = 0; j < n; j += 1) {
        if ((st.active[j] as i32) == 0) st.q[j] -= a * st.yHist[sOff + j];
      }
    }
    let gamma: f64 = 1.0;
    if (cnt > 0) {
      let last: i32 = (st.head - 1 + m) % m;
      let lOff: i32 = last * n;
      let sy: f64 = 0.0;
      let yy: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        sy += st.sHist[lOff + j] * st.yHist[lOff + j];
        yy += st.yHist[lOff + j] * st.yHist[lOff + j];
      }
      if (yy > 1.0e-14) {
        gamma = sy / yy;
        if (gamma < 1.0e-8) gamma = 1.0e-8;
        if (gamma > 1.0e8) gamma = 1.0e8;
      }
    }
    for (let j: i32 = 0; j < n; j += 1) {
      st.r[j] = (gamma * st.q[j]) if (st.active[j] as i32) == 0 else 0.0;
    }
    let k: i32 = cnt - 1;
    while (k >= 0) {
      let idx: i32 = (st.head - 1 - k + 2 * m) % m;
      let sOff: i32 = idx * n;
      let dotYr: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        if ((st.active[j] as i32) == 0) dotYr += st.yHist[sOff + j] * st.r[j];
      }
      let beta: f64 = st.rho[idx] * dotYr;
      let diff: f64 = st.alpha[k] - beta;
      for (let j: i32 = 0; j < n; j += 1) {
        if ((st.active[j] as i32) == 0) st.r[j] += diff * st.sHist[sOff + j];
      }
      k -= 1;
    }
    for (let j: i32 = 0; j < n; j += 1) {
      let dj: f64 = (-st.r[j]) if (st.active[j] as i32) == 0 else 0.0;
      st.d[j] = dj;
      gd += grad[j] * dj;
    }
    if (gd >= 0.0) {
      gd = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        let dj: f64 = (-grad[j]) if (st.active[j] as i32) == 0 else 0.0;
        st.d[j] = dj;
        gd += grad[j] * dj;
      }
    }
  }
  return gd;
}

export function fluidsLbfgsbPushHistory(
  st: FluidsLbfgsbState,
  xNew: f64*,
  gNew: f64*,
  xOld: f64*,
  gOld: f64*
): void {
  let n: i32 = st.n;
  let m: i32 = st.m;
  let slot: i32 = st.head;
  let off: i32 = slot * n;
  unsafe {
    let sy: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      let sj: f64 = xNew[j] - xOld[j];
      let yj: f64 = gNew[j] - gOld[j];
      st.sHist[off + j] = sj;
      st.yHist[off + j] = yj;
      sy += sj * yj;
    }
    if (sy > 1.0e-12) {
      st.rho[slot] = 1.0 / sy;
      st.head = (slot + 1) % m;
      if (st.histLen < m) st.histLen += 1;
    }
  }
  st.iter += 1;
}

// ============================================================================
// Hydraulic Fracturing Unit & Friction Functions
// ============================================================================

export function calculateSlurryDensity(
  proppantConcKgPerM3: f64,
  baseDensity: f64,
  proppantDensity: f64
): f64 {
  let cleanRho: f64 = max(800.0, baseDensity);
  if (proppantConcKgPerM3 <= 0.0) return cleanRho;
  let grainRho: f64 = max(1200.0, proppantDensity);
  let volumeExpansion: f64 = 1.0 + proppantConcKgPerM3 / grainRho;
  return (cleanRho + proppantConcKgPerM3) / volumeExpansion;
}

export function ppaToKgPerM3(ppa: f64): f64 {
  return ppa * 119.826427;
}

export function bpmToM3PerSec(bpm: f64): f64 {
  return bpm * 0.00264978825;
}

export function psiToPascals(psi: f64): f64 {
  return psi * 6894.757293;
}

export function pascalsToPsi(pa: f64): f64 {
  return pa / 6894.757293;
}

export function calculatePowerLawFanningFriction(reGen: f64, n: f64, roughness: f64): f64 {
  if (reGen <= 1.0e-4) return 0.04;
  if (reGen < 2100.0) return 16.0 / max(1.0, reGen);
  let nClamped: f64 = max(0.3, min(1.0, n));
  let fSmooth: f64 = 0.0791 / (pow(nClamped, 0.675) * pow(reGen, 0.25));
  if (roughness > 1.0e-5) {
    let denom: f64 = -4.0 * log10(roughness / 3.7);
    let fRough: f64 = 1.0 / (denom * denom);
    return max(fSmooth, fRough);
  }
  return max(0.0015, fSmooth);
}

// ============================================================================
// Wellbore Slurry Hydraulics
// ============================================================================

export struct WellboreHydraulicsState {
  slurryDensity: f64;
  hydrostaticPa: f64;
  frictionLossPa: f64;
  bhtpPa: f64;
  effectiveDra: f64;
}

export class SlurryHydraulics {
  numStations: i32;
  stationMd: f64*;
  stationTvd: f64*;
  stationId: f64*;
  stationRoughness: f64*;
  totalMd: f64;
  totalTvd: f64;
  baseDensity: f64;
  proppantDensity: f64;
  flowBehaviorN: f64;
  consistencyK: f64;
  maxDra: f64;
  draDegradationPerM: f64;
  tmpDra1: f64*;
}

export function slurryHydraulicsNew(numStations: i32, totalMd: f64, totalTvd: f64): SlurryHydraulics {
  let ns: i32 = numStations if numStations > 0 else 0;
  let nsF: usize = (ns as usize) * 8usize;
  unsafe {
    let h: SlurryHydraulics = alloc(sizeof(SlurryHydraulics)) as SlurryHydraulics;
    h.numStations = ns;
    h.stationMd = (alloc(nsF) as f64*) if ns > 0 else (0 as f64*);
    h.stationTvd = (alloc(nsF) as f64*) if ns > 0 else (0 as f64*);
    h.stationId = (alloc(nsF) as f64*) if ns > 0 else (0 as f64*);
    h.stationRoughness = (alloc(nsF) as f64*) if ns > 0 else (0 as f64*);
    h.totalMd = totalMd;
    h.totalTvd = totalTvd;
    h.baseDensity = 1000.0;
    h.proppantDensity = 2650.0;
    h.flowBehaviorN = 0.75;
    h.consistencyK = 0.015;
    h.maxDra = 0.7;
    h.draDegradationPerM = 1.5e-5;
    h.tmpDra1 = alloc(8usize) as f64*;
    return h;
  }
}

export function slurrySetStation(
  h: SlurryHydraulics,
  idx: i32,
  md: f64,
  tvd: f64,
  innerDiam: f64,
  roughness: f64
): void {
  if (idx < 0 || idx >= h.numStations) return;
  unsafe {
    h.stationMd[idx] = md;
    h.stationTvd[idx] = tvd;
    h.stationId[idx] = innerDiam;
    h.stationRoughness[idx] = roughness;
  }
}

export function slurryHydrostaticKernel(
  h: SlurryHydraulics,
  avgSlurryDensity: f64,
  targetMdIn: f64
): f64 {
  let targetMd: f64 = targetMdIn if targetMdIn > 0.0 else h.totalMd;
  let ns: i32 = h.numStations;
  if (ns <= 0) {
    return avgSlurryDensity * GRAVITY_MPS2 * h.totalTvd;
  }
  let totalHydro: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < ns; i += 1) {
      let currMd: f64 = h.stationMd[i];
      let currTvd: f64 = h.stationTvd[i];
      if (i == 0) {
        let segTvd: f64 = min(currTvd, h.totalTvd);
        totalHydro += avgSlurryDensity * GRAVITY_MPS2 * max(0.0, segTvd);
      } else {
        let prevMd: f64 = h.stationMd[i - 1];
        let prevTvd: f64 = h.stationTvd[i - 1];
        if (prevMd >= targetMd) break;
        let effMd: f64 = min(currMd, targetMd);
        let frac: f64 = (effMd - prevMd) / max(1.0e-4, currMd - prevMd);
        let deltaTvd: f64 = frac * (currTvd - prevTvd);
        totalHydro += avgSlurryDensity * GRAVITY_MPS2 * max(0.0, deltaTvd);
      }
      if (currMd >= targetMd) break;
    }
  }
  return totalHydro;
}

export function slurryPipeFrictionKernel(
  h: SlurryHydraulics,
  slurryRateM3PerSec: f64,
  slurryDensity: f64,
  targetMdIn: f64,
  outEffectiveDra: f64*
): f64 {
  let q: f64 = abs(slurryRateM3PerSec);
  if (q < 1.0e-6) {
    unsafe {
      if ((outEffectiveDra as usize) != 0) outEffectiveDra[0] = 0.0;
    }
    return 0.0;
  }
  let targetMd: f64 = targetMdIn if targetMdIn > 0.0 else h.totalMd;
  let n: f64 = h.flowBehaviorN;
  let k: f64 = h.consistencyK;
  let maxDra: f64 = h.maxDra;
  let draDeg: f64 = h.draDegradationPerM;
  let metznerFactor: f64 = pow((3.0 * n + 1.0) / (4.0 * n), n) * pow(8.0, n - 1.0);

  let ns: i32 = h.numStations;
  if (ns <= 0) {
    let d: f64 = 0.1214;
    let area: f64 = (PI * 0.25) * d * d;
    let v: f64 = q / area;
    let reGen: f64 = (pow(d, n) * pow(v, 2.0 - n) * slurryDensity) / (k * metznerFactor);
    let fFan: f64 = calculatePowerLawFanningFriction(reGen, n, 4.5e-5 / d);
    let draEff: f64 = maxDra * exp(-draDeg * (targetMd * 0.5));
    let fEff: f64 = fFan * (1.0 - draEff);
    unsafe {
      if ((outEffectiveDra as usize) != 0) outEffectiveDra[0] = draEff;
    }
    return 2.0 * fEff * (targetMd / d) * slurryDensity * v * v;
  }

  let totalLen: f64 = 0.0;
  let totalFric: f64 = 0.0;
  let weightedDra: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < ns; i += 1) {
      let prevMd: f64 = 0.0 if i == 0 else h.stationMd[i - 1];
      if (prevMd >= targetMd) break;
      let segEndMd: f64 = min(h.stationMd[i], targetMd);
      let segLen: f64 = max(0.0, segEndMd - prevMd);
      if (segLen <= 0.0) continue;
      let d: f64 = h.stationId[i];
      let area: f64 = (PI * 0.25) * d * d;
      let v: f64 = q / area;
      let reGen: f64 = (pow(d, n) * pow(v, 2.0 - n) * slurryDensity) / (k * metznerFactor);
      let relRough: f64 = (h.stationRoughness[i] if h.stationRoughness[i] > 0.0 else 4.5e-5) / d;
      let fFan: f64 = calculatePowerLawFanningFriction(reGen, n, relRough);
      let segMid: f64 = prevMd + segLen * 0.5;
      let draEff: f64 = maxDra * exp(-draDeg * segMid);
      let fEff: f64 = fFan * (1.0 - draEff);
      totalFric += 2.0 * fEff * (segLen / d) * slurryDensity * v * v;
      totalLen += segLen;
      weightedDra += draEff * segLen;
    }
    if ((outEffectiveDra as usize) != 0) {
      outEffectiveDra[0] = (weightedDra / totalLen) if totalLen > 0.0 else maxDra;
    }
  }
  return totalFric;
}

export function slurrySolveWellbore(
  h: SlurryHydraulics,
  surfacePressurePa: f64,
  slurryRateM3PerSec: f64,
  proppantConcKgPerM3: f64,
  targetMd: f64
): WellboreHydraulicsState {
  let md: f64 = targetMd if targetMd > 0.0 else h.totalMd;
  let slurryRho: f64 = calculateSlurryDensity(proppantConcKgPerM3, h.baseDensity, h.proppantDensity);
  let pHyd: f64 = slurryHydrostaticKernel(h, slurryRho, md);
  let draEff: f64 = 0.0;
  let pFric: f64 = 0.0;
  unsafe {
    h.tmpDra1[0] = 0.0;
    pFric = slurryPipeFrictionKernel(h, slurryRateM3PerSec, slurryRho, md, h.tmpDra1);
    draEff = h.tmpDra1[0];
  }
  let bhtp: f64 = surfacePressurePa + pHyd - pFric;
  return WellboreHydraulicsState {
    slurryDensity: slurryRho,
    hydrostaticPa: pHyd,
    frictionLossPa: pFric,
    bhtpPa: bhtp,
    effectiveDra: draEff,
  };
}

// ============================================================================
// Perforation Friction & Erosion Model
// ============================================================================

export struct PerfFrictionResult {
  pressureDropPa: f64;
  velocityMps: f64;
}

export function calculatePerforationFriction(
  rateM3PerSec: f64,
  numPerfs: i32,
  diameterMeters: f64,
  cd: f64,
  slurryDensity: f64
): PerfFrictionResult {
  let q: f64 = abs(rateM3PerSec);
  let n: f64 = (numPerfs if numPerfs > 1 else 1) as f64;
  let d: f64 = max(0.002, diameterMeters);
  let c: f64 = max(0.3, min(1.0, cd));
  let totalArea: f64 = n * (PI * 0.25) * d * d;
  let v: f64 = q / totalArea;
  return PerfFrictionResult {
    pressureDropPa: (slurryDensity / (2.0 * c * c)) * (v * v),
    velocityMps: v,
  };
}

export class PerforationErosionModel {
  numClusters: i32;
  shotCounts: i32*;
  measuredDepth: f64*;
  initDiam: f64*;
  currDiam: f64*;
  initCd: f64*;
  currCd: f64*;
  maxCd: f64*;
  cdBeta: f64*;
  kErosion: f64*;
  cumProppantKg: f64*;
  allocRate: f64*;
  rateSharePct: f64*;
  perfVel: f64*;
  perfDp: f64*;
  active: u8*;
  timeSeconds: f64;
  clusterEfficiencyPct: f64;
  avgPerfFrictionPa: f64;
  totalProppantPumpedKg: f64;
}

export function perforationErosionNew(numClusters: i32): PerforationErosionModel {
  let m: i32 = numClusters if numClusters > 0 else 1;
  let mF: usize = (m as usize) * 8usize;
  let mI: usize = (m as usize) * 4usize;
  unsafe {
    let p: PerforationErosionModel = alloc(sizeof(PerforationErosionModel)) as PerforationErosionModel;
    p.numClusters = m;
    p.shotCounts = alloc(mI) as i32*;
    p.measuredDepth = alloc(mF) as f64*;
    p.initDiam = alloc(mF) as f64*;
    p.currDiam = alloc(mF) as f64*;
    p.initCd = alloc(mF) as f64*;
    p.currCd = alloc(mF) as f64*;
    p.maxCd = alloc(mF) as f64*;
    p.cdBeta = alloc(mF) as f64*;
    p.kErosion = alloc(mF) as f64*;
    p.cumProppantKg = alloc(mF) as f64*;
    p.allocRate = alloc(mF) as f64*;
    p.rateSharePct = alloc(mF) as f64*;
    p.perfVel = alloc(mF) as f64*;
    p.perfDp = alloc(mF) as f64*;
    p.active = alloc(m as usize) as u8*;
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
      p.active[i] = 1 as u8;
    }
    return p;
  }
}

export function perfInitCluster(
  p: PerforationErosionModel,
  clusterIdx: i32,
  shotCount: i32,
  measuredDepth: f64,
  initialDiamM: f64,
  initialCd: f64
): void {
  if (clusterIdx < 0 || clusterIdx >= p.numClusters) return;
  unsafe {
    p.shotCounts[clusterIdx] = shotCount if shotCount > 1 else 1;
    p.measuredDepth[clusterIdx] = measuredDepth;
    p.initDiam[clusterIdx] = initialDiamM;
    p.currDiam[clusterIdx] = initialDiamM;
    p.initCd[clusterIdx] = initialCd;
    p.currCd[clusterIdx] = initialCd;
  }
}

export function perfSolveFlowSplitKernel(
  p: PerforationErosionModel,
  totalSlurryRate: f64,
  slurryDensity: f64,
  bhtpPa: f64,
  kCond: f64*,
  interLoss: f64*,
  qTmp: f64*
): f64 {
  let m: i32 = p.numClusters;
  let qTotal: f64 = max(0.0, totalSlurryRate);
  unsafe {
    if (m <= 0 || qTotal < 1.0e-6) {
      for (let i: i32 = 0; i < m; i += 1) {
        p.allocRate[i] = 0.0;
        p.rateSharePct[i] = 0.0;
        p.perfVel[i] = 0.0;
        p.perfDp[i] = 0.0;
        p.active[i] = 0 as u8;
      }
      p.clusterEfficiencyPct = 0.0;
      p.avgPerfFrictionPa = 0.0;
      return bhtpPa;
    }

    let heelMd: f64 = p.measuredDepth[0];
    let pi2: f64 = PI * PI;
    for (let i: i32 = 0; i < m; i += 1) {
      let n: f64 = (p.shotCounts[i] if p.shotCounts[i] > 1 else 1) as f64;
      let d: f64 = max(0.002, p.currDiam[i]);
      let cd: f64 = max(0.3, p.currCd[i]);
      let d4: f64 = d * d * d * d;
      kCond[i] = (8.0 * slurryDensity) / (pi2 * cd * cd * n * n * d4);
      interLoss[i] = abs(p.measuredDepth[i] - heelMd) * 15.0;
    }

    let pMin: f64 = bhtpPa - 1.0e8;
    let pMax: f64 = bhtpPa;
    let pMid: f64 = bhtpPa;
    for (let iter: i32 = 0; iter < 28; iter += 1) {
      pMid = 0.5 * (pMin + pMax);
      let qSum: f64 = 0.0;
      for (let i: i32 = 0; i < m; i += 1) {
        let pAvail: f64 = max(0.0, bhtpPa - interLoss[i] - pMid);
        let qi: f64 = sqrt(pAvail / kCond[i]);
        qTmp[i] = qi;
        qSum += qi;
      }
      if (qSum > qTotal) {
        pMin = pMid;
      } else {
        pMax = pMid;
      }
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
      p.rateSharePct[i] = ((qi / qTotal) * 100.0) if qTotal > 1.0e-9 else 0.0;
      let pf: PerfFrictionResult = calculatePerforationFriction(qi, p.shotCounts[i], p.currDiam[i], p.currCd[i], slurryDensity);
      p.perfVel[i] = pf.velocityMps;
      p.perfDp[i] = pf.pressureDropPa;
      dpSum += pf.pressureDropPa;
      if (qi > activeThreshold) {
        p.active[i] = 1 as u8;
        activeCnt += 1;
      } else {
        p.active[i] = 0 as u8;
      }
    }
    p.clusterEfficiencyPct = ((activeCnt as f64) / (m as f64)) * 100.0;
    p.avgPerfFrictionPa = dpSum / (m as f64);
    return pMid;
  }
}

@alloc(ManualScratch)
export function perfSolveFlowSplit(
  p: PerforationErosionModel,
  totalSlurryRate: f64,
  slurryDensity: f64,
  bhtpPa: f64
): f64 {
  let m: i32 = p.numClusters;
  let saved: usize = scratchMark();
  let pFrac: f64 = 0.0;
  unsafe {
    let mf: usize = (m as usize) * 8usize;
    let kCond: f64* = scratchAlloc(mf) as f64*;
    let lossPa: f64* = scratchAlloc(mf) as f64*;
    let qTmp: f64* = scratchAlloc(mf) as f64*;
    pFrac = perfSolveFlowSplitKernel(p, totalSlurryRate, slurryDensity, bhtpPa, kCond, lossPa, qTmp);
  }
  scratchReset(saved);
  return pFrac;
}

export function perfStepErosionKernel(
  p: PerforationErosionModel,
  proppantConcKgPerM3: f64,
  slurryDensity: f64,
  dtSeconds: f64
): void {
  if (dtSeconds <= 0.0) return;
  let cProp: f64 = max(0.0, proppantConcKgPerM3);
  let dpSum: f64 = 0.0;
  let totalProp: f64 = 0.0;
  let m: i32 = p.numClusters;
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      let q: f64 = p.allocRate[i];
      if (q > 1.0e-7) {
        let propRate: f64 = cProp * q;
        let newCum: f64 = p.cumProppantKg[i] + propRate * dtSeconds;
        p.cumProppantKg[i] = newCum;
        let cd0: f64 = p.initCd[i];
        let cdMax: f64 = p.maxCd[i];
        let newCd: f64 = min(cdMax, cd0 + (cdMax - cd0) * (1.0 - exp(-p.cdBeta[i] * newCum)));
        p.currCd[i] = newCd;
        let v: f64 = p.perfVel[i];
        let kin: f64 = 0.5 * slurryDensity * v * v;
        let shots: f64 = (p.shotCounts[i] if p.shotCounts[i] > 1 else 1) as f64;
        let dDdt: f64 = p.kErosion[i] * kin * (propRate / shots);
        let maxD: f64 = p.initDiam[i] * 3.0;
        let newD: f64 = min(maxD, p.currDiam[i] + dDdt * dtSeconds);
        p.currDiam[i] = newD;
        let pf: PerfFrictionResult = calculatePerforationFriction(q, p.shotCounts[i], newD, newCd, slurryDensity);
        p.perfDp[i] = pf.pressureDropPa;
        p.perfVel[i] = pf.velocityMps;
      }
      dpSum += p.perfDp[i];
      totalProp += p.cumProppantKg[i];
    }
  }
  p.timeSeconds += dtSeconds;
  p.avgPerfFrictionPa = dpSum / (m as f64);
  p.totalProppantPumpedKg = totalProp;
}

// ============================================================================
// Fracture Compliance & Carter Leakoff Model
// ============================================================================

export function calculateNetPressure(
  bhtp: f64,
  closureStress: f64,
  perfFriction: f64,
  tortuosityPressure: f64
): f64 {
  return max(0.0, bhtp - closureStress - perfFriction - tortuosityPressure);
}

export function theoreticalPknCompliance(
  halfLengthMeters: f64,
  heightMeters: f64,
  youngsModulusPa: f64,
  poissonsRatio: f64
): f64 {
  let l: f64 = max(1.0, halfLengthMeters);
  let h: f64 = max(5.0, heightMeters);
  let e: f64 = max(1.0e8, youngsModulusPa);
  let nu: f64 = max(0.1, min(0.45, poissonsRatio));
  return (PI * (1.0 - nu) * h * h * l) / (2.0 * e);
}

export function calculateCarterLeakoffRate(
  carterCoeff: f64,
  fractureAreaM2: f64,
  elapsedTimeSeconds: f64
): f64 {
  let t: f64 = max(1.0, elapsedTimeSeconds);
  let area: f64 = max(1.0, fractureAreaM2);
  let cl: f64 = max(1.0e-6, carterCoeff);
  return (2.0 * cl * area) / sqrt(t);
}

export class FracComplianceModel {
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
}

export function fracComplianceNew(
  closureStressPa: f64,
  initialBhtpPa: f64,
  initialRateM3PerSec: f64,
  fractureHeightM: f64
): FracComplianceModel {
  let hf: f64 = fractureHeightM if fractureHeightM > 1.0 else 35.0;
  let kTort: f64 = 2.0e7;
  let dpTort: f64 = kTort * initialRateM3PerSec * initialRateM3PerSec;
  unsafe {
    let f: FracComplianceModel = alloc(sizeof(FracComplianceModel)) as FracComplianceModel;
    f.timeSeconds = 0.0;
    f.netPressurePa = max(1.0e4, initialBhtpPa - closureStressPa - dpTort);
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
}

export function fracComplianceStepKernel(
  f: FracComplianceModel,
  bhtpPa: f64,
  totalSlurryRate: f64,
  avgPerfFrictionPa: f64,
  dtSeconds: f64
): void {
  let dt: f64 = max(1.0e-4, dtSeconds);
  let dpTort: f64 = f.tortuosityCoeff * totalSlurryRate * totalSlurryRate;
  let currPnet: f64 = calculateNetPressure(bhtpPa, f.closureStressPa, avgPerfFrictionPa, dpTort);
  let approxWidth: f64 = 0.003;
  let halfLen: f64 = f.fractureVolumeM3 / max(1.0, 2.0 * f.fractureHeightMeters * approxWidth);
  let area: f64 = max(10.0, 4.0 * halfLen * f.fractureHeightMeters);
  let qLeak: f64 = calculateCarterLeakoffRate(f.carterLeakoffCoeff, area, f.timeSeconds + dt);
  let netFlow: f64 = max(0.0, totalSlurryRate - qLeak);
  let newVol: f64 = max(0.01, f.fractureVolumeM3 + netFlow * dt);
  let dPnetDt: f64 = (currPnet - f.netPressurePa) / dt;
  let instComp: f64 = f.complianceM3PerPa;
  if (abs(dPnetDt) > 10.0) {
    instComp = max(1.0e-8, min(1.0e-2, netFlow / dPnetDt));
  } else if (currPnet > 1.0e4) {
    instComp = newVol / currPnet;
  }
  let smoothed: f64 = 0.85 * f.complianceM3PerPa + 0.15 * instComp;
  f.timeSeconds += dt;
  f.netPressurePa = currPnet;
  f.complianceM3PerPa = max(1.0e-8, smoothed);
  f.fractureVolumeM3 = newVol;
  f.leakoffRateM3PerSec = qLeak;
  f.tortuosityPa = dpTort;
}

// ============================================================================
// Screenout Detector (Nolte-Smith + Local CUSUM)
// ============================================================================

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

export class ScreenoutDetector {
  maopPa: f64;
  warningRatio: f64;
  emergencyRatio: f64;
  windowSec: f64;
  cap: i32;
  len: i32;
  timeHist: f64*;
  pNetHist: f64*;
  pSurfHist: f64*;
  cusum: FluidsDriftDetector;
  tmpBuf4: f64*;
  tmpTrig1: i32*;
}

export function screenoutDetectorNew(
  maopPa: f64,
  smoothingWindowSec: f64,
  maxHistory: i32
): ScreenoutDetector {
  let cap: i32 = maxHistory if maxHistory > 8 else 256;
  let capF: usize = (cap as usize) * 8usize;
  unsafe {
    let sd: ScreenoutDetector = alloc(sizeof(ScreenoutDetector)) as ScreenoutDetector;
    sd.maopPa = maopPa if maopPa > 0.0 else 7.0e7;
    sd.warningRatio = 0.9;
    sd.emergencyRatio = 0.96;
    sd.windowSec = smoothingWindowSec if smoothingWindowSec > 0.0 else 20.0;
    sd.cap = cap;
    sd.len = 0;
    sd.timeHist = alloc(capF) as f64*;
    sd.pNetHist = alloc(capF) as f64*;
    sd.pSurfHist = alloc(capF) as f64*;
    sd.tmpBuf4 = alloc(32usize) as f64*;
    sd.tmpTrig1 = alloc(4usize) as i32*;
    let dd: FluidsDriftDetector = fluidsDriftDetectorNew(1, 5.0e3, 4.0);
    dd.expectedMean[0] = 0.0;
    dd.expectedStd[0] = 5.0e3;
    dd.minShift[0] = 1.0e4;
    dd.threshold[0] = 4.0;
    sd.cusum = dd;
    return sd;
  }
}

export function screenoutDetectorReset(sd: ScreenoutDetector): void {
  sd.len = 0;
  fluidsDriftReset(sd.cusum);
}

export function screenoutWindowKernel(
  sd: ScreenoutDetector,
  timeSeconds: f64,
  netPressurePa: f64,
  surfPressurePa: f64,
  outDPnetDt: f64*,
  outDPsurfDt: f64*,
  outSlope: f64*
): bool {
  unsafe {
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
    sd.pNetHist[idx] = max(1.0e3, netPressurePa);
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
    let effTime: f64 = max(30.0, timeSeconds);
    let avgPnet: f64 = sumPn / nf;
    let slope: f64 = (effTime / max(1.0e4, avgPnet)) * dPnetDt;
    outDPnetDt[0] = dPnetDt;
    outDPsurfDt[0] = dPsurfDt;
    outSlope[0] = slope;
    return true;
  }
}

export function screenoutEvaluate(
  sd: ScreenoutDetector,
  timeSeconds: f64,
  netPressurePa: f64,
  surfPressurePa: f64
): ScreenoutDiagnostic {
  let dPnet: f64 = 0.0;
  let dPsurf: f64 = 0.0;
  let slope: f64 = 0.0;
  let driftHit: bool = false;
  unsafe {
    let dOut: f64* = sd.tmpBuf4;
    let ready: bool = screenoutWindowKernel(
      sd, timeSeconds, netPressurePa, surfPressurePa,
      dOut,
      ((dOut as usize) + 8usize) as f64*,
      ((dOut as usize) + 16usize) as f64*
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

    dPnet = dOut[0];
    dPsurf = dOut[1];
    slope = dOut[2];
    dOut[3] = dPsurf;
    sd.tmpTrig1[0] = -1;
    let sev: FluidsDriftSeverity = fluidsCusumUpdate(sd.cusum, ((dOut as usize) + 24usize) as f64*, sd.tmpTrig1);
    driftHit = (sev as i32) != (FluidsDriftSeverity.None as i32);
  }

  let regime: NolteSmithRegime = NolteSmithRegime.ModeIStable;
  if (slope > 1.7) {
    regime = NolteSmithRegime.ModeIVNearWellboreScreenout;
  } else if (slope >= 0.75) {
    regime = NolteSmithRegime.ModeIIITipScreenout;
  } else if (slope >= 0.08) {
    regime = NolteSmithRegime.ModeIStable;
  } else {
    regime = NolteSmithRegime.ModeIIHeightGrowth;
  }

  let margin: f64 = sd.maopPa - surfPressurePa;
  let hasTts: bool = false;
  let tts: f64 = 0.0;
  if (dPsurf > 1.0e3 && margin > 0.0) {
    hasTts = true;
    tts = margin / dPsurf;
  }

  let isMode3: bool = (regime as i32) == (NolteSmithRegime.ModeIIITipScreenout as i32);
  let isMode4: bool = (regime as i32) == (NolteSmithRegime.ModeIVNearWellboreScreenout as i32);

  let alarm: ScreenoutAlarmLevel = ScreenoutAlarmLevel.Normal;
  if (surfPressurePa >= sd.maopPa * sd.emergencyRatio || (hasTts && tts < 60.0 && isMode4)) {
    alarm = ScreenoutAlarmLevel.EmergencyShutdown;
  } else if (
    surfPressurePa >= sd.maopPa * sd.warningRatio ||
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

// ============================================================================
// Moving Horizon Estimator (ComplianceMhe)
// ============================================================================

export struct ComplianceMheResult {
  converged: bool;
  iterations: i32;
  complianceM3PerPa: f64;
  closureStressPa: f64;
  tortuosityCoeff: f64;
  residualRmsPa: f64;
  cost: f64;
}

export class ComplianceMhe {
  priorClosureStressPa: f64;
  priorCompliance: f64;
  priorTortuosity: f64;
  carterCoeff: f64;
  fractureAreaM2: f64;
  regularizationLambda: f64;
  maxIterations: i32;
  tolerance: f64;
}

export function complianceMheNew(
  priorClosureStressPa: f64,
  priorCompliance: f64,
  priorTortuosity: f64
): ComplianceMhe {
  unsafe {
    let m: ComplianceMhe = alloc(sizeof(ComplianceMhe)) as ComplianceMhe;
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
}

export function complianceMheEvalCostKernel(
  numSamples: i32,
  timeSec: f64*,
  bhtpPa: f64*,
  slurryRateM3s: f64*,
  perfFrictionPa: f64*,
  carterCoeff: f64,
  fractureAreaM2: f64,
  regLambda: f64,
  priors3: f64*,
  x3: f64*
): f64 {
  unsafe {
    let cf: f64 = exp(x3[0]);
    let sigmaPa: f64 = x3[1] * 1.0e6;
    let tort: f64 = x3[2] * 1.0e6;
    let sumSqErr: f64 = 0.0;
    let netPressure: f64 = 1.0e5;
    for (let i: i32 = 0; i < numSamples; i += 1) {
      let dt: f64 = 1.0 if i == 0 else max(0.1, timeSec[i] - timeSec[i - 1]);
      let qIn: f64 = slurryRateM3s[i];
      let qLeak: f64 = calculateCarterLeakoffRate(carterCoeff, fractureAreaM2, timeSec[i]);
      let netFlow: f64 = max(0.0, qIn - qLeak);
      netPressure = max(1.0e4, netPressure + (netFlow / cf) * dt);
      let bhtpModel: f64 = sigmaPa + perfFrictionPa[i] + tort * qIn * qIn + netPressure;
      let err: f64 = (bhtpPa[i] - bhtpModel) / 1.0e6;
      sumSqErr += err * err;
    }
    let r0: f64 = x3[0] - priors3[0];
    let r1: f64 = x3[1] - priors3[1];
    let r2: f64 = x3[2] - priors3[2];
    return 0.5 * (sumSqErr / (numSamples as f64)) + regLambda * (r0 * r0 + r1 * r1 + r2 * r2);
  }
}

export function complianceMheCostGradKernel(
  numSamples: i32,
  timeSec: f64*,
  bhtpPa: f64*,
  slurryRateM3s: f64*,
  perfFrictionPa: f64*,
  carterCoeff: f64,
  fractureAreaM2: f64,
  regLambda: f64,
  priors3: f64*,
  x3: f64*,
  outGrad3: f64*
): f64 {
  let c0: f64 = complianceMheEvalCostKernel(
    numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
    carterCoeff, fractureAreaM2, regLambda, priors3, x3
  );
  let eps: f64 = 1.0e-5;
  unsafe {
    let saved0: f64 = x3[0];
    let saved1: f64 = x3[1];
    let saved2: f64 = x3[2];

    x3[0] = saved0 + eps;
    outGrad3[0] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
    x3[0] = saved0;

    x3[1] = saved1 + eps;
    outGrad3[1] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
    x3[1] = saved1;

    x3[2] = saved2 + eps;
    outGrad3[2] = (complianceMheEvalCostKernel(numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa, carterCoeff, fractureAreaM2, regLambda, priors3, x3) - c0) / eps;
    x3[2] = saved2;
  }
  return c0;
}

@alloc(ManualScratch)
export function complianceMheEstimate(
  m: ComplianceMhe,
  numSamples: i32,
  timeSec: f64*,
  bhtpPa: f64*,
  slurryRateM3s: f64*,
  perfFrictionPa: f64*
): ComplianceMheResult {
  if (numSamples < 3) {
    return ComplianceMheResult {
      converged: false,
      iterations: 0,
      complianceM3PerPa: m.priorCompliance,
      closureStressPa: m.priorClosureStressPa,
      tortuosityCoeff: m.priorTortuosity,
      residualRmsPa: 0.0,
      cost: 0.0,
    };
  }

  let converged: bool = false;
  let iters: i32 = 0;
  let finalCost: f64 = 0.0;
  let outCf: f64 = m.priorCompliance;
  let outSigma: f64 = m.priorClosureStressPa;
  let outTort: f64 = m.priorTortuosity;

  let saved: usize = scratchMark();
  unsafe {
    let lb: f64* = scratchAlloc(24usize) as f64*;
    let ub: f64* = scratchAlloc(24usize) as f64*;
    let x: f64* = scratchAlloc(24usize) as f64*;
    let xOld: f64* = scratchAlloc(24usize) as f64*;
    let xTry: f64* = scratchAlloc(24usize) as f64*;
    let grad: f64* = scratchAlloc(24usize) as f64*;
    let gOld: f64* = scratchAlloc(24usize) as f64*;
    let gTmp: f64* = scratchAlloc(24usize) as f64*;
    let priors: f64* = scratchAlloc(24usize) as f64*;

    lb[0] = -18.42; lb[1] = 10.0; lb[2] = 0.0;
    ub[0] = -2.3;   ub[1] = 150.0; ub[2] = 200.0;

    priors[0] = log(max(1.0e-9, m.priorCompliance));
    priors[1] = m.priorClosureStressPa / 1.0e6;
    priors[2] = m.priorTortuosity / 1.0e6;
    for (let p: i32 = 0; p < 3; p += 1) {
      x[p] = max(lb[p], min(ub[p], priors[p]));
    }

    let opt: FluidsLbfgsbState = fluidsLbfgsbNew(3, 5, lb, ub);
    finalCost = complianceMheCostGradKernel(
      numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
      m.carterCoeff, m.fractureAreaM2, m.regularizationLambda,
      priors, x, grad
    );

    for (let it: i32 = 0; it < m.maxIterations; it += 1) {
      iters = it + 1;
      let pg: f64 = fluidsLbfgsbProjGrad(opt, x, grad);
      if (pg <= m.tolerance) {
        converged = true;
        break;
      }
      let gd: f64 = fluidsLbfgsbTwoLoop(opt, x, grad);
      if (gd >= 0.0) break;

      for (let p: i32 = 0; p < 3; p += 1) {
        xOld[p] = x[p];
        gOld[p] = grad[p];
      }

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
          m.carterCoeff, m.fractureAreaM2, m.regularizationLambda,
          priors, xTry, gTmp
        );
        if (cTry <= finalCost + 1.0e-4 * alpha * gd || alpha <= 1.0e-4) {
          for (let p: i32 = 0; p < 3; p += 1) {
            x[p] = xTry[p];
            grad[p] = gTmp[p];
          }
          finalCost = cTry;
          accepted = true;
          break;
        }
        alpha *= 0.5;
      }
      if (!accepted) break;
      fluidsLbfgsbPushHistory(opt, x, grad, xOld, gOld);
    }

    outCf = exp(x[0]);
    outSigma = x[1] * 1.0e6;
    outTort = x[2] * 1.0e6;
  }
  scratchReset(saved);

  return ComplianceMheResult {
    converged: converged,
    iterations: iters,
    complianceM3PerPa: outCf,
    closureStressPa: outSigma,
    tortuosityCoeff: outTort,
    residualRmsPa: sqrt(2.0 * max(0.0, finalCost)) * 1.0e6,
    cost: finalCost,
  };
}
