// SPDX-License-Identifier: AGPL-3.0-or-later
// ProtectionRelay, IEEE 1584 Arc Flash, & ReliabilityAnalyzer (re-exported by std/domain/power/power-systems.ms).

// Zero-GC Power Systems & Grid Simulation Kernels:
// - PowerFlowSolver: AC Newton-Raphson & DC Power Flow with SoA Y-bus (dense + CSR)
// - DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF/LODF & Thermal-Constrained DC-OPF / AC-OPF
// - EmtSolver: Dommel Trapezoidal Companion-Circuit Electromagnetic Transients Solver
// - ProtectionRelay: Mho / Quadrilateral Distance Protection (Zone1/2/3) & IEEE 1584 Arc-Flash
// - ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 SAIFI/SAIDI/CAIDI/ENS Indices

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../alloc/arena";
import { ScratchPool } from "../../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../../linalg/linalg";
import { csrSolveLdltF64, csrSolveLuF64 } from "../../linalg/sparse_lu";
import { CsrMatrix, csrFromDense } from "../../math/sparse-matrix";
import {
  cosF64,
  fabs,
  fmax,
  fmin,
  log10F64,
  MATH_PI,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
export * from "./power-flow";

// ============================================================================
// 4. ProtectionRelay: Mho / Quadrilateral Distance & IEEE 1584 Arc Flash
// ============================================================================

export struct DistanceZoneSetting {
  zone: DistanceZone;
  characteristic: DistanceCharacteristic;
  directional: DirectionalMode;
  reachOhm: f64;
  lineAngleDeg: f64;
  rReachOhm: f64;
  delaySec: f64;

  isInside(rOhm: f64, xOhm: f64): bool {
    return distanceZoneContains(this[0], rOhm, xOhm);
  }

  distanceToBoundary(rOhm: f64, xOhm: f64): f64 {
    if (distanceZoneContains(this[0], rOhm, xOhm)) return 0.0;
    return sqrtF64(rOhm * rOhm + xOhm * xOhm) - this.reachOhm;
  }
}

@no_gc
export function distanceZoneContains(z: DistanceZoneSetting, rOhm: f64, xOhm: f64): bool {
  let thetaRad: f64 = (z.lineAngleDeg * MATH_PI) / 180.0;
  let zReach: f64 = z.reachOhm;
  let isMho: bool = false;
  switch (z.characteristic) {
    Mho => { isMho = true; },
    Quadrilateral => { isMho = false; }
  }

  let dirCode: i32 = 0;
  switch (z.directional) {
    Forward => { dirCode = 0; },
    Reverse => { dirCode = 1; },
    NonDirectional => { dirCode = 2; }
  }

  if (isMho) {
    let centerR: f64 = 0.5 * zReach * cosF64(thetaRad);
    let centerX: f64 = 0.5 * zReach * sinF64(thetaRad);
    let radius: f64 = 0.5 * zReach;
    let dr: f64 = rOhm - centerR;
    let dx: f64 = xOhm - centerX;
    let inCircle: bool = (dr * dr + dx * dx) <= (radius * radius);
    if (dirCode == 0) return inCircle && xOhm >= -0.05 * zReach;
    if (dirCode == 1) return inCircle && xOhm <= 0.05 * zReach;
    return inCircle;
  }

  let rReach: f64 = z.rReachOhm if z.rReachOhm > 0.0 else (zReach * cosF64(thetaRad) * 1.5);
  let xReach: f64 = zReach * sinF64(thetaRad);
  let xOk: bool = false;
  if (dirCode == 0) xOk = xOhm >= 0.0 && xOhm <= xReach;
  else if (dirCode == 1) xOk = xOhm <= 0.0 && xOhm >= -xReach;
  else xOk = fabs(xOhm) <= xReach;
  return xOk && fabs(rOhm) <= rReach;
}

export struct ProtectionRelay {
  zone1: DistanceZoneSetting;
  zone2: DistanceZoneSetting;
  zone3: DistanceZoneSetting;
  dwell0: f64;
  dwell1: f64;
  dwell2: f64;
  breakerOpeningSec: f64;
  tripped: bool;
  tripZone: DistanceZone;
  tripTimeSec: f64;
  clearingTimeSec: f64;

  create(pool: ptr<ScratchPool>, breakerOpeningSec: f64): ptr<ProtectionRelay> {
    return protectionRelayNew(pool, breakerOpeningSec);
  }

  setZone(
    zone: DistanceZone,
    characteristic: DistanceCharacteristic,
    directional: DirectionalMode,
    reachOhm: f64,
    lineAngleDeg: f64,
    rReachOhm: f64,
    delaySec: f64
  ): void {
    let cfg: DistanceZoneSetting = DistanceZoneSetting {
      zone: zone,
      characteristic: characteristic,
      directional: directional,
      reachOhm: reachOhm,
      lineAngleDeg: lineAngleDeg,
      rReachOhm: rReachOhm,
      delaySec: delaySec
    };
    switch (zone) {
      Zone1 => { this.zone1 = cfg; },
      Zone2 => { this.zone2 = cfg; },
      Zone3 => { this.zone3 = cfg; }
    }
  }

  reset(): void {
    this.dwell0 = 0.0;
    this.dwell1 = 0.0;
    this.dwell2 = 0.0;
    this.tripped = false;
    this.tripZone = DistanceZone.Zone1;
    this.tripTimeSec = 0.0;
    this.clearingTimeSec = 0.0;
  }

  stepPoint(dt: f64, tSec: f64, rOhm: f64, xOhm: f64): bool {
    return protectionRelayStepKernel(this, dt, tSec, rOhm, xOhm);
  }

  evaluateTrajectory(
    nPoints: i32,
    tSec: ptr<f64>,
    rOhm: ptr<f64>,
    xOhm: ptr<f64>
  ): bool {
    this.reset();
    if (nPoints < 2) return false;
    for (let i: i32 = 1; i < nPoints; i += 1) {
      let dt: f64 = tSec[i] - tSec[i - 1];
      if (dt < 0.0) dt = 0.0;
      if (protectionRelayStepKernel(this, dt, tSec[i], rOhm[i], xOhm[i])) {
        return true;
      }
    }
    return false;
  }
}

export function protectionRelayNew(pool: ptr<ScratchPool>, breakerOpeningSec: f64): ptr<ProtectionRelay> {
  let r: ptr<ProtectionRelay> = pool.allocBytes(sizeof(ProtectionRelay) as i32) as ptr<ProtectionRelay>;
  r.zone1 = DistanceZoneSetting {
    zone: DistanceZone.Zone1,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 8.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.0
  };
  r.zone2 = DistanceZoneSetting {
    zone: DistanceZone.Zone2,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 12.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.3
  };
  r.zone3 = DistanceZoneSetting {
    zone: DistanceZone.Zone3,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 18.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.8
  };
  r.breakerOpeningSec = breakerOpeningSec if breakerOpeningSec > 0.0 else 0.04;
  r.reset();
  return r;
}

@no_gc
export function protectionRelayStepKernel(
  r: ptr<ProtectionRelay>,
  dt: f64,
  tSec: f64,
  rOhm: f64,
  xOhm: f64
): bool {
  if (r.tripped) return true;
  if (distanceZoneContains(r.zone1, rOhm, xOhm)) {
    r.dwell0 += dt;
    if (r.dwell0 >= r.zone1.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone1;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell0 = 0.0;
  }

  if (distanceZoneContains(r.zone2, rOhm, xOhm)) {
    r.dwell1 += dt;
    if (r.dwell1 >= r.zone2.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone2;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell1 = 0.0;
  }

  if (distanceZoneContains(r.zone3, rOhm, xOhm)) {
    r.dwell2 += dt;
    if (r.dwell2 >= r.zone3.delaySec) {
      r.tripped = true;
      r.tripZone = DistanceZone.Zone3;
      r.tripTimeSec = tSec;
      r.clearingTimeSec = tSec + r.breakerOpeningSec;
      return true;
    }
  } else {
    r.dwell2 = 0.0;
  }
  return false;
}

export struct ArcFlashResult {
  arcingCurrentKa: f64;
  reducedArcingCurrentKa: f64;
  incidentEnergyCalPerCm2: f64;
  incidentEnergyJoulesPerCm2: f64;
  arcFlashBoundaryMm: f64;
  arcFlashBoundaryInches: f64;
  ppeCategory: PpeCategory;
}

@no_gc
export function ieee1584ArcFlash(
  vNominalKv: f64,
  iBoltedFaultKa: f64,
  config: ElectrodeConfig,
  gapMm: f64,
  workingDistanceMm: f64,
  clearingTimeSec: f64
): ArcFlashResult {
  let k1_600: f64 = 0.0;
  let k2_600: f64 = 1.0;
  let k3_600: f64 = 0.0;
  let k1_mv: f64 = 0.0;
  let k2_mv: f64 = 1.0;
  let k3_mv: f64 = 0.0;
  let xExp: f64 = 1.641;
  let kCfg: f64 = 0.0;

  switch (config) {
    Vcb => {
      k1_600 = -0.04287; k2_600 = 1.035; k3_600 = -0.083;
      k1_mv = 0.00351; k2_mv = 1.002; k3_mv = -0.022;
      xExp = 1.641; kCfg = 0.0;
    },
    Vcbb => {
      k1_600 = -0.03234; k2_600 = 1.022; k3_600 = -0.071;
      k1_mv = 0.00412; k2_mv = 1.001; k3_mv = -0.018;
      xExp = 1.676; kCfg = 0.35;
    },
    Hcb => {
      k1_600 = -0.01258; k2_600 = 1.018; k3_600 = -0.058;
      k1_mv = 0.00518; k2_mv = 0.999; k3_mv = -0.015;
      xExp = 1.725; kCfg = 0.35;
    },
    Voa => {
      k1_600 = -0.05822; k2_600 = 1.042; k3_600 = -0.091;
      k1_mv = 0.00215; k2_mv = 1.005; k3_mv = -0.025;
      xExp = 1.980; kCfg = 0.0;
    },
    Hoa => {
      k1_600 = -0.02450; k2_600 = 1.025; k3_600 = -0.065;
      k1_mv = 0.00388; k2_mv = 1.003; k3_mv = -0.020;
      xExp = 2.000; kCfg = 0.0;
    }
  }

  let lgIbf: f64 = log10F64(fmax(0.1, iBoltedFaultKa));
  let lgG: f64 = log10F64(fmax(1.0, gapMm));
  let iArc600: f64 = powF64(10.0, k1_600 + k2_600 * lgIbf + k3_600 * lgG);
  let iArcMv: f64 = powF64(10.0, k1_mv + k2_mv * lgIbf + k3_mv * lgG);

  let iArc: f64 = iArc600;
  if (vNominalKv >= 2.7) {
    iArc = iArcMv;
  } else if (vNominalKv > 0.6) {
    let ratio: f64 = (vNominalKv - 0.6) / (2.7 - 0.6);
    iArc = iArc600 + ratio * (iArcMv - iArc600);
  }
  iArc = fmin(iArc, iBoltedFaultKa * 0.98);
  let iArcMin: f64 = iArc * 0.85;

  let dRefMm: f64 = 610.0;
  let tNorm: f64 = clearingTimeSec / 0.2;
  let powerTerm: f64 = powF64(10.0, kCfg + 0.95 * log10F64(fmax(0.1, iArc)));
  let distRatio: f64 = fmax(0.1, workingDistanceMm / dRefMm);
  let distFactor: f64 = powF64(distRatio, xExp);
  let eCal: f64 = fmax(0.01, (12.552 / 50.0) * tNorm * (powerTerm / distFactor));
  let eJ: f64 = eCal * 4.184;

  let afbMm: f64 = workingDistanceMm * powF64(eCal / 1.2, 1.0 / xExp);
  let afbIn: f64 = afbMm / 25.4;

  let ppe: PpeCategory = PpeCategory.Cat1;
  if (eCal > 40.0) ppe = PpeCategory.ExceedsCat4;
  else if (eCal > 25.0) ppe = PpeCategory.Cat4;
  else if (eCal > 8.0) ppe = PpeCategory.Cat3;
  else if (eCal > 4.0) ppe = PpeCategory.Cat2;

  return ArcFlashResult {
    arcingCurrentKa: iArc,
    reducedArcingCurrentKa: iArcMin,
    incidentEnergyCalPerCm2: eCal,
    incidentEnergyJoulesPerCm2: eJ,
    arcFlashBoundaryMm: afbMm,
    arcFlashBoundaryInches: afbIn,
    ppeCategory: ppe
  };
}

// ============================================================================
// 5. ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 Indices
// ============================================================================

export struct ReliabilityIndices {
  saifi: f64;
  saidi: f64;
  caidi: f64;
  asai: f64;
  maifi: f64;
  eensMwh: f64;
  asifi: f64;
  asidi: f64;
  totalCustomers: f64;
  totalLoadKw: f64;
}

export struct ReliabilityAnalyzer {
  nBuses: i32;
  nBranches: i32;
  nLoadPoints: i32;
  sourceBus: i32;

  // Branch SoA
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brLambdaPerm: ptr<f64>;
  brLambdaTemp: ptr<f64>;
  brMttrHours: ptr<f64>;
  brIsFusedLateral: ptr<i32>;
  brHasRecloser: ptr<i32>;
  brCanBackfeed: ptr<i32>;
  brSwitchTimeHours: ptr<f64>;

  // Load-point SoA
  lpBus: ptr<i32>;
  lpCustomers: ptr<f64>;
  lpAvgLoadKw: ptr<f64>;
  lpLambda: ptr<f64>;
  lpLambdaTemp: ptr<f64>;
  lpUnavailHours: ptr<f64>;
  lpEensKwh: ptr<f64>;

  create(
    pool: ptr<ScratchPool>,
    nBuses: i32,
    nBranches: i32,
    nLoadPoints: i32,
    sourceBus: BusId
  ): ptr<ReliabilityAnalyzer> {
    return reliabilityAnalyzerNew(pool, nBuses, nBranches, nLoadPoints, sourceBus);
  }

  setBranch(
    br: RelBranchId,
    srcBus: BusId,
    dstBus: BusId,
    lambdaPermYr: f64,
    lambdaTempYr: f64,
    mttrHours: f64,
    isFusedLateral: bool,
    hasRecloser: bool,
    canBackfeed: bool,
    switchTimeHours: f64
  ): void {
    let idx: i32 = br as i32;
    if (idx < 0 || idx >= this.nBranches) return;
    this.brFrom[idx] = srcBus as i32;
    this.brTo[idx] = dstBus as i32;
    this.brLambdaPerm[idx] = lambdaPermYr;
    this.brLambdaTemp[idx] = lambdaTempYr;
    this.brMttrHours[idx] = mttrHours;
    this.brIsFusedLateral[idx] = 1 if isFusedLateral else 0;
    this.brHasRecloser[idx] = 1 if hasRecloser else 0;
    this.brCanBackfeed[idx] = 1 if canBackfeed else 0;
    this.brSwitchTimeHours[idx] = switchTimeHours;
  }

  setLoadPoint(
    lpIdx: i32,
    bus: BusId,
    customers: f64,
    avgLoadKw: f64
  ): void {
    if (lpIdx < 0 || lpIdx >= this.nLoadPoints) return;
    this.lpBus[lpIdx] = bus as i32;
    this.lpCustomers[lpIdx] = customers;
    this.lpAvgLoadKw[lpIdx] = avgLoadKw;
  }

  evaluate(pool: ptr<ScratchPool>): ReliabilityIndices {
    return reliabilityEvaluateKernel(this, pool);
  }
}

export function reliabilityAnalyzerNew(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  nBranches: i32,
  nLoadPoints: i32,
  sourceBus: BusId
): ptr<ReliabilityAnalyzer> {
  let r: ptr<ReliabilityAnalyzer> = pool.allocBytes(sizeof(ReliabilityAnalyzer) as i32) as ptr<ReliabilityAnalyzer>;
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  let nlp: i32 = nLoadPoints if nLoadPoints > 0 else 1;

  r.nBuses = nBuses;
  r.nBranches = nBranches;
  r.nLoadPoints = nLoadPoints;
  r.sourceBus = sourceBus as i32;

  r.brFrom = pool.allocI32(nbr);
  r.brTo = pool.allocI32(nbr);
  r.brLambdaPerm = pool.allocF64(nbr);
  r.brLambdaTemp = pool.allocF64(nbr);
  r.brMttrHours = pool.allocF64(nbr);
  r.brIsFusedLateral = pool.allocI32(nbr);
  r.brHasRecloser = pool.allocI32(nbr);
  r.brCanBackfeed = pool.allocI32(nbr);
  r.brSwitchTimeHours = pool.allocF64(nbr);

  r.lpBus = pool.allocI32(nlp);
  r.lpCustomers = pool.allocF64(nlp);
  r.lpAvgLoadKw = pool.allocF64(nlp);
  r.lpLambda = pool.allocF64(nlp);
  r.lpLambdaTemp = pool.allocF64(nlp);
  r.lpUnavailHours = pool.allocF64(nlp);
  r.lpEensKwh = pool.allocF64(nlp);
  return r;
}

@no_gc
export function reliabilityEvaluateKernelImpl(
  r: ptr<ReliabilityAnalyzer>,
  parentBus: ptr<i32>,
  parentBranch: ptr<i32>,
  visited: ptr<i32>,
  queue: ptr<i32>
): ReliabilityIndices {
  let nb: i32 = r.nBuses;
  let nbr: i32 = r.nBranches;
  let nlp: i32 = r.nLoadPoints;

  for (let i: i32 = 0; i < nb; i += 1) {
    parentBus[i] = -1;
    parentBranch[i] = -1;
    visited[i] = 0;
  }

  // Radial BFS from sourceBus
  let head: i32 = 0;
  let tail: i32 = 0;
  if (r.sourceBus >= 0 && r.sourceBus < nb) {
    visited[r.sourceBus] = 1;
    queue[tail] = r.sourceBus;
    tail += 1;
  }
  while (head < tail) {
    let cur: i32 = queue[head];
    head += 1;
    for (let k: i32 = 0; k < nbr; k += 1) {
      let u: i32 = r.brFrom[k];
      let v: i32 = r.brTo[k];
      let nxt: i32 = -1;
      if (u == cur && v >= 0 && v < nb && visited[v] == 0) nxt = v;
      else if (v == cur && u >= 0 && u < nb && visited[u] == 0) nxt = u;
      if (nxt >= 0) {
        visited[nxt] = 1;
        parentBus[nxt] = cur;
        parentBranch[nxt] = k;
        queue[tail] = nxt;
        tail += 1;
      }
    }
  }

  for (let i: i32 = 0; i < nlp; i += 1) {
    r.lpLambda[i] = 0.0;
    r.lpLambdaTemp[i] = 0.0;
    r.lpUnavailHours[i] = 0.0;
    r.lpEensKwh[i] = 0.0;
  }

  // FMEA over each branch and load point
  for (let k: i32 = 0; k < nbr; k += 1) {
    let lPerm: f64 = r.brLambdaPerm[k];
    let lTemp: f64 = r.brLambdaTemp[k];
    let mttr: f64 = r.brMttrHours[k];
    let isFused: bool = r.brIsFusedLateral[k] != 0;
    let switchT: f64 = r.brSwitchTimeHours[k] if r.brSwitchTimeHours[k] > 0.0 else 0.75;
    let canBackfeed: bool = r.brCanBackfeed[k] != 0;

    for (let l: i32 = 0; l < nlp; l += 1) {
      let cur: i32 = r.lpBus[l];
      let onPath: bool = false;
      let pathHasRecloser: bool = false;
      let hops: i32 = 0;
      while (cur != r.sourceBus && cur >= 0 && cur < nb && parentBranch[cur] >= 0 && hops < nb) {
        let pb: i32 = parentBranch[cur];
        if (pb == k) onPath = true;
        if (r.brHasRecloser[pb] != 0) pathHasRecloser = true;
        cur = parentBus[cur];
        hops += 1;
      }

      if (onPath) {
        let dur: f64 = switchT if canBackfeed else mttr;
        r.lpLambda[l] += lPerm;
        r.lpUnavailHours[l] += lPerm * dur;
        r.lpEensKwh[l] += lPerm * dur * r.lpAvgLoadKw[l];

        if (pathHasRecloser) {
          r.lpLambdaTemp[l] += lTemp;
        } else {
          r.lpLambda[l] += lTemp;
          r.lpUnavailHours[l] += lTemp * 0.5;
          r.lpEensKwh[l] += lTemp * 0.5 * r.lpAvgLoadKw[l];
        }
      } else if (!isFused) {
        let secT: f64 = 0.5;
        r.lpLambda[l] += lPerm;
        r.lpUnavailHours[l] += lPerm * secT;
        r.lpEensKwh[l] += lPerm * secT * r.lpAvgLoadKw[l];
      }
    }
  }

  let totCust: f64 = 0.0;
  let totLoad: f64 = 0.0;
  let sumLamCust: f64 = 0.0;
  let sumMomCust: f64 = 0.0;
  let sumDurCust: f64 = 0.0;
  let sumLamLoad: f64 = 0.0;
  let sumDurLoad: f64 = 0.0;
  let sumEensKwh: f64 = 0.0;

  for (let l: i32 = 0; l < nlp; l += 1) {
    let nCust: f64 = r.lpCustomers[l];
    let loadKw: f64 = r.lpAvgLoadKw[l];
    totCust += nCust;
    totLoad += loadKw;
    sumLamCust += r.lpLambda[l] * nCust;
    sumMomCust += r.lpLambdaTemp[l] * nCust;
    sumDurCust += r.lpUnavailHours[l] * nCust;
    sumLamLoad += r.lpLambda[l] * loadKw;
    sumDurLoad += r.lpUnavailHours[l] * loadKw;
    sumEensKwh += r.lpEensKwh[l];
  }

  let saifi: f64 = sumLamCust / totCust if totCust > 0.0 else 0.0;
  let saidi: f64 = sumDurCust / totCust if totCust > 0.0 else 0.0;
  let caidi: f64 = saidi / saifi if saifi > 1.0e-12 else 0.0;
  let asai: f64 = 1.0 - saidi / 8760.0 if totCust > 0.0 else 1.0;
  let maifi: f64 = sumMomCust / totCust if totCust > 0.0 else 0.0;
  let asifi: f64 = sumLamLoad / totLoad if totLoad > 0.0 else 0.0;
  let asidi: f64 = sumDurLoad / totLoad if totLoad > 0.0 else 0.0;

  return ReliabilityIndices {
    saifi: saifi,
    saidi: saidi,
    caidi: caidi,
    asai: asai,
    maifi: maifi,
    eensMwh: sumEensKwh / 1000.0,
    asifi: asifi,
    asidi: asidi,
    totalCustomers: totCust,
    totalLoadKw: totLoad
  };
}

export function reliabilityEvaluateKernel(
  r: ptr<ReliabilityAnalyzer>,
  pool: ptr<ScratchPool>
): ReliabilityIndices {
  let nb: i32 = r.nBuses if r.nBuses > 0 else 1;
  let res: ReliabilityIndices = ReliabilityIndices {
    saifi: 0.0, saidi: 0.0, caidi: 0.0, asai: 1.0, maifi: 0.0,
    eensMwh: 0.0, asifi: 0.0, asidi: 0.0, totalCustomers: 0.0, totalLoadKw: 0.0
  };
  with (pool.scope()) {
    let parentBus: ptr<i32> = pool.allocI32(nb);
    let parentBranch: ptr<i32> = pool.allocI32(nb);
    let visited: ptr<i32> = pool.allocI32(nb);
    let queue: ptr<i32> = pool.allocI32(nb);
    res = reliabilityEvaluateKernelImpl(r, parentBus, parentBranch, visited, queue);
  }
  return res;
}

