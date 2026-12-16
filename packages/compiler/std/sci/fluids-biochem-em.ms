// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Fluids, Biochemical Engineering, Electromagnetics, Cable Thermal, & PBPK Kernels:
// - WaterNetworkSolver: Hazen-Williams / Darcy-Weisbach Global Gradient Algorithm (GGA) & Sensitivity
// - BioChemReactor: Michaelis-Menten / Hill / Arrhenius Mass-Action CSTR/Batch RHS & Stoich Rank
// - EmFdTdSolver: 1D (Mur ABC) & 2D TMz Yee-Grid FDTD Maxwell Solver
// - CableAmpacitySolver: IEC 60287-1-1 / 60287-2-1 Thermal Ladder & Ampacity Solver
// - PhysioPBPK: Multi-Compartment Physiologically Based Pharmacokinetic ODE Model

import { ScratchPool } from "../alloc/scratch-pool";
import { choleskyFactorF64, choleskySolveF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import {
  expF64,
  fabs,
  fmax,
  fmin,
  log10F64,
  logF64,
  MATH_PI,
  powF64,
  sqrtF64,
} from "../math/elementary";

// ============================================================================
// Type-Safe IDs & Domain Enums
// ============================================================================

export newtype PipeNodeId = i32;
export newtype PipeId = i32;
export newtype SpeciesId = i32;
export newtype ReactionId = i32;
export newtype OrganId = i32;

export enum PipeNodeKind {
  Junction = 0,
  Reservoir = 1,
  Tank = 2
}

export enum HeadLossFormula {
  HazenWilliams = 0,
  DarcyWeisbach = 1
}

export enum ReactorKind {
  Batch = 0,
  Cstr = 1
}

export enum RateLawKind {
  MassAction = 0,
  MichaelisMenten = 1,
  Hill = 2,
  ReversibleMassAction = 3
}

export enum FdtdDim {
  Dim1D = 1,
  Dim2D = 2
}

export enum ConductorMaterial {
  Copper = 0,
  Aluminum = 1
}

export enum InsulationMaterial {
  Xlpe = 0,
  Epr = 1,
  Pvc = 2,
  Paper = 3
}

export enum InstallMedium {
  BuriedDirect = 0,
  DuctBank = 1,
  Tunnel = 2,
  FreeAir = 3
}

export enum CableFormation {
  Trefoil = 0,
  FlatTouching = 1,
  FlatSpaced = 2
}

export enum SheathBonding {
  BothEnds = 0,
  SinglePoint = 1,
  CrossBonded = 2
}

// ============================================================================
// 1. WaterNetworkSolver: Hazen-Williams / Darcy-Weisbach GGA Solver
// ============================================================================

export struct WaterNetworkResult {
  converged: bool;
  iterations: i32;
  maxHeadDeltaM: f64;
  maxFlowResidualLps: f64;
}

export struct WaterNetworkSolver {
  nNodes: i32;
  nPipes: i32;
  formula: HeadLossFormula;

  // Node SoA
  nodeKind: ptr<i32>;
  elevationM: ptr<f64>;
  demandLps: ptr<f64>;
  headM: ptr<f64>;
  fixedHeadM: ptr<f64>;

  // Pipe SoA
  fromNode: ptr<i32>;
  toNode: ptr<i32>;
  lengthM: ptr<f64>;
  diameterM: ptr<f64>;
  roughness: ptr<f64>; // Hazen-Williams C (e.g. 130) or Darcy-Weisbach eps (m, e.g. 0.0001)
  flowLps: ptr<f64>;
  headLossM: ptr<f64>;

  fn create(
    pool: ptr<ScratchPool>,
    nNodes: i32,
    nPipes: i32,
    formula: HeadLossFormula
  ): ptr<WaterNetworkSolver> {
    return waterNetworkSolverNew(pool, nNodes, nPipes, formula);
  }

  fn setNode(
    self: ptr<WaterNetworkSolver>,
    node: PipeNodeId,
    kind: PipeNodeKind,
    elevationM: f64,
    demandLps: f64,
    fixedHeadM: f64
  ): void {
    let idx: i32 = node as i32;
    if (idx < 0 || idx >= self.nNodes) return;
    let k: i32 = 0;
    match (kind) {
      Junction => { k = 0; },
      Reservoir => { k = 1; },
      Tank => { k = 2; }
    }
    self.nodeKind[idx] = k;
    self.elevationM[idx] = elevationM;
    self.demandLps[idx] = demandLps;
    self.fixedHeadM[idx] = fixedHeadM;
    self.headM[idx] = k == 0 ? (elevationM + 30.0) : fixedHeadM;
  }

  fn setPipe(
    self: ptr<WaterNetworkSolver>,
    pipe: PipeId,
    srcNode: PipeNodeId,
    dstNode: PipeNodeId,
    lengthM: f64,
    diameterM: f64,
    roughness: f64,
    initFlowLps: f64
  ): void {
    let idx: i32 = pipe as i32;
    if (idx < 0 || idx >= self.nPipes) return;
    self.fromNode[idx] = srcNode as i32;
    self.toNode[idx] = dstNode as i32;
    self.lengthM[idx] = lengthM > 0.1 ? lengthM : 0.1;
    self.diameterM[idx] = diameterM > 0.005 ? diameterM : 0.005;
    self.roughness[idx] = roughness > 1.0e-7 ? roughness : 100.0;
    self.flowLps[idx] = initFlowLps;
    self.headLossM[idx] = 0.0;
  }

  fn solveGga(
    self: ptr<WaterNetworkSolver>,
    pool: ptr<ScratchPool>,
    tol: f64,
    maxIter: i32
  ): WaterNetworkResult {
    return waterSolveGgaKernel(self, pool, tol, maxIter);
  }

  fn computeHeadSensitivity(
    self: ptr<WaterNetworkSolver>,
    pool: ptr<ScratchPool>,
    outSensMatrix: ptr<f64>
  ): bool {
    return waterHeadSensitivityKernel(self, pool, outSensMatrix);
  }
}

export fn waterNetworkSolverNew(
  pool: ptr<ScratchPool>,
  nNodes: i32,
  nPipes: i32,
  formula: HeadLossFormula
): ptr<WaterNetworkSolver> {
  let w: ptr<WaterNetworkSolver> = pool.allocBytes(sizeof(WaterNetworkSolver) as i32) as ptr<WaterNetworkSolver>;
  let nn: i32 = nNodes > 0 ? nNodes : 1;
  let np: i32 = nPipes > 0 ? nPipes : 1;
  w.nNodes = nNodes;
  w.nPipes = nPipes;
  w.formula = formula;

  w.nodeKind = pool.allocI32(nn);
  w.elevationM = pool.allocF64(nn);
  w.demandLps = pool.allocF64(nn);
  w.headM = pool.allocF64(nn);
  w.fixedHeadM = pool.allocF64(nn);

  w.fromNode = pool.allocI32(np);
  w.toNode = pool.allocI32(np);
  w.lengthM = pool.allocF64(np);
  w.diameterM = pool.allocF64(np);
  w.roughness = pool.allocF64(np);
  w.flowLps = pool.allocF64(np);
  w.headLossM = pool.allocF64(np);
  return w;
}

@no_gc
export fn pipeResistanceAndDerivative(
  isDarcy: bool,
  lengthM: f64,
  diameterM: f64,
  roughness: f64,
  qM3s: f64,
  outLossM: ptr<f64>,
  outSlope: ptr<f64>
): void {
  let absQ: f64 = fabs(qM3s);
  let qReg: f64 = absQ > 1.0e-7 ? absQ : 1.0e-7;
  let signQ: f64 = qM3s >= 0.0 ? 1.0 : -1.0;

  if (!isDarcy) {
    // Hazen-Williams SI: h_f = 10.67 * L / (C^1.852 * D^4.87) * |Q|^0.852 * Q
    let cHw: f64 = roughness > 1.0 ? roughness : 100.0;
    let rHw: f64 = (10.67 * lengthM) / (powF64(cHw, 1.852) * powF64(diameterM, 4.87));
    let nExp: f64 = 1.852;
    let fVal: f64 = rHw * powF64(qReg, nExp - 1.0);
    outLossM[0] = fVal * qM3s;
    outSlope[0] = nExp * fVal;
    return;
  }

  // Darcy-Weisbach with Swamee-Jain explicit Colebrook-White approximation
  let area: f64 = 0.25 * MATH_PI * diameterM * diameterM;
  let vel: f64 = qReg / area;
  let nu: f64 = 1.004e-6; // Water kinematic viscosity at 20C (m^2/s)
  let re: f64 = (vel * diameterM) / nu;
  let fFric: f64 = 0.02;
  if (re < 2000.0) {
    fFric = 64.0 / fmax(1.0, re);
  } else {
    let relEps: f64 = roughness / diameterM;
    let term: f64 = relEps / 3.7 + 5.74 / powF64(re, 0.9);
    let lgT: f64 = log10F64(fmax(1.0e-12, term));
    fFric = 0.25 / (lgT * lgT);
  }
  let rDw: f64 = (8.0 * fFric * lengthM) / (MATH_PI * MATH_PI * 9.80665 * powF64(diameterM, 5.0));
  let fVal: f64 = rDw * qReg;
  outLossM[0] = signQ * fVal * absQ;
  outSlope[0] = 2.0 * fVal;
}

export fn waterSolveGgaKernel(
  w: ptr<WaterNetworkSolver>,
  pool: ptr<ScratchPool>,
  tol: f64,
  maxIter: i32
): WaterNetworkResult {
  let nn: i32 = w.nNodes > 0 ? w.nNodes : 1;
  let np: i32 = w.nPipes > 0 ? w.nPipes : 1;
  let res: WaterNetworkResult = WaterNetworkResult {
    converged: false,
    iterations: 0,
    maxHeadDeltaM: 0.0,
    maxFlowResidualLps: 0.0
  };
  with (pool.scope()) {
    let nodeToFree: ptr<i32> = pool.allocI32(nn);
    let qM3s: ptr<f64> = pool.allocF64(np);
    let qNewM3s: ptr<f64> = pool.allocF64(np);
    let condP: ptr<f64> = pool.allocF64(np);
    let hfP: ptr<f64> = pool.allocF64(np);
    let mMat: ptr<f64> = pool.allocF64(nn * nn);
    let rhs: ptr<f64> = pool.allocF64(nn);
    let hFree: ptr<f64> = pool.allocF64(nn);
    let piv: ptr<i32> = pool.allocI32(nn);
    let tmpOut: ptr<f64> = pool.allocF64(2);
    res = waterSolveGgaKernelImpl(w, tol, maxIter, nodeToFree, qM3s, qNewM3s, condP, hfP, mMat, rhs, hFree, piv, tmpOut);
  }
  return res;
}

@no_gc
export fn waterSolveGgaKernelImpl(
  w: ptr<WaterNetworkSolver>,
  tol: f64,
  maxIter: i32,
  nodeToFree: ptr<i32>,
  qM3s: ptr<f64>,
  qNewM3s: ptr<f64>,
  condP: ptr<f64>,
  hfP: ptr<f64>,
  mMat: ptr<f64>,
  rhs: ptr<f64>,
  hFree: ptr<f64>,
  piv: ptr<i32>,
  tmpOut: ptr<f64>
): WaterNetworkResult {
  let nn: i32 = w.nNodes;
  let np: i32 = w.nPipes;
  let isDarcy: bool = false;
  match (w.formula) {
    HazenWilliams => { isDarcy = false; },
    DarcyWeisbach => { isDarcy = true; }
  }
  let nExp: f64 = isDarcy ? 2.0 : 1.852;

  let nFree: i32 = 0;
  for (let i: i32 = 0; i < nn; i += 1) {
    if (w.nodeKind[i] == 0) {
      nodeToFree[i] = nFree;
      nFree += 1;
    } else {
      nodeToFree[i] = -1;
      w.headM[i] = w.fixedHeadM[i];
    }
  }

  for (let p: i32 = 0; p < np; p += 1) {
    let q0: f64 = w.flowLps[p] * 1.0e-3;
    if (fabs(q0) < 1.0e-5) {
      let d: f64 = w.diameterM[p];
      q0 = 0.5 * 0.25 * MATH_PI * d * d;
    }
    qM3s[p] = q0;
  }

  if (nFree == 0) {
    return WaterNetworkResult {
      converged: true,
      iterations: 0,
      maxHeadDeltaM: 0.0,
      maxFlowResidualLps: 0.0
    };
  }

  let converged: bool = false;
  let iters: i32 = 0;
  let maxDeltaH: f64 = 0.0;
  let maxResLps: f64 = 0.0;

  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    iters = iter + 1;
    for (let i: i32 = 0; i < nFree * nFree; i += 1) mMat[i] = 0.0;
    for (let i: i32 = 0; i < nn; i += 1) {
      let fi: i32 = nodeToFree[i];
      if (fi >= 0) rhs[fi] = -(w.demandLps[i] * 1.0e-3);
    }

    for (let p: i32 = 0; p < np; p += 1) {
      let u: i32 = w.fromNode[p];
      let v: i32 = w.toNode[p];
      let fu: i32 = nodeToFree[u];
      let fv: i32 = nodeToFree[v];

      let slopePtr: ptr<f64> = tmpOut;
      let lossPtr: ptr<f64> = tmpOut + 1;
      pipeResistanceAndDerivative(isDarcy, w.lengthM[p], w.diameterM[p], w.roughness[p], qM3s[p], lossPtr, slopePtr);
      let dHf: f64 = slopePtr[0];
      if (dHf < 1.0e-12) dHf = 1.0e-12;
      let g: f64 = 1.0 / dHf;
      condP[p] = g;
      hfP[p] = lossPtr[0];

      if (fu >= 0) {
        mMat[fu * nFree + fu] += g;
        if (fv >= 0) mMat[fu * nFree + fv] -= g;
      }
      if (fv >= 0) {
        mMat[fv * nFree + fv] += g;
        if (fu >= 0) mMat[fv * nFree + fu] -= g;
      }

      let corrQ: f64 = ((nExp - 1.0) / nExp) * qM3s[p];
      let h0u: f64 = fu < 0 ? w.fixedHeadM[u] : 0.0;
      let h0v: f64 = fv < 0 ? w.fixedHeadM[v] : 0.0;
      let rhsTerm: f64 = corrQ + g * (h0u - h0v);
      if (fu >= 0) rhs[fu] -= rhsTerm;
      if (fv >= 0) rhs[fv] += rhsTerm;
    }

    for (let i: i32 = 0; i < nFree; i += 1) {
      if (mMat[i * nFree + i] < 1.0e-12) mMat[i * nFree + i] = 1.0e-6;
    }

    if (choleskyFactorF64(nFree, mMat)) {
      choleskySolveF64(nFree, mMat, rhs, hFree);
    } else if (luFactorF64(nFree, mMat, piv)) {
      luSolveF64(nFree, mMat, piv, rhs, hFree);
    } else {
      break;
    }

    maxDeltaH = 0.0;
    for (let i: i32 = 0; i < nn; i += 1) {
      let fi: i32 = nodeToFree[i];
      if (fi >= 0) {
        let dh: f64 = fabs(hFree[fi] - w.headM[i]);
        if (dh > maxDeltaH) maxDeltaH = dh;
        w.headM[i] = hFree[fi];
      }
    }

    for (let p: i32 = 0; p < np; p += 1) {
      let u: i32 = w.fromNode[p];
      let v: i32 = w.toNode[p];
      let corrQ: f64 = ((nExp - 1.0) / nExp) * qM3s[p];
      qNewM3s[p] = corrQ + condP[p] * (w.headM[u] - w.headM[v]);
    }

    maxResLps = 0.0;
    for (let p: i32 = 0; p < np; p += 1) {
      let dq: f64 = fabs(qNewM3s[p] - qM3s[p]) * 1000.0;
      if (dq > maxResLps) maxResLps = dq;
      qM3s[p] = qNewM3s[p];
    }

    if (maxDeltaH <= tol && maxResLps <= tol * 10.0) {
      converged = true;
      break;
    }
  }

  for (let p: i32 = 0; p < np; p += 1) {
    w.flowLps[p] = qM3s[p] * 1000.0;
    let u: i32 = w.fromNode[p];
    let v: i32 = w.toNode[p];
    w.headLossM[p] = w.headM[u] - w.headM[v];
  }

  return WaterNetworkResult {
    converged: converged,
    iterations: iters,
    maxHeadDeltaM: maxDeltaH,
    maxFlowResidualLps: maxResLps
  };
}

export fn waterHeadSensitivityKernel(
  w: ptr<WaterNetworkSolver>,
  pool: ptr<ScratchPool>,
  outSensMatrix: ptr<f64>
): bool {
  let nn: i32 = w.nNodes;
  let np: i32 = w.nPipes;
  if (nn <= 0) return false;
  let isDarcy: bool = false;
  match (w.formula) {
    HazenWilliams => { isDarcy = false; },
    DarcyWeisbach => { isDarcy = true; }
  }
  let ok: bool = false;
  with (pool.scope()) {
    let nodeToFree: ptr<i32> = pool.allocI32(nn);
    let yRed: ptr<f64> = pool.allocF64(nn * nn);
    let eCol: ptr<f64> = pool.allocF64(nn);
    let xCol: ptr<f64> = pool.allocF64(nn);
    let piv: ptr<i32> = pool.allocI32(nn);
    let tmpOut: ptr<f64> = pool.allocF64(2);

    let nFree: i32 = 0;
    for (let i: i32 = 0; i < nn; i += 1) {
      if (w.nodeKind[i] == 0) {
        nodeToFree[i] = nFree;
        nFree += 1;
      } else {
        nodeToFree[i] = -1;
      }
    }
    for (let i: i32 = 0; i < nn * nn; i += 1) outSensMatrix[i] = 0.0;
    if (nFree == 0) {
      ok = true;
    } else {
      for (let i: i32 = 0; i < nFree * nFree; i += 1) yRed[i] = 0.0;
      for (let p: i32 = 0; p < np; p += 1) {
        let qM3s: f64 = w.flowLps[p] * 1.0e-3;
        pipeResistanceAndDerivative(isDarcy, w.lengthM[p], w.diameterM[p], w.roughness[p], qM3s, tmpOut + 1, tmpOut);
        let gLpsPerM: f64 = 1000.0 / fmax(1.0e-12, tmpOut[0]);
        let fu: i32 = nodeToFree[w.fromNode[p]];
        let fv: i32 = nodeToFree[w.toNode[p]];
        if (fu >= 0) {
          yRed[fu * nFree + fu] += gLpsPerM;
          if (fv >= 0) yRed[fu * nFree + fv] -= gLpsPerM;
        }
        if (fv >= 0) {
          yRed[fv * nFree + fv] += gLpsPerM;
          if (fu >= 0) yRed[fv * nFree + fu] -= gLpsPerM;
        }
      }
      for (let i: i32 = 0; i < nFree; i += 1) {
        if (yRed[i * nFree + i] < 1.0e-9) yRed[i * nFree + i] = 1.0;
      }

      if (luFactorF64(nFree, yRed, piv)) {
        for (let c: i32 = 0; c < nFree; c += 1) {
          for (let r: i32 = 0; r < nFree; r += 1) eCol[r] = r == c ? 1.0 : 0.0;
          luSolveF64(nFree, yRed, piv, eCol, xCol);
          for (let i: i32 = 0; i < nn; i += 1) {
            let fi: i32 = nodeToFree[i];
            if (fi < 0) continue;
            for (let j: i32 = 0; j < nn; j += 1) {
              if (nodeToFree[j] == c) {
                outSensMatrix[i * nn + j] = xCol[fi];
              }
            }
          }
        }
        ok = true;
      }
    }
  }
  return ok;
}

// ============================================================================
// 2. BioChemReactor: Michaelis-Menten / Hill / Arrhenius Mass-Action & Stoich
// ============================================================================

export const GAS_CONST_R_JMOLK: f64 = 8.314462618;

export struct BioChemReactor {
  nSpecies: i32;
  nReactions: i32;
  kind: ReactorKind;
  volumeL: f64;
  flowRateLps: f64;
  temperatureK: f64;

  // Stoichiometric matrix N [nSpecies x nReactions] row-major
  stoich: ptr<f64>;
  cFeed: ptr<f64>;

  // Reaction kinetics SoA
  rateLaw: ptr<i32>;
  sub1: ptr<i32>;
  sub2: ptr<i32>;
  prod1: ptr<i32>;
  kPreExp: ptr<f64>;
  eActJmol: ptr<f64>;
  vMax: ptr<f64>;
  km: ptr<f64>;
  hillN: ptr<f64>;
  kRev: ptr<f64>;

  fn create(
    pool: ptr<ScratchPool>,
    nSpecies: i32,
    nReactions: i32,
    kind: ReactorKind,
    volumeL: f64,
    flowRateLps: f64,
    temperatureK: f64
  ): ptr<BioChemReactor> {
    return bioChemReactorNew(pool, nSpecies, nReactions, kind, volumeL, flowRateLps, temperatureK);
  }

  fn setStoich(self: ptr<BioChemReactor>, s: SpeciesId, r: ReactionId, coeff: f64): void {
    let si: i32 = s as i32;
    let ri: i32 = r as i32;
    if (si < 0 || si >= self.nSpecies || ri < 0 || ri >= self.nReactions) return;
    self.stoich[si * self.nReactions + ri] = coeff;
  }

  fn setFeed(self: ptr<BioChemReactor>, s: SpeciesId, concFeed: f64): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.nSpecies) self.cFeed[si] = concFeed;
  }

  fn setMassAction(
    self: ptr<BioChemReactor>,
    r: ReactionId,
    s1: SpeciesId,
    s2: i32,
    kPreExp: f64,
    eActJmol: f64
  ): void {
    let ri: i32 = r as i32;
    if (ri < 0 || ri >= self.nReactions) return;
    self.rateLaw[ri] = 0;
    self.sub1[ri] = s1 as i32;
    self.sub2[ri] = s2;
    self.prod1[ri] = -1;
    self.kPreExp[ri] = kPreExp;
    self.eActJmol[ri] = eActJmol;
  }

  fn setReversibleMassAction(
    self: ptr<BioChemReactor>,
    r: ReactionId,
    s1: SpeciesId,
    p1: SpeciesId,
    kFwdPreExp: f64,
    eActJmol: f64,
    kRev: f64
  ): void {
    let ri: i32 = r as i32;
    if (ri < 0 || ri >= self.nReactions) return;
    self.rateLaw[ri] = 3;
    self.sub1[ri] = s1 as i32;
    self.sub2[ri] = -1;
    self.prod1[ri] = p1 as i32;
    self.kPreExp[ri] = kFwdPreExp;
    self.eActJmol[ri] = eActJmol;
    self.kRev[ri] = kRev;
  }

  fn setMichaelisMenten(self: ptr<BioChemReactor>, r: ReactionId, sub: SpeciesId, vMax: f64, km: f64): void {
    let ri: i32 = r as i32;
    if (ri < 0 || ri >= self.nReactions) return;
    self.rateLaw[ri] = 1;
    self.sub1[ri] = sub as i32;
    self.sub2[ri] = -1;
    self.vMax[ri] = vMax;
    self.km[ri] = km > 1.0e-12 ? km : 1.0e-12;
  }

  fn setHill(self: ptr<BioChemReactor>, r: ReactionId, sub: SpeciesId, vMax: f64, km: f64, hillN: f64): void {
    let ri: i32 = r as i32;
    if (ri < 0 || ri >= self.nReactions) return;
    self.rateLaw[ri] = 2;
    self.sub1[ri] = sub as i32;
    self.sub2[ri] = -1;
    self.vMax[ri] = vMax;
    self.km[ri] = km > 1.0e-12 ? km : 1.0e-12;
    self.hillN[ri] = hillN > 0.0 ? hillN : 1.0;
  }

  fn evalRates(self: ptr<BioChemReactor>, c: ptr<f64>, outRates: ptr<f64>): void {
    bioChemEvalRatesKernel(self, c, outRates);
  }

  fn evalRhs(self: ptr<BioChemReactor>, c: ptr<f64>, outDcDt: ptr<f64>, ratesScratch: ptr<f64>): void {
    bioChemEvalRhsKernel(self, c, outDcDt, ratesScratch);
  }

  fn integrateRk4(self: ptr<BioChemReactor>, pool: ptr<ScratchPool>, c: ptr<f64>, dt: f64, steps: i32): void {
    bioChemIntegrateRk4Kernel(self, pool, c, dt, steps);
  }

  fn stoichRank(self: ptr<BioChemReactor>, pool: ptr<ScratchPool>): i32 {
    return bioChemStoichRankKernel(self, pool);
  }
}

export fn bioChemReactorNew(
  pool: ptr<ScratchPool>,
  nSpecies: i32,
  nReactions: i32,
  kind: ReactorKind,
  volumeL: f64,
  flowRateLps: f64,
  temperatureK: f64
): ptr<BioChemReactor> {
  let br: ptr<BioChemReactor> = pool.allocBytes(sizeof(BioChemReactor) as i32) as ptr<BioChemReactor>;
  let ns: i32 = nSpecies > 0 ? nSpecies : 1;
  let nr: i32 = nReactions > 0 ? nReactions : 1;
  br.nSpecies = nSpecies;
  br.nReactions = nReactions;
  br.kind = kind;
  br.volumeL = volumeL > 1.0e-9 ? volumeL : 1.0;
  br.flowRateLps = flowRateLps > 0.0 ? flowRateLps : 0.0;
  br.temperatureK = temperatureK > 1.0 ? temperatureK : 298.15;

  br.stoich = pool.allocF64(ns * nr);
  br.cFeed = pool.allocF64(ns);
  for (let i: i32 = 0; i < ns * nr; i += 1) br.stoich[i] = 0.0;
  for (let i: i32 = 0; i < ns; i += 1) br.cFeed[i] = 0.0;

  br.rateLaw = pool.allocI32(nr);
  br.sub1 = pool.allocI32(nr);
  br.sub2 = pool.allocI32(nr);
  br.prod1 = pool.allocI32(nr);
  br.kPreExp = pool.allocF64(nr);
  br.eActJmol = pool.allocF64(nr);
  br.vMax = pool.allocF64(nr);
  br.km = pool.allocF64(nr);
  br.hillN = pool.allocF64(nr);
  br.kRev = pool.allocF64(nr);
  for (let r: i32 = 0; r < nr; r += 1) {
    br.rateLaw[r] = 0;
    br.sub1[r] = -1;
    br.sub2[r] = -1;
    br.prod1[r] = -1;
    br.kPreExp[r] = 0.0;
    br.eActJmol[r] = 0.0;
    br.vMax[r] = 0.0;
    br.km[r] = 1.0;
    br.hillN[r] = 1.0;
    br.kRev[r] = 0.0;
  }
  return br;
}

@no_gc
export fn arrheniusRateConst(kPreExp: f64, eActJmol: f64, temperatureK: f64): f64 {
  if (eActJmol == 0.0) return kPreExp;
  return kPreExp * expF64(-eActJmol / (GAS_CONST_R_JMOLK * temperatureK));
}

@no_gc
export fn bioChemEvalRatesKernel(br: ptr<BioChemReactor>, c: ptr<f64>, outRates: ptr<f64>): void {
  let nr: i32 = br.nReactions;
  let tempK: f64 = br.temperatureK;
  for (let r: i32 = 0; r < nr; r += 1) {
    let law: i32 = br.rateLaw[r];
    let s1: i32 = br.sub1[r];
    let c1: f64 = s1 >= 0 ? fmax(0.0, c[s1]) : 1.0;

    if (law == 0) {
      let kFwd: f64 = arrheniusRateConst(br.kPreExp[r], br.eActJmol[r], tempK);
      let s2: i32 = br.sub2[r];
      let c2: f64 = s2 >= 0 ? fmax(0.0, c[s2]) : 1.0;
      outRates[r] = kFwd * c1 * c2;
    } else if (law == 1) {
      outRates[r] = (br.vMax[r] * c1) / (br.km[r] + c1);
    } else if (law == 2) {
      let hn: f64 = br.hillN[r];
      let sn: f64 = powF64(c1, hn);
      let kn: f64 = powF64(br.km[r], hn);
      outRates[r] = (br.vMax[r] * sn) / (kn + sn);
    } else {
      let kFwd: f64 = arrheniusRateConst(br.kPreExp[r], br.eActJmol[r], tempK);
      let p1: i32 = br.prod1[r];
      let cp1: f64 = p1 >= 0 ? fmax(0.0, c[p1]) : 0.0;
      outRates[r] = kFwd * c1 - br.kRev[r] * cp1;
    }
  }
}

@no_gc
export fn bioChemEvalRhsKernel(
  br: ptr<BioChemReactor>,
  c: ptr<f64>,
  outDcDt: ptr<f64>,
  ratesScratch: ptr<f64>
): void {
  bioChemEvalRatesKernel(br, c, ratesScratch);
  let ns: i32 = br.nSpecies;
  let nr: i32 = br.nReactions;
  let isCstr: bool = false;
  match (br.kind) {
    Batch => { isCstr = false; },
    Cstr => { isCstr = true; }
  }
  let dilRate: f64 = isCstr ? (br.flowRateLps / br.volumeL) : 0.0;

  for (let s: i32 = 0; s < ns; s += 1) {
    let acc: f64 = 0.0;
    let rowOff: i32 = s * nr;
    for (let r: i32 = 0; r < nr; r += 1) {
      acc += br.stoich[rowOff + r] * ratesScratch[r];
    }
    if (isCstr) {
      acc += dilRate * (br.cFeed[s] - c[s]);
    }
    outDcDt[s] = acc;
  }
}

@no_gc
fn bioChemRk4LoopKernel(
  br: ptr<BioChemReactor>,
  c: ptr<f64>,
  dt: f64,
  steps: i32,
  k1: ptr<f64>,
  k2: ptr<f64>,
  k3: ptr<f64>,
  k4: ptr<f64>,
  cTmp: ptr<f64>,
  rScr: ptr<f64>
): void {
  let ns: i32 = br.nSpecies;
  let halfDt: f64 = 0.5 * dt;
  let sixthDt: f64 = dt / 6.0;
  for (let step: i32 = 0; step < steps; step += 1) {
    bioChemEvalRhsKernel(br, c, k1, rScr);
    for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = fmax(0.0, c[i] + halfDt * k1[i]);
    bioChemEvalRhsKernel(br, cTmp, k2, rScr);
    for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = fmax(0.0, c[i] + halfDt * k2[i]);
    bioChemEvalRhsKernel(br, cTmp, k3, rScr);
    for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = fmax(0.0, c[i] + dt * k3[i]);
    bioChemEvalRhsKernel(br, cTmp, k4, rScr);
    for (let i: i32 = 0; i < ns; i += 1) {
      c[i] = fmax(0.0, c[i] + sixthDt * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]));
    }
  }
}

export fn bioChemIntegrateRk4Kernel(
  br: ptr<BioChemReactor>,
  pool: ptr<ScratchPool>,
  c: ptr<f64>,
  dt: f64,
  steps: i32
): void {
  let ns: i32 = br.nSpecies > 0 ? br.nSpecies : 1;
  let nr: i32 = br.nReactions > 0 ? br.nReactions : 1;
  with (pool.scope()) {
    let k1: ptr<f64> = pool.allocF64(ns);
    let k2: ptr<f64> = pool.allocF64(ns);
    let k3: ptr<f64> = pool.allocF64(ns);
    let k4: ptr<f64> = pool.allocF64(ns);
    let cTmp: ptr<f64> = pool.allocF64(ns);
    let rScr: ptr<f64> = pool.allocF64(nr);
    bioChemRk4LoopKernel(br, c, dt, steps, k1, k2, k3, k4, cTmp, rScr);
  }
}

export fn bioChemStoichRankKernel(br: ptr<BioChemReactor>, pool: ptr<ScratchPool>): i32 {
  let m: i32 = br.nSpecies;
  let n: i32 = br.nReactions;
  if (m <= 0 || n <= 0) return 0;
  let rank: i32 = 0;
  with (pool.scope()) {
    let mat: ptr<f64> = pool.allocF64(m * n);
    for (let i: i32 = 0; i < m * n; i += 1) mat[i] = br.stoich[i];
    let pRow: i32 = 0;
    for (let col: i32 = 0; col < n && pRow < m; col += 1) {
      let bestR: i32 = pRow;
      let bestV: f64 = fabs(mat[pRow * n + col]);
      for (let r: i32 = pRow + 1; r < m; r += 1) {
        let cand: f64 = fabs(mat[r * n + col]);
        if (cand > bestV) {
          bestV = cand;
          bestR = r;
        }
      }
      if (bestV <= 1.0e-10) continue;
      if (bestR != pRow) {
        for (let j: i32 = col; j < n; j += 1) {
          let tmp: f64 = mat[pRow * n + j];
          mat[pRow * n + j] = mat[bestR * n + j];
          mat[bestR * n + j] = tmp;
        }
      }
      let diag: f64 = mat[pRow * n + col];
      for (let j: i32 = col; j < n; j += 1) mat[pRow * n + j] /= diag;
      for (let r: i32 = 0; r < m; r += 1) {
        if (r == pRow) continue;
        let factor: f64 = mat[r * n + col];
        if (fabs(factor) <= 1.0e-10) continue;
        for (let j: i32 = col; j < n; j += 1) {
          mat[r * n + j] -= factor * mat[pRow * n + j];
        }
      }
      pRow += 1;
      rank += 1;
    }
  }
  return rank;
}

// ============================================================================
// 3. EmFdTdSolver: 1D (Mur ABC) & 2D TMz Yee-Grid FDTD Maxwell Solver
// ============================================================================

export const EM_C0: f64 = 299792458.0;
export const EM_IMP0: f64 = 376.730313668;
export const EM_EPS0: f64 = 8.854187817e-12;
export const EM_MU0: f64 = 1.2566370614e-6;

export struct EmFdTdSolver {
  dim: FdtdDim;
  nx: i32;
  ny: i32;
  dx: f64;
  dy: f64;
  dt: f64;
  srcX: i32;
  srcY: i32;
  stepCount: i32;

  // Fields
  ez: ptr<f64>;
  hx: ptr<f64>;
  hy: ptr<f64>;
  epsR: ptr<f64>;
  sigma: ptr<f64>;

  // 1D Mur ABC state
  ezLeftPrev: f64;
  ezRightPrev: f64;

  fn create1D(pool: ptr<ScratchPool>, numCells: i32, dx: f64, srcCell: i32): ptr<EmFdTdSolver> {
    return emFdtd1DNew(pool, numCells, dx, srcCell);
  }

  fn create2D(
    pool: ptr<ScratchPool>,
    nx: i32,
    ny: i32,
    dx: f64,
    dy: f64,
    srcX: i32,
    srcY: i32
  ): ptr<EmFdTdSolver> {
    return emFdtd2DNew(pool, nx, ny, dx, dy, srcX, srcY);
  }

  fn setEpsR(self: ptr<EmFdTdSolver>, ix: i32, iy: i32, val: f64): void {
    if (ix < 0 || ix >= self.nx || iy < 0 || iy >= self.ny) return;
    self.epsR[ix * self.ny + iy] = val > 1.0 ? val : 1.0;
  }

  fn setConductivity(self: ptr<EmFdTdSolver>, ix: i32, iy: i32, val: f64): void {
    if (ix < 0 || ix >= self.nx || iy < 0 || iy >= self.ny) return;
    self.sigma[ix * self.ny + iy] = val > 0.0 ? val : 0.0;
  }

  fn step1D(self: ptr<EmFdTdSolver>, sourceVal: f64): void {
    emFdtdStep1DKernel(self, sourceVal);
  }

  fn step2D(self: ptr<EmFdTdSolver>, sourceVal: f64): void {
    emFdtdStep2DKernel(self, sourceVal);
  }

  fn getEz(self: ptr<EmFdTdSolver>, ix: i32, iy: i32): f64 {
    if (ix < 0 || ix >= self.nx || iy < 0 || iy >= self.ny) return 0.0;
    return self.ez[ix * self.ny + iy];
  }

  fn totalEnergy(self: ptr<EmFdTdSolver>): f64 {
    return emFdtdEnergyKernel(self);
  }
}

export fn emFdtd1DNew(pool: ptr<ScratchPool>, numCells: i32, dx: f64, srcCell: i32): ptr<EmFdTdSolver> {
  let s: ptr<EmFdTdSolver> = pool.allocBytes(sizeof(EmFdTdSolver) as i32) as ptr<EmFdTdSolver>;
  let n: i32 = numCells > 4 ? numCells : 4;
  s.dim = FdtdDim.Dim1D;
  s.nx = n;
  s.ny = 1;
  s.dx = dx > 1.0e-9 ? dx : 1.0e-3;
  s.dy = s.dx;
  s.dt = (0.99 * s.dx) / EM_C0;
  s.srcX = srcCell;
  s.srcY = 0;
  s.stepCount = 0;

  s.ez = pool.allocF64(n);
  s.hx = pool.allocF64(1);
  s.hy = pool.allocF64(n);
  s.epsR = pool.allocF64(n);
  s.sigma = pool.allocF64(n);
  for (let i: i32 = 0; i < n; i += 1) {
    s.ez[i] = 0.0;
    s.hy[i] = 0.0;
    s.epsR[i] = 1.0;
    s.sigma[i] = 0.0;
  }
  s.ezLeftPrev = 0.0;
  s.ezRightPrev = 0.0;
  return s;
}

export fn emFdtd2DNew(
  pool: ptr<ScratchPool>,
  nx: i32,
  ny: i32,
  dx: f64,
  dy: f64,
  srcX: i32,
  srcY: i32
): ptr<EmFdTdSolver> {
  let s: ptr<EmFdTdSolver> = pool.allocBytes(sizeof(EmFdTdSolver) as i32) as ptr<EmFdTdSolver>;
  let gx: i32 = nx > 4 ? nx : 4;
  let gy: i32 = ny > 4 ? ny : 4;
  let n: i32 = gx * gy;
  s.dim = FdtdDim.Dim2D;
  s.nx = gx;
  s.ny = gy;
  s.dx = dx > 1.0e-9 ? dx : 1.0e-3;
  s.dy = dy > 1.0e-9 ? dy : 1.0e-3;
  // 2D Courant stability limit: dt <= 1 / (c * sqrt(1/dx^2 + 1/dy^2))
  s.dt = 0.95 / (EM_C0 * sqrtF64(1.0 / (s.dx * s.dx) + 1.0 / (s.dy * s.dy)));
  s.srcX = srcX;
  s.srcY = srcY;
  s.stepCount = 0;

  s.ez = pool.allocF64(n);
  s.hx = pool.allocF64(n);
  s.hy = pool.allocF64(n);
  s.epsR = pool.allocF64(n);
  s.sigma = pool.allocF64(n);
  for (let i: i32 = 0; i < n; i += 1) {
    s.ez[i] = 0.0;
    s.hx[i] = 0.0;
    s.hy[i] = 0.0;
    s.epsR[i] = 1.0;
    s.sigma[i] = 0.0;
  }
  s.ezLeftPrev = 0.0;
  s.ezRightPrev = 0.0;
  return s;
}

@no_gc
export fn emFdtdStep1DKernel(s: ptr<EmFdTdSolver>, sourceVal: f64): void {
  let n: i32 = s.nx;
  let sc: f64 = (EM_C0 * s.dt) / s.dx;
  let murCoeff: f64 = (sc - 1.0) / (sc + 1.0);

  for (let i: i32 = 0; i < n - 1; i += 1) {
    s.hy[i] += (sc / EM_IMP0) * (s.ez[i + 1] - s.ez[i]);
  }
  let ezLeftOld: f64 = s.ez[1];
  let ezRightOld: f64 = s.ez[n - 2];
  for (let i: i32 = 1; i < n - 1; i += 1) {
    s.ez[i] += ((sc * EM_IMP0) / s.epsR[i]) * (s.hy[i] - s.hy[i - 1]);
  }
  if (s.srcX >= 0 && s.srcX < n) {
    s.ez[s.srcX] += sourceVal;
  }
  s.ez[0] = s.ezLeftPrev + murCoeff * (s.ez[1] - s.ez[0]);
  s.ez[n - 1] = s.ezRightPrev + murCoeff * (s.ez[n - 2] - s.ez[n - 1]);
  s.ezLeftPrev = ezLeftOld;
  s.ezRightPrev = ezRightOld;
  s.stepCount += 1;
}

@no_gc
export fn emFdtdStep2DKernel(s: ptr<EmFdTdSolver>, sourceVal: f64): void {
  let nx: i32 = s.nx;
  let ny: i32 = s.ny;
  let dt: f64 = s.dt;
  let dtOverMuDx: f64 = dt / (EM_MU0 * s.dx);
  let dtOverMuDy: f64 = dt / (EM_MU0 * s.dy);

  // Update Hx, Hy on half-step
  for (let ix: i32 = 0; ix < nx; ix += 1) {
    let row: i32 = ix * ny;
    for (let iy: i32 = 0; iy < ny - 1; iy += 1) {
      s.hx[row + iy] -= dtOverMuDy * (s.ez[row + iy + 1] - s.ez[row + iy]);
    }
  }
  for (let ix: i32 = 0; ix < nx - 1; ix += 1) {
    let row: i32 = ix * ny;
    let rowNext: i32 = (ix + 1) * ny;
    for (let iy: i32 = 0; iy < ny; iy += 1) {
      s.hy[row + iy] += dtOverMuDx * (s.ez[rowNext + iy] - s.ez[row + iy]);
    }
  }

  // Update Ez on interior cells (PEC boundaries at outer edges)
  for (let ix: i32 = 1; ix < nx - 1; ix += 1) {
    let row: i32 = ix * ny;
    let rowPrev: i32 = (ix - 1) * ny;
    for (let iy: i32 = 1; iy < ny - 1; iy += 1) {
      let idx: i32 = row + iy;
      let eps: f64 = EM_EPS0 * s.epsR[idx];
      let sig: f64 = s.sigma[idx];
      let loss: f64 = (sig * dt) / (2.0 * eps);
      let ca: f64 = (1.0 - loss) / (1.0 + loss);
      let cb: f64 = (dt / eps) / (1.0 + loss);
      let curlH: f64 = (s.hy[idx] - s.hy[rowPrev + iy]) / s.dx - (s.hx[idx] - s.hx[idx - 1]) / s.dy;
      s.ez[idx] = ca * s.ez[idx] + cb * curlH;
    }
  }

  if (s.srcX > 0 && s.srcX < nx - 1 && s.srcY > 0 && s.srcY < ny - 1) {
    s.ez[s.srcX * ny + s.srcY] += sourceVal;
  }
  s.stepCount += 1;
}

@no_gc
export fn emFdtdEnergyKernel(s: ptr<EmFdTdSolver>): f64 {
  let total: i32 = s.nx * s.ny;
  let energy: f64 = 0.0;
  let dArea: f64 = s.ny == 1 ? s.dx : (s.dx * s.dy);
  for (let i: i32 = 0; i < total; i += 1) {
    let e: f64 = s.ez[i];
    let hx: f64 = s.ny > 1 ? s.hx[i] : 0.0;
    let hy: f64 = s.hy[i];
    energy += 0.5 * (EM_EPS0 * s.epsR[i] * e * e + EM_MU0 * (hx * hx + hy * hy)) * dArea;
  }
  return energy;
}

// ============================================================================
// 4. CableAmpacitySolver: IEC 60287-1-1 / 60287-2-1 Thermal Ladder
// ============================================================================

export struct CableAmpacityResult {
  continuousAmpacityA: f64;
  ratedPowerMva: f64;
  rDcOhmPerKm: f64;
  rAcOhmPerKm: f64;
  skinEffectYs: f64;
  proximityEffectYp: f64;
  dielectricLossWPerM: f64;
  sheathLossLambda1: f64;
  t1: f64;
  t2: f64;
  t3: f64;
  t4: f64;
  tTotal: f64;
  shortCircuit1sKa: f64;
}

export struct CableAmpacitySolver {
  nominalVoltageKv: f64;
  conductor: ConductorMaterial;
  crossSectionMm2: f64;
  insulation: InsulationMaterial;
  insulationThickMm: f64;
  sheathThickMm: f64;
  jacketThickMm: f64;
  numberOfCores: i32;
  bonding: SheathBonding;
  frequencyHz: f64;
  medium: InstallMedium;
  formation: CableFormation;
  burialDepthM: f64;
  soilRhoKmPerW: f64;
  ambientTempC: f64;
  maxConductorTempC: f64;
  axialSpacingMm: f64;
  ductDiameterMm: f64;

  fn createDefault(
    nominalVoltageKv: f64,
    crossSectionMm2: f64,
    conductor: ConductorMaterial,
    insulation: InsulationMaterial
  ): CableAmpacitySolver {
    return cableAmpacityDefault(nominalVoltageKv, crossSectionMm2, conductor, insulation);
  }

  fn solve(self: ptr<CableAmpacitySolver>): CableAmpacityResult {
    return cableAmpacitySolveKernel(self);
  }
}

@no_gc
export fn cableAmpacityDefault(
  nominalVoltageKv: f64,
  crossSectionMm2: f64,
  conductor: ConductorMaterial,
  insulation: InsulationMaterial
): CableAmpacitySolver {
  let maxT: f64 = 90.0;
  match (insulation) {
    Xlpe => { maxT = 90.0; },
    Epr => { maxT = 90.0; },
    Pvc => { maxT = 70.0; },
    Paper => { maxT = 85.0; }
  }
  return CableAmpacitySolver {
    nominalVoltageKv: nominalVoltageKv,
    conductor: conductor,
    crossSectionMm2: crossSectionMm2,
    insulation: insulation,
    insulationThickMm: 8.0,
    sheathThickMm: 1.5,
    jacketThickMm: 3.0,
    numberOfCores: 1,
    bonding: SheathBonding.CrossBonded,
    frequencyHz: 50.0,
    medium: InstallMedium.BuriedDirect,
    formation: CableFormation.Trefoil,
    burialDepthM: 1.0,
    soilRhoKmPerW: 1.0,
    ambientTempC: 20.0,
    maxConductorTempC: maxT,
    axialSpacingMm: 0.0,
    ductDiameterMm: 150.0
  };
}

@no_gc
export fn cableAmpacitySolveKernel(c: ptr<CableAmpacitySolver>): CableAmpacityResult {
  let f: f64 = c.frequencyHz > 0.0 ? c.frequencyHz : 50.0;
  let omega: f64 = 2.0 * MATH_PI * f;

  let rho20: f64 = 1.7241e-8;
  let alpha20: f64 = 0.00393;
  let scK: f64 = 0.143; // Copper XLPE 1s k factor (kA*s^0.5/mm^2)
  match (c.conductor) {
    Copper => { rho20 = 1.7241e-8; alpha20 = 0.00393; scK = 0.143; },
    Aluminum => { rho20 = 2.8264e-8; alpha20 = 0.00403; scK = 0.094; }
  }

  let rhoIns: f64 = 3.5;
  let epsR: f64 = 2.5;
  let tanDelta: f64 = 0.001;
  match (c.insulation) {
    Xlpe => { rhoIns = 3.5; epsR = 2.5; tanDelta = 0.001; },
    Epr => { rhoIns = 3.5; epsR = 3.0; tanDelta = 0.005; },
    Pvc => { rhoIns = 6.0; epsR = 8.0; tanDelta = 0.08; },
    Paper => { rhoIns = 6.0; epsR = 3.5; tanDelta = 0.003; }
  }

  let deltaTheta: f64 = fmax(1.0, c.maxConductorTempC - c.ambientTempC);
  let areaM2: f64 = c.crossSectionMm2 * 1.0e-6;
  let dcMm: f64 = 2.0 * sqrtF64(c.crossSectionMm2 / MATH_PI) * 1.08;
  let r1: f64 = 0.5 * dcMm * 1.0e-3;
  let r2: f64 = r1 + c.insulationThickMm * 1.0e-3;
  let r3: f64 = r2 + c.sheathThickMm * 1.0e-3;
  let r4: f64 = r3 + c.jacketThickMm * 1.0e-3;
  let deM: f64 = 2.0 * r4;

  let rDc20: f64 = rho20 / areaM2;
  let rDcMax: f64 = rDc20 * (1.0 + alpha20 * (c.maxConductorTempC - 20.0));

  let xs2: f64 = ((8.0 * MATH_PI * f) / (rDcMax * 1.0e-7)) * 1.0e-14;
  let xs4: f64 = xs2 * xs2;
  let ys: f64 = xs4 / (192.0 + 0.8 * xs4);

  let sMm: f64 = c.axialSpacingMm > 0.0 ? c.axialSpacingMm : (deM * 1000.0);
  match (c.formation) {
    Trefoil => { sMm = deM * 1000.0; },
    FlatTouching => { if (c.axialSpacingMm <= 0.0) sMm = deM * 1000.0; },
    FlatSpaced => { if (c.axialSpacingMm <= 0.0) sMm = deM * 2000.0; }
  }
  let dcOverS: f64 = fmin(1.0, dcMm / fmax(dcMm, sMm));
  let dcOverS2: f64 = dcOverS * dcOverS;
  let yp: f64 = ys * dcOverS2 * (0.312 * dcOverS2 + 1.18 / (ys + 0.27));
  let rAc: f64 = rDcMax * (1.0 + ys + yp);

  // Dielectric losses Wd
  let capFPerM: f64 = (2.0 * MATH_PI * EM_EPS0 * epsR) / logF64(fmax(1.001, r2 / r1));
  let u0V: f64 = (c.nominalVoltageKv * 1.0e3) / sqrtF64(3.0);
  let wd: f64 = c.nominalVoltageKv >= 33.0 ? (omega * capFPerM * u0V * u0V * tanDelta) : 0.0;

  // Sheath loss factor lambda1
  let lambda1: f64 = 0.0;
  match (c.bonding) {
    BothEnds => {
      let rMean: f64 = 0.5 * (r2 + r3);
      let sheathArea: f64 = MATH_PI * (r3 * r3 - r2 * r2);
      let rs: f64 = 2.14e-7 / fmax(1.0e-12, sheathArea);
      let sM: f64 = sMm * 1.0e-3;
      let xMut: f64 = omega * 2.0e-7 * logF64(fmax(1.05, (2.0 * sM) / (2.0 * rMean)));
      lambda1 = (rs / rAc) * ((xMut * xMut) / (rs * rs + xMut * xMut));
    },
    SinglePoint => { lambda1 = 0.02; },
    CrossBonded => { lambda1 = 0.02; }
  }

  // Thermal resistance ladder T1..T4
  let nCores: f64 = (c.numberOfCores > 0 ? c.numberOfCores : 1) as f64;
  let t1: f64 = (rhoIns / (2.0 * MATH_PI)) * logF64(fmax(1.001, r2 / r1));
  let t2: f64 = 0.0;
  let t3: f64 = (3.5 / (2.0 * MATH_PI)) * logF64(fmax(1.001, r4 / r3));
  let t4: f64 = 0.0;

  match (c.medium) {
    BuriedDirect => {
      let u: f64 = (2.0 * c.burialDepthM) / deM;
      let t4Single: f64 = (c.soilRhoKmPerW / (2.0 * MATH_PI)) * logF64(u + sqrtF64(fmax(1.0, u * u - 1.0)));
      match (c.formation) {
        Trefoil => { t4 = 1.5 * t4Single; },
        FlatTouching => { t4 = 1.8 * t4Single; },
        FlatSpaced => { t4 = 1.2 * t4Single; }
      }
    },
    DuctBank => {
      let dDuct: f64 = (c.ductDiameterMm > 0.0 ? c.ductDiameterMm : 150.0) * 1.0e-3;
      let uDuct: f64 = (2.0 * c.burialDepthM) / dDuct;
      let t4Soil: f64 = (c.soilRhoKmPerW / (2.0 * MATH_PI)) * logF64(uDuct + sqrtF64(fmax(1.0, uDuct * uDuct - 1.0)));
      t4 = 0.1 + t4Soil;
    },
    Tunnel => { t4 = 0.25; },
    FreeAir => { t4 = 1.0 / (MATH_PI * deM * 10.0); }
  }

  let numer: f64 = deltaTheta - wd * (0.5 * t1 + nCores * (t2 + t3 + t4));
  let denom: f64 = rAc * (t1 + nCores * (1.0 + lambda1) * t2 + nCores * (1.0 + lambda1) * (t3 + t4));
  let ampA: f64 = (numer > 0.0 && denom > 0.0) ? sqrtF64(numer / denom) : 0.0;
  let ratedMva: f64 = (sqrtF64(3.0) * c.nominalVoltageKv * ampA) / 1000.0;

  return CableAmpacityResult {
    continuousAmpacityA: ampA,
    ratedPowerMva: ratedMva,
    rDcOhmPerKm: rDcMax * 1000.0,
    rAcOhmPerKm: rAc * 1000.0,
    skinEffectYs: ys,
    proximityEffectYp: yp,
    dielectricLossWPerM: wd,
    sheathLossLambda1: lambda1,
    t1: t1,
    t2: t2,
    t3: t3,
    t4: t4,
    tTotal: t1 + t2 + t3 + t4,
    shortCircuit1sKa: scK * c.crossSectionMm2
  };
}

// ============================================================================
// 5. PhysioPBPK: Multi-Compartment Physiologically Based Pharmacokinetic Model
// ============================================================================

export struct PhysioPBPK {
  nOrgans: i32;
  vPlasmaL: f64;
  qCardiacLph: f64;
  kaPerHr: f64;
  bioavailF: f64;
  clRenalLph: f64;

  // Dynamic state
  gutDoseMg: f64;
  cPlasmaMgpL: f64;
  eliminatedMg: f64;
  totalAdministeredMg: f64;
  timeHr: f64;

  // Organ SoA [nOrgans]
  volL: ptr<f64>;
  bloodFlowLph: ptr<f64>;
  kpPartition: ptr<f64>;
  clLinearLph: ptr<f64>;
  vMaxMgph: ptr<f64>;
  kmMgpL: ptr<f64>;
  concMgpL: ptr<f64>;

  fn create(
    pool: ptr<ScratchPool>,
    nOrgans: i32,
    vPlasmaL: f64,
    qCardiacLph: f64,
    kaPerHr: f64,
    bioavailF: f64,
    clRenalLph: f64
  ): ptr<PhysioPBPK> {
    return physioPbpkNew(pool, nOrgans, vPlasmaL, qCardiacLph, kaPerHr, bioavailF, clRenalLph);
  }

  fn setOrgan(
    self: ptr<PhysioPBPK>,
    organ: OrganId,
    volL: f64,
    bloodFlowLph: f64,
    kpPartition: f64,
    clLinearLph: f64,
    vMaxMgph: f64,
    kmMgpL: f64
  ): void {
    let idx: i32 = organ as i32;
    if (idx < 0 || idx >= self.nOrgans) return;
    self.volL[idx] = volL > 1.0e-6 ? volL : 1.0e-6;
    self.bloodFlowLph[idx] = bloodFlowLph >= 0.0 ? bloodFlowLph : 0.0;
    self.kpPartition[idx] = kpPartition > 1.0e-6 ? kpPartition : 1.0;
    self.clLinearLph[idx] = clLinearLph >= 0.0 ? clLinearLph : 0.0;
    self.vMaxMgph[idx] = vMaxMgph >= 0.0 ? vMaxMgph : 0.0;
    self.kmMgpL[idx] = kmMgpL > 1.0e-9 ? kmMgpL : 1.0;
    self.concMgpL[idx] = 0.0;
  }

  fn administerOral(self: ptr<PhysioPBPK>, doseMg: f64): void {
    self.gutDoseMg += doseMg;
    self.totalAdministeredMg += doseMg * self.bioavailF;
  }

  fn administerIv(self: ptr<PhysioPBPK>, doseMg: f64): void {
    self.cPlasmaMgpL += doseMg / self.vPlasmaL;
    self.totalAdministeredMg += doseMg;
  }

  fn integrateRk4(self: ptr<PhysioPBPK>, pool: ptr<ScratchPool>, dtHr: f64, steps: i32): void {
    physioPbpkIntegrateRk4Kernel(self, pool, dtHr, steps);
  }

  fn totalBodyMassMg(self: ptr<PhysioPBPK>): f64 {
    let m: f64 = self.cPlasmaMgpL * self.vPlasmaL + self.gutDoseMg * self.bioavailF;
    for (let i: i32 = 0; i < self.nOrgans; i += 1) {
      m += self.concMgpL[i] * self.volL[i];
    }
    return m;
  }
}

export fn physioPbpkNew(
  pool: ptr<ScratchPool>,
  nOrgans: i32,
  vPlasmaL: f64,
  qCardiacLph: f64,
  kaPerHr: f64,
  bioavailF: f64,
  clRenalLph: f64
): ptr<PhysioPBPK> {
  let p: ptr<PhysioPBPK> = pool.allocBytes(sizeof(PhysioPBPK) as i32) as ptr<PhysioPBPK>;
  let no: i32 = nOrgans > 0 ? nOrgans : 1;
  p.nOrgans = nOrgans;
  p.vPlasmaL = vPlasmaL > 1.0e-6 ? vPlasmaL : 3.0;
  p.qCardiacLph = qCardiacLph > 0.0 ? qCardiacLph : 300.0;
  p.kaPerHr = kaPerHr >= 0.0 ? kaPerHr : 1.0;
  p.bioavailF = bioavailF >= 0.0 ? bioavailF : 1.0;
  p.clRenalLph = clRenalLph >= 0.0 ? clRenalLph : 0.0;

  p.gutDoseMg = 0.0;
  p.cPlasmaMgpL = 0.0;
  p.eliminatedMg = 0.0;
  p.totalAdministeredMg = 0.0;
  p.timeHr = 0.0;

  p.volL = pool.allocF64(no);
  p.bloodFlowLph = pool.allocF64(no);
  p.kpPartition = pool.allocF64(no);
  p.clLinearLph = pool.allocF64(no);
  p.vMaxMgph = pool.allocF64(no);
  p.kmMgpL = pool.allocF64(no);
  p.concMgpL = pool.allocF64(no);
  for (let i: i32 = 0; i < no; i += 1) {
    p.volL[i] = 1.0;
    p.bloodFlowLph[i] = 0.0;
    p.kpPartition[i] = 1.0;
    p.clLinearLph[i] = 0.0;
    p.vMaxMgph[i] = 0.0;
    p.kmMgpL[i] = 1.0;
    p.concMgpL[i] = 0.0;
  }
  return p;
}

@no_gc
export fn physioPbpkEvalRhsKernel(p: ptr<PhysioPBPK>, yState: ptr<f64>, outDyDt: ptr<f64>): void {
  // State layout: y[0] = gutDoseMg, y[1] = cPlasmaMgpL, y[2] = eliminatedMg, y[3 + i] = organ concMgpL[i]
  let gut: f64 = fmax(0.0, yState[0]);
  let cPl: f64 = fmax(0.0, yState[1]);
  let nOrg: i32 = p.nOrgans;

  let absRateMgph: f64 = p.kaPerHr * gut * p.bioavailF;
  outDyDt[0] = -p.kaPerHr * gut;

  let plasmaFluxMgph: f64 = absRateMgph - p.clRenalLph * cPl;
  let elimRateMgph: f64 = p.clRenalLph * cPl;

  for (let i: i32 = 0; i < nOrg; i += 1) {
    let cOrg: f64 = fmax(0.0, yState[3 + i]);
    let qOrg: f64 = p.bloodFlowLph[i];
    let cVenOut: f64 = cOrg / p.kpPartition[i];
    let clLin: f64 = p.clLinearLph[i] * cVenOut;
    let clMm: f64 = p.vMaxMgph[i] > 0.0 ? (p.vMaxMgph[i] * cVenOut) / (p.kmMgpL[i] + cVenOut) : 0.0;
    let orgMetab: f64 = clLin + clMm;

    outDyDt[3 + i] = (qOrg * (cPl - cVenOut) - orgMetab) / p.volL[i];
    plasmaFluxMgph += qOrg * (cVenOut - cPl);
    elimRateMgph += orgMetab;
  }

  outDyDt[1] = plasmaFluxMgph / p.vPlasmaL;
  outDyDt[2] = elimRateMgph;
}

@no_gc
fn physioPbpkRk4LoopKernel(
  p: ptr<PhysioPBPK>,
  dtHr: f64,
  steps: i32,
  y: ptr<f64>,
  yTmp: ptr<f64>,
  k1: ptr<f64>,
  k2: ptr<f64>,
  k3: ptr<f64>,
  k4: ptr<f64>
): void {
  let dim: i32 = 3 + p.nOrgans;
  y[0] = p.gutDoseMg;
  y[1] = p.cPlasmaMgpL;
  y[2] = p.eliminatedMg;
  for (let i: i32 = 0; i < p.nOrgans; i += 1) y[3 + i] = p.concMgpL[i];

  let halfDt: f64 = 0.5 * dtHr;
  let sixthDt: f64 = dtHr / 6.0;
  for (let s: i32 = 0; s < steps; s += 1) {
    physioPbpkEvalRhsKernel(p, y, k1);
    for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = fmax(0.0, y[i] + halfDt * k1[i]);
    physioPbpkEvalRhsKernel(p, yTmp, k2);
    for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = fmax(0.0, y[i] + halfDt * k2[i]);
    physioPbpkEvalRhsKernel(p, yTmp, k3);
    for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = fmax(0.0, y[i] + dtHr * k3[i]);
    physioPbpkEvalRhsKernel(p, yTmp, k4);
    for (let i: i32 = 0; i < dim; i += 1) {
      y[i] = fmax(0.0, y[i] + sixthDt * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]));
    }
    p.timeHr += dtHr;
  }

  p.gutDoseMg = y[0];
  p.cPlasmaMgpL = y[1];
  p.eliminatedMg = y[2];
  for (let i: i32 = 0; i < p.nOrgans; i += 1) p.concMgpL[i] = y[3 + i];
}

export fn physioPbpkIntegrateRk4Kernel(
  p: ptr<PhysioPBPK>,
  pool: ptr<ScratchPool>,
  dtHr: f64,
  steps: i32
): void {
  let dim: i32 = 3 + (p.nOrgans > 0 ? p.nOrgans : 0);
  with (pool.scope()) {
    let y: ptr<f64> = pool.allocF64(dim);
    let yTmp: ptr<f64> = pool.allocF64(dim);
    let k1: ptr<f64> = pool.allocF64(dim);
    let k2: ptr<f64> = pool.allocF64(dim);
    let k3: ptr<f64> = pool.allocF64(dim);
    let k4: ptr<f64> = pool.allocF64(dim);
    physioPbpkRk4LoopKernel(p, dtHr, steps, y, yTmp, k1, k2, k3, k4);
  }
}
