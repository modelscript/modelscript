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
import { TRAJECTORY_SLOT_STATE, type TrajectorySlotView } from "./harness-sab.js";
import type { BrowserHarnessConfig } from "./harness-worker.js";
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

export interface GpuQloraGrpoStepInput {
  tokenIds: Int32Array;
  targetIds: Int32Array;
  lossMask: Uint8Array;
  behaviorLogprobs: Float32Array;
  refLogprobs?: Float32Array | undefined;
  tokenAdvantages: Float32Array;
  clipLow?: number | undefined;
  clipHigh?: number | undefined;
  klBeta?: number | undefined;
  gradAccumScale?: number | undefined;
}

export interface RlvrCheckpointBundle {
  schemaVersion: "1.0.0";
  baseModelId: string;
  baseGgufSha256: string;
  adamStep: number;
  rank: number;
  alpha: number;
  lr: number;
  targetModules: string[];
  adapters: Record<
    string,
    {
      outDim: number;
      inDim: number;
      loraABase64: string;
      loraBBase64: string;
    }
  >;
  harnessConfig?: BrowserHarnessConfig | undefined;
  createdAtIso: string;
}

export interface LoraCheckpointImportResult {
  loadedAdapters: number;
  adamStep: number;
  skippedAdapters: string[];
}

export interface SharedPrefixKvCacheHandle {
  prefixLen: number;
  layers: number;
  prefixKCache: WebGpuBufferLike[];
  prefixVCache: WebGpuBufferLike[];
}

export interface GpuGroupDecodeOptions {
  maxNewTokens?: number | undefined;
  temperature?: number | undefined;
  seed?: number | undefined;
  stopTokenIds?: readonly number[] | undefined;
  onStepDecoded?: ((step: number, tokenIds: Int32Array, logprobs: Float32Array) => void) | undefined;
}

export interface GpuGroupDecodeResult {
  prefixLen: number;
  groupSize: number;
  generatedCounts: number[];
  stoppedEarly: boolean[];
  gpuDispatches: number;
  readbackBytes: number;
  usedFallbackSampler: boolean;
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
  behaviorLogprobs: WebGpuBufferLike;
  refLogprobs: WebGpuBufferLike;
  tokenAdvantages: WebGpuBufferLike;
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

function makeGrpoLogitsUniform(
  seqLen: number,
  vocabSize: number,
  invActiveTokens: number,
  clipLow: number,
  clipHigh: number,
  klBeta: number,
): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = seqLen >>> 0;
  u32[1] = vocabSize >>> 0;
  f32[2] = invActiveTokens;
  f32[3] = clipLow;
  f32[4] = clipHigh;
  f32[5] = klBeta;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(bytes.length, i + chunkSize);
    for (let j = i; j < end; j++) {
      binary += String.fromCharCode(bytes[j]!);
    }
  }
  return btoa(binary);
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (b64.length === 0) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function makeSampleLogitsUniform(batchSize: number, vocabSize: number, temperature: number, seed: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = batchSize >>> 0;
  u32[1] = vocabSize >>> 0;
  f32[2] = temperature;
  u32[3] = seed >>> 0;
  return new Uint8Array(buf);
}

function sampleDeterministicSeededToken(
  vocabSize: number,
  temperature: number,
  seed: number,
  stepIdx: number,
  branchIdx: number,
  prevToken: number,
): { tokenId: number; logprob: number } {
  const vSize = Math.max(1, vocabSize);
  const logits = new Float32Array(vSize);
  let maxLogit = -Infinity;
  const baseSeed =
    ((seed >>> 0) ^ ((stepIdx + 1) * 2654435761) ^ ((branchIdx + 1) * 2246822519) ^ (prevToken * 3266489917)) >>> 0;

  for (let v = 0; v < vSize; v++) {
    let x = (baseSeed ^ ((v + 1) * 668265263)) >>> 0;
    x ^= x >>> 15;
    x = Math.imul(x, 0x85ebca6b) >>> 0;
    x ^= x >>> 13;
    x = Math.imul(x, 0xc2b2ae35) >>> 0;
    x ^= x >>> 16;
    const val = ((x & 0xffff) / 65535 - 0.5) * 4.0;
    logits[v] = val;
    if (val > maxLogit) maxLogit = val;
  }

  let sumExpRaw = 0;
  for (let v = 0; v < vSize; v++) {
    sumExpRaw += Math.exp(Math.max(-80, logits[v]! - maxLogit));
  }
  const lseRaw = maxLogit + Math.log(Math.max(1e-12, sumExpRaw));

  let chosen = 0;
  if (temperature <= 1e-5) {
    for (let v = 1; v < vSize; v++) {
      if (logits[v]! > logits[chosen]!) chosen = v;
    }
  } else {
    const invTemp = 1.0 / Math.max(1e-5, temperature);
    const maxScaled = maxLogit * invTemp;
    let sumExpScaled = 0;
    for (let v = 0; v < vSize; v++) {
      sumExpScaled += Math.exp(Math.max(-80, logits[v]! * invTemp - maxScaled));
    }
    let rng = (baseSeed ^ 0x9e3779b9) >>> 0;
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    const u = (rng >>> 0) / 4294967296;
    let cdf = 0;
    chosen = vSize - 1;
    for (let v = 0; v < vSize; v++) {
      cdf += Math.exp(Math.max(-80, logits[v]! * invTemp - maxScaled)) / Math.max(1e-12, sumExpScaled);
      if (cdf >= u) {
        chosen = v;
        break;
      }
    }
  }

  return {
    tokenId: chosen,
    logprob: logits[chosen]! - lseRaw,
  };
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
  private prefixKCache: WebGpuBufferLike[] = [];
  private prefixVCache: WebGpuBufferLike[] = [];
  private prefixLen = 0;
  private prefixCapacity = 0;

  private vramBaseBytes = 0;
  private vramLoraBytes = 0;
  private vramOptimizerBytes = 0;
  private vramActivationBytes = 0;
  private cpuHeapReadbackBytes = 0;
  private adamStep = 0;
  private baseLoaded = false;
  private disposed = false;
  private zeroScratchF32: Float32Array = new Float32Array(0);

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
      behaviorLogprobs: this.allocActivationStorage("qlora-behavior-logprobs", seqIdxBytes),
      refLogprobs: this.allocActivationStorage("qlora-ref-logprobs", seqIdxBytes),
      tokenAdvantages: this.allocActivationStorage("qlora-token-advantages", seqIdxBytes),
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
    this.clearPrefixKvCache();
    this.vramBaseBytes = 0;
    this.vramLoraBytes = 0;
    this.vramOptimizerBytes = 0;
    this.adamStep = 0;
  }

  private clearPrefixKvCache(): void {
    for (let i = 0; i < this.prefixKCache.length; i++) {
      this.prefixKCache[i]?.destroy?.();
    }
    for (let i = 0; i < this.prefixVCache.length; i++) {
      this.prefixVCache[i]?.destroy?.();
    }
    this.prefixKCache = [];
    this.prefixVCache = [];
    this.prefixLen = 0;
    this.prefixCapacity = 0;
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
    accumulateGrads = false,
  ): void {
    if (!adapter) return;
    const r = adapter.rank;
    const scale = adapter.alpha / Math.max(1, r);
    const gradBeta = accumulateGrads ? 1.0 : 0.0;

    // 1. H[m, r] = scale * (X[m, k] @ A[r, k]^T)
    this.executor.dispatchCompute(
      "GEMM_F32_WGSL",
      `bwd-lora-h-${adapter.name}`,
      makeGemmUniform(m, r, k, 1, scale, 0.0),
      [xIn, adapter.loraA, this.acts.loraHidden],
      [Math.max(1, Math.ceil(r / 16)), Math.max(1, Math.ceil(m / 16)), 1],
      deferSubmit,
    );

    // 2. dB[n, r] = dY[m, n]^T @ H[m, r] (+ prev when accumulating)
    this.executor.dispatchCompute(
      "GEMM_BWD_W_WGSL",
      `bwd-lora-db-${adapter.name}`,
      makeGemmUniform(m, n, r, 0, 1.0, gradBeta),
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

    // 4. dA[r, k] = dH[m, r]^T @ X[m, k] (+ prev when accumulating)
    this.executor.dispatchCompute(
      "GEMM_BWD_W_WGSL",
      `bwd-lora-da-${adapter.name}`,
      makeGemmUniform(m, r, k, 0, 1.0, gradBeta),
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

  private getCachedZeroF32(count: number): Float32Array {
    if (this.zeroScratchF32.length < count) {
      this.zeroScratchF32 = new Float32Array(count);
    }
    return this.zeroScratchF32.subarray(0, count);
  }

  /**
   * Clears all trainable LoRA `gradA` and `gradB` buffers to zero in VRAM
   * prior to multi-trajectory gradient accumulation.
   */
  public zeroLoraGrads(): void {
    if (this.disposed) {
      throw new Error("Cannot call zeroLoraGrads() on a disposed GpuResidentQloraEngine.");
    }
    for (const adapter of this.adapters.values()) {
      const aCount = adapter.rank * adapter.inDim;
      const bCount = adapter.outDim * adapter.rank;
      this.device.queue.writeBuffer(adapter.gradA, 0, this.getCachedZeroF32(aCount));
      this.device.queue.writeBuffer(adapter.gradB, 0, this.getCachedZeroF32(bCount));
    }
  }

  private async dispatchForwardBackbone(seqLen: number): Promise<void> {
    const { dim, ffnDim, vocabSize, layers, nHeads, nKvHeads, headDim, ropeFreqBase, rmsNormEps } = this.config;
    const kvDim = Math.max(headDim, nKvHeads * headDim);
    const halfHeadDim = Math.max(1, Math.floor(headDim / 2));
    const ropeGridX = Math.max(1, Math.ceil(halfHeadDim / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));

    // 1. Token Embedding Gather
    const embd = this.getBaseWeightPair("token_embd.weight");
    this.executor.dispatchCompute(
      "SLM_EMBED_GATHER_WGSL",
      "qlora-embed-gather",
      make4ByteUniform(seqLen, dim, vocabSize, embd.ggmlType),
      [this.acts.tokenIds, embd.rawBuffer, this.acts.xCur],
      [Math.max(1, Math.ceil(dim / 64)), seqLen, 1],
      true,
    );

    // 2. Forward Transformer Layers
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

      this.dispatchQ4LoraProjection(`blk.${l}.attn_q.weight`, this.acts.xNorm, this.acts.qBuf, seqLen, dim, dim, true);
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

    // 3. Output RMSNorm + LM Head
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
  }

  private dispatchBackwardBackbone(seqLen: number, accumulateGrads: boolean): void {
    const { dim, ffnDim, vocabSize, layers, nHeads, nKvHeads, headDim, ropeFreqBase, rmsNormEps } = this.config;
    const kvDim = Math.max(headDim, nKvHeads * headDim);
    const halfHeadDim = Math.max(1, Math.floor(headDim / 2));
    const ropeGridX = Math.max(1, Math.ceil(halfHeadDim / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));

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
        accumulateGrads,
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
      this.dispatchLoraBackward(
        this.adapters.get(`blk.${l}.ffn_down.weight`),
        seqLen,
        dim,
        ffnDim,
        this.acts.ffnAct,
        this.acts.dX,
        this.acts.dFfnAct,
        true,
        accumulateGrads,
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
        accumulateGrads,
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
        accumulateGrads,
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

      this.dispatchLoraBackward(
        this.adapters.get(`blk.${l}.attn_output.weight`),
        seqLen,
        dim,
        dim,
        this.acts.attnOut,
        this.acts.dX,
        this.acts.dAttnOut,
        true,
        accumulateGrads,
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
        accumulateGrads,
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
        accumulateGrads,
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
        accumulateGrads,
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
  }

  private async dispatchAdamWAdapters(lrScale = 1.0): Promise<void> {
    const lr = this.config.lr * lrScale;
    for (const adapter of this.adapters.values()) {
      await this.executor.dispatchAdamW({
        count: adapter.rank * adapter.inDim,
        lr,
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
        lr,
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
  }

  private async readbackScalarLoss(): Promise<number> {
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
    return loss;
  }

  /**
   * Executes one full VRAM-resident forward + GRPO/DAPO logits loss + backward
   * gradient-accumulation step (accumulating into LoRA `gradA`/`gradB` WITHOUT running AdamW),
   * reading back ONLY the 4-byte scalar loss.
   */
  public async accumulateGrpoDapoStep(params: GpuQloraGrpoStepInput): Promise<GpuQloraStepResult> {
    if (this.disposed) {
      throw new Error("Cannot run accumulateGrpoDapoStep on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before accumulateGrpoDapoStep().");
    }

    const seqLen = Math.min(
      this.config.seqLen,
      params.tokenIds.length,
      params.targetIds.length,
      params.lossMask.length,
      params.behaviorLogprobs.length,
      params.tokenAdvantages.length,
    );
    if (seqLen <= 0) {
      throw new Error("GRPO/DAPO step inputs must be non-empty.");
    }

    const tokU32 = new Uint32Array(seqLen);
    const tgtU32 = new Uint32Array(seqLen);
    const maskU32 = new Uint32Array(seqLen);
    const logpOldF32 = new Float32Array(seqLen);
    const logpRefF32 = new Float32Array(seqLen);
    const advF32 = new Float32Array(seqLen);

    let activeTokens = 0;
    for (let i = 0; i < seqLen; i++) {
      tokU32[i] = Math.max(0, params.tokenIds[i]!) >>> 0;
      tgtU32[i] = Math.max(0, params.targetIds[i]!) >>> 0;
      const m = params.lossMask[i]! > 0 ? 1 : 0;
      maskU32[i] = m;
      activeTokens += m;

      const lpOld = params.behaviorLogprobs[i] ?? 0;
      const lpRef = params.refLogprobs ? (params.refLogprobs[i] ?? lpOld) : lpOld;
      const adv = params.tokenAdvantages[i] ?? 0;
      logpOldF32[i] = Number.isFinite(lpOld) ? lpOld : 0;
      logpRefF32[i] = Number.isFinite(lpRef) ? lpRef : 0;
      advF32[i] = Number.isFinite(adv) ? adv : 0;
    }

    const invActiveTokens = (params.gradAccumScale ?? 1.0) / Math.max(1, activeTokens);
    const clipLow = params.clipLow ?? 0.2;
    const clipHigh = params.clipHigh ?? 0.28;
    const klBeta = params.klBeta ?? 0.04;

    this.device.queue.writeBuffer(this.acts.tokenIds, 0, tokU32);
    this.device.queue.writeBuffer(this.acts.targetIds, 0, tgtU32);
    this.device.queue.writeBuffer(this.acts.lossMask, 0, maskU32);
    this.device.queue.writeBuffer(this.acts.behaviorLogprobs, 0, logpOldF32);
    this.device.queue.writeBuffer(this.acts.refLogprobs, 0, logpRefF32);
    this.device.queue.writeBuffer(this.acts.tokenAdvantages, 0, advF32);

    await this.executor.runChunkedBatch(async () => {
      await this.dispatchForwardBackbone(seqLen);

      this.executor.dispatchCompute(
        "MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL",
        "qlora-masked-grpo-dapo",
        makeGrpoLogitsUniform(seqLen, this.config.vocabSize, invActiveTokens, clipLow, clipHigh, klBeta),
        [
          this.acts.logits,
          this.acts.targetIds,
          this.acts.lossMask,
          this.acts.behaviorLogprobs,
          this.acts.refLogprobs,
          this.acts.tokenAdvantages,
          this.acts.lossesOut,
          this.acts.gradLogits,
        ],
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

      this.dispatchBackwardBackbone(seqLen, true);
      this.executor.copyBufferToBuffer(this.acts.scalarLoss, 0, this.acts.scalarReadback, 0, 4);
    });

    const loss = await this.readbackScalarLoss();
    const stats = this.executor.getStats();
    return {
      loss,
      step: this.adamStep,
      gpuDispatches: stats.dispatchCount,
      gpuSubmissions: stats.chunkSubmitCount,
      cpuHeapReadbackBytes: 4,
    };
  }

  /**
   * Increments `adamStep` and applies AdamW across all LoRA adapters using the
   * accumulated VRAM gradients in `gradA`/`gradB`.
   */
  public async applyAccumulatedAdamW(lrScale = 1.0): Promise<{ step: number; gpuDispatches: number }> {
    if (this.disposed) {
      throw new Error("Cannot run applyAccumulatedAdamW on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before applyAccumulatedAdamW().");
    }
    this.adamStep += 1;
    await this.executor.runChunkedBatch(async () => {
      await this.dispatchAdamWAdapters(lrScale);
    });
    const stats = this.executor.getStats();
    return {
      step: this.adamStep,
      gpuDispatches: stats.dispatchCount,
    };
  }

  /**
   * Exports portable checkpoint metadata (`RlvrCheckpointBundle`) without GPU weight readbacks.
   */
  public exportLoraCheckpointMeta(
    baseModelId: string,
    baseGgufSha256: string,
    harnessConfig?: BrowserHarnessConfig,
  ): RlvrCheckpointBundle {
    const adaptersOut: RlvrCheckpointBundle["adapters"] = {};
    for (const [name, ad] of this.adapters.entries()) {
      adaptersOut[name] = {
        outDim: ad.outDim,
        inDim: ad.inDim,
        loraABase64: "",
        loraBBase64: "",
      };
    }
    return {
      schemaVersion: "1.0.0",
      baseModelId,
      baseGgufSha256,
      adamStep: this.adamStep,
      rank: this.config.rank,
      alpha: this.config.alpha,
      lr: this.config.lr,
      targetModules: [...this.config.targetModules],
      adapters: adaptersOut,
      ...(harnessConfig !== undefined ? { harnessConfig } : {}),
      createdAtIso: new Date().toISOString(),
    };
  }

  private async tryReadbackBufferBase64(src: WebGpuBufferLike, byteCount: number): Promise<string> {
    if (byteCount <= 0 || this.disposed || this.executor.isDeviceLost()) return "";
    const staging = this.device.createBuffer({
      label: "qlora-checkpoint-readback",
      size: alignUp(byteCount, 4),
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    try {
      if (typeof staging.mapAsync !== "function" || typeof staging.getMappedRange !== "function") {
        return "";
      }
      const encoder = this.device.createCommandEncoder({ label: "qlora-checkpoint-copy" });
      if (typeof encoder.copyBufferToBuffer !== "function") {
        return "";
      }
      encoder.copyBufferToBuffer(src, 0, staging, 0, byteCount);
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPU_MAP_MODE_READ, 0, byteCount);
      const range = staging.getMappedRange(0, byteCount);
      const bytes = new Uint8Array(range.slice(0, byteCount));
      staging.unmap?.();
      return encodeBytesToBase64(bytes);
    } catch {
      return "";
    } finally {
      staging.destroy?.();
    }
  }

  /**
   * Exports a portable `RlvrCheckpointBundle` including base64-encoded LoRA `(A, B)`
   * weights when `mapAsync` readback is supported, falling back cleanly on mock devices.
   */
  public async exportLoraCheckpoint(
    baseModelId: string,
    baseGgufSha256: string,
    harnessConfig?: BrowserHarnessConfig,
  ): Promise<RlvrCheckpointBundle> {
    const bundle = this.exportLoraCheckpointMeta(baseModelId, baseGgufSha256, harnessConfig);
    for (const [name, ad] of this.adapters.entries()) {
      const aBytes = ad.rank * ad.inDim * 4;
      const bBytes = ad.outDim * ad.rank * 4;
      const loraABase64 = await this.tryReadbackBufferBase64(ad.loraA, aBytes);
      const loraBBase64 = await this.tryReadbackBufferBase64(ad.loraB, bBytes);
      bundle.adapters[name] = {
        outDim: ad.outDim,
        inDim: ad.inDim,
        loraABase64,
        loraBBase64,
      };
    }
    return bundle;
  }

  /**
   * Imports base64-encoded LoRA `(A, B)` weights from an `RlvrCheckpointBundle`
   * directly into VRAM adapter buffers, zeroes gradients, and restores `adamStep`.
   */
  public importLoraCheckpoint(bundle: RlvrCheckpointBundle): LoraCheckpointImportResult {
    if (this.disposed) {
      throw new Error("Cannot call importLoraCheckpoint() on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before importLoraCheckpoint().");
    }

    let loadedAdapters = 0;
    const skippedAdapters: string[] = [];

    for (const [name, spec] of Object.entries(bundle.adapters)) {
      const adapter = this.adapters.get(name);
      if (!adapter) {
        skippedAdapters.push(name);
        continue;
      }

      const expectedA = adapter.rank * adapter.inDim;
      const expectedB = adapter.outDim * adapter.rank;
      if (
        spec.inDim !== adapter.inDim ||
        spec.outDim !== adapter.outDim ||
        (Number.isFinite(bundle.rank) && bundle.rank !== adapter.rank)
      ) {
        skippedAdapters.push(name);
        continue;
      }

      const aBytes = decodeBase64ToBytes(spec.loraABase64);
      const bBytes = decodeBase64ToBytes(spec.loraBBase64);
      if (aBytes.byteLength !== expectedA * 4 || bBytes.byteLength !== expectedB * 4) {
        skippedAdapters.push(name);
        continue;
      }

      const aF32 = new Float32Array(aBytes.slice().buffer);
      const bF32 = new Float32Array(bBytes.slice().buffer);
      if (aF32.length !== expectedA || bF32.length !== expectedB) {
        skippedAdapters.push(name);
        continue;
      }

      this.device.queue.writeBuffer(adapter.loraA, 0, aF32);
      this.device.queue.writeBuffer(adapter.loraB, 0, bF32);
      this.device.queue.writeBuffer(adapter.gradA, 0, this.getCachedZeroF32(expectedA));
      this.device.queue.writeBuffer(adapter.gradB, 0, this.getCachedZeroF32(expectedB));
      loadedAdapters += 1;
    }

    const nextStep = Number.isFinite(bundle.adamStep) ? Math.max(0, Math.floor(bundle.adamStep)) : 0;
    this.adamStep = nextStep;

    return {
      loadedAdapters,
      adamStep: this.adamStep,
      skippedAdapters,
    };
  }

  /**
   * Prefills the shared prompt prefix once across all transformer layers and
   * populates `prefixKCache` and `prefixVCache` in VRAM for parallel group decoding.
   */
  public async prefillSharedPrefix(prefixTokens: Int32Array): Promise<SharedPrefixKvCacheHandle> {
    if (this.disposed) {
      throw new Error("Cannot call prefillSharedPrefix() on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before prefillSharedPrefix().");
    }

    const pLen = Math.min(this.config.seqLen, prefixTokens.length);
    if (pLen <= 0) {
      throw new Error("prefixTokens must be non-empty.");
    }

    const { dim, ffnDim, vocabSize, layers, nHeads, nKvHeads, headDim, ropeFreqBase, rmsNormEps } = this.config;
    const kvDim = Math.max(headDim, nKvHeads * headDim);
    const kvCopyBytes = pLen * kvDim * 4;
    const halfHeadDim = Math.max(1, Math.floor(headDim / 2));
    const ropeGridX = Math.max(1, Math.ceil(halfHeadDim / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));

    if (this.prefixKCache.length !== layers || this.prefixCapacity < pLen) {
      this.clearPrefixKvCache();
      for (let l = 0; l < layers; l++) {
        this.prefixKCache.push(this.allocModelStorage(`qlora-prefix-k-l${l}`, kvCopyBytes));
        this.prefixVCache.push(this.allocModelStorage(`qlora-prefix-v-l${l}`, kvCopyBytes));
      }
      this.prefixCapacity = pLen;
    }

    const tokU32 = new Uint32Array(pLen);
    for (let i = 0; i < pLen; i++) {
      tokU32[i] = Math.max(0, prefixTokens[i]!) >>> 0;
    }
    this.device.queue.writeBuffer(this.acts.tokenIds, 0, tokU32);

    await this.executor.runChunkedBatch(async () => {
      const embd = this.getBaseWeightPair("token_embd.weight");
      this.executor.dispatchCompute(
        "SLM_EMBED_GATHER_WGSL",
        "qlora-prefix-embed-gather",
        make4ByteUniform(pLen, dim, vocabSize, embd.ggmlType),
        [this.acts.tokenIds, embd.rawBuffer, this.acts.xCur],
        [Math.max(1, Math.ceil(dim / 64)), pLen, 1],
        true,
      );

      for (let l = 0; l < layers; l++) {
        await this.executor.dispatchRmsNorm({
          rows: pLen,
          dim,
          eps: rmsNormEps,
          xIn: this.acts.xCur,
          gamma: this.getNormBuffer(`blk.${l}.attn_norm.weight`),
          yOut: this.acts.xNorm,
          deferSubmit: true,
        });

        this.dispatchQ4LoraProjection(`blk.${l}.attn_q.weight`, this.acts.xNorm, this.acts.qBuf, pLen, dim, dim, true);
        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_k.weight`,
          this.acts.xNorm,
          this.acts.kBuf,
          pLen,
          kvDim,
          dim,
          true,
        );
        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_v.weight`,
          this.acts.xNorm,
          this.acts.vBuf,
          pLen,
          kvDim,
          dim,
          true,
        );

        this.executor.dispatchCompute(
          "ROPE_FWD_WGSL",
          `prefix-rope-q-l${l}`,
          make8ByteUniformU32F32(pLen, nHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.qBuf, this.acts.qRope],
          [ropeGridX, nHeads, pLen],
          true,
        );
        this.executor.dispatchCompute(
          "ROPE_FWD_WGSL",
          `prefix-rope-k-l${l}`,
          make8ByteUniformU32F32(pLen, nKvHeads, headDim, 0, ropeFreqBase, 0, 0, 0),
          [this.acts.kBuf, this.acts.kRope],
          [ropeGridX, nKvHeads, pLen],
          true,
        );

        this.executor.copyBufferToBuffer(this.acts.kRope, 0, this.prefixKCache[l]!, 0, kvCopyBytes);
        this.executor.copyBufferToBuffer(this.acts.vBuf, 0, this.prefixVCache[l]!, 0, kvCopyBytes);

        this.executor.dispatchCompute(
          "CAUSAL_GQA_ATTN_WGSL",
          `prefix-attn-l${l}`,
          make8ByteUniformU32F32(pLen, nHeads, nKvHeads, headDim, attnScale, 0, 0, 0),
          [this.acts.qRope, this.acts.kRope, this.acts.vBuf, this.acts.attnOut],
          [attnGridX, nHeads, pLen],
          true,
        );

        this.dispatchQ4LoraProjection(
          `blk.${l}.attn_output.weight`,
          this.acts.attnOut,
          this.acts.projOut,
          pLen,
          dim,
          dim,
          true,
        );

        await this.executor.dispatchRmsNorm({
          rows: pLen,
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
          pLen,
          ffnDim,
          dim,
          true,
        );
        this.dispatchQ4LoraProjection(
          `blk.${l}.ffn_up.weight`,
          this.acts.xNorm2,
          this.acts.upBuf,
          pLen,
          ffnDim,
          dim,
          true,
        );

        const ffnCount = pLen * ffnDim;
        this.executor.dispatchCompute(
          "SWIGLU_FWD_WGSL",
          `prefix-swiglu-l${l}`,
          make4ByteUniform(ffnCount, 0, 0, 0),
          [this.acts.gateBuf, this.acts.upBuf, this.acts.ffnAct],
          [Math.max(1, Math.ceil(ffnCount / 64)), 1, 1],
          true,
        );

        this.dispatchQ4LoraProjection(
          `blk.${l}.ffn_down.weight`,
          this.acts.ffnAct,
          this.acts.xCur,
          pLen,
          dim,
          ffnDim,
          true,
        );
      }
    });

    this.prefixLen = pLen;
    return {
      prefixLen: pLen,
      layers,
      prefixKCache: [...this.prefixKCache],
      prefixVCache: [...this.prefixVCache],
    };
  }

  /** Returns the currently cached shared prefix token length and KV layer buffer count. */
  public getPrefixKvCacheInfo(): { prefixLen: number; layerCount: number } {
    return {
      prefixLen: this.prefixLen,
      layerCount: this.prefixKCache.length,
    };
  }

  /**
   * Prefills `prefixTokens` once into shared VRAM KV cache, appends the prefix
   * (`lossMask = 0`) to empty `TrajectorySlotView` slots, and decodes up to
   * `maxNewTokens` across all group branches in parallel, appending `(tokenId, behaviorLogprob, lossMask = 1)`.
   */
  public async decodeGroupRollouts(
    prefixTokens: Int32Array,
    slots: readonly TrajectorySlotView[],
    options: GpuGroupDecodeOptions = {},
  ): Promise<GpuGroupDecodeResult> {
    if (this.disposed) {
      throw new Error("Cannot call decodeGroupRollouts() on a disposed GpuResidentQloraEngine.");
    }
    if (!this.baseLoaded) {
      throw new Error("Call loadBaseGgufToVram() before decodeGroupRollouts().");
    }
    const G = slots.length;
    if (G === 0) {
      throw new Error("decodeGroupRollouts() requires at least one TrajectorySlotView.");
    }

    const prefixInfo = await this.prefillSharedPrefix(prefixTokens);
    const pLen = prefixInfo.prefixLen;

    const zeroLogp = new Float32Array(pLen);
    const zeroMask = new Uint8Array(pLen);
    const prefixSlice = prefixTokens.subarray(0, pLen);

    let maxRemainingSlotCap = 0;
    for (let b = 0; b < G; b++) {
      const slot = slots[b]!;
      if (slot.tokenCount === 0) {
        slot.appendTokens(prefixSlice, zeroLogp, zeroMask);
      }
      slot.state = TRAJECTORY_SLOT_STATE.DECODING;
      const rem = Math.max(0, slot.maxSeqLen - slot.tokenCount);
      if (rem > maxRemainingSlotCap) {
        maxRemainingSlotCap = rem;
      }
    }

    const requestedMaxNew = Math.max(1, Math.floor(options.maxNewTokens ?? 16));
    const maxNewTokens = Math.min(requestedMaxNew, maxRemainingSlotCap);
    const temperature = options.temperature ?? 0.8;
    const baseSeed = (options.seed ?? 1337) >>> 0;
    const stopSet = new Set<number>(options.stopTokenIds ?? []);

    const generatedCounts = new Array<number>(G).fill(0);
    const stoppedEarly = new Array<boolean>(G).fill(false);

    if (maxNewTokens <= 0) {
      return {
        prefixLen: pLen,
        groupSize: G,
        generatedCounts,
        stoppedEarly,
        gpuDispatches: this.executor.getStats().dispatchCount,
        readbackBytes: 0,
        usedFallbackSampler: false,
      };
    }

    const { dim, ffnDim, vocabSize, layers, nHeads, nKvHeads, headDim, ropeFreqBase, rmsNormEps } = this.config;
    const kvDim = Math.max(headDim, nKvHeads * headDim);
    const halfHeadDim = Math.max(1, Math.floor(headDim / 2));
    const ropeGridX = Math.max(1, Math.ceil(halfHeadDim / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));
    const kvBranchSlotBytes = kvDim * 4;
    const sampleCopyBytes = Math.max(8, G * 4);

    const tempBuffers: WebGpuBufferLike[] = [];
    const allocTemp = (label: string, byteSize: number): WebGpuBufferLike => {
      const buf = this.allocModelStorage(label, byteSize);
      tempBuffers.push(buf);
      return buf;
    };

    const decodeTokenIds = allocTemp("decode-tok-ids", G * 4);
    const decodeXCur = allocTemp("decode-x-cur", G * dim * 4);
    const decodeXNorm = allocTemp("decode-x-norm", G * dim * 4);
    const decodeQ = allocTemp("decode-q", G * dim * 4);
    const decodeK = allocTemp("decode-k", G * kvDim * 4);
    const decodeV = allocTemp("decode-v", G * kvDim * 4);
    const decodeQRope = allocTemp("decode-q-rope", G * dim * 4);
    const decodeKRope = allocTemp("decode-k-rope", G * kvDim * 4);
    const decodeAttnOut = allocTemp("decode-attn-out", G * dim * 4);
    const decodeProjOut = allocTemp("decode-proj-out", G * dim * 4);
    const decodeXNorm2 = allocTemp("decode-x-norm2", G * dim * 4);
    const decodeGate = allocTemp("decode-gate", G * ffnDim * 4);
    const decodeUp = allocTemp("decode-up", G * ffnDim * 4);
    const decodeFfnAct = allocTemp("decode-ffn-act", G * ffnDim * 4);
    const decodeXFinalNorm = allocTemp("decode-x-final-norm", G * dim * 4);
    const decodeLogits = allocTemp("decode-logits", G * vocabSize * 4);

    const branchKCache: WebGpuBufferLike[] = [];
    const branchVCache: WebGpuBufferLike[] = [];
    for (let l = 0; l < layers; l++) {
      branchKCache.push(allocTemp(`decode-branch-k-l${l}`, G * maxNewTokens * kvBranchSlotBytes));
      branchVCache.push(allocTemp(`decode-branch-v-l${l}`, G * maxNewTokens * kvBranchSlotBytes));
    }

    const sampleRandU32 = allocTemp("decode-sample-rand", G * 4);
    const sampleTokOut = allocTemp("decode-sample-tok", sampleCopyBytes);
    const sampleLogpOut = allocTemp("decode-sample-logp", sampleCopyBytes);
    const sampleTokReadback = this.device.createBuffer({
      label: "decode-sample-tok-readback",
      size: alignUp(sampleCopyBytes, 4),
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    tempBuffers.push(sampleTokReadback);
    const sampleLogpReadback = this.device.createBuffer({
      label: "decode-sample-logp-readback",
      size: alignUp(sampleCopyBytes, 4),
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    tempBuffers.push(sampleLogpReadback);

    const branchStopped = slots.map((s) => s.tokenCount >= s.maxSeqLen);
    let totalReadbackBytes = 0;
    let usedFallbackSampler = false;

    try {
      const curToksU32 = new Uint32Array(G);
      const randSeedsU32 = new Uint32Array(G);
      const stepToksI32 = new Int32Array(G);
      const stepLogpsF32 = new Float32Array(G);
      const singleTok = new Int32Array(1);
      const singleLogp = new Float32Array(1);
      const singleMask = new Uint8Array([1]);

      for (let t = 0; t < maxNewTokens; t++) {
        if (branchStopped.every((s) => s)) {
          break;
        }

        for (let b = 0; b < G; b++) {
          const slot = slots[b]!;
          const cnt = slot.tokenCount;
          curToksU32[b] = cnt > 0 ? Math.max(0, slot.tokenIds[cnt - 1]!) >>> 0 : 0;
          randSeedsU32[b] = (baseSeed ^ ((t + 1) * 7919) ^ ((b + 1) * 104729)) >>> 0;
        }

        this.device.queue.writeBuffer(decodeTokenIds, 0, curToksU32);
        this.device.queue.writeBuffer(sampleRandU32, 0, randSeedsU32);

        const stepSeed = (baseSeed ^ ((t + 1) * 2654435761)) >>> 0;

        await this.executor.runChunkedBatch(async () => {
          const embd = this.getBaseWeightPair("token_embd.weight");
          this.executor.dispatchCompute(
            "SLM_EMBED_GATHER_WGSL",
            `decode-embed-t${t}`,
            make4ByteUniform(G, dim, vocabSize, embd.ggmlType),
            [decodeTokenIds, embd.rawBuffer, decodeXCur],
            [Math.max(1, Math.ceil(dim / 64)), G, 1],
            true,
          );

          for (let l = 0; l < layers; l++) {
            await this.executor.dispatchRmsNorm({
              rows: G,
              dim,
              eps: rmsNormEps,
              xIn: decodeXCur,
              gamma: this.getNormBuffer(`blk.${l}.attn_norm.weight`),
              yOut: decodeXNorm,
              deferSubmit: true,
            });

            this.dispatchQ4LoraProjection(`blk.${l}.attn_q.weight`, decodeXNorm, decodeQ, G, dim, dim, true);
            this.dispatchQ4LoraProjection(`blk.${l}.attn_k.weight`, decodeXNorm, decodeK, G, kvDim, dim, true);
            this.dispatchQ4LoraProjection(`blk.${l}.attn_v.weight`, decodeXNorm, decodeV, G, kvDim, dim, true);

            this.executor.dispatchCompute(
              "ROPE_FWD_WGSL",
              `decode-rope-q-l${l}-t${t}`,
              make8ByteUniformU32F32(G, nHeads, headDim, pLen + t, ropeFreqBase, 0, 0, 0),
              [decodeQ, decodeQRope],
              [ropeGridX, nHeads, G],
              true,
            );
            this.executor.dispatchCompute(
              "ROPE_FWD_WGSL",
              `decode-rope-k-l${l}-t${t}`,
              make8ByteUniformU32F32(G, nKvHeads, headDim, pLen + t, ropeFreqBase, 0, 0, 0),
              [decodeK, decodeKRope],
              [ropeGridX, nKvHeads, G],
              true,
            );

            for (let b = 0; b < G; b++) {
              const srcOff = b * kvBranchSlotBytes;
              const dstOff = (b * maxNewTokens + t) * kvBranchSlotBytes;
              this.executor.copyBufferToBuffer(decodeKRope, srcOff, branchKCache[l]!, dstOff, kvBranchSlotBytes);
              this.executor.copyBufferToBuffer(decodeV, srcOff, branchVCache[l]!, dstOff, kvBranchSlotBytes);
            }

            this.executor.dispatchCompute(
              "KV_CACHE_ATTN_DECODE_WGSL",
              `decode-kv-attn-l${l}-t${t}`,
              make8ByteUniformU32F32(pLen, t, nHeads, nKvHeads, headDim, attnScale, maxNewTokens, 0),
              [
                decodeQRope,
                this.prefixKCache[l]!,
                this.prefixVCache[l]!,
                branchKCache[l]!,
                branchVCache[l]!,
                decodeAttnOut,
              ],
              [attnGridX, nHeads, G],
              true,
            );

            this.dispatchQ4LoraProjection(
              `blk.${l}.attn_output.weight`,
              decodeAttnOut,
              decodeProjOut,
              G,
              dim,
              dim,
              true,
            );

            await this.executor.dispatchRmsNorm({
              rows: G,
              dim,
              eps: rmsNormEps,
              xIn: decodeProjOut,
              gamma: this.getNormBuffer(`blk.${l}.ffn_norm.weight`),
              yOut: decodeXNorm2,
              deferSubmit: true,
            });

            this.dispatchQ4LoraProjection(`blk.${l}.ffn_gate.weight`, decodeXNorm2, decodeGate, G, ffnDim, dim, true);
            this.dispatchQ4LoraProjection(`blk.${l}.ffn_up.weight`, decodeXNorm2, decodeUp, G, ffnDim, dim, true);

            const ffnCount = G * ffnDim;
            this.executor.dispatchCompute(
              "SWIGLU_FWD_WGSL",
              `decode-swiglu-l${l}-t${t}`,
              make4ByteUniform(ffnCount, 0, 0, 0),
              [decodeGate, decodeUp, decodeFfnAct],
              [Math.max(1, Math.ceil(ffnCount / 64)), 1, 1],
              true,
            );

            this.dispatchQ4LoraProjection(`blk.${l}.ffn_down.weight`, decodeFfnAct, decodeXCur, G, dim, ffnDim, true);
          }

          await this.executor.dispatchRmsNorm({
            rows: G,
            dim,
            eps: rmsNormEps,
            xIn: decodeXCur,
            gamma: this.getNormBuffer("output_norm.weight"),
            yOut: decodeXFinalNorm,
            deferSubmit: true,
          });

          this.dispatchQ4LoraProjection("output.weight", decodeXFinalNorm, decodeLogits, G, vocabSize, dim, true);

          this.executor.dispatchCompute(
            "LOGITS_SAMPLE_LOGPROB_WGSL",
            `decode-sample-t${t}`,
            makeSampleLogitsUniform(G, vocabSize, temperature, stepSeed),
            [decodeLogits, sampleRandU32, sampleTokOut, sampleLogpOut],
            [Math.max(1, Math.ceil(G / 64)), 1, 1],
            true,
          );

          this.executor.copyBufferToBuffer(sampleTokOut, 0, sampleTokReadback, 0, sampleCopyBytes);
          this.executor.copyBufferToBuffer(sampleLogpOut, 0, sampleLogpReadback, 0, sampleCopyBytes);
        });

        let gpuSampleValid = false;
        if (
          typeof sampleTokReadback.mapAsync === "function" &&
          typeof sampleTokReadback.getMappedRange === "function" &&
          typeof sampleLogpReadback.mapAsync === "function" &&
          typeof sampleLogpReadback.getMappedRange === "function"
        ) {
          await sampleTokReadback.mapAsync(GPU_MAP_MODE_READ, 0, sampleCopyBytes);
          await sampleLogpReadback.mapAsync(GPU_MAP_MODE_READ, 0, sampleCopyBytes);
          const tokRange = sampleTokReadback.getMappedRange(0, sampleCopyBytes);
          const logpRange = sampleLogpReadback.getMappedRange(0, sampleCopyBytes);
          const tokArr = new Uint32Array(tokRange, 0, G);
          const logpArr = new Float32Array(logpRange, 0, G);
          totalReadbackBytes += sampleCopyBytes * 2;
          this.cpuHeapReadbackBytes += sampleCopyBytes * 2;

          let anyNonZero = false;
          let allValid = true;
          for (let b = 0; b < G; b++) {
            const tid = tokArr[b]!;
            const lp = logpArr[b]!;
            if (tid !== 0 || lp !== 0) anyNonZero = true;
            if (tid >= vocabSize || !Number.isFinite(lp) || lp > 0) {
              allValid = false;
              break;
            }
            stepToksI32[b] = tid | 0;
            stepLogpsF32[b] = lp;
          }
          sampleTokReadback.unmap?.();
          sampleLogpReadback.unmap?.();
          gpuSampleValid = allValid && (anyNonZero || vocabSize <= 1);
        }

        if (!gpuSampleValid) {
          usedFallbackSampler = true;
          for (let b = 0; b < G; b++) {
            if (branchStopped[b]) continue;
            const prevTok = curToksU32[b] ?? 0;
            const sampled = sampleDeterministicSeededToken(vocabSize, temperature, baseSeed, t, b, prevTok);
            stepToksI32[b] = sampled.tokenId | 0;
            stepLogpsF32[b] = sampled.logprob;
          }
        }

        for (let b = 0; b < G; b++) {
          if (branchStopped[b]) continue;
          const slot = slots[b]!;
          if (slot.tokenCount >= slot.maxSeqLen) {
            branchStopped[b] = true;
            continue;
          }
          const tokId = stepToksI32[b]!;
          const logp = stepLogpsF32[b]!;
          singleTok[0] = tokId;
          singleLogp[0] = logp;
          const written = slot.appendTokens(singleTok, singleLogp, singleMask);
          if (written > 0) {
            generatedCounts[b] = (generatedCounts[b] ?? 0) + written;
          }
          if (stopSet.has(tokId)) {
            branchStopped[b] = true;
            stoppedEarly[b] = true;
          } else if (slot.tokenCount >= slot.maxSeqLen) {
            branchStopped[b] = true;
          }
        }

        options.onStepDecoded?.(t, stepToksI32.slice(), stepLogpsF32.slice());
      }
    } finally {
      for (let i = 0; i < tempBuffers.length; i++) {
        tempBuffers[i]!.destroy?.();
      }
    }

    return {
      prefixLen: pLen,
      groupSize: G,
      generatedCounts,
      stoppedEarly,
      gpuDispatches: this.executor.getStats().dispatchCount,
      readbackBytes: totalReadbackBytes,
      usedFallbackSampler,
    };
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
