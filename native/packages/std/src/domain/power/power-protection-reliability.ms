// SPDX-License-Identifier: AGPL-3.0-or-later
// ProtectionRelay (Mho / Quadrilateral Distance Zone 1/2/3), IEEE 1584 Arc Flash,
// and ReliabilityAnalyzer (Radial Distribution FMEA & IEEE 1366 SAIFI/SAIDI/CAIDI/ASAI/MAIFI/EENS).

import { PI, abs, cos, log10, max, min, pow, sin, sqrt } from "../../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";

export enum DistanceCharacteristic {
  Mho = 0,
  Quadrilateral = 1,
}

export enum DirectionalMode {
  Forward = 0,
  Reverse = 1,
  NonDirectional = 2,
}

export enum DistanceZone {
  Zone1 = 0,
  Zone2 = 1,
  Zone3 = 2,
}

export enum ElectrodeConfig {
  Vcb = 0,
  Vcbb = 1,
  Hcb = 2,
  Voa = 3,
  Hoa = 4,
}

export enum PpeCategory {
  Cat1 = 1,
  Cat2 = 2,
  Cat3 = 3,
  Cat4 = 4,
  ExceedsCat4 = 5,
}

// ============================================================================
// 1. ProtectionRelay: Mho / Quadrilateral Distance Protection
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
    return distanceZoneContains(this, rOhm, xOhm);
  }

  distanceToBoundary(rOhm: f64, xOhm: f64): f64 {
    if (distanceZoneContains(this, rOhm, xOhm)) return 0.0;
    return sqrt(rOhm * rOhm + xOhm * xOhm) - this.reachOhm;
  }
}

export function distanceZoneContains(z: DistanceZoneSetting, rOhm: f64, xOhm: f64): bool {
  let thetaRad: f64 = (z.lineAngleDeg * PI) / 180.0;
  let zReach: f64 = z.reachOhm;
  let isMho: bool = z.characteristic == DistanceCharacteristic.Mho;

  let dirCode: i32 = 0;
  if (z.directional == DirectionalMode.Reverse) dirCode = 1;
  else if (z.directional == DirectionalMode.NonDirectional) dirCode = 2;

  if (isMho) {
    let centerR: f64 = 0.5 * zReach * cos(thetaRad);
    let centerX: f64 = 0.5 * zReach * sin(thetaRad);
    let radius: f64 = 0.5 * zReach;
    let dr: f64 = rOhm - centerR;
    let dx: f64 = xOhm - centerX;
    let inCircle: bool = (dr * dr + dx * dx) <= (radius * radius);
    if (dirCode == 0) return inCircle && xOhm >= -0.05 * zReach;
    if (dirCode == 1) return inCircle && xOhm <= 0.05 * zReach;
    return inCircle;
  }

  let rReach: f64 = z.rReachOhm if z.rReachOhm > 0.0 else (zReach * cos(thetaRad) * 1.5);
  let xReach: f64 = zReach * sin(thetaRad);
  let xOk: bool = false;
  if (dirCode == 0) xOk = xOhm >= 0.0 && xOhm <= xReach;
  else if (dirCode == 1) xOk = xOhm <= 0.0 && xOhm >= -xReach;
  else xOk = abs(xOhm) <= xReach;
  return xOk && abs(rOhm) <= rReach;
}

export class ProtectionRelay {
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
      delaySec: delaySec,
    };
    if (zone == DistanceZone.Zone1) this.zone1 = cfg;
    else if (zone == DistanceZone.Zone2) this.zone2 = cfg;
    else this.zone3 = cfg;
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

  evaluateTrajectory(nPoints: i32, tSec: f64*, rOhm: f64*, xOhm: f64*): bool {
    this.reset();
    if (nPoints < 2) return false;
    unsafe {
      for (let i: i32 = 1; i < nPoints; i += 1) {
        let dt: f64 = tSec[i] - tSec[i - 1];
        if (dt < 0.0) dt = 0.0;
        if (protectionRelayStepKernel(this, dt, tSec[i], rOhm[i], xOhm[i])) {
          return true;
        }
      }
    }
    return false;
  }
}

export function protectionRelayNew(breakerOpeningSec: f64): ProtectionRelay {
  let r: ProtectionRelay = new ProtectionRelay();
  r.zone1 = DistanceZoneSetting {
    zone: DistanceZone.Zone1,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 8.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.0,
  };
  r.zone2 = DistanceZoneSetting {
    zone: DistanceZone.Zone2,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 12.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.3,
  };
  r.zone3 = DistanceZoneSetting {
    zone: DistanceZone.Zone3,
    characteristic: DistanceCharacteristic.Mho,
    directional: DirectionalMode.Forward,
    reachOhm: 18.0,
    lineAngleDeg: 75.0,
    rReachOhm: 0.0,
    delaySec: 0.8,
  };
  r.breakerOpeningSec = breakerOpeningSec if breakerOpeningSec > 0.0 else 0.04;
  r.reset();
  return r;
}

export function protectionRelayStepKernel(
  r: ProtectionRelay,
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

// ============================================================================
// 2. IEEE 1584 Arc Flash Incident Energy & Boundary
// ============================================================================

export struct ArcFlashResult {
  arcingCurrentKa: f64;
  reducedArcingCurrentKa: f64;
  incidentEnergyCalPerCm2: f64;
  incidentEnergyJoulesPerCm2: f64;
  arcFlashBoundaryMm: f64;
  arcFlashBoundaryInches: f64;
  ppeCategory: PpeCategory;
}

export function ieee1584ArcFlash(
  vNominalKv: f64,
  iBoltedFaultKa: f64,
  config: ElectrodeConfig,
  gapMm: f64,
  workingDistanceMm: f64,
  clearingTimeSec: f64
): ArcFlashResult {
  let k1_600: f64 = -0.04287;
  let k2_600: f64 = 1.035;
  let k3_600: f64 = -0.083;
  let k1_mv: f64 = 0.00351;
  let k2_mv: f64 = 1.002;
  let k3_mv: f64 = -0.022;
  let xExp: f64 = 1.641;
  let kCfg: f64 = 0.0;

  if (config == ElectrodeConfig.Vcbb) {
    k1_600 = -0.03234;
    k2_600 = 1.022;
    k3_600 = -0.071;
    k1_mv = 0.00412;
    k2_mv = 1.001;
    k3_mv = -0.018;
    xExp = 1.676;
    kCfg = 0.35;
  } else if (config == ElectrodeConfig.Hcb) {
    k1_600 = -0.01258;
    k2_600 = 1.018;
    k3_600 = -0.058;
    k1_mv = 0.00518;
    k2_mv = 0.999;
    k3_mv = -0.015;
    xExp = 1.725;
    kCfg = 0.35;
  } else if (config == ElectrodeConfig.Voa) {
    k1_600 = -0.05822;
    k2_600 = 1.042;
    k3_600 = -0.091;
    k1_mv = 0.00215;
    k2_mv = 1.005;
    k3_mv = -0.025;
    xExp = 1.980;
    kCfg = 0.0;
  } else if (config == ElectrodeConfig.Hoa) {
    k1_600 = -0.02450;
    k2_600 = 1.025;
    k3_600 = -0.065;
    k1_mv = 0.00388;
    k2_mv = 1.003;
    k3_mv = -0.020;
    xExp = 2.000;
    kCfg = 0.0;
  }

  let lgIbf: f64 = log10(max(0.1, iBoltedFaultKa));
  let lgG: f64 = log10(max(1.0, gapMm));
  let iArc600: f64 = pow(10.0, k1_600 + k2_600 * lgIbf + k3_600 * lgG);
  let iArcMv: f64 = pow(10.0, k1_mv + k2_mv * lgIbf + k3_mv * lgG);

  let iArc: f64 = iArc600;
  if (vNominalKv >= 2.7) {
    iArc = iArcMv;
  } else if (vNominalKv > 0.6) {
    let ratio: f64 = (vNominalKv - 0.6) / (2.7 - 0.6);
    iArc = iArc600 + ratio * (iArcMv - iArc600);
  }
  iArc = min(iArc, iBoltedFaultKa * 0.98);
  let iArcMin: f64 = iArc * 0.85;

  let dRefMm: f64 = 610.0;
  let tNorm: f64 = clearingTimeSec / 0.2;
  let powerTerm: f64 = pow(10.0, kCfg + 0.95 * log10(max(0.1, iArc)));
  let distRatio: f64 = max(0.1, workingDistanceMm / dRefMm);
  let distFactor: f64 = pow(distRatio, xExp);
  let eCal: f64 = max(0.01, (12.552 / 50.0) * tNorm * (powerTerm / distFactor));
  let eJ: f64 = eCal * 4.184;

  let afbMm: f64 = workingDistanceMm * pow(eCal / 1.2, 1.0 / xExp);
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
    ppeCategory: ppe,
  };
}

// ============================================================================
// 3. ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 Indices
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

export class ReliabilityAnalyzer {
  nBuses: i32;
  nBranches: i32;
  nLoadPoints: i32;
  sourceBus: i32;

  // Branch SoA
  brFrom: i32*;
  brTo: i32*;
  brLambdaPerm: f64*;
  brLambdaTemp: f64*;
  brMttrHours: f64*;
  brIsFusedLateral: i32*;
  brHasRecloser: i32*;
  brCanBackfeed: i32*;
  brSwitchTimeHours: f64*;

  // Load-point SoA
  lpBus: i32*;
  lpCustomers: f64*;
  lpAvgLoadKw: f64*;
  lpLambda: f64*;
  lpLambdaTemp: f64*;
  lpUnavailHours: f64*;
  lpEensKwh: f64*;

  setBranch(
    br: i32,
    srcBus: i32,
    dstBus: i32,
    lambdaPermYr: f64,
    lambdaTempYr: f64,
    mttrHours: f64,
    isFusedLateral: bool,
    hasRecloser: bool,
    canBackfeed: bool,
    switchTimeHours: f64
  ): void {
    if (br < 0 || br >= this.nBranches) return;
    unsafe {
      this.brFrom[br] = srcBus;
      this.brTo[br] = dstBus;
      this.brLambdaPerm[br] = lambdaPermYr;
      this.brLambdaTemp[br] = lambdaTempYr;
      this.brMttrHours[br] = mttrHours;
      this.brIsFusedLateral[br] = 1 if isFusedLateral else 0;
      this.brHasRecloser[br] = 1 if hasRecloser else 0;
      this.brCanBackfeed[br] = 1 if canBackfeed else 0;
      this.brSwitchTimeHours[br] = switchTimeHours;
    }
  }

  setLoadPoint(lpIdx: i32, bus: i32, customers: f64, avgLoadKw: f64): void {
    if (lpIdx < 0 || lpIdx >= this.nLoadPoints) return;
    unsafe {
      this.lpBus[lpIdx] = bus;
      this.lpCustomers[lpIdx] = customers;
      this.lpAvgLoadKw[lpIdx] = avgLoadKw;
    }
  }

  evaluate(): ReliabilityIndices {
    return reliabilityEvaluateKernel(this);
  }
}

export function reliabilityAnalyzerNew(
  nBuses: i32,
  nBranches: i32,
  nLoadPoints: i32,
  sourceBus: i32
): ReliabilityAnalyzer {
  let r: ReliabilityAnalyzer = new ReliabilityAnalyzer();
  let nb: i32 = nBuses if nBuses > 0 else 1;
  let nbr: i32 = nBranches if nBranches > 0 else 1;
  let nlp: i32 = nLoadPoints if nLoadPoints > 0 else 1;
  r.nBuses = nBuses;
  r.nBranches = nBranches;
  r.nLoadPoints = nLoadPoints;
  r.sourceBus = sourceBus;
  // Touch `nb` so parameter shape mirrors original sizing
  if (nb < 1) r.nBuses = 1;

  unsafe {
    let nbrU: usize = nbr as usize;
    let nlpU: usize = nlp as usize;
    r.brFrom = alloc(nbrU * 4usize) as i32*;
    r.brTo = alloc(nbrU * 4usize) as i32*;
    r.brLambdaPerm = alloc(nbrU * 8usize) as f64*;
    r.brLambdaTemp = alloc(nbrU * 8usize) as f64*;
    r.brMttrHours = alloc(nbrU * 8usize) as f64*;
    r.brIsFusedLateral = alloc(nbrU * 4usize) as i32*;
    r.brHasRecloser = alloc(nbrU * 4usize) as i32*;
    r.brCanBackfeed = alloc(nbrU * 4usize) as i32*;
    r.brSwitchTimeHours = alloc(nbrU * 8usize) as f64*;

    r.lpBus = alloc(nlpU * 4usize) as i32*;
    r.lpCustomers = alloc(nlpU * 8usize) as f64*;
    r.lpAvgLoadKw = alloc(nlpU * 8usize) as f64*;
    r.lpLambda = alloc(nlpU * 8usize) as f64*;
    r.lpLambdaTemp = alloc(nlpU * 8usize) as f64*;
    r.lpUnavailHours = alloc(nlpU * 8usize) as f64*;
    r.lpEensKwh = alloc(nlpU * 8usize) as f64*;
  }
  return r;
}

export function reliabilityEvaluateKernelImpl(
  r: ReliabilityAnalyzer,
  parentBus: i32*,
  parentBranch: i32*,
  visited: i32*,
  queue: i32*
): ReliabilityIndices {
  let nb: i32 = r.nBuses;
  let nbr: i32 = r.nBranches;
  let nlp: i32 = r.nLoadPoints;

  unsafe {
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
      totalLoadKw: totLoad,
    };
  }
}

@alloc(ManualScratch)
export function reliabilityEvaluateKernel(r: ReliabilityAnalyzer): ReliabilityIndices {
  let nb: i32 = r.nBuses if r.nBuses > 0 else 1;
  let savedPos: usize = scratchMark();
  let res: ReliabilityIndices = ReliabilityIndices {
    saifi: 0.0,
    saidi: 0.0,
    caidi: 0.0,
    asai: 1.0,
    maifi: 0.0,
    eensMwh: 0.0,
    asifi: 0.0,
    asidi: 0.0,
    totalCustomers: 0.0,
    totalLoadKw: 0.0,
  };
  unsafe {
    let nbU: usize = nb as usize;
    let parentBus: i32* = scratchAlloc(nbU * 4usize) as i32*;
    let parentBranch: i32* = scratchAlloc(nbU * 4usize) as i32*;
    let visited: i32* = scratchAlloc(nbU * 4usize) as i32*;
    let queue: i32* = scratchAlloc(nbU * 4usize) as i32*;
    res = reliabilityEvaluateKernelImpl(r, parentBus, parentBranch, visited, queue);
  }
  scratchReset(savedPos);
  return res;
}
