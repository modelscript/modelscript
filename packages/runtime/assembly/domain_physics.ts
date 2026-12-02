// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared Domain-Physics WebAssembly Kernels (`@modelscript/runtime`).
 *
 * Stateless, thread-safe linear-memory kernels backing:
 *   - 2D Unstructured Compressible Euler (JST central flux + scalar dissipation + RK update)
 *   - Universal Line Model (ULM) recursive convolution & fractional-delay ring buffer
 *   - SWMM Dynamic Wave (1D Saint-Venant momentum + Preissmann slot + nodal continuity)
 *   - Cubic Equation of State (PR/SRK van der Waals mixing, Cardano Z-factor, Rachford-Rice)
 *   - Chemical Kinetics (Batch Arrhenius, Troe falloff broadening, NASA-7 thermochemistry)
 */

import { dotF64Simd } from "../../wasm-core/assembly/linalg/simd";

const R_GAS_EOS: f64 = 8.314462618;
const R_GAS_KINETICS: f64 = 8.31446261815324;

@inline
function clampF64(v: f64, lo: f64, hi: f64): f64 {
  return v < lo ? lo : v > hi ? hi : v;
}

@inline
function cbrtF64(v: f64): f64 {
  if (v == 0.0) return 0.0;
  return v > 0.0 ? Math.pow(v, 1.0 / 3.0) : -Math.pow(-v, 1.0 / 3.0);
}

// ============================================================================
// 1. 2D Unstructured Euler Finite-Volume Kernels (JST Flux + RK Stage Update)
// ============================================================================

/**
 * Computes vertex-centered JST central convective flux and optional 2nd/4th-order
 * scalar artificial dissipation over `nEdges` edges and `nNodes` vertices.
 *
 * - `uPtr`: `f64[4 * nNodes]` conserved states `[rho, rho*u, rho*v, rho*E]`
 * - `edgeIdxPtr`: `i32[2 * nEdges]` edge endpoint pairs `[left, right]`
 * - `edgeGeomPtr`: `f64[3 * nEdges]` dual face vectors & lengths `[nx, ny, len]`
 * - `resPtr`: `f64[4 * nNodes]` output residuals (zeroed before accumulation)
 * - `lamPtr`: optional `f64[nNodes]` output nodal spectral radii (`0` to skip output)
 */
export function euler2d_edgeFluxSweep(
  uPtr: usize,
  nNodes: i32,
  edgeIdxPtr: usize,
  edgeGeomPtr: usize,
  resPtr: usize,
  lamPtr: usize,
  nEdges: i32,
  gamma: f64,
  kappa2: f64,
  kappa4: f64,
): void {
  if (nNodes <= 0 || nEdges <= 0) return;

  const gm1 = gamma - 1.0;
  const f64NodeBytes = <usize>nNodes << 3;
  const f64ResBytes = (<usize>nNodes * 4) << 3;

  memory.fill(resPtr, 0, f64ResBytes);

  const uxPtr = heap.alloc(f64NodeBytes);
  const uyPtr = heap.alloc(f64NodeBytes);
  const pPtr = heap.alloc(f64NodeBytes);
  const cPtr = heap.alloc(f64NodeBytes);

  const ownLam = lamPtr == 0;
  const effLamPtr = ownLam ? heap.alloc(f64NodeBytes) : lamPtr;
  memory.fill(effLamPtr, 0, f64NodeBytes);

  const useDiss = kappa2 > 0.0 || kappa4 > 0.0;
  let degPtr: usize = 0;
  let lPtr: usize = 0;
  let pNumPtr: usize = 0;
  let pDenPtr: usize = 0;
  let swPtr: usize = 0;
  let eLamPtr: usize = 0;

  if (useDiss) {
    degPtr = heap.alloc(<usize>nNodes << 2);
    lPtr = heap.alloc(f64ResBytes);
    pNumPtr = heap.alloc(f64NodeBytes);
    pDenPtr = heap.alloc(f64NodeBytes);
    swPtr = heap.alloc(f64NodeBytes);
    eLamPtr = heap.alloc(<usize>nEdges << 3);
    memory.fill(degPtr, 0, <usize>nNodes << 2);
    memory.fill(lPtr, 0, f64ResBytes);
    memory.fill(pNumPtr, 0, f64NodeBytes);
    memory.fill(pDenPtr, 0, f64NodeBytes);
  }

  // Primitive variables per node
  for (let i: i32 = 0; i < nNodes; i++) {
    const uBase = (<usize>i * 4) << 3;
    const rawR = load<f64>(uPtr + uBase);
    const r = rawR > 1e-6 ? rawR : 1e-6;
    const u = load<f64>(uPtr + uBase + 8) / r;
    const v = load<f64>(uPtr + uBase + 16) / r;
    const rawP = gm1 * (load<f64>(uPtr + uBase + 24) - 0.5 * r * (u * u + v * v));
    const p = rawP > 1e-6 ? rawP : 1e-6;
    const iOff = <usize>i << 3;
    store<f64>(uxPtr + iOff, u);
    store<f64>(uyPtr + iOff, v);
    store<f64>(pPtr + iOff, p);
    store<f64>(cPtr + iOff, Math.sqrt((gamma * p) / r));
  }

  // Pass 1: central convective flux + undivided Laplacian + pressure switch + spectral radius
  for (let e: i32 = 0; e < nEdges; e++) {
    const eIdxOff = (<usize>e * 2) << 2;
    const i = load<i32>(edgeIdxPtr + eIdxOff);
    const j = load<i32>(edgeIdxPtr + eIdxOff + 4);
    if (i < 0 || i >= nNodes || j < 0 || j >= nNodes) continue;

    const eGeomOff = (<usize>e * 3) << 3;
    const sx = load<f64>(edgeGeomPtr + eGeomOff);
    const sy = load<f64>(edgeGeomPtr + eGeomOff + 8);
    const area = load<f64>(edgeGeomPtr + eGeomOff + 16);

    const iOff = <usize>i << 3;
    const jOff = <usize>j << 3;
    const uiOff = (<usize>i * 4) << 3;
    const ujOff = (<usize>j * 4) << 3;

    const rI = load<f64>(uPtr + uiOff);
    const ruI = load<f64>(uPtr + uiOff + 8);
    const rvI = load<f64>(uPtr + uiOff + 16);
    const rEI = load<f64>(uPtr + uiOff + 24);
    const uI = load<f64>(uxPtr + iOff);
    const vI = load<f64>(uyPtr + iOff);
    const pI = load<f64>(pPtr + iOff);
    const cI = load<f64>(cPtr + iOff);

    const rJ = load<f64>(uPtr + ujOff);
    const ruJ = load<f64>(uPtr + ujOff + 8);
    const rvJ = load<f64>(uPtr + ujOff + 16);
    const rEJ = load<f64>(uPtr + ujOff + 24);
    const uJ = load<f64>(uxPtr + jOff);
    const vJ = load<f64>(uyPtr + jOff);
    const pJ = load<f64>(pPtr + jOff);
    const cJ = load<f64>(cPtr + jOff);

    const lam = Math.abs(0.5 * (uI + uJ) * sx + 0.5 * (vI + vJ) * sy) + 0.5 * (cI + cJ) * area;
    store<f64>(effLamPtr + iOff, load<f64>(effLamPtr + iOff) + lam);
    store<f64>(effLamPtr + jOff, load<f64>(effLamPtr + jOff) + lam);

    if (useDiss) {
      store<f64>(eLamPtr + (<usize>e << 3), lam);
      const degIOff = <usize>i << 2;
      const degJOff = <usize>j << 2;
      store<i32>(degPtr + degIOff, load<i32>(degPtr + degIOff) + 1);
      store<i32>(degPtr + degJOff, load<i32>(degPtr + degJOff) + 1);

      const d0 = rJ - rI;
      const d1 = ruJ - ruI;
      const d2 = rvJ - rvI;
      const d3 = rEJ - rEI;
      store<f64>(lPtr + uiOff, load<f64>(lPtr + uiOff) + d0);
      store<f64>(lPtr + uiOff + 8, load<f64>(lPtr + uiOff + 8) + d1);
      store<f64>(lPtr + uiOff + 16, load<f64>(lPtr + uiOff + 16) + d2);
      store<f64>(lPtr + uiOff + 24, load<f64>(lPtr + uiOff + 24) + d3);
      store<f64>(lPtr + ujOff, load<f64>(lPtr + ujOff) - d0);
      store<f64>(lPtr + ujOff + 8, load<f64>(lPtr + ujOff + 8) - d1);
      store<f64>(lPtr + ujOff + 16, load<f64>(lPtr + ujOff + 16) - d2);
      store<f64>(lPtr + ujOff + 24, load<f64>(lPtr + ujOff + 24) - d3);

      const dp = pJ - pI;
      const sp = pJ + pI;
      store<f64>(pNumPtr + iOff, load<f64>(pNumPtr + iOff) + dp);
      store<f64>(pDenPtr + iOff, load<f64>(pDenPtr + iOff) + sp);
      store<f64>(pNumPtr + jOff, load<f64>(pNumPtr + jOff) - dp);
      store<f64>(pDenPtr + jOff, load<f64>(pDenPtr + jOff) + sp);
    }

    const vnI = uI * sx + vI * sy;
    const vnJ = uJ * sx + vJ * sy;
    const f0 = 0.5 * (rI * vnI + rJ * vnJ);
    const f1 = 0.5 * (ruI * vnI + pI * sx + ruJ * vnJ + pJ * sx);
    const f2 = 0.5 * (rvI * vnI + pI * sy + rvJ * vnJ + pJ * sy);
    const f3 = 0.5 * ((rEI + pI) * vnI + (rEJ + pJ) * vnJ);

    store<f64>(resPtr + uiOff, load<f64>(resPtr + uiOff) + f0);
    store<f64>(resPtr + uiOff + 8, load<f64>(resPtr + uiOff + 8) + f1);
    store<f64>(resPtr + uiOff + 16, load<f64>(resPtr + uiOff + 16) + f2);
    store<f64>(resPtr + uiOff + 24, load<f64>(resPtr + uiOff + 24) + f3);
    store<f64>(resPtr + ujOff, load<f64>(resPtr + ujOff) - f0);
    store<f64>(resPtr + ujOff + 8, load<f64>(resPtr + ujOff + 8) - f1);
    store<f64>(resPtr + ujOff + 16, load<f64>(resPtr + ujOff + 16) - f2);
    store<f64>(resPtr + ujOff + 24, load<f64>(resPtr + ujOff + 24) - f3);
  }

  // Pass 2: JST 2nd/4th-order scalar artificial dissipation
  if (useDiss) {
    for (let i: i32 = 0; i < nNodes; i++) {
      const iOff = <usize>i << 3;
      const den = load<f64>(pDenPtr + iOff);
      store<f64>(swPtr + iOff, Math.abs(load<f64>(pNumPtr + iOff)) / (den > 1e-12 ? den : 1e-12));
    }

    for (let e: i32 = 0; e < nEdges; e++) {
      const eIdxOff = (<usize>e * 2) << 2;
      const i = load<i32>(edgeIdxPtr + eIdxOff);
      const j = load<i32>(edgeIdxPtr + eIdxOff + 4);
      if (i < 0 || i >= nNodes || j < 0 || j >= nNodes) continue;

      const dIRaw = load<i32>(degPtr + (<usize>i << 2));
      const dJRaw = load<i32>(degPtr + (<usize>j << 2));
      const dI: f64 = <f64>(dIRaw > 1 ? dIRaw : 1);
      const dJ: f64 = <f64>(dJRaw > 1 ? dJRaw : 1);
      const sc2 = (3.0 * (dI + dJ)) / (dI * dJ);
      const sc4 = 0.25 * sc2 * sc2;

      const lamEdge = load<f64>(eLamPtr + (<usize>e << 3));
      const denomLam = 4.0 * lamEdge;
      const rLam = 1.0 / (denomLam > 1e-12 ? denomLam : 1e-12);
      const iOff = <usize>i << 3;
      const jOff = <usize>j << 3;
      const pI = Math.sqrt(Math.sqrt(load<f64>(effLamPtr + iOff) * rLam));
      const pJ = Math.sqrt(Math.sqrt(load<f64>(effLamPtr + jOff) * rLam));
      const pSum = pI + pJ;
      const psi = (4.0 * pI * pJ) / (pSum > 1e-12 ? pSum : 1e-12);
      const eps2 = 0.5 * kappa2 * (load<f64>(swPtr + iOff) + load<f64>(swPtr + jOff)) * psi * sc2;
      const rawEps4 = kappa4 * psi * sc4 - eps2;
      const eps4 = rawEps4 > 0.0 ? rawEps4 : 0.0;

      const uiOff = (<usize>i * 4) << 3;
      const ujOff = (<usize>j * 4) << 3;

      const diss0 = lamEdge * (eps2 * (load<f64>(uPtr + ujOff) - load<f64>(uPtr + uiOff)) - eps4 * (load<f64>(lPtr + ujOff) - load<f64>(lPtr + uiOff)));
      const diss1 = lamEdge * (eps2 * (load<f64>(uPtr + ujOff + 8) - load<f64>(uPtr + uiOff + 8)) - eps4 * (load<f64>(lPtr + ujOff + 8) - load<f64>(lPtr + uiOff + 8)));
      const diss2 = lamEdge * (eps2 * (load<f64>(uPtr + ujOff + 16) - load<f64>(uPtr + uiOff + 16)) - eps4 * (load<f64>(lPtr + ujOff + 16) - load<f64>(lPtr + uiOff + 16)));
      const diss3 = lamEdge * (eps2 * (load<f64>(uPtr + ujOff + 24) - load<f64>(uPtr + uiOff + 24)) - eps4 * (load<f64>(lPtr + ujOff + 24) - load<f64>(lPtr + uiOff + 24)));

      store<f64>(resPtr + uiOff, load<f64>(resPtr + uiOff) - diss0);
      store<f64>(resPtr + uiOff + 8, load<f64>(resPtr + uiOff + 8) - diss1);
      store<f64>(resPtr + uiOff + 16, load<f64>(resPtr + uiOff + 16) - diss2);
      store<f64>(resPtr + uiOff + 24, load<f64>(resPtr + uiOff + 24) - diss3);
      store<f64>(resPtr + ujOff, load<f64>(resPtr + ujOff) + diss0);
      store<f64>(resPtr + ujOff + 8, load<f64>(resPtr + ujOff + 8) + diss1);
      store<f64>(resPtr + ujOff + 16, load<f64>(resPtr + ujOff + 16) + diss2);
      store<f64>(resPtr + ujOff + 24, load<f64>(resPtr + ujOff + 24) + diss3);
    }

    heap.free(degPtr);
    heap.free(lPtr);
    heap.free(pNumPtr);
    heap.free(pDenPtr);
    heap.free(swPtr);
    heap.free(eLamPtr);
  }

  heap.free(uxPtr);
  heap.free(uyPtr);
  heap.free(pPtr);
  heap.free(cPtr);
  if (ownLam) heap.free(effLamPtr);
}

/**
 * Explicit Runge-Kutta stage update:
 * `uOut[4*i + k] = u0[4*i + k] - alpha * (dt_i / vol_i) * res[4*i + k]`.
 * `volPtr` and `dtPtr` may be `0` (defaults to `1.0` and `cflScalar` respectively).
 */
export function euler2d_rkStageUpdate(
  u0Ptr: usize,
  uOutPtr: usize,
  resPtr: usize,
  volPtr: usize,
  dtPtr: usize,
  nNodes: i32,
  alpha: f64,
  cflScalar: f64,
): void {
  if (nNodes <= 0) return;

  for (let i: i32 = 0; i < nNodes; i++) {
    const iOff = <usize>i << 3;
    const dt = dtPtr != 0 ? load<f64>(dtPtr + iOff) : cflScalar;
    const rawVol = volPtr != 0 ? load<f64>(volPtr + iOff) : 1.0;
    const vol = rawVol > 1e-18 ? rawVol : 1e-18;
    const scale = (alpha * dt) / vol;

    const base = (<usize>i * 4) << 3;
    const r0Old = load<f64>(u0Ptr + base);
    const r1Old = load<f64>(u0Ptr + base + 8);
    const r2Old = load<f64>(u0Ptr + base + 16);
    const r3Old = load<f64>(u0Ptr + base + 24);

    const r0New = r0Old - scale * load<f64>(resPtr + base);
    const r1New = r1Old - scale * load<f64>(resPtr + base + 8);
    const r2New = r2Old - scale * load<f64>(resPtr + base + 16);
    const r3New = r3Old - scale * load<f64>(resPtr + base + 24);

    store<f64>(uOutPtr + base, isFinite(r0New) ? (r0New > 1e-6 ? r0New : 1e-6) : r0Old);
    store<f64>(uOutPtr + base + 8, isFinite(r1New) ? r1New : r1Old);
    store<f64>(uOutPtr + base + 16, isFinite(r2New) ? r2New : r2Old);
    store<f64>(uOutPtr + base + 24, isFinite(r3New) ? (r3New > 1e-6 ? r3New : 1e-6) : r3Old);
  }
}

// ============================================================================
// 2. Universal Line Model (ULM) Recursive Convolution & Delay Ring Buffer
// ============================================================================

@inline
function readRingDelayed(bufPtr: usize, ptr: i32, bufLen: i32, delaySteps: i32, frac: f64): f64 {
  const stepBack = delaySteps > 1 ? delaySteps - 1 : 0;
  let idx0 = ptr - stepBack;
  while (idx0 < 0) idx0 += bufLen;
  idx0 = idx0 % bufLen;
  let idx1 = idx0 - 1;
  if (idx1 < 0) idx1 += bufLen;
  const v0 = load<f64>(bufPtr + (<usize>idx0 << 3));
  const v1 = load<f64>(bufPtr + (<usize>idx1 << 3));
  return v0 + frac * (v1 - v0);
}

/**
 * Executes one ULM recursive-convolution + fractional-delay ring-buffer step for an
 * `nCond`-conductor transmission line (`universal-line-model.ts` semantics).
 *
 * Updates `ringKPtr`, `ringMPtr`, `statesYkPtr`, `statesYmPtr`, `statesHkPtr`,
 * `statesHmPtr`, `iHistKPtr`, `iHistMPtr` in place and returns `(ptr + 1) % bufLen`.
 */
export function ulm_stepRecursiveConv(
  nCond: i32,
  vkPtr: usize,
  vmPtr: usize,
  gEqPtr: usize,
  iHistKPtr: usize,
  iHistMPtr: usize,
  ringKPtr: usize,
  ringMPtr: usize,
  bufLen: i32,
  ptr: i32,
  nYPoles: i32,
  yAlphaPtr: usize,
  yBetaPtr: usize,
  yResPtr: usize,
  statesYkPtr: usize,
  statesYmPtr: usize,
  nGroups: i32,
  grpDelayStepsPtr: usize,
  grpFracDelayPtr: usize,
  grpNumPolesPtr: usize,
  grpD0Ptr: usize,
  hAlphaPtr: usize,
  hBetaPtr: usize,
  hResPtr: usize,
  statesHkPtr: usize,
  statesHmPtr: usize,
): i32 {
  if (nCond <= 0 || bufLen <= 0) return ptr;

  const nBytes = <usize>nCond << 3;
  const nextKPtr = heap.alloc(nBytes);
  const nextMPtr = heap.alloc(nBytes);
  const bMDelPtr = heap.alloc(nBytes);
  const bKDelPtr = heap.alloc(nBytes);

  memory.fill(nextKPtr, 0, nBytes);
  memory.fill(nextMPtr, 0, nBytes);

  // 1. Forward waves B_k = 2*G_eq*V_k + iHistK, B_m = 2*G_eq*V_m + iHistM -> ring buffer
  for (let r: i32 = 0; r < nCond; r++) {
    let gvK: f64 = 0.0;
    let gvM: f64 = 0.0;
    const gRowOff = <usize>r * <usize>nCond;
    for (let c: i32 = 0; c < nCond; c++) {
      const g = load<f64>(gEqPtr + ((gRowOff + <usize>c) << 3));
      const cOff = <usize>c << 3;
      gvK += g * load<f64>(vkPtr + cOff);
      gvM += g * load<f64>(vmPtr + cOff);
    }
    const rOff = <usize>r << 3;
    const ringIdxOff = (<usize>r * <usize>bufLen + <usize>ptr) << 3;
    store<f64>(ringKPtr + ringIdxOff, 2.0 * gvK + load<f64>(iHistKPtr + rOff));
    store<f64>(ringMPtr + ringIdxOff, 2.0 * gvM + load<f64>(iHistMPtr + rOff));
  }

  // 2. Local Y_c(s) recursive convolution
  const nn = <usize>nCond * <usize>nCond;
  for (let p: i32 = 0; p < nYPoles; p++) {
    const pOff = <usize>p << 3;
    const alpha = load<f64>(yAlphaPtr + pOff);
    const beta = load<f64>(yBetaPtr + pOff);
    const sBase = (<usize>p * <usize>nCond) << 3;
    const resBase = (<usize>p * nn) << 3;

    for (let i: i32 = 0; i < nCond; i++) {
      const iOff = <usize>i << 3;
      const skOff = sBase + iOff;
      store<f64>(statesYkPtr + skOff, alpha * load<f64>(statesYkPtr + skOff) + beta * load<f64>(vkPtr + iOff));
      store<f64>(statesYmPtr + skOff, alpha * load<f64>(statesYmPtr + skOff) + beta * load<f64>(vmPtr + iOff));
    }

    for (let r: i32 = 0; r < nCond; r++) {
      let ak: f64 = 0.0;
      let am: f64 = 0.0;
      const rRow = resBase + ((<usize>r * <usize>nCond) << 3);
      for (let c: i32 = 0; c < nCond; c++) {
        const cOff = <usize>c << 3;
        const rc = load<f64>(yResPtr + rRow + cOff);
        ak += rc * load<f64>(statesYkPtr + sBase + cOff);
        am += rc * load<f64>(statesYmPtr + sBase + cOff);
      }
      const rOff = <usize>r << 3;
      store<f64>(nextKPtr + rOff, load<f64>(nextKPtr + rOff) + ak);
      store<f64>(nextMPtr + rOff, load<f64>(nextMPtr + rOff) + am);
    }
  }

  // 3. Multi-delay group propagation H_g(s) recursive convolution
  let hPoleCursor: i32 = 0;
  for (let g: i32 = 0; g < nGroups; g++) {
    const gI32Off = <usize>g << 2;
    const delaySteps = load<i32>(grpDelayStepsPtr + gI32Off);
    const fracDelay = load<f64>(grpFracDelayPtr + (<usize>g << 3));
    const numPoles = load<i32>(grpNumPolesPtr + gI32Off);

    for (let i: i32 = 0; i < nCond; i++) {
      const chanOff = (<usize>i * <usize>bufLen) << 3;
      const iOff = <usize>i << 3;
      store<f64>(bMDelPtr + iOff, readRingDelayed(ringMPtr + chanOff, ptr, bufLen, delaySteps, fracDelay));
      store<f64>(bKDelPtr + iOff, readRingDelayed(ringKPtr + chanOff, ptr, bufLen, delaySteps, fracDelay));
    }

    if (grpD0Ptr != 0) {
      const d0Base = (<usize>g * nn) << 3;
      for (let r: i32 = 0; r < nCond; r++) {
        let dK: f64 = 0.0;
        let dM: f64 = 0.0;
        const d0Row = d0Base + ((<usize>r * <usize>nCond) << 3);
        for (let c: i32 = 0; c < nCond; c++) {
          const cOff = <usize>c << 3;
          const dVal = load<f64>(grpD0Ptr + d0Row + cOff);
          dK += dVal * load<f64>(bMDelPtr + cOff);
          dM += dVal * load<f64>(bKDelPtr + cOff);
        }
        const rOff = <usize>r << 3;
        store<f64>(nextKPtr + rOff, load<f64>(nextKPtr + rOff) - dK);
        store<f64>(nextMPtr + rOff, load<f64>(nextMPtr + rOff) - dM);
      }
    }

    for (let p: i32 = 0; p < numPoles; p++) {
      const gp = hPoleCursor + p;
      const gpOff = <usize>gp << 3;
      const alpha = load<f64>(hAlphaPtr + gpOff);
      const beta = load<f64>(hBetaPtr + gpOff);
      const sBase = (<usize>gp * <usize>nCond) << 3;
      const resBase = (<usize>gp * nn) << 3;

      for (let i: i32 = 0; i < nCond; i++) {
        const iOff = <usize>i << 3;
        const skOff = sBase + iOff;
        store<f64>(statesHkPtr + skOff, alpha * load<f64>(statesHkPtr + skOff) + beta * load<f64>(bMDelPtr + iOff));
        store<f64>(statesHmPtr + skOff, alpha * load<f64>(statesHmPtr + skOff) + beta * load<f64>(bKDelPtr + iOff));
      }

      for (let r: i32 = 0; r < nCond; r++) {
        let hk: f64 = 0.0;
        let hm: f64 = 0.0;
        const rRow = resBase + ((<usize>r * <usize>nCond) << 3);
        for (let c: i32 = 0; c < nCond; c++) {
          const cOff = <usize>c << 3;
          const rc = load<f64>(hResPtr + rRow + cOff);
          hk += rc * load<f64>(statesHkPtr + sBase + cOff);
          hm += rc * load<f64>(statesHmPtr + sBase + cOff);
        }
        const rOff = <usize>r << 3;
        store<f64>(nextKPtr + rOff, load<f64>(nextKPtr + rOff) - hk);
        store<f64>(nextMPtr + rOff, load<f64>(nextMPtr + rOff) - hm);
      }
    }
    hPoleCursor += numPoles;
  }

  memory.copy(iHistKPtr, nextKPtr, nBytes);
  memory.copy(iHistMPtr, nextMPtr, nBytes);

  heap.free(nextKPtr);
  heap.free(nextMPtr);
  heap.free(bMDelPtr);
  heap.free(bKDelPtr);

  return (ptr + 1) % bufLen;
}

// ============================================================================
// 3. SWMM Dynamic Wave Conduit Momentum & Nodal Continuity Step
// ============================================================================

@inline
function computePreissmannArea(D: f64, depth: f64, waveSpeed: f64): f64 {
  const gStd: f64 = 9.80665;
  const aFull = (Math.PI * D * D) / 4.0;
  const cs = waveSpeed > 5.0 ? waveSpeed : 5.0;
  const rawSlot = (gStd * aFull) / (cs * cs);
  const tSlot = rawSlot > 1e-4 * D ? rawSlot : 1e-4 * D;
  if (depth <= 0.0) return 0.0;
  if (depth >= D) return aFull + tSlot * (depth - D);
  const theta = 2.0 * Math.acos(1.0 - 2.0 * (depth / D));
  return ((D * D) / 8.0) * (theta - Math.sin(theta));
}

/**
 * Executes `nSub` sub-steps of the SWMM 1D Saint-Venant dynamic wave conduit momentum
 * and Preissmann-slot nodal continuity update (`hydraulic-solver.ts` semantics).
 */
export function swmm_conduitMomentumStep(
  nConduits: i32,
  nJunctions: i32,
  totalNodes: i32,
  cInletPtr: usize,
  cOutletPtr: usize,
  cDiamPtr: usize,
  cRoughnessPtr: usize,
  cLengthPtr: usize,
  cFlowsPtr: usize,
  cVelsPtr: usize,
  cDepthsPtr: usize,
  cSurchargedPtr: usize,
  cPeakFlowsPtr: usize,
  elevationsPtr: usize,
  pondAreasPtr: usize,
  minDepthsPtr: usize,
  depthsPtr: usize,
  headsPtr: usize,
  nodeRunoffInflowPtr: usize,
  dtSub: f64,
  g: f64,
  kManning: f64,
  waveSpeed: f64,
  nSub: i32,
): void {
  if (totalNodes <= 0 || nSub <= 0) return;

  const gStd: f64 = 9.80665;
  const cs = waveSpeed > 5.0 ? waveSpeed : 5.0;
  const kM2 = kManning * kManning;

  const nodeBytes = <usize>totalNodes << 3;
  const juncBytes = nJunctions > 0 ? (<usize>nJunctions << 3) : 8;
  const condBytes = nConduits > 0 ? (<usize>nConduits << 3) : 8;

  const cAreasPtr = heap.alloc(condBytes);
  const nodeNetQPtr = heap.alloc(nodeBytes);
  const nodeSurfAreaPtr = heap.alloc(nodeBytes);
  const nodeInSumPtr = heap.alloc(juncBytes);
  const nodeOutSumPtr = heap.alloc(juncBytes);
  const nodeOutScalePtr = heap.alloc(juncBytes);

  for (let sub: i32 = 0; sub < nSub; sub++) {
    memory.fill(nodeNetQPtr, 0, nodeBytes);
    memory.fill(nodeSurfAreaPtr, 0, nodeBytes);
    if (nJunctions > 0) {
      memory.fill(nodeInSumPtr, 0, juncBytes);
      memory.fill(nodeOutSumPtr, 0, juncBytes);
    }

    for (let i: i32 = 0; i < nJunctions; i++) {
      const iOff = <usize>i << 3;
      const qRunoff = nodeRunoffInflowPtr != 0 ? load<f64>(nodeRunoffInflowPtr + iOff) : 0.0;
      store<f64>(nodeNetQPtr + iOff, qRunoff);
      store<f64>(nodeSurfAreaPtr + iOff, load<f64>(pondAreasPtr + iOff));
      store<f64>(nodeInSumPtr + iOff, qRunoff);
    }

    for (let c: i32 = 0; c < nConduits; c++) {
      const cI32Off = <usize>c << 2;
      const cOff = <usize>c << 3;
      const inIdx = load<i32>(cInletPtr + cI32Off);
      const outIdx = load<i32>(cOutletPtr + cI32Off);
      const D = load<f64>(cDiamPtr + cOff);
      const n = load<f64>(cRoughnessPtr + cOff);
      const L = load<f64>(cLengthPtr + cOff);

      const inOff = <usize>inIdx << 3;
      const outOff = <usize>outIdx << 3;
      const dInRaw = load<f64>(depthsPtr + inOff);
      const dOutRaw = load<f64>(depthsPtr + outOff);
      const dIn = dInRaw > 0.05 * D ? dInRaw : 0.05 * D;
      const dOut = dOutRaw > 0.05 * D ? dOutRaw : 0.05 * D;
      const dMid = 0.5 * (dIn + dOut);

      const areaIn = computePreissmannArea(D, dIn, cs);
      const areaOut = computePreissmannArea(D, dOut, cs);

      // Midpoint Preissmann section
      const aFull = (Math.PI * D * D) / 4.0;
      const rawSlot = (gStd * aFull) / (cs * cs);
      const tSlot = rawSlot > 1e-4 * D ? rawSlot : 1e-4 * D;

      let midArea: f64 = 0.0;
      let midRh: f64 = 0.0;
      let midTopW: f64 = tSlot;
      let surcharged: bool = false;

      if (dMid >= D) {
        midArea = aFull + tSlot * (dMid - D);
        midRh = D / 4.0;
        midTopW = tSlot;
        surcharged = true;
      } else if (dMid > 0.0) {
        const theta = 2.0 * Math.acos(1.0 - 2.0 * (dMid / D));
        midArea = ((D * D) / 8.0) * (theta - Math.sin(theta));
        const wp = 0.5 * D * theta;
        midRh = wp > 0.0 ? midArea / wp : 0.0;
        const openTopW = D * Math.sin(theta * 0.5);
        midTopW = openTopW > tSlot ? openTopW : tSlot;
        surcharged = dMid >= 0.98 * D;
      }

      if (cSurchargedPtr != 0 && (surcharged || dIn >= D || dOut >= D)) {
        store<u8>(cSurchargedPtr + <usize>c, 1);
      }

      const A = midArea > 1e-4 ? midArea : 1e-4;
      store<f64>(cAreasPtr + cOff, A);
      const Rh = midRh > 1e-4 ? midRh : 1e-4;
      const qOld = load<f64>(cFlowsPtr + cOff);
      const vOld = qOld / A;

      const aIn = areaIn > 1e-3 ? areaIn : 1e-3;
      const aOut = areaOut > 1e-3 ? areaOut : 1e-3;
      const vIn = qOld / aIn;
      const vOut = qOld / aOut;
      const dConvDx =
        dIn > 0.15 * D && dOut > 0.15 * D
          ? clampF64(((vOut - vIn) / L) * qOld, -0.5 * g * A, 0.5 * g * A)
          : 0.0;

      const dH = load<f64>(headsPtr + inOff) - load<f64>(headsPtr + outOff);
      const pressureGradTerm = g * A * (dH / L);
      const absV = Math.abs(vOld);
      const effV = absV > 0.05 ? absV : 0.05;
      const fricDragCoeff = (g * n * n * effV) / (kM2 * Math.pow(Rh, 4.0 / 3.0));

      const qNew = (qOld + dtSub * (pressureGradTerm - dConvDx)) / (1.0 + dtSub * fricDragCoeff);
      store<f64>(cFlowsPtr + cOff, qNew);
      if (cDepthsPtr != 0) store<f64>(cDepthsPtr + cOff, dMid);

      const halfArea = 0.5 * midTopW * L;
      store<f64>(nodeSurfAreaPtr + inOff, load<f64>(nodeSurfAreaPtr + inOff) + halfArea);
      store<f64>(nodeSurfAreaPtr + outOff, load<f64>(nodeSurfAreaPtr + outOff) + halfArea);

      if (qNew >= 0.0) {
        if (inIdx < nJunctions) store<f64>(nodeOutSumPtr + inOff, load<f64>(nodeOutSumPtr + inOff) + qNew);
        if (outIdx < nJunctions) store<f64>(nodeInSumPtr + outOff, load<f64>(nodeInSumPtr + outOff) + qNew);
      } else {
        if (outIdx < nJunctions) store<f64>(nodeOutSumPtr + outOff, load<f64>(nodeOutSumPtr + outOff) - qNew);
        if (inIdx < nJunctions) store<f64>(nodeInSumPtr + inOff, load<f64>(nodeInSumPtr + inOff) - qNew);
      }
    }

    for (let j: i32 = 0; j < nJunctions; j++) {
      const jOff = <usize>j << 3;
      const rawSurf = load<f64>(nodeSurfAreaPtr + jOff);
      const aNode = rawSurf > 1.13 ? rawSurf : 1.13;
      const rawAvail = ((load<f64>(depthsPtr + jOff) - load<f64>(minDepthsPtr + jOff)) * aNode) / dtSub + load<f64>(nodeInSumPtr + jOff);
      const availRate = rawAvail > 0.0 ? rawAvail : 0.0;
      const outSum = load<f64>(nodeOutSumPtr + jOff);
      store<f64>(nodeOutScalePtr + jOff, outSum > availRate && outSum > 0.0 ? availRate / outSum : 1.0);
    }

    for (let c: i32 = 0; c < nConduits; c++) {
      const cI32Off = <usize>c << 2;
      const cOff = <usize>c << 3;
      const inIdx = load<i32>(cInletPtr + cI32Off);
      const outIdx = load<i32>(cOutletPtr + cI32Off);
      const inOff = <usize>inIdx << 3;
      const outOff = <usize>outIdx << 3;

      let qNew = load<f64>(cFlowsPtr + cOff);
      if (qNew >= 0.0 && inIdx < nJunctions) {
        qNew *= load<f64>(nodeOutScalePtr + inOff);
      } else if (qNew < 0.0 && outIdx < nJunctions) {
        qNew *= load<f64>(nodeOutScalePtr + outOff);
      }
      store<f64>(cFlowsPtr + cOff, qNew);
      if (cVelsPtr != 0) store<f64>(cVelsPtr + cOff, qNew / load<f64>(cAreasPtr + cOff));
      if (cPeakFlowsPtr != 0) {
        const absQ = Math.abs(qNew);
        if (absQ > load<f64>(cPeakFlowsPtr + cOff)) {
          store<f64>(cPeakFlowsPtr + cOff, absQ);
        }
      }
      store<f64>(nodeNetQPtr + inOff, load<f64>(nodeNetQPtr + inOff) - qNew);
      store<f64>(nodeNetQPtr + outOff, load<f64>(nodeNetQPtr + outOff) + qNew);
    }

    for (let j: i32 = 0; j < nJunctions; j++) {
      const jOff = <usize>j << 3;
      const rawSurf = load<f64>(nodeSurfAreaPtr + jOff);
      const aNode = rawSurf > 1.13 ? rawSurf : 1.13;
      const dH = (load<f64>(nodeNetQPtr + jOff) * dtSub) / aNode;
      const minD = load<f64>(minDepthsPtr + jOff);
      const rawD = load<f64>(depthsPtr + jOff) + dH;
      const newDepth = rawD > minD ? rawD : minD;
      store<f64>(depthsPtr + jOff, newDepth);
      store<f64>(headsPtr + jOff, load<f64>(elevationsPtr + jOff) + newDepth);
    }
  }

  heap.free(cAreasPtr);
  heap.free(nodeNetQPtr);
  heap.free(nodeSurfAreaPtr);
  heap.free(nodeInSumPtr);
  heap.free(nodeOutSumPtr);
  heap.free(nodeOutScalePtr);
}

// ============================================================================
// 4. Cubic Equation of State (PR78 / SRK) Kernels
// ============================================================================

/**
 * Classical van der Waals mixing rules with binary interaction parameters `kij`:
 * `aMix = sum_i sum_j x_i x_j sqrt(a_i a_j) (1 - k_ij)`
 * `bMix = sum_i x_i b_i` (via SIMD `dotF64Simd`).
 * Writes `[aMix, bMix]` to `outPtr`.
 */
export function eos_mixParameters(
  xPtr: usize,
  pureAPtr: usize,
  pureBPtr: usize,
  kijPtr: usize,
  n: i32,
  outPtr: usize,
): void {
  if (n <= 0) {
    store<f64>(outPtr, 1e-12);
    store<f64>(outPtr + 8, 1e-12);
    return;
  }

  const bMix = dotF64Simd(xPtr, pureBPtr, n);
  const sqrtAPtr = heap.alloc(<usize>n << 3);
  for (let i: i32 = 0; i < n; i++) {
    const iOff = <usize>i << 3;
    store<f64>(sqrtAPtr + iOff, Math.sqrt(load<f64>(pureAPtr + iOff)));
  }

  let aMix: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    const iOff = <usize>i << 3;
    const xi = load<f64>(xPtr + iOff);
    const sqrtAi = load<f64>(sqrtAPtr + iOff);
    const kRow = <usize>i * <usize>n;
    let sumJ: f64 = 0.0;
    for (let j: i32 = 0; j < n; j++) {
      const jOff = <usize>j << 3;
      const kij = load<f64>(kijPtr + ((kRow + <usize>j) << 3));
      sumJ += load<f64>(xPtr + jOff) * (sqrtAi * load<f64>(sqrtAPtr + jOff)) * (1.0 - kij);
    }
    aMix += xi * sumJ;
  }

  heap.free(sqrtAPtr);
  store<f64>(outPtr, aMix > 1e-12 ? aMix : 1e-12);
  store<f64>(outPtr + 8, bMix > 1e-12 ? bMix : 1e-12);
}

/**
 * Analytical Cardano / Viète trigonometric cubic EOS compressibility factor solver.
 * `isPr != 0` selects Peng-Robinson; `isPr == 0` selects SRK.
 * Writes `[zLiquid, zVapor]` to `outPtr`.
 */
export function eos_cubicZFactor(
  P: f64,
  T: f64,
  aMix: f64,
  bMix: f64,
  isPr: i32,
  outPtr: usize,
): void {
  const A = (aMix * P) / (R_GAS_EOS * R_GAS_EOS * T * T);
  const B = (bMix * P) / (R_GAS_EOS * T);

  let c2: f64;
  let c1: f64;
  let c0: f64;

  if (isPr != 0) {
    c2 = -(1.0 - B);
    c1 = A - 3.0 * B * B - 2.0 * B;
    c0 = -(A * B - B * B - B * B * B);
  } else {
    c2 = -1.0;
    c1 = A - B - B * B;
    c0 = -A * B;
  }

  const p = c1 - (c2 * c2) / 3.0;
  const q = (2.0 * c2 * c2 * c2) / 27.0 - (c2 * c1) / 3.0 + c0;
  const delta = (q * q) / 4.0 + (p * p * p) / 27.0;

  const bMin = B > 1e-4 ? B : 1e-4;
  let minZ: f64 = Infinity;
  let maxZ: f64 = -Infinity;

  if (delta > 1e-14) {
    const u = cbrtF64(-q / 2.0 + Math.sqrt(delta));
    const v = cbrtF64(-q / 2.0 - Math.sqrt(delta));
    const z = u + v - c2 / 3.0;
    if (z > bMin && isFinite(z)) {
      minZ = z;
      maxZ = z;
    }
  } else if (Math.abs(delta) <= 1e-14) {
    const u = cbrtF64(-q / 2.0);
    const z1 = 2.0 * u - c2 / 3.0;
    const z2 = -u - c2 / 3.0;
    if (z1 > bMin && isFinite(z1)) {
      if (z1 < minZ) minZ = z1;
      if (z1 > maxZ) maxZ = z1;
    }
    if (z2 > bMin && isFinite(z2)) {
      if (z2 < minZ) minZ = z2;
      if (z2 > maxZ) maxZ = z2;
    }
  } else {
    const arg = clampF64(-q / (2.0 * Math.sqrt(-Math.pow(p / 3.0, 3.0))), -1.0, 1.0);
    const phi = Math.acos(arg);
    const r = 2.0 * Math.sqrt(-p / 3.0);
    const z1 = r * Math.cos(phi / 3.0) - c2 / 3.0;
    const z2 = r * Math.cos((phi + 2.0 * Math.PI) / 3.0) - c2 / 3.0;
    const z3 = r * Math.cos((phi + 4.0 * Math.PI) / 3.0) - c2 / 3.0;
    if (z1 > bMin && isFinite(z1)) {
      if (z1 < minZ) minZ = z1;
      if (z1 > maxZ) maxZ = z1;
    }
    if (z2 > bMin && isFinite(z2)) {
      if (z2 < minZ) minZ = z2;
      if (z2 > maxZ) maxZ = z2;
    }
    if (z3 > bMin && isFinite(z3)) {
      if (z3 < minZ) minZ = z3;
      if (z3 > maxZ) maxZ = z3;
    }
  }

  if (minZ == Infinity) {
    const fallback = B + 0.01 > 0.8 ? B + 0.01 : 0.8;
    store<f64>(outPtr, fallback);
    store<f64>(outPtr + 8, fallback);
    return;
  }

  store<f64>(outPtr, minZ);
  store<f64>(outPtr + 8, maxZ);
}

/**
 * Solves the Rachford-Rice vapor-fraction equation via guarded Newton-Raphson.
 */
export function eos_rachfordRice(zPtr: usize, kPtr: usize, n: i32): f64 {
  if (n <= 0) return 0.0;

  let f0: f64 = 0.0;
  let f1: f64 = 0.0;
  let kMax: f64 = -Infinity;
  let kMin: f64 = Infinity;

  for (let i: i32 = 0; i < n; i++) {
    const off = <usize>i << 3;
    const ki = load<f64>(kPtr + off);
    const zi = load<f64>(zPtr + off);
    if (zi <= 0.0) continue;
    f0 += zi * (ki - 1.0);
    f1 += zi * (1.0 - 1.0 / (ki > 1e-12 ? ki : 1e-12));
    if (ki > kMax) kMax = ki;
    if (ki < kMin) kMin = ki;
  }

  if (f0 <= 0.0) return 0.0;
  if (f1 >= 0.0) return 1.0;

  let betaMin: f64 = kMax > 1.0 ? 1.0 / (1.0 - kMax) : 0.0;
  if (betaMin < 0.0) betaMin = 0.0;
  let betaMax: f64 = kMin < 1.0 ? 1.0 / (1.0 - kMin) : 1.0;
  if (betaMax > 1.0) betaMax = 1.0;

  let beta = 0.5 * (betaMin + betaMax);
  for (let iter: i32 = 0; iter < 50; iter++) {
    let f: f64 = 0.0;
    let df: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const off = <usize>i << 3;
      const km1 = load<f64>(kPtr + off) - 1.0;
      const denom = 1.0 + beta * km1;
      f += (load<f64>(zPtr + off) * km1) / denom;
      df -= (load<f64>(zPtr + off) * km1 * km1) / (denom * denom);
    }

    if (Math.abs(f) < 1e-12) break;
    if (f > 0.0) {
      if (beta > betaMin) betaMin = beta;
    } else {
      if (beta < betaMax) betaMax = beta;
    }

    const delta = f / (df != 0.0 ? df : -1e-6);
    let nextBeta = beta - delta;
    if (nextBeta <= betaMin || nextBeta >= betaMax) {
      nextBeta = 0.5 * (betaMin + betaMax);
    }
    if (Math.abs(nextBeta - beta) < 1e-9) {
      beta = nextBeta;
      break;
    }
    beta = nextBeta;
  }

  return clampF64(beta, 0.0, 1.0);
}

// ============================================================================
// 5. Chemical Kinetics & NASA-7 Thermochemistry Batch Kernels
// ============================================================================

/**
 * Evaluates modified Arrhenius rate constants `k_i(T) = A_i * T^{b_i} * exp(-Ea_i / (R * T))`
 * in batch for `nRxns` reactions (`Ea` in J/mol, `T` in K).
 */
export function kinetics_evalArrheniusBatch(
  aPtr: usize,
  bPtr: usize,
  eaPtr: usize,
  nRxns: i32,
  T: f64,
  outKPtr: usize,
): void {
  if (nRxns <= 0) return;
  const safeT = T > 1.0 ? T : 1.0;
  const invRT = 1.0 / (R_GAS_KINETICS * safeT);
  for (let i: i32 = 0; i < nRxns; i++) {
    const off = <usize>i << 3;
    const expArg = clampF64(-load<f64>(eaPtr + off) * invRT, -700.0, 700.0);
    store<f64>(
      outKPtr + off,
      load<f64>(aPtr + off) * Math.pow(safeT, load<f64>(bPtr + off)) * Math.exp(expArg),
    );
  }
}

/**
 * Evaluates falloff / Troe-broadened forward rate constants in batch (`kinetics-solver.ts` semantics):
 * `troeParamsPtr` stores 4 `f64` per reaction `[A, T3, T1, T2]` (set `T2 = 0` when unused).
 * `hasTroePtr` (`u8[nRxns]`): non-zero applies Troe broadening factor `F(T, Pr)`, zero uses Lindemann (`F = 1`).
 */
export function kinetics_evalFalloffTroeBatch(
  kInfPtr: usize,
  aLowPtr: usize,
  bLowPtr: usize,
  eaLowPtr: usize,
  troeParamsPtr: usize,
  mEffPtr: usize,
  hasTroePtr: usize,
  nRxns: i32,
  T: f64,
  outKfPtr: usize,
): void {
  if (nRxns <= 0) return;
  const safeT = T > 1.0 ? T : 1.0;
  const invRT = 1.0 / (R_GAS_KINETICS * safeT);
  const ln10 = Math.LN10;

  for (let i: i32 = 0; i < nRxns; i++) {
    const off = <usize>i << 3;
    const kInf = load<f64>(kInfPtr + off);
    const expArg = clampF64(-load<f64>(eaLowPtr + off) * invRT, -700.0, 700.0);
    const k0 = load<f64>(aLowPtr + off) * Math.pow(safeT, load<f64>(bLowPtr + off)) * Math.exp(expArg);
    const mEff = load<f64>(mEffPtr + off);
    const Pr = kInf > 0.0 ? (k0 * mEff) / kInf : 0.0;

    let fBroad: f64 = 1.0;
    if (hasTroePtr != 0 && load<u8>(hasTroePtr + <usize>i) != 0 && Pr > 0.0) {
      const tBase = (<usize>i * 4) << 3;
      const tA = load<f64>(troeParamsPtr + tBase);
      const t3 = load<f64>(troeParamsPtr + tBase + 8);
      const t1 = load<f64>(troeParamsPtr + tBase + 16);
      const t2 = load<f64>(troeParamsPtr + tBase + 24);

      const term1 = t3 != 0.0 ? (1.0 - tA) * Math.exp(-safeT / t3) : 1.0 - tA;
      const term2 = t1 != 0.0 ? tA * Math.exp(-safeT / t1) : tA;
      const term3 = t2 != 0.0 ? Math.exp(-t2 / safeT) : 0.0;
      const rawFcent = term1 + term2 + term3;
      const Fcent = rawFcent > 1e-30 ? rawFcent : 1e-30;
      const logFcent = Math.log(Fcent) / ln10;
      const logPr = Math.log(Pr > 1e-30 ? Pr : 1e-30) / ln10;

      const c = -0.4 - 0.67 * logFcent;
      const n = 0.75 - 1.27 * logFcent;
      const num = logPr + c;
      const den = n - 0.14 * num;
      if (Math.abs(den) < 1e-12) {
        fBroad = Fcent;
      } else {
        const ratio = num / den;
        fBroad = Math.pow(10.0, logFcent / (1.0 + ratio * ratio));
      }
    }

    store<f64>(outKfPtr + off, kInf * (Pr / (1.0 + Pr)) * fBroad);
  }
}

/**
 * Evaluates NASA-7 thermochemical properties (`cp [J/(mol*K)]`, `h [J/mol]`, `s [J/(mol*K)]`, `g [J/mol]`)
 * in batch for `nSpecies` species at temperature `T` [K].
 *
 * When `tMidPtr != 0`, `coeffsPtr` holds `14` doubles per species (`[low0..6, high0..6]`);
 * when `tMidPtr == 0`, `coeffsPtr` holds `7` doubles per species (`[a0..6]`).
 */
export function kinetics_evalNasa7Batch(
  coeffsPtr: usize,
  tMidPtr: usize,
  nSpecies: i32,
  T: f64,
  outCpPtr: usize,
  outHPtr: usize,
  outSPtr: usize,
  outGPtr: usize,
): void {
  if (nSpecies <= 0) return;
  const safeT = T > 1.0 ? T : 1.0;
  const T2 = safeT * safeT;
  const T3 = T2 * safeT;
  const T4 = T3 * safeT;
  const lnT = Math.log(safeT);
  const RT = R_GAS_KINETICS * safeT;

  for (let i: i32 = 0; i < nSpecies; i++) {
    const iOff = <usize>i << 3;
    let cBase: usize;
    if (tMidPtr != 0) {
      const tMid = load<f64>(tMidPtr + iOff);
      cBase = coeffsPtr + ((<usize>i * 14 + (safeT <= tMid ? 0 : 7)) << 3);
    } else {
      cBase = coeffsPtr + ((<usize>i * 7) << 3);
    }

    const a0 = load<f64>(cBase);
    const a1 = load<f64>(cBase + 8);
    const a2 = load<f64>(cBase + 16);
    const a3 = load<f64>(cBase + 24);
    const a4 = load<f64>(cBase + 32);
    const a5 = load<f64>(cBase + 40);
    const a6 = load<f64>(cBase + 48);

    const cpOverR = a0 + a1 * safeT + a2 * T2 + a3 * T3 + a4 * T4;
    const hOverRT = a0 + 0.5 * a1 * safeT + (a2 / 3.0) * T2 + 0.25 * a3 * T3 + 0.2 * a4 * T4 + a5 / safeT;
    const sOverR = a0 * lnT + a1 * safeT + 0.5 * a2 * T2 + (a3 / 3.0) * T3 + 0.25 * a4 * T4 + a6;

    const cp = cpOverR * R_GAS_KINETICS;
    const h = hOverRT * RT;
    const s = sOverR * R_GAS_KINETICS;
    const g = h - safeT * s;

    if (outCpPtr != 0) store<f64>(outCpPtr + iOff, cp);
    if (outHPtr != 0) store<f64>(outHPtr + iOff, h);
    if (outSPtr != 0) store<f64>(outSPtr + iOff, s);
    if (outGPtr != 0) store<f64>(outGPtr + iOff, g);
  }
}
