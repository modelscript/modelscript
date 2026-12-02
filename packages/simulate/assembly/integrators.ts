// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Standalone Numerical Integrator Kernels:
 * - Gillespie Direct Method SSA (mass-action reaction networks, Xoshiro256++ PRNG)
 * - Poisson Tau-Leaping SSA
 * - Radau IIA (3-stage / 5-stage) coupled linear stage system assembly & LU solve
 * - QSS1 quantized event-driven linear ODE integrator
 */

import { solveDenseLinearInPlace } from "../../wasm-core/assembly/linalg/dense";
import { xorshiftSeedBuf, xorshiftUniform, xorshiftSamplePoisson } from "../../wasm-core/assembly/math/rng";

// ─────────────────────────────────────────────────────────────────────────────
// Xoshiro256++ PRNG (zero-allocation linear-memory state)
// ─────────────────────────────────────────────────────────────────────────────

const _ssaRngBuf: usize = memory.data(32);

export function ssa_seed(seed: u64): void {
  xorshiftSeedBuf(_ssaRngBuf, seed, 4);
}

@inline
function nextUniform(): f64 {
  return xorshiftUniform(_ssaRngBuf);
}

@inline
function samplePoisson(lambda: f64): i32 {
  return xorshiftSamplePoisson(_ssaRngBuf, lambda);
}

@inline
function massActionPropensity(
  rate: f64,
  reactStart: i32,
  reactEnd: i32,
  reactSpeciesPtr: usize,
  reactOrderPtr: usize,
  statePtr: usize,
): f64 {
  let a = rate;
  for (let k = reactStart; k < reactEnd; k++) {
    const sp = load<i32>(reactSpeciesPtr + (<usize>k << 2));
    const ord = load<i32>(reactOrderPtr + (<usize>k << 2));
    const count = load<f64>(statePtr + (<usize>sp << 3));
    if (ord == 1) {
      if (count < 1.0) return 0.0;
      a *= count;
    } else if (ord == 2) {
      if (count < 2.0) return 0.0;
      a *= 0.5 * count * (count - 1.0);
    } else if (ord > 2) {
      if (count < <f64>ord) return 0.0;
      let comb: f64 = 1.0;
      for (let m: i32 = 0; m < ord; m++) {
        comb = (comb * (count - <f64>m)) / <f64>(m + 1);
      }
      a *= comb;
    }
  }
  return a;
}

/**
 * Gillespie Direct Method SSA for mass-action reaction networks.
 * Records snapshots onto uniform time grid [t0, tEnd] of length `numOutputs`.
 * Returns total reactions fired.
 */
export function ssa_gillespieTrajectory(
  nSpecies: i32,
  nReactions: i32,
  initStatePtr: usize,
  ratesPtr: usize,
  reactRowPtr: usize,
  reactSpeciesPtr: usize,
  reactOrderPtr: usize,
  stoichRowPtr: usize,
  stoichSpeciesPtr: usize,
  stoichDeltaPtr: usize,
  t0: f64,
  tEnd: f64,
  numOutputs: i32,
  maxSteps: i32,
  seed: u64,
  outTimesPtr: usize,
  outStatesPtr: usize,
): i32 {
  if (nSpecies <= 0 || numOutputs <= 0) return 0;
  ssa_seed(seed);

  const statePtr = heap.alloc(<usize>nSpecies << 3);
  const propPtr = heap.alloc(<usize>(nReactions > 0 ? nReactions : 1) << 3);
  memory.copy(statePtr, initStatePtr, <usize>nSpecies << 3);

  const dtOut = numOutputs > 1 ? (tEnd - t0) / <f64>(numOutputs - 1) : 0.0;
  for (let i: i32 = 0; i < numOutputs; i++) {
    store<f64>(outTimesPtr + (<usize>i << 3), t0 + <f64>i * dtOut);
  }
  // Snapshot 0
  memory.copy(outStatesPtr, statePtr, <usize>nSpecies << 3);

  let nextOutIdx: i32 = 1;
  let t = t0;
  let steps: i32 = 0;

  while (t < tEnd && steps < maxSteps) {
    let a0: f64 = 0.0;
    for (let r: i32 = 0; r < nReactions; r++) {
      const rate = load<f64>(ratesPtr + (<usize>r << 3));
      const rStart = load<i32>(reactRowPtr + (<usize>r << 2));
      const rEnd = load<i32>(reactRowPtr + (<usize>(r + 1) << 2));
      const a = massActionPropensity(rate, rStart, rEnd, reactSpeciesPtr, reactOrderPtr, statePtr);
      store<f64>(propPtr + (<usize>r << 3), a);
      a0 += a;
    }

    if (a0 <= 1e-30) break;

    let u1 = nextUniform();
    if (u1 < 1e-15) u1 = 1e-15;
    const tau = -Math.log(u1) / a0;
    const tNext = t + tau;

    while (nextOutIdx < numOutputs && load<f64>(outTimesPtr + (<usize>nextOutIdx << 3)) < tNext) {
      memory.copy(
        outStatesPtr + (<usize>(nextOutIdx * nSpecies) << 3),
        statePtr,
        <usize>nSpecies << 3,
      );
      nextOutIdx++;
    }

    if (tNext > tEnd) break;
    t = tNext;

    // Select reaction channel
    const target = nextUniform() * a0;
    let accum: f64 = 0.0;
    let chosen: i32 = nReactions - 1;
    for (let r: i32 = 0; r < nReactions; r++) {
      accum += load<f64>(propPtr + (<usize>r << 3));
      if (accum >= target) {
        chosen = r;
        break;
      }
    }

    // Apply stoichiometry update
    const sStart = load<i32>(stoichRowPtr + (<usize>chosen << 2));
    const sEnd = load<i32>(stoichRowPtr + (<usize>(chosen + 1) << 2));
    for (let k = sStart; k < sEnd; k++) {
      const sp = load<i32>(stoichSpeciesPtr + (<usize>k << 2));
      const delta = load<f64>(stoichDeltaPtr + (<usize>k << 3));
      const off = statePtr + (<usize>sp << 3);
      let nv = load<f64>(off) + delta;
      if (nv < 0.0) nv = 0.0;
      store<f64>(off, nv);
    }

    steps++;
  }

  // Fill remaining output snapshots
  while (nextOutIdx < numOutputs) {
    memory.copy(
      outStatesPtr + (<usize>(nextOutIdx * nSpecies) << 3),
      statePtr,
      <usize>nSpecies << 3,
    );
    nextOutIdx++;
  }

  heap.free(statePtr);
  heap.free(propPtr);
  return steps;
}

/**
 * Fixed-step Poisson Tau-Leaping trajectory in WASM linear memory.
 * Returns total leaps executed.
 */
export function ssa_tauLeapTrajectory(
  nSpecies: i32,
  nReactions: i32,
  initStatePtr: usize,
  ratesPtr: usize,
  reactRowPtr: usize,
  reactSpeciesPtr: usize,
  reactOrderPtr: usize,
  stoichRowPtr: usize,
  stoichSpeciesPtr: usize,
  stoichDeltaPtr: usize,
  t0: f64,
  tEnd: f64,
  tau: f64,
  numOutputs: i32,
  seed: u64,
  outTimesPtr: usize,
  outStatesPtr: usize,
): i32 {
  if (nSpecies <= 0 || numOutputs <= 0 || tau <= 0.0) return 0;
  ssa_seed(seed);

  const statePtr = heap.alloc(<usize>nSpecies << 3);
  memory.copy(statePtr, initStatePtr, <usize>nSpecies << 3);

  const dtOut = numOutputs > 1 ? (tEnd - t0) / <f64>(numOutputs - 1) : 0.0;
  for (let i: i32 = 0; i < numOutputs; i++) {
    store<f64>(outTimesPtr + (<usize>i << 3), t0 + <f64>i * dtOut);
  }
  memory.copy(outStatesPtr, statePtr, <usize>nSpecies << 3);

  let nextOutIdx: i32 = 1;
  let t = t0;
  let leaps: i32 = 0;

  while (t < tEnd - 1e-15) {
    const dt = t + tau > tEnd ? tEnd - t : tau;
    for (let r: i32 = 0; r < nReactions; r++) {
      const rate = load<f64>(ratesPtr + (<usize>r << 3));
      const rStart = load<i32>(reactRowPtr + (<usize>r << 2));
      const rEnd = load<i32>(reactRowPtr + (<usize>(r + 1) << 2));
      const a = massActionPropensity(rate, rStart, rEnd, reactSpeciesPtr, reactOrderPtr, statePtr);
      const firings = samplePoisson(a * dt);
      if (firings > 0) {
        const sStart = load<i32>(stoichRowPtr + (<usize>r << 2));
        const sEnd = load<i32>(stoichRowPtr + (<usize>(r + 1) << 2));
        for (let k = sStart; k < sEnd; k++) {
          const sp = load<i32>(stoichSpeciesPtr + (<usize>k << 2));
          const delta = load<f64>(stoichDeltaPtr + (<usize>k << 3));
          const off = statePtr + (<usize>sp << 3);
          let nv = load<f64>(off) + delta * <f64>firings;
          if (nv < 0.0) nv = 0.0;
          store<f64>(off, nv);
        }
      }
    }
    t += dt;
    leaps++;

    while (nextOutIdx < numOutputs && load<f64>(outTimesPtr + (<usize>nextOutIdx << 3)) <= t + 1e-12) {
      memory.copy(
        outStatesPtr + (<usize>(nextOutIdx * nSpecies) << 3),
        statePtr,
        <usize>nSpecies << 3,
      );
      nextOutIdx++;
    }
  }

  while (nextOutIdx < numOutputs) {
    memory.copy(
      outStatesPtr + (<usize>(nextOutIdx * nSpecies) << 3),
      statePtr,
      <usize>nSpecies << 3,
    );
    nextOutIdx++;
  }

  heap.free(statePtr);
  return leaps;
}

/**
 * Radau IIA coupled stage system assembly & LU solve:
 * Assembles W = (I_s ⊗ M) - h * (A_butcher ⊗ J) of dimension (s*n) x (s*n),
 * then solves W * deltaZ = rhs using partial-pivoting LU.
 * If massPtr == 0, uses M = I_n.
 * Returns 1 on success, 0 if singular.
 */
export function radau_assembleAndSolveStage(
  s: i32,
  n: i32,
  h: f64,
  butcherAPtr: usize,
  jacPtr: usize,
  massPtr: usize,
  rhsPtr: usize,
  outDeltaZPtr: usize,
): i32 {
  const sn = s * n;
  if (sn <= 0) return 0;

  const wPtr = heap.alloc(<usize>(sn * sn) << 3);
  const bPtr = heap.alloc(<usize>sn << 3);
  memory.copy(bPtr, rhsPtr, <usize>sn << 3);

  for (let si: i32 = 0; si < s; si++) {
    for (let sj: i32 = 0; sj < s; sj++) {
      const aij = load<f64>(butcherAPtr + (<usize>(si * s + sj) << 3));
      const hAij = h * aij;
      for (let i: i32 = 0; i < n; i++) {
        const row = si * n + i;
        for (let j: i32 = 0; j < n; j++) {
          const col = sj * n + j;
          let val: f64 = -hAij * load<f64>(jacPtr + (<usize>(i * n + j) << 3));
          if (si == sj) {
            if (massPtr != 0) {
              val += load<f64>(massPtr + (<usize>(i * n + j) << 3));
            } else if (i == j) {
              val += 1.0;
            }
          }
          store<f64>(wPtr + (<usize>(row * sn + col) << 3), val);
        }
      }
    }
  }

  const ok = solveDenseLinearInPlace(wPtr, bPtr, sn, outDeltaZPtr);
  heap.free(wPtr);
  heap.free(bPtr);
  return ok ? 1 : 0;
}
