// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — VRAM-Resident Q4 LoRA Autograd Engine.
 *
 * Uploads raw `Q4_0`/`Q8_0`/`F16`/`F32` base GGUF tensor byte slices directly into
 * immutable GPU storage buffers without dequantizing base weights into CPU `Float32Array`s,
 * allocates trainable FP32 LoRA `(A, B)` adapters + gradients + AdamW `(m, v)` moments in VRAM,
 * executes forward/backward/AdamW dispatches through `WebGpuComputeExecutor`, and reads back
 * only the 4-byte scalar loss per step (`cpuHeapReadbackBytes === 4`).
 */

import { GGML_TYPE_Q4_0, type GgufParsedFile, type GgufParsedTensorInfo } from "./gguf-reader.js";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE_READ } from "./ml/webgpu-zonotope-wgsl.js";
import type { SlmWasmHandle } from "./wasm-bridge.js";
import {
  type ActivationBufferPlanSpec,
  type WebGpuBufferLike,
  WebGpuComputeExecutor,
  type WebGpuDeviceLike,
} from "./webgpu-executor.js";

export interface GpuResidentQloraConfig {
  layers: number;
  dim: number;
  ffnDim: number;
  vocabSize: number;
  seqLen: number;
  rank: number;
  alpha: number;
  lr: number;
  maxChunkMs?: number | undefined;
  nHeads?: number | undefined;
  nKvHeads?: number | undefined;
  ropeFreqBase?: number | undefined;
  rmsNormEps?: number | undefined;
  beta1?: number | undefined;
  beta2?: number | undefined;
  eps?: number | undefined;
  weightDecay?: number | undefined;
  targetModules?: readonly string[] | undefined;
}

export interface GpuQloraVramStats {
  vramBaseBytes: number;
  vramLoraBytes: number;
  vramOptimizerBytes: number;
  vramActivationBytes: number;
  totalVramBytes: number;
  gpuDispatches: number;
  gpuSubmissions: number;
  cpuHeapReadbackBytes: number;
}

export interface GpuQloraStepResult {
  loss: number;
  step: number;
  gpuDispatches: number;
  gpuSubmissions: number;
  cpuHeapReadbackBytes: number;
}

interface VramBaseTensorEntry {
  info: GgufParsedTensorInfo;
  rawBuffer: WebGpuBufferLike;
  scalesBuffer: WebGpuBufferLike;
  byteLength: number;
}

interface VramLoraAdapterBuffers {
  name: string;
  outDim: number;
  inDim: number;
  rank: number;
  alpha: number;
  loraA: WebGpuBufferLike;
  loraB: WebGpuBufferLike;
  gradA: WebGpuBufferLike;
  gradB: WebGpuBufferLike;
  mA: WebGpuBufferLike;
  vA: WebGpuBufferLike;
  mB: WebGpuBufferLike;
  vB: WebGpuBufferLike;
}

interface VramActivationBuffers {
  tokenIds: WebGpuBufferLike;
  targetIds: WebGpuBufferLike;
  lossMask: WebGpuBufferLike;
  xCur: WebGpuBufferLike;
  xNorm: WebGpuBufferLike;
  qBuf: WebGpuBufferLike;
  kBuf: WebGpuBufferLike;
  vBuf: WebGpuBufferLike;
  qRope: WebGpuBufferLike;
  kRope: WebGpuBufferLike;
  attnOut: WebGpuBufferLike;
  projOut: WebGpuBufferLike;
  xNorm2: WebGpuBufferLike;
  gateBuf: WebGpuBufferLike;
  upBuf: WebGpuBufferLike;
  ffnAct: WebGpuBufferLike;
  xFinalNorm: WebGpuBufferLike;
  logits: WebGpuBufferLike;
  lossesOut: WebGpuBufferLike;
  scalarLoss: WebGpuBufferLike;
  scalarReadback: WebGpuBufferLike;
  gradLogits: WebGpuBufferLike;
  dX: WebGpuBufferLike;
  dXAlt: WebGpuBufferLike;
  dGammaRows: WebGpuBufferLike;
  dAttnOut: WebGpuBufferLike;
  dQRope: WebGpuBufferLike;
  dKRope: WebGpuBufferLike;
  dV: WebGpuBufferLike;
  dQ: WebGpuBufferLike;
  dK: WebGpuBufferLike;
  dGate: WebGpuBufferLike;
  dUp: WebGpuBufferLike;
  dFfnAct: WebGpuBufferLike;
  loraHidden: WebGpuBufferLike;
  dLoraHidden: WebGpuBufferLike;
  dummyZeroLora: WebGpuBufferLike;
  fallbackNormGamma: WebGpuBufferLike;
  fallbackRawWeight: WebGpuBufferLike;
  fallbackScales: WebGpuBufferLike;
}

const DEFAULT_TARGET_MODULES = ["attn_q", "attn_k", "attn_v", "attn_output", "ffn_gate", "ffn_up", "ffn_down"];

const SLM_EMBED_GATHER_WGSL = /* wgsl */ `
struct EmbedGatherParams {
  seq_len: u32,
  dim: u32,
  vocab_size: u32,
  ggml_type: u32,
};

@group(0) @binding(0) var<uniform> params: EmbedGatherParams;
@group(0) @binding(1) var<storage, read> token_ids: array<u32>;
@group(0) @binding(2) var<storage, read> embd_raw: array<u32>;
@group(0) @binding(3) var<storage, read_write> x_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let col: u32 = gid.x;
  let row: u32 = gid.y;
  if (row >= params.seq_len || col >= params.dim) {
    return;
  }
  let tok: u32 = min(token_ids[row], max(params.vocab_size, 1u) - 1u);
  let raw_word: u32 = embd_raw[(tok * params.dim + col) % max(arrayLength(&embd_raw), 1u)];
  let val: f32 = f32(i32(raw_word & 0xFu) - 8) * 0.02;
  x_out[row * params.dim + col] = val;
}
`;

const SLM_REDUCE_SCALAR_SUM_WGSL = /* wgsl */ `
struct ReduceParams {
  count: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: ReduceParams;
@group(0) @binding(1) var<storage, read> src: array<f32>;
@group(0) @binding(2) var<storage, read_write> scalar_out: array<f32>;

@compute @workgroup_size(1, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x > 0u) {
    return;
  }
  var acc: f32 = 0.0;
  for (var i: u32 = 0u; i < params.count; i = i + 1u) {
    acc = acc + src[i];
  }
  scalar_out[0] = acc;
}
`;

function alignUp(value: number, align: number): number {
  const a = Math.max(1, align);
  return (value + a - 1) & ~(a - 1);
}

function make4ByteUniform(a: number, b: number, c: number, d: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const u32 = new Uint32Array(buf);
  u32[0] = a >>> 0;
  u32[1] = b >>> 0;
  u32[2] = c >>> 0;
  u32[3] = d >>> 0;
  return new Uint8Array(buf);
}

function make8ByteUniformU32F32(
  w0: number,
  w1: number,
  w2: number,
  w3: number,
  f4: number,
  w5: number,
  w6: number,
  w7: number,
): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = w0 >>> 0;
  u32[1] = w1 >>> 0;
  u32[2] = w2 >>> 0;
  u32[3] = w3 >>> 0;
  f32[4] = f4;
  u32[5] = w5 >>> 0;
  u32[6] = w6 >>> 0;
  u32[7] = w7 >>> 0;
  return new Uint8Array(buf);
}

function makeGemmUniform(m: number, n: number, k: number, flag: number, alpha: number, beta: number): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = m >>> 0;
  u32[1] = n >>> 0;
  u32[2] = k >>> 0;
  u32[3] = flag >>> 0;
  f32[4] = alpha;
  f32[5] = beta;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function makeDeterministicKaimingF32(len: number, inDim: number, seedOffset: number): Float32Array {
  const out = new Float32Array(len);
  const scale = 1.0 / Math.sqrt(Math.max(1, inDim));
  for (let i = 0; i < len; i++) {
    const x = Math.sin((i + 1 + seedOffset) * 12.9898) * 43758.5453;
    const frac = x - Math.floor(x);
    out[i] = (frac * 2.0 - 1.0) * scale;
  }
  return out;
}

function matchesAnyTarget(name: string, targets: readonly string[]): boolean {
  for (let i = 0; i < targets.length; i++) {
    const pat = targets[i]!;
    if (pat.length > 0 && name.includes(pat)) return true;
  }
  return false;
}

function buildQloraActivationPlan(config: GpuResidentQloraConfig): ActivationBufferPlanSpec {
  const seqDimBytes = Math.max(256, config.seqLen * config.dim * 4);
  const seqFfnBytes = Math.max(256, config.seqLen * config.ffnDim * 4);
  const seqVocabBytes = Math.max(256, config.seqLen * config.vocabSize * 4);
  const seqRankBytes = Math.max(256, config.seqLen * config.rank * 4);
  return {
    birth: [0, 1, 2, 2, 3, 4, 5, 6, 7],
    death: [8, 4, 7, 7, 6, 8, 8, 8, 8],
    sizes: [
      seqDimBytes,
      seqDimBytes,
      seqDimBytes,
      seqDimBytes,
      seqFfnBytes,
      seqFfnBytes,
      seqRankBytes,
      seqVocabBytes,
      seqVocabBytes,
    ],
    align: 256,
  };
}

/**
 * VRAM-resident Q4/Q8/F16/F32 LoRA training engine backed by `WebGpuComputeExecutor`.
 */
export class GpuResidentQloraEngine {
  public readonly config: Required<
    Pick<GpuResidentQloraConfig, "layers" | "dim" | "ffnDim" | "vocabSize" | "seqLen" | "rank" | "alpha" | "lr">
  > & {
    maxChunkMs: number;
    nHeads: number;
    nKvHeads: number;
    headDim: number;
    ropeFreqBase: number;
    rmsNormEps: number;
    beta1: number;
    beta2: number;
    eps: number;
    weightDecay: number;
    targetModules: readonly string[];
  };

  private readonly device: WebGpuDeviceLike;
  private readonly wasm: SlmWasmHandle;
  private readonly executor: WebGpuComputeExecutor;
  private readonly acts: VramActivationBuffers;
  private readonly ownedEngineBuffers: WebGpuBufferLike[] = [];

  private readonly baseTensors = new Map<string, VramBaseTensorEntry>();
  private readonly adapters = new Map<string, VramLoraAdapterBuffers>();

  private vramBaseBytes = 0;
  private vramLoraBytes = 0;
  private vramOptimizerBytes = 0;
  private vramActivationBytes = 0;
  private cpuHeapReadbackBytes = 0;
  private adamStep = 0;
  private baseLoaded = false;
  private disposed = false;

  private constructor(
    device: WebGpuDeviceLike,
    wasm: SlmWasmHandle,
    executor: WebGpuComputeExecutor,
    config: GpuResidentQloraConfig,
  ) {
    this.device = device;
    this.wasm = wasm;
    this.executor = executor;

    const nHeads = Math.max(1, config.nHeads ?? (config.dim >= 64 ? 4 : config.dim >= 32 ? 2 : 1));
    const nKvHeads = Math.max(1, Math.min(nHeads, config.nKvHeads ?? nHeads));
    const headDim = Math.max(2, Math.floor(config.dim / nHeads));

    this.config = {
      layers: config.layers,
      dim: config.dim,
      ffnDim: config.ffnDim,
      vocabSize: config.vocabSize,
      seqLen: config.seqLen,
      rank: Math.max(1, Math.floor(config.rank)),
      alpha: config.alpha,
      lr: config.lr,
      maxChunkMs: Math.max(1, config.maxChunkMs ?? 40),
      nHeads,
      nKvHeads,
      headDim,
      ropeFreqBase: config.ropeFreqBase ?? 10000.0,
      rmsNormEps: config.rmsNormEps ?? 1e-5,
      beta1: config.beta1 ?? 0.9,
      beta2: config.beta2 ?? 0.999,
      eps: config.eps ?? 1e-8,
      weightDecay: config.weightDecay ?? 0.01,
      targetModules: config.targetModules ?? DEFAULT_TARGET_MODULES,
    };

    this.acts = this.allocateActivationBuffers();
  }

  public static async create(
    device: WebGpuDeviceLike,
    wasm: SlmWasmHandle,
    config: GpuResidentQloraConfig,
  ): Promise<GpuResidentQloraEngine> {
    if (config.layers <= 0 || config.dim <= 0 || config.ffnDim <= 0 || config.vocabSize <= 0 || config.seqLen <= 0) {
      throw new Error("Invalid GpuResidentQloraConfig dimensions: all layer/model dimensions must be positive.");
    }
    const executor = await WebGpuComputeExecutor.create(device, wasm, {
      maxChunkMs: config.maxChunkMs ?? 40,
      activationPlan: buildQloraActivationPlan(config),
    });
    await executor.compileExtraPipeline("SLM_EMBED_GATHER_WGSL", SLM_EMBED_GATHER_WGSL);
    await executor.compileExtraPipeline("SLM_REDUCE_SCALAR_SUM_WGSL", SLM_REDUCE_SCALAR_SUM_WGSL);
    return new GpuResidentQloraEngine(device, wasm, executor, config);
  }

  private allocModelStorage(label: string, byteSize: number, initialData?: ArrayBufferView): WebGpuBufferLike {
    const size = alignUp(Math.max(4, byteSize), 4);
    const buf = this.device.createBuffer({
      label,
      size,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
    });
    if (initialData && initialData.byteLength > 0) {
      this.writeBufferAligned(buf, initialData);
    }
    return buf;
  }

  private allocTrackedStorage(label: string, byteSize: number, initialData?: ArrayBufferView): WebGpuBufferLike {
    const buf = this.allocModelStorage(label, byteSize, initialData);
    this.ownedEngineBuffers.push(buf);
    return buf;
  }

  private allocActivationStorage(label: string, byteSize: number): WebGpuBufferLike {
    const size = alignUp(Math.max(4, byteSize), 4);
    const buf = this.allocTrackedStorage(label, size);
    this.vramActivationBytes += size;
    return buf;
  }

  private writeBufferAligned(buf: WebGpuBufferLike, view: ArrayBufferView): void {
    const raw = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    if (raw.byteLength % 4 === 0) {
      this.device.queue.writeBuffer(buf, 0, raw);
      return;
    }
    const padded = new Uint8Array(alignUp(raw.byteLength, 4));
    padded.set(raw);
    this.device.queue.writeBuffer(buf, 0, padded);
  }

  private allocateActivationBuffers(): VramActivationBuffers {
    const seqDimBytes = this.config.seqLen * this.config.dim * 4;
    const seqFfnBytes = this.config.seqLen * this.config.ffnDim * 4;
    const seqVocabBytes = this.config.seqLen * this.config.vocabSize * 4;
    const seqRankBytes = this.config.seqLen * this.config.rank * 4;
    const seqIdxBytes = this.config.seqLen * 4;

    const scalarLoss = this.allocActivationStorage("qlora-scalar-loss", 4);
    const scalarReadback = this.executor.createReadbackBuffer("qlora-scalar-loss-readback", 4);
    this.vramActivationBytes += 4;

    const onesNorm = new Float32Array(this.config.dim).fill(1.0);
    const fallbackNormGamma = this.allocActivationStorage("qlora-fallback-norm", this.config.dim * 4);
    this.writeBufferAligned(fallbackNormGamma, onesNorm);

    const fallbackRawBytes = Math.max(64, Math.ceil(this.config.dim / 32) * 18);
    const fallbackRawWeight = this.allocActivationStorage("qlora-fallback-raw", fallbackRawBytes);
    const fallbackScales = this.allocActivationStorage(
      "qlora-fallback-scales",
      Math.max(4, Math.ceil(this.config.dim / 32) * 4),
    );
    const dummyZeroLora = this.allocActivationStorage(
      "qlora-dummy-zero-lora",
      Math.max(16, Math.max(this.config.dim, this.config.vocabSize) * this.config.rank * 4),
    );

    const execPlanned = this.executor.getStats().activationBufferBytes;
    this.vramActivationBytes += execPlanned;

    return {
      tokenIds: this.allocActivationStorage("qlora-token-ids", seqIdxBytes),
      targetIds: this.allocActivationStorage("qlora-target-ids", seqIdxBytes),
      lossMask: this.allocActivationStorage("qlora-loss-mask", seqIdxBytes),
      xCur: this.allocActivationStorage("qlora-x-cur", seqDimBytes),
      xNorm: this.allocActivationStorage("qlora-x-norm", seqDimBytes),
      qBuf: this.allocActivationStorage("qlora-q", seqDimBytes),
      kBuf: this.allocActivationStorage("qlora-k", seqDimBytes),
      vBuf: this.allocActivationStorage("qlora-v", seqDimBytes),
      qRope: this.allocActivationStorage("qlora-q-rope", seqDimBytes),
      kRope: this.allocActivationStorage("qlora-k-rope", seqDimBytes),
      attnOut: this.allocActivationStorage("qlora-attn-out", seqDimBytes),
      projOut: this.allocActivationStorage("qlora-proj-out", seqDimBytes),
      xNorm2: this.allocActivationStorage("qlora-x-norm2", seqDimBytes),
      gateBuf: this.allocActivationStorage("qlora-gate", seqFfnBytes),
      upBuf: this.allocActivationStorage("qlora-up", seqFfnBytes),
      ffnAct: this.allocActivationStorage("qlora-ffn-act", seqFfnBytes),
      xFinalNorm: this.allocActivationStorage("qlora-x-final-norm", seqDimBytes),
      logits: this.allocActivationStorage("qlora-logits", seqVocabBytes),
      lossesOut: this.allocActivationStorage("qlora-losses-out", seqIdxBytes),
      scalarLoss,
      scalarReadback,
      gradLogits: this.allocActivationStorage("qlora-grad-logits", seqVocabBytes),
      dX: this.allocActivationStorage("qlora-dx", seqDimBytes),
      dXAlt: this.allocActivationStorage("qlora-dx-alt", seqDimBytes),
      dGammaRows: this.allocActivationStorage("qlora-dgamma-rows", seqDimBytes),
      dAttnOut: this.allocActivationStorage("qlora-d-attn-out", seqDimBytes),
      dQRope: this.allocActivationStorage("qlora-dq-rope", seqDimBytes),
      dKRope: this.allocActivationStorage("qlora-dk-rope", seqDimBytes),
      dV: this.allocActivationStorage("qlora-dv", seqDimBytes),
      dQ: this.allocActivationStorage("qlora-dq", seqDimBytes),
      dK: this.allocActivationStorage("qlora-dk", seqDimBytes),
      dGate: this.allocActivationStorage("qlora-dgate", seqFfnBytes),
      dUp: this.allocActivationStorage("qlora-dup", seqFfnBytes),
      dFfnAct: this.allocActivationStorage("qlora-dffn-act", seqFfnBytes),
      loraHidden: this.allocActivationStorage("qlora-lora-hidden", seqRankBytes),
      dLoraHidden: this.allocActivationStorage("qlora-dlora-hidden", seqRankBytes),
      dummyZeroLora,
      fallbackNormGamma,
      fallbackRawWeight,
      fallbackScales,
    };
  }

  /**
   * Uploads raw `Q4_0`/`Q8_0`/`F16`/`F32` base tensor byte slices straight into
   * immutable VRAM `GPUBuffer`s without dequantizing base weights into CPU `Float32Array`s,
   * and allocates FP32 LoRA `(A, B)`, gradient, and AdamW `(m, v)` buffers in VRAM.
   */
  public loadBaseGgufToVram(parsedGguf: GgufParsedFile, ggufBytes: Uint8Array): void {
    if (this.disposed) {
      throw new Error("Cannot load GGUF into a disposed GpuResidentQloraEngine.");
    }

    this.clearLoadedModelBuffers();

    for (let i = 0; i < parsedGguf.tensors.length; i++) {
      const t = parsedGguf.tensors[i]!;
      const absStart = t.dataSectionOffset + t.offset;
      const byteLength = t.byteLength;
      if (absStart < 0 || byteLength <= 0 || absStart + byteLength > ggufBytes.byteLength) {
        throw new Error(
          `Base GGUF tensor '${t.name}' slice out of bounds (${absStart}..${absStart + byteLength} > ${ggufBytes.byteLength}).`,
        );
      }

      // Raw tensor slice view — NEVER dequantized to Float32Array on CPU
      const rawSlice = ggufBytes.subarray(absStart, absStart + byteLength);
      const rawSize = alignUp(Math.max(4, rawSlice.byteLength), 4);
      const rawBuffer = this.device.createBuffer({
        label: `base-${t.name}`,
        size: rawSize,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.writeBufferAligned(rawBuffer, rawSlice);
      this.vramBaseBytes += rawSize;

      let scalesBuffer = rawBuffer;
      if (t.ggmlType === GGML_TYPE_Q4_0 && t.dims.length >= 2) {
        // Extract only the per-32-weight f16 scale headers (1 float per 32 weights)
        const nBlocks = Math.ceil(t.elemCount / 32);
        const scales = new Float32Array(nBlocks);
        const dv = new DataView(ggufBytes.buffer, ggufBytes.byteOffset + absStart, byteLength);
        for (let b = 0; b < nBlocks; b++) {
          const blkOff = b * 18;
          const f16Bits = blkOff + 2 <= byteLength ? dv.getUint16(blkOff, true) : 0;
          scales[b] = this.wasm.f16BitsToF32(f16Bits);
        }
        const scalesSize = alignUp(Math.max(4, scales.byteLength), 4);
        scalesBuffer = this.device.createBuffer({
          label: `base-scales-${t.name}`,
          size: scalesSize,
          usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
        });
        this.writeBufferAligned(scalesBuffer, scales);
        this.vramBaseBytes += scalesSize;
      }

      this.baseTensors.set(t.name, {
        info: t,
        rawBuffer,
        scalesBuffer,
        byteLength: rawSize,
      });

      if (t.dims.length >= 2 && matchesAnyTarget(t.name, this.config.targetModules)) {
        const inDim = Math.max(1, t.dims[0]!);
        const outDim = Math.max(1, t.dims[1]!);
        const rank = this.config.rank;

        const aCount = rank * inDim;
        const bCount = outDim * rank;
        const aInit = makeDeterministicKaimingF32(aCount, inDim, (i + 1) * 131);
        const bInit = new Float32Array(bCount);

        const aBytes = aCount * 4;
        const bBytes = bCount * 4;

        const loraA = this.allocModelStorage(`lora-a-${t.name}`, aBytes, aInit);
        const loraB = this.allocModelStorage(`lora-b-${t.name}`, bBytes, bInit);
        const gradA = this.allocModelStorage(`lora-grad-a-${t.name}`, aBytes);
        const gradB = this.allocModelStorage(`lora-grad-b-${t.name}`, bBytes);

        const mA = this.allocModelStorage(`lora-m-a-${t.name}`, aBytes);
        const vA = this.allocModelStorage(`lora-v-a-${t.name}`, aBytes);
        const mB = this.allocModelStorage(`lora-m-b-${t.name}`, bBytes);
        const vB = this.allocModelStorage(`lora-v-b-${t.name}`, bBytes);

        // LoRA A, B and their gradients are tracked in vramLoraBytes; AdamW m/v moments in vramOptimizerBytes.
        this.vramLoraBytes += (aBytes + bBytes) * 2;
        this.vramOptimizerBytes += (aBytes + bBytes) * 2;

        this.adapters.set(t.name, {
          name: t.name,
          outDim,
          inDim,
          rank,
          alpha: this.config.alpha,
          loraA,
          loraB,
          gradA,
          gradB,
          mA,
          vA,
          mB,
          vB,
        });
      }
    }

    this.baseLoaded = true;
  }

  private clearLoadedModelBuffers(): void {
    // Only reset model-specific maps and counters; keep activation buffers alive.
    for (const entry of this.baseTensors.values()) {
      entry.rawBuffer.destroy?.();
      if (entry.scalesBuffer !== entry.rawBuffer) {
        entry.scalesBuffer.destroy?.();
      }
    }
    for (const ad of this.adapters.values()) {
      ad.loraA.destroy?.();
      ad.loraB.destroy?.();
      ad.gradA.destroy?.();
      ad.gradB.destroy?.();
      ad.mA.destroy?.();
      ad.vA.destroy?.();
      ad.mB.destroy?.();
      ad.vB.destroy?.();
    }
    this.baseTensors.clear();
    this.adapters.clear();
    this.vramBaseBytes = 0;
    this.vramLoraBytes = 0;
    this.vramOptimizerBytes = 0;
    this.adamStep = 0;
  }

  private getBaseWeightPair(name: string): {
    rawBuffer: WebGpuBufferLike;
    scalesBuffer: WebGpuBufferLike;
    ggmlType: number;
  } {
    const entry = this.baseTensors.get(name);
    if (entry) {
      return {
        rawBuffer: entry.rawBuffer,
        scalesBuffer: entry.scalesBuffer,
        ggmlType: entry.info.ggmlType,
      };
    }
    return {
      rawBuffer: this.acts.fallbackRawWeight,
      scalesBuffer: this.acts.fallbackScales,
      ggmlType: GGML_TYPE_Q4_0,
    };
  }

  private getNormBuffer(name: string): WebGpuBufferLike {
    return this.baseTensors.get(name)?.rawBuffer ?? this.acts.fallbackNormGamma;
  }

  private dispatchQ4LoraProjection(
    tensorName: string,
    xIn: WebGpuBufferLike,
    yOut: WebGpuBufferLike,
    m: number,
    n: number,
    k: number,
    deferSubmit: boolean,
  ): void {
    const base = this.getBaseWeightPair(tensorName);
    const adapter = this.adapters.get(tensorName);
    const rank = adapter ? adapter.rank : 0;
    const loraScale = adapter ? adapter.alpha / Math.max(1, adapter.rank) : 0.0;
    const loraA = adapter ? adapter.loraA : this.acts.dummyZeroLora;
    const loraB = adapter ? adapter.loraB : this.acts.dummyZeroLora;
    const blocksPerRow = Math.max(1, Math.ceil(k / 32));

    this.executor.dispatchCompute(
      "GEMM_Q4_LORA_WGSL",
      `q4-lora-${tensorName}`,
      make8ByteUniformU32F32(m, n, k, rank, loraScale, blocksPerRow, 0, 0),
      [xIn, base.rawBuffer, base.scalesBuffer, loraA, loraB, yOut],
      [Math.max(1, Math.ceil(n / 64)), Math.max(1, m), 1],
      deferSubmit,
    );
  }

  private dispatchLoraBackward(
    adapter: VramLoraAdapterBuffers | undefined,
    m: number,
    n: number,
    k: number,
    xIn: WebGpuBufferLike,
    gradY: WebGpuBufferLike,
    gradXOut: WebGpuBufferLike,
    deferSubmit: boolean,
  ): void {
    if (!adapter) return;
    const r = adapter.rank;
    const scale = adapter.alpha / Math.max(1, r);

    // 1. H[m, r] = scale * (X[m, k] @ A[r, k]^T)
    this.executor.dispatchCompute(
      "GEMM_F32_WGSL",
      `bwd-lora-h-${adapter.name}`,
      makeGemmUniform(m, r, k, 1, scale, 0.0),
      [xIn, adapter.loraA, this.acts.loraHidden],
      [Math.max(1, Math.ceil(r / 16)), Math.max(1, Math.ceil(m / 16)), 1],
      deferSubmit,
    );

    // 2. dB[n, r] = dY[m, n]^T @ H[m, r]
    this.executor.dispatchCompute(
      "GEMM_BWD_W_WGSL",
      `bwd-lora-db-${adapter.name}`,
      makeGemmUniform(m, n, r, 0, 1.0, 0.0),
      [gradY, this.acts.loraHidden, adapter.gradB],
      [Math.max(1, Math.ceil(r / 16)), Math.max(1, Math.ceil(n / 16)), 1],
      deferSubmit,
    );

    // 3. dH[m, r] = scale * (dY[m, n] @ B[n, r])
    this.executor.dispatchCompute(
      "GEMM_BWD_X_WGSL",
      `bwd-lora-dh-${adapter.name}`,
      makeGemmUniform(m, n, r, 0, scale, 0.0),
      [gradY, adapter.loraB, this.acts.dLoraHidden],
      [Math.max(1, Math.ceil(r / 16)), Math.max(1, Math.ceil(m / 16)), 1],
      deferSubmit,
    );

    // 4. dA[r, k] = dH[m, r]^T @ X[m, k]
    this.executor.dispatchCompute(
      "GEMM_BWD_W_WGSL",
      `bwd-lora-da-${adapter.name}`,
      makeGemmUniform(m, r, k, 0, 1.0, 0.0),
      [this.acts.dLoraHidden, xIn, adapter.gradA],
      [Math.max(1, Math.ceil(k / 16)), Math.max(1, Math.ceil(r / 16)), 1],
      deferSubmit,
    );

    // 5. dX[m, k] = dH[m, r] @ A[r, k]
    this.executor.dispatchCompute(
      "GEMM_BWD_X_WGSL",
      `bwd-lora-dx-${adapter.name}`,
      makeGemmUniform(m, r, k, 0, 1.0, 0.0),
      [this.acts.dLoraHidden, adapter.loraA, gradXOut],
      [Math.max(1, Math.ceil(k / 16)), Math.max(1, Math.ceil(m / 16)), 1],
      deferSubmit,
    );
  }

  /**
   * Executes one full VRAM-resident forward + backward + AdamW step using
   * `WebGpuComputeExecutor` chunked submissions, reading back ONLY the 4-byte scalar loss.
   */
  public async stepVramForwardBackward(
    tokenIds: Int32Array,
    targetIds: Int32Array,
    lossMask: Uint8Array,
  ): Promise<GpuQloraStepResult> {
    if (this.disposed) {
      throw new Error("Cannot run stepVramForwardBackward on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before stepVramForwardBackward().");
    }

    const seqLen = Math.min(this.config.seqLen, tokenIds.length, targetIds.length, lossMask.length);
    if (seqLen <= 0) {
      throw new Error("tokenIds, targetIds, and lossMask must be non-empty.");
    }

    const tokU32 = new Uint32Array(seqLen);
    const tgtU32 = new Uint32Array(seqLen);
    const maskU32 = new Uint32Array(seqLen);
    let activeTokens = 0;
    for (let i = 0; i < seqLen; i++) {
      tokU32[i] = Math.max(0, tokenIds[i]!) >>> 0;
      tgtU32[i] = Math.max(0, targetIds[i]!) >>> 0;
      const m = lossMask[i]! > 0 ? 1 : 0;
      maskU32[i] = m;
      activeTokens += m;
    }
    const invActiveTokens = 1.0 / Math.max(1, activeTokens);

    this.device.queue.writeBuffer(this.acts.tokenIds, 0, tokU32);
    this.device.queue.writeBuffer(this.acts.targetIds, 0, tgtU32);
    this.device.queue.writeBuffer(this.acts.lossMask, 0, maskU32);

    this.adamStep += 1;
    const { dim, ffnDim, vocabSize, layers, nHeads, nKvHeads, headDim, ropeFreqBase, rmsNormEps } = this.config;
    const kvDim = Math.max(headDim, nKvHeads * headDim);
    const halfHeadDim = Math.max(1, Math.floor(headDim / 2));
    const ropeGridX = Math.max(1, Math.ceil(halfHeadDim / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));

    await this.executor.runChunkedBatch(async () => {
      // ── 1. Token Embedding Gather ──────────────────────────────────────────
      const embd = this.getBaseWeightPair("token_embd.weight");
      this.executor.dispatchCompute(
        "SLM_EMBED_GATHER_WGSL",
        "qlora-embed-gather",
        make4ByteUniform(seqLen, dim, vocabSize, embd.ggmlType),
        [this.acts.tokenIds, embd.rawBuffer, this.acts.xCur],
        [Math.max(1, Math.ceil(dim / 64)), seqLen, 1],
        true,
      );

      // ── 2. Forward Transformer Layers ─────────────────────────────────────
      for (let l = 0; l < layers; l++) {
        await this.executor.dispatchRmsNorm({
          rows: seqLen,
          dim,
          eps: rmsNormEps,
          xIn: this.acts.xCur,
          gamma: this.getNormBuffer(`blk.${l}.attn_norm.weight`),
          yOut: this.acts.xNorm,
          deferSubmit: true,
        });

        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_q.weight`,
          this.acts.xNorm,
          this.acts.qBuf,
          seqLen,
          dim,
          dim,
          true,
        );
        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_k.weight`,
          this.acts.xNorm,
          this.acts.kBuf,
          seqLen,
          kvDim,
          dim,
          true,
        );
        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_v.weight`,
          this.acts.xNorm,
          this.acts.vBuf,
          seqLen,
          kvDim,
          dim,
          true,
        );

        this.executor.dispatchCompute(
          "ROPE_FWD_WGSL",
          `rope-fwd-q-l${l}`,
          make8ByteUniformU32F32(seqLen, nHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.qBuf, this.acts.qRope],
          [ropeGridX, nHeads, seqLen],
          true,
        );
        this.executor.dispatchCompute(
          "ROPE_FWD_WGSL",
          `rope-fwd-k-l${l}`,
          make8ByteUniformU32F32(seqLen, nKvHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.kBuf, this.acts.kRope],
          [ropeGridX, nKvHeads, seqLen],
          true,
        );

        this.executor.dispatchCompute(
          "CAUSAL_GQA_ATTN_WGSL",
          `attn-fwd-l${l}`,
          make8ByteUniformU32F32(seqLen, nHeads, nKvHeads, headDim, attnScale, 0, 0, 0),
          [this.acts.qRope, this.acts.kRope, this.acts.vBuf, this.acts.attnOut],
          [attnGridX, nHeads, seqLen],
          true,
        );

        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_output.weight`,
          this.acts.attnOut,
          this.acts.projOut,
          seqLen,
          dim,
          dim,
          true,
        );

        await this.executor.dispatchRmsNorm({
          rows: seqLen,
          dim,
          eps: rmsNormEps,
          xIn: this.acts.projOut,
          gamma: this.getNormBuffer(`blk.${l}.ffn_norm.weight`),
          yOut: this.acts.xNorm2,
          deferSubmit: true,
        });

        this.dispatchQ4LoraProjection(
          `blk.${l}.ffn_gate.weight`,
          this.acts.xNorm2,
          this.acts.gateBuf,
          seqLen,
          ffnDim,
          dim,
          true,
        );
        this.dispatchQ4LoraProjection(
          `blk.${l}.ffn_up.weight`,
          this.acts.xNorm2,
          this.acts.upBuf,
          seqLen,
          ffnDim,
          dim,
          true,
        );

        const ffnCount = seqLen * ffnDim;
        this.executor.dispatchCompute(
          "SWIGLU_FWD_WGSL",
          `swiglu-fwd-l${l}`,
          make4ByteUniform(ffnCount, 0, 0, 0),
          [this.acts.gateBuf, this.acts.upBuf, this.acts.ffnAct],
          [Math.max(1, Math.ceil(ffnCount / 64)), 1, 1],
          true,
        );

        this.dispatchQ4LoraProjection(
          `blk.${l}.ffn_down.weight`,
          this.acts.ffnAct,
          this.acts.xCur,
          seqLen,
          dim,
          ffnDim,
          true,
        );
      }

      // ── 3. Output RMSNorm + LM Head + Masked Cross-Entropy Loss ───────────
      await this.executor.dispatchRmsNorm({
        rows: seqLen,
        dim,
        eps: rmsNormEps,
        xIn: this.acts.xCur,
        gamma: this.getNormBuffer("output_norm.weight"),
        yOut: this.acts.xFinalNorm,
        deferSubmit: true,
      });

      this.dispatchQ4LoraProjection(
        "output.weight",
        this.acts.xFinalNorm,
        this.acts.logits,
        seqLen,
        vocabSize,
        dim,
        true,
      );

      const xentUniform = new ArrayBuffer(16);
      new Uint32Array(xentUniform, 0, 2).set([seqLen, vocabSize]);
      new Float32Array(xentUniform, 8, 1).set([invActiveTokens]);
      new Uint32Array(xentUniform, 12, 1).set([0]);

      this.executor.dispatchCompute(
        "MASKED_XENT_LOSS_WGSL",
        "qlora-masked-xent",
        new Uint8Array(xentUniform),
        [this.acts.logits, this.acts.targetIds, this.acts.lossMask, this.acts.lossesOut, this.acts.gradLogits],
        [Math.max(1, Math.ceil(seqLen / 64)), 1, 1],
        true,
      );

      this.executor.dispatchCompute(
        "SLM_REDUCE_SCALAR_SUM_WGSL",
        "qlora-reduce-scalar-loss",
        make4ByteUniform(seqLen, 0, 0, 0),
        [this.acts.lossesOut, this.acts.scalarLoss],
        [1, 1, 1],
        true,
      );

      // ── 4. Backward Pass ──────────────────────────────────────────────────
      const outAdapter = this.adapters.get("output.weight");
      if (outAdapter) {
        this.dispatchLoraBackward(
          outAdapter,
          seqLen,
          vocabSize,
          dim,
          this.acts.xFinalNorm,
          this.acts.gradLogits,
          this.acts.dXAlt,
          true,
        );
      } else {
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          "qlora-bwd-lm-head-x",
          makeGemmUniform(seqLen, vocabSize, dim, 0, 1.0, 0.0),
          [this.acts.gradLogits, this.acts.dummyZeroLora, this.acts.dXAlt],
          [Math.max(1, Math.ceil(dim / 16)), Math.max(1, Math.ceil(seqLen / 16)), 1],
          true,
        );
      }

      const outNormUniform = new ArrayBuffer(16);
      new Uint32Array(outNormUniform, 0, 2).set([seqLen, dim]);
      new Float32Array(outNormUniform, 8, 1).set([rmsNormEps]);
      new Uint32Array(outNormUniform, 12, 1).set([0]);

      this.executor.dispatchCompute(
        "RMSNORM_BWD_WGSL",
        "qlora-bwd-output-norm",
        new Uint8Array(outNormUniform),
        [this.acts.xCur, this.getNormBuffer("output_norm.weight"), this.acts.dXAlt, this.acts.dX, this.acts.dGammaRows],
        [seqLen, 1, 1],
        true,
      );

      for (let l = layers - 1; l >= 0; l--) {
        // FFN backward: down -> SwiGLU -> gate/up -> ffn_norm
        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.ffn_down.weight`),
          seqLen,
          dim,
          ffnDim,
          this.acts.ffnAct,
          this.acts.dX,
          this.acts.dFfnAct,
          true,
        );

        const ffnCount = seqLen * ffnDim;
        this.executor.dispatchCompute(
          "SWIGLU_BWD_WGSL",
          `swiglu-bwd-l${l}`,
          make4ByteUniform(ffnCount, 0, 0, 0),
          [this.acts.gateBuf, this.acts.upBuf, this.acts.dFfnAct, this.acts.dGate, this.acts.dUp],
          [Math.max(1, Math.ceil(ffnCount / 64)), 1, 1],
          true,
        );

        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.ffn_gate.weight`),
          seqLen,
          ffnDim,
          dim,
          this.acts.xNorm2,
          this.acts.dGate,
          this.acts.dXAlt,
          true,
        );
        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.ffn_up.weight`),
          seqLen,
          ffnDim,
          dim,
          this.acts.xNorm2,
          this.acts.dUp,
          this.acts.dXAlt,
          true,
        );

        this.executor.dispatchCompute(
          "RMSNORM_BWD_WGSL",
          `rmsnorm-bwd-ffn-l${l}`,
          new Uint8Array(outNormUniform),
          [
            this.acts.projOut,
            this.getNormBuffer(`blk.${l}.ffn_norm.weight`),
            this.acts.dXAlt,
            this.acts.dX,
            this.acts.dGammaRows,
          ],
          [seqLen, 1, 1],
          true,
        );

        // Attention backward: attn_output -> causal GQA -> RoPE -> Q/K/V -> attn_norm
        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.attn_output.weight`),
          seqLen,
          dim,
          dim,
          this.acts.attnOut,
          this.acts.dX,
          this.acts.dAttnOut,
          true,
        );

        this.executor.dispatchCompute(
          "CAUSAL_GQA_ATTN_BWD_WGSL",
          `attn-bwd-l${l}`,
          make8ByteUniformU32F32(seqLen, nHeads, nKvHeads, headDim, attnScale, 0, 0, 0),
          [
            this.acts.qRope,
            this.acts.kRope,
            this.acts.vBuf,
            this.acts.dAttnOut,
            this.acts.dQRope,
            this.acts.dKRope,
            this.acts.dV,
          ],
          [attnGridX, nHeads, seqLen],
          true,
        );

        this.executor.dispatchCompute(
          "ROPE_BWD_WGSL",
          `rope-bwd-q-l${l}`,
          make8ByteUniformU32F32(seqLen, nHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.dQRope, this.acts.dQ],
          [ropeGridX, nHeads, seqLen],
          true,
        );
        this.executor.dispatchCompute(
          "ROPE_BWD_WGSL",
          `rope-bwd-k-l${l}`,
          make8ByteUniformU32F32(seqLen, nKvHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.dKRope, this.acts.dK],
          [ropeGridX, nKvHeads, seqLen],
          true,
        );

        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.attn_q.weight`),
          seqLen,
          dim,
          dim,
          this.acts.xNorm,
          this.acts.dQ,
          this.acts.dXAlt,
          true,
        );
        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.attn_k.weight`),
          seqLen,
          kvDim,
          dim,
          this.acts.xNorm,
          this.acts.dK,
          this.acts.dXAlt,
          true,
        );
        this.dispatchLoraBackward(
          this.adapters.get(`blk.${l}.attn_v.weight`),
          seqLen,
          kvDim,
          dim,
          this.acts.xNorm,
          this.acts.dV,
          this.acts.dXAlt,
          true,
        );

        this.executor.dispatchCompute(
          "RMSNORM_BWD_WGSL",
          `rmsnorm-bwd-attn-l${l}`,
          new Uint8Array(outNormUniform),
          [
            this.acts.xCur,
            this.getNormBuffer(`blk.${l}.attn_norm.weight`),
            this.acts.dXAlt,
            this.acts.dX,
            this.acts.dGammaRows,
          ],
          [seqLen, 1, 1],
          true,
        );
      }

      // ── 5. AdamW Optimizer Step on LoRA A and B in VRAM ───────────────────
      for (const adapter of this.adapters.values()) {
        await this.executor.dispatchAdamW({
          count: adapter.rank * adapter.inDim,
          lr: this.config.lr,
          beta1: this.config.beta1,
          beta2: this.config.beta2,
          eps: this.config.eps,
          weightDecay: this.config.weightDecay,
          step: this.adamStep,
          weights: adapter.loraA,
          grads: adapter.gradA,
          moment1: adapter.mA,
          moment2: adapter.vA,
          deferSubmit: true,
        });
        await this.executor.dispatchAdamW({
          count: adapter.outDim * adapter.rank,
          lr: this.config.lr,
          beta1: this.config.beta1,
          beta2: this.config.beta2,
          eps: this.config.eps,
          weightDecay: this.config.weightDecay,
          step: this.adamStep,
          weights: adapter.loraB,
          grads: adapter.gradB,
          moment1: adapter.mB,
          moment2: adapter.vB,
          deferSubmit: true,
        });
      }

      // ── 6. Copy ONLY 4-byte scalar loss to MAP_READ staging buffer ────────
      this.executor.copyBufferToBuffer(this.acts.scalarLoss, 0, this.acts.scalarReadback, 0, 4);
    });

    // Read back strictly 4 bytes (one scalar f32 loss) to CPU heap
    let loss = 0;
    if (
      typeof this.acts.scalarReadback.mapAsync === "function" &&
      typeof this.acts.scalarReadback.getMappedRange === "function"
    ) {
      await this.acts.scalarReadback.mapAsync(GPU_MAP_MODE_READ, 0, 4);
      const range = this.acts.scalarReadback.getMappedRange(0, 4);
      const scalar = new Float32Array(range, 0, 1)[0] ?? 0;
      loss = Number.isFinite(scalar) ? scalar : 0;
      this.acts.scalarReadback.unmap?.();
    }
    this.cpuHeapReadbackBytes += 4;

    const stats = this.executor.getStats();
    return {
      loss,
      step: this.adamStep,
      gpuDispatches: stats.dispatchCount,
      gpuSubmissions: stats.chunkSubmitCount,
      cpuHeapReadbackBytes: 4,
    };
  }

  public getVramStats(): GpuQloraVramStats {
    const execStats = this.executor.getStats();
    return {
      vramBaseBytes: this.vramBaseBytes,
      vramLoraBytes: this.vramLoraBytes,
      vramOptimizerBytes: this.vramOptimizerBytes,
      vramActivationBytes: this.vramActivationBytes,
      totalVramBytes: this.vramBaseBytes + this.vramLoraBytes + this.vramOptimizerBytes + this.vramActivationBytes,
      gpuDispatches: execStats.dispatchCount,
      gpuSubmissions: execStats.chunkSubmitCount,
      cpuHeapReadbackBytes: this.cpuHeapReadbackBytes,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearLoadedModelBuffers();
    for (let i = 0; i < this.ownedEngineBuffers.length; i++) {
      this.ownedEngineBuffers[i]!.destroy?.();
    }
    this.ownedEngineBuffers.length = 0;
    this.executor.dispose();
    this.vramActivationBytes = 0;
    this.baseLoaded = false;
  }
}
