// SPDX-License-Identifier: AGPL-3.0-or-later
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

import { ScratchPool } from "../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { floorF64 } from "../math/ad-dual-unboxed";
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
} from "../math/elementary";
import { eulerHllcFlux3D, eulerRusanovFlux3D, FluxKind } from "./fem-cfd";
import { LbfgsbState } from "./global-optim";
import { LbmCellKind, TetMeshSoA } from "./meshing-fea-cfd";
import { DriftDetector, DriftSeverity } from "./uq-twin";

// ============================================================================
// Type-Safe IDs & Domain Enums
// ============================================================================

export newtype ClusterId = i32;
export newtype SectorId = i32;
export newtype PatchId = i32;
export newtype FvmCellId = i32;
export newtype FvmFaceId = i32;

export enum NolteSmithRegime {
  ModeIStable = 0,
  ModeIIHeightGrowth = 1,
  ModeIIITipScreenout = 2,
  ModeIVNearWellboreScreenout = 3
}

export enum ScreenoutAlarmLevel {
  Normal = 0,
  Watch = 1,
  Warning = 2,
  EmergencyShutdown = 3
}

export enum PropagationMechanism {
  Los = 0,
  Reflected = 1,
  Diffracted = 2,
  DeepShadow = 3
}

export enum PatchKind {
  Inlet = 0,
  Outlet = 1,
  WallYMin = 2,
  WallYMax = 3,
  WallZMin = 4,
  WallZMax = 5,
  FixedSupport = 6,
  LoadSurface = 7,
  WallBody = 8
}

export enum PatchMode {
  Fea = 0,
  Cfd = 1
}

export enum UnstructuredBcKind {
  Farfield = 0,
  SlipWall = 1,
  Inlet = 2,
  Outlet = 3,
  NoSlipWall = 4
}

export enum LbmTurbulenceKind {
  Laminar = 0,
  SmagorinskyLes = 1
}

const FVM_MIN_DENSITY: f64 = 1.0e-8;
const FVM_MIN_PRESSURE: f64 = 1.0e-6;
const SPEED_OF_LIGHT_MPS: f64 = 299792458.0;
const GRAVITY_MPS2: f64 = 9.80665;

// ============================================================================
// Internal Zero-GC ASCII Byte Parsing Helpers
// ============================================================================

@no_gc
function asciiLower(b: i32): i32 {
  return (b >= 65 && b <= 90) ? (b + 32) : b;
}

@no_gc
function asciiUpper(b: i32): i32 {
  return (b >= 97 && b <= 122) ? (b - 32) : b;
}

@no_gc
function isWs(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

@no_gc
function isDigit(b: i32): bool {
  return b >= 48 && b <= 57;
}

@no_gc
function trimSpanStart(buf: ptr<u8>, start: i32, end: i32): i32 {
  let i: i32 = start;
  while (i < end && isWs(buf[i] as i32)) i += 1;
  return i;
}

@no_gc
function trimSpanEnd(buf: ptr<u8>, start: i32, end: i32): i32 {
  let e: i32 = end;
  while (e > start && isWs(buf[e - 1] as i32)) e -= 1;
  return e;
}

@no_gc
function spanEqUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  let s: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, s, end);
  if (e - s != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (asciiUpper(buf[s + i] as i32) != asciiUpper(lit[i] as i32)) return false;
  }
  return true;
}

@no_gc
function spanStartsWithUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  let s: i32 = trimSpanStart(buf, start, end);
  if (end - s < litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (asciiUpper(buf[s + i] as i32) != asciiUpper(lit[i] as i32)) return false;
  }
  return true;
}

@no_gc
function spanContainsUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  if (litLen <= 0) return true;
  if (end - start < litLen) return false;
  let lim: i32 = end - litLen;
  for (let i: i32 = start; i <= lim; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < litLen; j += 1) {
      if (asciiUpper(buf[i + j] as i32) != asciiUpper(lit[j] as i32)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

struct ParsedI32 {
  val: i32;
  ok: bool;
}

struct ParsedF64 {
  val: f64;
  ok: bool;
}

@no_gc
function parseI32Bytes(buf: ptr<u8>, start: i32, end: i32): ParsedI32 {
  let i: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, i, end);
  if (i >= e) return ParsedI32 { val: 0, ok: false };
  let neg: bool = false;
  let ch0: i32 = buf[i] as i32;
  if (ch0 == 45) { neg = true; i += 1; }
  else if (ch0 == 43) { i += 1; }
  if (i >= e || !isDigit(buf[i] as i32)) return ParsedI32 { val: 0, ok: false };
  let acc: i32 = 0;
  while (i < e && isDigit(buf[i] as i32)) {
    acc = acc * 10 + ((buf[i] as i32) - 48);
    i += 1;
  }
  return ParsedI32 { val: neg ? -acc : acc, ok: true };
}

@no_gc
function parseF64Bytes(buf: ptr<u8>, start: i32, end: i32): ParsedF64 {
  let i: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, i, end);
  if (i >= e) return ParsedF64 { val: 0.0, ok: false };
  let neg: bool = false;
  let ch0: i32 = buf[i] as i32;
  if (ch0 == 45) { neg = true; i += 1; }
  else if (ch0 == 43) { i += 1; }

  let hasDigit: bool = false;
  let val: f64 = 0.0;
  while (i < e && isDigit(buf[i] as i32)) {
    hasDigit = true;
    val = val * 10.0 + (((buf[i] as i32) - 48) as f64);
    i += 1;
  }
  if (i < e && (buf[i] as i32) == 46) {
    i += 1;
    let scale: f64 = 0.1;
    while (i < e && isDigit(buf[i] as i32)) {
      hasDigit = true;
      val += (((buf[i] as i32) - 48) as f64) * scale;
      scale *= 0.1;
      i += 1;
    }
  }
  if (!hasDigit) return ParsedF64 { val: 0.0, ok: false };
  if (i < e && ((buf[i] as i32) == 101 || (buf[i] as i32) == 69)) {
    i += 1;
    let expNeg: bool = false;
    if (i < e && (buf[i] as i32) == 45) { expNeg = true; i += 1; }
    else if (i < e && (buf[i] as i32) == 43) { i += 1; }
    let expVal: i32 = 0;
    while (i < e && isDigit(buf[i] as i32)) {
      expVal = expVal * 10 + ((buf[i] as i32) - 48);
      i += 1;
    }
    if (expVal > 308) expVal = 308;
    let p10: f64 = 1.0;
    for (let k: i32 = 0; k < expVal; k += 1) p10 *= 10.0;
    val = expNeg ? (val / p10) : (val * p10);
  }
  return ParsedF64 { val: neg ? -val : val, ok: true };
}

// ============================================================================
// 1. Hydraulic Fracturing Digital Twin
// ============================================================================

@no_gc
export fn calculateSlurryDensity(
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
export fn ppaToKgPerM3(ppa: f64): f64 {
  return ppa * 119.826427;
}

@no_gc
export fn bpmToM3PerSec(bpm: f64): f64 {
  return bpm * 0.00264978825;
}

@no_gc
export fn psiToPascals(psi: f64): f64 {
  return psi * 6894.757293;
}

@no_gc
export fn pascalsToPsi(pa: f64): f64 {
  return pa / 6894.757293;
}

@no_gc
export fn calculatePowerLawFanningFriction(reGen: f64, n: f64, roughness: f64): f64 {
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

  fn create(pool: ptr<ScratchPool>, numStations: i32, totalMd: f64, totalTvd: f64): ptr<SlurryHydraulics> {
    let h: ptr<SlurryHydraulics> = pool.allocBytes(sizeof(SlurryHydraulics) as i32) as ptr<SlurryHydraulics>;
    let ns: i32 = numStations > 0 ? numStations : 0;
    h.numStations = ns;
    h.stationMd = ns > 0 ? pool.allocF64(ns) : (0 as ptr<f64>);
    h.stationTvd = ns > 0 ? pool.allocF64(ns) : (0 as ptr<f64>);
    h.stationId = ns > 0 ? pool.allocF64(ns) : (0 as ptr<f64>);
    h.stationRoughness = ns > 0 ? pool.allocF64(ns) : (0 as ptr<f64>);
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

  fn setStation(self: ptr<SlurryHydraulics>, idx: i32, md: f64, tvd: f64, innerDiam: f64, roughness: f64): void {
    if (idx < 0 || idx >= self.numStations) return;
    self.stationMd[idx] = md;
    self.stationTvd[idx] = tvd;
    self.stationId[idx] = innerDiam;
    self.stationRoughness[idx] = roughness;
  }

  fn integrateHydrostatic(self: ptr<SlurryHydraulics>, avgSlurryDensity: f64, targetMd: f64): f64 {
    return slurryHydrostaticKernel(self, avgSlurryDensity, targetMd);
  }

  fn computePipeFriction(
    self: ptr<SlurryHydraulics>,
    slurryRateM3PerSec: f64,
    slurryDensity: f64,
    targetMd: f64,
    outEffectiveDra: ptr<f64>
  ): f64 {
    return slurryPipeFrictionKernel(self, slurryRateM3PerSec, slurryDensity, targetMd, outEffectiveDra);
  }

  fn solveWellbore(
    self: ptr<SlurryHydraulics>,
    surfacePressurePa: f64,
    slurryRateM3PerSec: f64,
    proppantConcKgPerM3: f64,
    targetMd: f64
  ): WellboreHydraulicsState {
    let md: f64 = targetMd > 0.0 ? targetMd : self.totalMd;
    let slurryRho: f64 = calculateSlurryDensity(proppantConcKgPerM3, self.baseDensity, self.proppantDensity);
    let pHyd: f64 = slurryHydrostaticKernel(self, slurryRho, md);
    self.tmpDra1[0] = 0.0;
    let pFric: f64 = slurryPipeFrictionKernel(self, slurryRateM3PerSec, slurryRho, md, self.tmpDra1);
    let draEff: f64 = self.tmpDra1[0];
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
export fn slurryHydrostaticKernel(h: ptr<SlurryHydraulics>, avgSlurryDensity: f64, targetMdIn: f64): f64 {
  let targetMd: f64 = targetMdIn > 0.0 ? targetMdIn : h.totalMd;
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
export fn slurryPipeFrictionKernel(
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
  let targetMd: f64 = targetMdIn > 0.0 ? targetMdIn : h.totalMd;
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
    let prevMd: f64 = i == 0 ? 0.0 : h.stationMd[i - 1];
    if (prevMd >= targetMd) break;
    let segEndMd: f64 = fmin(h.stationMd[i], targetMd);
    let segLen: f64 = fmax(0.0, segEndMd - prevMd);
    if (segLen <= 0.0) continue;
    let d: f64 = h.stationId[i];
    let area: f64 = (MATH_PI * 0.25) * d * d;
    let v: f64 = q / area;
    let reGen: f64 = (powF64(d, n) * powF64(v, 2.0 - n) * slurryDensity) / (k * metznerFactor);
    let relRough: f64 = (h.stationRoughness[i] > 0.0 ? h.stationRoughness[i] : 4.5e-5) / d;
    let fFan: f64 = calculatePowerLawFanningFriction(reGen, n, relRough);
    let segMid: f64 = prevMd + segLen * 0.5;
    let draEff: f64 = maxDra * expF64(-draDeg * segMid);
    let fEff: f64 = fFan * (1.0 - draEff);
    totalFric += 2.0 * fEff * (segLen / d) * slurryDensity * v * v;
    totalLen += segLen;
    weightedDra += draEff * segLen;
  }
  if ((outEffectiveDra as usize) != 0) {
    outEffectiveDra[0] = totalLen > 0.0 ? (weightedDra / totalLen) : maxDra;
  }
  return totalFric;
}

export struct PerfFrictionResult {
  pressureDropPa: f64;
  velocityMps: f64;
}

@no_gc
export fn calculatePerforationFriction(
  rateM3PerSec: f64,
  numPerfs: i32,
  diameterMeters: f64,
  cd: f64,
  slurryDensity: f64
): PerfFrictionResult {
  let q: f64 = fabs(rateM3PerSec);
  let n: f64 = (numPerfs > 1 ? numPerfs : 1) as f64;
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

  fn create(pool: ptr<ScratchPool>, numClusters: i32): ptr<PerforationErosionModel> {
    let m: i32 = numClusters > 0 ? numClusters : 1;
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
      p.active[i] = 1 as u8;
    }
    return p;
  }

  fn initCluster(
    self: ptr<PerforationErosionModel>,
    cluster: ClusterId,
    shotCount: i32,
    measuredDepth: f64,
    initialDiamM: f64,
    initialCd: f64
  ): void {
    let idx: i32 = cluster as i32;
    if (idx < 0 || idx >= self.numClusters) return;
    self.shotCounts[idx] = shotCount > 1 ? shotCount : 1;
    self.measuredDepth[idx] = measuredDepth;
    self.initDiam[idx] = initialDiamM;
    self.currDiam[idx] = initialDiamM;
    self.initCd[idx] = initialCd;
    self.currCd[idx] = initialCd;
  }

  fn solveFlowSplit(
    self: ptr<PerforationErosionModel>,
    pool: ptr<ScratchPool>,
    totalSlurryRate: f64,
    slurryDensity: f64,
    bhtpPa: f64
  ): f64 {
    let pFrac: f64 = 0.0;
    with (pool.scope()) {
      let m: i32 = self.numClusters;
      let kCond: ptr<f64> = pool.allocF64(m);
      let lossPa: ptr<f64> = pool.allocF64(m);
      let qTmp: ptr<f64> = pool.allocF64(m);
      pFrac = perfSolveFlowSplitKernel(self, totalSlurryRate, slurryDensity, bhtpPa, kCond, lossPa, qTmp);
    }
    return pFrac;
  }

  fn stepErosion(
    self: ptr<PerforationErosionModel>,
    proppantConcKgPerM3: f64,
    slurryDensity: f64,
    dtSeconds: f64
  ): void {
    perfStepErosionKernel(self, proppantConcKgPerM3, slurryDensity, dtSeconds);
  }
}

@no_gc
export fn perfSolveFlowSplitKernel(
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
      p.active[i] = 0 as u8;
    }
    p.clusterEfficiencyPct = 0.0;
    p.avgPerfFrictionPa = 0.0;
    return bhtpPa;
  }

  let heelMd: f64 = p.measuredDepth[0];
  let pi2: f64 = MATH_PI * MATH_PI;
  for (let i: i32 = 0; i < m; i += 1) {
    let n: f64 = (p.shotCounts[i] > 1 ? p.shotCounts[i] : 1) as f64;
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
  let invSum: f64 = sumAlloc > 1.0e-12 ? (1.0 / sumAlloc) : 0.0;
  let activeThreshold: f64 = (qTotal / (m as f64)) * 0.2;
  let activeCnt: i32 = 0;
  let dpSum: f64 = 0.0;

  for (let i: i32 = 0; i < m; i += 1) {
    let qi: f64 = sumAlloc > 1.0e-12 ? (qTmp[i] * invSum * qTotal) : (qTotal / (m as f64));
    p.allocRate[i] = qi;
    p.rateSharePct[i] = qTotal > 1.0e-9 ? (qi / qTotal) * 100.0 : 0.0;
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

@no_gc
export fn perfStepErosionKernel(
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
      let shots: f64 = (p.shotCounts[i] > 1 ? p.shotCounts[i] : 1) as f64;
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
export fn calculateNetPressure(
  bhtp: f64,
  closureStress: f64,
  perfFriction: f64,
  tortuosityPressure: f64
): f64 {
  return fmax(0.0, bhtp - closureStress - perfFriction - tortuosityPressure);
}

@no_gc
export fn theoreticalPknCompliance(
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
export fn calculateCarterLeakoffRate(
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

  fn create(
    pool: ptr<ScratchPool>,
    closureStressPa: f64,
    initialBhtpPa: f64,
    initialRateM3PerSec: f64,
    fractureHeightM: f64
  ): ptr<FracComplianceModel> {
    let f: ptr<FracComplianceModel> = pool.allocBytes(sizeof(FracComplianceModel) as i32) as ptr<FracComplianceModel>;
    let hf: f64 = fractureHeightM > 1.0 ? fractureHeightM : 35.0;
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

  fn step(
    self: ptr<FracComplianceModel>,
    bhtpPa: f64,
    totalSlurryRate: f64,
    avgPerfFrictionPa: f64,
    dtSeconds: f64
  ): void {
    fracComplianceStepKernel(self, bhtpPa, totalSlurryRate, avgPerfFrictionPa, dtSeconds);
  }
}

@no_gc
export fn fracComplianceStepKernel(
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

  fn create(pool: ptr<ScratchPool>, maopPa: f64, smoothingWindowSec: f64, maxHistory: i32): ptr<ScreenoutDetector> {
    let sd: ptr<ScreenoutDetector> = pool.allocBytes(sizeof(ScreenoutDetector) as i32) as ptr<ScreenoutDetector>;
    let cap: i32 = maxHistory > 8 ? maxHistory : 256;
    sd.maopPa = maopPa > 0.0 ? maopPa : 7.0e7;
    sd.warningRatio = 0.9;
    sd.emergencyRatio = 0.96;
    sd.windowSec = smoothingWindowSec > 0.0 ? smoothingWindowSec : 20.0;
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

  fn reset(self: ptr<ScreenoutDetector>): void {
    self.len = 0;
    self.cusum.reset();
  }

  fn evaluate(self: ptr<ScreenoutDetector>, timeSeconds: f64, netPressurePa: f64, surfPressurePa: f64): ScreenoutDiagnostic {
    let dOut: ptr<f64> = self.tmpBuf4;
    let ready: bool = screenoutWindowKernel(
      self, timeSeconds, netPressurePa, surfPressurePa,
      dOut, ((dOut as usize) + (8 as usize)) as ptr<f64>, ((dOut as usize) + (16 as usize)) as ptr<f64>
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
    self.tmpTrig1[0] = -1;
    let sev: DriftSeverity = self.cusum.updateCusum(((dOut as usize) + (24 as usize)) as ptr<f64>, self.tmpTrig1);
    let driftHit: bool = false;
    match (sev) {
      None => { driftHit = false; },
      _ => { driftHit = true; }
    }

    let regime: NolteSmithRegime = NolteSmithRegime.ModeIStable;
    if (slope > 1.7) regime = NolteSmithRegime.ModeIVNearWellboreScreenout;
    else if (slope >= 0.75) regime = NolteSmithRegime.ModeIIITipScreenout;
    else if (slope >= 0.08) regime = NolteSmithRegime.ModeIStable;
    else regime = NolteSmithRegime.ModeIIHeightGrowth;

    let margin: f64 = self.maopPa - surfPressurePa;
    let hasTts: bool = false;
    let tts: f64 = 0.0;
    if (dPsurf > 1.0e3 && margin > 0.0) {
      hasTts = true;
      tts = margin / dPsurf;
    }

    let isMode3: bool = false;
    let isMode4: bool = false;
    match (regime) {
      ModeIIITipScreenout => { isMode3 = true; },
      ModeIVNearWellboreScreenout => { isMode4 = true; },
      _ => {}
    }

    let alarm: ScreenoutAlarmLevel = ScreenoutAlarmLevel.Normal;
    if (surfPressurePa >= self.maopPa * self.emergencyRatio || (hasTts && tts < 60.0 && isMode4)) {
      alarm = ScreenoutAlarmLevel.EmergencyShutdown;
    } else if (
      surfPressurePa >= self.maopPa * self.warningRatio ||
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
export fn screenoutWindowKernel(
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
  let dPnetDt: f64 = denom != 0.0 ? ((nf * sumTPn - sumT * sumPn) / denom) : 0.0;
  let dPsurfDt: f64 = denom != 0.0 ? ((nf * sumTPs - sumT * sumPs) / denom) : 0.0;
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

  fn create(
    pool: ptr<ScratchPool>,
    priorClosureStressPa: f64,
    priorCompliance: f64,
    priorTortuosity: f64
  ): ptr<ComplianceMhe> {
    let m: ptr<ComplianceMhe> = pool.allocBytes(sizeof(ComplianceMhe) as i32) as ptr<ComplianceMhe>;
    m.priorClosureStressPa = priorClosureStressPa;
    m.priorCompliance = priorCompliance > 0.0 ? priorCompliance : 1.0e-4;
    m.priorTortuosity = priorTortuosity >= 0.0 ? priorTortuosity : 2.0e7;
    m.carterCoeff = 2.5e-4;
    m.fractureAreaM2 = 2000.0;
    m.regularizationLambda = 1.0e-3;
    m.maxIterations = 40;
    m.tolerance = 1.0e-4;
    return m;
  }

  fn estimate(
    self: ptr<ComplianceMhe>,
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
        complianceM3PerPa: self.priorCompliance,
        closureStressPa: self.priorClosureStressPa,
        tortuosityCoeff: self.priorTortuosity,
        residualRmsPa: 0.0,
        cost: 0.0,
      };
    }

    let converged: bool = false;
    let iters: i32 = 0;
    let finalCost: f64 = 0.0;
    let outCf: f64 = self.priorCompliance;
    let outSigma: f64 = self.priorClosureStressPa;
    let outTort: f64 = self.priorTortuosity;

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

      priors[0] = logF64(fmax(1.0e-9, self.priorCompliance));
      priors[1] = self.priorClosureStressPa / 1.0e6;
      priors[2] = self.priorTortuosity / 1.0e6;
      for (let p: i32 = 0; p < 3; p += 1) {
        x[p] = fmax(lb[p], fmin(ub[p], priors[p]));
      }

      let opt: ptr<LbfgsbState> = LbfgsbState.create(pool, 3, 5, lb, ub);
      finalCost = complianceMheCostGradKernel(
        numSamples, timeSec, bhtpPa, slurryRateM3s, perfFrictionPa,
        self.carterCoeff, self.fractureAreaM2, self.regularizationLambda,
        priors, x, grad
      );

      for (let it: i32 = 0; it < self.maxIterations; it += 1) {
        iters = it + 1;
        let pg: f64 = opt.projectedGradNorm(x, grad);
        if (pg <= self.tolerance) {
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
            self.carterCoeff, self.fractureAreaM2, self.regularizationLambda,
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
export fn complianceMheEvalCostKernel(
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
    let dt: f64 = i == 0 ? 1.0 : fmax(0.1, timeSec[i] - timeSec[i - 1]);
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
export fn complianceMheCostGradKernel(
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

// ============================================================================
// 2. 5G/LTE RAN Coverage & Antenna Tilt Optimization (RanCoverageSolver)
// ============================================================================

export struct RayAabbHit {
  tEnter: f64;
  tExit: f64;
}

@no_gc
export fn intersectRayAabb(
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  minX: f64, minY: f64, minZ: f64,
  maxX: f64, maxY: f64, maxZ: f64
): RayAabbHit {
  let invX: f64 = 1.0 / (fabs(dx) > 1.0e-6 ? dx : 1.0e-6);
  let invY: f64 = 1.0 / (fabs(dy) > 1.0e-6 ? dy : 1.0e-6);
  let invZ: f64 = 1.0 / (fabs(dz) > 1.0e-6 ? dz : 1.0e-6);

  let t0x: f64 = (minX - ox) * invX; let t1x: f64 = (maxX - ox) * invX;
  let t0y: f64 = (minY - oy) * invY; let t1y: f64 = (maxY - oy) * invY;
  let t0z: f64 = (minZ - oz) * invZ; let t1z: f64 = (maxZ - oz) * invZ;

  let tEnter: f64 = fmax(fmax(fmin(t0x, t1x), fmin(t0y, t1y)), fmin(t0z, t1z));
  let tExit: f64 = fmin(fmin(fmax(t0x, t1x), fmax(t0y, t1y)), fmax(t0z, t1z));
  return RayAabbHit { tEnter: tEnter, tExit: tExit };
}

@no_gc
export fn compute3GppAntennaLoss(azimDeltaDeg: f64, elevDeltaDeg: f64): f64 {
  let phi3db: f64 = 65.0;
  let theta3db: f64 = 6.5;
  let aMax: f64 = 30.0;
  let ah: f64 = -fmin(12.0 * (azimDeltaDeg / phi3db) * (azimDeltaDeg / phi3db), aMax);
  let av: f64 = -fmin(12.0 * (elevDeltaDeg / theta3db) * (elevDeltaDeg / theta3db), aMax);
  return fmin(-(ah + av), aMax);
}

@no_gc
export fn computeFsplDb(distMeters: f64, freqGhz: f64): f64 {
  let dKm: f64 = fmax(0.001, distMeters / 1000.0);
  return 20.0 * log10F64(dKm) + 20.0 * log10F64(fmax(0.01, freqGhz)) + 92.45;
}

@no_gc
export fn computeKnifeEdgeLossDb(nu: f64): f64 {
  if (nu <= -0.7) return 0.0;
  let u: f64 = nu - 0.1;
  let term: f64 = sqrtF64(u * u + 1.0) + u;
  return 6.9 + 20.0 * log10F64(fmax(0.1, term));
}

export struct TiltOptimResult {
  bestTiltDeg: f64;
  bestMeanRsrpDbm: f64;
}

export struct RanCoverageStats {
  meanRsrpDbm: f64;
  minRsrpDbm: f64;
  maxRsrpDbm: f64;
  meanSinrDb: f64;
  pctAboveMinus95: f64;
  pctAboveMinus110: f64;
  losPct: f64;
  diffractedPct: f64;
  shadowPct: f64;
}

export struct RanCoverageSolver {
  gridWidth: i32;
  gridHeight: i32;
  totalPoints: i32;
  originX: f64;
  originY: f64;
  stepMeters: f64;
  rxHeightMeters: f64;
  numObstacles: i32;
  obsMinX: ptr<f64>;
  obsMinY: ptr<f64>;
  obsMinZ: ptr<f64>;
  obsMaxX: ptr<f64>;
  obsMaxY: ptr<f64>;
  obsMaxZ: ptr<f64>;
  rsrpGrid: ptr<f32>;
  pathLossGrid: ptr<f32>;
  sinrGrid: ptr<f32>;
  mechGrid: ptr<u8>;
  bestRsrpGrid: ptr<f32>;
  bestServerGrid: ptr<i32>;

  fn create(
    pool: ptr<ScratchPool>,
    gridWidth: i32,
    gridHeight: i32,
    originX: f64,
    originY: f64,
    stepMeters: f64,
    rxHeightMeters: f64,
    numObstacles: i32
  ): ptr<RanCoverageSolver> {
    let gw: i32 = gridWidth > 0 ? gridWidth : 1;
    let gh: i32 = gridHeight > 0 ? gridHeight : 1;
    let tot: i32 = gw * gh;
    let no: i32 = numObstacles > 0 ? numObstacles : 0;
    let r: ptr<RanCoverageSolver> = pool.allocBytes(sizeof(RanCoverageSolver) as i32) as ptr<RanCoverageSolver>;
    r.gridWidth = gw;
    r.gridHeight = gh;
    r.totalPoints = tot;
    r.originX = originX;
    r.originY = originY;
    r.stepMeters = stepMeters > 0.0 ? stepMeters : 10.0;
    r.rxHeightMeters = rxHeightMeters > 0.0 ? rxHeightMeters : 1.5;
    r.numObstacles = no;
    r.obsMinX = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.obsMinY = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.obsMinZ = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.obsMaxX = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.obsMaxY = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.obsMaxZ = no > 0 ? pool.allocF64(no) : (0 as ptr<f64>);
    r.rsrpGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.pathLossGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.sinrGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.mechGrid = pool.allocU8(tot);
    r.bestRsrpGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.bestServerGrid = pool.allocI32(tot);
    return r;
  }

  fn setObstacle(
    self: ptr<RanCoverageSolver>,
    idx: i32,
    minX: f64, minY: f64, minZ: f64,
    maxX: f64, maxY: f64, maxZ: f64
  ): void {
    if (idx < 0 || idx >= self.numObstacles) return;
    self.obsMinX[idx] = minX; self.obsMinY[idx] = minY; self.obsMinZ[idx] = minZ;
    self.obsMaxX[idx] = maxX; self.obsMaxY[idx] = maxY; self.obsMaxZ[idx] = maxZ;
  }

  fn solveSector(
    self: ptr<RanCoverageSolver>,
    txX: f64, txY: f64, txZ: f64,
    carrierFreqGhz: f64,
    eirpDbm: f64,
    azimuthDeg: f64,
    downTiltDeg: f64
  ): RanCoverageStats {
    return ranSolveSectorKernel(self, txX, txY, txZ, carrierFreqGhz, eirpDbm, azimuthDeg, downTiltDeg);
  }

  fn solveMultiSectorSinr(
    self: ptr<RanCoverageSolver>,
    pool: ptr<ScratchPool>,
    numSectors: i32,
    txX: ptr<f64>, txY: ptr<f64>, txZ: ptr<f64>,
    freqGhz: ptr<f64>, eirpDbm: ptr<f64>, azimDeg: ptr<f64>, tiltDeg: ptr<f64>,
    thermalNoiseDbm: f64
  ): RanCoverageStats {
    let tot: i32 = self.totalPoints;
    let meanSinr: f64 = 0.0;
    let sumBest: f64 = 0.0;
    let minBest: f64 = 1.0e30;
    let maxBest: f64 = -1.0e30;
    let c95: i32 = 0;
    let c110: i32 = 0;

    with (pool.scope()) {
      let totalLinearMw: ptr<f64> = pool.allocF64(tot);
      for (let i: i32 = 0; i < tot; i += 1) {
        self.bestRsrpGrid[i] = -999.0 as f32;
        self.bestServerGrid[i] = -1;
        totalLinearMw[i] = 0.0;
      }
      for (let s: i32 = 0; s < numSectors; s += 1) {
        ranSolveSectorKernel(self, txX[s], txY[s], txZ[s], freqGhz[s], eirpDbm[s], azimDeg[s], tiltDeg[s]);
        for (let i: i32 = 0; i < tot; i += 1) {
          let rsrp: f64 = self.rsrpGrid[i] as f64;
          let linMw: f64 = powF64(10.0, rsrp * 0.1);
          totalLinearMw[i] += linMw;
          if (rsrp > (self.bestRsrpGrid[i] as f64)) {
            self.bestRsrpGrid[i] = rsrp as f32;
            self.bestServerGrid[i] = s;
          }
        }
      }
      let noiseMw: f64 = powF64(10.0, thermalNoiseDbm * 0.1);
      for (let i: i32 = 0; i < tot; i += 1) {
        let bestDbm: f64 = self.bestRsrpGrid[i] as f64;
        let sigMw: f64 = powF64(10.0, bestDbm * 0.1);
        let interfMw: f64 = fmax(0.0, totalLinearMw[i] - sigMw);
        let sinrDb: f64 = 10.0 * log10F64(fmax(1.0e-18, sigMw / fmax(1.0e-18, interfMw + noiseMw)));
        self.sinrGrid[i] = sinrDb as f32;
        meanSinr += sinrDb;
        sumBest += bestDbm;
        if (bestDbm < minBest) minBest = bestDbm;
        if (bestDbm > maxBest) maxBest = bestDbm;
        if (bestDbm >= -95.0) c95 += 1;
        if (bestDbm >= -110.0) c110 += 1;
      }
    }

    let nf: f64 = (tot > 0 ? tot : 1) as f64;
    return RanCoverageStats {
      meanRsrpDbm: sumBest / nf,
      minRsrpDbm: minBest,
      maxRsrpDbm: maxBest,
      meanSinrDb: meanSinr / nf,
      pctAboveMinus95: (c95 as f64) * 100.0 / nf,
      pctAboveMinus110: (c110 as f64) * 100.0 / nf,
      losPct: 0.0,
      diffractedPct: 0.0,
      shadowPct: 0.0,
    };
  }

  fn optimizeAntennaTilt(
    self: ptr<RanCoverageSolver>,
    txX: f64, txY: f64, txZ: f64,
    carrierFreqGhz: f64,
    eirpDbm: f64,
    azimuthDeg: f64,
    minTiltDeg: f64,
    maxTiltDeg: f64,
    stepTiltDeg: f64
  ): TiltOptimResult {
    let step: f64 = stepTiltDeg > 0.05 ? stepTiltDeg : 0.5;
    let bestTilt: f64 = minTiltDeg;
    let bestScore: f64 = -1.0e30;
    let bestMean: f64 = -999.0;
    let tilt: f64 = minTiltDeg;
    while (tilt <= maxTiltDeg + 1.0e-6) {
      let st: RanCoverageStats = ranSolveSectorKernel(self, txX, txY, txZ, carrierFreqGhz, eirpDbm, azimuthDeg, tilt);
      // Composite score: prioritize > -95 dBm coverage and mean RSRP
      let score: f64 = st.meanRsrpDbm + 0.1 * st.pctAboveMinus95;
      if (score > bestScore) {
        bestScore = score;
        bestTilt = tilt;
        bestMean = st.meanRsrpDbm;
      }
      tilt += step;
    }
    return TiltOptimResult { bestTiltDeg: bestTilt, bestMeanRsrpDbm: bestMean };
  }
}

@no_gc
export fn ranSolveSectorKernel(
  r: ptr<RanCoverageSolver>,
  txX: f64, txY: f64, txZ: f64,
  carrierFreqGhz: f64,
  eirpDbm: f64,
  azimuthDeg: f64,
  downTiltDeg: f64
): RanCoverageStats {
  let gw: i32 = r.gridWidth;
  let gh: i32 = r.gridHeight;
  let step: f64 = r.stepMeters;
  let rxZ: f64 = r.rxHeightMeters;
  let wavelength: f64 = SPEED_OF_LIGHT_MPS / (fmax(0.01, carrierFreqGhz) * 1.0e9);
  let radToDeg: f64 = 180.0 / MATH_PI;

  let sumRsrp: f64 = 0.0;
  let minRsrp: f64 = 1.0e30;
  let maxRsrp: f64 = -1.0e30;
  let c95: i32 = 0; let c110: i32 = 0;
  let cLos: i32 = 0; let cDiff: i32 = 0; let cShad: i32 = 0;

  for (let y: i32 = 0; y < gh; y += 1) {
    let rxY: f64 = r.originY + ((y as f64) + 0.5) * step;
    let dy: f64 = rxY - txY;
    for (let x: i32 = 0; x < gw; x += 1) {
      let idx: i32 = y * gw + x;
      let rxX: f64 = r.originX + ((x as f64) + 0.5) * step;
      let dx: f64 = rxX - txX;
      let dz: f64 = rxZ - txZ;
      let directDist: f64 = fmax(1.0e-3, sqrtF64(dx * dx + dy * dy + dz * dz));
      let invDist: f64 = 1.0 / directDist;
      let rdx: f64 = dx * invDist;
      let rdy: f64 = dy * invDist;
      let rdz: f64 = dz * invDist;

      let isLos: bool = true;
      let maxObsZ: f64 = 0.0;
      let obsDist: f64 = 0.0;
      for (let o: i32 = 0; o < r.numObstacles; o += 1) {
        let hit: RayAabbHit = intersectRayAabb(
          txX, txY, txZ, rdx, rdy, rdz,
          r.obsMinX[o], r.obsMinY[o], r.obsMinZ[o],
          r.obsMaxX[o], r.obsMaxY[o], r.obsMaxZ[o]
        );
        if (hit.tEnter < hit.tExit && hit.tEnter > 0.0 && hit.tEnter < directDist) {
          isLos = false;
          if (r.obsMaxZ[o] > maxObsZ) {
            maxObsZ = r.obsMaxZ[o];
            obsDist = hit.tEnter;
          }
        }
      }

      let groundDist: f64 = sqrtF64(dx * dx + dy * dy);
      let rayAz: f64 = atan2F64(dy, dx) * radToDeg;
      if (rayAz < 0.0) rayAz += 360.0;
      let azDelta: f64 = fabs(rayAz - azimuthDeg);
      while (azDelta >= 360.0) azDelta -= 360.0;
      if (azDelta > 180.0) azDelta = 360.0 - azDelta;

      let elevAng: f64 = atan2F64(txZ - rxZ, fmax(0.1, groundDist)) * radToDeg;
      let elevDelta: f64 = fabs(elevAng - downTiltDeg);
      let antLoss: f64 = compute3GppAntennaLoss(azDelta, elevDelta);
      let fspl: f64 = computeFsplDb(directDist, carrierFreqGhz);

      let totalLoss: f64 = fspl + antLoss;
      let mech: PropagationMechanism = PropagationMechanism.Los;
      if (!isLos) {
        let d1: f64 = fmax(1.0, obsDist);
        let d2: f64 = fmax(1.0, directDist - obsDist);
        let losZ: f64 = txZ + (rxZ - txZ) * (d1 / directDist);
        let clearance: f64 = maxObsZ - losZ;
        let nu: f64 = clearance * sqrtF64((2.0 / wavelength) * (1.0 / d1 + 1.0 / d2));
        let diffLoss: f64 = computeKnifeEdgeLossDb(nu);
        totalLoss += diffLoss;
        mech = diffLoss > 45.0 ? PropagationMechanism.DeepShadow : PropagationMechanism.Diffracted;
      }

      let rsrp: f64 = eirpDbm - totalLoss;
      r.rsrpGrid[idx] = (roundF64(rsrp * 10.0) * 0.1) as f32;
      r.pathLossGrid[idx] = (roundF64(totalLoss * 10.0) * 0.1) as f32;

      match (mech) {
        Los => { r.mechGrid[idx] = 0 as u8; cLos += 1; },
        Reflected => { r.mechGrid[idx] = 1 as u8; },
        Diffracted => { r.mechGrid[idx] = 2 as u8; cDiff += 1; },
        DeepShadow => { r.mechGrid[idx] = 3 as u8; cShad += 1; },
        _ => { r.mechGrid[idx] = 0 as u8; }
      }

      sumRsrp += rsrp;
      if (rsrp < minRsrp) minRsrp = rsrp;
      if (rsrp > maxRsrp) maxRsrp = rsrp;
      if (rsrp >= -95.0) c95 += 1;
      if (rsrp >= -110.0) c110 += 1;
    }
  }

  let nf: f64 = (r.totalPoints > 0 ? r.totalPoints : 1) as f64;
  return RanCoverageStats {
    meanRsrpDbm: sumRsrp / nf,
    minRsrpDbm: minRsrp,
    maxRsrpDbm: maxRsrp,
    meanSinrDb: 0.0,
    pctAboveMinus95: (c95 as f64) * 100.0 / nf,
    pctAboveMinus110: (c110 as f64) * 100.0 / nf,
    losPct: (cLos as f64) * 100.0 / nf,
    diffractedPct: (cDiff as f64) * 100.0 / nf,
    shadowPct: (cShad as f64) * 100.0 / nf,
  };
}

// ============================================================================
// 3. SurfacePatchClassifier & StepFaceTessellator (with enum PatchKind)
// ============================================================================

export struct SurfacePatchResult {
  minX: f64; minY: f64; minZ: f64;
  maxX: f64; maxY: f64; maxZ: f64;
  dx: f64; dy: f64; dz: f64;
  triPatchKind: ptr<u8>;
  nodePatchMask: ptr<i32>;
  patchTriCounts: ptr<i32>; // 9 entries matching PatchKind
}

export struct SurfacePatchClassifier {
  fn classify(
    pool: ptr<ScratchPool>,
    numNodes: i32,
    nodeX: ptr<f64>, nodeY: ptr<f64>, nodeZ: ptr<f64>,
    numTris: i32,
    triConn: ptr<i32>,
    tolFraction: f64,
    mode: PatchMode
  ): SurfacePatchResult {
    let nn: i32 = numNodes > 0 ? numNodes : 1;
    let nt: i32 = numTris > 0 ? numTris : 1;
    let triPatchKind: ptr<u8> = pool.allocU8(nt);
    let nodePatchMask: ptr<i32> = pool.allocI32(nn);
    let patchTriCounts: ptr<i32> = pool.allocI32(9);
    let outBox: ptr<f64> = pool.allocF64(9);
    patchClassifyKernel(
      numNodes, nodeX, nodeY, nodeZ, numTris, triConn,
      tolFraction, mode, triPatchKind, nodePatchMask, patchTriCounts, outBox
    );
    return SurfacePatchResult {
      minX: outBox[0], minY: outBox[1], minZ: outBox[2],
      maxX: outBox[3], maxY: outBox[4], maxZ: outBox[5],
      dx: outBox[6], dy: outBox[7], dz: outBox[8],
      triPatchKind: triPatchKind,
      nodePatchMask: nodePatchMask,
      patchTriCounts: patchTriCounts,
    };
  }
}

@no_gc
export fn patchClassifyKernel(
  numNodes: i32,
  nodeX: ptr<f64>, nodeY: ptr<f64>, nodeZ: ptr<f64>,
  numTris: i32,
  triConn: ptr<i32>,
  tolFractionIn: f64,
  mode: PatchMode,
  outTriPatchKind: ptr<u8>,
  outNodePatchMask: ptr<i32>,
  outPatchTriCounts9: ptr<i32>,
  outBox9: ptr<f64>
): void {
  for (let k: i32 = 0; k < 9; k += 1) outPatchTriCounts9[k] = 0;
  for (let i: i32 = 0; i < numNodes; i += 1) outNodePatchMask[i] = 0;
  if (numNodes <= 0 || numTris <= 0) {
    for (let k: i32 = 0; k < 9; k += 1) outBox9[k] = 0.0;
    return;
  }

  let minX: f64 = 1.0e30; let minY: f64 = 1.0e30; let minZ: f64 = 1.0e30;
  let maxX: f64 = -1.0e30; let maxY: f64 = -1.0e30; let maxZ: f64 = -1.0e30;
  for (let i: i32 = 0; i < numNodes; i += 1) {
    let x: f64 = nodeX[i]; let y: f64 = nodeY[i]; let z: f64 = nodeZ[i];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  let dx: f64 = fmax(1.0e-6, maxX - minX);
  let dy: f64 = fmax(1.0e-6, maxY - minY);
  let dz: f64 = fmax(1.0e-6, maxZ - minZ);
  let tolFrac: f64 = tolFractionIn > 0.0 ? tolFractionIn : 0.02;
  let tolX: f64 = dx * tolFrac;
  let tolY: f64 = dy * tolFrac;
  let tolZ: f64 = dz * tolFrac;

  let zMinKind: PatchKind = PatchKind.FixedSupport;
  let zMaxKind: PatchKind = PatchKind.LoadSurface;
  match (mode) {
    Cfd => { zMinKind = PatchKind.WallZMin; zMaxKind = PatchKind.WallZMax; },
    _ => { zMinKind = PatchKind.FixedSupport; zMaxKind = PatchKind.LoadSurface; }
  }

  for (let t: i32 = 0; t < numTris; t += 1) {
    let n0: i32 = triConn[t * 3];
    let n1: i32 = triConn[t * 3 + 1];
    let n2: i32 = triConn[t * 3 + 2];
    let xm: f64 = (nodeX[n0] + nodeX[n1] + nodeX[n2]) / 3.0;
    let ym: f64 = (nodeY[n0] + nodeY[n1] + nodeY[n2]) / 3.0;
    let zm: f64 = (nodeZ[n0] + nodeZ[n1] + nodeZ[n2]) / 3.0;

    let pk: PatchKind = PatchKind.WallBody;
    if (fabs(zm - minZ) <= tolZ) pk = zMinKind;
    else if (fabs(zm - maxZ) <= tolZ) pk = zMaxKind;
    else if (fabs(xm - minX) <= tolX) pk = PatchKind.Inlet;
    else if (fabs(xm - maxX) <= tolX) pk = PatchKind.Outlet;
    else if (fabs(ym - minY) <= tolY) pk = PatchKind.WallYMin;
    else if (fabs(ym - maxY) <= tolY) pk = PatchKind.WallYMax;

    let code: i32 = 8;
    match (pk) {
      Inlet => { code = 0; },
      Outlet => { code = 1; },
      WallYMin => { code = 2; },
      WallYMax => { code = 3; },
      WallZMin => { code = 4; },
      WallZMax => { code = 5; },
      FixedSupport => { code = 6; },
      LoadSurface => { code = 7; },
      WallBody => { code = 8; }
    }
    outTriPatchKind[t] = code as u8;
    outPatchTriCounts9[code] += 1;
    let bit: i32 = 1 << code;
    outNodePatchMask[n0] = outNodePatchMask[n0] | bit;
    outNodePatchMask[n1] = outNodePatchMask[n1] | bit;
    outNodePatchMask[n2] = outNodePatchMask[n2] | bit;
  }

  outBox9[0] = minX; outBox9[1] = minY; outBox9[2] = minZ;
  outBox9[3] = maxX; outBox9[4] = maxY; outBox9[5] = maxZ;
  outBox9[6] = dx; outBox9[7] = dy; outBox9[8] = dz;
}

@no_gc
export fn pointToTriangleDistSqKernel(
  px: f64, py: f64, pz: f64,
  ax: f64, ay: f64, az: f64,
  bx: f64, by: f64, bz: f64,
  cx: f64, cy: f64, cz: f64
): f64 {
  let abx: f64 = bx - ax; let aby: f64 = by - ay; let abz: f64 = bz - az;
  let acx: f64 = cx - ax; let acy: f64 = cy - ay; let acz: f64 = cz - az;
  let apx: f64 = px - ax; let apy: f64 = py - ay; let apz: f64 = pz - az;

  let d1: f64 = abx * apx + aby * apy + abz * apz;
  let d2: f64 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0.0 && d2 <= 0.0) return apx * apx + apy * apy + apz * apz;

  let bpx: f64 = px - bx; let bpy: f64 = py - by; let bpz: f64 = pz - bz;
  let d3: f64 = abx * bpx + aby * bpy + abz * bpz;
  let d4: f64 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0.0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  let vc: f64 = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
    let v: f64 = d1 / (d1 - d3);
    let qx: f64 = ax + v * abx - px;
    let qy: f64 = ay + v * aby - py;
    let qz: f64 = az + v * abz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let cpx: f64 = px - cx; let cpy: f64 = py - cy; let cpz: f64 = pz - cz;
  let d5: f64 = abx * cpx + aby * cpy + abz * cpz;
  let d6: f64 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0.0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  let vb: f64 = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
    let w: f64 = d2 / (d2 - d6);
    let qx: f64 = ax + w * acx - px;
    let qy: f64 = ay + w * acy - py;
    let qz: f64 = az + w * acz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let va: f64 = d3 * d6 - d5 * d4;
  if (va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0) {
    let w: f64 = (d4 - d3) / (d4 - d3 + (d5 - d6));
    let qx: f64 = bx + w * (cx - bx) - px;
    let qy: f64 = by + w * (cy - by) - py;
    let qz: f64 = bz + w * (cz - bz) - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let denom: f64 = 1.0 / (va + vb + vc);
  let v: f64 = vb * denom;
  let w: f64 = vc * denom;
  let qx: f64 = ax + abx * v + acx * w - px;
  let qy: f64 = ay + aby * v + acy * w - py;
  let qz: f64 = az + abz * v + acz * w - pz;
  return qx * qx + qy * qy + qz * qz;
}

export struct StepFaceTessellator {
  maxPoints: i32;
  numPoints: i32;
  pointIds: ptr<i32>;
  px: ptr<f64>;
  py: ptr<f64>;
  pz: ptr<f64>;
  maxTris: i32;
  numTris: i32;
  triConn: ptr<i32>; // 3 * maxTris (stores point indices into px/py/pz)
  triPatchIds: ptr<i32>;

  fn create(pool: ptr<ScratchPool>, maxPoints: i32, maxTris: i32): ptr<StepFaceTessellator> {
    let mp: i32 = maxPoints > 8 ? maxPoints : 256;
    let mt: i32 = maxTris > 8 ? maxTris : 256;
    let st: ptr<StepFaceTessellator> = pool.allocBytes(sizeof(StepFaceTessellator) as i32) as ptr<StepFaceTessellator>;
    st.maxPoints = mp;
    st.numPoints = 0;
    st.pointIds = pool.allocI32(mp);
    st.px = pool.allocF64(mp);
    st.py = pool.allocF64(mp);
    st.pz = pool.allocF64(mp);
    st.maxTris = mt;
    st.numTris = 0;
    st.triConn = pool.allocI32(mt * 3);
    st.triPatchIds = pool.allocI32(mt);
    return st;
  }

  fn addPoint(self: ptr<StepFaceTessellator>, stepId: i32, x: f64, y: f64, z: f64): i32 {
    if (self.numPoints >= self.maxPoints) return -1;
    let idx: i32 = self.numPoints;
    self.pointIds[idx] = stepId;
    self.px[idx] = x;
    self.py[idx] = y;
    self.pz[idx] = z;
    self.numPoints = idx + 1;
    return idx;
  }

  fn findPointIndex(self: ptr<StepFaceTessellator>, stepId: i32): i32 {
    for (let i: i32 = 0; i < self.numPoints; i += 1) {
      if (self.pointIds[i] == stepId) return i;
    }
    return -1;
  }

  // Zero-GC scanner for STEP CARTESIAN_POINT entities: #123 = CARTESIAN_POINT('...', (x, y, z));
  fn parseCartesianPoints(self: ptr<StepFaceTessellator>, stepBuf: ptr<u8>, stepLen: i32): i32 {
    return stepParsePointsKernel(self, stepBuf, stepLen);
  }

  // Tessellates a planar 3D polygon loop (indices into px/py/pz) via Newell plane + ear clipping.
  fn tessellatePlanarLoop(
    self: ptr<StepFaceTessellator>,
    pool: ptr<ScratchPool>,
    loopVerts: ptr<i32>,
    loopLen: i32,
    patchId: PatchId
  ): i32 {
    if (loopLen < 3) return 0;
    let added: i32 = 0;
    with (pool.scope()) {
      let uv: ptr<f64> = pool.allocF64(loopLen * 2);
      let activeIdx: ptr<i32> = pool.allocI32(loopLen);
      added = stepEarClipPlanarKernel(self, loopVerts, loopLen, patchId as i32, uv, activeIdx);
    }
    return added;
  }

  // Bridges two curve/arc point-index chains into a non-twisted quad strip of triangles.
  fn bridgeArcChains(
    self: ptr<StepFaceTessellator>,
    chainA: ptr<i32>, lenA: i32,
    chainB: ptr<i32>, lenB: i32,
    patchId: PatchId
  ): i32 {
    return stepBridgeChainsKernel(self, chainA, lenA, chainB, lenB, patchId as i32);
  }
}

@no_gc
export fn stepParsePointsKernel(st: ptr<StepFaceTessellator>, buf: ptr<u8>, len: i32): i32 {
  let added: i32 = 0;
  let kw: ptr<u8> = "CARTESIAN_POINT" as ptr<u8>;
  let kwLen: i32 = 15;
  let i: i32 = 0;
  while (i < len) {
    if ((buf[i] as i32) == 35) { // '#'
      let idStart: i32 = i + 1;
      let j: i32 = idStart;
      while (j < len && isDigit(buf[j] as i32)) j += 1;
      if (j > idStart) {
        let pId: ParsedI32 = parseI32Bytes(buf, idStart, j);
        let stepId: i32 = pId.val;
        // Find ';' terminating entity
        let semi: i32 = j;
        while (semi < len && (buf[semi] as i32) != 59) semi += 1;
        if (pId.ok && spanContainsUpper(buf, j, semi, kw, kwLen)) {
          // Locate inner coordinate tuple '(x, y, z)' (second '(' in entity)
          let p1: i32 = j;
          while (p1 < semi && (buf[p1] as i32) != 40) p1 += 1;
          let p2: i32 = p1 + 1;
          while (p2 < semi && (buf[p2] as i32) != 40) p2 += 1;
          let pEnd: i32 = p2 + 1;
          while (pEnd < semi && (buf[pEnd] as i32) != 41) pEnd += 1;
          if (p2 < semi && pEnd < semi) {
            let c1: i32 = p2 + 1;
            while (c1 < pEnd && (buf[c1] as i32) != 44) c1 += 1;
            let c2: i32 = c1 + 1;
            while (c2 < pEnd && (buf[c2] as i32) != 44) c2 += 1;
            if (c1 < pEnd && c2 < pEnd) {
              let px: ParsedF64 = parseF64Bytes(buf, p2 + 1, c1);
              let py: ParsedF64 = parseF64Bytes(buf, c1 + 1, c2);
              let pz: ParsedF64 = parseF64Bytes(buf, c2 + 1, pEnd);
              if (px.ok && py.ok && pz.ok && st.numPoints < st.maxPoints) {
                let idx: i32 = st.numPoints;
                st.pointIds[idx] = stepId;
                st.px[idx] = px.val; st.py[idx] = py.val; st.pz[idx] = pz.val;
                st.numPoints = idx + 1;
                added += 1;
              }
            }
          }
        }
        i = semi + 1;
        continue;
      }
    }
    i += 1;
  }
  return added;
}

@no_gc
fn cross2DF64(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64): f64 {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

@no_gc
export fn stepEarClipPlanarKernel(
  st: ptr<StepFaceTessellator>,
  loopVerts: ptr<i32>,
  loopLen: i32,
  patchId: i32,
  uv2n: ptr<f64>,
  activeIdx: ptr<i32>
): i32 {
  if (loopLen < 3) return 0;
  // Newell normal estimation
  let nx: f64 = 0.0; let ny: f64 = 0.0; let nz: f64 = 0.0;
  for (let i: i32 = 0; i < loopLen; i += 1) {
    let i0: i32 = loopVerts[i];
    let i1: i32 = loopVerts[(i + 1) % loopLen];
    let x0: f64 = st.px[i0]; let y0: f64 = st.py[i0]; let z0: f64 = st.pz[i0];
    let x1: f64 = st.px[i1]; let y1: f64 = st.py[i1]; let z1: f64 = st.pz[i1];
    nx += (y0 - y1) * (z0 + z1);
    ny += (z0 - z1) * (x0 + x1);
    nz += (x0 - x1) * (y0 + y1);
  }
  let nLen: f64 = sqrtF64(nx * nx + ny * ny + nz * nz);
  if (nLen < 1.0e-15) return 0;
  nx /= nLen; ny /= nLen; nz /= nLen;

  let ux: f64 = 1.0; let uy: f64 = 0.0; let uz: f64 = 0.0;
  if (fabs(nx) > 0.9) { ux = 0.0; uy = 1.0; uz = 0.0; }
  let d: f64 = ux * nx + uy * ny + uz * nz;
  ux -= d * nx; uy -= d * ny; uz -= d * nz;
  let uLen: f64 = fmax(1.0e-12, sqrtF64(ux * ux + uy * uy + uz * uz));
  ux /= uLen; uy /= uLen; uz /= uLen;
  let vx: f64 = ny * uz - nz * uy;
  let vy: f64 = nz * ux - nx * uz;
  let vz: f64 = nx * uy - ny * ux;

  let area2: f64 = 0.0;
  for (let i: i32 = 0; i < loopLen; i += 1) {
    let vi: i32 = loopVerts[i];
    uv2n[i * 2] = st.px[vi] * ux + st.py[vi] * uy + st.pz[vi] * uz;
    uv2n[i * 2 + 1] = st.px[vi] * vx + st.py[vi] * vy + st.pz[vi] * vz;
    activeIdx[i] = i;
  }
  for (let i: i32 = 0; i < loopLen; i += 1) {
    let j: i32 = (i + 1) % loopLen;
    area2 += uv2n[i * 2] * uv2n[j * 2 + 1] - uv2n[j * 2] * uv2n[i * 2 + 1];
  }
  if (area2 < 0.0) {
    for (let i: i32 = 0; i < loopLen / 2; i += 1) {
      let j: i32 = loopLen - 1 - i;
      let tmp: i32 = activeIdx[i]; activeIdx[i] = activeIdx[j]; activeIdx[j] = tmp;
    }
  }

  let rem: i32 = loopLen;
  let added: i32 = 0;
  let guard: i32 = loopLen * 4;
  while (rem > 3 && guard > 0) {
    guard -= 1;
    let foundEar: bool = false;
    for (let i: i32 = 0; i < rem; i += 1) {
      let ip: i32 = activeIdx[(i + rem - 1) % rem];
      let ic: i32 = activeIdx[i];
      let inx: i32 = activeIdx[(i + 1) % rem];
      let ax: f64 = uv2n[ip * 2]; let ay: f64 = uv2n[ip * 2 + 1];
      let bx: f64 = uv2n[ic * 2]; let by: f64 = uv2n[ic * 2 + 1];
      let cx: f64 = uv2n[inx * 2]; let cy: f64 = uv2n[inx * 2 + 1];
      if (cross2DF64(ax, ay, bx, by, cx, cy) <= 1.0e-9) continue;

      let inside: bool = false;
      for (let k: i32 = 0; k < rem; k += 1) {
        let ik: i32 = activeIdx[k];
        if (ik == ip || ik == ic || ik == inx) continue;
        let px: f64 = uv2n[ik * 2]; let py: f64 = uv2n[ik * 2 + 1];
        let c1: f64 = cross2DF64(ax, ay, bx, by, px, py);
        let c2: f64 = cross2DF64(bx, by, cx, cy, px, py);
        let c3: f64 = cross2DF64(cx, cy, ax, ay, px, py);
        if (c1 >= -1.0e-9 && c2 >= -1.0e-9 && c3 >= -1.0e-9) { inside = true; break; }
      }
      if (!inside) {
        if (st.numTris < st.maxTris) {
          let tIdx: i32 = st.numTris;
          st.triConn[tIdx * 3] = loopVerts[ip];
          st.triConn[tIdx * 3 + 1] = loopVerts[ic];
          st.triConn[tIdx * 3 + 2] = loopVerts[inx];
          st.triPatchIds[tIdx] = patchId;
          st.numTris = tIdx + 1;
          added += 1;
        }
        for (let m: i32 = i; m < rem - 1; m += 1) activeIdx[m] = activeIdx[m + 1];
        rem -= 1;
        foundEar = true;
        break;
      }
    }
    if (!foundEar) {
      if (st.numTris < st.maxTris) {
        let tIdx: i32 = st.numTris;
        st.triConn[tIdx * 3] = loopVerts[activeIdx[0]];
        st.triConn[tIdx * 3 + 1] = loopVerts[activeIdx[1]];
        st.triConn[tIdx * 3 + 2] = loopVerts[activeIdx[2]];
        st.triPatchIds[tIdx] = patchId;
        st.numTris = tIdx + 1;
        added += 1;
      }
      for (let m: i32 = 1; m < rem - 1; m += 1) activeIdx[m] = activeIdx[m + 1];
      rem -= 1;
    }
  }
  if (rem == 3 && st.numTris < st.maxTris) {
    let tIdx: i32 = st.numTris;
    st.triConn[tIdx * 3] = loopVerts[activeIdx[0]];
    st.triConn[tIdx * 3 + 1] = loopVerts[activeIdx[1]];
    st.triConn[tIdx * 3 + 2] = loopVerts[activeIdx[2]];
    st.triPatchIds[tIdx] = patchId;
    st.numTris = tIdx + 1;
    added += 1;
  }
  return added;
}

@no_gc
export fn stepBridgeChainsKernel(
  st: ptr<StepFaceTessellator>,
  chainA: ptr<i32>, lenA: i32,
  chainB: ptr<i32>, lenB: i32,
  patchId: i32
): i32 {
  if (lenA < 2 || lenB < 2) return 0;
  let a0: i32 = chainA[0]; let a1: i32 = chainA[lenA - 1];
  let b0: i32 = chainB[0]; let b1: i32 = chainB[lenB - 1];
  let dDirect: f64 = sqrtF64((st.px[a0] - st.px[b0]) * (st.px[a0] - st.px[b0]) + (st.py[a0] - st.py[b0]) * (st.py[a0] - st.py[b0]) + (st.pz[a0] - st.pz[b0]) * (st.pz[a0] - st.pz[b0])) +
                     sqrtF64((st.px[a1] - st.px[b1]) * (st.px[a1] - st.px[b1]) + (st.py[a1] - st.py[b1]) * (st.py[a1] - st.py[b1]) + (st.pz[a1] - st.pz[b1]) * (st.pz[a1] - st.pz[b1]));
  let dRev: f64 = sqrtF64((st.px[a0] - st.px[b1]) * (st.px[a0] - st.px[b1]) + (st.py[a0] - st.py[b1]) * (st.py[a0] - st.py[b1]) + (st.pz[a0] - st.pz[b1]) * (st.pz[a0] - st.pz[b1])) +
                  sqrtF64((st.px[a1] - st.px[b0]) * (st.px[a1] - st.px[b0]) + (st.py[a1] - st.py[b0]) * (st.py[a1] - st.py[b0]) + (st.pz[a1] - st.pz[b0]) * (st.pz[a1] - st.pz[b0]));
  let revB: bool = dRev < dDirect;
  let nSeg: i32 = (lenA < lenB ? lenA : lenB) - 1;
  let added: i32 = 0;
  for (let i: i32 = 0; i < nSeg; i += 1) {
    let va0: i32 = chainA[i];
    let va1: i32 = chainA[i + 1];
    let vb0: i32 = revB ? chainB[lenB - 1 - i] : chainB[i];
    let vb1: i32 = revB ? chainB[lenB - 2 - i] : chainB[i + 1];
    if (st.numTris + 2 <= st.maxTris) {
      let t0: i32 = st.numTris;
      st.triConn[t0 * 3] = va0; st.triConn[t0 * 3 + 1] = va1; st.triConn[t0 * 3 + 2] = vb1;
      st.triPatchIds[t0] = patchId;
      let t1: i32 = t0 + 1;
      st.triConn[t1 * 3] = va0; st.triConn[t1 * 3 + 1] = vb1; st.triConn[t1 * 3 + 2] = vb0;
      st.triPatchIds[t1] = patchId;
      st.numTris = t1 + 1;
      added += 2;
    }
  }
  return added;
}

// ============================================================================
// 4. Abaqus INP Parser (AbaqusInpParser)
// ============================================================================

export struct InpParsedMesh {
  mesh: ptr<TetMeshSoA>;
  nodeIds: ptr<i32>;
  elemIds: ptr<i32>;
  numBcEntries: i32;
  bcNodeIdx: ptr<i32>;
  bcDofStart: ptr<i32>;
  bcDofEnd: ptr<i32>;
  bcValue: ptr<f64>;
  fixedDofMask: ptr<u8>;
  numCloadEntries: i32;
  cloadNodeIdx: ptr<i32>;
  cloadDof: ptr<i32>;
  cloadMag: ptr<f64>;
  nodalLoadX: ptr<f64>;
  nodalLoadY: ptr<f64>;
  nodalLoadZ: ptr<f64>;
  youngsModulus: f64;
  poissonsRatio: f64;
  density: f64;
  unsupportedCount: i32;
}

export struct AbaqusInpParser {
  fn parse(
    pool: ptr<ScratchPool>,
    buf: ptr<u8>,
    len: i32,
    maxNodes: i32,
    maxElems: i32,
    maxBcs: i32,
    maxCloads: i32
  ): ptr<InpParsedMesh> {
    let mn: i32 = maxNodes > 4 ? maxNodes : 256;
    let me: i32 = maxElems > 4 ? maxElems : 512;
    let mb: i32 = maxBcs > 4 ? maxBcs : 256;
    let ml: i32 = maxCloads > 4 ? maxCloads : 256;

    let res: ptr<InpParsedMesh> = pool.allocBytes(sizeof(InpParsedMesh) as i32) as ptr<InpParsedMesh>;
    let mesh: ptr<TetMeshSoA> = TetMeshSoA.create(pool, mn, me, 4);
    mesh.numNodes = 0;
    mesh.numElems = 0;

    res.mesh = mesh;
    res.nodeIds = pool.allocI32(mn);
    res.elemIds = pool.allocI32(me);
    res.numBcEntries = 0;
    res.bcNodeIdx = pool.allocI32(mb);
    res.bcDofStart = pool.allocI32(mb);
    res.bcDofEnd = pool.allocI32(mb);
    res.bcValue = pool.allocF64(mb);
    res.fixedDofMask = pool.allocU8(mn * 3);
    res.numCloadEntries = 0;
    res.cloadNodeIdx = pool.allocI32(ml);
    res.cloadDof = pool.allocI32(ml);
    res.cloadMag = pool.allocF64(ml);
    res.nodalLoadX = pool.allocF64(mn);
    res.nodalLoadY = pool.allocF64(mn);
    res.nodalLoadZ = pool.allocF64(mn);
    res.youngsModulus = 70.0e9;
    res.poissonsRatio = 0.33;
    res.density = 2700.0;
    res.unsupportedCount = 0;

    for (let i: i32 = 0; i < mn * 3; i += 1) res.fixedDofMask[i] = 0 as u8;
    for (let i: i32 = 0; i < mn; i += 1) {
      res.nodalLoadX[i] = 0.0; res.nodalLoadY[i] = 0.0; res.nodalLoadZ[i] = 0.0;
    }

    with (pool.scope()) {
      let tokStarts: ptr<i32> = pool.allocI32(32);
      let tokEnds: ptr<i32> = pool.allocI32(32);
      let hexNodes: ptr<i32> = pool.allocI32(16);
      inpParseKernel(buf, len, res, mn, me, mb, ml, tokStarts, tokEnds, hexNodes);
    }
    return res;
  }
}

@no_gc
fn inpFindNodeIdx(nodeIds: ptr<i32>, numNodes: i32, rawId: i32): i32 {
  if (rawId >= 1 && rawId <= numNodes && nodeIds[rawId - 1] == rawId) return rawId - 1;
  for (let i: i32 = 0; i < numNodes; i += 1) {
    if (nodeIds[i] == rawId) return i;
  }
  return -1;
}

@no_gc
fn inpOrientTet(mesh: ptr<TetMeshSoA>, elemIdx: i32, n0: i32, n1: i32, n2: i32, n3: i32): void {
  let x0: f64 = mesh.x[n0]; let y0: f64 = mesh.y[n0]; let z0: f64 = mesh.z[n0];
  let v1x: f64 = mesh.x[n1] - x0; let v1y: f64 = mesh.y[n1] - y0; let v1z: f64 = mesh.z[n1] - z0;
  let v2x: f64 = mesh.x[n2] - x0; let v2y: f64 = mesh.y[n2] - y0; let v2z: f64 = mesh.z[n2] - z0;
  let v3x: f64 = mesh.x[n3] - x0; let v3y: f64 = mesh.y[n3] - y0; let v3z: f64 = mesh.z[n3] - z0;
  let det: f64 = v1x * (v2y * v3z - v2z * v3y) - v1y * (v2x * v3z - v2z * v3x) + v1z * (v2x * v3y - v2y * v3x);
  let b: i32 = elemIdx * 4;
  mesh.conn[b] = n0;
  mesh.conn[b + 1] = n1;
  if (det >= 0.0) { mesh.conn[b + 2] = n2; mesh.conn[b + 3] = n3; }
  else { mesh.conn[b + 2] = n3; mesh.conn[b + 3] = n2; }
}

@no_gc
export fn inpParseKernel(
  buf: ptr<u8>,
  len: i32,
  res: ptr<InpParsedMesh>,
  maxNodes: i32,
  maxElems: i32,
  maxBcs: i32,
  maxCloads: i32,
  tokStarts: ptr<i32>,
  tokEnds: ptr<i32>,
  hexNodes: ptr<i32>
): void {
  // Section codes: 0=none, 1=NODE, 2=ELEMENT, 3=BOUNDARY, 4=CLOAD, 5=ELASTIC, 6=DENSITY
  let section: i32 = 0;
  let elemIsHex: bool = false;
  let mesh: ptr<TetMeshSoA> = res.mesh;

  let kwNode: ptr<u8> = "NODE" as ptr<u8>;
  let kwElement: ptr<u8> = "ELEMENT" as ptr<u8>;
  let kwBoundary: ptr<u8> = "BOUNDARY" as ptr<u8>;
  let kwCload: ptr<u8> = "CLOAD" as ptr<u8>;
  let kwElastic: ptr<u8> = "ELASTIC" as ptr<u8>;
  let kwDensity: ptr<u8> = "DENSITY" as ptr<u8>;
  let kwPlastic: ptr<u8> = "PLASTIC" as ptr<u8>;
  let kwContact: ptr<u8> = "CONTACT" as ptr<u8>;
  let kwC3D8: ptr<u8> = "C3D8" as ptr<u8>;

  let pos: i32 = 0;
  while (pos < len) {
    let lineEnd: i32 = pos;
    while (lineEnd < len && (buf[lineEnd] as i32) != 10 && (buf[lineEnd] as i32) != 13) lineEnd += 1;
    let s: i32 = trimSpanStart(buf, pos, lineEnd);
    let e: i32 = trimSpanEnd(buf, s, lineEnd);

    if (e > s && !(e - s >= 2 && (buf[s] as i32) == 42 && (buf[s + 1] as i32) == 42)) {
      if ((buf[s] as i32) == 42) {
        let comma: i32 = s + 1;
        while (comma < e && (buf[comma] as i32) != 44) comma += 1;
        if (spanEqUpper(buf, s + 1, comma, kwNode, 4)) section = 1;
        else if (spanEqUpper(buf, s + 1, comma, kwElement, 7)) {
          section = 2;
          elemIsHex = spanContainsUpper(buf, comma, e, kwC3D8, 4);
        } else if (spanEqUpper(buf, s + 1, comma, kwBoundary, 8)) section = 3;
        else if (spanEqUpper(buf, s + 1, comma, kwCload, 5)) section = 4;
        else if (spanEqUpper(buf, s + 1, comma, kwElastic, 7)) section = 5;
        else if (spanEqUpper(buf, s + 1, comma, kwDensity, 7)) section = 6;
        else {
          if (spanEqUpper(buf, s + 1, comma, kwPlastic, 7) || spanStartsWithUpper(buf, s + 1, comma, kwContact, 7)) {
            res.unsupportedCount += 1;
          }
          section = 0;
        }
      } else if (section != 0) {
        // Split comma-separated tokens
        let nTok: i32 = 0;
        let t0: i32 = s;
        for (let k: i32 = s; k <= e; k += 1) {
          if (k == e || (buf[k] as i32) == 44) {
            if (nTok < 32) {
              tokStarts[nTok] = trimSpanStart(buf, t0, k);
              tokEnds[nTok] = trimSpanEnd(buf, tokStarts[nTok], k);
              nTok += 1;
            }
            t0 = k + 1;
          }
        }
        if (section == 1 && nTok >= 4 && mesh.numNodes < maxNodes) {
          let pNid: ParsedI32 = parseI32Bytes(buf, tokStarts[0], tokEnds[0]);
          if (pNid.ok) {
            let px: ParsedF64 = parseF64Bytes(buf, tokStarts[1], tokEnds[1]);
            let py: ParsedF64 = parseF64Bytes(buf, tokStarts[2], tokEnds[2]);
            let pz: ParsedF64 = parseF64Bytes(buf, tokStarts[3], tokEnds[3]);
            let idx: i32 = mesh.numNodes;
            res.nodeIds[idx] = pNid.val;
            mesh.x[idx] = px.val; mesh.y[idx] = py.val; mesh.z[idx] = pz.val;
            mesh.numNodes = idx + 1;
          }
        } else if (section == 2 && nTok >= 5) {
          let pEid: ParsedI32 = parseI32Bytes(buf, tokStarts[0], tokEnds[0]);
          if (pEid.ok) {
            let eid: i32 = pEid.val;
            if (elemIsHex && nTok >= 9) {
              let valid: bool = true;
              for (let k: i32 = 0; k < 8; k += 1) {
                let pRawN: ParsedI32 = parseI32Bytes(buf, tokStarts[k + 1], tokEnds[k + 1]);
                let ni: i32 = pRawN.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) : -1;
                if (ni < 0) { valid = false; break; }
                hexNodes[k] = ni;
              }
              if (valid && mesh.numElems + 6 <= maxElems) {
                let v0: i32 = hexNodes[0]; let v1: i32 = hexNodes[1];
                let v2: i32 = hexNodes[2]; let v3: i32 = hexNodes[3];
                let v4: i32 = hexNodes[4]; let v5: i32 = hexNodes[5];
                let v6: i32 = hexNodes[6]; let v7: i32 = hexNodes[7];
                let eb: i32 = mesh.numElems;
                for (let sIdx: i32 = 0; sIdx < 6; sIdx += 1) res.elemIds[eb + sIdx] = eid;
                inpOrientTet(mesh, eb + 0, v0, v1, v2, v6);
                inpOrientTet(mesh, eb + 1, v0, v2, v3, v6);
                inpOrientTet(mesh, eb + 2, v0, v3, v7, v6);
                inpOrientTet(mesh, eb + 3, v0, v7, v4, v6);
                inpOrientTet(mesh, eb + 4, v0, v4, v5, v6);
                inpOrientTet(mesh, eb + 5, v0, v5, v1, v6);
                mesh.numElems = eb + 6;
              }
            } else if (mesh.numElems < maxElems) {
              let pn0: ParsedI32 = parseI32Bytes(buf, tokStarts[1], tokEnds[1]);
              let pn1: ParsedI32 = parseI32Bytes(buf, tokStarts[2], tokEnds[2]);
              let pn2: ParsedI32 = parseI32Bytes(buf, tokStarts[3], tokEnds[3]);
              let pn3: ParsedI32 = parseI32Bytes(buf, tokStarts[4], tokEnds[4]);
              let n0: i32 = pn0.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn0.val) : -1;
              let n1: i32 = pn1.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn1.val) : -1;
              let n2: i32 = pn2.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn2.val) : -1;
              let n3: i32 = pn3.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn3.val) : -1;
              if (n0 >= 0 && n1 >= 0 && n2 >= 0 && n3 >= 0) {
                let ei: i32 = mesh.numElems;
                res.elemIds[ei] = eid;
                inpOrientTet(mesh, ei, n0, n1, n2, n3);
                mesh.numElems = ei + 1;
              }
            }
          }
        } else if (section == 3 && nTok >= 2 && res.numBcEntries < maxBcs) {
          let pRawN: ParsedI32 = parseI32Bytes(buf, tokStarts[0], tokEnds[0]);
          let ni: i32 = pRawN.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) : -1;
          let pd1: ParsedI32 = parseI32Bytes(buf, tokStarts[1], tokEnds[1]);
          if (ni >= 0 && pd1.ok) {
            let d1: i32 = pd1.val;
            let d2: i32 = d1;
            if (nTok >= 3) {
              let pd2: ParsedI32 = parseI32Bytes(buf, tokStarts[2], tokEnds[2]);
              if (pd2.ok) d2 = pd2.val;
            }
            let val: f64 = 0.0;
            if (nTok >= 4) {
              let pv: ParsedF64 = parseF64Bytes(buf, tokStarts[3], tokEnds[3]);
              if (pv.ok) val = pv.val;
            }
            let bi: i32 = res.numBcEntries;
            res.bcNodeIdx[bi] = ni;
            res.bcDofStart[bi] = d1;
            res.bcDofEnd[bi] = d2;
            res.bcValue[bi] = val;
            res.numBcEntries = bi + 1;
            if (val == 0.0) {
              for (let d: i32 = d1; d <= d2; d += 1) {
                if (d >= 1 && d <= 3) res.fixedDofMask[ni * 3 + (d - 1)] = 1 as u8;
              }
            }
          }
        } else if (section == 4 && nTok >= 3 && res.numCloadEntries < maxCloads) {
          let pRawN: ParsedI32 = parseI32Bytes(buf, tokStarts[0], tokEnds[0]);
          let ni: i32 = pRawN.ok ? inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) : -1;
          let pdof: ParsedI32 = parseI32Bytes(buf, tokStarts[1], tokEnds[1]);
          let pmag: ParsedF64 = parseF64Bytes(buf, tokStarts[2], tokEnds[2]);
          if (ni >= 0 && pdof.ok && pmag.ok) {
            let dof: i32 = pdof.val;
            let mag: f64 = pmag.val;
            let ci: i32 = res.numCloadEntries;
            res.cloadNodeIdx[ci] = ni;
            res.cloadDof[ci] = dof;
            res.cloadMag[ci] = mag;
            res.numCloadEntries = ci + 1;
            if (dof == 1) res.nodalLoadX[ni] += mag;
            else if (dof == 2) res.nodalLoadY[ni] += mag;
            else if (dof == 3) res.nodalLoadZ[ni] += mag;
          }
        } else if (section == 5 && nTok >= 2) {
          let pe: ParsedF64 = parseF64Bytes(buf, tokStarts[0], tokEnds[0]);
          if (pe.ok) res.youngsModulus = pe.val;
          let pnu: ParsedF64 = parseF64Bytes(buf, tokStarts[1], tokEnds[1]);
          if (pnu.ok) res.poissonsRatio = pnu.val;
        } else if (section == 6 && nTok >= 1) {
          let prho: ParsedF64 = parseF64Bytes(buf, tokStarts[0], tokEnds[0]);
          if (prho.ok) res.density = prho.val;
        }
      }
    }

    pos = lineEnd + 1;
    if (pos < len && (buf[lineEnd] as i32) == 13 && (buf[pos] as i32) == 10) pos += 1;
  }
}

// ============================================================================
// 5A. CFD Case Config Loader (CfdCaseConfig)
// ============================================================================

export struct CfdCaseConfig {
  nx: i32;
  ny: i32;
  nz: i32;
  dx: f64;
  dt: f64;
  tau: f64;
  density: f64;
  viscosity: f64;
  uInX: f64;
  uInY: f64;
  uInZ: f64;
  machNumber: f64;
  gamma: f64;
  cfl: f64;
  turbulenceModel: LbmTurbulenceKind;
  smagorinskyConstant: f64;
  tauClamped: bool;
  targetRe: f64;
  effectiveRe: f64;

  fn createDefault(nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
    let gx: i32 = nx > 0 ? nx : 64;
    let gy: i32 = ny > 0 ? ny : 32;
    let gz: i32 = nz > 0 ? nz : 32;
    let domX: f64 = domainX > 0.0 ? domainX : 0.5;
    let dx: f64 = domX / (gx as f64);
    let rho: f64 = 1.225;
    let mu: f64 = 1.8e-5;
    let speed: f64 = 10.0;
    let dt: f64 = (0.08 * dx) / speed;
    let nu: f64 = mu / rho;
    let nuLb: f64 = nu * (dt / (dx * dx));
    let tauRaw: f64 = 3.0 * nuLb + 0.5;
    let tau: f64 = fmax(0.505, fmin(1.5, tauRaw));
    let clamped: bool = tau != tauRaw;
    let nuEff: f64 = ((tau - 0.5) / 3.0) * ((dx * dx) / dt);
    return CfdCaseConfig {
      nx: gx, ny: gy, nz: gz, dx: dx, dt: dt, tau: tau,
      density: rho, viscosity: mu,
      uInX: 10.0, uInY: 0.0, uInZ: 0.0,
      machNumber: 0.3, gamma: 1.4, cfl: 0.45,
      turbulenceModel: clamped ? LbmTurbulenceKind.SmagorinskyLes : LbmTurbulenceKind.Laminar,
      smagorinskyConstant: clamped ? 0.15 : 0.0,
      tauClamped: clamped,
      targetRe: (speed * domX) / fmax(1.0e-12, nu),
      effectiveRe: (speed * domX) / fmax(1.0e-12, nuEff),
    };
  }

  fn parseCfg(buf: ptr<u8>, len: i32, nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
    let cfg: CfdCaseConfig = CfdCaseConfig.createDefault(nx, ny, nz, domainX);
    return cfdParseCfgKernel(buf, len, domainX > 0.0 ? domainX : 0.5, cfg);
  }
}

@no_gc
export fn cfdParseCfgKernel(buf: ptr<u8>, len: i32, domainX: f64, cfgIn: CfdCaseConfig): CfdCaseConfig {
  let cfg: CfdCaseConfig = cfgIn;
  let kDensity: ptr<u8> = "FREESTREAM_DENSITY" as ptr<u8>;
  let kVisc: ptr<u8> = "MU_CONSTANT" as ptr<u8>;
  let kVel: ptr<u8> = "FREESTREAM_VELOCITY" as ptr<u8>;
  let kMach: ptr<u8> = "MACH_NUMBER" as ptr<u8>;
  let kGamma: ptr<u8> = "GAMMA_VALUE" as ptr<u8>;
  let kCfl: ptr<u8> = "CFL_NUMBER" as ptr<u8>;
  let kTurb: ptr<u8> = "KIND_TURB_MODEL" as ptr<u8>;
  let kSolver: ptr<u8> = "SOLVER" as ptr<u8>;
  let kRans: ptr<u8> = "RANS" as ptr<u8>;
  let kSst: ptr<u8> = "SST" as ptr<u8>;
  let kLes: ptr<u8> = "LES" as ptr<u8>;
  let kSmag: ptr<u8> = "SMAGORINSKY" as ptr<u8>;

  let forceTurb: bool = false;
  let pos: i32 = 0;
  while (pos < len) {
    let lineEnd: i32 = pos;
    while (lineEnd < len && (buf[lineEnd] as i32) != 10 && (buf[lineEnd] as i32) != 13) lineEnd += 1;
    let s: i32 = trimSpanStart(buf, pos, lineEnd);
    let e: i32 = trimSpanEnd(buf, s, lineEnd);
    if (e > s && (buf[s] as i32) != 37 && (buf[s] as i32) != 35) { // skip % or # comments
      let eq: i32 = s;
      while (eq < e && (buf[eq] as i32) != 61) eq += 1;
      if (eq < e) {
        let vStart: i32 = trimSpanStart(buf, eq + 1, e);
        if (spanEqUpper(buf, s, eq, kDensity, 18)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.density = p.val;
        } else if (spanEqUpper(buf, s, eq, kVisc, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.viscosity = p.val;
        } else if (spanEqUpper(buf, s, eq, kMach, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok) cfg.machNumber = p.val;
        } else if (spanEqUpper(buf, s, eq, kGamma, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 1.0) cfg.gamma = p.val;
        } else if (spanEqUpper(buf, s, eq, kCfl, 10)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.cfl = p.val;
        } else if (spanEqUpper(buf, s, eq, kVel, 19)) {
          // Parse (ux, uy, uz)
          let p0: i32 = vStart;
          while (p0 < e && (buf[p0] as i32) != 40) p0 += 1;
          let p1: i32 = p0 < e ? (p0 + 1) : vStart;
          let c1: i32 = p1;
          while (c1 < e && (buf[c1] as i32) != 44) c1 += 1;
          let c2: i32 = c1 + 1;
          while (c2 < e && (buf[c2] as i32) != 44) c2 += 1;
          let pux: ParsedF64 = parseF64Bytes(buf, p1, c1);
          if (pux.ok) cfg.uInX = pux.val;
          if (c1 < e) {
            let puy: ParsedF64 = parseF64Bytes(buf, c1 + 1, c2);
            if (puy.ok) cfg.uInY = puy.val;
          }
          if (c2 < e) {
            let pEnd: i32 = c2 + 1;
            while (pEnd < e && (buf[pEnd] as i32) != 41) pEnd += 1;
            let puz: ParsedF64 = parseF64Bytes(buf, c2 + 1, pEnd);
            if (puz.ok) cfg.uInZ = puz.val;
          }
        } else if (spanEqUpper(buf, s, eq, kTurb, 15) || spanEqUpper(buf, s, eq, kSolver, 6)) {
          if (
            spanContainsUpper(buf, vStart, e, kRans, 4) ||
            spanContainsUpper(buf, vStart, e, kSst, 3) ||
            spanContainsUpper(buf, vStart, e, kLes, 3) ||
            spanContainsUpper(buf, vStart, e, kSmag, 11)
          ) {
            forceTurb = true;
          }
        }
      }
    }
    pos = lineEnd + 1;
    if (pos < len && (buf[lineEnd] as i32) == 13 && (buf[pos] as i32) == 10) pos += 1;
  }

  let speed: f64 = sqrtF64(cfg.uInX * cfg.uInX + cfg.uInY * cfg.uInY + cfg.uInZ * cfg.uInZ);
  if (speed < 1.0e-12) speed = 10.0;
  let dx: f64 = domainX / (cfg.nx as f64);
  let dt: f64 = (0.08 * dx) / speed;
  let nu: f64 = cfg.viscosity / cfg.density;
  let nuLb: f64 = nu * (dt / (dx * dx));
  let tauRaw: f64 = 3.0 * nuLb + 0.5;
  let tau: f64 = fmax(0.505, fmin(1.5, tauRaw));
  let nuEff: f64 = ((tau - 0.5) / 3.0) * ((dx * dx) / dt);
  cfg.dx = dx;
  cfg.dt = dt;
  cfg.tau = tau;
  cfg.tauClamped = tau != tauRaw;
  cfg.targetRe = (speed * domainX) / fmax(1.0e-12, nu);
  cfg.effectiveRe = (speed * domainX) / fmax(1.0e-12, nuEff);
  if (forceTurb || tauRaw < 0.505) {
    cfg.turbulenceModel = LbmTurbulenceKind.SmagorinskyLes;
    cfg.smagorinskyConstant = 0.15;
  } else {
    cfg.turbulenceModel = LbmTurbulenceKind.Laminar;
    cfg.smagorinskyConstant = 0.0;
  }
  return cfg;
}

// ============================================================================
// 5B. LBM 3D Voxelizer & Bouzidi Wall Distances (LbmVoxelizer)
// ============================================================================

export struct LbmVoxelizer {
  nx: i32; ny: i32; nz: i32;
  dx: f64;
  totalCells: i32;
  grid: ptr<u8>;
  maxBoxes: i32; numBoxes: i32;
  bMinX: ptr<f64>; bMinY: ptr<f64>; bMinZ: ptr<f64>;
  bMaxX: ptr<f64>; bMaxY: ptr<f64>; bMaxZ: ptr<f64>;
  maxCyls: i32; numCyls: i32;
  cCx: ptr<f64>; cCy: ptr<f64>; cCz: ptr<f64>;
  cRad: ptr<f64>; cLen: ptr<f64>; cAxis: ptr<i32>; // 0=x, 1=y, 2=z
  maxTris: i32; numTris: i32;
  triVerts9: ptr<f64>; // 9 f64 per tri in lattice coords

  fn create(
    pool: ptr<ScratchPool>,
    cfg: CfdCaseConfig,
    maxBoxes: i32,
    maxCyls: i32,
    maxTris: i32
  ): ptr<LbmVoxelizer> {
    let v: ptr<LbmVoxelizer> = pool.allocBytes(sizeof(LbmVoxelizer) as i32) as ptr<LbmVoxelizer>;
    v.nx = cfg.nx; v.ny = cfg.ny; v.nz = cfg.nz;
    v.dx = cfg.dx;
    v.totalCells = cfg.nx * cfg.ny * cfg.nz;
    v.grid = pool.allocU8(v.totalCells);
    let mb: i32 = maxBoxes > 0 ? maxBoxes : 1;
    let mc: i32 = maxCyls > 0 ? maxCyls : 1;
    let mt: i32 = maxTris > 0 ? maxTris : 1;
    v.maxBoxes = mb; v.numBoxes = 0;
    v.bMinX = pool.allocF64(mb); v.bMinY = pool.allocF64(mb); v.bMinZ = pool.allocF64(mb);
    v.bMaxX = pool.allocF64(mb); v.bMaxY = pool.allocF64(mb); v.bMaxZ = pool.allocF64(mb);
    v.maxCyls = mc; v.numCyls = 0;
    v.cCx = pool.allocF64(mc); v.cCy = pool.allocF64(mc); v.cCz = pool.allocF64(mc);
    v.cRad = pool.allocF64(mc); v.cLen = pool.allocF64(mc); v.cAxis = pool.allocI32(mc);
    v.maxTris = mt; v.numTris = 0;
    v.triVerts9 = pool.allocF64(mt * 9);
    return v;
  }

  fn addBox(self: ptr<LbmVoxelizer>, minX: f64, minY: f64, minZ: f64, maxX: f64, maxY: f64, maxZ: f64): void {
    if (self.numBoxes >= self.maxBoxes) return;
    let i: i32 = self.numBoxes;
    self.bMinX[i] = minX; self.bMinY[i] = minY; self.bMinZ[i] = minZ;
    self.bMaxX[i] = maxX; self.bMaxY[i] = maxY; self.bMaxZ[i] = maxZ;
    self.numBoxes = i + 1;
  }

  fn addCylinder(self: ptr<LbmVoxelizer>, cx: f64, cy: f64, cz: f64, radius: f64, length: f64, axis: i32): void {
    if (self.numCyls >= self.maxCyls) return;
    let i: i32 = self.numCyls;
    self.cCx[i] = cx; self.cCy[i] = cy; self.cCz[i] = cz;
    self.cRad[i] = radius; self.cLen[i] = length; self.cAxis[i] = axis;
    self.numCyls = i + 1;
  }

  fn addTriangleLattice(
    self: ptr<LbmVoxelizer>,
    x0: f64, y0: f64, z0: f64,
    x1: f64, y1: f64, z1: f64,
    x2: f64, y2: f64, z2: f64
  ): void {
    if (self.numTris >= self.maxTris) return;
    let b: i32 = self.numTris * 9;
    self.triVerts9[b + 0] = x0; self.triVerts9[b + 1] = y0; self.triVerts9[b + 2] = z0;
    self.triVerts9[b + 3] = x1; self.triVerts9[b + 4] = y1; self.triVerts9[b + 5] = z1;
    self.triVerts9[b + 6] = x2; self.triVerts9[b + 7] = y2; self.triVerts9[b + 8] = z2;
    self.numTris += 1;
  }

  fn voxelize(self: ptr<LbmVoxelizer>, wallYMin: bool, wallYMax: bool, wallZMin: bool, wallZMax: bool): ptr<u8> {
    lbmVoxelizeKernel(self, wallYMin, wallYMax, wallZMin, wallZMax);
    return self.grid;
  }

  fn computeWallDistances(self: ptr<LbmVoxelizer>, pool: ptr<ScratchPool>): ptr<f32> {
    let out: ptr<f32> = pool.allocBytes(self.totalCells * 19 * 4) as ptr<f32>;
    lbmComputeWallDistancesKernel(self, out);
    return out;
  }
}

@no_gc
fn d3q19Cx(q: i32): i32 {
  if (q == 1 || q == 7 || q == 9 || q == 11 || q == 13) return 1;
  if (q == 2 || q == 8 || q == 10 || q == 12 || q == 14) return -1;
  return 0;
}

@no_gc
fn d3q19Cy(q: i32): i32 {
  if (q == 3 || q == 7 || q == 10 || q == 15 || q == 17) return 1;
  if (q == 4 || q == 8 || q == 9 || q == 16 || q == 18) return -1;
  return 0;
}

@no_gc
fn d3q19Cz(q: i32): i32 {
  if (q == 5 || q == 11 || q == 14 || q == 15 || q == 18) return 1;
  if (q == 6 || q == 12 || q == 13 || q == 16 || q == 17) return -1;
  return 0;
}

@no_gc
export fn rayTriIntersectKernel(
  triVerts9: ptr<f64>,
  triIdx: i32,
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  maxT: f64
): f64 {
  let base: i32 = triIdx * 9;
  let v0x: f64 = triVerts9[base + 0]; let v0y: f64 = triVerts9[base + 1]; let v0z: f64 = triVerts9[base + 2];
  let e1x: f64 = triVerts9[base + 3] - v0x; let e1y: f64 = triVerts9[base + 4] - v0y; let e1z: f64 = triVerts9[base + 5] - v0z;
  let e2x: f64 = triVerts9[base + 6] - v0x; let e2y: f64 = triVerts9[base + 7] - v0y; let e2z: f64 = triVerts9[base + 8] - v0z;

  let px: f64 = dy * e2z - dz * e2y;
  let py: f64 = dz * e2x - dx * e2z;
  let pz: f64 = dx * e2y - dy * e2x;
  let det: f64 = e1x * px + e1y * py + e1z * pz;
  if (fabs(det) < 1.0e-12) return -1.0;

  let invDet: f64 = 1.0 / det;
  let tx: f64 = ox - v0x; let ty: f64 = oy - v0y; let tz: f64 = oz - v0z;
  let u: f64 = (tx * px + ty * py + tz * pz) * invDet;
  if (u < -1.0e-7 || u > 1.0 + 1.0e-7) return -1.0;

  let qx: f64 = ty * e1z - tz * e1y;
  let qy: f64 = tz * e1x - tx * e1z;
  let qz: f64 = tx * e1y - ty * e1x;
  let v: f64 = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < -1.0e-7 || u + v > 1.0 + 1.0e-7) return -1.0;

  let t: f64 = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  if (t > 1.0e-9 && t <= maxT) return t;
  return -1.0;
}

@no_gc
fn countTriRayHits(v: ptr<LbmVoxelizer>, ox: f64, oy: f64, oz: f64, dx: f64, dy: f64, dz: f64): i32 {
  let hits: i32 = 0;
  for (let t: i32 = 0; t < v.numTris; t += 1) {
    if (rayTriIntersectKernel(v.triVerts9, t, ox, oy, oz, dx, dy, dz, 1.0e30) > 0.0) hits += 1;
  }
  return hits;
}

@no_gc
export fn lbmVoxelizeKernel(
  v: ptr<LbmVoxelizer>,
  wallYMin: bool, wallYMax: bool, wallZMin: bool, wallZMax: bool
): void {
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  for (let z: i32 = 0; z < nz; z += 1) {
    for (let y: i32 = 0; y < ny; y += 1) {
      for (let x: i32 = 0; x < nx; x += 1) {
        let idx: i32 = x + y * nx + z * nxy;
        if (x == 0) v.grid[idx] = 3 as u8; // VelocityInlet
        else if (x == nx - 1) v.grid[idx] = 4 as u8; // PressureOutlet
        else if ((y == 0 && wallYMin) || (y == ny - 1 && wallYMax) || (z == 0 && wallZMin) || (z == nz - 1 && wallZMax)) {
          v.grid[idx] = 2 as u8; // ChannelWall
        } else {
          v.grid[idx] = 0 as u8; // Fluid
        }
      }
    }
  }

  let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
  for (let b: i32 = 0; b < v.numBoxes; b += 1) {
    let x0: i32 = floorF64(v.bMinX[b] * nxf) as i32; if (x0 < 1) x0 = 1;
    let x1: i32 = ceilF64(v.bMaxX[b] * nxf) as i32; if (x1 > nx - 2) x1 = nx - 2;
    let y0: i32 = floorF64(v.bMinY[b] * nyf) as i32; if (y0 < 1) y0 = 1;
    let y1: i32 = ceilF64(v.bMaxY[b] * nyf) as i32; if (y1 > ny - 2) y1 = ny - 2;
    let z0: i32 = floorF64(v.bMinZ[b] * nzf) as i32; if (z0 < 1) z0 = 1;
    let z1: i32 = ceilF64(v.bMaxZ[b] * nzf) as i32; if (z1 > nz - 2) z1 = nz - 2;
    for (let z: i32 = z0; z <= z1; z += 1) {
      for (let y: i32 = y0; y <= y1; y += 1) {
        for (let x: i32 = x0; x <= x1; x += 1) {
          v.grid[x + y * nx + z * nxy] = 1 as u8;
        }
      }
    }
  }

  for (let c: i32 = 0; c < v.numCyls; c += 1) {
    let cx: f64 = v.cCx[c] * nxf; let cy: f64 = v.cCy[c] * nyf; let cz: f64 = v.cCz[c] * nzf;
    let ax: i32 = v.cAxis[c];
    let minSpan: f64 = ax == 0 ? fmin(nyf, nzf) : (ax == 1 ? fmin(nxf, nzf) : fmin(nxf, nyf));
    let rCells: f64 = v.cRad[c] * minSpan;
    let rSq: f64 = rCells * rCells;
    let axCells: f64 = ax == 2 ? nzf : (ax == 0 ? nxf : nyf);
    let halfLen: f64 = 0.5 * v.cLen[c] * axCells;
    for (let z: i32 = 1; z < nz - 1; z += 1) {
      let zf: f64 = z as f64;
      for (let y: i32 = 1; y < ny - 1; y += 1) {
        let yf: f64 = y as f64;
        for (let x: i32 = 1; x < nx - 1; x += 1) {
          let xf: f64 = x as f64;
          let inCyl: bool = false;
          if (ax == 2) {
            if ((xf - cx) * (xf - cx) + (yf - cy) * (yf - cy) <= rSq && fabs(zf - cz) <= halfLen) inCyl = true;
          } else if (ax == 0) {
            if ((yf - cy) * (yf - cy) + (zf - cz) * (zf - cz) <= rSq && fabs(xf - cx) <= halfLen) inCyl = true;
          } else {
            if ((xf - cx) * (xf - cx) + (zf - cz) * (zf - cz) <= rSq && fabs(yf - cy) <= halfLen) inCyl = true;
          }
          if (inCyl) v.grid[x + y * nx + z * nxy] = 1 as u8;
        }
      }
    }
  }

  if (v.numTris > 0) {
    let tMinX: f64 = 1.0e30; let tMinY: f64 = 1.0e30; let tMinZ: f64 = 1.0e30;
    let tMaxX: f64 = -1.0e30; let tMaxY: f64 = -1.0e30; let tMaxZ: f64 = -1.0e30;
    for (let k: i32 = 0; k < v.numTris * 3; k += 1) {
      let vx: f64 = v.triVerts9[k * 3]; let vy: f64 = v.triVerts9[k * 3 + 1]; let vz: f64 = v.triVerts9[k * 3 + 2];
      if (vx < tMinX) tMinX = vx; if (vx > tMaxX) tMaxX = vx;
      if (vy < tMinY) tMinY = vy; if (vy > tMaxY) tMaxY = vy;
      if (vz < tMinZ) tMinZ = vz; if (vz > tMaxZ) tMaxZ = vz;
    }
    let x0: i32 = floorF64(tMinX) as i32; if (x0 < 1) x0 = 1;
    let x1: i32 = ceilF64(tMaxX) as i32; if (x1 > nx - 2) x1 = nx - 2;
    let y0: i32 = floorF64(tMinY) as i32; if (y0 < 1) y0 = 1;
    let y1: i32 = ceilF64(tMaxY) as i32; if (y1 > ny - 2) y1 = ny - 2;
    let z0: i32 = floorF64(tMinZ) as i32; if (z0 < 1) z0 = 1;
    let z1: i32 = ceilF64(tMaxZ) as i32; if (z1 > nz - 2) z1 = nz - 2;
    for (let z: i32 = z0; z <= z1; z += 1) {
      let zf: f64 = z as f64;
      for (let y: i32 = y0; y <= y1; y += 1) {
        let yf: f64 = y as f64;
        for (let x: i32 = x0; x <= x1; x += 1) {
          let xf: f64 = x as f64;
          let votes: i32 = 0;
          if ((countTriRayHits(v, xf, yf, zf, 1.0, 1.37e-4, 2.71e-4) & 1) != 0) votes += 1;
          if ((countTriRayHits(v, xf, yf, zf, 2.13e-4, 1.0, 1.19e-4) & 1) != 0) votes += 1;
          if (votes == 1 && (countTriRayHits(v, xf, yf, zf, 1.73e-4, 2.41e-4, 1.0) & 1) != 0) votes += 1;
          if (votes >= 2) v.grid[x + y * nx + z * nxy] = 1 as u8;
        }
      }
    }
  }
}

@no_gc
export fn lbmComputeWallDistancesKernel(v: ptr<LbmVoxelizer>, outDeltaWall: ptr<f32>): void {
  let tot: i32 = v.totalCells;
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
  for (let i: i32 = 0; i < tot * 19; i += 1) outDeltaWall[i] = 0.5 as f32;

  for (let z: i32 = 0; z < nz; z += 1) {
    let zf: f64 = z as f64;
    for (let y: i32 = 0; y < ny; y += 1) {
      let yf: f64 = y as f64;
      for (let x: i32 = 0; x < nx; x += 1) {
        let idx: i32 = x + y * nx + z * nxy;
        let ct: i32 = v.grid[idx] as i32;
        if (ct == 1 || ct == 2) continue;
        let xf: f64 = x as f64;

        for (let q: i32 = 1; q < 19; q += 1) {
          let rdx: i32 = d3q19Cx(q); let rdy: i32 = d3q19Cy(q); let rdz: i32 = d3q19Cz(q);
          let nxC: i32 = x + rdx; let nyC: i32 = y + rdy; let nzC: i32 = z + rdz;
          if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny || nzC < 0 || nzC >= nz) continue;
          if ((v.grid[nxC + nyC * nx + nzC * nxy] as i32) != 1) continue;

          let bestS: f64 = 1.0e30;
          let dfx: f64 = rdx as f64; let dfy: f64 = rdy as f64; let dfz: f64 = rdz as f64;

          for (let b: i32 = 0; b < v.numBoxes; b += 1) {
            let hit: RayAabbHit = intersectRayAabb(
              xf, yf, zf, dfx, dfy, dfz,
              v.bMinX[b] * nxf, v.bMinY[b] * nyf, v.bMinZ[b] * nzf,
              v.bMaxX[b] * nxf, v.bMaxY[b] * nyf, v.bMaxZ[b] * nzf
            );
            if (hit.tEnter <= hit.tExit && hit.tEnter > 0.0 && hit.tEnter <= 1.0 && hit.tEnter < bestS) bestS = hit.tEnter;
          }

          for (let c: i32 = 0; c < v.numCyls; c += 1) {
            let cx: f64 = v.cCx[c] * nxf; let cy: f64 = v.cCy[c] * nyf; let cz: f64 = v.cCz[c] * nzf;
            let ax: i32 = v.cAxis[c];
            let minSpan: f64 = ax == 0 ? fmin(nyf, nzf) : (ax == 1 ? fmin(nxf, nzf) : fmin(nxf, nyf));
            let rad: f64 = v.cRad[c] * minSpan;
            let axCells: f64 = ax == 2 ? nzf : (ax == 0 ? nxf : nyf);
            let halfLen: f64 = 0.5 * v.cLen[c] * axCells;

            let p0x: f64 = 0.0; let p0y: f64 = 0.0; let p0z: f64 = 0.0;
            let d0x: f64 = 0.0; let d0y: f64 = 0.0; let d0z: f64 = 0.0;
            if (ax == 2) {
              p0x = xf - cx; p0y = yf - cy; p0z = zf - cz;
              d0x = dfx; d0y = dfy; d0z = dfz;
            } else if (ax == 0) {
              p0x = yf - cy; p0y = zf - cz; p0z = xf - cx;
              d0x = dfy; d0y = dfz; d0z = dfx;
            } else {
              p0x = xf - cx; p0y = zf - cz; p0z = yf - cy;
              d0x = dfx; d0y = dfz; d0z = dfy;
            }
            let aQuad: f64 = d0x * d0x + d0y * d0y;
            if (aQuad > 0.0) {
              let bQuad: f64 = 2.0 * (p0x * d0x + p0y * d0y);
              let cQuad: f64 = p0x * p0x + p0y * p0y - rad * rad;
              let disc: f64 = bQuad * bQuad - 4.0 * aQuad * cQuad;
              if (disc >= 0.0) {
                let sHit: f64 = (-bQuad - sqrtF64(disc)) / (2.0 * aQuad);
                if (sHit > 0.0 && sHit <= 1.0 && fabs(p0z + sHit * d0z) <= halfLen + 1.0e-6 && sHit < bestS) {
                  bestS = sHit;
                }
              }
            }
            if (d0z != 0.0) {
              for (let capSign: i32 = -1; capSign <= 1; capSign += 2) {
                let capZ: f64 = (capSign as f64) * halfLen;
                let sCap: f64 = (capZ - p0z) / d0z;
                if (sCap > 0.0 && sCap <= 1.0) {
                  let rx: f64 = p0x + sCap * d0x; let ry: f64 = p0y + sCap * d0y;
                  if (rx * rx + ry * ry <= rad * rad + 1.0e-6 && sCap < bestS) bestS = sCap;
                }
              }
            }
          }

          for (let t: i32 = 0; t < v.numTris; t += 1) {
            let sHit: f64 = rayTriIntersectKernel(v.triVerts9, t, xf, yf, zf, dfx, dfy, dfz, fmin(1.0, bestS));
            if (sHit > 0.0 && sHit <= 1.0 && sHit < bestS) bestS = sHit;
          }

          if (bestS <= 1.0) {
            outDeltaWall[q * tot + idx] = fmax(0.05, fmin(0.95, bestS)) as f32;
          }
        }
      }
    }
  }
}

// ============================================================================
// 5C. Unstructured Body-Fitted Tet4 Compressible FVM (UnstructuredFvmSolver)
// ============================================================================

export struct WallForces3D {
  fx: f64;
  fy: f64;
  fz: f64;
}

export struct UnstructuredFvmSolver {
  numCells: i32;
  gamma: f64;
  fluxKind: FluxKind;
  reconstructionOrder: i32;
  defaultCfl: f64;
  maxGclError: f64;
  volumes: ptr<f64>;
  cx: ptr<f64>; cy: ptr<f64>; cz: ptr<f64>;

  // SoA Conserved state [5 * numCells]
  state: ptr<f64>;
  rho: ptr<f64>; rhoU: ptr<f64>; rhoV: ptr<f64>; rhoW: ptr<f64>; rhoE: ptr<f64>;
  u0: ptr<f64>; u1: ptr<f64>; rhs: ptr<f64>;
  spectralRadius: ptr<f64>;

  // MUSCL primitive + gradient + limiter buffers [5 * numCells]
  primBuf: ptr<f64>;
  gradX: ptr<f64>; gradY: ptr<f64>; gradZ: ptr<f64>;
  primMin: ptr<f64>; primMax: ptr<f64>; limiterPhi: ptr<f64>;

  // Internal face SoA
  numInternalFaces: i32;
  intLeft: ptr<i32>; intRight: ptr<i32>;
  intArea: ptr<f64>;
  intNx: ptr<f64>; intNy: ptr<f64>; intNz: ptr<f64>;
  intCx: ptr<f64>; intCy: ptr<f64>; intCz: ptr<f64>;

  // Boundary face SoA
  numBoundaryFaces: i32;
  bndCell: ptr<i32>;
  bndArea: ptr<f64>;
  bndNx: ptr<f64>; bndNy: ptr<f64>; bndNz: ptr<f64>;
  bndCx: ptr<f64>; bndCy: ptr<f64>; bndCz: ptr<f64>;
  bndKind: ptr<u8>;

  // Scratch vectors & boundary states
  uLBuf: ptr<f64>; uRBuf: ptr<f64>; fluxBuf: ptr<f64>;
  hasFarfield: bool; farfieldCons: ptr<f64>;
  hasInlet: bool; inletCons: ptr<f64>;
  hasOutletPressure: bool; outletPressure: f64;

  fn create(
    pool: ptr<ScratchPool>,
    mesh: ptr<TetMeshSoA>,
    gamma: f64,
    fluxKind: FluxKind,
    reconstructionOrder: i32,
    cfl: f64
  ): ptr<UnstructuredFvmSolver> {
    let ne: i32 = mesh.numElems > 0 ? mesh.numElems : 1;
    let maxFaces: i32 = ne * 4;
    let fvm: ptr<UnstructuredFvmSolver> = pool.allocBytes(sizeof(UnstructuredFvmSolver) as i32) as ptr<UnstructuredFvmSolver>;
    fvm.numCells = ne;
    fvm.gamma = gamma > 1.0 ? gamma : 1.4;
    fvm.fluxKind = fluxKind;
    fvm.reconstructionOrder = reconstructionOrder == 2 ? 2 : 1;
    fvm.defaultCfl = cfl > 0.0 ? cfl : 0.45;
    fvm.maxGclError = 0.0;

    fvm.volumes = pool.allocF64(ne);
    fvm.cx = pool.allocF64(ne); fvm.cy = pool.allocF64(ne); fvm.cz = pool.allocF64(ne);

    fvm.state = pool.allocF64(5 * ne);
    let baseAddr: usize = fvm.state as usize;
    let strideBytes: usize = (ne * 8) as usize;
    fvm.rho = fvm.state;
    fvm.rhoU = (baseAddr + strideBytes) as ptr<f64>;
    fvm.rhoV = (baseAddr + strideBytes * (2 as usize)) as ptr<f64>;
    fvm.rhoW = (baseAddr + strideBytes * (3 as usize)) as ptr<f64>;
    fvm.rhoE = (baseAddr + strideBytes * (4 as usize)) as ptr<f64>;

    fvm.u0 = pool.allocF64(5 * ne);
    fvm.u1 = pool.allocF64(5 * ne);
    fvm.rhs = pool.allocF64(5 * ne);
    fvm.spectralRadius = pool.allocF64(ne);
    fvm.primBuf = pool.allocF64(5 * ne);
    fvm.gradX = pool.allocF64(5 * ne); fvm.gradY = pool.allocF64(5 * ne); fvm.gradZ = pool.allocF64(5 * ne);
    fvm.primMin = pool.allocF64(5 * ne); fvm.primMax = pool.allocF64(5 * ne); fvm.limiterPhi = pool.allocF64(5 * ne);

    fvm.intLeft = pool.allocI32(maxFaces); fvm.intRight = pool.allocI32(maxFaces);
    fvm.intArea = pool.allocF64(maxFaces);
    fvm.intNx = pool.allocF64(maxFaces); fvm.intNy = pool.allocF64(maxFaces); fvm.intNz = pool.allocF64(maxFaces);
    fvm.intCx = pool.allocF64(maxFaces); fvm.intCy = pool.allocF64(maxFaces); fvm.intCz = pool.allocF64(maxFaces);

    fvm.bndCell = pool.allocI32(maxFaces);
    fvm.bndArea = pool.allocF64(maxFaces);
    fvm.bndNx = pool.allocF64(maxFaces); fvm.bndNy = pool.allocF64(maxFaces); fvm.bndNz = pool.allocF64(maxFaces);
    fvm.bndCx = pool.allocF64(maxFaces); fvm.bndCy = pool.allocF64(maxFaces); fvm.bndCz = pool.allocF64(maxFaces);
    fvm.bndKind = pool.allocU8(maxFaces);

    fvm.uLBuf = pool.allocF64(5);
    fvm.uRBuf = pool.allocF64(5);
    fvm.fluxBuf = pool.allocF64(5);
    fvm.hasFarfield = false;
    fvm.farfieldCons = pool.allocF64(5);
    fvm.hasInlet = false;
    fvm.inletCons = pool.allocF64(5);
    fvm.hasOutletPressure = false;
    fvm.outletPressure = 101325.0;

    with (pool.scope()) {
      let htCap: i32 = 16;
      while (htCap < maxFaces * 4) htCap *= 2;
      let htK0: ptr<i32> = pool.allocI32(htCap);
      let htK1: ptr<i32> = pool.allocI32(htCap);
      let htK2: ptr<i32> = pool.allocI32(htCap);
      let htSlot: ptr<i32> = pool.allocI32(htCap);
      let pendCell: ptr<i32> = pool.allocI32(maxFaces);
      let pendArea: ptr<f64> = pool.allocF64(maxFaces);
      let pendNx: ptr<f64> = pool.allocF64(maxFaces);
      let pendNy: ptr<f64> = pool.allocF64(maxFaces);
      let pendNz: ptr<f64> = pool.allocF64(maxFaces);
      let pendCx: ptr<f64> = pool.allocF64(maxFaces);
      let pendCy: ptr<f64> = pool.allocF64(maxFaces);
      let pendCz: ptr<f64> = pool.allocF64(maxFaces);
      let pendMatched: ptr<u8> = pool.allocU8(maxFaces);
      let gclBuf: ptr<f64> = pool.allocF64(ne * 3);
      fvmBuildTopologyKernel(
        mesh, fvm, htCap, htK0, htK1, htK2, htSlot,
        pendCell, pendArea, pendNx, pendNy, pendNz, pendCx, pendCy, pendCz, pendMatched, gclBuf
      );
    }
    return fvm;
  }

  fn fillUniform(self: ptr<UnstructuredFvmSolver>, rho: f64, u: f64, v: f64, w: f64, p: f64): void {
    let r: f64 = fmax(rho, FVM_MIN_DENSITY);
    let pr: f64 = fmax(p, FVM_MIN_PRESSURE);
    let rE: f64 = pr / (self.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
    let n: i32 = self.numCells;
    for (let i: i32 = 0; i < n; i += 1) {
      self.rho[i] = r;
      self.rhoU[i] = r * u;
      self.rhoV[i] = r * v;
      self.rhoW[i] = r * w;
      self.rhoE[i] = rE;
    }
  }

  fn setFarfield(self: ptr<UnstructuredFvmSolver>, rho: f64, u: f64, v: f64, w: f64, p: f64): void {
    let r: f64 = fmax(rho, FVM_MIN_DENSITY);
    let pr: f64 = fmax(p, FVM_MIN_PRESSURE);
    self.farfieldCons[0] = r;
    self.farfieldCons[1] = r * u;
    self.farfieldCons[2] = r * v;
    self.farfieldCons[3] = r * w;
    self.farfieldCons[4] = pr / (self.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
    self.hasFarfield = true;
  }

  fn setBoundaryKindByPlane(
    self: ptr<UnstructuredFvmSolver>,
    axis: i32,
    coordVal: f64,
    tol: f64,
    kind: UnstructuredBcKind
  ): i32 {
    let code: u8 = 0 as u8;
    match (kind) {
      Farfield => { code = 0 as u8; },
      SlipWall => { code = 1 as u8; },
      Inlet => { code = 2 as u8; },
      Outlet => { code = 3 as u8; },
      NoSlipWall => { code = 4 as u8; }
    }
    let cnt: i32 = 0;
    for (let f: i32 = 0; f < self.numBoundaryFaces; f += 1) {
      let c: f64 = axis == 0 ? self.bndCx[f] : (axis == 1 ? self.bndCy[f] : self.bndCz[f]);
      if (fabs(c - coordVal) <= tol) {
        self.bndKind[f] = code;
        cnt += 1;
      }
    }
    return cnt;
  }

  fn computeResidual(self: ptr<UnstructuredFvmSolver>, statePtr: ptr<f64>, rhsOut: ptr<f64>): void {
    fvmComputeResidualKernel(self, statePtr, rhsOut);
  }

  fn computeMaxResidual(self: ptr<UnstructuredFvmSolver>): f64 {
    return fvmComputeMaxResidualKernel(self);
  }

  fn computeCflTimestep(self: ptr<UnstructuredFvmSolver>, cfl: f64): f64 {
    return fvmComputeCflKernel(self, cfl > 0.0 ? cfl : self.defaultCfl);
  }

  fn stepSspRk3(self: ptr<UnstructuredFvmSolver>, dtOverride: f64): f64 {
    let dt: f64 = dtOverride > 0.0 ? dtOverride : fvmComputeCflKernel(self, self.defaultCfl);
    fvmStepSspRk3Kernel(self, dt);
    return dt;
  }

  fn computeWallForces(self: ptr<UnstructuredFvmSolver>): WallForces3D {
    let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
    let gm1: f64 = self.gamma - 1.0;
    for (let f: i32 = 0; f < self.numBoundaryFaces; f += 1) {
      let bc: i32 = self.bndKind[f] as i32;
      if (bc != 1 && bc != 4) continue;
      let iC: i32 = self.bndCell[f];
      let rho: f64 = fmax(self.rho[iC], FVM_MIN_DENSITY);
      let u: f64 = self.rhoU[iC] / rho; let v: f64 = self.rhoV[iC] / rho; let w: f64 = self.rhoW[iC] / rho;
      let p: f64 = fmax(gm1 * (self.rhoE[iC] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
      let pA: f64 = p * self.bndArea[f];
      fx += pA * self.bndNx[f]; fy += pA * self.bndNy[f]; fz += pA * self.bndNz[f];
    }
    return WallForces3D { fx: fx, fy: fy, fz: fz };
  }
}

@no_gc
export fn fvmBuildTopologyKernel(
  mesh: ptr<TetMeshSoA>,
  fvm: ptr<UnstructuredFvmSolver>,
  htCap: i32,
  htK0: ptr<i32>, htK1: ptr<i32>, htK2: ptr<i32>, htSlot: ptr<i32>,
  pendCell: ptr<i32>, pendArea: ptr<f64>,
  pendNx: ptr<f64>, pendNy: ptr<f64>, pendNz: ptr<f64>,
  pendCx: ptr<f64>, pendCy: ptr<f64>, pendCz: ptr<f64>,
  pendMatched: ptr<u8>,
  gclBuf: ptr<f64>
): void {
  let ne: i32 = mesh.numElems;
  let stride: i32 = mesh.nodesPerElem;
  for (let i: i32 = 0; i < htCap; i += 1) htK0[i] = -1;
  for (let i: i32 = 0; i < ne * 3; i += 1) gclBuf[i] = 0.0;

  let mask: i32 = htCap - 1;
  let numPend: i32 = 0;
  let numInt: i32 = 0;

  for (let i: i32 = 0; i < ne; i += 1) {
    let b: i32 = i * stride;
    let n0: i32 = mesh.conn[b]; let n1: i32 = mesh.conn[b + 1];
    let n2: i32 = mesh.conn[b + 2]; let n3: i32 = mesh.conn[b + 3];
    let x0: f64 = mesh.x[n0]; let y0: f64 = mesh.y[n0]; let z0: f64 = mesh.z[n0];
    let x1: f64 = mesh.x[n1]; let y1: f64 = mesh.y[n1]; let z1: f64 = mesh.z[n1];
    let x2: f64 = mesh.x[n2]; let y2: f64 = mesh.y[n2]; let z2: f64 = mesh.z[n2];
    let x3: f64 = mesh.x[n3]; let y3: f64 = mesh.y[n3]; let z3: f64 = mesh.z[n3];

    let ax: f64 = x1 - x0; let ay: f64 = y1 - y0; let az: f64 = z1 - z0;
    let bx: f64 = x2 - x0; let by: f64 = y2 - y0; let bz: f64 = z2 - z0;
    let cx: f64 = x3 - x0; let cy: f64 = y3 - y0; let cz: f64 = z3 - z0;
    let vol: f64 = fabs(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6.0;
    fvm.volumes[i] = vol > 1.0e-18 ? vol : 1.0e-18;
    let cellCx: f64 = 0.25 * (x0 + x1 + x2 + x3);
    let cellCy: f64 = 0.25 * (y0 + y1 + y2 + y3);
    let cellCz: f64 = 0.25 * (z0 + z1 + z2 + z3);
    fvm.cx[i] = cellCx; fvm.cy[i] = cellCy; fvm.cz[i] = cellCz;

    for (let f: i32 = 0; f < 4; f += 1) {
      let va: i32 = n0; let vb: i32 = n1; let vc: i32 = n2;
      if (f == 1) { va = n0; vb = n1; vc = n3; }
      else if (f == 2) { va = n0; vb = n2; vc = n3; }
      else if (f == 3) { va = n1; vb = n2; vc = n3; }

      let s0: i32 = va; let s1: i32 = vb; let s2: i32 = vc;
      if (s0 > s1) { let t: i32 = s0; s0 = s1; s1 = t; }
      if (s1 > s2) { let t: i32 = s1; s1 = s2; s2 = t; }
      if (s0 > s1) { let t: i32 = s0; s0 = s1; s1 = t; }

      let slot: i32 = ((s0 * 73856093) ^ (s1 * 19349663) ^ (s2 * 83492791)) & mask;
      let foundPend: i32 = -1;
      while (htK0[slot] != -1) {
        if (htK0[slot] == s0 && htK1[slot] == s1 && htK2[slot] == s2) {
          foundPend = htSlot[slot];
          break;
        }
        slot = (slot + 1) & mask;
      }

      if (foundPend >= 0) {
        fvm.intLeft[numInt] = pendCell[foundPend];
        fvm.intRight[numInt] = i;
        let area: f64 = pendArea[foundPend];
        let unx: f64 = pendNx[foundPend]; let uny: f64 = pendNy[foundPend]; let unz: f64 = pendNz[foundPend];
        fvm.intArea[numInt] = area;
        fvm.intNx[numInt] = unx; fvm.intNy[numInt] = uny; fvm.intNz[numInt] = unz;
        fvm.intCx[numInt] = pendCx[foundPend]; fvm.intCy[numInt] = pendCy[foundPend]; fvm.intCz[numInt] = pendCz[foundPend];
        numInt += 1;
        gclBuf[i * 3 + 0] -= area * unx;
        gclBuf[i * 3 + 1] -= area * uny;
        gclBuf[i * 3 + 2] -= area * unz;
        pendMatched[foundPend] = 1 as u8;
      } else {
        let e1x: f64 = mesh.x[vb] - mesh.x[va]; let e1y: f64 = mesh.y[vb] - mesh.y[va]; let e1z: f64 = mesh.z[vb] - mesh.z[va];
        let e2x: f64 = mesh.x[vc] - mesh.x[va]; let e2y: f64 = mesh.y[vc] - mesh.y[va]; let e2z: f64 = mesh.z[vc] - mesh.z[va];
        let fnx: f64 = 0.5 * (e1y * e2z - e1z * e2y);
        let fny: f64 = 0.5 * (e1z * e2x - e1x * e2z);
        let fnz: f64 = 0.5 * (e1x * e2y - e1y * e2x);
        let area: f64 = fmax(1.0e-18, sqrtF64(fnx * fnx + fny * fny + fnz * fnz));
        let fcx: f64 = (mesh.x[va] + mesh.x[vb] + mesh.x[vc]) / 3.0;
        let fcy: f64 = (mesh.y[va] + mesh.y[vb] + mesh.y[vc]) / 3.0;
        let fcz: f64 = (mesh.z[va] + mesh.z[vb] + mesh.z[vc]) / 3.0;
        if (fnx * (fcx - cellCx) + fny * (fcy - cellCy) + fnz * (fcz - cellCz) < 0.0) {
          fnx = -fnx; fny = -fny; fnz = -fnz;
        }
        let invA: f64 = 1.0 / area;
        let unx: f64 = fnx * invA; let uny: f64 = fny * invA; let unz: f64 = fnz * invA;
        gclBuf[i * 3 + 0] += area * unx;
        gclBuf[i * 3 + 1] += area * uny;
        gclBuf[i * 3 + 2] += area * unz;

        let pid: i32 = numPend;
        pendCell[pid] = i; pendArea[pid] = area;
        pendNx[pid] = unx; pendNy[pid] = uny; pendNz[pid] = unz;
        pendCx[pid] = fcx; pendCy[pid] = fcy; pendCz[pid] = fcz;
        pendMatched[pid] = 0 as u8;
        htK0[slot] = s0; htK1[slot] = s1; htK2[slot] = s2; htSlot[slot] = pid;
        numPend += 1;
      }
    }
  }

  fvm.numInternalFaces = numInt;
  let numBnd: i32 = 0;
  for (let p: i32 = 0; p < numPend; p += 1) {
    if ((pendMatched[p] as i32) == 0) {
      fvm.bndCell[numBnd] = pendCell[p];
      fvm.bndArea[numBnd] = pendArea[p];
      fvm.bndNx[numBnd] = pendNx[p]; fvm.bndNy[numBnd] = pendNy[p]; fvm.bndNz[numBnd] = pendNz[p];
      fvm.bndCx[numBnd] = pendCx[p]; fvm.bndCy[numBnd] = pendCy[p]; fvm.bndCz[numBnd] = pendCz[p];
      fvm.bndKind[numBnd] = 0 as u8;
      numBnd += 1;
    }
  }
  fvm.numBoundaryFaces = numBnd;

  let maxErr: f64 = 0.0;
  for (let i: i32 = 0; i < ne; i += 1) {
    let gx: f64 = gclBuf[i * 3]; let gy: f64 = gclBuf[i * 3 + 1]; let gz: f64 = gclBuf[i * 3 + 2];
    let err: f64 = sqrtF64(gx * gx + gy * gy + gz * gz);
    if (err > maxErr) maxErr = err;
  }
  fvm.maxGclError = maxErr;
}

@no_gc
fn fvmComputeGreenGaussGradientsKernel(fvm: ptr<UnstructuredFvmSolver>, state: ptr<f64>): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let rho: f64 = fmax(state[i], FVM_MIN_DENSITY);
    let u: f64 = state[n + i] / rho;
    let v: f64 = state[2 * n + i] / rho;
    let w: f64 = state[3 * n + i] / rho;
    let p: f64 = fmax(gm1 * (state[4 * n + i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    fvm.primBuf[i] = rho; fvm.primBuf[n + i] = u; fvm.primBuf[2 * n + i] = v; fvm.primBuf[3 * n + i] = w; fvm.primBuf[4 * n + i] = p;
    fvm.primMin[i] = rho; fvm.primMin[n + i] = u; fvm.primMin[2 * n + i] = v; fvm.primMin[3 * n + i] = w; fvm.primMin[4 * n + i] = p;
    fvm.primMax[i] = rho; fvm.primMax[n + i] = u; fvm.primMax[2 * n + i] = v; fvm.primMax[3 * n + i] = w; fvm.primMax[4 * n + i] = p;
  }
  for (let i: i32 = 0; i < 5 * n; i += 1) {
    fvm.gradX[i] = 0.0; fvm.gradY[i] = 0.0; fvm.gradZ[i] = 0.0; fvm.limiterPhi[i] = 1.0;
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let sx: f64 = area * fvm.intNx[f]; let sy: f64 = area * fvm.intNy[f]; let sz: f64 = area * fvm.intNz[f];
    for (let m: i32 = 0; m < 5; m += 1) {
      let base: i32 = m * n;
      let qL: f64 = fvm.primBuf[base + iL]; let qR: f64 = fvm.primBuf[base + iR];
      let qF: f64 = 0.5 * (qL + qR);
      fvm.gradX[base + iL] += qF * sx; fvm.gradY[base + iL] += qF * sy; fvm.gradZ[base + iL] += qF * sz;
      fvm.gradX[base + iR] -= qF * sx; fvm.gradY[base + iR] -= qF * sy; fvm.gradZ[base + iR] -= qF * sz;
      if (qR < fvm.primMin[base + iL]) fvm.primMin[base + iL] = qR;
      if (qR > fvm.primMax[base + iL]) fvm.primMax[base + iL] = qR;
      if (qL < fvm.primMin[base + iR]) fvm.primMin[base + iR] = qL;
      if (qL > fvm.primMax[base + iR]) fvm.primMax[base + iR] = qL;
    }
  }
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let area: f64 = fvm.bndArea[f];
    let sx: f64 = area * fvm.bndNx[f]; let sy: f64 = area * fvm.bndNy[f]; let sz: f64 = area * fvm.bndNz[f];
    for (let m: i32 = 0; m < 5; m += 1) {
      let idx: i32 = m * n + iC;
      let qF: f64 = fvm.primBuf[idx];
      fvm.gradX[idx] += qF * sx; fvm.gradY[idx] += qF * sy; fvm.gradZ[idx] += qF * sz;
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let invV: f64 = 1.0 / fvm.volumes[i];
    for (let m: i32 = 0; m < 5; m += 1) {
      let idx: i32 = m * n + i;
      fvm.gradX[idx] *= invV; fvm.gradY[idx] *= invV; fvm.gradZ[idx] *= invV;
    }
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let dxL: f64 = fvm.intCx[f] - fvm.cx[iL]; let dyL: f64 = fvm.intCy[f] - fvm.cy[iL]; let dzL: f64 = fvm.intCz[f] - fvm.cz[iL];
    let dxR: f64 = fvm.intCx[f] - fvm.cx[iR]; let dyR: f64 = fvm.intCy[f] - fvm.cy[iR]; let dzR: f64 = fvm.intCz[f] - fvm.cz[iR];
    for (let m: i32 = 0; m < 5; m += 1) {
      let base: i32 = m * n;
      let idxL: i32 = base + iL;
      let dqL: f64 = fvm.gradX[idxL] * dxL + fvm.gradY[idxL] * dyL + fvm.gradZ[idxL] * dzL;
      if (dqL > 1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMax[idxL] - fvm.primBuf[idxL]) / dqL));
        if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
      } else if (dqL < -1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMin[idxL] - fvm.primBuf[idxL]) / dqL));
        if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
      }
      let idxR: i32 = base + iR;
      let dqR: f64 = fvm.gradX[idxR] * dxR + fvm.gradY[idxR] * dyR + fvm.gradZ[idxR] * dzR;
      if (dqR > 1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMax[idxR] - fvm.primBuf[idxR]) / dqR));
        if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
      } else if (dqR < -1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMin[idxR] - fvm.primBuf[idxR]) / dqR));
        if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
      }
    }
  }
}

@no_gc
fn fvmReconstructMuscl(
  fvm: ptr<UnstructuredFvmSolver>,
  state: ptr<f64>,
  cellIdx: i32,
  fcx: f64, fcy: f64, fcz: f64,
  invGm1: f64,
  out5: ptr<f64>
): void {
  let n: i32 = fvm.numCells;
  let dx: f64 = fcx - fvm.cx[cellIdx]; let dy: f64 = fcy - fvm.cy[cellIdx]; let dz: f64 = fcz - fvm.cz[cellIdx];
  let idx0: i32 = cellIdx;
  let idx1: i32 = n + cellIdx;
  let idx2: i32 = 2 * n + cellIdx;
  let idx3: i32 = 3 * n + cellIdx;
  let idx4: i32 = 4 * n + cellIdx;
  let rho: f64 = fvm.primBuf[idx0] + fvm.limiterPhi[idx0] * (fvm.gradX[idx0] * dx + fvm.gradY[idx0] * dy + fvm.gradZ[idx0] * dz);
  let u: f64 = fvm.primBuf[idx1] + fvm.limiterPhi[idx1] * (fvm.gradX[idx1] * dx + fvm.gradY[idx1] * dy + fvm.gradZ[idx1] * dz);
  let v: f64 = fvm.primBuf[idx2] + fvm.limiterPhi[idx2] * (fvm.gradX[idx2] * dx + fvm.gradY[idx2] * dy + fvm.gradZ[idx2] * dz);
  let w: f64 = fvm.primBuf[idx3] + fvm.limiterPhi[idx3] * (fvm.gradX[idx3] * dx + fvm.gradY[idx3] * dy + fvm.gradZ[idx3] * dz);
  let p: f64 = fvm.primBuf[idx4] + fvm.limiterPhi[idx4] * (fvm.gradX[idx4] * dx + fvm.gradY[idx4] * dy + fvm.gradZ[idx4] * dz);
  if (rho > FVM_MIN_DENSITY && p > FVM_MIN_PRESSURE) {
    out5[0] = rho; out5[1] = rho * u; out5[2] = rho * v; out5[3] = rho * w;
    out5[4] = p * invGm1 + 0.5 * rho * (u * u + v * v + w * w);
  } else {
    for (let m: i32 = 0; m < 5; m += 1) out5[m] = state[m * n + cellIdx];
  }
}

@no_gc
export fn fvmComputeResidualKernel(fvm: ptr<UnstructuredFvmSolver>, state: ptr<f64>, rhsOut: ptr<f64>): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  let invGm1: f64 = 1.0 / gm1;
  let useMuscl: bool = fvm.reconstructionOrder == 2;
  if (useMuscl) fvmComputeGreenGaussGradientsKernel(fvm, state);

  let useHllc: bool = false;
  match (fvm.fluxKind) {
    Hllc => { useHllc = true; },
    _ => { useHllc = false; }
  }

  for (let i: i32 = 0; i < 5 * n; i += 1) rhsOut[i] = 0.0;

  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let nx: f64 = fvm.intNx[f]; let ny: f64 = fvm.intNy[f]; let nz: f64 = fvm.intNz[f];
    if (useMuscl) {
      fvmReconstructMuscl(fvm, state, iL, fvm.intCx[f], fvm.intCy[f], fvm.intCz[f], invGm1, fvm.uLBuf);
      fvmReconstructMuscl(fvm, state, iR, fvm.intCx[f], fvm.intCy[f], fvm.intCz[f], invGm1, fvm.uRBuf);
    } else {
      for (let m: i32 = 0; m < 5; m += 1) {
        fvm.uLBuf[m] = state[m * n + iL];
        fvm.uRBuf[m] = state[m * n + iR];
      }
    }
    if (useHllc) eulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    else eulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    for (let m: i32 = 0; m < 5; m += 1) {
      let fluxA: f64 = fvm.fluxBuf[m] * area;
      rhsOut[m * n + iL] -= fluxA;
      rhsOut[m * n + iR] += fluxA;
    }
  }

  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let area: f64 = fvm.bndArea[f];
    let nx: f64 = fvm.bndNx[f]; let ny: f64 = fvm.bndNy[f]; let nz: f64 = fvm.bndNz[f];
    let bc: i32 = fvm.bndKind[f] as i32;
    for (let m: i32 = 0; m < 5; m += 1) fvm.uLBuf[m] = state[m * n + iC];

    if (bc == 1) { // SlipWall
      let rqn: f64 = fvm.uLBuf[1] * nx + fvm.uLBuf[2] * ny + fvm.uLBuf[3] * nz;
      fvm.uRBuf[0] = fvm.uLBuf[0];
      fvm.uRBuf[1] = fvm.uLBuf[1] - 2.0 * rqn * nx;
      fvm.uRBuf[2] = fvm.uLBuf[2] - 2.0 * rqn * ny;
      fvm.uRBuf[3] = fvm.uLBuf[3] - 2.0 * rqn * nz;
      fvm.uRBuf[4] = fvm.uLBuf[4];
    } else if (bc == 4) { // NoSlipWall
      fvm.uRBuf[0] = fvm.uLBuf[0];
      fvm.uRBuf[1] = -fvm.uLBuf[1];
      fvm.uRBuf[2] = -fvm.uLBuf[2];
      fvm.uRBuf[3] = -fvm.uLBuf[3];
      fvm.uRBuf[4] = fvm.uLBuf[4];
    } else if (bc == 2 && (fvm.hasInlet || fvm.hasFarfield)) { // Inlet
      let src: ptr<f64> = fvm.hasInlet ? fvm.inletCons : fvm.farfieldCons;
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = src[m];
    } else if (bc == 3 && fvm.hasOutletPressure) { // Outlet
      let rho: f64 = fmax(fvm.uLBuf[0], FVM_MIN_DENSITY);
      let u: f64 = fvm.uLBuf[1] / rho; let v: f64 = fvm.uLBuf[2] / rho; let w: f64 = fvm.uLBuf[3] / rho;
      let ke: f64 = 0.5 * rho * (u * u + v * v + w * w);
      let pInt: f64 = fmax(gm1 * (fvm.uLBuf[4] - ke), FVM_MIN_PRESSURE);
      let c: f64 = sqrtF64((fvm.gamma * pInt) / rho);
      let qn: f64 = u * nx + v * ny + w * nz;
      for (let m: i32 = 0; m < 4; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
      fvm.uRBuf[4] = qn < c ? (fvm.outletPressure * invGm1 + ke) : fvm.uLBuf[4];
    } else if (bc == 0 && fvm.hasFarfield) { // Farfield
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.farfieldCons[m];
    } else {
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
    }

    if (useHllc) eulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    else eulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + iC] -= fvm.fluxBuf[m] * area;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    let invV: f64 = 1.0 / fvm.volumes[i];
    for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + i] *= invV;
  }
}

@no_gc
export fn fvmComputeMaxResidualKernel(fvm: ptr<UnstructuredFvmSolver>): f64 {
  fvmComputeResidualKernel(fvm, fvm.state, fvm.rhs);
  let maxRes: f64 = 0.0;
  let tot: i32 = 5 * fvm.numCells;
  for (let i: i32 = 0; i < tot; i += 1) {
    let a: f64 = fabs(fvm.rhs[i]);
    if (a > maxRes) maxRes = a;
  }
  return maxRes;
}

@no_gc
export fn fvmComputeCflKernel(fvm: ptr<UnstructuredFvmSolver>, cfl: f64): f64 {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  for (let i: i32 = 0; i < n; i += 1) {
    fvm.spectralRadius[i] = 0.0;
    let rho: f64 = fmax(fvm.rho[i], FVM_MIN_DENSITY);
    let u: f64 = fvm.rhoU[i] / rho; let v: f64 = fvm.rhoV[i] / rho; let w: f64 = fvm.rhoW[i] / rho;
    let p: f64 = fmax(gm1 * (fvm.rhoE[i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    let c: f64 = sqrtF64((fvm.gamma * p) / rho);
    fvm.primBuf[i] = u; fvm.primBuf[n + i] = v; fvm.primBuf[2 * n + i] = w; fvm.primBuf[3 * n + i] = c;
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let nx: f64 = fvm.intNx[f]; let ny: f64 = fvm.intNy[f]; let nz: f64 = fvm.intNz[f];
    let qnL: f64 = fabs(fvm.primBuf[iL] * nx + fvm.primBuf[n + iL] * ny + fvm.primBuf[2 * n + iL] * nz);
    let qnR: f64 = fabs(fvm.primBuf[iR] * nx + fvm.primBuf[n + iR] * ny + fvm.primBuf[2 * n + iR] * nz);
    fvm.spectralRadius[iL] += (qnL + fvm.primBuf[3 * n + iL]) * area;
    fvm.spectralRadius[iR] += (qnR + fvm.primBuf[3 * n + iR]) * area;
  }
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let qn: f64 = fabs(fvm.primBuf[iC] * fvm.bndNx[f] + fvm.primBuf[n + iC] * fvm.bndNy[f] + fvm.primBuf[2 * n + iC] * fvm.bndNz[f]);
    fvm.spectralRadius[iC] += (qn + fvm.primBuf[3 * n + iC]) * fvm.bndArea[f];
  }
  let dtMin: f64 = 1.0e30;
  for (let i: i32 = 0; i < n; i += 1) {
    let dtCell: f64 = (cfl * fvm.volumes[i]) / fmax(fvm.spectralRadius[i], 1.0e-12);
    if (dtCell < dtMin) dtMin = dtCell;
  }
  return isFiniteF64(dtMin) ? dtMin : 1.0e-6;
}

@no_gc
fn fvmEnforcePositivityKernel(n: i32, gamma: f64, state: ptr<f64>): void {
  let invGm1: f64 = 1.0 / (gamma - 1.0);
  for (let i: i32 = 0; i < n; i += 1) {
    let rho: f64 = state[i];
    if (rho < FVM_MIN_DENSITY) { rho = FVM_MIN_DENSITY; state[i] = rho; }
    let ru: f64 = state[n + i]; let rv: f64 = state[2 * n + i]; let rw: f64 = state[3 * n + i];
    let minE: f64 = (0.5 * (ru * ru + rv * rv + rw * rw)) / rho + FVM_MIN_PRESSURE * invGm1;
    if (state[4 * n + i] < minE) state[4 * n + i] = minE;
  }
}

@no_gc
export fn fvmStepSspRk3Kernel(fvm: ptr<UnstructuredFvmSolver>, dt: f64): void {
  let n: i32 = fvm.numCells;
  let len: i32 = 5 * n;
  for (let i: i32 = 0; i < len; i += 1) fvm.u0[i] = fvm.state[i];

  fvmComputeResidualKernel(fvm, fvm.u0, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.u1[i] = fvm.u0[i] + dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.u1);

  fvmComputeResidualKernel(fvm, fvm.u1, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.state[i] = 0.75 * fvm.u0[i] + 0.25 * fvm.u1[i] + 0.25 * dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.state);

  fvmComputeResidualKernel(fvm, fvm.state, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.state[i] = (1.0 / 3.0) * fvm.u0[i] + (2.0 / 3.0) * fvm.state[i] + (2.0 / 3.0) * dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.state);
}

@no_gc
export fn fvmComputeWallForcesKernel(
  fvm: ptr<UnstructuredFvmSolver>,
  outFx: ptr<f64>, outFy: ptr<f64>, outFz: ptr<f64>
): void {
  let gm1: f64 = fvm.gamma - 1.0;
  let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let bc: i32 = fvm.bndKind[f] as i32;
    if (bc != 1 && bc != 4) continue;
    let iC: i32 = fvm.bndCell[f];
    let rho: f64 = fmax(fvm.rho[iC], FVM_MIN_DENSITY);
    let u: f64 = fvm.rhoU[iC] / rho; let v: f64 = fvm.rhoV[iC] / rho; let w: f64 = fvm.rhoW[iC] / rho;
    let p: f64 = fmax(gm1 * (fvm.rhoE[iC] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    let pA: f64 = p * fvm.bndArea[f];
    fx += pA * fvm.bndNx[f]; fy += pA * fvm.bndNy[f]; fz += pA * fvm.bndNz[f];
  }
  outFx[0] = fx; outFy[0] = fy; outFz[0] = fz;
}

// ============================================================================
// 5D. Non-Intrusive Least-Squares Shadowing (NilssAdjointSolver)
// ============================================================================

@no_gc
export fn modifiedGramSchmidtQRKernel(
  n: i32,
  m: i32,
  colsNm: ptr<f64>, // column-major: m columns of length n
  outQNm: ptr<f64>, // column-major: m columns of length n
  outRMm: ptr<f64>  // row-major m x m
): void {
  for (let i: i32 = 0; i < m * m; i += 1) outRMm[i] = 0.0;
  for (let j: i32 = 0; j < m; j += 1) {
    let qj: ptr<f64> = ((outQNm as usize) + ((j * n * 8) as usize)) as ptr<f64>;
    let cj: ptr<f64> = ((colsNm as usize) + ((j * n * 8) as usize)) as ptr<f64>;
    for (let k: i32 = 0; k < n; k += 1) qj[k] = cj[k];

    // Two-pass Kahan-Parlett MGS
    for (let pass: i32 = 0; pass < 2; pass += 1) {
      for (let i: i32 = 0; i < j; i += 1) {
        let qi: ptr<f64> = ((outQNm as usize) + ((i * n * 8) as usize)) as ptr<f64>;
        let r: f64 = dotF64(n, qi, qj);
        outRMm[i * m + j] += r;
        for (let k: i32 = 0; k < n; k += 1) qj[k] -= r * qi[k];
      }
    }

    let rjj: f64 = sqrtF64(dotF64(n, qj, qj));
    outRMm[j * m + j] = rjj;
    if (rjj > 1.0e-15) {
      let inv: f64 = 1.0 / rjj;
      for (let k: i32 = 0; k < n; k += 1) qj[k] *= inv;
    } else if (j < n) {
      for (let k: i32 = 0; k < n; k += 1) qj[k] = 0.0;
      qj[j] = 1.0;
    }
  }
}

@no_gc
fn nilssInvertMatrixKernel(m: i32, aMm: ptr<f64>, invOutMm: ptr<f64>, luWork: ptr<f64>, piv: ptr<i32>, rhs: ptr<f64>, sol: ptr<f64>): void {
  for (let i: i32 = 0; i < m * m; i += 1) { luWork[i] = aMm[i]; invOutMm[i] = 0.0; }
  if (!luFactorF64(m, luWork, piv)) return;
  for (let col: i32 = 0; col < m; col += 1) {
    for (let r: i32 = 0; r < m; r += 1) rhs[r] = r == col ? 1.0 : 0.0;
    luSolveF64(m, luWork, piv, rhs, sol);
    for (let r: i32 = 0; r < m; r += 1) invOutMm[r * m + col] = sol[r];
  }
}

@no_gc
fn nilssMatMulKernel(m: i32, a: ptr<f64>, b: ptr<f64>, c: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[k * m + j];
      c[i * m + j] = s;
    }
  }
}

@no_gc
fn nilssMatMulTransBKernel(m: i32, a: ptr<f64>, b: ptr<f64>, c: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[j * m + k];
      c[i * m + j] = s;
    }
  }
}

@no_gc
fn nilssMatVecKernel(m: i32, a: ptr<f64>, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let s: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) s += a[i * m + j] * x[j];
    y[i] = s;
  }
}

@no_gc
fn nilssMatTransVecKernel(m: i32, a: ptr<f64>, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let s: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) s += a[j * m + i] * x[j];
    y[i] = s;
  }
}

@no_gc
export fn solveBlockTridiagonalKernel(
  nBlocks: i32,
  m: i32,
  lBlocks: ptr<f64>, // nBlocks * m * m
  dBlocks: ptr<f64>, // nBlocks * m * m
  uBlocks: ptr<f64>, // nBlocks * m * m
  rhs: ptr<f64>,     // nBlocks * m
  outX: ptr<f64>,    // nBlocks * m
  uPrime: ptr<f64>,  // nBlocks * m * m
  yPrime: ptr<f64>,  // nBlocks * m
  workMat: ptr<f64>, // 4 * m * m
  piv: ptr<i32>,     // m
  workVec: ptr<f64>  // 4 * m
): void {
  if (nBlocks <= 0) return;
  let mm: i32 = m * m;
  let dInv: ptr<f64> = workMat;
  let luW: ptr<f64> = ((workMat as usize) + ((mm * 8) as usize)) as ptr<f64>;
  let dMod: ptr<f64> = ((workMat as usize) + ((2 * mm * 8) as usize)) as ptr<f64>;
  let tmpMat: ptr<f64> = ((workMat as usize) + ((3 * mm * 8) as usize)) as ptr<f64>;
  let rhsW: ptr<f64> = workVec;
  let solW: ptr<f64> = ((workVec as usize) + ((m * 8) as usize)) as ptr<f64>;
  let tmpVec: ptr<f64> = ((workVec as usize) + ((2 * m * 8) as usize)) as ptr<f64>;
  let rhsMod: ptr<f64> = ((workVec as usize) + ((3 * m * 8) as usize)) as ptr<f64>;

  nilssInvertMatrixKernel(m, dBlocks, dInv, luW, piv, rhsW, solW);
  if (nBlocks > 1) nilssMatMulKernel(m, dInv, uBlocks, uPrime);
  nilssMatVecKernel(m, dInv, rhs, yPrime);

  for (let i: i32 = 1; i < nBlocks; i += 1) {
    let di: ptr<f64> = ((dBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let li: ptr<f64> = ((lBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ui: ptr<f64> = ((uBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let uPrev: ptr<f64> = ((uPrime as usize) + (((i - 1) * mm * 8) as usize)) as ptr<f64>;
    let uCur: ptr<f64> = ((uPrime as usize) + ((i * mm * 8) as usize)) as ptr<f64>;

    nilssMatMulKernel(m, li, uPrev, tmpMat);
    for (let k: i32 = 0; k < mm; k += 1) dMod[k] = di[k] - tmpMat[k];
    nilssInvertMatrixKernel(m, dMod, dInv, luW, piv, rhsW, solW);
    if (i < nBlocks - 1) nilssMatMulKernel(m, dInv, ui, uCur);

    let rCur: ptr<f64> = ((rhs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let yPrev: ptr<f64> = ((yPrime as usize) + (((i - 1) * m * 8) as usize)) as ptr<f64>;
    let yCur: ptr<f64> = ((yPrime as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, li, yPrev, tmpVec);
    for (let k: i32 = 0; k < m; k += 1) rhsMod[k] = rCur[k] - tmpVec[k];
    nilssMatVecKernel(m, dInv, rhsMod, yCur);
  }

  let lastOff: i32 = (nBlocks - 1) * m;
  for (let k: i32 = 0; k < m; k += 1) outX[lastOff + k] = yPrime[lastOff + k];

  let i: i32 = nBlocks - 2;
  while (i >= 0) {
    let uCur: ptr<f64> = ((uPrime as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let xNext: ptr<f64> = ((outX as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
    let xCur: ptr<f64> = ((outX as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let yCur: ptr<f64> = ((yPrime as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, uCur, xNext, tmpVec);
    for (let k: i32 = 0; k < m; k += 1) xCur[k] = yCur[k] - tmpVec[k];
    i -= 1;
  }
}

export struct NilssResult {
  sensitivity: f64;
  meanObjective: f64;
  maxWeightNorm: f64;
  continuityResidual: f64;
  totalTime: f64;
  lyapunovExponents: ptr<f64>;
  shadowingWeights: ptr<f64>; // K * M
}

export struct NilssAdjointSolver {
  stateDim: i32;
  numSegments: i32;
  stepsPerSegment: i32;
  dt: f64;
  numHomogeneous: i32;
  projectOrthogonalToFlow: bool;
  regularization: f64;
  rngState: u32;

  // Tangent workspace
  wCols: ptr<f64>;     // M * N
  wPerpCols: ptr<f64>; // M * N
  qNextCols: ptr<f64>; // M * N
  vStar: ptr<f64>;     // N
  vPerp: ptr<f64>;     // N

  // Per-segment SoA data
  cMats: ptr<f64>;     // K * M * M
  dVecs: ptr<f64>;     // K * M
  rMats: ptr<f64>;     // K * M * M
  bVecs: ptr<f64>;     // K * M
  gStar: ptr<f64>;     // K
  gW: ptr<f64>;        // K * M
  xiStar: ptr<f64>;    // K
  xiW: ptr<f64>;       // K * M
  jEnd: ptr<f64>;      // K
  jInt: ptr<f64>;      // K
  lyapLogSum: ptr<f64>;// M
  shadowA: ptr<f64>;   // K * M
  lyapOut: ptr<f64>;   // M
  statsOut4: ptr<f64>; // [sensitivity, meanJ, maxW, contRes]

  fn create(
    pool: ptr<ScratchPool>,
    stateDim: i32,
    numSegments: i32,
    stepsPerSegment: i32,
    dt: f64,
    numHomogeneous: i32,
    projectOrthogonalToFlow: bool,
    regularization: f64,
    seed: i32
  ): ptr<NilssAdjointSolver> {
    let n: i32 = stateDim > 0 ? stateDim : 1;
    let kSeg: i32 = numSegments > 0 ? numSegments : 1;
    let maxM: i32 = projectOrthogonalToFlow ? (n > 1 ? n - 1 : 1) : n;
    let m: i32 = numHomogeneous > maxM ? maxM : (numHomogeneous > 0 ? numHomogeneous : 1);

    let s: ptr<NilssAdjointSolver> = pool.allocBytes(sizeof(NilssAdjointSolver) as i32) as ptr<NilssAdjointSolver>;
    s.stateDim = n;
    s.numSegments = kSeg;
    s.stepsPerSegment = stepsPerSegment > 0 ? stepsPerSegment : 1;
    s.dt = dt > 0.0 ? dt : 1.0;
    s.numHomogeneous = m;
    s.projectOrthogonalToFlow = projectOrthogonalToFlow;
    s.regularization = regularization >= 0.0 ? regularization : 1.0e-12;
    s.rngState = seed as u32;

    s.wCols = pool.allocF64(m * n);
    s.wPerpCols = pool.allocF64(m * n);
    s.qNextCols = pool.allocF64(m * n);
    s.vStar = pool.allocF64(n);
    s.vPerp = pool.allocF64(n);

    s.cMats = pool.allocF64(kSeg * m * m);
    s.dVecs = pool.allocF64(kSeg * m);
    s.rMats = pool.allocF64(kSeg * m * m);
    s.bVecs = pool.allocF64(kSeg * m);
    s.gStar = pool.allocF64(kSeg);
    s.gW = pool.allocF64(kSeg * m);
    s.xiStar = pool.allocF64(kSeg);
    s.xiW = pool.allocF64(kSeg * m);
    s.jEnd = pool.allocF64(kSeg);
    s.jInt = pool.allocF64(kSeg);
    s.lyapLogSum = pool.allocF64(m);
    s.shadowA = pool.allocF64(kSeg * m);
    s.lyapOut = pool.allocF64(m);
    s.statsOut4 = pool.allocF64(4);
    return s;
  }

  fn initBasis(self: ptr<NilssAdjointSolver>, pool: ptr<ScratchPool>, f0Ptr: ptr<f64>): void {
    with (pool.scope()) {
      let rTmp: ptr<f64> = pool.allocF64(self.numHomogeneous * self.numHomogeneous);
      nilssInitBasisKernel(self, f0Ptr, rTmp);
    }
  }

  fn recordStep(
    self: ptr<NilssAdjointSolver>,
    pool: ptr<ScratchPool>,
    segIdx: i32,
    stepIdx: i32,
    jVal: f64,
    dJds: f64,
    gradJState: ptr<f64>,
    flowDir: ptr<f64>
  ): void {
    with (pool.scope()) {
      let wTmp: ptr<f64> = pool.allocF64(self.numHomogeneous);
      nilssRecordStepKernel(self, segIdx, stepIdx, jVal, dJds, gradJState, flowDir, wTmp);
    }
  }

  fn advanceTangents(self: ptr<NilssAdjointSolver>, nextWCols: ptr<f64>, dvState: ptr<f64>, dvParam: ptr<f64>): void {
    nilssAdvanceTangentsKernel(self, nextWCols, dvState, dvParam);
  }

  fn finalize(self: ptr<NilssAdjointSolver>, pool: ptr<ScratchPool>): NilssResult {
    with (pool.scope()) {
      let k: i32 = self.numSegments;
      let m: i32 = self.numHomogeneous;
      let mm: i32 = m * m;
      let nLam: i32 = k > 1 ? (k - 1) : 1;

      let cInv: ptr<f64> = pool.allocF64(k * mm);
      let cInvD: ptr<f64> = pool.allocF64(k * m);
      let blockL: ptr<f64> = pool.allocF64(nLam * mm);
      let blockD: ptr<f64> = pool.allocF64(nLam * mm);
      let blockU: ptr<f64> = pool.allocF64(nLam * mm);
      let blockRhs: ptr<f64> = pool.allocF64(nLam * m);
      let lam: ptr<f64> = pool.allocF64(nLam * m);
      let uPrime: ptr<f64> = pool.allocF64(nLam * mm);
      let yPrime: ptr<f64> = pool.allocF64(nLam * m);
      let workMat: ptr<f64> = pool.allocF64(4 * mm);
      let piv: ptr<i32> = pool.allocI32(m);
      let workVec: ptr<f64> = pool.allocF64(4 * m);

      let st: ptr<f64> = self.statsOut4;
      nilssFinalizeKernel(
        self, cInv, cInvD, blockL, blockD, blockU, blockRhs, lam,
        uPrime, yPrime, workMat, piv, workVec,
        st,
        ((st as usize) + (8 as usize)) as ptr<f64>,
        ((st as usize) + (16 as usize)) as ptr<f64>,
        ((st as usize) + (24 as usize)) as ptr<f64>
      );
    }

    return NilssResult {
      sensitivity: self.statsOut4[0],
      meanObjective: self.statsOut4[1],
      maxWeightNorm: self.statsOut4[2],
      continuityResidual: self.statsOut4[3],
      totalTime: (self.numSegments * self.stepsPerSegment as f64) * self.dt,
      lyapunovExponents: self.lyapOut,
      shadowingWeights: self.shadowA,
    };
  }
}

@no_gc
fn nilssNextRand(s: ptr<NilssAdjointSolver>): f64 {
  let a: u32 = s.rngState + (0x6d2b79f5 as u32);
  s.rngState = a;
  let t: u32 = (a ^ (a >> (15 as u32))) * ((1 as u32) | a);
  t = (t + (t ^ (t >> (7 as u32))) * ((61 as u32) | t)) ^ t;
  let r: u32 = t ^ (t >> (14 as u32));
  return (r as f64) / 4294967296.0;
}

@no_gc
fn nilssProjectOrthogonal(n: i32, v: ptr<f64>, dir: ptr<f64>, dirNormSq: f64, out: ptr<f64>): void {
  if (dirNormSq <= 1.0e-30) {
    for (let i: i32 = 0; i < n; i += 1) out[i] = v[i];
    return;
  }
  let alpha: f64 = dotF64(n, v, dir) / dirNormSq;
  for (let i: i32 = 0; i < n; i += 1) out[i] = v[i] - alpha * dir[i];
}

@no_gc
export fn nilssInitBasisKernel(s: ptr<NilssAdjointSolver>, f0Ptr: ptr<f64>, rTmpMm: ptr<f64>): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  for (let col: i32 = 0; col < m; col += 1) {
    let off: i32 = col * n;
    for (let i: i32 = 0; i < n; i += 1) s.wPerpCols[off + i] = nilssNextRand(s) - 0.5;
    if (s.projectOrthogonalToFlow && (f0Ptr as usize) != 0) {
      let f0Sq: f64 = dotF64(n, f0Ptr, f0Ptr);
      let cPtr: ptr<f64> = ((s.wPerpCols as usize) + ((off * 8) as usize)) as ptr<f64>;
      nilssProjectOrthogonal(n, cPtr, f0Ptr, f0Sq, cPtr);
    }
  }
  modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.wCols, rTmpMm);
  for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = 0.0;
  for (let i: i32 = 0; i < s.numSegments * m * m; i += 1) s.cMats[i] = 0.0;
  for (let i: i32 = 0; i < s.numSegments * m; i += 1) { s.dVecs[i] = 0.0; s.gW[i] = 0.0; s.xiW[i] = 0.0; }
  for (let i: i32 = 0; i < s.numSegments; i += 1) { s.gStar[i] = 0.0; s.xiStar[i] = 0.0; s.jEnd[i] = 0.0; s.jInt[i] = 0.0; }
  for (let i: i32 = 0; i < m; i += 1) s.lyapLogSum[i] = 0.0;
}

@no_gc
export fn nilssRecordStepKernel(
  s: ptr<NilssAdjointSolver>,
  segIdx: i32,
  stepIdx: i32,
  jVal: f64,
  dJds: f64,
  gradJState: ptr<f64>,
  flowDir: ptr<f64>,
  wTmpM: ptr<f64>
): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  let L: i32 = s.stepsPerSegment;
  let weight: f64 = (stepIdx == 0 || stepIdx == L) ? (0.5 * s.dt) : s.dt;

  let hasFlow: bool = s.projectOrthogonalToFlow && (flowDir as usize) != 0;
  let fNormSq: f64 = hasFlow ? dotF64(n, flowDir, flowDir) : 0.0;

  for (let p: i32 = 0; p < m; p += 1) {
    let wSrc: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    let wDst: ptr<f64> = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    if (hasFlow) nilssProjectOrthogonal(n, wSrc, flowDir, fNormSq, wDst);
    else for (let k: i32 = 0; k < n; k += 1) wDst[k] = wSrc[k];
  }
  if (hasFlow) nilssProjectOrthogonal(n, s.vStar, flowDir, fNormSq, s.vPerp);
  else for (let k: i32 = 0; k < n; k += 1) s.vPerp[k] = s.vStar[k];

  let cOff: i32 = segIdx * m * m;
  let dOff: i32 = segIdx * m;
  for (let p: i32 = 0; p < m; p += 1) {
    let wp: ptr<f64> = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    for (let q: i32 = p; q < m; q += 1) {
      let wq: ptr<f64> = ((s.wPerpCols as usize) + ((q * n * 8) as usize)) as ptr<f64>;
      let val: f64 = dotF64(n, wp, wq) * weight;
      s.cMats[cOff + p * m + q] += val;
      if (p != q) s.cMats[cOff + q * m + p] += val;
    }
    s.dVecs[dOff + p] += dotF64(n, wp, s.vPerp) * weight;
  }

  s.jInt[segIdx] += jVal * weight;
  let dJduV: f64 = (gradJState as usize) != 0 ? dotF64(n, gradJState, s.vStar) : 0.0;
  s.gStar[segIdx] += (dJduV + dJds) * weight;
  if ((gradJState as usize) != 0) {
    for (let p: i32 = 0; p < m; p += 1) {
      let wp: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
      s.gW[dOff + p] += dotF64(n, gradJState, wp) * weight;
    }
  }

  if (stepIdx == L) {
    s.jEnd[segIdx] = jVal;
    if (hasFlow && fNormSq > 1.0e-30) {
      s.xiStar[segIdx] = dotF64(n, s.vStar, flowDir) / fNormSq;
      for (let p: i32 = 0; p < m; p += 1) {
        let wp: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
        s.xiW[dOff + p] = dotF64(n, wp, flowDir) / fNormSq;
      }
    } else {
      s.xiStar[segIdx] = 0.0;
      for (let p: i32 = 0; p < m; p += 1) s.xiW[dOff + p] = 0.0;
    }

    let rSeg: ptr<f64> = ((s.rMats as usize) + ((cOff * 8) as usize)) as ptr<f64>;
    modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.qNextCols, rSeg);
    for (let p: i32 = 0; p < m; p += 1) {
      let rpp: f64 = fabs(rSeg[p * m + p]);
      if (rpp > 1.0e-300) s.lyapLogSum[p] += logF64(rpp);
    }

    // Project v*_perp onto Q_{seg+1}: b_{seg+1} = Q^T v*_perp; v_{seg+1} = v*_perp - Q b_{seg+1}
    for (let k: i32 = 0; k < n; k += 1) s.vStar[k] = s.vPerp[k];
    for (let p: i32 = 0; p < m; p += 1) {
      let qp: ptr<f64> = ((s.qNextCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
      let bm: f64 = dotF64(n, qp, s.vPerp);
      s.bVecs[dOff + p] = bm;
      for (let k: i32 = 0; k < n; k += 1) s.vStar[k] -= bm * qp[k];
    }
    for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = s.qNextCols[k];
    for (let p: i32 = 0; p < m; p += 1) s.cMats[cOff + p * m + p] += s.regularization;
  }
}

@no_gc
export fn nilssAdvanceTangentsKernel(
  s: ptr<NilssAdjointSolver>,
  nextWCols: ptr<f64>,
  dvState: ptr<f64>,
  dvParam: ptr<f64>
): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = nextWCols[k];
  for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = dvState[i] + dvParam[i];
}

@no_gc
export fn nilssFinalizeKernel(
  s: ptr<NilssAdjointSolver>,
  cInv: ptr<f64>,
  cInvD: ptr<f64>,
  blockL: ptr<f64>,
  blockD: ptr<f64>,
  blockU: ptr<f64>,
  blockRhs: ptr<f64>,
  lam: ptr<f64>,
  uPrime: ptr<f64>,
  yPrime: ptr<f64>,
  workMat: ptr<f64>,
  piv: ptr<i32>,
  workVec: ptr<f64>,
  outSensitivity: ptr<f64>,
  outMeanObjective: ptr<f64>,
  outMaxWeightNorm: ptr<f64>,
  outContinuityResidual: ptr<f64>
): void {
  let kSeg: i32 = s.numSegments;
  let m: i32 = s.numHomogeneous;
  let mm: i32 = m * m;
  let luW: ptr<f64> = ((workMat as usize) + ((mm * 8) as usize)) as ptr<f64>;
  let tmpMat: ptr<f64> = ((workMat as usize) + ((2 * mm * 8) as usize)) as ptr<f64>;
  let tmpMat2: ptr<f64> = ((workMat as usize) + ((3 * mm * 8) as usize)) as ptr<f64>;
  let rhsW: ptr<f64> = workVec;
  let solW: ptr<f64> = ((workVec as usize) + ((m * 8) as usize)) as ptr<f64>;
  let tmpVec: ptr<f64> = ((workVec as usize) + ((2 * m * 8) as usize)) as ptr<f64>;
  let tmpVec2: ptr<f64> = ((workVec as usize) + ((3 * m * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ci: ptr<f64> = ((s.cMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ciInv: ptr<f64> = ((cInv as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let di: ptr<f64> = ((s.dVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let cid: ptr<f64> = ((cInvD as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssInvertMatrixKernel(m, ci, ciInv, luW, piv, rhsW, solW);
    nilssMatVecKernel(m, ciInv, di, cid);
  }

  if (kSeg == 1) {
    for (let p: i32 = 0; p < m; p += 1) s.shadowA[p] = -cInvD[p];
  } else {
    let nLam: i32 = kSeg - 1;
    for (let i: i32 = 0; i < nLam * mm; i += 1) { blockL[i] = 0.0; blockU[i] = 0.0; }
    for (let i: i32 = 0; i < nLam; i += 1) {
      let r1: ptr<f64> = ((s.rMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      let b1: ptr<f64> = ((s.bVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      let ciInv: ptr<f64> = ((cInv as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      let ci1Inv: ptr<f64> = ((cInv as usize) + (((i + 1) * mm * 8) as usize)) as ptr<f64>;

      nilssMatMulKernel(m, r1, ciInv, tmpMat);         // R_{i+1} C_i^{-1}
      nilssMatMulTransBKernel(m, tmpMat, r1, tmpMat2); // R_{i+1} C_i^{-1} R_{i+1}^T

      let bd: ptr<f64> = ((blockD as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      for (let k: i32 = 0; k < mm; k += 1) bd[k] = tmpMat2[k] + ci1Inv[k];

      if (i > 0) {
        let bl: ptr<f64> = ((blockL as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
        for (let k: i32 = 0; k < mm; k += 1) bl[k] = -tmpMat[k];
      }
      if (i < nLam - 1) {
        let r2: ptr<f64> = ((s.rMats as usize) + (((i + 1) * mm * 8) as usize)) as ptr<f64>;
        let bu: ptr<f64> = ((blockU as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
        nilssMatMulTransBKernel(m, ci1Inv, r2, tmpMat2);
        for (let k: i32 = 0; k < mm; k += 1) bu[k] = -tmpMat2[k];
      }

      let cidi: ptr<f64> = ((cInvD as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      let cidNext: ptr<f64> = ((cInvD as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
      nilssMatVecKernel(m, r1, cidi, tmpVec);
      let br: ptr<f64> = ((blockRhs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      for (let p: i32 = 0; p < m; p += 1) br[p] = b1[p] - tmpVec[p] + cidNext[p];
    }

    solveBlockTridiagonalKernel(nLam, m, blockL, blockD, blockU, blockRhs, lam, uPrime, yPrime, workMat, piv, workVec);

    for (let j: i32 = 0; j < kSeg; j += 1) {
      let dj: ptr<f64> = ((s.dVecs as usize) + ((j * m * 8) as usize)) as ptr<f64>;
      for (let p: i32 = 0; p < m; p += 1) tmpVec[p] = dj[p];
      if (j > 0) {
        let lamPrev: ptr<f64> = ((lam as usize) + (((j - 1) * m * 8) as usize)) as ptr<f64>;
        for (let p: i32 = 0; p < m; p += 1) tmpVec[p] -= lamPrev[p];
      }
      if (j < kSeg - 1) {
        let rj: ptr<f64> = ((s.rMats as usize) + ((j * mm * 8) as usize)) as ptr<f64>;
        let lamCur: ptr<f64> = ((lam as usize) + ((j * m * 8) as usize)) as ptr<f64>;
        nilssMatTransVecKernel(m, rj, lamCur, tmpVec2);
        for (let p: i32 = 0; p < m; p += 1) tmpVec[p] += tmpVec2[p];
      }
      let cjInv: ptr<f64> = ((cInv as usize) + ((j * mm * 8) as usize)) as ptr<f64>;
      let aj: ptr<f64> = ((s.shadowA as usize) + ((j * m * 8) as usize)) as ptr<f64>;
      nilssMatVecKernel(m, cjInv, tmpVec, aj);
      for (let p: i32 = 0; p < m; p += 1) aj[p] = -aj[p];
    }
  }

  let contRes: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg - 1; i += 1) {
    let ri: ptr<f64> = ((s.rMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let bi: ptr<f64> = ((s.bVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let aNext: ptr<f64> = ((s.shadowA as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, ri, ai, tmpVec);
    let rSq: f64 = 0.0;
    for (let p: i32 = 0; p < m; p += 1) {
      let diff: f64 = tmpVec[p] + bi[p] - aNext[p];
      rSq += diff * diff;
    }
    let rn: f64 = sqrtF64(rSq);
    if (rn > contRes) contRes = rn;
  }

  let maxW: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let wn: f64 = sqrtF64(dotF64(m, ai, ai));
    if (wn > maxW) maxW = wn;
  }

  let totalTime: f64 = ((kSeg * s.stepsPerSegment) as f64) * s.dt;
  let totalJ: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) totalJ += s.jInt[i];
  let meanJ: f64 = totalJ / totalTime;

  let totalSens: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let gwi: ptr<f64> = ((s.gW as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let xwi: ptr<f64> = ((s.xiW as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let segGrad: f64 = s.gStar[i] + dotF64(m, gwi, ai);
    let xi: f64 = s.projectOrthogonalToFlow ? (s.xiStar[i] + dotF64(m, xwi, ai)) : 0.0;
    totalSens += segGrad + xi * (meanJ - s.jEnd[i]);
  }
  for (let p: i32 = 0; p < m; p += 1) s.lyapOut[p] = s.lyapLogSum[p] / totalTime;

  outSensitivity[0] = totalSens / totalTime;
  outMeanObjective[0] = meanJ;
  outMaxWeightNorm[0] = maxW;
  outContinuityResidual[0] = contRes;
}
