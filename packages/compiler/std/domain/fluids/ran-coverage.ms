// SPDX-License-Identifier: AGPL-3.0-or-later
// 5G/LTE RAN Coverage & Antenna Tilt Optimization (re-exported by std/domain/fluids/frac-ran-loaders.ms).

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
// 2. 5G/LTE RAN Coverage & Antenna Tilt Optimization (RanCoverageSolver)
// ============================================================================

export struct RayAabbHit {
  tEnter: f64;
  tExit: f64;
}

@no_gc
export function intersectRayAabb(
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  minX: f64, minY: f64, minZ: f64,
  maxX: f64, maxY: f64, maxZ: f64
): RayAabbHit {
  let invX: f64 = 1.0 / (dx if fabs(dx) > 1.0e-6 else 1.0e-6);
  let invY: f64 = 1.0 / (dy if fabs(dy) > 1.0e-6 else 1.0e-6);
  let invZ: f64 = 1.0 / (dz if fabs(dz) > 1.0e-6 else 1.0e-6);

  let t0x: f64 = (minX - ox) * invX; let t1x: f64 = (maxX - ox) * invX;
  let t0y: f64 = (minY - oy) * invY; let t1y: f64 = (maxY - oy) * invY;
  let t0z: f64 = (minZ - oz) * invZ; let t1z: f64 = (maxZ - oz) * invZ;

  let tEnter: f64 = fmax(fmax(fmin(t0x, t1x), fmin(t0y, t1y)), fmin(t0z, t1z));
  let tExit: f64 = fmin(fmin(fmax(t0x, t1x), fmax(t0y, t1y)), fmax(t0z, t1z));
  return RayAabbHit { tEnter: tEnter, tExit: tExit };
}

@no_gc
export function compute3GppAntennaLoss(azimDeltaDeg: f64, elevDeltaDeg: f64): f64 {
  let phi3db: f64 = 65.0;
  let theta3db: f64 = 6.5;
  let aMax: f64 = 30.0;
  let ah: f64 = -fmin(12.0 * (azimDeltaDeg / phi3db) * (azimDeltaDeg / phi3db), aMax);
  let av: f64 = -fmin(12.0 * (elevDeltaDeg / theta3db) * (elevDeltaDeg / theta3db), aMax);
  return fmin(-(ah + av), aMax);
}

@no_gc
export function computeFsplDb(distMeters: f64, freqGhz: f64): f64 {
  let dKm: f64 = fmax(0.001, distMeters / 1000.0);
  return 20.0 * log10F64(dKm) + 20.0 * log10F64(fmax(0.01, freqGhz)) + 92.45;
}

@no_gc
export function computeKnifeEdgeLossDb(nu: f64): f64 {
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

  create(
    pool: ptr<ScratchPool>,
    gridWidth: i32,
    gridHeight: i32,
    originX: f64,
    originY: f64,
    stepMeters: f64,
    rxHeightMeters: f64,
    numObstacles: i32
  ): ptr<RanCoverageSolver> {
    let gw: i32 = gridWidth if gridWidth > 0 else 1;
    let gh: i32 = gridHeight if gridHeight > 0 else 1;
    let tot: i32 = gw * gh;
    let no: i32 = numObstacles if numObstacles > 0 else 0;
    let r: ptr<RanCoverageSolver> = pool.allocBytes(sizeof(RanCoverageSolver) as i32) as ptr<RanCoverageSolver>;
    r.gridWidth = gw;
    r.gridHeight = gh;
    r.totalPoints = tot;
    r.originX = originX;
    r.originY = originY;
    r.stepMeters = stepMeters if stepMeters > 0.0 else 10.0;
    r.rxHeightMeters = rxHeightMeters if rxHeightMeters > 0.0 else 1.5;
    r.numObstacles = no;
    r.obsMinX = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.obsMinY = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.obsMinZ = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.obsMaxX = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.obsMaxY = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.obsMaxZ = pool.allocF64(no) if no > 0 else (0 as ptr<f64>);
    r.rsrpGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.pathLossGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.sinrGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.mechGrid = pool.allocU8(tot);
    r.bestRsrpGrid = pool.allocBytes(tot * 4) as ptr<f32>;
    r.bestServerGrid = pool.allocI32(tot);
    return r;
  }

  setObstacle(
    idx: i32,
    minX: f64, minY: f64, minZ: f64,
    maxX: f64, maxY: f64, maxZ: f64
  ): void {
    if (idx < 0 || idx >= this.numObstacles) return;
    this.obsMinX[idx] = minX; this.obsMinY[idx] = minY; this.obsMinZ[idx] = minZ;
    this.obsMaxX[idx] = maxX; this.obsMaxY[idx] = maxY; this.obsMaxZ[idx] = maxZ;
  }

  solveSector(
    txX: f64, txY: f64, txZ: f64,
    carrierFreqGhz: f64,
    eirpDbm: f64,
    azimuthDeg: f64,
    downTiltDeg: f64
  ): RanCoverageStats {
    return ranSolveSectorKernel(this, txX, txY, txZ, carrierFreqGhz, eirpDbm, azimuthDeg, downTiltDeg);
  }

  solveMultiSectorSinr(
    pool: ptr<ScratchPool>,
    numSectors: i32,
    txX: ptr<f64>, txY: ptr<f64>, txZ: ptr<f64>,
    freqGhz: ptr<f64>, eirpDbm: ptr<f64>, azimDeg: ptr<f64>, tiltDeg: ptr<f64>,
    thermalNoiseDbm: f64
  ): RanCoverageStats {
    let tot: i32 = this.totalPoints;
    let meanSinr: f64 = 0.0;
    let sumBest: f64 = 0.0;
    let minBest: f64 = 1.0e30;
    let maxBest: f64 = -1.0e30;
    let c95: i32 = 0;
    let c110: i32 = 0;

    with (pool.scope()) {
      let totalLinearMw: ptr<f64> = pool.allocF64(tot);
      for (let i: i32 = 0; i < tot; i += 1) {
        this.bestRsrpGrid[i] = -999.0f32;
        this.bestServerGrid[i] = -1;
        totalLinearMw[i] = 0.0;
      }
      for (let s: i32 = 0; s < numSectors; s += 1) {
        ranSolveSectorKernel(this, txX[s], txY[s], txZ[s], freqGhz[s], eirpDbm[s], azimDeg[s], tiltDeg[s]);
        for (let i: i32 = 0; i < tot; i += 1) {
          let rsrp: f64 = this.rsrpGrid[i] as f64;
          let linMw: f64 = powF64(10.0, rsrp * 0.1);
          totalLinearMw[i] += linMw;
          if (rsrp > (this.bestRsrpGrid[i] as f64)) {
            this.bestRsrpGrid[i] = rsrp as f32;
            this.bestServerGrid[i] = s;
          }
        }
      }
      let noiseMw: f64 = powF64(10.0, thermalNoiseDbm * 0.1);
      for (let i: i32 = 0; i < tot; i += 1) {
        let bestDbm: f64 = this.bestRsrpGrid[i] as f64;
        let sigMw: f64 = powF64(10.0, bestDbm * 0.1);
        let interfMw: f64 = fmax(0.0, totalLinearMw[i] - sigMw);
        let sinrDb: f64 = 10.0 * log10F64(fmax(1.0e-18, sigMw / fmax(1.0e-18, interfMw + noiseMw)));
        this.sinrGrid[i] = sinrDb as f32;
        meanSinr += sinrDb;
        sumBest += bestDbm;
        if (bestDbm < minBest) minBest = bestDbm;
        if (bestDbm > maxBest) maxBest = bestDbm;
        if (bestDbm >= -95.0) c95 += 1;
        if (bestDbm >= -110.0) c110 += 1;
      }
    }

    let nf: f64 = (tot if tot > 0 else 1) as f64;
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

  optimizeAntennaTilt(
    txX: f64, txY: f64, txZ: f64,
    carrierFreqGhz: f64,
    eirpDbm: f64,
    azimuthDeg: f64,
    minTiltDeg: f64,
    maxTiltDeg: f64,
    stepTiltDeg: f64
  ): TiltOptimResult {
    let step: f64 = stepTiltDeg if stepTiltDeg > 0.05 else 0.5;
    let bestTilt: f64 = minTiltDeg;
    let bestScore: f64 = -1.0e30;
    let bestMean: f64 = -999.0;
    let tilt: f64 = minTiltDeg;
    while (tilt <= maxTiltDeg + 1.0e-6) {
      let st: RanCoverageStats = ranSolveSectorKernel(this, txX, txY, txZ, carrierFreqGhz, eirpDbm, azimuthDeg, tilt);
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
export function ranSolveSectorKernel(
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
        mech = PropagationMechanism.DeepShadow if diffLoss > 45.0 else PropagationMechanism.Diffracted;
      }

      let rsrp: f64 = eirpDbm - totalLoss;
      r.rsrpGrid[idx] = (roundF64(rsrp * 10.0) * 0.1) as f32;
      r.pathLossGrid[idx] = (roundF64(totalLoss * 10.0) * 0.1) as f32;

      switch (mech) {
        Los => { r.mechGrid[idx] = 0u8; cLos += 1; },
        Reflected => { r.mechGrid[idx] = 1u8; },
        Diffracted => { r.mechGrid[idx] = 2u8; cDiff += 1; },
        DeepShadow => { r.mechGrid[idx] = 3u8; cShad += 1; },
        _ => { r.mechGrid[idx] = 0u8; }
      }

      sumRsrp += rsrp;
      if (rsrp < minRsrp) minRsrp = rsrp;
      if (rsrp > maxRsrp) maxRsrp = rsrp;
      if (rsrp >= -95.0) c95 += 1;
      if (rsrp >= -110.0) c110 += 1;
    }
  }

  let nf: f64 = (r.totalPoints if r.totalPoints > 0 else 1) as f64;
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

