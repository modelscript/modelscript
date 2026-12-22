// SPDX-License-Identifier: AGPL-3.0-or-later
// Fluids, Biochemical Engineering, Electromagnetics, Cable Thermal, & PBPK Kernels:
// - WaterNetworkSolver (Hazen-Williams / Darcy-Weisbach GGA; reuses math/dense Cholesky/matInv & math/numeric LU)
// - BioChemReactor (Michaelis-Menten / Hill / Arrhenius Mass-Action CSTR/Batch RHS & Stoich Rank)
// - EmFdTdSolver (1D Mur ABC & 2D TMz Yee-Grid FDTD Maxwell Solver)
// - CableAmpacitySolver (IEC 60287-1-1 / 60287-2-1 Thermal Ladder & Ampacity Solver)
// - PhysioPBPK (Multi-Compartment Physiologically Based Pharmacokinetic ODE Model)
import { PI, abs, exp, log, log10, max, min, pow, sqrt } from "../../core/math";
import { choleskyDecompose, choleskySolve, matInv } from "../../math/dense";
import { luSolveInPlace } from "../../math/numeric";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";

// ============================================================================
// Domain Enums
// ============================================================================

export enum PipeNodeKind {
  Junction = 0,
  Reservoir = 1,
  Tank = 2,
}

export enum HeadLossFormula {
  HazenWilliams = 0,
  DarcyWeisbach = 1,
}

export enum ReactorKind {
  Batch = 0,
  Cstr = 1,
}

export enum RateLawKind {
  MassAction = 0,
  MichaelisMenten = 1,
  Hill = 2,
  ReversibleMassAction = 3,
}

export enum FdtdDim {
  Dim1D = 1,
  Dim2D = 2,
}

export enum ConductorMaterial {
  Copper = 0,
  Aluminum = 1,
}

export enum InsulationMaterial {
  Xlpe = 0,
  Epr = 1,
  Pvc = 2,
  Paper = 3,
}

export enum InstallMedium {
  BuriedDirect = 0,
  DuctBank = 1,
  Tunnel = 2,
  FreeAir = 3,
}

export enum CableFormation {
  Trefoil = 0,
  FlatTouching = 1,
  FlatSpaced = 2,
}

export enum SheathBonding {
  BothEnds = 0,
  SinglePoint = 1,
  CrossBonded = 2,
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

export class WaterNetworkSolver {
  nNodes: i32;
  nPipes: i32;
  formula: HeadLossFormula;
  nodeKind: i32*;
  elevationM: f64*;
  demandLps: f64*;
  headM: f64*;
  fixedHeadM: f64*;
  fromNode: i32*;
  toNode: i32*;
  lengthM: f64*;
  diameterM: f64*;
  roughness: f64*;
  flowLps: f64*;
  headLossM: f64*;
}

export function waterNetworkSolverNew(
  nNodes: i32,
  nPipes: i32,
  formula: HeadLossFormula
): WaterNetworkSolver {
  let nn: i32 = nNodes if nNodes > 0 else 1;
  let np: i32 = nPipes if nPipes > 0 else 1;
  let w: WaterNetworkSolver = 0 as WaterNetworkSolver;
  unsafe {
    w = alloc(sizeof(WaterNetworkSolver)) as WaterNetworkSolver;
    w.nNodes = nNodes;
    w.nPipes = nPipes;
    w.formula = formula;
    w.nodeKind = alloc((nn as usize) * 4) as i32*;
    w.elevationM = alloc((nn as usize) * 8) as f64*;
    w.demandLps = alloc((nn as usize) * 8) as f64*;
    w.headM = alloc((nn as usize) * 8) as f64*;
    w.fixedHeadM = alloc((nn as usize) * 8) as f64*;
    w.fromNode = alloc((np as usize) * 4) as i32*;
    w.toNode = alloc((np as usize) * 4) as i32*;
    w.lengthM = alloc((np as usize) * 8) as f64*;
    w.diameterM = alloc((np as usize) * 8) as f64*;
    w.roughness = alloc((np as usize) * 8) as f64*;
    w.flowLps = alloc((np as usize) * 8) as f64*;
    w.headLossM = alloc((np as usize) * 8) as f64*;
  }
  return w;
}

export function waterSetNode(
  w: WaterNetworkSolver,
  nodeIdx: i32,
  kind: PipeNodeKind,
  elevationM: f64,
  demandLps: f64,
  fixedHeadM: f64
): void {
  if (nodeIdx < 0 || nodeIdx >= w.nNodes) return;
  let k: i32 = kind as i32;
  unsafe {
    w.nodeKind[nodeIdx] = k;
    w.elevationM[nodeIdx] = elevationM;
    w.demandLps[nodeIdx] = demandLps;
    w.fixedHeadM[nodeIdx] = fixedHeadM;
    w.headM[nodeIdx] = (elevationM + 30.0) if k == 0 else fixedHeadM;
  }
}

export function waterSetPipe(
  w: WaterNetworkSolver,
  pipeIdx: i32,
  srcNode: i32,
  dstNode: i32,
  lengthM: f64,
  diameterM: f64,
  roughness: f64,
  initFlowLps: f64
): void {
  if (pipeIdx < 0 || pipeIdx >= w.nPipes) return;
  unsafe {
    w.fromNode[pipeIdx] = srcNode;
    w.toNode[pipeIdx] = dstNode;
    w.lengthM[pipeIdx] = lengthM if lengthM > 0.1 else 0.1;
    w.diameterM[pipeIdx] = diameterM if diameterM > 0.005 else 0.005;
    w.roughness[pipeIdx] = roughness if roughness > 1.0e-7 else 100.0;
    w.flowLps[pipeIdx] = initFlowLps;
    w.headLossM[pipeIdx] = 0.0;
  }
}

export function pipeResistanceAndDerivative(
  isDarcy: bool,
  lengthM: f64,
  diameterM: f64,
  roughness: f64,
  qM3s: f64,
  outLossM: f64*,
  outSlope: f64*
): void {
  let absQ: f64 = abs(qM3s);
  let qReg: f64 = absQ if absQ > 1.0e-7 else 1.0e-7;
  let signQ: f64 = 1.0 if qM3s >= 0.0 else -1.0;

  unsafe {
    if (!isDarcy) {
      let cHw: f64 = roughness if roughness > 1.0 else 100.0;
      let rHw: f64 = (10.67 * lengthM) / (pow(cHw, 1.852) * pow(diameterM, 4.87));
      let nExp: f64 = 1.852;
      let fVal: f64 = rHw * pow(qReg, nExp - 1.0);
      outLossM[0] = fVal * qM3s;
      outSlope[0] = nExp * fVal;
      return;
    }

    let area: f64 = 0.25 * PI * diameterM * diameterM;
    let vel: f64 = qReg / area;
    let nu: f64 = 1.004e-6;
    let re: f64 = (vel * diameterM) / nu;
    let fFric: f64 = 0.02;
    if (re < 2000.0) {
      fFric = 64.0 / max(1.0, re);
    } else {
      let relEps: f64 = roughness / diameterM;
      let term: f64 = relEps / 3.7 + 5.74 / pow(re, 0.9);
      let lgT: f64 = log10(max(1.0e-12, term));
      fFric = 0.25 / (lgT * lgT);
    }
    let rDw: f64 = (8.0 * fFric * lengthM) / (PI * PI * 9.80665 * pow(diameterM, 5.0));
    let fVal: f64 = rDw * qReg;
    outLossM[0] = signQ * fVal * absQ;
    outSlope[0] = 2.0 * fVal;
  }
}

export function waterSolveGgaKernelImpl(
  w: WaterNetworkSolver,
  tol: f64,
  maxIter: i32,
  nodeToFree: i32*,
  qM3s: f64*,
  qNewM3s: f64*,
  condP: f64*,
  hfP: f64*,
  mMat: f64*,
  cholL: f64*,
  rhs: f64*,
  hFree: f64*,
  vecScr: f64*,
  tmpOut: f64*
): WaterNetworkResult {
  let nn: i32 = w.nNodes;
  let np: i32 = w.nPipes;
  let isDarcy: bool = w.formula == HeadLossFormula.DarcyWeisbach;
  let nExp: f64 = 2.0 if isDarcy else 1.852;

  let converged: bool = false;
  let iters: i32 = 0;
  let maxDeltaH: f64 = 0.0;
  let maxResLps: f64 = 0.0;

  unsafe {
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
      if (abs(q0) < 1.0e-5) {
        let d: f64 = w.diameterM[p];
        q0 = 0.5 * 0.25 * PI * d * d;
      }
      qM3s[p] = q0;
    }

    if (nFree == 0) {
      return WaterNetworkResult {
        converged: true,
        iterations: 0,
        maxHeadDeltaM: 0.0,
        maxFlowResidualLps: 0.0,
      };
    }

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

        pipeResistanceAndDerivative(isDarcy, w.lengthM[p], w.diameterM[p], w.roughness[p], qM3s[p], &tmpOut[1], &tmpOut[0]);
        let dHf: f64 = tmpOut[0];
        if (dHf < 1.0e-12) dHf = 1.0e-12;
        let g: f64 = 1.0 / dHf;
        condP[p] = g;
        hfP[p] = tmpOut[1];

        if (fu >= 0) {
          mMat[fu * nFree + fu] = mMat[fu * nFree + fu] + g;
          if (fv >= 0) mMat[fu * nFree + fv] = mMat[fu * nFree + fv] - g;
        }
        if (fv >= 0) {
          mMat[fv * nFree + fv] = mMat[fv * nFree + fv] + g;
          if (fu >= 0) mMat[fv * nFree + fu] = mMat[fv * nFree + fu] - g;
        }

        let corrQ: f64 = ((nExp - 1.0) / nExp) * qM3s[p];
        let h0u: f64 = w.fixedHeadM[u] if fu < 0 else 0.0;
        let h0v: f64 = w.fixedHeadM[v] if fv < 0 else 0.0;
        let rhsTerm: f64 = corrQ + g * (h0u - h0v);
        if (fu >= 0) rhs[fu] = rhs[fu] - rhsTerm;
        if (fv >= 0) rhs[fv] = rhs[fv] + rhsTerm;
      }

      for (let i: i32 = 0; i < nFree; i += 1) {
        if (mMat[i * nFree + i] < 1.0e-12) mMat[i * nFree + i] = 1.0e-6;
      }

      if (choleskyDecompose(mMat, cholL, nFree as isize)) {
        choleskySolve(cholL, rhs, hFree, vecScr, nFree as isize);
      } else if (luSolveInPlace(mMat, rhs, hFree, nFree as isize)) {
        // Solved via LU fallback
      } else {
        break;
      }

      maxDeltaH = 0.0;
      for (let i: i32 = 0; i < nn; i += 1) {
        let fi: i32 = nodeToFree[i];
        if (fi >= 0) {
          let dh: f64 = abs(hFree[fi] - w.headM[i]);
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
        let dq: f64 = abs(qNewM3s[p] - qM3s[p]) * 1000.0;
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
  }

  return WaterNetworkResult {
    converged: converged,
    iterations: iters,
    maxHeadDeltaM: maxDeltaH,
    maxFlowResidualLps: maxResLps,
  };
}

@alloc(ManualScratch)
export function waterSolveGgaKernel(w: WaterNetworkSolver, tol: f64, maxIter: i32): WaterNetworkResult {
  let nn: i32 = w.nNodes if w.nNodes > 0 else 1;
  let np: i32 = w.nPipes if w.nPipes > 0 else 1;
  let res: WaterNetworkResult = WaterNetworkResult {
    converged: false,
    iterations: 0,
    maxHeadDeltaM: 0.0,
    maxFlowResidualLps: 0.0,
  };
  let saved: usize = scratchMark();
  unsafe {
    let nodeToFree: i32* = scratchAlloc((nn as usize) * 4) as i32*;
    let qM3s: f64* = scratchAlloc((np as usize) * 8) as f64*;
    let qNewM3s: f64* = scratchAlloc((np as usize) * 8) as f64*;
    let condP: f64* = scratchAlloc((np as usize) * 8) as f64*;
    let hfP: f64* = scratchAlloc((np as usize) * 8) as f64*;
    let mMat: f64* = scratchAlloc(((nn * nn) as usize) * 8) as f64*;
    let cholL: f64* = scratchAlloc(((nn * nn) as usize) * 8) as f64*;
    let rhs: f64* = scratchAlloc((nn as usize) * 8) as f64*;
    let hFree: f64* = scratchAlloc((nn as usize) * 8) as f64*;
    let vecScr: f64* = scratchAlloc((nn as usize) * 8) as f64*;
    let tmpOut: f64* = scratchAlloc(16) as f64*;
    res = waterSolveGgaKernelImpl(w, tol, maxIter, nodeToFree, qM3s, qNewM3s, condP, hfP, mMat, cholL, rhs, hFree, vecScr, tmpOut);
  }
  scratchReset(saved);
  return res;
}

@alloc(ManualScratch)
export function waterHeadSensitivityKernel(w: WaterNetworkSolver, outSensMatrix: f64*): bool {
  let nn: i32 = w.nNodes;
  let np: i32 = w.nPipes;
  if (nn <= 0) return false;
  let isDarcy: bool = w.formula == HeadLossFormula.DarcyWeisbach;
  let ok: bool = false;
  let saved: usize = scratchMark();
  unsafe {
    let nodeToFree: i32* = scratchAlloc((nn as usize) * 4) as i32*;
    let yRed: f64* = scratchAlloc(((nn * nn) as usize) * 8) as f64*;
    let yInv: f64* = scratchAlloc(((nn * nn) as usize) * 8) as f64*;
    let yWork: f64* = scratchAlloc(((nn * nn) as usize) * 8) as f64*;
    let tmpOut: f64* = scratchAlloc(16) as f64*;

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
        pipeResistanceAndDerivative(isDarcy, w.lengthM[p], w.diameterM[p], w.roughness[p], qM3s, &tmpOut[1], &tmpOut[0]);
        let gLpsPerM: f64 = 1000.0 / max(1.0e-12, tmpOut[0]);
        let fu: i32 = nodeToFree[w.fromNode[p]];
        let fv: i32 = nodeToFree[w.toNode[p]];
        if (fu >= 0) {
          yRed[fu * nFree + fu] = yRed[fu * nFree + fu] + gLpsPerM;
          if (fv >= 0) yRed[fu * nFree + fv] = yRed[fu * nFree + fv] - gLpsPerM;
        }
        if (fv >= 0) {
          yRed[fv * nFree + fv] = yRed[fv * nFree + fv] + gLpsPerM;
          if (fu >= 0) yRed[fv * nFree + fu] = yRed[fv * nFree + fu] - gLpsPerM;
        }
      }
      for (let i: i32 = 0; i < nFree; i += 1) {
        if (yRed[i * nFree + i] < 1.0e-9) yRed[i * nFree + i] = 1.0;
      }

      if (matInv(yRed, yInv, yWork, nFree as isize)) {
        for (let i: i32 = 0; i < nn; i += 1) {
          let fi: i32 = nodeToFree[i];
          if (fi < 0) continue;
          for (let j: i32 = 0; j < nn; j += 1) {
            let fj: i32 = nodeToFree[j];
            if (fj >= 0) outSensMatrix[i * nn + j] = yInv[fi * nFree + fj];
          }
        }
        ok = true;
      }
    }
  }
  scratchReset(saved);
  return ok;
}

// ============================================================================
// 2. BioChemReactor: Michaelis-Menten / Hill / Arrhenius Mass-Action & Stoich
// ============================================================================

export const GAS_CONST_R_JMOLK: f64 = 8.314462618;

export class BioChemReactor {
  nSpecies: i32;
  nReactions: i32;
  kind: ReactorKind;
  volumeL: f64;
  flowRateLps: f64;
  temperatureK: f64;
  stoich: f64*;
  cFeed: f64*;
  rateLaw: i32*;
  sub1: i32*;
  sub2: i32*;
  prod1: i32*;
  kPreExp: f64*;
  eActJmol: f64*;
  vMax: f64*;
  km: f64*;
  hillN: f64*;
  kRev: f64*;
}

export function bioChemReactorNew(
  nSpecies: i32,
  nReactions: i32,
  kind: ReactorKind,
  volumeL: f64,
  flowRateLps: f64,
  temperatureK: f64
): BioChemReactor {
  let ns: i32 = nSpecies if nSpecies > 0 else 1;
  let nr: i32 = nReactions if nReactions > 0 else 1;
  let br: BioChemReactor = 0 as BioChemReactor;
  unsafe {
    br = alloc(sizeof(BioChemReactor)) as BioChemReactor;
    br.nSpecies = nSpecies;
    br.nReactions = nReactions;
    br.kind = kind;
    br.volumeL = volumeL if volumeL > 1.0e-9 else 1.0;
    br.flowRateLps = flowRateLps if flowRateLps > 0.0 else 0.0;
    br.temperatureK = temperatureK if temperatureK > 1.0 else 298.15;

    br.stoich = alloc(((ns * nr) as usize) * 8) as f64*;
    br.cFeed = alloc((ns as usize) * 8) as f64*;
    for (let i: i32 = 0; i < ns * nr; i += 1) br.stoich[i] = 0.0;
    for (let i: i32 = 0; i < ns; i += 1) br.cFeed[i] = 0.0;

    br.rateLaw = alloc((nr as usize) * 4) as i32*;
    br.sub1 = alloc((nr as usize) * 4) as i32*;
    br.sub2 = alloc((nr as usize) * 4) as i32*;
    br.prod1 = alloc((nr as usize) * 4) as i32*;
    br.kPreExp = alloc((nr as usize) * 8) as f64*;
    br.eActJmol = alloc((nr as usize) * 8) as f64*;
    br.vMax = alloc((nr as usize) * 8) as f64*;
    br.km = alloc((nr as usize) * 8) as f64*;
    br.hillN = alloc((nr as usize) * 8) as f64*;
    br.kRev = alloc((nr as usize) * 8) as f64*;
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
  }
  return br;
}

export function bioChemSetStoich(br: BioChemReactor, s: i32, r: i32, coeff: f64): void {
  if (s < 0 || s >= br.nSpecies || r < 0 || r >= br.nReactions) return;
  unsafe { br.stoich[s * br.nReactions + r] = coeff; }
}

export function bioChemSetFeed(br: BioChemReactor, s: i32, concFeed: f64): void {
  if (s >= 0 && s < br.nSpecies) {
    unsafe { br.cFeed[s] = concFeed; }
  }
}

export function bioChemSetMassAction(
  br: BioChemReactor, r: i32, s1: i32, s2: i32, kPreExp: f64, eActJmol: f64
): void {
  if (r < 0 || r >= br.nReactions) return;
  unsafe {
    br.rateLaw[r] = 0;
    br.sub1[r] = s1;
    br.sub2[r] = s2;
    br.prod1[r] = -1;
    br.kPreExp[r] = kPreExp;
    br.eActJmol[r] = eActJmol;
  }
}

export function bioChemSetReversibleMassAction(
  br: BioChemReactor, r: i32, s1: i32, p1: i32, kFwdPreExp: f64, eActJmol: f64, kRev: f64
): void {
  if (r < 0 || r >= br.nReactions) return;
  unsafe {
    br.rateLaw[r] = 3;
    br.sub1[r] = s1;
    br.sub2[r] = -1;
    br.prod1[r] = p1;
    br.kPreExp[r] = kFwdPreExp;
    br.eActJmol[r] = eActJmol;
    br.kRev[r] = kRev;
  }
}

export function bioChemSetMichaelisMenten(br: BioChemReactor, r: i32, sub: i32, vMax: f64, km: f64): void {
  if (r < 0 || r >= br.nReactions) return;
  unsafe {
    br.rateLaw[r] = 1;
    br.sub1[r] = sub;
    br.sub2[r] = -1;
    br.vMax[r] = vMax;
    br.km[r] = km if km > 1.0e-12 else 1.0e-12;
  }
}

export function bioChemSetHill(br: BioChemReactor, r: i32, sub: i32, vMax: f64, km: f64, hillN: f64): void {
  if (r < 0 || r >= br.nReactions) return;
  unsafe {
    br.rateLaw[r] = 2;
    br.sub1[r] = sub;
    br.sub2[r] = -1;
    br.vMax[r] = vMax;
    br.km[r] = km if km > 1.0e-12 else 1.0e-12;
    br.hillN[r] = hillN if hillN > 0.0 else 1.0;
  }
}

export function arrheniusRateConst(kPreExp: f64, eActJmol: f64, temperatureK: f64): f64 {
  if (eActJmol == 0.0) return kPreExp;
  return kPreExp * exp(-eActJmol / (GAS_CONST_R_JMOLK * temperatureK));
}

export function bioChemEvalRatesKernel(br: BioChemReactor, c: f64*, outRates: f64*): void {
  let nr: i32 = br.nReactions;
  let tempK: f64 = br.temperatureK;
  unsafe {
    for (let r: i32 = 0; r < nr; r += 1) {
      let law: i32 = br.rateLaw[r];
      let s1: i32 = br.sub1[r];
      let c1: f64 = max(0.0, c[s1]) if s1 >= 0 else 1.0;

      if (law == 0) {
        let kFwd: f64 = arrheniusRateConst(br.kPreExp[r], br.eActJmol[r], tempK);
        let s2: i32 = br.sub2[r];
        let c2: f64 = max(0.0, c[s2]) if s2 >= 0 else 1.0;
        outRates[r] = kFwd * c1 * c2;
      } else if (law == 1) {
        outRates[r] = (br.vMax[r] * c1) / (br.km[r] + c1);
      } else if (law == 2) {
        let hn: f64 = br.hillN[r];
        let sn: f64 = pow(c1, hn);
        let kn: f64 = pow(br.km[r], hn);
        outRates[r] = (br.vMax[r] * sn) / (kn + sn);
      } else {
        let kFwd: f64 = arrheniusRateConst(br.kPreExp[r], br.eActJmol[r], tempK);
        let p1: i32 = br.prod1[r];
        let cp1: f64 = max(0.0, c[p1]) if p1 >= 0 else 0.0;
        outRates[r] = kFwd * c1 - br.kRev[r] * cp1;
      }
    }
  }
}

export function bioChemEvalRhsKernel(
  br: BioChemReactor,
  c: f64*,
  outDcDt: f64*,
  ratesScratch: f64*
): void {
  bioChemEvalRatesKernel(br, c, ratesScratch);
  let ns: i32 = br.nSpecies;
  let nr: i32 = br.nReactions;
  let isCstr: bool = br.kind == ReactorKind.Cstr;
  let dilRate: f64 = (br.flowRateLps / br.volumeL) if isCstr else 0.0;

  unsafe {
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
}

function bioChemRk4LoopKernel(
  br: BioChemReactor,
  c: f64*,
  dt: f64,
  steps: i32,
  k1: f64*, k2: f64*, k3: f64*, k4: f64*,
  cTmp: f64*, rScr: f64*
): void {
  let ns: i32 = br.nSpecies;
  let halfDt: f64 = 0.5 * dt;
  let sixthDt: f64 = dt / 6.0;
  unsafe {
    for (let step: i32 = 0; step < steps; step += 1) {
      bioChemEvalRhsKernel(br, c, k1, rScr);
      for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = max(0.0, c[i] + halfDt * k1[i]);
      bioChemEvalRhsKernel(br, cTmp, k2, rScr);
      for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = max(0.0, c[i] + halfDt * k2[i]);
      bioChemEvalRhsKernel(br, cTmp, k3, rScr);
      for (let i: i32 = 0; i < ns; i += 1) cTmp[i] = max(0.0, c[i] + dt * k3[i]);
      bioChemEvalRhsKernel(br, cTmp, k4, rScr);
      for (let i: i32 = 0; i < ns; i += 1) {
        c[i] = max(0.0, c[i] + sixthDt * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]));
      }
    }
  }
}

@alloc(ManualScratch)
export function bioChemIntegrateRk4Kernel(br: BioChemReactor, c: f64*, dt: f64, steps: i32): void {
  let ns: i32 = br.nSpecies if br.nSpecies > 0 else 1;
  let nr: i32 = br.nReactions if br.nReactions > 0 else 1;
  let saved: usize = scratchMark();
  unsafe {
    let k1: f64* = scratchAlloc((ns as usize) * 8) as f64*;
    let k2: f64* = scratchAlloc((ns as usize) * 8) as f64*;
    let k3: f64* = scratchAlloc((ns as usize) * 8) as f64*;
    let k4: f64* = scratchAlloc((ns as usize) * 8) as f64*;
    let cTmp: f64* = scratchAlloc((ns as usize) * 8) as f64*;
    let rScr: f64* = scratchAlloc((nr as usize) * 8) as f64*;
    bioChemRk4LoopKernel(br, c, dt, steps, k1, k2, k3, k4, cTmp, rScr);
  }
  scratchReset(saved);
}

@alloc(ManualScratch)
export function bioChemStoichRankKernel(br: BioChemReactor): i32 {
  let m: i32 = br.nSpecies;
  let n: i32 = br.nReactions;
  if (m <= 0 || n <= 0) return 0;
  let rank: i32 = 0;
  let saved: usize = scratchMark();
  unsafe {
    let mat: f64* = scratchAlloc(((m * n) as usize) * 8) as f64*;
    for (let i: i32 = 0; i < m * n; i += 1) mat[i] = br.stoich[i];
    let pRow: i32 = 0;
    for (let col: i32 = 0; col < n && pRow < m; col += 1) {
      let bestR: i32 = pRow;
      let bestV: f64 = abs(mat[pRow * n + col]);
      for (let r: i32 = pRow + 1; r < m; r += 1) {
        let cand: f64 = abs(mat[r * n + col]);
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
      for (let j: i32 = col; j < n; j += 1) mat[pRow * n + j] = mat[pRow * n + j] / diag;
      for (let r: i32 = 0; r < m; r += 1) {
        if (r == pRow) continue;
        let factor: f64 = mat[r * n + col];
        if (abs(factor) <= 1.0e-10) continue;
        for (let j: i32 = col; j < n; j += 1) {
          mat[r * n + j] = mat[r * n + j] - factor * mat[pRow * n + j];
        }
      }
      pRow += 1;
      rank += 1;
    }
  }
  scratchReset(saved);
  return rank;
}

// ============================================================================
// 3. EmFdTdSolver: 1D (Mur ABC) & 2D TMz Yee-Grid FDTD Maxwell Solver
// ============================================================================

export const EM_C0: f64 = 299792458.0;
export const EM_IMP0: f64 = 376.730313668;
export const EM_EPS0: f64 = 8.854187817e-12;
export const EM_MU0: f64 = 1.2566370614e-6;

export class EmFdTdSolver {
  dim: FdtdDim;
  nx: i32;
  ny: i32;
  dx: f64;
  dy: f64;
  dt: f64;
  srcX: i32;
  srcY: i32;
  stepCount: i32;
  ez: f64*;
  hx: f64*;
  hy: f64*;
  epsR: f64*;
  sigma: f64*;
  ezLeftPrev: f64;
  ezRightPrev: f64;
}

export function emFdtd1DNew(numCells: i32, dx: f64, srcCell: i32): EmFdTdSolver {
  let n: i32 = numCells if numCells > 4 else 4;
  let s: EmFdTdSolver = 0 as EmFdTdSolver;
  unsafe {
    s = alloc(sizeof(EmFdTdSolver)) as EmFdTdSolver;
    s.dim = FdtdDim.Dim1D;
    s.nx = n;
    s.ny = 1;
    s.dx = dx if dx > 1.0e-9 else 1.0e-3;
    s.dy = s.dx;
    s.dt = (0.99 * s.dx) / EM_C0;
    s.srcX = srcCell;
    s.srcY = 0;
    s.stepCount = 0;
    s.ez = alloc((n as usize) * 8) as f64*;
    s.hx = alloc(8) as f64*;
    s.hy = alloc((n as usize) * 8) as f64*;
    s.epsR = alloc((n as usize) * 8) as f64*;
    s.sigma = alloc((n as usize) * 8) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      s.ez[i] = 0.0;
      s.hy[i] = 0.0;
      s.epsR[i] = 1.0;
      s.sigma[i] = 0.0;
    }
    s.ezLeftPrev = 0.0;
    s.ezRightPrev = 0.0;
  }
  return s;
}

export function emFdtd2DNew(
  nx: i32, ny: i32, dx: f64, dy: f64, srcX: i32, srcY: i32
): EmFdTdSolver {
  let gx: i32 = nx if nx > 4 else 4;
  let gy: i32 = ny if ny > 4 else 4;
  let n: i32 = gx * gy;
  let s: EmFdTdSolver = 0 as EmFdTdSolver;
  unsafe {
    s = alloc(sizeof(EmFdTdSolver)) as EmFdTdSolver;
    s.dim = FdtdDim.Dim2D;
    s.nx = gx;
    s.ny = gy;
    s.dx = dx if dx > 1.0e-9 else 1.0e-3;
    s.dy = dy if dy > 1.0e-9 else 1.0e-3;
    s.dt = 0.95 / (EM_C0 * sqrt(1.0 / (s.dx * s.dx) + 1.0 / (s.dy * s.dy)));
    s.srcX = srcX;
    s.srcY = srcY;
    s.stepCount = 0;
    s.ez = alloc((n as usize) * 8) as f64*;
    s.hx = alloc((n as usize) * 8) as f64*;
    s.hy = alloc((n as usize) * 8) as f64*;
    s.epsR = alloc((n as usize) * 8) as f64*;
    s.sigma = alloc((n as usize) * 8) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      s.ez[i] = 0.0;
      s.hx[i] = 0.0;
      s.hy[i] = 0.0;
      s.epsR[i] = 1.0;
      s.sigma[i] = 0.0;
    }
    s.ezLeftPrev = 0.0;
    s.ezRightPrev = 0.0;
  }
  return s;
}

export function emFdtdSetEpsR(s: EmFdTdSolver, ix: i32, iy: i32, val: f64): void {
  if (ix < 0 || ix >= s.nx || iy < 0 || iy >= s.ny) return;
  unsafe { s.epsR[ix * s.ny + iy] = val if val > 1.0 else 1.0; }
}

export function emFdtdSetConductivity(s: EmFdTdSolver, ix: i32, iy: i32, val: f64): void {
  if (ix < 0 || ix >= s.nx || iy < 0 || iy >= s.ny) return;
  unsafe { s.sigma[ix * s.ny + iy] = val if val > 0.0 else 0.0; }
}

export function emFdtdGetEz(s: EmFdTdSolver, ix: i32, iy: i32): f64 {
  if (ix < 0 || ix >= s.nx || iy < 0 || iy >= s.ny) return 0.0;
  unsafe { return s.ez[ix * s.ny + iy]; }
}

export function emFdtdStep1DKernel(s: EmFdTdSolver, sourceVal: f64): void {
  let n: i32 = s.nx;
  let sc: f64 = (EM_C0 * s.dt) / s.dx;
  let murCoeff: f64 = (sc - 1.0) / (sc + 1.0);
  unsafe {
    for (let i: i32 = 0; i < n - 1; i += 1) {
      s.hy[i] = s.hy[i] + (sc / EM_IMP0) * (s.ez[i + 1] - s.ez[i]);
    }
    let ezLeftOld: f64 = s.ez[1];
    let ezRightOld: f64 = s.ez[n - 2];
    for (let i: i32 = 1; i < n - 1; i += 1) {
      s.ez[i] = s.ez[i] + ((sc * EM_IMP0) / s.epsR[i]) * (s.hy[i] - s.hy[i - 1]);
    }
    if (s.srcX >= 0 && s.srcX < n) {
      s.ez[s.srcX] = s.ez[s.srcX] + sourceVal;
    }
    s.ez[0] = s.ezLeftPrev + murCoeff * (s.ez[1] - s.ez[0]);
    s.ez[n - 1] = s.ezRightPrev + murCoeff * (s.ez[n - 2] - s.ez[n - 1]);
    s.ezLeftPrev = ezLeftOld;
    s.ezRightPrev = ezRightOld;
  }
  s.stepCount = s.stepCount + 1;
}

export function emFdtdStep2DKernel(s: EmFdTdSolver, sourceVal: f64): void {
  let nx: i32 = s.nx;
  let ny: i32 = s.ny;
  let dt: f64 = s.dt;
  let dtOverMuDx: f64 = dt / (EM_MU0 * s.dx);
  let dtOverMuDy: f64 = dt / (EM_MU0 * s.dy);
  unsafe {
    for (let ix: i32 = 0; ix < nx; ix += 1) {
      let row: i32 = ix * ny;
      for (let iy: i32 = 0; iy < ny - 1; iy += 1) {
        s.hx[row + iy] = s.hx[row + iy] - dtOverMuDy * (s.ez[row + iy + 1] - s.ez[row + iy]);
      }
    }
    for (let ix: i32 = 0; ix < nx - 1; ix += 1) {
      let row: i32 = ix * ny;
      let rowNext: i32 = (ix + 1) * ny;
      for (let iy: i32 = 0; iy < ny; iy += 1) {
        s.hy[row + iy] = s.hy[row + iy] + dtOverMuDx * (s.ez[rowNext + iy] - s.ez[row + iy]);
      }
    }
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
      let sIdx: i32 = s.srcX * ny + s.srcY;
      s.ez[sIdx] = s.ez[sIdx] + sourceVal;
    }
  }
  s.stepCount = s.stepCount + 1;
}

export function emFdtdEnergyKernel(s: EmFdTdSolver): f64 {
  let total: i32 = s.nx * s.ny;
  let energy: f64 = 0.0;
  let dArea: f64 = s.dx if s.ny == 1 else (s.dx * s.dy);
  unsafe {
    for (let i: i32 = 0; i < total; i += 1) {
      let e: f64 = s.ez[i];
      let hx: f64 = s.hx[i] if s.ny > 1 else 0.0;
      let hy: f64 = s.hy[i];
      energy += 0.5 * (EM_EPS0 * s.epsR[i] * e * e + EM_MU0 * (hx * hx + hy * hy)) * dArea;
    }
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
}

export function cableAmpacityDefault(
  nominalVoltageKv: f64,
  crossSectionMm2: f64,
  conductor: ConductorMaterial,
  insulation: InsulationMaterial
): CableAmpacitySolver {
  let maxT: f64 = 90.0;
  if (insulation == InsulationMaterial.Pvc) maxT = 70.0;
  else if (insulation == InsulationMaterial.Paper) maxT = 85.0;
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
    ductDiameterMm: 150.0,
  };
}

export function cableAmpacitySolveKernel(c: CableAmpacitySolver): CableAmpacityResult {
  let f: f64 = c.frequencyHz if c.frequencyHz > 0.0 else 50.0;
  let omega: f64 = 2.0 * PI * f;

  let rho20: f64 = 1.7241e-8;
  let alpha20: f64 = 0.00393;
  let scK: f64 = 0.143;
  if (c.conductor == ConductorMaterial.Aluminum) {
    rho20 = 2.8264e-8;
    alpha20 = 0.00403;
    scK = 0.094;
  }

  let rhoIns: f64 = 3.5;
  let epsR: f64 = 2.5;
  let tanDelta: f64 = 0.001;
  if (c.insulation == InsulationMaterial.Epr) {
    rhoIns = 3.5; epsR = 3.0; tanDelta = 0.005;
  } else if (c.insulation == InsulationMaterial.Pvc) {
    rhoIns = 6.0; epsR = 8.0; tanDelta = 0.08;
  } else if (c.insulation == InsulationMaterial.Paper) {
    rhoIns = 6.0; epsR = 3.5; tanDelta = 0.003;
  }

  let deltaTheta: f64 = max(1.0, c.maxConductorTempC - c.ambientTempC);
  let areaM2: f64 = c.crossSectionMm2 * 1.0e-6;
  let dcMm: f64 = 2.0 * sqrt(c.crossSectionMm2 / PI) * 1.08;
  let r1: f64 = 0.5 * dcMm * 1.0e-3;
  let r2: f64 = r1 + c.insulationThickMm * 1.0e-3;
  let r3: f64 = r2 + c.sheathThickMm * 1.0e-3;
  let r4: f64 = r3 + c.jacketThickMm * 1.0e-3;
  let deM: f64 = 2.0 * r4;

  let rDc20: f64 = rho20 / areaM2;
  let rDcMax: f64 = rDc20 * (1.0 + alpha20 * (c.maxConductorTempC - 20.0));

  let xs2: f64 = ((8.0 * PI * f) / (rDcMax * 1.0e-7)) * 1.0e-14;
  let xs4: f64 = xs2 * xs2;
  let ys: f64 = xs4 / (192.0 + 0.8 * xs4);

  let sMm: f64 = c.axialSpacingMm if c.axialSpacingMm > 0.0 else (deM * 1000.0);
  if (c.formation == CableFormation.Trefoil) {
    sMm = deM * 1000.0;
  } else if (c.formation == CableFormation.FlatTouching) {
    if (c.axialSpacingMm <= 0.0) sMm = deM * 1000.0;
  } else {
    if (c.axialSpacingMm <= 0.0) sMm = deM * 2000.0;
  }
  let dcOverS: f64 = min(1.0, dcMm / max(dcMm, sMm));
  let dcOverS2: f64 = dcOverS * dcOverS;
  let yp: f64 = ys * dcOverS2 * (0.312 * dcOverS2 + 1.18 / (ys + 0.27));
  let rAc: f64 = rDcMax * (1.0 + ys + yp);

  let capFPerM: f64 = (2.0 * PI * EM_EPS0 * epsR) / log(max(1.001, r2 / r1));
  let u0V: f64 = (c.nominalVoltageKv * 1.0e3) / sqrt(3.0);
  let wd: f64 = (omega * capFPerM * u0V * u0V * tanDelta) if c.nominalVoltageKv >= 33.0 else 0.0;

  let lambda1: f64 = 0.02;
  if (c.bonding == SheathBonding.BothEnds) {
    let rMean: f64 = 0.5 * (r2 + r3);
    let sheathArea: f64 = PI * (r3 * r3 - r2 * r2);
    let rs: f64 = 2.14e-7 / max(1.0e-12, sheathArea);
    let sM: f64 = sMm * 1.0e-3;
    let xMut: f64 = omega * 2.0e-7 * log(max(1.05, (2.0 * sM) / (2.0 * rMean)));
    lambda1 = (rs / rAc) * ((xMut * xMut) / (rs * rs + xMut * xMut));
  }

  let nCores: f64 = (c.numberOfCores if c.numberOfCores > 0 else 1) as f64;
  let t1: f64 = (rhoIns / (2.0 * PI)) * log(max(1.001, r2 / r1));
  let t2: f64 = 0.0;
  let t3: f64 = (3.5 / (2.0 * PI)) * log(max(1.001, r4 / r3));
  let t4: f64 = 0.0;

  if (c.medium == InstallMedium.BuriedDirect) {
    let u: f64 = (2.0 * c.burialDepthM) / deM;
    let t4Single: f64 = (c.soilRhoKmPerW / (2.0 * PI)) * log(u + sqrt(max(1.0, u * u - 1.0)));
    if (c.formation == CableFormation.Trefoil) t4 = 1.5 * t4Single;
    else if (c.formation == CableFormation.FlatTouching) t4 = 1.8 * t4Single;
    else t4 = 1.2 * t4Single;
  } else if (c.medium == InstallMedium.DuctBank) {
    let dDuct: f64 = (c.ductDiameterMm if c.ductDiameterMm > 0.0 else 150.0) * 1.0e-3;
    let uDuct: f64 = (2.0 * c.burialDepthM) / dDuct;
    let t4Soil: f64 = (c.soilRhoKmPerW / (2.0 * PI)) * log(uDuct + sqrt(max(1.0, uDuct * uDuct - 1.0)));
    t4 = 0.1 + t4Soil;
  } else if (c.medium == InstallMedium.Tunnel) {
    t4 = 0.25;
  } else {
    t4 = 1.0 / (PI * deM * 10.0);
  }

  let numer: f64 = deltaTheta - wd * (0.5 * t1 + nCores * (t2 + t3 + t4));
  let denom: f64 = rAc * (t1 + nCores * (1.0 + lambda1) * t2 + nCores * (1.0 + lambda1) * (t3 + t4));
  let ampA: f64 = sqrt(numer / denom) if (numer > 0.0 && denom > 0.0) else 0.0;
  let ratedMva: f64 = (sqrt(3.0) * c.nominalVoltageKv * ampA) / 1000.0;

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
    shortCircuit1sKa: scK * c.crossSectionMm2,
  };
}

export function cableAmpacitySolve(c: CableAmpacitySolver): CableAmpacityResult {
  return cableAmpacitySolveKernel(c);
}

// ============================================================================
// 5. PhysioPBPK: Multi-Compartment Physiologically Based Pharmacokinetic Model
// ============================================================================

export class PhysioPBPK {
  nOrgans: i32;
  vPlasmaL: f64;
  qCardiacLph: f64;
  kaPerHr: f64;
  bioavailF: f64;
  clRenalLph: f64;
  gutDoseMg: f64;
  cPlasmaMgpL: f64;
  eliminatedMg: f64;
  totalAdministeredMg: f64;
  timeHr: f64;
  volL: f64*;
  bloodFlowLph: f64*;
  kpPartition: f64*;
  clLinearLph: f64*;
  vMaxMgph: f64*;
  kmMgpL: f64*;
  concMgpL: f64*;
}

export function physioPbpkNew(
  nOrgans: i32,
  vPlasmaL: f64,
  qCardiacLph: f64,
  kaPerHr: f64,
  bioavailF: f64,
  clRenalLph: f64
): PhysioPBPK {
  let no: i32 = nOrgans if nOrgans > 0 else 1;
  let p: PhysioPBPK = 0 as PhysioPBPK;
  unsafe {
    p = alloc(sizeof(PhysioPBPK)) as PhysioPBPK;
    p.nOrgans = nOrgans;
    p.vPlasmaL = vPlasmaL if vPlasmaL > 1.0e-6 else 3.0;
    p.qCardiacLph = qCardiacLph if qCardiacLph > 0.0 else 300.0;
    p.kaPerHr = kaPerHr if kaPerHr >= 0.0 else 1.0;
    p.bioavailF = bioavailF if bioavailF >= 0.0 else 1.0;
    p.clRenalLph = clRenalLph if clRenalLph >= 0.0 else 0.0;
    p.gutDoseMg = 0.0;
    p.cPlasmaMgpL = 0.0;
    p.eliminatedMg = 0.0;
    p.totalAdministeredMg = 0.0;
    p.timeHr = 0.0;
    p.volL = alloc((no as usize) * 8) as f64*;
    p.bloodFlowLph = alloc((no as usize) * 8) as f64*;
    p.kpPartition = alloc((no as usize) * 8) as f64*;
    p.clLinearLph = alloc((no as usize) * 8) as f64*;
    p.vMaxMgph = alloc((no as usize) * 8) as f64*;
    p.kmMgpL = alloc((no as usize) * 8) as f64*;
    p.concMgpL = alloc((no as usize) * 8) as f64*;
    for (let i: i32 = 0; i < no; i += 1) {
      p.volL[i] = 1.0;
      p.bloodFlowLph[i] = 0.0;
      p.kpPartition[i] = 1.0;
      p.clLinearLph[i] = 0.0;
      p.vMaxMgph[i] = 0.0;
      p.kmMgpL[i] = 1.0;
      p.concMgpL[i] = 0.0;
    }
  }
  return p;
}

export function physioPbpkSetOrgan(
  p: PhysioPBPK,
  organIdx: i32,
  volL: f64,
  bloodFlowLph: f64,
  kpPartition: f64,
  clLinearLph: f64,
  vMaxMgph: f64,
  kmMgpL: f64
): void {
  if (organIdx < 0 || organIdx >= p.nOrgans) return;
  unsafe {
    p.volL[organIdx] = volL if volL > 1.0e-6 else 1.0e-6;
    p.bloodFlowLph[organIdx] = bloodFlowLph if bloodFlowLph >= 0.0 else 0.0;
    p.kpPartition[organIdx] = kpPartition if kpPartition > 1.0e-6 else 1.0;
    p.clLinearLph[organIdx] = clLinearLph if clLinearLph >= 0.0 else 0.0;
    p.vMaxMgph[organIdx] = vMaxMgph if vMaxMgph >= 0.0 else 0.0;
    p.kmMgpL[organIdx] = kmMgpL if kmMgpL > 1.0e-9 else 1.0;
    p.concMgpL[organIdx] = 0.0;
  }
}

export function physioPbpkAdministerOral(p: PhysioPBPK, doseMg: f64): void {
  p.gutDoseMg = p.gutDoseMg + doseMg;
  p.totalAdministeredMg = p.totalAdministeredMg + doseMg * p.bioavailF;
}

export function physioPbpkAdministerIv(p: PhysioPBPK, doseMg: f64): void {
  p.cPlasmaMgpL = p.cPlasmaMgpL + doseMg / p.vPlasmaL;
  p.totalAdministeredMg = p.totalAdministeredMg + doseMg;
}

export function physioPbpkTotalBodyMassMg(p: PhysioPBPK): f64 {
  let m: f64 = p.cPlasmaMgpL * p.vPlasmaL + p.gutDoseMg * p.bioavailF;
  unsafe {
    for (let i: i32 = 0; i < p.nOrgans; i += 1) {
      m += p.concMgpL[i] * p.volL[i];
    }
  }
  return m;
}

export function physioPbpkEvalRhsKernel(p: PhysioPBPK, yState: f64*, outDyDt: f64*): void {
  unsafe {
    let gut: f64 = max(0.0, yState[0]);
    let cPl: f64 = max(0.0, yState[1]);
    let nOrg: i32 = p.nOrgans;

    let absRateMgph: f64 = p.kaPerHr * gut * p.bioavailF;
    outDyDt[0] = -p.kaPerHr * gut;

    let plasmaFluxMgph: f64 = absRateMgph - p.clRenalLph * cPl;
    let elimRateMgph: f64 = p.clRenalLph * cPl;

    for (let i: i32 = 0; i < nOrg; i += 1) {
      let cOrg: f64 = max(0.0, yState[3 + i]);
      let qOrg: f64 = p.bloodFlowLph[i];
      let cVenOut: f64 = cOrg / p.kpPartition[i];
      let clLin: f64 = p.clLinearLph[i] * cVenOut;
      let clMm: f64 = ((p.vMaxMgph[i] * cVenOut) / (p.kmMgpL[i] + cVenOut)) if p.vMaxMgph[i] > 0.0 else 0.0;
      let orgMetab: f64 = clLin + clMm;

      outDyDt[3 + i] = (qOrg * (cPl - cVenOut) - orgMetab) / p.volL[i];
      plasmaFluxMgph += qOrg * (cVenOut - cPl);
      elimRateMgph += orgMetab;
    }

    outDyDt[1] = plasmaFluxMgph / p.vPlasmaL;
    outDyDt[2] = elimRateMgph;
  }
}

function physioPbpkRk4LoopKernel(
  p: PhysioPBPK, dtHr: f64, steps: i32,
  y: f64*, yTmp: f64*, k1: f64*, k2: f64*, k3: f64*, k4: f64*
): void {
  let dim: i32 = 3 + p.nOrgans;
  unsafe {
    y[0] = p.gutDoseMg;
    y[1] = p.cPlasmaMgpL;
    y[2] = p.eliminatedMg;
    for (let i: i32 = 0; i < p.nOrgans; i += 1) y[3 + i] = p.concMgpL[i];

    let halfDt: f64 = 0.5 * dtHr;
    let sixthDt: f64 = dtHr / 6.0;
    for (let s: i32 = 0; s < steps; s += 1) {
      physioPbpkEvalRhsKernel(p, y, k1);
      for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = max(0.0, y[i] + halfDt * k1[i]);
      physioPbpkEvalRhsKernel(p, yTmp, k2);
      for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = max(0.0, y[i] + halfDt * k2[i]);
      physioPbpkEvalRhsKernel(p, yTmp, k3);
      for (let i: i32 = 0; i < dim; i += 1) yTmp[i] = max(0.0, y[i] + dtHr * k3[i]);
      physioPbpkEvalRhsKernel(p, yTmp, k4);
      for (let i: i32 = 0; i < dim; i += 1) {
        y[i] = max(0.0, y[i] + sixthDt * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]));
      }
      p.timeHr = p.timeHr + dtHr;
    }

    p.gutDoseMg = y[0];
    p.cPlasmaMgpL = y[1];
    p.eliminatedMg = y[2];
    for (let i: i32 = 0; i < p.nOrgans; i += 1) p.concMgpL[i] = y[3 + i];
  }
}

@alloc(ManualScratch)
export function physioPbpkIntegrateRk4Kernel(p: PhysioPBPK, dtHr: f64, steps: i32): void {
  let dim: i32 = 3 + (p.nOrgans if p.nOrgans > 0 else 0);
  let saved: usize = scratchMark();
  unsafe {
    let y: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    let yTmp: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    let k1: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    let k2: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    let k3: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    let k4: f64* = scratchAlloc((dim as usize) * 8) as f64*;
    physioPbpkRk4LoopKernel(p, dtHr, steps, y, yTmp, k1, k2, k3, k4);
  }
  scratchReset(saved);
}
