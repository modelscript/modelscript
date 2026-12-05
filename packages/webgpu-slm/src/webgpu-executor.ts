// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — WebGPU Compute Pipeline Executor & Unified Activation Allocator.
 *
 * Compiles compute pipelines for all 15 WGSL 1.0 kernels in `ALL_SLM_WGSL_SHADERS`,
 * allocates a single unified GPU activation buffer sized by `wasm.planActivationBuffers()`,
 * chunks command encoder submissions (`maxChunkMs = 40`), tracks `deviceLost` gracefully,
 * and dispatches core forward/backward/optimizer kernels.
 */

import { GPU_BUFFER_USAGE, validateWgslShaderSource } from "./ml/webgpu-zonotope-wgsl.js";
import type { ActivationPlanResult, SlmWasmHandle } from "./wasm-bridge.js";
import { ALL_SLM_WGSL_SHADERS } from "./wgsl/kernels.js";

export interface WebGpuBufferLike {
  readonly size?: number | undefined;
  destroy?(): void;
  mapAsync?(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange?(offset?: number, size?: number): ArrayBuffer;
  unmap?(): void;
}

export interface WebGpuShaderModuleLike {
  readonly label?: string | undefined;
}

export interface WebGpuComputePipelineLike {
  getBindGroupLayout(index: number): unknown;
}

export interface WebGpuBindGroupLike {
  readonly label?: string | undefined;
}

export interface WebGpuComputePassEncoderLike {
  setPipeline(pipeline: WebGpuComputePipelineLike): void;
  setBindGroup(index: number, bindGroup: WebGpuBindGroupLike): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

export interface WebGpuCommandEncoderLike {
  beginComputePass(descriptor?: { label?: string | undefined }): WebGpuComputePassEncoderLike;
  copyBufferToBuffer?(
    source: WebGpuBufferLike,
    sourceOffset: number,
    destination: WebGpuBufferLike,
    destinationOffset: number,
    size: number,
  ): void;
  finish(): unknown;
}

export interface WebGpuQueueLike {
  writeBuffer(
    buffer: WebGpuBufferLike,
    bufferOffset: number,
    data: ArrayBufferView | ArrayBuffer,
    dataOffset?: number,
    size?: number,
  ): void;
  submit(commandBuffers: unknown[]): void;
}

export interface WebGpuDeviceLike {
  readonly queue: WebGpuQueueLike;
  readonly lost?: Promise<unknown> | undefined;
  createShaderModule(descriptor: { label?: string | undefined; code: string }): WebGpuShaderModuleLike;
  createBuffer(descriptor: { label?: string | undefined; size: number; usage: number }): WebGpuBufferLike;
  createComputePipelineAsync(descriptor: {
    label?: string | undefined;
    layout: "auto";
    compute: { module: WebGpuShaderModuleLike; entryPoint: string };
  }): Promise<WebGpuComputePipelineLike>;
  createBindGroup(descriptor: {
    label?: string | undefined;
    layout: unknown;
    entries: { binding: number; resource: { buffer: WebGpuBufferLike } }[];
  }): WebGpuBindGroupLike;
  createCommandEncoder(descriptor?: { label?: string | undefined }): WebGpuCommandEncoderLike;
  destroy?: (() => void) | undefined;
}

export interface ActivationBufferPlanSpec {
  birth: readonly number[];
  death: readonly number[];
  sizes: readonly number[];
  align?: number | undefined;
}

export interface WebGpuExecutorOptions {
  /** Maximum elapsed milliseconds before an open command encoder chunk is flushed (default: 40). */
  maxChunkMs?: number | undefined;
  /** Optional activation lifetime plan used during initialization (defaults to minimal 4-tensor plan). */
  activationPlan?: ActivationBufferPlanSpec | undefined;
  /** Injectable monotonic clock in milliseconds (defaults to `performance.now` / `Date.now`). */
  clock?: (() => number) | undefined;
}

export interface WebGpuExecutorStats {
  compiledPipelines: number;
  pipelineNames: string[];
  activationBufferBytes: number;
  dispatchCount: number;
  chunkSubmitCount: number;
  totalDispatchMs: number;
  maxChunkMs: number;
  deviceLost: boolean;
  deviceLostReason: string | null;
  disposed: boolean;
}

export interface MatmulF32DispatchParams {
  m: number;
  n: number;
  k: number;
  matA: WebGpuBufferLike;
  matB: WebGpuBufferLike;
  matC: WebGpuBufferLike;
  transB?: boolean | undefined;
  alpha?: number | undefined;
  beta?: number | undefined;
  deferSubmit?: boolean | undefined;
}

export interface RmsNormDispatchParams {
  rows: number;
  dim: number;
  eps?: number | undefined;
  xIn: WebGpuBufferLike;
  gamma: WebGpuBufferLike;
  yOut: WebGpuBufferLike;
  deferSubmit?: boolean | undefined;
}

export interface AdamWDispatchParams {
  count: number;
  lr: number;
  beta1?: number | undefined;
  beta2?: number | undefined;
  eps?: number | undefined;
  weightDecay?: number | undefined;
  step?: number | undefined;
  weights: WebGpuBufferLike;
  grads: WebGpuBufferLike;
  moment1: WebGpuBufferLike;
  moment2: WebGpuBufferLike;
  deferSubmit?: boolean | undefined;
}

const DEFAULT_ACTIVATION_PLAN: ActivationBufferPlanSpec = {
  birth: [0, 0, 1, 2],
  death: [2, 1, 3, 3],
  sizes: [1024, 1024, 1024, 1024],
  align: 256,
};

function alignUp(value: number, align: number): number {
  const a = Math.max(1, align);
  return (value + a - 1) & ~(a - 1);
}

/**
 * WebGPU compute executor managing compiled WGSL pipelines, unified activation
 * memory allocation via `wasm.planActivationBuffers()`, chunked command encoder
 * submission (`maxChunkMs = 40`), and graceful `deviceLost` handling.
 */
export class WebGpuComputeExecutor {
  public readonly device: WebGpuDeviceLike;
  public readonly wasm: SlmWasmHandle;
  public readonly maxChunkMs: number;

  private readonly clock: () => number;
  private readonly initialPlanSpec: ActivationBufferPlanSpec;
  private readonly shaderModules = new Map<string, WebGpuShaderModuleLike>();
  private readonly pipelines = new Map<string, WebGpuComputePipelineLike>();
  private readonly ownedBuffers: WebGpuBufferLike[] = [];
  private pendingChunkUniforms: WebGpuBufferLike[] = [];

  private activationBuffer: WebGpuBufferLike | null = null;
  private activationPlanResult: ActivationPlanResult = { offsets: new Int32Array(0), peakBytes: 0 };
  private activeEncoder: WebGpuCommandEncoderLike | null = null;
  private chunkStartMs = 0;
  private batchDepth = 0;

  private dispatchCount = 0;
  private chunkSubmitCount = 0;
  private totalDispatchMs = 0;
  private deviceLost = false;
  private deviceLostReason: string | null = null;
  private disposed = false;

  constructor(device: WebGpuDeviceLike, wasm: SlmWasmHandle, options: WebGpuExecutorOptions = {}) {
    this.device = device;
    this.wasm = wasm;
    this.maxChunkMs = Math.max(1, options.maxChunkMs ?? 40);
    this.initialPlanSpec = options.activationPlan ?? DEFAULT_ACTIVATION_PLAN;
    this.clock =
      options.clock ??
      (() =>
        typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

    if (device.lost && typeof device.lost.then === "function") {
      device.lost.then(
        (info) => {
          this.deviceLost = true;
          this.deviceLostReason = this.formatLostInfo(info);
          this.activeEncoder = null;
        },
        (err) => {
          this.deviceLost = true;
          this.deviceLostReason = err instanceof Error ? err.message : String(err);
          this.activeEncoder = null;
        },
      );
    }
  }

  /**
   * Instantiates a `WebGpuComputeExecutor`, compiles all pipelines from
   * `ALL_SLM_WGSL_SHADERS`, and allocates the unified activation buffer.
   */
  public static async create(
    device: WebGpuDeviceLike,
    wasm: SlmWasmHandle,
    options: WebGpuExecutorOptions = {},
  ): Promise<WebGpuComputeExecutor> {
    const executor = new WebGpuComputeExecutor(device, wasm, options);
    await executor.initialize();
    return executor;
  }

  private formatLostInfo(info: unknown): string {
    if (info && typeof info === "object") {
      const rec = info as { reason?: unknown; message?: unknown };
      const reason = typeof rec["reason"] === "string" ? rec["reason"] : "lost";
      const message = typeof rec["message"] === "string" ? rec["message"] : "";
      return message ? `${reason}: ${message}` : reason;
    }
    return typeof info === "string" && info.length > 0 ? info : "device-lost";
  }

  /**
   * Compiles compute pipelines for every shader in `ALL_SLM_WGSL_SHADERS`
   * and allocates the unified activation buffer via `wasm.planActivationBuffers()`.
   */
  public async initialize(): Promise<void> {
    if (this.disposed || this.deviceLost) return;

    await this.compileAllPipelines();
    this.planAndAllocateActivations(
      this.initialPlanSpec.birth,
      this.initialPlanSpec.death,
      this.initialPlanSpec.sizes,
      this.initialPlanSpec.align ?? 256,
    );
  }

  private async compileAllPipelines(): Promise<void> {
    for (const [name, code] of Object.entries(ALL_SLM_WGSL_SHADERS)) {
      if (this.deviceLost || this.disposed) return;
      const validation = validateWgslShaderSource(code);
      if (!validation.valid || !validation.entryPoint) {
        throw new Error(`Invalid WGSL shader '${name}': ${validation.errors.join("; ")}`);
      }
      const mod = this.device.createShaderModule({ label: name, code });
      this.shaderModules.set(name, mod);
      const pipeline = await this.device.createComputePipelineAsync({
        label: name,
        layout: "auto",
        compute: {
          module: mod,
          entryPoint: validation.entryPoint,
        },
      });
      this.pipelines.set(name, pipeline);
    }
  }

  /**
   * Runs `wasm.planActivationBuffers()` and (re)allocates the unified GPU
   * activation buffer to `peakBytes` (aligned to 256 bytes).
   */
  public planAndAllocateActivations(
    birth: Int32Array | readonly number[],
    death: Int32Array | readonly number[],
    sizes: Int32Array | readonly number[],
    align = 256,
  ): ActivationPlanResult {
    const plan = this.wasm.planActivationBuffers(birth, death, sizes, align);
    this.activationPlanResult = plan;

    if (this.deviceLost || this.disposed) {
      return plan;
    }

    const byteSize = alignUp(Math.max(256, plan.peakBytes), 256);
    if (!this.activationBuffer || (this.activationBuffer.size !== undefined && this.activationBuffer.size < byteSize)) {
      this.activationBuffer?.destroy?.();
      this.activationBuffer = this.device.createBuffer({
        label: "slm-unified-activation-buffer",
        size: byteSize,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC | GPU_BUFFER_USAGE.COPY_DST,
      });
    }
    return plan;
  }

  public getActivationBuffer(): WebGpuBufferLike | null {
    return this.activationBuffer;
  }

  public getActivationPlan(): ActivationPlanResult {
    return this.activationPlanResult;
  }

  public getPipeline(name: string): WebGpuComputePipelineLike | undefined {
    return this.pipelines.get(name);
  }

  public isDeviceLost(): boolean {
    return this.deviceLost;
  }

  /**
   * Allocates a tracked GPU storage buffer and optionally uploads initial data.
   */
  public createStorageBuffer(label: string, sizeOrData: number | ArrayBufferView, extraUsage = 0): WebGpuBufferLike {
    const isView = typeof sizeOrData !== "number";
    const rawBytes = isView ? sizeOrData.byteLength : sizeOrData;
    const size = alignUp(Math.max(4, rawBytes), 4);
    const buf = this.device.createBuffer({
      label,
      size,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC | extraUsage,
    });
    if (isView && rawBytes > 0) {
      this.device.queue.writeBuffer(buf, 0, sizeOrData);
    }
    this.ownedBuffers.push(buf);
    return buf;
  }

  /**
   * Allocates a tracked `MAP_READ | COPY_DST` staging buffer for scalar readbacks.
   */
  public createReadbackBuffer(label: string, byteSize: number): WebGpuBufferLike {
    const size = alignUp(Math.max(4, byteSize), 4);
    const buf = this.device.createBuffer({
      label,
      size,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.ownedBuffers.push(buf);
    return buf;
  }

  /**
   * Compiles and registers an auxiliary WGSL 1.0 compute pipeline for this executor instance.
   */
  public async compileExtraPipeline(name: string, code: string): Promise<void> {
    if (this.deviceLost || this.disposed || this.pipelines.has(name)) return;
    const validation = validateWgslShaderSource(code);
    if (!validation.valid || !validation.entryPoint) {
      throw new Error(`Invalid WGSL shader '${name}': ${validation.errors.join("; ")}`);
    }
    const mod = this.device.createShaderModule({ label: name, code });
    this.shaderModules.set(name, mod);
    const pipeline = await this.device.createComputePipelineAsync({
      label: name,
      layout: "auto",
      compute: {
        module: mod,
        entryPoint: validation.entryPoint,
      },
    });
    this.pipelines.set(name, pipeline);
  }

  /**
   * Dispatches a compiled WGSL compute pipeline through the chunked command encoder.
   */
  public dispatchCompute(
    shaderName: string,
    uniformLabel: string,
    uniformData: ArrayBufferView,
    resourceBuffers: readonly WebGpuBufferLike[],
    workgroups: [number, number, number],
    deferSubmit = false,
  ): boolean {
    return this.dispatchKernel(shaderName, uniformLabel, uniformData, resourceBuffers, workgroups, deferSubmit);
  }

  /**
   * Enqueues a `copyBufferToBuffer` command onto the active command encoder.
   */
  public copyBufferToBuffer(
    source: WebGpuBufferLike,
    sourceOffset: number,
    destination: WebGpuBufferLike,
    destinationOffset: number,
    size: number,
  ): void {
    if (this.deviceLost || this.disposed) return;
    if (!this.activeEncoder) {
      this.activeEncoder = this.device.createCommandEncoder({ label: `slm-chunk-${this.chunkSubmitCount}` });
      this.chunkStartMs = this.clock();
    }
    this.activeEncoder.copyBufferToBuffer?.(source, sourceOffset, destination, destinationOffset, size);
  }

  /**
   * Executes multiple dispatches inside a single chunked batch, automatically
   * flushing command encoders whenever elapsed chunk duration hits `maxChunkMs`.
   */
  public async runChunkedBatch(fn: () => Promise<void> | void): Promise<void> {
    this.batchDepth++;
    try {
      await fn();
    } finally {
      this.batchDepth = Math.max(0, this.batchDepth - 1);
      if (this.batchDepth === 0) {
        this.flush();
      }
    }
  }

  /**
   * Submits any pending command encoder chunk to `device.queue.submit()` and
   * schedules transient uniform buffers for release once GPU work finishes.
   */
  public flush(): void {
    const toRelease = this.pendingChunkUniforms;
    this.pendingChunkUniforms = [];

    const destroyTransientUniforms = () => {
      for (let i = 0; i < toRelease.length; i++) {
        toRelease[i]!.destroy?.();
      }
    };

    if (!this.activeEncoder) {
      destroyTransientUniforms();
      return;
    }
    if (this.deviceLost || this.disposed) {
      this.activeEncoder = null;
      destroyTransientUniforms();
      return;
    }
    try {
      const cmdBuf = this.activeEncoder.finish();
      this.device.queue.submit([cmdBuf]);
      this.chunkSubmitCount++;

      const queueWithSync = this.device.queue as WebGpuQueueLike & { onSubmittedWorkDone?: () => Promise<void> };
      if (toRelease.length > 0) {
        if (typeof queueWithSync.onSubmittedWorkDone === "function") {
          void queueWithSync.onSubmittedWorkDone().then(destroyTransientUniforms, destroyTransientUniforms);
        } else {
          destroyTransientUniforms();
        }
      }
    } catch (err) {
      destroyTransientUniforms();
      this.handleDeviceError(err);
    } finally {
      this.activeEncoder = null;
    }
  }

  private createUniformBuffer(label: string, bytes: ArrayBufferView): WebGpuBufferLike {
    const size = alignUp(Math.max(16, bytes.byteLength), 16);
    const buf = this.device.createBuffer({
      label,
      size,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.device.queue.writeBuffer(buf, 0, bytes);
    this.pendingChunkUniforms.push(buf);
    return buf;
  }

  private handleDeviceError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (this.deviceLost || /lost|destroyed|disposed/i.test(msg)) {
      this.deviceLost = true;
      this.deviceLostReason ??= msg;
    }
    this.activeEncoder = null;
  }

  private dispatchKernel(
    shaderName: string,
    uniformLabel: string,
    uniformData: ArrayBufferView,
    resourceBuffers: readonly WebGpuBufferLike[],
    workgroups: [number, number, number],
    deferSubmit: boolean,
  ): boolean {
    if (this.deviceLost || this.disposed) {
      return false;
    }

    const pipeline = this.pipelines.get(shaderName);
    if (!pipeline) {
      throw new Error(`Compute pipeline '${shaderName}' is not compiled. Call initialize() first.`);
    }

    const t0 = this.clock();
    try {
      const uniformBuf = this.createUniformBuffer(uniformLabel, uniformData);
      const entries: { binding: number; resource: { buffer: WebGpuBufferLike } }[] = [
        { binding: 0, resource: { buffer: uniformBuf } },
      ];
      for (let i = 0; i < resourceBuffers.length; i++) {
        entries.push({ binding: i + 1, resource: { buffer: resourceBuffers[i]! } });
      }

      const bindGroup = this.device.createBindGroup({
        label: `${shaderName}-bg`,
        layout: pipeline.getBindGroupLayout(0),
        entries,
      });

      if (!this.activeEncoder) {
        this.activeEncoder = this.device.createCommandEncoder({ label: `slm-chunk-${this.chunkSubmitCount}` });
        this.chunkStartMs = this.clock();
      }

      const pass = this.activeEncoder.beginComputePass({ label: shaderName });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(workgroups[0], workgroups[1], workgroups[2]);
      pass.end();

      this.dispatchCount++;
      const now = this.clock();
      this.totalDispatchMs += Math.max(0, now - t0);

      const shouldAutoFlush = !deferSubmit && this.batchDepth === 0;
      const chunkExpired = now - this.chunkStartMs >= this.maxChunkMs;
      if (shouldAutoFlush || chunkExpired) {
        this.flush();
      }
      return true;
    } catch (err) {
      this.handleDeviceError(err);
      return false;
    }
  }

  /**
   * Dispatches `GEMM_F32_WGSL`: `C[M, N] = alpha * (A * B) + beta * C`.
   */
  public async dispatchMatmulF32(params: MatmulF32DispatchParams): Promise<boolean> {
    if (params.m <= 0 || params.n <= 0 || params.k <= 0) return false;

    const uniformBuf = new ArrayBuffer(32);
    const u32 = new Uint32Array(uniformBuf);
    const f32 = new Float32Array(uniformBuf);
    u32[0] = params.m >>> 0;
    u32[1] = params.n >>> 0;
    u32[2] = params.k >>> 0;
    u32[3] = params.transB ? 1 : 0;
    f32[4] = params.alpha ?? 1.0;
    f32[5] = params.beta ?? 0.0;
    u32[6] = 0;
    u32[7] = 0;

    return this.dispatchKernel(
      "GEMM_F32_WGSL",
      "gemm-f32-params",
      new Uint8Array(uniformBuf),
      [params.matA, params.matB, params.matC],
      [Math.ceil(params.n / 16), Math.ceil(params.m / 16), 1],
      params.deferSubmit ?? false,
    );
  }

  /**
   * Dispatches `RMSNORM_FWD_WGSL`: `y[r, d] = (x[r, d] / rms(x[r, :])) * gamma[d]`.
   */
  public async dispatchRmsNorm(params: RmsNormDispatchParams): Promise<boolean> {
    if (params.rows <= 0 || params.dim <= 0) return false;

    const uniformBuf = new ArrayBuffer(16);
    const u32 = new Uint32Array(uniformBuf);
    const f32 = new Float32Array(uniformBuf);
    u32[0] = params.rows >>> 0;
    u32[1] = params.dim >>> 0;
    f32[2] = params.eps ?? 1e-5;
    u32[3] = 0;

    return this.dispatchKernel(
      "RMSNORM_FWD_WGSL",
      "rmsnorm-params",
      new Uint8Array(uniformBuf),
      [params.xIn, params.gamma, params.yOut],
      [params.rows, 1, 1],
      params.deferSubmit ?? false,
    );
  }

  /**
   * Dispatches `ADAMW_STEP_WGSL` decoupled AdamW optimizer update.
   */
  public async dispatchAdamW(params: AdamWDispatchParams): Promise<boolean> {
    if (params.count <= 0) return false;

    const beta1 = params.beta1 ?? 0.9;
    const beta2 = params.beta2 ?? 0.999;
    const step = Math.max(1, params.step ?? 1);
    const bc1 = 1.0 - Math.pow(beta1, step);
    const bc2 = 1.0 - Math.pow(beta2, step);

    const uniformBuf = new ArrayBuffer(32);
    const u32 = new Uint32Array(uniformBuf);
    const f32 = new Float32Array(uniformBuf);
    u32[0] = params.count >>> 0;
    f32[1] = params.lr;
    f32[2] = beta1;
    f32[3] = beta2;
    f32[4] = params.eps ?? 1e-8;
    f32[5] = params.weightDecay ?? 0.01;
    f32[6] = bc1;
    f32[7] = bc2;

    return this.dispatchKernel(
      "ADAMW_STEP_WGSL",
      "adamw-params",
      new Uint8Array(uniformBuf),
      [params.weights, params.grads, params.moment1, params.moment2],
      [Math.ceil(params.count / 64), 1, 1],
      params.deferSubmit ?? false,
    );
  }

  public getStats(): WebGpuExecutorStats {
    return {
      compiledPipelines: this.pipelines.size,
      pipelineNames: Array.from(this.pipelines.keys()),
      activationBufferBytes: this.activationPlanResult.peakBytes,
      dispatchCount: this.dispatchCount,
      chunkSubmitCount: this.chunkSubmitCount,
      totalDispatchMs: this.totalDispatchMs,
      maxChunkMs: this.maxChunkMs,
      deviceLost: this.deviceLost,
      deviceLostReason: this.deviceLostReason,
      disposed: this.disposed,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.flush();
    this.disposed = true;
    this.activationBuffer?.destroy?.();
    this.activationBuffer = null;
    for (let i = 0; i < this.ownedBuffers.length; i++) {
      this.ownedBuffers[i]!.destroy?.();
    }
    this.ownedBuffers.length = 0;
    for (let i = 0; i < this.pendingChunkUniforms.length; i++) {
      this.pendingChunkUniforms[i]!.destroy?.();
    }
    this.pendingChunkUniforms.length = 0;
    this.pipelines.clear();
    this.shaderModules.clear();
  }
}
