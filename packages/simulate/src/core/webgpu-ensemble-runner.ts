// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="@webgpu/types" />
import {
  pantelidesIndexReductionArena,
  performBltTransformationArena,
  Variability,
  type DAEBuilder,
} from "@modelscript/runtime";
import { latinHypercubeSample, sobolSample, Xoshiro256pp, type RandomVariable } from "../uq/monte-carlo.js";
import { extractArenaEventIndicators, extractArenaWhenClauses } from "./arena-hybrid-events.js";
import { reduceTrajectoriesToEnsemble } from "./ensemble-reduce.js";
import type { EnsembleConfig, EnsembleParameterSpec, EnsembleResult } from "./ensemble-types.js";
import { serializeArenaForGPU, type GPUArenaBuffers } from "./gpu-buffers.js";
import { ArenaSimulator, simulateArenaAsync, type ArenaSimulateOptions } from "./simulate-arena.js";
import { runSoundReachabilityEnsemble } from "./sound-reachability-ensemble.js";
import { simulateVmap } from "./vmap-arena.js";
import { generateWGSL } from "./wgsl-codegen.js";

/**
 * Generates parameter sample maps for deterministic sweeps, Monte Carlo UQ,
 * or formal set-based verification corner/zonotope propagation.
 */
export function generateEnsembleParameterSamples(arena: DAEBuilder, config: EnsembleConfig): Record<string, number>[] {
  const params = config.parameters;
  if (params.length === 0) {
    return [{}];
  }

  const getDefaultVal = (spec: EnsembleParameterSpec): number => {
    if (spec.nominal !== undefined) return spec.nominal;
    if (spec.center !== undefined) return spec.center;
    if (spec.start !== undefined) return spec.start;
    const vIdx = arena.getVarIdxByName(spec.name);
    if (vIdx >= 0) {
      const sv = arena.getVarStartValue(vIdx);
      if (Number.isFinite(sv)) return sv;
    }
    return 0;
  };

  if (config.mode === "deterministic") {
    if (params.length === 1) {
      const p = params[0]!;
      const start = p.start ?? getDefaultVal(p);
      const end = p.end ?? (start !== 0 ? start * 2 : 1);
      const steps = Math.max(2, Math.floor(p.steps ?? config.numSamples ?? 5));
      const out: Record<string, number>[] = [];
      for (let i = 0; i < steps; i++) {
        const val = steps > 1 ? start + (i / (steps - 1)) * (end - start) : start;
        out.push({ [p.name]: val });
      }
      return out;
    }

    // Multi-parameter deterministic: Cartesian grid capped at numSamples (default 64)
    const maxRuns = Math.max(1, Math.floor(config.numSamples ?? 64));
    const perParamValues = params.map((p) => {
      const start = p.start ?? getDefaultVal(p);
      const end = p.end ?? (start !== 0 ? start * 2 : 1);
      const steps = Math.max(2, Math.floor(p.steps ?? 3));
      const vals: number[] = [];
      for (let i = 0; i < steps; i++) {
        vals.push(steps > 1 ? start + (i / (steps - 1)) * (end - start) : start);
      }
      return vals;
    });

    const out: Record<string, number>[] = [];
    const acc: Record<string, number> = {};
    const recurse = (dim: number) => {
      if (out.length >= maxRuns) return;
      if (dim === params.length) {
        out.push({ ...acc });
        return;
      }
      const pName = params[dim]!.name;
      for (const v of perParamValues[dim]!) {
        acc[pName] = v;
        recurse(dim + 1);
        if (out.length >= maxRuns) return;
      }
    };
    recurse(0);
    return out;
  }

  if (config.mode === "reachability") {
    // Include nominal center + hypercube vertices (capped at 32) + axial extremes for sound outer sampling
    const centerRec: Record<string, number> = {};
    const bounds = params.map((p) => {
      const c = p.center ?? p.nominal ?? getDefaultVal(p);
      const r = Math.abs(
        p.radius ??
          (p.max !== undefined && p.min !== undefined ? 0.5 * (p.max - p.min) : Math.max(1e-3, Math.abs(c) * 0.1)),
      );
      centerRec[p.name] = c;
      return { name: p.name, c, lo: c - r, hi: c + r };
    });

    const seen = new Set<string>();
    const out: Record<string, number>[] = [];
    const pushUnique = (rec: Record<string, number>) => {
      const key = bounds.map((b) => `${b.name}=${rec[b.name]}`).join("|");
      if (seen.has(key)) return;
      seen.add(key);
      out.push(rec);
    };

    pushUnique({ ...centerRec });
    // Axial extremes
    for (const b of bounds) {
      pushUnique({ ...centerRec, [b.name]: b.lo });
      pushUnique({ ...centerRec, [b.name]: b.hi });
    }
    // Vertices (exact 2^d up to 5 dims)
    if (bounds.length <= 5) {
      const totalVerts = 1 << bounds.length;
      for (let mask = 0; mask < totalVerts; mask++) {
        const rec: Record<string, number> = {};
        for (let j = 0; j < bounds.length; j++) {
          rec[bounds[j]!.name] = (mask & (1 << j)) !== 0 ? bounds[j]!.hi : bounds[j]!.lo;
        }
        pushUnique(rec);
      }
    }
    return out;
  }

  // Monte Carlo sampling
  const count = Math.max(8, Math.floor(config.numSamples ?? 128));
  const seed = config.seed ?? 42;
  const sampler = config.sampler ?? "lhs";

  const rvs: RandomVariable[] = params.map((p) => {
    const def = getDefaultVal(p);
    const lo = p.min ?? (def !== 0 ? def * 0.85 : -0.5);
    const hi = p.max ?? (def !== 0 ? def * 1.15 : 0.5);
    const minVal = Math.min(lo, hi);
    const maxVal = Math.max(lo, hi);

    if (p.distribution === "normal") {
      const mean = p.nominal ?? 0.5 * (minVal + maxVal);
      const stddev = p.stddev ?? Math.max(1e-9, (maxVal - minVal) / 6);
      return { name: p.name, distribution: { type: "gaussian", mean, stddev } };
    }
    if (p.distribution === "triangular") {
      const mode = p.nominal ?? 0.5 * (minVal + maxVal);
      return { name: p.name, distribution: { type: "triangular", lo: minVal, mode, hi: maxVal } };
    }
    if (p.distribution === "log-uniform" && minVal > 0 && maxVal > 0) {
      return { name: p.name, distribution: { type: "uniform", lo: Math.log(minVal), hi: Math.log(maxVal) } };
    }
    return { name: p.name, distribution: { type: "uniform", lo: minVal, hi: maxVal } };
  });

  if (sampler === "random") {
    const rng = new Xoshiro256pp(seed);
    return Array.from({ length: count }, () => {
      const rec: Record<string, number> = {};
      for (let i = 0; i < params.length; i++) {
        const p = params[i]!;
        const rv = rvs[i]!;
        if (rv.distribution.type === "gaussian") {
          const u1 = Math.max(1e-9, rng.random());
          const u2 = rng.random();
          const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
          rec[p.name] = rv.distribution.mean + rv.distribution.stddev * z;
        } else if (rv.distribution.type === "uniform") {
          const val = rv.distribution.lo + (rv.distribution.hi - rv.distribution.lo) * rng.random();
          rec[p.name] = p.distribution === "log-uniform" ? Math.exp(val) : val;
        } else {
          const minVal = p.min ?? 0;
          const maxVal = p.max ?? 1;
          rec[p.name] = minVal + (maxVal - minVal) * rng.random();
        }
      }
      return rec;
    });
  }

  const mapSamples =
    sampler === "sobol" ? sobolSample(rvs, count) : latinHypercubeSample(rvs, count, new Xoshiro256pp(seed));

  return mapSamples.map((m) => {
    const rec: Record<string, number> = {};
    for (const p of params) {
      const raw = m.get(p.name) ?? getDefaultVal(p);
      rec[p.name] = p.distribution === "log-uniform" ? Math.exp(raw) : raw;
    }
    return rec;
  });
}

function getGpuProvider(): GPU | undefined {
  if (typeof globalThis === "undefined") return undefined;
  const g = globalThis as {
    navigator?: { gpu?: GPU | undefined } | undefined;
    __modelscript_native_gpu__?: GPU | undefined;
  };
  return g.navigator?.gpu ?? g.__modelscript_native_gpu__;
}

/**
 * Attempts batched RK4 ensemble integration on WebGPU with zero-roundtrip time stepping
 * and automatic chunking under `device.limits.maxStorageBufferBindingSize`.
 * Returns `null` if WebGPU is unavailable or the model uses unsupported constructs.
 */
async function tryRunWebGpuBatchedEnsemble(
  arena: DAEBuilder,
  paramSamples: Record<string, number>[],
  baseOverrides: Map<string, number> | undefined,
  outputVarNames: string[],
  startTime: number,
  stopTime: number,
  dt: number,
  numSteps: number,
): Promise<Float32Array | null> {
  const gpu = getGpuProvider();
  if (!gpu) return null;

  // Bail early to CPU/WASM if the arena contains hybrid discrete events
  const whenClauses = extractArenaWhenClauses(arena);
  if (whenClauses.length > 0 || extractArenaEventIndicators(arena, whenClauses, new Map()).length > 0) {
    return null;
  }

  let device: GPUDevice | undefined;
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    device = await adapter.requestDevice();

    const stateVars = new Set<number>();
    const derivVars = new Set<number>();
    const paramVars = new Set<number>();
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const v = arena.getVarVariability(i);
      if (v === Variability.Parameter || v === Variability.Constant) paramVars.add(i);
    }
    const pRes = pantelidesIndexReductionArena(arena, stateVars, derivVars, paramVars);
    const bltResult = performBltTransformationArena(arena, stateVars, pRes.dummyDerivatives, paramVars);
    const buffers: GPUArenaBuffers = serializeArenaForGPU(arena, bltResult, stateVars);

    const varCount = buffers.totalScalarElements ?? buffers.varCount;
    if (varCount === 0 || buffers.stateVarIndices.length === 0) {
      return null;
    }

    // Map base parameter overrides into initial stateBuffer template
    const baseStateTemplate = new Float32Array(buffers.stateBuffer);
    if (baseOverrides) {
      for (const [k, v] of baseOverrides) {
        const vIdx = arena.getVarIdxByName(k);
        if (vIdx >= 0) {
          const off = buffers.varOffsets?.[vIdx] ?? vIdx;
          const hi = Math.fround(v);
          const lo = Math.fround(v - hi);
          baseStateTemplate[off * 2] = hi;
          baseStateTemplate[off * 2 + 1] = lo;
        }
      }
    }

    const sweptParamNames = Array.from(new Set(paramSamples.flatMap((s) => Object.keys(s))));
    const sweptVarOffsets: number[] = [];
    for (const pName of sweptParamNames) {
      const vIdx = arena.getVarIdxByName(pName);
      if (vIdx < 0) return null; // Fall back if parameter isn't directly in arena
      sweptVarOffsets.push(buffers.varOffsets?.[vIdx] ?? vIdx);
    }

    const outputVarOffsets: number[] = [];
    for (const name of outputVarNames) {
      const vIdx = arena.getVarIdxByName(name);
      outputVarOffsets.push(vIdx >= 0 ? (buffers.varOffsets?.[vIdx] ?? vIdx) : 0);
    }

    const wgslCode = generateWGSL(arena, buffers, { workgroupSize: 64, batched: true });
    const shaderModule = device.createShaderModule({ label: "Batched DAE Ensemble", code: wgslCode });

    const initPipeline = device.createComputePipeline({
      label: "Batch Init Params",
      layout: "auto",
      compute: { module: shaderModule, entryPoint: "init_batch_params" },
    });
    const evalPipeline = device.createComputePipeline({
      label: "Batch Eval Blocks",
      layout: "auto",
      compute: { module: shaderModule, entryPoint: "evaluate_blocks_batched" },
    });
    const rk4Pipeline = device.createComputePipeline({
      label: "Batch RK4 Step",
      layout: "auto",
      compute: { module: shaderModule, entryPoint: "rk4_batch_step" },
    });

    const totalSamples = paramSamples.length;
    const numStates = buffers.stateVarIndices.length;
    const numOutputs = outputVarNames.length;
    const maxBindBytes = Math.min(64 * 1024 * 1024, device.limits.maxStorageBufferBindingSize || 64 * 1024 * 1024);
    const perBatchBytes = Math.max(16, varCount * 8);
    const maxChunkBatch = Math.max(1, Math.floor(maxBindBytes / perBatchBytes));
    const chunkLimit = Math.min(totalSamples, maxChunkBatch, 4096);

    const outTrajectories = new Float32Array(totalSamples * numSteps * numOutputs);

    // Sub-step factor for RK4 accuracy when dt is coarse
    const internalSubSteps = 1;
    const subDt = dt / internalSubSteps;

    for (let chunkStart = 0; chunkStart < totalSamples; chunkStart += chunkLimit) {
      const chunkBatch = Math.min(chunkLimit, totalSamples - chunkStart);

      const stateBytes = chunkBatch * varCount * 8;
      const stateBuf = device.createBuffer({
        size: Math.max(16, stateBytes),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      const readbackBuf = device.createBuffer({
        size: Math.max(16, stateBytes),
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });

      // Upload initial template across all instances in chunk
      const initialChunkState = new Float32Array(chunkBatch * varCount * 2);
      for (let b = 0; b < chunkBatch; b++) {
        initialChunkState.set(baseStateTemplate, b * varCount * 2);
      }
      device.queue.writeBuffer(stateBuf, 0, initialChunkState);

      const residualsBuf = device.createBuffer({
        size: Math.max(16, chunkBatch * Math.max(1, buffers.eqCount) * 8),
        usage: GPUBufferUsage.STORAGE,
      });
      const simParamsBuf = device.createBuffer({
        size: 48,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const stateIdxBuf = device.createBuffer({
        size: Math.max(4, buffers.stateVarIndices.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(
        stateIdxBuf,
        0,
        buffers.stateVarIndices.buffer as ArrayBuffer,
        buffers.stateVarIndices.byteOffset,
        buffers.stateVarIndices.byteLength,
      );

      const derivIdxBuf = device.createBuffer({
        size: Math.max(4, buffers.derivVarIndices.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(
        derivIdxBuf,
        0,
        buffers.derivVarIndices.buffer as ArrayBuffer,
        buffers.derivVarIndices.byteOffset,
        buffers.derivVarIndices.byteLength,
      );

      const y0Buf = device.createBuffer({
        size: Math.max(16, chunkBatch * numStates * 8),
        usage: GPUBufferUsage.STORAGE,
      });
      const yAccBuf = device.createBuffer({
        size: Math.max(16, chunkBatch * numStates * 8),
        usage: GPUBufferUsage.STORAGE,
      });
      const stageScratchBuf = device.createBuffer({
        size: Math.max(16, chunkBatch * numStates * 8),
        usage: GPUBufferUsage.STORAGE,
      });

      const paramOverrideCount = sweptParamNames.length;
      const batchParamData = new Float32Array(Math.max(2, chunkBatch * Math.max(1, paramOverrideCount) * 2));
      for (let b = 0; b < chunkBatch; b++) {
        const sample = paramSamples[chunkStart + b]!;
        for (let p = 0; p < paramOverrideCount; p++) {
          const val = sample[sweptParamNames[p]!] ?? 0;
          const hi = Math.fround(val);
          const lo = Math.fround(val - hi);
          const idx = (b * paramOverrideCount + p) * 2;
          batchParamData[idx] = hi;
          batchParamData[idx + 1] = lo;
        }
      }
      const batchParamValuesBuf = device.createBuffer({
        size: Math.max(8, batchParamData.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(batchParamValuesBuf, 0, batchParamData);

      const batchParamIdxArr = new Uint32Array(Math.max(1, sweptVarOffsets.length));
      for (let p = 0; p < sweptVarOffsets.length; p++) batchParamIdxArr[p] = sweptVarOffsets[p]!;
      const batchParamIdxBuf = device.createBuffer({
        size: Math.max(4, batchParamIdxArr.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(batchParamIdxBuf, 0, batchParamIdxArr);

      const bindGroup = device.createBindGroup({
        layout: evalPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: stateBuf } },
          { binding: 1, resource: { buffer: residualsBuf } },
          { binding: 2, resource: { buffer: simParamsBuf } },
          { binding: 3, resource: { buffer: stateIdxBuf } },
          { binding: 4, resource: { buffer: derivIdxBuf } },
          { binding: 5, resource: { buffer: y0Buf } },
          { binding: 6, resource: { buffer: yAccBuf } },
          { binding: 7, resource: { buffer: stageScratchBuf } },
          { binding: 8, resource: { buffer: batchParamValuesBuf } },
          { binding: 9, resource: { buffer: batchParamIdxBuf } },
        ],
      });

      const writeParams = (t: number, dtStep: number, rk4Stage: number) => {
        const ab = new ArrayBuffer(48);
        const f32 = new Float32Array(ab);
        const u32 = new Uint32Array(ab);
        const tHi = Math.fround(t);
        const dtHi = Math.fround(dtStep);
        f32[0] = tHi;
        f32[1] = Math.fround(t - tHi);
        f32[2] = dtHi;
        f32[3] = Math.fround(dtStep - dtHi);
        u32[4] = buffers.blockPlan.blockCount;
        u32[5] = numStates;
        u32[6] = rk4Stage;
        u32[7] = 0;
        u32[8] = 0;
        u32[9] = chunkBatch;
        u32[10] = varCount;
        u32[11] = paramOverrideCount;
        device!.queue.writeBuffer(simParamsBuf, 0, ab);
      };

      const workgroups = Math.ceil(chunkBatch / 64);

      const runInit = () => {
        writeParams(startTime, subDt, 0);
        const enc = device!.createCommandEncoder();
        const pass = enc.beginComputePass();
        if (paramOverrideCount > 0) {
          pass.setPipeline(initPipeline);
          pass.setBindGroup(0, bindGroup);
          pass.dispatchWorkgroups(workgroups);
        }
        pass.setPipeline(evalPipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(workgroups);
        pass.end();
        enc.copyBufferToBuffer(stateBuf, 0, readbackBuf, 0, stateBytes);
        device!.queue.submit([enc.finish()]);
      };

      const readSnapshotToOut = async (stepIdx: number) => {
        await readbackBuf.mapAsync(GPUMapMode.READ);
        const view = new Float32Array(readbackBuf.getMappedRange());
        for (let b = 0; b < chunkBatch; b++) {
          const dstBase = (chunkStart + b) * numSteps * numOutputs + stepIdx * numOutputs;
          const srcBase = b * varCount * 2;
          for (let o = 0; o < numOutputs; o++) {
            const off = outputVarOffsets[o]!;
            const hi = view[srcBase + off * 2] ?? 0;
            const lo = view[srcBase + off * 2 + 1] ?? 0;
            outTrajectories[dstBase + o] = hi + lo;
          }
        }
        readbackBuf.unmap();
      };

      runInit();
      await readSnapshotToOut(0);

      let currTime = startTime;
      for (let step = 1; step < numSteps; step++) {
        const targetTime = Math.min(stopTime, startTime + step * dt);
        const stepDt = (targetTime - currTime) / internalSubSteps;
        for (let sub = 0; sub < internalSubSteps; sub++) {
          const t0 = currTime;
          const stageTimes = [t0, t0 + 0.5 * stepDt, t0 + 0.5 * stepDt, t0 + stepDt];
          for (let stage = 0; stage < 4; stage++) {
            writeParams(stageTimes[stage]!, stepDt, stage);
            const enc = device.createCommandEncoder();
            const pass = enc.beginComputePass();
            pass.setPipeline(evalPipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(workgroups);
            pass.setPipeline(rk4Pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(workgroups);
            pass.end();
            device.queue.submit([enc.finish()]);
          }
          currTime += stepDt;
        }
        writeParams(currTime, stepDt, 0);
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(evalPipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(workgroups);
        pass.end();
        enc.copyBufferToBuffer(stateBuf, 0, readbackBuf, 0, stateBytes);
        device.queue.submit([enc.finish()]);
        await readSnapshotToOut(step);
      }

      stateBuf.destroy();
      readbackBuf.destroy();
      residualsBuf.destroy();
      simParamsBuf.destroy();
      stateIdxBuf.destroy();
      derivIdxBuf.destroy();
      y0Buf.destroy();
      yAccBuf.destroy();
      stageScratchBuf.destroy();
      batchParamValuesBuf.destroy();
      batchParamIdxBuf.destroy();
    }

    return outTrajectories;
  } catch {
    return null;
  }
}

/**
 * Executes a unified ensemble simulation (Deterministic Sweep, Monte Carlo, or Set-Based Reachability)
 * on a flattened `DAEBuilder` arena, preferring WebGPU batched execution when available and falling
 * back seamlessly to `simulateVmap` / `simulateArenaAsync`.
 */
export async function runEnsembleArena(
  arena: DAEBuilder,
  config: EnsembleConfig,
  simOpts: ArenaSimulateOptions = {},
): Promise<EnsembleResult> {
  const tStart = performance.now();
  const exp = arena.experiment ?? {};
  const startTime = simOpts.startTime ?? exp.startTime ?? 0;
  const stopTime = simOpts.stopTime ?? exp.stopTime ?? 1;
  const rawStep = simOpts.step ?? exp.interval ?? (stopTime - startTime) / 200;
  const dt = rawStep > 0 ? rawStep : Math.max(1e-4, (stopTime - startTime) / 200);

  const paramSamples = generateEnsembleParameterSamples(arena, config);
  const numSamples = paramSamples.length;

  // Probe nominal single run to obtain exact canonical times, states, and algebraic outputs
  const nominalOverrides = new Map<string, number>(simOpts.parameterOverrides ?? []);
  if (config.mode === "reachability") {
    for (const p of config.parameters) {
      if (p.center !== undefined) nominalOverrides.set(p.name, p.center);
    }
  }
  // Run nominal simulation on a clone in reachability mode so ArenaSimulator.prepare()
  // does not lower EqKind.If or mutate arena equations before formal Filippov/Dae compilation.
  const nominalArena = config.mode === "reachability" ? arena.clone() : arena;
  const nominalResult = await simulateArenaAsync(nominalArena, {
    ...simOpts,
    startTime,
    stopTime,
    step: dt,
    parameterOverrides: nominalOverrides,
  });

  const times = nominalResult.t;
  const states = nominalResult.states;
  const numSteps = times.length;
  const numStates = states.length;
  const nominalFlat = new Float64Array(numSteps * numStates);
  for (let i = 0; i < numSteps; i++) {
    const row = nominalResult.y[i];
    if (!row) continue;
    for (let s = 0; s < numStates; s++) {
      nominalFlat[i * numStates + s] = row[s] ?? 0;
    }
  }

  // Formal Set-Based Verification uses validated Zonotope/Filippov DAE reachability instead of sampled corners
  if (config.mode === "reachability") {
    return runSoundReachabilityEnsemble(
      arena,
      config,
      simOpts,
      nominalResult,
      nominalFlat,
      startTime,
      stopTime,
      dt,
      tStart,
    );
  }

  // Try WebGPU batched runner for deterministic / Monte Carlo when enabled
  if (config.preferGpu !== false && numSamples > 1 && numSteps >= 2) {
    const gpuTrajectories = await tryRunWebGpuBatchedEnsemble(
      arena,
      paramSamples,
      simOpts.parameterOverrides,
      states,
      startTime,
      stopTime,
      dt,
      numSteps,
    );
    if (gpuTrajectories) {
      return reduceTrajectoriesToEnsemble({
        times,
        states,
        trajectories: gpuTrajectories,
        numSamples,
        paramSamples,
        config,
        backend: "webgpu",
        elapsedMs: performance.now() - tStart,
        nominalTrajectory: nominalFlat,
      });
    }
  }

  // Fast CPU linear-memory `simulateVmap` path when model is pure single-block ODE and no FMU/hybrid events
  let usedVmap = false;
  const trajectories = new Float64Array(numSamples * numSteps * numStates);

  try {
    const probeSim = new ArenaSimulator(arena);
    probeSim.prepare();
    const probeWhens = extractArenaWhenClauses(arena);
    const canVmap =
      probeSim.executionBlocks.every((b) => b.type === "single") &&
      probeWhens.length === 0 &&
      extractArenaEventIndicators(arena, probeWhens, new Map()).length === 0 &&
      states.every((s) => probeSim.stateVars.has(arena.getVarIdxByName(s)));

    if (canVmap && numSamples > 1 && config.parameters.length > 0) {
      const vmapParamMaps = paramSamples.map((sample) => {
        const m = new Map<string, number>(simOpts.parameterOverrides ?? []);
        for (const [k, v] of Object.entries(sample)) m.set(k, v);
        return m;
      });
      const vmapRes = simulateVmap(arena, {
        parameters: vmapParamMaps,
        startTime,
        stopTime,
        step: dt,
      });
      if (vmapRes.numSteps === numSteps) {
        const vStateIdx = states.map((s) => vmapRes.stateNames.indexOf(s));
        const vNumStates = vmapRes.stateNames.length;
        for (let b = 0; b < numSamples; b++) {
          const dstB = b * numSteps * numStates;
          const srcB = b * vmapRes.numSteps * vNumStates;
          for (let i = 0; i < numSteps; i++) {
            for (let s = 0; s < numStates; s++) {
              const vs = vStateIdx[s]!;
              trajectories[dstB + i * numStates + s] = vs >= 0 ? vmapRes.data[srcB + i * vNumStates + vs]! : 0;
            }
          }
        }
        usedVmap = true;
      }
    }
  } catch {
    usedVmap = false;
  }

  if (!usedVmap) {
    for (let b = 0; b < numSamples; b++) {
      const overrides = new Map<string, number>(simOpts.parameterOverrides ?? []);
      for (const [k, v] of Object.entries(paramSamples[b]!)) {
        overrides.set(k, v);
      }
      const res = await simulateArenaAsync(arena, {
        ...simOpts,
        startTime,
        stopTime,
        step: dt,
        parameterOverrides: overrides,
      });
      const dstB = b * numSteps * numStates;
      const copySteps = Math.min(numSteps, res.y.length);
      for (let i = 0; i < copySteps; i++) {
        const row = res.y[i]!;
        for (let s = 0; s < numStates; s++) {
          trajectories[dstB + i * numStates + s] = row[s] ?? 0;
        }
      }
      // Pad any remaining steps if adaptive step count differed slightly
      for (let i = copySteps; i < numSteps; i++) {
        const prevRow = res.y[Math.max(0, copySteps - 1)] ?? [];
        for (let s = 0; s < numStates; s++) {
          trajectories[dstB + i * numStates + s] = prevRow[s] ?? 0;
        }
      }
    }
  }

  return reduceTrajectoriesToEnsemble({
    times,
    states,
    trajectories,
    numSamples,
    paramSamples,
    config,
    backend: usedVmap ? "wasm" : "cpu",
    elapsedMs: performance.now() - tStart,
    nominalTrajectory: nominalFlat,
  });
}
