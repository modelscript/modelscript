// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — WebGPU WGSL Compute Shaders for Batched Biochemical & QSP Ensembles.
 *
 * Implements:
 *   1. `BIOCHEM_BATCHED_SSA_WGSL` — Parallel tau-leaping stochastic simulation ensemble with PCG32 PRNG
 *   2. `BIOCHEM_BATCHED_VP_PK_WGSL` — Parallel 2-compartment + E_max PK/PD virtual-patient RK4 ODE integrator
 *   3. `runBatchedBioChemCompute` — Unified dispatcher via `compute-backend.ts` with deterministic CPU fallback
 */

import { detectBestComputeBackend, type BackendKind, type PersistentComputeBuffer } from "../compute-backend.js";

export const BIOCHEM_BATCHED_SSA_WGSL = /* wgsl */ `
struct SsaBatchParams {
  nTrajectories: u32,
  nSpecies: u32,
  nReactions: u32,
  nSteps: u32,
  dt: f32,
  seed: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: SsaBatchParams;
@group(0) @binding(1) var<storage, read> initialCounts: array<f32>;
@group(0) @binding(2) var<storage, read> rates: array<f32>;
@group(0) @binding(3) var<storage, read> stoich: array<f32>;
@group(0) @binding(4) var<storage, read> reactantIdx: array<u32>;
@group(0) @binding(5) var<storage, read_write> finalCounts: array<f32>;

fn pcg32(state: ptr<function, u32>) -> u32 {
  let oldstate = *state;
  *state = oldstate * 747796405u + 2891336453u;
  let word = ((oldstate >> ((oldstate >> 28u) + 4u)) ^ oldstate) * 277803737u;
  return (word >> 22u) ^ word;
}

fn pcg32_uniform(state: ptr<function, u32>) -> f32 {
  return max(1e-7, f32(pcg32(state) >> 8u) * (1.0 / 16777216.0));
}

fn sample_poisson(state: ptr<function, u32>, lambda: f32) -> f32 {
  if (lambda <= 0.0) { return 0.0; }
  if (lambda < 30.0) {
    let L = exp(-lambda);
    var k: u32 = 0u;
    var p: f32 = 1.0;
    loop {
      k = k + 1u;
      p = p * pcg32_uniform(state);
      if (p <= L || k >= 256u) { break; }
    }
    return f32(k - 1u);
  }
  let u1 = pcg32_uniform(state);
  let u2 = pcg32_uniform(state);
  let z = sqrt(-2.0 * log(u1)) * cos(6.28318530718 * u2);
  return max(0.0, floor(lambda + sqrt(lambda) * z + 0.5));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let traj = gid.x;
  if (traj >= params.nTrajectories) { return; }

  let nS = params.nSpecies;
  let nR = params.nReactions;
  let base = traj * nS;

  var rng: u32 = (params.seed ^ (traj * 747796405u + 2891336453u)) | 1u;
  _ = pcg32(&rng);
  _ = pcg32(&rng);

  for (var s: u32 = 0u; s < nS; s = s + 1u) {
    finalCounts[base + s] = initialCounts[s];
  }

  var firings: array<f32, 32>;
  let maxR = min(nR, 32u);

  for (var step: u32 = 0u; step < params.nSteps; step = step + 1u) {
    for (var r: u32 = 0u; r < maxR; r = r + 1u) {
      let rIdx = reactantIdx[r];
      var prop = rates[r];
      if (rIdx != 0xffffffffu && rIdx < nS) {
        prop = prop * max(0.0, finalCounts[base + rIdx]);
      }
      firings[r] = sample_poisson(&rng, prop * params.dt);
    }

    for (var r: u32 = 0u; r < maxR; r = r + 1u) {
      let k = firings[r];
      if (k > 0.0) {
        let sBase = r * nS;
        for (var s: u32 = 0u; s < nS; s = s + 1u) {
          finalCounts[base + s] = max(0.0, finalCounts[base + s] + k * stoich[sBase + s]);
        }
      }
    }
  }
}
`;

export const BIOCHEM_BATCHED_VP_PK_WGSL = /* wgsl */ `
struct VpPkBatchParams {
  nPatients: u32,
  nSteps: u32,
  dt: f32,
  isOral: u32,
};

struct VpPatientParams {
  ka: f32,
  ke: f32,
  k12: f32,
  k21: f32,
  vc: f32,
  dose: f32,
  emax: f32,
  ec50: f32,
};

struct VpPatientOutput {
  aGut: f32,
  cCentral: f32,
  cPeriph: f32,
  auc: f32,
  cMax: f32,
  pdEffect: f32,
  _pad0: f32,
  _pad1: f32,
};

@group(0) @binding(0) var<uniform> u: VpPkBatchParams;
@group(0) @binding(1) var<storage, read> patientParams: array<VpPatientParams>;
@group(0) @binding(2) var<storage, read_write> outputs: array<VpPatientOutput>;

fn pk_rhs(
  aGut: f32,
  cCentral: f32,
  cPeriph: f32,
  p: VpPatientParams,
) -> vec4<f32> {
  let invVc = 1.0 / max(1e-6, p.vc);
  let dGut = -p.ka * aGut;
  let dCentral = (p.ka * aGut) * invVc - (p.ke + p.k12) * cCentral + p.k21 * cPeriph;
  let dPeriph = p.k12 * cCentral - p.k21 * cPeriph;
  return vec4<f32>(dGut, dCentral, dPeriph, cCentral);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.nPatients) { return; }

  let p = patientParams[idx];
  var state: vec4<f32>;
  if (u.isOral != 0u) {
    state = vec4<f32>(p.dose, 0.0, 0.0, 0.0);
  } else {
    state = vec4<f32>(0.0, p.dose / max(1e-6, p.vc), 0.0, 0.0);
  }
  var cMax: f32 = state.y;
  let dt = u.dt;

  for (var step: u32 = 0u; step < u.nSteps; step = step + 1u) {
    let k1 = pk_rhs(state.x, state.y, state.z, p);
    let s2 = state + 0.5 * dt * k1;
    let k2 = pk_rhs(s2.x, s2.y, s2.z, p);
    let s3 = state + 0.5 * dt * k2;
    let k3 = pk_rhs(s3.x, s3.y, s3.z, p);
    let s4 = state + dt * k3;
    let k4 = pk_rhs(s4.x, s4.y, s4.z, p);
    state = state + (dt / 6.0) * (k1 + 2.0 * k2 + 2.0 * k3 + k4);
    state.x = max(0.0, state.x);
    state.y = max(0.0, state.y);
    state.z = max(0.0, state.z);
    if (state.y > cMax) {
      cMax = state.y;
    }
  }

  let pd = (p.emax * state.y) / (max(1e-12, p.ec50) + max(0.0, state.y));
  outputs[idx] = VpPatientOutput(state.x, state.y, state.z, state.w, cMax, pd, 0.0, 0.0);
}
`;

export interface BatchedSsaComputeParams {
  readonly nTrajectories: number;
  readonly initialCounts: readonly number[] | Float32Array;
  readonly rates: readonly number[] | Float32Array;
  readonly stoichiometry: readonly (readonly number[])[] | Float32Array;
  readonly reactantIndices: readonly number[] | Uint32Array;
  readonly nSteps: number;
  readonly dt: number;
  readonly seed?: number | undefined;
  readonly preferredBackend?: BackendKind | undefined;
}

export interface BatchedSsaComputeResult {
  readonly kind: "ssa";
  readonly backend: BackendKind;
  readonly shader: "BIOCHEM_BATCHED_SSA_WGSL";
  readonly nTrajectories: number;
  readonly nSpecies: number;
  readonly finalCounts: Float32Array;
  readonly meanCounts: Float64Array;
}

export interface VirtualPatientPkSpec {
  readonly ka: number;
  readonly ke: number;
  readonly k12: number;
  readonly k21: number;
  readonly vc: number;
  readonly dose: number;
  readonly emax: number;
  readonly ec50: number;
}

export interface BatchedVpPkComputeParams {
  readonly patients: readonly VirtualPatientPkSpec[];
  readonly nSteps: number;
  readonly dt: number;
  readonly isOral?: boolean | undefined;
  readonly preferredBackend?: BackendKind | undefined;
}

export interface BatchedVpPkComputeResult {
  readonly kind: "vp_pk";
  readonly backend: BackendKind;
  readonly shader: "BIOCHEM_BATCHED_VP_PK_WGSL";
  readonly nPatients: number;
  readonly aGut: Float32Array;
  readonly cCentral: Float32Array;
  readonly cPeriph: Float32Array;
  readonly auc: Float32Array;
  readonly cMax: Float32Array;
  readonly pdEffect: Float32Array;
}

function pcg32Step(stateRef: { v: number }): number {
  const old = stateRef.v >>> 0;
  stateRef.v = (Math.imul(old, 747796405) + 2891336453) >>> 0;
  const shift = ((old >>> 28) + 4) >>> 0;
  const xorshifted = ((old >>> shift) ^ old) >>> 0;
  const word = Math.imul(xorshifted, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

function pcg32UniformCpu(stateRef: { v: number }): number {
  return Math.max(1e-7, (pcg32Step(stateRef) >>> 8) * (1.0 / 16777216.0));
}

function samplePoissonCpu(stateRef: { v: number }, lambda: number): number {
  if (lambda <= 0) return 0;
  if (lambda < 30) {
    const L = Math.exp(-lambda);
    let k = 0;
    let p = 1.0;
    while (true) {
      k++;
      p *= pcg32UniformCpu(stateRef);
      if (p <= L || k >= 256) break;
    }
    return k - 1;
  }
  const u1 = pcg32UniformCpu(stateRef);
  const u2 = pcg32UniformCpu(stateRef);
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(6.28318530718 * u2);
  return Math.max(0, Math.floor(lambda + Math.sqrt(lambda) * z + 0.5));
}

function runSsaCpuFallback(
  nTrajectories: number,
  nSpecies: number,
  nReactions: number,
  nSteps: number,
  dt: number,
  seed: number,
  initialCounts: Float32Array,
  rates: Float32Array,
  stoichFlat: Float32Array,
  reactantIdx: Uint32Array,
  outCounts: Float32Array,
): void {
  const firings = new Float32Array(nReactions);
  for (let traj = 0; traj < nTrajectories; traj++) {
    const base = traj * nSpecies;
    const rng = {
      v: ((seed ^ (Math.imul(traj, 747796405) + 2891336453)) | 1) >>> 0,
    };
    pcg32Step(rng);
    pcg32Step(rng);

    for (let s = 0; s < nSpecies; s++) {
      outCounts[base + s] = initialCounts[s]!;
    }

    for (let step = 0; step < nSteps; step++) {
      for (let r = 0; r < nReactions; r++) {
        const rIdx = reactantIdx[r]!;
        let prop = rates[r]!;
        if (rIdx !== 0xffffffff && rIdx < nSpecies) {
          prop *= Math.max(0, outCounts[base + rIdx]!);
        }
        firings[r] = samplePoissonCpu(rng, prop * dt);
      }

      for (let r = 0; r < nReactions; r++) {
        const k = firings[r]!;
        if (k > 0) {
          const sBase = r * nSpecies;
          for (let s = 0; s < nSpecies; s++) {
            outCounts[base + s] = Math.max(0, outCounts[base + s]! + k * stoichFlat[sBase + s]!);
          }
        }
      }
    }
  }
}

function pkRhsCpu(
  aGut: number,
  cCentral: number,
  cPeriph: number,
  p: VirtualPatientPkSpec,
): [number, number, number, number] {
  const invVc = 1.0 / Math.max(1e-6, p.vc);
  const dGut = -p.ka * aGut;
  const dCentral = p.ka * aGut * invVc - (p.ke + p.k12) * cCentral + p.k21 * cPeriph;
  const dPeriph = p.k12 * cCentral - p.k21 * cPeriph;
  return [dGut, dCentral, dPeriph, cCentral];
}

function runVpPkCpuFallback(
  patients: readonly VirtualPatientPkSpec[],
  nSteps: number,
  dt: number,
  isOral: boolean,
  outFlat: Float32Array,
): void {
  const nPatients = patients.length;
  for (let i = 0; i < nPatients; i++) {
    const p = patients[i]!;
    let s0 = isOral ? p.dose : 0;
    let s1 = isOral ? 0 : p.dose / Math.max(1e-6, p.vc);
    let s2 = 0;
    let s3 = 0; // auc
    let cMax = s1;

    for (let step = 0; step < nSteps; step++) {
      const k1 = pkRhsCpu(s0, s1, s2, p);
      const k2 = pkRhsCpu(s0 + 0.5 * dt * k1[0], s1 + 0.5 * dt * k1[1], s2 + 0.5 * dt * k1[2], p);
      const k3 = pkRhsCpu(s0 + 0.5 * dt * k2[0], s1 + 0.5 * dt * k2[1], s2 + 0.5 * dt * k2[2], p);
      const k4 = pkRhsCpu(s0 + dt * k3[0], s1 + dt * k3[1], s2 + dt * k3[2], p);

      s0 = Math.max(0, s0 + (dt / 6.0) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]));
      s1 = Math.max(0, s1 + (dt / 6.0) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]));
      s2 = Math.max(0, s2 + (dt / 6.0) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]));
      s3 = s3 + (dt / 6.0) * (k1[3] + 2 * k2[3] + 2 * k3[3] + k4[3]);
      if (s1 > cMax) cMax = s1;
    }

    const pdEffect = (p.emax * s1) / (Math.max(1e-12, p.ec50) + Math.max(0, s1));
    const base = i * 8;
    outFlat[base] = s0;
    outFlat[base + 1] = s1;
    outFlat[base + 2] = s2;
    outFlat[base + 3] = s3;
    outFlat[base + 4] = cMax;
    outFlat[base + 5] = pdEffect;
    outFlat[base + 6] = 0;
    outFlat[base + 7] = 0;
  }
}

export async function runBatchedBioChemCompute(
  kind: "ssa",
  params: BatchedSsaComputeParams,
): Promise<BatchedSsaComputeResult>;
export async function runBatchedBioChemCompute(
  kind: "vp_pk",
  params: BatchedVpPkComputeParams,
): Promise<BatchedVpPkComputeResult>;
export async function runBatchedBioChemCompute(
  kind: "ssa" | "vp_pk",
  params: BatchedSsaComputeParams | BatchedVpPkComputeParams,
): Promise<BatchedSsaComputeResult | BatchedVpPkComputeResult>;

/**
 * Executes batched biochemical SSA tau-leaping or virtual-patient PK/PD ODE integration
 * through `@modelscript/simulate`'s `SolverComputeBackend` (`compute-backend.ts`),
 * dispatching to a native GPU kernel bridge when available or deterministic typed-array CPU fallback.
 */
export async function runBatchedBioChemCompute(
  kind: "ssa" | "vp_pk",
  params: BatchedSsaComputeParams | BatchedVpPkComputeParams,
): Promise<BatchedSsaComputeResult | BatchedVpPkComputeResult> {
  if (kind === "ssa") {
    const p = params as BatchedSsaComputeParams;
    const nTrajectories = p.nTrajectories;
    const nSpecies = p.initialCounts.length;
    const nReactions = p.rates.length;
    if (!Number.isInteger(nTrajectories) || nTrajectories <= 0) {
      throw new RangeError(`nTrajectories must be a positive integer, got ${nTrajectories}.`);
    }
    if (nSpecies <= 0 || nReactions <= 0) {
      throw new RangeError("Batched SSA requires at least 1 species and 1 reaction.");
    }
    if (p.reactantIndices.length !== nReactions) {
      throw new RangeError(
        `reactantIndices length (${p.reactantIndices.length}) must match rates length (${nReactions}).`,
      );
    }

    const initArr = new Float32Array(p.initialCounts);
    const ratesArr = new Float32Array(p.rates);
    const stoichFlat = new Float32Array(nReactions * nSpecies);
    if (p.stoichiometry instanceof Float32Array) {
      if (p.stoichiometry.length !== nReactions * nSpecies) {
        throw new RangeError("Flat stoichiometry Float32Array length must equal nReactions * nSpecies.");
      }
      stoichFlat.set(p.stoichiometry);
    } else {
      for (let r = 0; r < nReactions; r++) {
        const row = p.stoichiometry[r]!;
        for (let s = 0; s < nSpecies; s++) {
          stoichFlat[r * nSpecies + s] = row[s] ?? 0;
        }
      }
    }
    const reactArr = new Uint32Array(nReactions);
    for (let r = 0; r < nReactions; r++) {
      const idx = p.reactantIndices[r]!;
      reactArr[r] = idx < 0 ? 0xffffffff : idx >>> 0;
    }

    const seed = (p.seed ?? 42) >>> 0;
    const backend = await detectBestComputeBackend(p.preferredBackend ? { preferredBackend: p.preferredBackend } : {});
    const buffers: PersistentComputeBuffer[] = [];

    try {
      const outBytes = nTrajectories * nSpecies * Float32Array.BYTES_PER_ELEMENT;
      const inInitBuf = backend.createPersistentBuffer(initArr.byteLength, "ssa_init");
      const inRatesBuf = backend.createPersistentBuffer(ratesArr.byteLength, "ssa_rates");
      const inStoichBuf = backend.createPersistentBuffer(stoichFlat.byteLength, "ssa_stoich");
      const inReactBuf = backend.createPersistentBuffer(reactArr.byteLength, "ssa_react");
      const outBuf = backend.createPersistentBuffer(outBytes, "ssa_out");
      buffers.push(inInitBuf, inRatesBuf, inStoichBuf, inReactBuf, outBuf);

      await Promise.all([
        inInitBuf.upload(initArr),
        inRatesBuf.upload(ratesArr),
        inStoichBuf.upload(stoichFlat),
        inReactBuf.upload(reactArr),
      ]);

      let gpuDispatched = false;
      if (backend.info.isGpu && backend.kind !== "browser-webgpu") {
        try {
          await backend.compileKernel("biochem_batched_ssa", BIOCHEM_BATCHED_SSA_WGSL);
          await backend.launchKernel("biochem_batched_ssa", [Math.ceil(nTrajectories / 64), 1, 1], [64, 1, 1], buffers);
          await backend.sync();
          gpuDispatched = true;
        } catch {
          gpuDispatched = false;
        }
      }

      if (!gpuDispatched) {
        const hostOut = new Float32Array(nTrajectories * nSpecies);
        runSsaCpuFallback(
          nTrajectories,
          nSpecies,
          nReactions,
          p.nSteps,
          p.dt,
          seed,
          initArr,
          ratesArr,
          stoichFlat,
          reactArr,
          hostOut,
        );
        await outBuf.upload(hostOut);
      }

      const rawBytes = await outBuf.download(0, outBytes);
      const finalCounts = new Float32Array(rawBytes.buffer, rawBytes.byteOffset, nTrajectories * nSpecies);
      const meanCounts = new Float64Array(nSpecies);
      for (let t = 0; t < nTrajectories; t++) {
        const base = t * nSpecies;
        for (let s = 0; s < nSpecies; s++) {
          meanCounts[s] = meanCounts[s]! + finalCounts[base + s]!;
        }
      }
      for (let s = 0; s < nSpecies; s++) meanCounts[s] = meanCounts[s]! / nTrajectories;

      return {
        kind: "ssa",
        backend: backend.kind,
        shader: "BIOCHEM_BATCHED_SSA_WGSL",
        nTrajectories,
        nSpecies,
        finalCounts,
        meanCounts,
      };
    } finally {
      backend.dispose();
    }
  }

  // kind === "vp_pk"
  const p = params as BatchedVpPkComputeParams;
  const nPatients = p.patients.length;
  if (nPatients <= 0) {
    throw new RangeError("Batched VP PK compute requires at least 1 virtual patient.");
  }

  const inFlat = new Float32Array(nPatients * 8);
  for (let i = 0; i < nPatients; i++) {
    const pt = p.patients[i]!;
    const base = i * 8;
    inFlat[base] = pt.ka;
    inFlat[base + 1] = pt.ke;
    inFlat[base + 2] = pt.k12;
    inFlat[base + 3] = pt.k21;
    inFlat[base + 4] = pt.vc;
    inFlat[base + 5] = pt.dose;
    inFlat[base + 6] = pt.emax;
    inFlat[base + 7] = pt.ec50;
  }

  const backend = await detectBestComputeBackend(p.preferredBackend ? { preferredBackend: p.preferredBackend } : {});
  const buffers: PersistentComputeBuffer[] = [];

  try {
    const outBytes = nPatients * 8 * Float32Array.BYTES_PER_ELEMENT;
    const inBuf = backend.createPersistentBuffer(inFlat.byteLength, "vp_pk_in");
    const outBuf = backend.createPersistentBuffer(outBytes, "vp_pk_out");
    buffers.push(inBuf, outBuf);
    await inBuf.upload(inFlat);

    let gpuDispatched = false;
    if (backend.info.isGpu && backend.kind !== "browser-webgpu") {
      try {
        await backend.compileKernel("biochem_batched_vp_pk", BIOCHEM_BATCHED_VP_PK_WGSL);
        await backend.launchKernel("biochem_batched_vp_pk", [Math.ceil(nPatients / 64), 1, 1], [64, 1, 1], buffers);
        await backend.sync();
        gpuDispatched = true;
      } catch {
        gpuDispatched = false;
      }
    }

    if (!gpuDispatched) {
      const hostOut = new Float32Array(nPatients * 8);
      runVpPkCpuFallback(p.patients, p.nSteps, p.dt, p.isOral ?? true, hostOut);
      await outBuf.upload(hostOut);
    }

    const rawBytes = await outBuf.download(0, outBytes);
    const outFlat = new Float32Array(rawBytes.buffer, rawBytes.byteOffset, nPatients * 8);

    const aGut = new Float32Array(nPatients);
    const cCentral = new Float32Array(nPatients);
    const cPeriph = new Float32Array(nPatients);
    const auc = new Float32Array(nPatients);
    const cMax = new Float32Array(nPatients);
    const pdEffect = new Float32Array(nPatients);

    for (let i = 0; i < nPatients; i++) {
      const base = i * 8;
      aGut[i] = outFlat[base]!;
      cCentral[i] = outFlat[base + 1]!;
      cPeriph[i] = outFlat[base + 2]!;
      auc[i] = outFlat[base + 3]!;
      cMax[i] = outFlat[base + 4]!;
      pdEffect[i] = outFlat[base + 5]!;
    }

    return {
      kind: "vp_pk",
      backend: backend.kind,
      shader: "BIOCHEM_BATCHED_VP_PK_WGSL",
      nPatients,
      aGut,
      cCentral,
      cPeriph,
      auc,
      cMax,
      pdEffect,
    };
  } finally {
    backend.dispose();
  }
}
