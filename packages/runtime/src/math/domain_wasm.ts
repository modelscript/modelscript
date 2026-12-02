// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Typed TypeScript Wrappers for Domain-Physics & EDA WASM Kernels.
 *
 * Backs `packages/runtime/assembly/domain_physics.ts` and `packages/runtime/assembly/eda_kernels.ts`
 * with strict linear-memory lifecycle safety (`alloc` before views, re-read `w.memory.buffer`
 * after WASM calls, `free` in `finally`) and exact TypeScript fallbacks when WASM is unavailable.
 */

import { getDefaultWasmExports, type WasmRuntimeExports } from "../dae/wasm_loader.js";

const R_GAS_EOS = 8.314462618;
const R_GAS_KINETICS = 8.31446261815324;

interface DomainPhysicsWasmExports extends WasmRuntimeExports {
  euler2d_edgeFluxSweep?: (
    uPtr: number,
    nNodes: number,
    edgeIdxPtr: number,
    edgeGeomPtr: number,
    resPtr: number,
    lamPtr: number,
    nEdges: number,
    gamma: number,
    kappa2: number,
    kappa4: number,
  ) => void;
  euler2d_rkStageUpdate?: (
    u0Ptr: number,
    uOutPtr: number,
    resPtr: number,
    volPtr: number,
    dtPtr: number,
    nNodes: number,
    alpha: number,
    cflScalar: number,
  ) => void;
  ulm_stepRecursiveConv?: (
    nCond: number,
    vkPtr: number,
    vmPtr: number,
    gEqPtr: number,
    iHistKPtr: number,
    iHistMPtr: number,
    ringKPtr: number,
    ringMPtr: number,
    bufLen: number,
    ptr: number,
    nYPoles: number,
    yAlphaPtr: number,
    yBetaPtr: number,
    yResPtr: number,
    statesYkPtr: number,
    statesYmPtr: number,
    nGroups: number,
    grpDelayStepsPtr: number,
    grpFracDelayPtr: number,
    grpNumPolesPtr: number,
    grpD0Ptr: number,
    hAlphaPtr: number,
    hBetaPtr: number,
    hResPtr: number,
    statesHkPtr: number,
    statesHmPtr: number,
  ) => number;
  swmm_conduitMomentumStep?: (
    nConduits: number,
    nJunctions: number,
    totalNodes: number,
    cInletPtr: number,
    cOutletPtr: number,
    cDiamPtr: number,
    cRoughnessPtr: number,
    cLengthPtr: number,
    cFlowsPtr: number,
    cVelsPtr: number,
    cDepthsPtr: number,
    cSurchargedPtr: number,
    cPeakFlowsPtr: number,
    elevationsPtr: number,
    pondAreasPtr: number,
    minDepthsPtr: number,
    depthsPtr: number,
    headsPtr: number,
    nodeRunoffInflowPtr: number,
    dtSub: number,
    g: number,
    kManning: number,
    waveSpeed: number,
    nSub: number,
  ) => void;
  eos_mixParameters?: (
    xPtr: number,
    pureAPtr: number,
    pureBPtr: number,
    kijPtr: number,
    n: number,
    outPtr: number,
  ) => void;
  eos_cubicZFactor?: (P: number, T: number, aMix: number, bMix: number, isPr: number, outPtr: number) => void;
  eos_rachfordRice?: (zPtr: number, kPtr: number, n: number) => number;
  kinetics_evalArrheniusBatch?: (
    aPtr: number,
    bPtr: number,
    eaPtr: number,
    nRxns: number,
    T: number,
    outKPtr: number,
  ) => void;
  kinetics_evalFalloffTroeBatch?: (
    kInfPtr: number,
    aLowPtr: number,
    bLowPtr: number,
    eaLowPtr: number,
    troeParamsPtr: number,
    mEffPtr: number,
    hasTroePtr: number,
    nRxns: number,
    T: number,
    outKfPtr: number,
  ) => void;
  kinetics_evalNasa7Batch?: (
    coeffsPtr: number,
    tMidPtr: number,
    nSpecies: number,
    T: number,
    outCpPtr: number,
    outHPtr: number,
    outSPtr: number,
    outGPtr: number,
  ) => void;
  eda_hpwlAndForceStep?: (
    numCells: number,
    numNets: number,
    cxPtr: number,
    cyPtr: number,
    cellWPtr: number,
    cellNetStartPtr: number,
    cellNetIdsPtr: number,
    netIoSumXPtr: number,
    netIoSumYPtr: number,
    netIoWeightPtr: number,
    coreX0: number,
    coreY0: number,
    coreW: number,
    coreH: number,
    rowH: number,
    iters: number,
    outFxPtr: number,
    outFyPtr: number,
  ) => number;
  eda_beolDrcBoxScan?: (
    boxesPtr: number,
    nBoxes: number,
    layerKeysPtr: number,
    minSpaceSqPtr: number,
    nLayers: number,
    outPairsPtr: number,
    maxOut: number,
  ) => number;
}

function getDomainWasm(): DomainPhysicsWasmExports | null {
  const w = getDefaultWasmExports() as DomainPhysicsWasmExports | null;
  if (!w || typeof w.alloc !== "function" || typeof w.free !== "function") return null;
  return w;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// ============================================================================
// 1. Euler 2D
// ============================================================================

export interface Euler2DEdgeSweepInput {
  /** Interleaved conserved states `Float64Array(4 * nNodes)`: `[rho, rhoU, rhoV, rhoE]`. */
  U: Float64Array;
  nNodes: number;
  /** Edge vertex index pairs `Int32Array(2 * nEdges)`: `[left, right]`. */
  edgeIdx: Int32Array;
  /** Edge geometry `Float64Array(3 * nEdges)`: `[nx, ny, len]`. */
  edgeGeom: Float64Array;
  nEdges: number;
  gamma?: number;
  kappa2?: number;
  kappa4?: number;
  /** Optional output buffer `Float64Array(4 * nNodes)`. */
  outRes?: Float64Array;
  /** Optional output spectral radius buffer `Float64Array(nNodes)`. */
  outLam?: Float64Array;
}

/**
 * Executes a 2D Euler JST central-flux + scalar dissipation sweep over mesh edges.
 */
export function euler2dEdgeFluxSweepWasm(input: Euler2DEdgeSweepInput): { res: Float64Array; lam: Float64Array } {
  const { U, nNodes, edgeIdx, edgeGeom, nEdges } = input;
  const gamma = input.gamma ?? 1.4;
  const kappa2 = input.kappa2 ?? 0.5;
  const kappa4 = input.kappa4 ?? 0.02;
  const res = input.outRes ?? new Float64Array(nNodes * 4);
  const lam = input.outLam ?? new Float64Array(nNodes);

  if (nNodes <= 0 || nEdges <= 0) {
    res.fill(0);
    lam.fill(0);
    return { res, lam };
  }

  const w = getDomainWasm();
  if (w && typeof w.euler2d_edgeFluxSweep === "function") {
    const uPtr = w.alloc!(nNodes * 4 * 8);
    const eIdxPtr = w.alloc!(nEdges * 2 * 4);
    const eGeomPtr = w.alloc!(nEdges * 3 * 8);
    const resPtr = w.alloc!(nNodes * 4 * 8);
    const lamPtr = w.alloc!(nNodes * 8);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, uPtr, nNodes * 4).set(U.subarray(0, nNodes * 4));
      new Int32Array(buf, eIdxPtr, nEdges * 2).set(edgeIdx.subarray(0, nEdges * 2));
      new Float64Array(buf, eGeomPtr, nEdges * 3).set(edgeGeom.subarray(0, nEdges * 3));
      w.euler2d_edgeFluxSweep(uPtr, nNodes, eIdxPtr, eGeomPtr, resPtr, lamPtr, nEdges, gamma, kappa2, kappa4);
      const outBuf = w.memory.buffer;
      res.set(new Float64Array(outBuf, resPtr, nNodes * 4));
      lam.set(new Float64Array(outBuf, lamPtr, nNodes));
      return { res, lam };
    } finally {
      w.free!(uPtr);
      w.free!(eIdxPtr);
      w.free!(eGeomPtr);
      w.free!(resPtr);
      w.free!(lamPtr);
    }
  }

  // TS fallback
  res.fill(0);
  lam.fill(0);
  const gm1 = gamma - 1.0;
  const ux = new Float64Array(nNodes);
  const uy = new Float64Array(nNodes);
  const pArr = new Float64Array(nNodes);
  const cArr = new Float64Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    const r = Math.max(U[4 * i]!, 1e-6);
    const u = U[4 * i + 1]! / r;
    const v = U[4 * i + 2]! / r;
    const p = Math.max(gm1 * (U[4 * i + 3]! - 0.5 * r * (u * u + v * v)), 1e-6);
    ux[i] = u;
    uy[i] = v;
    pArr[i] = p;
    cArr[i] = Math.sqrt((gamma * p) / r);
  }

  const useDiss = kappa2 > 0 || kappa4 > 0;
  const deg = useDiss ? new Int32Array(nNodes) : null;
  const lap = useDiss ? new Float64Array(nNodes * 4) : null;
  const pNum = useDiss ? new Float64Array(nNodes) : null;
  const pDen = useDiss ? new Float64Array(nNodes) : null;
  const eLam = useDiss ? new Float64Array(nEdges) : null;

  for (let e = 0; e < nEdges; e++) {
    const i = edgeIdx[2 * e]!;
    const j = edgeIdx[2 * e + 1]!;
    if (i < 0 || i >= nNodes || j < 0 || j >= nNodes) continue;
    const sx = edgeGeom[3 * e]!;
    const sy = edgeGeom[3 * e + 1]!;
    const area = edgeGeom[3 * e + 2]!;
    const uI = ux[i]!;
    const vI = uy[i]!;
    const pI = pArr[i]!;
    const cI = cArr[i]!;
    const uJ = ux[j]!;
    const vJ = uy[j]!;
    const pJ = pArr[j]!;
    const cJ = cArr[j]!;
    const rI = U[4 * i]!;
    const ruI = U[4 * i + 1]!;
    const rvI = U[4 * i + 2]!;
    const rEI = U[4 * i + 3]!;
    const rJ = U[4 * j]!;
    const ruJ = U[4 * j + 1]!;
    const rvJ = U[4 * j + 2]!;
    const rEJ = U[4 * j + 3]!;

    const lEdge = Math.abs(0.5 * (uI + uJ) * sx + 0.5 * (vI + vJ) * sy) + 0.5 * (cI + cJ) * area;
    lam[i] = lam[i]! + lEdge;
    lam[j] = lam[j]! + lEdge;

    if (useDiss) {
      eLam![e] = lEdge;
      deg![i] = deg![i]! + 1;
      deg![j] = deg![j]! + 1;
      for (let k = 0; k < 4; k++) {
        const dk = U[4 * j + k]! - U[4 * i + k]!;
        lap![4 * i + k] = lap![4 * i + k]! + dk;
        lap![4 * j + k] = lap![4 * j + k]! - dk;
      }
      const dp = pJ - pI;
      const sp = pJ + pI;
      pNum![i] = pNum![i]! + dp;
      pDen![i] = pDen![i]! + sp;
      pNum![j] = pNum![j]! - dp;
      pDen![j] = pDen![j]! + sp;
    }

    const vnI = uI * sx + vI * sy;
    const vnJ = uJ * sx + vJ * sy;
    const f0 = 0.5 * (rI * vnI + rJ * vnJ);
    const f1 = 0.5 * (ruI * vnI + pI * sx + ruJ * vnJ + pJ * sx);
    const f2 = 0.5 * (rvI * vnI + pI * sy + rvJ * vnJ + pJ * sy);
    const f3 = 0.5 * ((rEI + pI) * vnI + (rEJ + pJ) * vnJ);
    res[4 * i] = res[4 * i]! + f0;
    res[4 * i + 1] = res[4 * i + 1]! + f1;
    res[4 * i + 2] = res[4 * i + 2]! + f2;
    res[4 * i + 3] = res[4 * i + 3]! + f3;
    res[4 * j] = res[4 * j]! - f0;
    res[4 * j + 1] = res[4 * j + 1]! - f1;
    res[4 * j + 2] = res[4 * j + 2]! - f2;
    res[4 * j + 3] = res[4 * j + 3]! - f3;
  }

  if (useDiss) {
    const sw = new Float64Array(nNodes);
    for (let i = 0; i < nNodes; i++) sw[i] = Math.abs(pNum![i]!) / Math.max(pDen![i]!, 1e-12);
    for (let e = 0; e < nEdges; e++) {
      const i = edgeIdx[2 * e]!;
      const j = edgeIdx[2 * e + 1]!;
      if (i < 0 || i >= nNodes || j < 0 || j >= nNodes) continue;
      const dI = Math.max(deg![i]!, 1);
      const dJ = Math.max(deg![j]!, 1);
      const sc2 = (3.0 * (dI + dJ)) / (dI * dJ);
      const sc4 = 0.25 * sc2 * sc2;
      const lamEdge = eLam![e]!;
      const rLam = 1.0 / Math.max(4.0 * lamEdge, 1e-12);
      const pI = Math.sqrt(Math.sqrt(lam[i]! * rLam));
      const pJ = Math.sqrt(Math.sqrt(lam[j]! * rLam));
      const psi = (4.0 * pI * pJ) / Math.max(pI + pJ, 1e-12);
      const eps2 = 0.5 * kappa2 * (sw[i]! + sw[j]!) * psi * sc2;
      const eps4 = Math.max(0.0, kappa4 * psi * sc4 - eps2);
      for (let k = 0; k < 4; k++) {
        const diss = lamEdge * (eps2 * (U[4 * j + k]! - U[4 * i + k]!) - eps4 * (lap![4 * j + k]! - lap![4 * i + k]!));
        res[4 * i + k] = res[4 * i + k]! - diss;
        res[4 * j + k] = res[4 * j + k]! + diss;
      }
    }
  }

  return { res, lam };
}

/**
 * Performs one explicit Runge-Kutta stage update on 2D Euler conserved variables.
 */
export function euler2dRkStageUpdateWasm(
  u0: Float64Array,
  res: Float64Array,
  nNodes: number,
  alpha: number,
  cflScalar: number,
  vol?: Float64Array,
  dt?: Float64Array,
  outU?: Float64Array,
): Float64Array {
  const uOut = outU ?? new Float64Array(nNodes * 4);
  if (nNodes <= 0) return uOut;

  const w = getDomainWasm();
  if (w && typeof w.euler2d_rkStageUpdate === "function") {
    const u0Ptr = w.alloc!(nNodes * 4 * 8);
    const uOutPtr = w.alloc!(nNodes * 4 * 8);
    const resPtr = w.alloc!(nNodes * 4 * 8);
    const volPtr = vol ? w.alloc!(nNodes * 8) : 0;
    const dtPtr = dt ? w.alloc!(nNodes * 8) : 0;
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, u0Ptr, nNodes * 4).set(u0.subarray(0, nNodes * 4));
      new Float64Array(buf, resPtr, nNodes * 4).set(res.subarray(0, nNodes * 4));
      if (vol && volPtr) new Float64Array(buf, volPtr, nNodes).set(vol.subarray(0, nNodes));
      if (dt && dtPtr) new Float64Array(buf, dtPtr, nNodes).set(dt.subarray(0, nNodes));
      w.euler2d_rkStageUpdate(u0Ptr, uOutPtr, resPtr, volPtr, dtPtr, nNodes, alpha, cflScalar);
      uOut.set(new Float64Array(w.memory.buffer, uOutPtr, nNodes * 4));
      return uOut;
    } finally {
      w.free!(u0Ptr);
      w.free!(uOutPtr);
      w.free!(resPtr);
      if (volPtr) w.free!(volPtr);
      if (dtPtr) w.free!(dtPtr);
    }
  }

  for (let i = 0; i < nNodes; i++) {
    const dtI = dt ? dt[i]! : cflScalar;
    const volI = vol ? Math.max(vol[i]!, 1e-18) : 1.0;
    const scale = (alpha * dtI) / volI;
    const b = 4 * i;
    const r0 = u0[b]! - scale * res[b]!;
    const r1 = u0[b + 1]! - scale * res[b + 1]!;
    const r2 = u0[b + 2]! - scale * res[b + 2]!;
    const r3 = u0[b + 3]! - scale * res[b + 3]!;
    uOut[b] = Number.isFinite(r0) ? Math.max(r0, 1e-6) : u0[b]!;
    uOut[b + 1] = Number.isFinite(r1) ? r1 : u0[b + 1]!;
    uOut[b + 2] = Number.isFinite(r2) ? r2 : u0[b + 2]!;
    uOut[b + 3] = Number.isFinite(r3) ? Math.max(r3, 1e-6) : u0[b + 3]!;
  }
  return uOut;
}

// ============================================================================
// 2. Universal Line Model (ULM) Recursive Convolution
// ============================================================================

export interface UlmRecursiveConvStepParams {
  nCond: number;
  vk: Float64Array;
  vm: Float64Array;
  gEq: Float64Array;
  iHistK: Float64Array;
  iHistM: Float64Array;
  ringK: Float64Array;
  ringM: Float64Array;
  bufLen: number;
  ptr: number;
  nYPoles: number;
  yAlpha: Float64Array;
  yBeta: Float64Array;
  yRes: Float64Array;
  statesYk: Float64Array;
  statesYm: Float64Array;
  nGroups: number;
  grpDelaySteps: Int32Array;
  grpFracDelay: Float64Array;
  grpNumPoles: Int32Array;
  grpD0?: Float64Array;
  hAlpha: Float64Array;
  hBeta: Float64Array;
  hRes: Float64Array;
  statesHk: Float64Array;
  statesHm: Float64Array;
}

/**
 * Advances ULM recursive convolution and fractional-delay ring buffer by one EMT step,
 * mutating `iHistK`, `iHistM`, `ringK`, `ringM`, `statesYk`, `statesYm`, `statesHk`, `statesHm`
 * in place and returning the updated ring buffer pointer `(ptr + 1) % bufLen`.
 */
export function ulmStepRecursiveConvWasm(p: UlmRecursiveConvStepParams): number {
  const { nCond, bufLen, nYPoles, nGroups } = p;
  if (nCond <= 0 || bufLen <= 0) return p.ptr;

  let totalHPoles = 0;
  for (let g = 0; g < nGroups; g++) totalHPoles += p.grpNumPoles[g]!;

  const w = getDomainWasm();
  if (w && typeof w.ulm_stepRecursiveConv === "function") {
    const nn = nCond * nCond;
    const vkPtr = w.alloc!(nCond * 8);
    const vmPtr = w.alloc!(nCond * 8);
    const gEqPtr = w.alloc!(nn * 8);
    const iHistKPtr = w.alloc!(nCond * 8);
    const iHistMPtr = w.alloc!(nCond * 8);
    const ringKPtr = w.alloc!(nCond * bufLen * 8);
    const ringMPtr = w.alloc!(nCond * bufLen * 8);
    const yAlphaPtr = nYPoles > 0 ? w.alloc!(nYPoles * 8) : 0;
    const yBetaPtr = nYPoles > 0 ? w.alloc!(nYPoles * 8) : 0;
    const yResPtr = nYPoles > 0 ? w.alloc!(nYPoles * nn * 8) : 0;
    const statesYkPtr = nYPoles > 0 ? w.alloc!(nYPoles * nCond * 8) : 0;
    const statesYmPtr = nYPoles > 0 ? w.alloc!(nYPoles * nCond * 8) : 0;
    const grpDelayStepsPtr = nGroups > 0 ? w.alloc!(nGroups * 4) : 0;
    const grpFracDelayPtr = nGroups > 0 ? w.alloc!(nGroups * 8) : 0;
    const grpNumPolesPtr = nGroups > 0 ? w.alloc!(nGroups * 4) : 0;
    const grpD0Ptr = nGroups > 0 && p.grpD0 ? w.alloc!(nGroups * nn * 8) : 0;
    const hAlphaPtr = totalHPoles > 0 ? w.alloc!(totalHPoles * 8) : 0;
    const hBetaPtr = totalHPoles > 0 ? w.alloc!(totalHPoles * 8) : 0;
    const hResPtr = totalHPoles > 0 ? w.alloc!(totalHPoles * nn * 8) : 0;
    const statesHkPtr = totalHPoles > 0 ? w.alloc!(totalHPoles * nCond * 8) : 0;
    const statesHmPtr = totalHPoles > 0 ? w.alloc!(totalHPoles * nCond * 8) : 0;

    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, vkPtr, nCond).set(p.vk.subarray(0, nCond));
      new Float64Array(buf, vmPtr, nCond).set(p.vm.subarray(0, nCond));
      new Float64Array(buf, gEqPtr, nn).set(p.gEq.subarray(0, nn));
      new Float64Array(buf, iHistKPtr, nCond).set(p.iHistK.subarray(0, nCond));
      new Float64Array(buf, iHistMPtr, nCond).set(p.iHistM.subarray(0, nCond));
      new Float64Array(buf, ringKPtr, nCond * bufLen).set(p.ringK.subarray(0, nCond * bufLen));
      new Float64Array(buf, ringMPtr, nCond * bufLen).set(p.ringM.subarray(0, nCond * bufLen));
      if (nYPoles > 0) {
        new Float64Array(buf, yAlphaPtr, nYPoles).set(p.yAlpha.subarray(0, nYPoles));
        new Float64Array(buf, yBetaPtr, nYPoles).set(p.yBeta.subarray(0, nYPoles));
        new Float64Array(buf, yResPtr, nYPoles * nn).set(p.yRes.subarray(0, nYPoles * nn));
        new Float64Array(buf, statesYkPtr, nYPoles * nCond).set(p.statesYk.subarray(0, nYPoles * nCond));
        new Float64Array(buf, statesYmPtr, nYPoles * nCond).set(p.statesYm.subarray(0, nYPoles * nCond));
      }
      if (nGroups > 0) {
        new Int32Array(buf, grpDelayStepsPtr, nGroups).set(p.grpDelaySteps.subarray(0, nGroups));
        new Float64Array(buf, grpFracDelayPtr, nGroups).set(p.grpFracDelay.subarray(0, nGroups));
        new Int32Array(buf, grpNumPolesPtr, nGroups).set(p.grpNumPoles.subarray(0, nGroups));
        if (grpD0Ptr && p.grpD0) {
          new Float64Array(buf, grpD0Ptr, nGroups * nn).set(p.grpD0.subarray(0, nGroups * nn));
        }
      }
      if (totalHPoles > 0) {
        new Float64Array(buf, hAlphaPtr, totalHPoles).set(p.hAlpha.subarray(0, totalHPoles));
        new Float64Array(buf, hBetaPtr, totalHPoles).set(p.hBeta.subarray(0, totalHPoles));
        new Float64Array(buf, hResPtr, totalHPoles * nn).set(p.hRes.subarray(0, totalHPoles * nn));
        new Float64Array(buf, statesHkPtr, totalHPoles * nCond).set(p.statesHk.subarray(0, totalHPoles * nCond));
        new Float64Array(buf, statesHmPtr, totalHPoles * nCond).set(p.statesHm.subarray(0, totalHPoles * nCond));
      }

      const nextPtr = w.ulm_stepRecursiveConv(
        nCond,
        vkPtr,
        vmPtr,
        gEqPtr,
        iHistKPtr,
        iHistMPtr,
        ringKPtr,
        ringMPtr,
        bufLen,
        p.ptr,
        nYPoles,
        yAlphaPtr,
        yBetaPtr,
        yResPtr,
        statesYkPtr,
        statesYmPtr,
        nGroups,
        grpDelayStepsPtr,
        grpFracDelayPtr,
        grpNumPolesPtr,
        grpD0Ptr,
        hAlphaPtr,
        hBetaPtr,
        hResPtr,
        statesHkPtr,
        statesHmPtr,
      );

      const outBuf = w.memory.buffer;
      p.iHistK.set(new Float64Array(outBuf, iHistKPtr, nCond));
      p.iHistM.set(new Float64Array(outBuf, iHistMPtr, nCond));
      p.ringK.set(new Float64Array(outBuf, ringKPtr, nCond * bufLen));
      p.ringM.set(new Float64Array(outBuf, ringMPtr, nCond * bufLen));
      if (nYPoles > 0) {
        p.statesYk.set(new Float64Array(outBuf, statesYkPtr, nYPoles * nCond));
        p.statesYm.set(new Float64Array(outBuf, statesYmPtr, nYPoles * nCond));
      }
      if (totalHPoles > 0) {
        p.statesHk.set(new Float64Array(outBuf, statesHkPtr, totalHPoles * nCond));
        p.statesHm.set(new Float64Array(outBuf, statesHmPtr, totalHPoles * nCond));
      }
      return nextPtr;
    } finally {
      w.free!(vkPtr);
      w.free!(vmPtr);
      w.free!(gEqPtr);
      w.free!(iHistKPtr);
      w.free!(iHistMPtr);
      w.free!(ringKPtr);
      w.free!(ringMPtr);
      if (yAlphaPtr) w.free!(yAlphaPtr);
      if (yBetaPtr) w.free!(yBetaPtr);
      if (yResPtr) w.free!(yResPtr);
      if (statesYkPtr) w.free!(statesYkPtr);
      if (statesYmPtr) w.free!(statesYmPtr);
      if (grpDelayStepsPtr) w.free!(grpDelayStepsPtr);
      if (grpFracDelayPtr) w.free!(grpFracDelayPtr);
      if (grpNumPolesPtr) w.free!(grpNumPolesPtr);
      if (grpD0Ptr) w.free!(grpD0Ptr);
      if (hAlphaPtr) w.free!(hAlphaPtr);
      if (hBetaPtr) w.free!(hBetaPtr);
      if (hResPtr) w.free!(hResPtr);
      if (statesHkPtr) w.free!(statesHkPtr);
      if (statesHmPtr) w.free!(statesHmPtr);
    }
  }

  // TS fallback
  const nextK = new Float64Array(nCond);
  const nextM = new Float64Array(nCond);
  for (let r = 0; r < nCond; r++) {
    let gvK = 0;
    let gvM = 0;
    for (let c = 0; c < nCond; c++) {
      const g = p.gEq[r * nCond + c]!;
      gvK += g * p.vk[c]!;
      gvM += g * p.vm[c]!;
    }
    p.ringK[r * bufLen + p.ptr] = 2.0 * gvK + p.iHistK[r]!;
    p.ringM[r * bufLen + p.ptr] = 2.0 * gvM + p.iHistM[r]!;
  }

  const nn = nCond * nCond;
  for (let m = 0; m < nYPoles; m++) {
    const a = p.yAlpha[m]!;
    const b = p.yBeta[m]!;
    const sOff = m * nCond;
    const rOff = m * nn;
    for (let i = 0; i < nCond; i++) {
      p.statesYk[sOff + i] = a * p.statesYk[sOff + i]! + b * p.vk[i]!;
      p.statesYm[sOff + i] = a * p.statesYm[sOff + i]! + b * p.vm[i]!;
    }
    for (let r = 0; r < nCond; r++) {
      let ak = 0;
      let am = 0;
      for (let c = 0; c < nCond; c++) {
        const rc = p.yRes[rOff + r * nCond + c]!;
        ak += rc * p.statesYk[sOff + c]!;
        am += rc * p.statesYm[sOff + c]!;
      }
      nextK[r] = nextK[r]! + ak;
      nextM[r] = nextM[r]! + am;
    }
  }

  const readDel = (arr: Float64Array, ch: number, delaySteps: number, frac: number): number => {
    const base = ch * bufLen;
    let idx0 = p.ptr - Math.max(0, delaySteps - 1);
    while (idx0 < 0) idx0 += bufLen;
    idx0 %= bufLen;
    const idx1 = idx0 === 0 ? bufLen - 1 : idx0 - 1;
    const v0 = arr[base + idx0]!;
    const v1 = arr[base + idx1]!;
    return v0 + frac * (v1 - v0);
  };

  let hCursor = 0;
  const bMDel = new Float64Array(nCond);
  const bKDel = new Float64Array(nCond);
  for (let g = 0; g < nGroups; g++) {
    const dSteps = p.grpDelaySteps[g]!;
    const frac = p.grpFracDelay[g]!;
    const np = p.grpNumPoles[g]!;
    for (let i = 0; i < nCond; i++) {
      bMDel[i] = readDel(p.ringM, i, dSteps, frac);
      bKDel[i] = readDel(p.ringK, i, dSteps, frac);
    }
    if (p.grpD0) {
      const d0Off = g * nn;
      for (let r = 0; r < nCond; r++) {
        let dk = 0;
        let dm = 0;
        for (let c = 0; c < nCond; c++) {
          const dv = p.grpD0[d0Off + r * nCond + c]!;
          dk += dv * bMDel[c]!;
          dm += dv * bKDel[c]!;
        }
        nextK[r] = nextK[r]! - dk;
        nextM[r] = nextM[r]! - dm;
      }
    }
    for (let m = 0; m < np; m++) {
      const gp = hCursor + m;
      const a = p.hAlpha[gp]!;
      const b = p.hBeta[gp]!;
      const sOff = gp * nCond;
      const rOff = gp * nn;
      for (let i = 0; i < nCond; i++) {
        p.statesHk[sOff + i] = a * p.statesHk[sOff + i]! + b * bMDel[i]!;
        p.statesHm[sOff + i] = a * p.statesHm[sOff + i]! + b * bKDel[i]!;
      }
      for (let r = 0; r < nCond; r++) {
        let hk = 0;
        let hm = 0;
        for (let c = 0; c < nCond; c++) {
          const rc = p.hRes[rOff + r * nCond + c]!;
          hk += rc * p.statesHk[sOff + c]!;
          hm += rc * p.statesHm[sOff + c]!;
        }
        nextK[r] = nextK[r]! - hk;
        nextM[r] = nextM[r]! - hm;
      }
    }
    hCursor += np;
  }

  p.iHistK.set(nextK);
  p.iHistM.set(nextM);
  return (p.ptr + 1) % bufLen;
}

// ============================================================================
// 3. SWMM Dynamic Wave Conduit Momentum Step
// ============================================================================

export interface SwmmConduitStepParams {
  nConduits: number;
  nJunctions: number;
  totalNodes: number;
  cInlet: Int32Array;
  cOutlet: Int32Array;
  cDiam: Float64Array;
  cRoughness: Float64Array;
  cLength: Float64Array;
  cFlows: Float64Array;
  cVels?: Float64Array;
  cDepths?: Float64Array;
  cSurcharged?: Uint8Array;
  cPeakFlows?: Float64Array;
  elevations: Float64Array;
  pondAreas: Float64Array;
  minDepths: Float64Array;
  depths: Float64Array;
  heads: Float64Array;
  nodeRunoffInflow?: Float64Array;
  dtSub: number;
  g: number;
  kManning: number;
  waveSpeed: number;
  nSub?: number;
}

/**
 * Executes `nSub` sub-steps of the SWMM dynamic wave conduit momentum & nodal continuity loop.
 */
export function swmmConduitMomentumStepWasm(p: SwmmConduitStepParams): void {
  const nSub = p.nSub ?? 1;
  if (p.totalNodes <= 0 || nSub <= 0) return;

  const w = getDomainWasm();
  if (w && typeof w.swmm_conduitMomentumStep === "function") {
    const nc = Math.max(1, p.nConduits);
    const nj = Math.max(1, p.nJunctions);
    const tn = p.totalNodes;

    const cInletPtr = w.alloc!(nc * 4);
    const cOutletPtr = w.alloc!(nc * 4);
    const cDiamPtr = w.alloc!(nc * 8);
    const cRoughPtr = w.alloc!(nc * 8);
    const cLenPtr = w.alloc!(nc * 8);
    const cFlowsPtr = w.alloc!(nc * 8);
    const cVelsPtr = p.cVels ? w.alloc!(nc * 8) : 0;
    const cDepthsPtr = p.cDepths ? w.alloc!(nc * 8) : 0;
    const cSurPtr = p.cSurcharged ? w.alloc!(nc) : 0;
    const cPeakPtr = p.cPeakFlows ? w.alloc!(nc * 8) : 0;
    const elevPtr = w.alloc!(tn * 8);
    const pondPtr = w.alloc!(tn * 8);
    const minDPtr = w.alloc!(nj * 8);
    const depthsPtr = w.alloc!(tn * 8);
    const headsPtr = w.alloc!(tn * 8);
    const runoffPtr = p.nodeRunoffInflow ? w.alloc!(tn * 8) : 0;

    try {
      const buf = w.memory.buffer;
      if (p.nConduits > 0) {
        new Int32Array(buf, cInletPtr, p.nConduits).set(p.cInlet.subarray(0, p.nConduits));
        new Int32Array(buf, cOutletPtr, p.nConduits).set(p.cOutlet.subarray(0, p.nConduits));
        new Float64Array(buf, cDiamPtr, p.nConduits).set(p.cDiam.subarray(0, p.nConduits));
        new Float64Array(buf, cRoughPtr, p.nConduits).set(p.cRoughness.subarray(0, p.nConduits));
        new Float64Array(buf, cLenPtr, p.nConduits).set(p.cLength.subarray(0, p.nConduits));
        new Float64Array(buf, cFlowsPtr, p.nConduits).set(p.cFlows.subarray(0, p.nConduits));
        if (p.cSurcharged && cSurPtr)
          new Uint8Array(buf, cSurPtr, p.nConduits).set(p.cSurcharged.subarray(0, p.nConduits));
        if (p.cPeakFlows && cPeakPtr)
          new Float64Array(buf, cPeakPtr, p.nConduits).set(p.cPeakFlows.subarray(0, p.nConduits));
      }
      new Float64Array(buf, elevPtr, tn).set(p.elevations.subarray(0, tn));
      new Float64Array(buf, pondPtr, tn).set(p.pondAreas.subarray(0, tn));
      if (p.nJunctions > 0) new Float64Array(buf, minDPtr, p.nJunctions).set(p.minDepths.subarray(0, p.nJunctions));
      new Float64Array(buf, depthsPtr, tn).set(p.depths.subarray(0, tn));
      new Float64Array(buf, headsPtr, tn).set(p.heads.subarray(0, tn));
      if (p.nodeRunoffInflow && runoffPtr) new Float64Array(buf, runoffPtr, tn).set(p.nodeRunoffInflow.subarray(0, tn));

      w.swmm_conduitMomentumStep(
        p.nConduits,
        p.nJunctions,
        tn,
        cInletPtr,
        cOutletPtr,
        cDiamPtr,
        cRoughPtr,
        cLenPtr,
        cFlowsPtr,
        cVelsPtr,
        cDepthsPtr,
        cSurPtr,
        cPeakPtr,
        elevPtr,
        pondPtr,
        minDPtr,
        depthsPtr,
        headsPtr,
        runoffPtr,
        p.dtSub,
        p.g,
        p.kManning,
        p.waveSpeed,
        nSub,
      );

      const outBuf = w.memory.buffer;
      if (p.nConduits > 0) {
        p.cFlows.set(new Float64Array(outBuf, cFlowsPtr, p.nConduits));
        if (p.cVels && cVelsPtr) p.cVels.set(new Float64Array(outBuf, cVelsPtr, p.nConduits));
        if (p.cDepths && cDepthsPtr) p.cDepths.set(new Float64Array(outBuf, cDepthsPtr, p.nConduits));
        if (p.cSurcharged && cSurPtr) p.cSurcharged.set(new Uint8Array(outBuf, cSurPtr, p.nConduits));
        if (p.cPeakFlows && cPeakPtr) p.cPeakFlows.set(new Float64Array(outBuf, cPeakPtr, p.nConduits));
      }
      p.depths.set(new Float64Array(outBuf, depthsPtr, tn));
      p.heads.set(new Float64Array(outBuf, headsPtr, tn));
      return;
    } finally {
      w.free!(cInletPtr);
      w.free!(cOutletPtr);
      w.free!(cDiamPtr);
      w.free!(cRoughPtr);
      w.free!(cLenPtr);
      w.free!(cFlowsPtr);
      if (cVelsPtr) w.free!(cVelsPtr);
      if (cDepthsPtr) w.free!(cDepthsPtr);
      if (cSurPtr) w.free!(cSurPtr);
      if (cPeakPtr) w.free!(cPeakPtr);
      w.free!(elevPtr);
      w.free!(pondPtr);
      w.free!(minDPtr);
      w.free!(depthsPtr);
      w.free!(headsPtr);
      if (runoffPtr) w.free!(runoffPtr);
    }
  }

  // TS fallback
  const cs = Math.max(5.0, p.waveSpeed);
  const preissmann = (D: number, depth: number) => {
    const aFull = (Math.PI * D * D) / 4.0;
    const tSlot = Math.max(1e-4 * D, (9.80665 * aFull) / (cs * cs));
    if (depth <= 0.0) return { area: 0.0, rh: 0.0, topW: tSlot, surcharged: false };
    if (depth >= D) return { area: aFull + tSlot * (depth - D), rh: D / 4.0, topW: tSlot, surcharged: true };
    const theta = 2.0 * Math.acos(1.0 - 2.0 * (depth / D));
    const area = ((D * D) / 8.0) * (theta - Math.sin(theta));
    const wp = 0.5 * D * theta;
    return {
      area,
      rh: wp > 0 ? area / wp : 0,
      topW: Math.max(tSlot, D * Math.sin(0.5 * theta)),
      surcharged: depth >= 0.98 * D,
    };
  };

  const cAreas = new Float64Array(p.nConduits);
  const nodeNetQ = new Float64Array(p.totalNodes);
  const nodeSurfArea = new Float64Array(p.totalNodes);
  const nodeInSum = new Float64Array(p.nJunctions);
  const nodeOutSum = new Float64Array(p.nJunctions);
  const nodeOutScale = new Float64Array(p.nJunctions);

  for (let sub = 0; sub < nSub; sub++) {
    nodeNetQ.fill(0);
    nodeSurfArea.fill(0);
    nodeInSum.fill(0);
    nodeOutSum.fill(0);
    for (let i = 0; i < p.nJunctions; i++) {
      const qr = p.nodeRunoffInflow ? p.nodeRunoffInflow[i]! : 0;
      nodeNetQ[i] = qr;
      nodeSurfArea[i] = p.pondAreas[i]!;
      nodeInSum[i] = qr;
    }

    for (let c = 0; c < p.nConduits; c++) {
      const inIdx = p.cInlet[c]!;
      const outIdx = p.cOutlet[c]!;
      const D = p.cDiam[c]!;
      const n = p.cRoughness[c]!;
      const L = p.cLength[c]!;
      const dIn = Math.max(0.05 * D, p.depths[inIdx]!);
      const dOut = Math.max(0.05 * D, p.depths[outIdx]!);
      const dMid = 0.5 * (dIn + dOut);
      const secIn = preissmann(D, dIn);
      const secOut = preissmann(D, dOut);
      const secMid = preissmann(D, dMid);
      if (p.cSurcharged && (secMid.surcharged || dIn >= D || dOut >= D)) p.cSurcharged[c] = 1;
      const A = Math.max(1e-4, secMid.area);
      cAreas[c] = A;
      const Rh = Math.max(1e-4, secMid.rh);
      const qOld = p.cFlows[c]!;
      const vOld = qOld / A;
      const dConvDx =
        dIn > 0.15 * D && dOut > 0.15 * D
          ? clamp(
              ((qOld / Math.max(1e-3, secOut.area) - qOld / Math.max(1e-3, secIn.area)) / L) * qOld,
              -0.5 * p.g * A,
              0.5 * p.g * A,
            )
          : 0.0;
      const dH = p.heads[inIdx]! - p.heads[outIdx]!;
      const pressureGrad = p.g * A * (dH / L);
      const fric = (p.g * n * n * Math.max(0.05, Math.abs(vOld))) / (p.kManning * p.kManning * Math.pow(Rh, 4.0 / 3.0));
      const qNew = (qOld + p.dtSub * (pressureGrad - dConvDx)) / (1.0 + p.dtSub * fric);
      p.cFlows[c] = qNew;
      if (p.cDepths) p.cDepths[c] = dMid;
      const halfArea = 0.5 * secMid.topW * L;
      nodeSurfArea[inIdx] = nodeSurfArea[inIdx]! + halfArea;
      nodeSurfArea[outIdx] = nodeSurfArea[outIdx]! + halfArea;
      if (qNew >= 0) {
        if (inIdx < p.nJunctions) nodeOutSum[inIdx] = nodeOutSum[inIdx]! + qNew;
        if (outIdx < p.nJunctions) nodeInSum[outIdx] = nodeInSum[outIdx]! + qNew;
      } else {
        if (outIdx < p.nJunctions) nodeOutSum[outIdx] = nodeOutSum[outIdx]! - qNew;
        if (inIdx < p.nJunctions) nodeInSum[inIdx] = nodeInSum[inIdx]! - qNew;
      }
    }

    for (let j = 0; j < p.nJunctions; j++) {
      const aNode = Math.max(1.13, nodeSurfArea[j]!);
      const avail = Math.max(0.0, ((p.depths[j]! - p.minDepths[j]!) * aNode) / p.dtSub + nodeInSum[j]!);
      nodeOutScale[j] = nodeOutSum[j]! > avail && nodeOutSum[j]! > 0 ? avail / nodeOutSum[j]! : 1.0;
    }

    for (let c = 0; c < p.nConduits; c++) {
      const inIdx = p.cInlet[c]!;
      const outIdx = p.cOutlet[c]!;
      let qNew = p.cFlows[c]!;
      if (qNew >= 0 && inIdx < p.nJunctions) qNew *= nodeOutScale[inIdx]!;
      else if (qNew < 0 && outIdx < p.nJunctions) qNew *= nodeOutScale[outIdx]!;
      p.cFlows[c] = qNew;
      if (p.cVels) p.cVels[c] = qNew / cAreas[c]!;
      if (p.cPeakFlows && Math.abs(qNew) > p.cPeakFlows[c]!) p.cPeakFlows[c] = Math.abs(qNew);
      nodeNetQ[inIdx] = nodeNetQ[inIdx]! - qNew;
      nodeNetQ[outIdx] = nodeNetQ[outIdx]! + qNew;
    }

    for (let j = 0; j < p.nJunctions; j++) {
      const aNode = Math.max(1.13, nodeSurfArea[j]!);
      const dH = (nodeNetQ[j]! * p.dtSub) / aNode;
      const newD = Math.max(p.minDepths[j]!, p.depths[j]! + dH);
      p.depths[j] = newD;
      p.heads[j] = p.elevations[j]! + newD;
    }
  }
}

// ============================================================================
// 4. Cubic EOS (PR78 / SRK)
// ============================================================================

/**
 * Evaluates classical van der Waals EOS mixing parameters `{ aMix, bMix }`.
 */
export function eosMixParametersWasm(
  x: Float64Array,
  pureA: Float64Array,
  pureB: Float64Array,
  kij: Float64Array,
  n: number,
): { aMix: number; bMix: number } {
  if (n <= 0) return { aMix: 1e-12, bMix: 1e-12 };

  const w = getDomainWasm();
  if (w && typeof w.eos_mixParameters === "function") {
    const xPtr = w.alloc!(n * 8);
    const aPtr = w.alloc!(n * 8);
    const bPtr = w.alloc!(n * 8);
    const kijPtr = w.alloc!(n * n * 8);
    const outPtr = w.alloc!(16);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, xPtr, n).set(x.subarray(0, n));
      new Float64Array(buf, aPtr, n).set(pureA.subarray(0, n));
      new Float64Array(buf, bPtr, n).set(pureB.subarray(0, n));
      new Float64Array(buf, kijPtr, n * n).set(kij.subarray(0, n * n));
      w.eos_mixParameters(xPtr, aPtr, bPtr, kijPtr, n, outPtr);
      const out = new Float64Array(w.memory.buffer, outPtr, 2);
      return { aMix: out[0]!, bMix: out[1]! };
    } finally {
      w.free!(xPtr);
      w.free!(aPtr);
      w.free!(bPtr);
      w.free!(kijPtr);
      w.free!(outPtr);
    }
  }

  let aMix = 0.0;
  let bMix = 0.0;
  const sqrtA = new Float64Array(n);
  for (let i = 0; i < n; i++) sqrtA[i] = Math.sqrt(pureA[i]!);
  for (let i = 0; i < n; i++) {
    const xi = x[i]!;
    bMix += xi * pureB[i]!;
    const sAi = sqrtA[i]!;
    let sumJ = 0.0;
    for (let j = 0; j < n; j++) {
      sumJ += x[j]! * (sAi * sqrtA[j]!) * (1.0 - kij[i * n + j]!);
    }
    aMix += xi * sumJ;
  }
  return { aMix: Math.max(1e-12, aMix), bMix: Math.max(1e-12, bMix) };
}

/**
 * Solves the cubic EOS compressibility polynomial for `{ zLiquid, zVapor }`.
 */
export function eosCubicZFactorWasm(
  P: number,
  T: number,
  aMix: number,
  bMix: number,
  isPengRobinson = true,
): { zLiquid: number; zVapor: number } {
  const w = getDomainWasm();
  if (w && typeof w.eos_cubicZFactor === "function") {
    const outPtr = w.alloc!(16);
    try {
      w.eos_cubicZFactor(P, T, aMix, bMix, isPengRobinson ? 1 : 0, outPtr);
      const out = new Float64Array(w.memory.buffer, outPtr, 2);
      return { zLiquid: out[0]!, zVapor: out[1]! };
    } finally {
      w.free!(outPtr);
    }
  }

  const A = (aMix * P) / (R_GAS_EOS * R_GAS_EOS * T * T);
  const B = (bMix * P) / (R_GAS_EOS * T);
  const c2 = isPengRobinson ? -(1.0 - B) : -1.0;
  const c1 = isPengRobinson ? A - 3.0 * B * B - 2.0 * B : A - B - B * B;
  const c0 = isPengRobinson ? -(A * B - B * B - B * B * B) : -A * B;

  const p = c1 - (c2 * c2) / 3.0;
  const q = (2.0 * c2 * c2 * c2) / 27.0 - (c2 * c1) / 3.0 + c0;
  const delta = (q * q) / 4.0 + (p * p * p) / 27.0;
  const bMin = Math.max(B, 1e-4);
  let minZ = Infinity;
  let maxZ = -Infinity;

  if (delta > 1e-14) {
    const z = Math.cbrt(-q / 2.0 + Math.sqrt(delta)) + Math.cbrt(-q / 2.0 - Math.sqrt(delta)) - c2 / 3.0;
    if (z > bMin && Number.isFinite(z)) {
      minZ = z;
      maxZ = z;
    }
  } else if (Math.abs(delta) <= 1e-14) {
    const u = Math.cbrt(-q / 2.0);
    for (const z of [2.0 * u - c2 / 3.0, -u - c2 / 3.0]) {
      if (z > bMin && Number.isFinite(z)) {
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  } else {
    const phi = Math.acos(clamp(-q / (2.0 * Math.sqrt(-Math.pow(p / 3.0, 3))), -1.0, 1.0));
    const r = 2.0 * Math.sqrt(-p / 3.0);
    for (const z of [
      r * Math.cos(phi / 3.0) - c2 / 3.0,
      r * Math.cos((phi + 2.0 * Math.PI) / 3.0) - c2 / 3.0,
      r * Math.cos((phi + 4.0 * Math.PI) / 3.0) - c2 / 3.0,
    ]) {
      if (z > bMin && Number.isFinite(z)) {
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }

  if (minZ === Infinity) {
    const fallback = Math.max(B + 0.01, 0.8);
    return { zLiquid: fallback, zVapor: fallback };
  }
  return { zLiquid: minZ, zVapor: maxZ };
}

/**
 * Solves the Rachford-Rice flash equation for vapor fraction `beta` in `[0, 1]`.
 */
export function eosRachfordRiceWasm(z: Float64Array, K: Float64Array, n = z.length): number {
  if (n <= 0) return 0.0;

  const w = getDomainWasm();
  if (w && typeof w.eos_rachfordRice === "function") {
    const zPtr = w.alloc!(n * 8);
    const kPtr = w.alloc!(n * 8);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, zPtr, n).set(z.subarray(0, n));
      new Float64Array(buf, kPtr, n).set(K.subarray(0, n));
      return w.eos_rachfordRice(zPtr, kPtr, n);
    } finally {
      w.free!(zPtr);
      w.free!(kPtr);
    }
  }

  let f0 = 0.0;
  let f1 = 0.0;
  let kMax = -Infinity;
  let kMin = Infinity;
  for (let i = 0; i < n; i++) {
    const ki = K[i]!;
    const zi = z[i]!;
    if (zi <= 0) continue;
    f0 += zi * (ki - 1.0);
    f1 += zi * (1.0 - 1.0 / Math.max(1e-12, ki));
    if (ki > kMax) kMax = ki;
    if (ki < kMin) kMin = ki;
  }
  if (f0 <= 0.0) return 0.0;
  if (f1 >= 0.0) return 1.0;

  let betaMin = kMax > 1.0 ? Math.max(0.0, 1.0 / (1.0 - kMax)) : 0.0;
  let betaMax = kMin < 1.0 ? Math.min(1.0, 1.0 / (1.0 - kMin)) : 1.0;
  let beta = 0.5 * (betaMin + betaMax);
  for (let iter = 0; iter < 50; iter++) {
    let f = 0.0;
    let df = 0.0;
    for (let i = 0; i < n; i++) {
      const km1 = K[i]! - 1.0;
      const denom = 1.0 + beta * km1;
      f += (z[i]! * km1) / denom;
      df -= (z[i]! * km1 * km1) / (denom * denom);
    }
    if (Math.abs(f) < 1e-12) break;
    if (f > 0) betaMin = Math.max(betaMin, beta);
    else betaMax = Math.min(betaMax, beta);
    let nextBeta = beta - f / (df !== 0 ? df : -1e-6);
    if (nextBeta <= betaMin || nextBeta >= betaMax) nextBeta = 0.5 * (betaMin + betaMax);
    if (Math.abs(nextBeta - beta) < 1e-9) {
      beta = nextBeta;
      break;
    }
    beta = nextBeta;
  }
  return clamp(beta, 0.0, 1.0);
}

// ============================================================================
// 5. Chemical Kinetics & NASA-7 Batch Evaluation
// ============================================================================

/**
 * Evaluates modified Arrhenius rate constants `k_i(T) = A_i * T^{b_i} * exp(-Ea_i / (R * T))` in batch.
 */
export function kineticsEvalArrheniusBatchWasm(
  A: Float64Array,
  b: Float64Array,
  Ea: Float64Array,
  T: number,
  outK?: Float64Array,
): Float64Array {
  const nRxns = A.length;
  const out = outK ?? new Float64Array(nRxns);
  if (nRxns <= 0) return out;

  const w = getDomainWasm();
  if (w && typeof w.kinetics_evalArrheniusBatch === "function") {
    const aPtr = w.alloc!(nRxns * 8);
    const bPtr = w.alloc!(nRxns * 8);
    const eaPtr = w.alloc!(nRxns * 8);
    const outPtr = w.alloc!(nRxns * 8);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, aPtr, nRxns).set(A);
      new Float64Array(buf, bPtr, nRxns).set(b);
      new Float64Array(buf, eaPtr, nRxns).set(Ea);
      w.kinetics_evalArrheniusBatch(aPtr, bPtr, eaPtr, nRxns, T, outPtr);
      out.set(new Float64Array(w.memory.buffer, outPtr, nRxns));
      return out;
    } finally {
      w.free!(aPtr);
      w.free!(bPtr);
      w.free!(eaPtr);
      w.free!(outPtr);
    }
  }

  const safeT = Math.max(1.0, T);
  const invRT = 1.0 / (R_GAS_KINETICS * safeT);
  for (let i = 0; i < nRxns; i++) {
    const expArg = clamp(-Ea[i]! * invRT, -700.0, 700.0);
    out[i] = A[i]! * Math.pow(safeT, b[i]!) * Math.exp(expArg);
  }
  return out;
}

/**
 * Evaluates falloff / Troe-broadened forward rate constants in batch.
 * `troeParams` has stride 4 (`[A, T3, T1, T2]`).
 */
export function kineticsEvalFalloffTroeBatchWasm(
  kInf: Float64Array,
  aLow: Float64Array,
  bLow: Float64Array,
  eaLow: Float64Array,
  troeParams: Float64Array,
  mEff: Float64Array,
  hasTroe: Uint8Array,
  T: number,
  outKf?: Float64Array,
): Float64Array {
  const nRxns = kInf.length;
  const out = outKf ?? new Float64Array(nRxns);
  if (nRxns <= 0) return out;

  const w = getDomainWasm();
  if (w && typeof w.kinetics_evalFalloffTroeBatch === "function") {
    const kInfPtr = w.alloc!(nRxns * 8);
    const aLowPtr = w.alloc!(nRxns * 8);
    const bLowPtr = w.alloc!(nRxns * 8);
    const eaLowPtr = w.alloc!(nRxns * 8);
    const troePtr = w.alloc!(nRxns * 4 * 8);
    const mEffPtr = w.alloc!(nRxns * 8);
    const hasTroePtr = w.alloc!(nRxns);
    const outPtr = w.alloc!(nRxns * 8);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, kInfPtr, nRxns).set(kInf);
      new Float64Array(buf, aLowPtr, nRxns).set(aLow);
      new Float64Array(buf, bLowPtr, nRxns).set(bLow);
      new Float64Array(buf, eaLowPtr, nRxns).set(eaLow);
      new Float64Array(buf, troePtr, nRxns * 4).set(troeParams.subarray(0, nRxns * 4));
      new Float64Array(buf, mEffPtr, nRxns).set(mEff);
      new Uint8Array(buf, hasTroePtr, nRxns).set(hasTroe.subarray(0, nRxns));
      w.kinetics_evalFalloffTroeBatch(
        kInfPtr,
        aLowPtr,
        bLowPtr,
        eaLowPtr,
        troePtr,
        mEffPtr,
        hasTroePtr,
        nRxns,
        T,
        outPtr,
      );
      out.set(new Float64Array(w.memory.buffer, outPtr, nRxns));
      return out;
    } finally {
      w.free!(kInfPtr);
      w.free!(aLowPtr);
      w.free!(bLowPtr);
      w.free!(eaLowPtr);
      w.free!(troePtr);
      w.free!(mEffPtr);
      w.free!(hasTroePtr);
      w.free!(outPtr);
    }
  }

  const safeT = Math.max(1.0, T);
  const invRT = 1.0 / (R_GAS_KINETICS * safeT);
  for (let i = 0; i < nRxns; i++) {
    const ki = kInf[i]!;
    const k0 = aLow[i]! * Math.pow(safeT, bLow[i]!) * Math.exp(clamp(-eaLow[i]! * invRT, -700.0, 700.0));
    const Pr = ki > 0 ? (k0 * mEff[i]!) / ki : 0;
    let fBroad = 1.0;
    if (hasTroe[i] && Pr > 0) {
      const tA = troeParams[4 * i]!;
      const t3 = troeParams[4 * i + 1]!;
      const t1 = troeParams[4 * i + 2]!;
      const t2 = troeParams[4 * i + 3]!;
      const term1 = t3 !== 0 ? (1.0 - tA) * Math.exp(-safeT / t3) : 1.0 - tA;
      const term2 = t1 !== 0 ? tA * Math.exp(-safeT / t1) : tA;
      const term3 = t2 !== 0 ? Math.exp(-t2 / safeT) : 0.0;
      const Fcent = Math.max(1e-30, term1 + term2 + term3);
      const logFcent = Math.log10(Fcent);
      const logPr = Math.log10(Math.max(1e-30, Pr));
      const c = -0.4 - 0.67 * logFcent;
      const n = 0.75 - 1.27 * logFcent;
      const num = logPr + c;
      const den = n - 0.14 * num;
      fBroad = Math.abs(den) < 1e-12 ? Fcent : Math.pow(10.0, logFcent / (1.0 + (num / den) * (num / den)));
    }
    out[i] = ki * (Pr / (1.0 + Pr)) * fBroad;
  }
  return out;
}

/**
 * Evaluates NASA-7 thermochemistry (`cp`, `h`, `s`, `g`) in batch for `nSpecies` species.
 * When `tMid` is provided, `coeffs` has stride 14 (`[low0..6, high0..6]`); otherwise stride 7.
 */
export function kineticsEvalNasa7BatchWasm(
  coeffs: Float64Array,
  nSpecies: number,
  T: number,
  tMid?: Float64Array,
): { cp: Float64Array; h: Float64Array; s: Float64Array; g: Float64Array } {
  const cp = new Float64Array(nSpecies);
  const h = new Float64Array(nSpecies);
  const s = new Float64Array(nSpecies);
  const g = new Float64Array(nSpecies);
  if (nSpecies <= 0) return { cp, h, s, g };

  const stride = tMid ? 14 : 7;
  const w = getDomainWasm();
  if (w && typeof w.kinetics_evalNasa7Batch === "function") {
    const coeffsPtr = w.alloc!(nSpecies * stride * 8);
    const tMidPtr = tMid ? w.alloc!(nSpecies * 8) : 0;
    const cpPtr = w.alloc!(nSpecies * 8);
    const hPtr = w.alloc!(nSpecies * 8);
    const sPtr = w.alloc!(nSpecies * 8);
    const gPtr = w.alloc!(nSpecies * 8);
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, coeffsPtr, nSpecies * stride).set(coeffs.subarray(0, nSpecies * stride));
      if (tMid && tMidPtr) new Float64Array(buf, tMidPtr, nSpecies).set(tMid.subarray(0, nSpecies));
      w.kinetics_evalNasa7Batch(coeffsPtr, tMidPtr, nSpecies, T, cpPtr, hPtr, sPtr, gPtr);
      const outBuf = w.memory.buffer;
      cp.set(new Float64Array(outBuf, cpPtr, nSpecies));
      h.set(new Float64Array(outBuf, hPtr, nSpecies));
      s.set(new Float64Array(outBuf, sPtr, nSpecies));
      g.set(new Float64Array(outBuf, gPtr, nSpecies));
      return { cp, h, s, g };
    } finally {
      w.free!(coeffsPtr);
      if (tMidPtr) w.free!(tMidPtr);
      w.free!(cpPtr);
      w.free!(hPtr);
      w.free!(sPtr);
      w.free!(gPtr);
    }
  }

  const safeT = Math.max(1.0, T);
  const T2 = safeT * safeT;
  const T3 = T2 * safeT;
  const T4 = T3 * safeT;
  const lnT = Math.log(safeT);
  const RT = R_GAS_KINETICS * safeT;

  for (let i = 0; i < nSpecies; i++) {
    const base = tMid ? i * 14 + (safeT <= tMid[i]! ? 0 : 7) : i * 7;
    const a0 = coeffs[base]!;
    const a1 = coeffs[base + 1]!;
    const a2 = coeffs[base + 2]!;
    const a3 = coeffs[base + 3]!;
    const a4 = coeffs[base + 4]!;
    const a5 = coeffs[base + 5]!;
    const a6 = coeffs[base + 6]!;
    const cpR = a0 + a1 * safeT + a2 * T2 + a3 * T3 + a4 * T4;
    const hRT = a0 + 0.5 * a1 * safeT + (a2 / 3.0) * T2 + 0.25 * a3 * T3 + 0.2 * a4 * T4 + a5 / safeT;
    const sR = a0 * lnT + a1 * safeT + 0.5 * a2 * T2 + (a3 / 3.0) * T3 + 0.25 * a4 * T4 + a6;
    cp[i] = cpR * R_GAS_KINETICS;
    h[i] = hRT * RT;
    s[i] = sR * R_GAS_KINETICS;
    g[i] = h[i]! - safeT * s[i]!;
  }
  return { cp, h, s, g };
}

// ============================================================================
// 6. EDA Physical Design Kernels
// ============================================================================

export interface EdaHpwlForceParams {
  numCells: number;
  numNets: number;
  cx: Float64Array;
  cy: Float64Array;
  cellW?: Float64Array;
  cellNetStart: Int32Array;
  cellNetIds: Int32Array;
  netIoSumX?: Float64Array;
  netIoSumY?: Float64Array;
  netIoWeight?: Float64Array;
  coreX0: number;
  coreY0: number;
  coreW: number;
  coreH: number;
  rowH: number;
  iters?: number;
  outFx?: Float64Array;
  outFy?: Float64Array;
}

/**
 * Computes HPWL and runs `iters` quadratic barycenter force relaxation steps on `cx`, `cy`.
 */
export function edaHpwlAndForceStepWasm(p: EdaHpwlForceParams): number {
  const { numCells, numNets } = p;
  if (numNets <= 0) return 0.0;
  const iters = p.iters ?? 1;

  const w = getDomainWasm();
  if (w && typeof w.eda_hpwlAndForceStep === "function") {
    const nc = Math.max(1, numCells);
    const nnz = Math.max(1, p.cellNetIds.length);
    const cxPtr = w.alloc!(nc * 8);
    const cyPtr = w.alloc!(nc * 8);
    const cellWPtr = p.cellW ? w.alloc!(nc * 8) : 0;
    const startPtr = w.alloc!((numCells + 1) * 4);
    const idsPtr = w.alloc!(nnz * 4);
    const ioXPtr = p.netIoSumX ? w.alloc!(numNets * 8) : 0;
    const ioYPtr = p.netIoSumY ? w.alloc!(numNets * 8) : 0;
    const ioWPtr = p.netIoWeight ? w.alloc!(numNets * 8) : 0;
    const fxPtr = p.outFx ? w.alloc!(nc * 8) : 0;
    const fyPtr = p.outFy ? w.alloc!(nc * 8) : 0;

    try {
      const buf = w.memory.buffer;
      if (numCells > 0) {
        new Float64Array(buf, cxPtr, numCells).set(p.cx.subarray(0, numCells));
        new Float64Array(buf, cyPtr, numCells).set(p.cy.subarray(0, numCells));
        if (p.cellW && cellWPtr) new Float64Array(buf, cellWPtr, numCells).set(p.cellW.subarray(0, numCells));
      }
      new Int32Array(buf, startPtr, numCells + 1).set(p.cellNetStart.subarray(0, numCells + 1));
      if (p.cellNetIds.length > 0) new Int32Array(buf, idsPtr, p.cellNetIds.length).set(p.cellNetIds);
      if (p.netIoSumX && ioXPtr) new Float64Array(buf, ioXPtr, numNets).set(p.netIoSumX.subarray(0, numNets));
      if (p.netIoSumY && ioYPtr) new Float64Array(buf, ioYPtr, numNets).set(p.netIoSumY.subarray(0, numNets));
      if (p.netIoWeight && ioWPtr) new Float64Array(buf, ioWPtr, numNets).set(p.netIoWeight.subarray(0, numNets));

      const hpwl = w.eda_hpwlAndForceStep(
        numCells,
        numNets,
        cxPtr,
        cyPtr,
        cellWPtr,
        startPtr,
        idsPtr,
        ioXPtr,
        ioYPtr,
        ioWPtr,
        p.coreX0,
        p.coreY0,
        p.coreW,
        p.coreH,
        p.rowH,
        iters,
        fxPtr,
        fyPtr,
      );

      const outBuf = w.memory.buffer;
      if (numCells > 0) {
        if (iters > 0) {
          p.cx.set(new Float64Array(outBuf, cxPtr, numCells));
          p.cy.set(new Float64Array(outBuf, cyPtr, numCells));
        }
        if (p.outFx && fxPtr) p.outFx.set(new Float64Array(outBuf, fxPtr, numCells));
        if (p.outFy && fyPtr) p.outFy.set(new Float64Array(outBuf, fyPtr, numCells));
      }
      return hpwl;
    } finally {
      w.free!(cxPtr);
      w.free!(cyPtr);
      if (cellWPtr) w.free!(cellWPtr);
      w.free!(startPtr);
      w.free!(idsPtr);
      if (ioXPtr) w.free!(ioXPtr);
      if (ioYPtr) w.free!(ioYPtr);
      if (ioWPtr) w.free!(ioWPtr);
      if (fxPtr) w.free!(fxPtr);
      if (fyPtr) w.free!(fyPtr);
    }
  }

  // TS fallback
  const netSumX = new Float64Array(numNets);
  const netSumY = new Float64Array(numNets);
  const netWeight = new Float64Array(numNets);
  const runPasses = iters > 0 ? iters : p.outFx && p.outFy ? 1 : 0;
  const maxY = p.coreY0 + p.coreH - p.rowH;

  for (let pass = 0; pass < runPasses; pass++) {
    if (p.netIoSumX && p.netIoSumY && p.netIoWeight) {
      netSumX.set(p.netIoSumX.subarray(0, numNets));
      netSumY.set(p.netIoSumY.subarray(0, numNets));
      netWeight.set(p.netIoWeight.subarray(0, numNets));
    } else {
      netSumX.fill(0);
      netSumY.fill(0);
      netWeight.fill(0);
    }

    for (let i = 0; i < numCells; i++) {
      const s = p.cellNetStart[i]!;
      const e = p.cellNetStart[i + 1]!;
      const x = p.cx[i]!;
      const y = p.cy[i]!;
      for (let q = s; q < e; q++) {
        const nid = p.cellNetIds[q]!;
        if (nid < 0 || nid >= numNets) continue;
        netSumX[nid] = netSumX[nid]! + x;
        netSumY[nid] = netSumY[nid]! + y;
        netWeight[nid] = netWeight[nid]! + 1;
      }
    }

    const recordForces = pass === runPasses - 1 && p.outFx && p.outFy;
    for (let i = 0; i < numCells; i++) {
      const s = p.cellNetStart[i]!;
      const e = p.cellNetStart[i + 1]!;
      const curX = p.cx[i]!;
      const curY = p.cy[i]!;
      let sumX = 0;
      let sumY = 0;
      let cnt = 0;
      for (let q = s; q < e; q++) {
        const nid = p.cellNetIds[q]!;
        if (nid < 0 || nid >= numNets) continue;
        const pw = netWeight[nid]! - 1;
        if (pw > 0) {
          sumX += (netSumX[nid]! - curX) / pw;
          sumY += (netSumY[nid]! - curY) / pw;
          cnt++;
        }
      }
      if (cnt > 0) {
        const wCell = p.cellW ? p.cellW[i]! : 0;
        const loX = p.coreX0 + wCell * 0.5;
        const hiX = Math.max(loX, p.coreX0 + p.coreW - wCell * 0.5);
        const nx = clamp(sumX / cnt, loX, hiX);
        const ny = clamp(sumY / cnt, p.coreY0, Math.max(p.coreY0, maxY));
        if (recordForces) {
          p.outFx![i] = nx - curX;
          p.outFy![i] = ny - curY;
        }
        if (iters > 0) {
          p.cx[i] = nx;
          p.cy[i] = ny;
        }
      } else if (recordForces) {
        p.outFx![i] = 0;
        p.outFy![i] = 0;
      }
    }
  }

  const minX = new Float64Array(numNets).fill(Infinity);
  const maxX = new Float64Array(numNets).fill(-Infinity);
  const minY = new Float64Array(numNets).fill(Infinity);
  const maxYArr = new Float64Array(numNets).fill(-Infinity);
  if (p.netIoWeight && p.netIoSumX && p.netIoSumY) {
    for (let nid = 0; nid < numNets; nid++) {
      const wIo = p.netIoWeight[nid]!;
      if (wIo > 0) {
        const ix = p.netIoSumX[nid]! / wIo;
        const iy = p.netIoSumY[nid]! / wIo;
        minX[nid] = ix;
        maxX[nid] = ix;
        minY[nid] = iy;
        maxYArr[nid] = iy;
      }
    }
  }
  for (let i = 0; i < numCells; i++) {
    const s = p.cellNetStart[i]!;
    const e = p.cellNetStart[i + 1]!;
    const x = p.cx[i]!;
    const y = p.cy[i]!;
    for (let q = s; q < e; q++) {
      const nid = p.cellNetIds[q]!;
      if (nid < 0 || nid >= numNets) continue;
      if (x < minX[nid]!) minX[nid] = x;
      if (x > maxX[nid]!) maxX[nid] = x;
      if (y < minY[nid]!) minY[nid] = y;
      if (y > maxYArr[nid]!) maxYArr[nid] = y;
    }
  }
  let hpwl = 0;
  for (let nid = 0; nid < numNets; nid++) {
    if (maxX[nid]! >= minX[nid]!) {
      hpwl += maxX[nid]! - minX[nid]! + (maxYArr[nid]! - minY[nid]!);
    }
  }
  return hpwl;
}

/**
 * Scans sorted-X BEOL bounding boxes `[x0, y0, x1, y1, netId, layer]` (`nBoxes * 6`)
 * against per-layer `minSpaceSq` rules, writing packed `(i, j)` violation pairs into `outPairs`
 * (up to `maxOut`) and returning the number of violation pairs written (or total count if `outPairs` omitted).
 */
export function edaBeolDrcBoxScanWasm(
  boxes: Float64Array,
  nBoxes: number,
  minSpaceSq: Float64Array,
  layerKeys?: Int32Array,
  outPairs?: Int32Array,
  maxOut = 0,
): number {
  if (nBoxes < 2 || minSpaceSq.length === 0) return 0;

  const nLayers = layerKeys ? layerKeys.length : 0;
  const effMaxOut = outPairs ? (maxOut > 0 ? maxOut : Math.floor(outPairs.length / 2)) : 0;

  const w = getDomainWasm();
  if (w && typeof w.eda_beolDrcBoxScan === "function") {
    const boxesPtr = w.alloc!(nBoxes * 6 * 8);
    const keysPtr = nLayers > 0 ? w.alloc!(nLayers * 4) : 0;
    const sqPtr = w.alloc!(minSpaceSq.length * 8);
    const outPtr = effMaxOut > 0 ? w.alloc!(effMaxOut * 2 * 4) : 0;
    try {
      const buf = w.memory.buffer;
      new Float64Array(buf, boxesPtr, nBoxes * 6).set(boxes.subarray(0, nBoxes * 6));
      if (layerKeys && keysPtr) new Int32Array(buf, keysPtr, nLayers).set(layerKeys);
      new Float64Array(buf, sqPtr, minSpaceSq.length).set(minSpaceSq);
      const count = w.eda_beolDrcBoxScan(boxesPtr, nBoxes, keysPtr, sqPtr, nLayers, outPtr, effMaxOut);
      if (outPairs && outPtr && count > 0) {
        outPairs.set(new Int32Array(w.memory.buffer, outPtr, count * 2));
      }
      return count;
    } finally {
      w.free!(boxesPtr);
      if (keysPtr) w.free!(keysPtr);
      w.free!(sqPtr);
      if (outPtr) w.free!(outPtr);
    }
  }

  // TS fallback
  let maxMinSq = 0;
  for (let l = 0; l < (nLayers > 0 ? nLayers : 1); l++) {
    if (minSpaceSq[l]! > maxMinSq) maxMinSq = minSpaceSq[l]!;
  }
  const maxMinSpace = Math.sqrt(Math.max(0, maxMinSq));
  let count = 0;

  for (let i = 0; i < nBoxes - 1; i++) {
    const aOff = i * 6;
    const aLayer = boxes[aOff + 5]! | 0;
    let minSq = -1;
    if (layerKeys && nLayers > 0) {
      for (let l = 0; l < nLayers; l++) {
        if (layerKeys[l] === aLayer) {
          minSq = minSpaceSq[l]!;
          break;
        }
      }
      if (minSq <= 0) continue;
    } else {
      minSq = minSpaceSq[0]!;
      if (minSq <= 0) continue;
    }
    const ax0 = boxes[aOff]!;
    const ay0 = boxes[aOff + 1]!;
    const ax1 = boxes[aOff + 2]!;
    const ay1 = boxes[aOff + 3]!;
    const aNet = boxes[aOff + 4]! | 0;

    for (let j = i + 1; j < nBoxes; j++) {
      const bOff = j * 6;
      const bx0 = boxes[bOff]!;
      if (bx0 - ax1 >= maxMinSpace) break;
      const bLayer = boxes[bOff + 5]! | 0;
      if (bLayer !== aLayer) continue;
      const bNet = boxes[bOff + 4]! | 0;
      if (aNet < 0 && bNet < 0) continue;
      const by0 = boxes[bOff + 1]!;
      const bx1 = boxes[bOff + 2]!;
      const by1 = boxes[bOff + 3]!;
      if (aNet === bNet && (aLayer !== 710 || (ax0 === bx0 && ay0 === by0 && ax1 === bx1 && ay1 === by1))) {
        continue;
      }
      const dx = ax0 > bx1 ? ax0 - bx1 : bx0 > ax1 ? bx0 - ax1 : 0;
      const dx2 = dx * dx;
      if (dx2 >= minSq) continue;
      const dy = ay0 > by1 ? ay0 - by1 : by0 > ay1 ? by0 - ay1 : 0;
      if (dx2 + dy * dy < minSq) {
        if (outPairs && effMaxOut > 0) {
          outPairs[count * 2] = i;
          outPairs[count * 2 + 1] = j;
          count++;
          if (count >= effMaxOut) return count;
        } else {
          count++;
        }
      }
    }
  }
  return count;
}
