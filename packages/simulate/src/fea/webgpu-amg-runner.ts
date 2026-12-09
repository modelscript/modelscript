// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Live WebGPU Compute Pipeline Runner for Sparse CSR SpMV
 * and SA-AMG FEA Preconditioning (`FEA_CSR_SPMV_WGSL`, `FEA_DAMPED_JACOBI_WGSL`).
 *
 * Provides WebGPU compute pipeline management and dispatch when a `GPUDevice`
 * (or `globalThis.__modelscript_native_gpu__` / `navigator.gpu`) is available,
 * with deterministic IEEE-754 Float64 CPU fallback via `spmvCsr` and `solvePcgAmg`.
 */

import { dotFloat64 } from "@modelscript/runtime";
import {
  type AmgLevel,
  type CsrMatrix,
  type PcgAmgOptions,
  type PcgSolveResult,
  SmoothedAggregationAmg,
  solvePcgAmg as solvePcgAmgCpu,
  spmvCsr,
  spmvRect,
  spmvRectAdd,
} from "./amg-preconditioner.js";
import { FEA_CSR_SPMV_WGSL, FEA_DAMPED_JACOBI_WGSL } from "./shaders/fea-spmv-amg.wgsl.js";

// Numeric WebGPU buffer usage & map mode flags (safe in headless Node without WebGPU globals)
const GPU_USAGE_MAP_READ = 0x0001;
const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;
const GPU_MAP_READ = 0x0001;

export interface WebGPUAmgInitResult {
  readonly backend: "webgpu" | "cpu";
  readonly pipelines: string[];
}

export type PcgAmgRunnerResult = PcgSolveResult & {
  readonly backend: "webgpu" | "cpu";
  readonly pipelines: string[];
};

export type PcgAmgSolveResult = PcgAmgRunnerResult;

async function resolveGpuDevice(explicitDevice?: GPUDevice | null): Promise<GPUDevice | null> {
  if (explicitDevice) {
    return explicitDevice;
  }
  if (explicitDevice === null) {
    return null;
  }

  const g =
    typeof globalThis !== "undefined"
      ? (globalThis as {
          navigator?: { gpu?: GPU | undefined } | undefined;
          __modelscript_native_gpu__?: GPU | undefined;
        })
      : undefined;

  const gpuProvider = g?.__modelscript_native_gpu__ ?? g?.navigator?.gpu;
  if (!gpuProvider || typeof gpuProvider.requestAdapter !== "function") {
    return null;
  }

  try {
    const adapter = await gpuProvider.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      return null;
    }
    return await adapter.requestDevice();
  } catch {
    return null;
  }
}

/**
 * Live WebGPU Compute Pipeline Runner for FEA Sparse CSR SpMV and Smoothed-Aggregation AMG,
 * with automatic deterministic CPU fallback.
 */
export class WebGPUAmgFeaRunner {
  private gpuDevice: GPUDevice | null = null;
  private spmvPipeline: GPUComputePipeline | null = null;
  private jacobiPipeline: GPUComputePipeline | null = null;
  private gpuInitialized = false;
  private readonly allocatedBuffers: GPUBuffer[] = [];

  public get isGpuInitialized(): boolean {
    return this.gpuInitialized && this.gpuDevice !== null;
  }

  /**
   * Initialize WebGPU shader modules and compute pipelines for `csr_spmv` and
   * `damped_jacobi_smooth`. Falls back cleanly to CPU mode when no `GPUDevice` is available.
   */
  public async initWebGPU(device?: GPUDevice | null): Promise<WebGPUAmgInitResult> {
    if (this.gpuInitialized && this.gpuDevice) {
      return {
        backend: "webgpu",
        pipelines: ["csr_spmv", "damped_jacobi_smooth"],
      };
    }

    const resolvedDevice = await resolveGpuDevice(device);
    if (!resolvedDevice) {
      return { backend: "cpu", pipelines: [] };
    }

    this.gpuDevice = resolvedDevice;

    const spmvModule = resolvedDevice.createShaderModule({
      label: "FEA CSR SpMV Shader",
      code: FEA_CSR_SPMV_WGSL,
    });
    const jacobiModule = resolvedDevice.createShaderModule({
      label: "FEA Damped-Jacobi AMG Smoother Shader",
      code: FEA_DAMPED_JACOBI_WGSL,
    });

    this.spmvPipeline = resolvedDevice.createComputePipeline({
      label: "FEA CSR SpMV Pipeline",
      layout: "auto",
      compute: { module: spmvModule, entryPoint: "csr_spmv" },
    });
    this.jacobiPipeline = resolvedDevice.createComputePipeline({
      label: "FEA Damped-Jacobi Smoother Pipeline",
      layout: "auto",
      compute: { module: jacobiModule, entryPoint: "damped_jacobi_smooth" },
    });

    this.gpuInitialized = true;
    return {
      backend: "webgpu",
      pipelines: ["csr_spmv", "damped_jacobi_smooth"],
    };
  }

  /**
   * Compute sparse matrix-vector product `y = A * x` on WebGPU via `csr_spmv`
   * when initialized, or fall back cleanly to `spmvCsr` on CPU.
   */
  public async spmvGpu(A: CsrMatrix, x: Float64Array): Promise<Float64Array> {
    const n = A.n;
    if (!this.gpuInitialized || !this.gpuDevice || !this.spmvPipeline) {
      const y = new Float64Array(n);
      spmvCsr(A, x, y);
      return y;
    }

    const device = this.gpuDevice;
    const nnz = Math.max(A.values.length, 1);
    const transientBuffers: GPUBuffer[] = [];
    const allocTransient = (descriptor: GPUBufferDescriptor): GPUBuffer => {
      const buf = device.createBuffer(descriptor);
      transientBuffers.push(buf);
      return buf;
    };

    try {
      const paramsBuf = allocTransient({
        label: "FEA SpMV Params",
        size: 16,
        usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
      });
      const paramsData = new Uint32Array([n, 0, 0, 0]);
      device.queue.writeBuffer(paramsBuf, 0, paramsData);

      const rowOffsetsU32 = new Uint32Array(A.rowOffsets.length);
      for (let i = 0; i < A.rowOffsets.length; i++) rowOffsetsU32[i] = A.rowOffsets[i]!;
      const colIndicesU32 = new Uint32Array(nnz);
      for (let i = 0; i < A.colIndices.length; i++) colIndicesU32[i] = A.colIndices[i]!;
      const valuesF32 = new Float32Array(nnz);
      for (let i = 0; i < A.values.length; i++) valuesF32[i] = A.values[i]!;
      const xF32 = new Float32Array(n);
      for (let i = 0; i < n; i++) xF32[i] = x[i]!;

      const rowOffsetsBuf = allocTransient({
        label: "FEA CSR rowOffsets",
        size: Math.max(rowOffsetsU32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const colIndicesBuf = allocTransient({
        label: "FEA CSR colIndices",
        size: Math.max(colIndicesU32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const valuesBuf = allocTransient({
        label: "FEA CSR values",
        size: Math.max(valuesF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const xBuf = allocTransient({
        label: "FEA SpMV x",
        size: Math.max(xF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const yBuf = allocTransient({
        label: "FEA SpMV y",
        size: Math.max(n * 4, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
      });
      const readbackBuf = allocTransient({
        label: "FEA SpMV y Readback",
        size: Math.max(n * 4, 4),
        usage: GPU_USAGE_MAP_READ | GPU_USAGE_COPY_DST,
      });

      device.queue.writeBuffer(rowOffsetsBuf, 0, rowOffsetsU32);
      device.queue.writeBuffer(colIndicesBuf, 0, colIndicesU32);
      device.queue.writeBuffer(valuesBuf, 0, valuesF32);
      device.queue.writeBuffer(xBuf, 0, xF32);

      const bindGroup = device.createBindGroup({
        layout: this.spmvPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: rowOffsetsBuf } },
          { binding: 2, resource: { buffer: colIndicesBuf } },
          { binding: 3, resource: { buffer: valuesBuf } },
          { binding: 4, resource: { buffer: xBuf } },
          { binding: 5, resource: { buffer: yBuf } },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.spmvPipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(n / 64), 1, 1);
      pass.end();

      encoder.copyBufferToBuffer(yBuf, 0, readbackBuf, 0, n * 4);
      device.queue.submit([encoder.finish()]);

      await readbackBuf.mapAsync(GPU_MAP_READ);
      const mapped = new Float32Array(readbackBuf.getMappedRange().slice(0));
      readbackBuf.unmap();

      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        y[i] = mapped[i] ?? 0;
      }
      return y;
    } finally {
      for (const buf of transientBuffers) {
        buf.destroy();
      }
    }
  }

  /**
   * Perform one race-free damped-Jacobi smoothing sweep:
   * `x_out = x_in + omega * D^{-1} * (rhs - A * x_in)`
   * via `damped_jacobi_smooth` on WebGPU when initialized, or CPU fallback otherwise.
   */
  public async dampedJacobiSmoothGpu(
    A: CsrMatrix,
    invDiag: Float64Array,
    rhs: Float64Array,
    xIn: Float64Array,
    omega = 2.0 / 3.0,
  ): Promise<Float64Array> {
    const n = A.n;
    if (!this.gpuInitialized || !this.gpuDevice || !this.jacobiPipeline) {
      const ax = new Float64Array(n);
      spmvCsr(A, xIn, ax);
      const xOut = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        xOut[i] = xIn[i]! + omega * invDiag[i]! * (rhs[i]! - ax[i]!);
      }
      return xOut;
    }

    const device = this.gpuDevice;
    const nnz = Math.max(A.values.length, 1);
    const transientBuffers: GPUBuffer[] = [];
    const allocTransient = (descriptor: GPUBufferDescriptor): GPUBuffer => {
      const buf = device.createBuffer(descriptor);
      transientBuffers.push(buf);
      return buf;
    };

    try {
      const paramsBuf = allocTransient({
        label: "FEA Jacobi Params",
        size: 16,
        usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
      });
      const pData = new ArrayBuffer(16);
      const pView = new DataView(pData);
      pView.setUint32(0, n, true);
      pView.setFloat32(4, omega, true);
      pView.setUint32(8, 0, true);
      pView.setUint32(12, 0, true);
      device.queue.writeBuffer(paramsBuf, 0, pData);

      const rowOffsetsU32 = new Uint32Array(A.rowOffsets.length);
      for (let i = 0; i < A.rowOffsets.length; i++) rowOffsetsU32[i] = A.rowOffsets[i]!;
      const colIndicesU32 = new Uint32Array(nnz);
      for (let i = 0; i < A.colIndices.length; i++) colIndicesU32[i] = A.colIndices[i]!;
      const valuesF32 = new Float32Array(nnz);
      for (let i = 0; i < A.values.length; i++) valuesF32[i] = A.values[i]!;
      const invDiagF32 = new Float32Array(n);
      const rhsF32 = new Float32Array(n);
      const xInF32 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        invDiagF32[i] = invDiag[i]!;
        rhsF32[i] = rhs[i]!;
        xInF32[i] = xIn[i]!;
      }

      const rowOffsetsBuf = allocTransient({
        label: "FEA Jacobi rowOffsets",
        size: Math.max(rowOffsetsU32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const colIndicesBuf = allocTransient({
        label: "FEA Jacobi colIndices",
        size: Math.max(colIndicesU32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const valuesBuf = allocTransient({
        label: "FEA Jacobi values",
        size: Math.max(valuesF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const invDiagBuf = allocTransient({
        label: "FEA Jacobi invDiag",
        size: Math.max(invDiagF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const rhsBuf = allocTransient({
        label: "FEA Jacobi rhs",
        size: Math.max(rhsF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const xInBuf = allocTransient({
        label: "FEA Jacobi xIn",
        size: Math.max(xInF32.byteLength, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      const xOutBuf = allocTransient({
        label: "FEA Jacobi xOut",
        size: Math.max(n * 4, 4),
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
      });
      const readbackBuf = allocTransient({
        label: "FEA Jacobi xOut Readback",
        size: Math.max(n * 4, 4),
        usage: GPU_USAGE_MAP_READ | GPU_USAGE_COPY_DST,
      });

      device.queue.writeBuffer(rowOffsetsBuf, 0, rowOffsetsU32);
      device.queue.writeBuffer(colIndicesBuf, 0, colIndicesU32);
      device.queue.writeBuffer(valuesBuf, 0, valuesF32);
      device.queue.writeBuffer(invDiagBuf, 0, invDiagF32);
      device.queue.writeBuffer(rhsBuf, 0, rhsF32);
      device.queue.writeBuffer(xInBuf, 0, xInF32);

      const bindGroup = device.createBindGroup({
        layout: this.jacobiPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: rowOffsetsBuf } },
          { binding: 2, resource: { buffer: colIndicesBuf } },
          { binding: 3, resource: { buffer: valuesBuf } },
          { binding: 4, resource: { buffer: invDiagBuf } },
          { binding: 5, resource: { buffer: rhsBuf } },
          { binding: 6, resource: { buffer: xInBuf } },
          { binding: 7, resource: { buffer: xOutBuf } },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.jacobiPipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(n / 64), 1, 1);
      pass.end();

      encoder.copyBufferToBuffer(xOutBuf, 0, readbackBuf, 0, n * 4);
      device.queue.submit([encoder.finish()]);

      await readbackBuf.mapAsync(GPU_MAP_READ);
      const mapped = new Float32Array(readbackBuf.getMappedRange().slice(0));
      readbackBuf.unmap();

      const xOut = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        xOut[i] = mapped[i] ?? 0;
      }
      return xOut;
    } finally {
      for (const buf of transientBuffers) {
        buf.destroy();
      }
    }
  }

  /**
   * Solve SPD linear system `A * x = b` using SA-AMG Preconditioned Conjugate Gradient,
   * returning backend metadata alongside the PCG solution.
   */
  public solvePcgAmg(A: CsrMatrix, b: Float64Array, options: PcgAmgOptions = {}): PcgAmgRunnerResult {
    const result = solvePcgAmgCpu(A, b, options);
    return {
      ...result,
      backend: "cpu",
      pipelines: [],
    };
  }

  /**
   * Solve SPD linear system `A * x = b` using WebGPU-accelerated SA-AMG Preconditioned
   * Conjugate Gradient (`csr_spmv` + `damped_jacobi_smooth`) when WebGPU is initialized,
   * falling back cleanly to CPU `solvePcgAmg` otherwise.
   */
  public async solvePcgAmgGpu(A: CsrMatrix, b: Float64Array, options: PcgAmgOptions = {}): Promise<PcgAmgSolveResult> {
    if (!this.isGpuInitialized) {
      return this.solvePcgAmg(A, b, options);
    }

    const n = A.n;
    const tol = options.tolerance ?? 1e-8;
    const maxIter = options.maxIterations ?? 1000;
    const x = options.x0 ? new Float64Array(options.x0) : new Float64Array(n);

    const bNorm = Math.sqrt(dotFloat64(b, b));
    if (bNorm === 0.0 || n === 0) {
      return {
        x,
        iterations: 0,
        residualNorm: 0.0,
        converged: true,
        backend: "webgpu",
        pipelines: ["csr_spmv", "damped_jacobi_smooth"],
      };
    }

    const amg = new SmoothedAggregationAmg(A, {
      ...options.amg,
      smoother: "jacobi",
    });
    const sweeps = amg.numSmootherSweeps;

    const vcycleGpu = async (lvlIdx: number, rhs: Float64Array): Promise<Float64Array> => {
      const level: AmgLevel = amg.levels[lvlIdx]!;
      const ln = level.A.n;
      let lx: Float64Array = new Float64Array(ln);

      if (lvlIdx === amg.levels.length - 1 || !level.P || !level.R) {
        amg.solveCoarsestLevel(level, rhs, lx);
        return lx;
      }

      // 1. Pre-smoothing on GPU via damped_jacobi_smooth
      for (let s = 0; s < sweeps; s++) {
        lx = await this.dampedJacobiSmoothGpu(level.A, level.invDiag, rhs, lx, level.omegaSmooth);
      }

      // 2. Residual res = rhs - A * lx on GPU via csr_spmv
      const ax = await this.spmvGpu(level.A, lx);
      for (let i = 0; i < ln; i++) {
        level.res[i] = rhs[i]! - ax[i]!;
      }

      // 3. Restrict to coarse grid
      const coarseRhs = level.coarseRhs!;
      spmvRect(level.R, level.res, coarseRhs);

      // 4. Coarse-grid correction
      const coarseSol = await vcycleGpu(lvlIdx + 1, coarseRhs);

      // 5. Prolongate: lx += P * coarseSol
      spmvRectAdd(level.P, coarseSol, lx);

      // 6. Post-smoothing on GPU via damped_jacobi_smooth
      for (let s = 0; s < sweeps; s++) {
        lx = await this.dampedJacobiSmoothGpu(level.A, level.invDiag, rhs, lx, level.omegaSmooth);
      }

      return lx;
    };

    const applyPrecondGpu = async (rVec: Float64Array): Promise<Float64Array> => {
      let maxAbs = 0.0;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(rVec[i]!);
        if (a > maxAbs) maxAbs = a;
      }
      if (maxAbs <= 1e-300) {
        return new Float64Array(n);
      }
      const invScale = 1.0 / maxAbs;
      const rScaled = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        rScaled[i] = rVec[i]! * invScale;
      }
      const zScaled = await vcycleGpu(0, rScaled);
      for (let i = 0; i < n; i++) {
        zScaled[i] = zScaled[i]! * maxAbs;
      }
      return zScaled;
    };

    const spmvScaledGpu = async (vec: Float64Array): Promise<Float64Array> => {
      let maxAbs = 0.0;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(vec[i]!);
        if (a > maxAbs) maxAbs = a;
      }
      if (maxAbs <= 1e-300) {
        return new Float64Array(n);
      }
      const invScale = 1.0 / maxAbs;
      const scaled = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        scaled[i] = vec[i]! * invScale;
      }
      const out = await this.spmvGpu(A, scaled);
      for (let i = 0; i < n; i++) {
        out[i] = out[i]! * maxAbs;
      }
      return out;
    };

    const Ax64 = new Float64Array(n);
    const r64 = new Float64Array(n);
    spmvCsr(A, x, Ax64);
    for (let i = 0; i < n; i++) r64[i] = b[i]! - Ax64[i]!;
    let relRes = Math.sqrt(dotFloat64(r64, r64)) / bNorm;

    if (relRes <= tol) {
      return {
        x,
        iterations: 0,
        residualNorm: relRes,
        converged: true,
        backend: "webgpu",
        pipelines: ["csr_spmv", "damped_jacobi_smooth"],
      };
    }

    let totalIters = 0;
    const innerTol = Math.max(tol, 1e-5);
    const maxOuter = tol < 1e-5 ? 6 : 2;

    for (let outer = 0; outer < maxOuter && totalIters < maxIter && relRes > tol; outer++) {
      let maxAbsR = 0.0;
      for (let i = 0; i < n; i++) {
        const a = Math.abs(r64[i]!);
        if (a > maxAbsR) maxAbsR = a;
      }
      if (maxAbsR <= 1e-300) break;

      const invRScale = 1.0 / maxAbsR;
      const rInner = new Float64Array(n);
      for (let i = 0; i < n; i++) rInner[i] = r64[i]! * invRScale;

      const rInnerNorm = Math.sqrt(dotFloat64(rInner, rInner));
      const delta = new Float64Array(n);
      const rPrev = new Float64Array(n);

      let z = await applyPrecondGpu(rInner);
      const p = new Float64Array(z);
      let rz = dotFloat64(rInner, z);
      let madeProgress = false;

      while (totalIters < maxIter) {
        totalIters++;
        const Ap = await spmvScaledGpu(p);
        const pAp = dotFloat64(p, Ap);
        if (!Number.isFinite(pAp) || pAp <= 1e-30) break;

        const alpha = rz / pAp;
        for (let i = 0; i < n; i++) {
          rPrev[i] = rInner[i]!;
          delta[i] = delta[i]! + alpha * p[i]!;
          rInner[i] = rInner[i]! - alpha * Ap[i]!;
        }
        madeProgress = true;

        const innerRel = Math.sqrt(dotFloat64(rInner, rInner)) / rInnerNorm;
        if (innerRel <= innerTol) break;

        z = await applyPrecondGpu(rInner);
        const rzNew = dotFloat64(rInner, z);
        if (!Number.isFinite(rz) || Math.abs(rz) <= 1e-30) break;

        // Polak-Ribiere Flexible PCG update
        let zDotDeltaR = 0.0;
        for (let i = 0; i < n; i++) {
          zDotDeltaR += z[i]! * (rInner[i]! - rPrev[i]!);
        }
        const beta = zDotDeltaR / rz;
        for (let i = 0; i < n; i++) {
          p[i] = z[i]! + beta * p[i]!;
        }
        rz = rzNew;
      }

      if (!madeProgress) break;

      for (let i = 0; i < n; i++) {
        x[i] = x[i]! + maxAbsR * delta[i]!;
      }

      spmvCsr(A, x, Ax64);
      for (let i = 0; i < n; i++) r64[i] = b[i]! - Ax64[i]!;
      const nextRelRes = Math.sqrt(dotFloat64(r64, r64)) / bNorm;
      if (nextRelRes >= relRes * 0.99 && nextRelRes > tol && outer > 0) {
        relRes = nextRelRes;
        break;
      }
      relRes = nextRelRes;
    }

    return {
      x,
      iterations: totalIters,
      residualNorm: relRes,
      converged: relRes <= tol,
      backend: "webgpu",
      pipelines: ["csr_spmv", "damped_jacobi_smooth"],
    };
  }

  /**
   * Release all allocated GPU buffers and reset WebGPU pipeline state.
   */
  public destroy(): void {
    for (const buf of this.allocatedBuffers) {
      buf.destroy();
    }
    this.allocatedBuffers.length = 0;

    this.spmvPipeline = null;
    this.jacobiPipeline = null;
    this.gpuDevice = null;
    this.gpuInitialized = false;
  }
}
