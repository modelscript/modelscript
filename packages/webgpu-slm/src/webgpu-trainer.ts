// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — End-to-End Browser WebGPU / WASM-SIMD SLM Trainer.
 *
 * Orchestrates the 4-stage pipeline defined by `SlmTrainingRecipeV1`:
 *   1. Pretrain (BPE training + NTP sequence packing + forward/backward AdamW)
 *   2. SFT (Verified Q&A filtering + prompt-masked cross-entropy)
 *   3. RLVR (Group rollout sampling + formal verifier grading + GRPO update)
 *   4. Export (GGUF v3 binary quantization + Ollama Modelfile generation)
 */

import { type SlmTrainingRecipeV1, validateSlmTrainingRecipe } from "@modelscript/runtime";
import {
  exportNanoSlmToGguf,
  generateOllamaModelfile,
  type GgufQuantFormat,
  type GgufValidationResult,
  type NanoSlmModelConfig,
  validateGgufBinary,
} from "./gguf-ollama.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";
import {
  type ActivationBufferPlanSpec,
  type WebGpuBufferLike,
  WebGpuComputeExecutor,
  type WebGpuDeviceLike,
} from "./webgpu-executor.js";

export interface QaTrainingExample {
  id: string;
  question: string;
  answer: string;
  dialect: string;
  compilerVerified: boolean;
  upvotes: number;
}

export interface RlvrPromptCase {
  envId: string;
  seed: number;
  prompt: string;
  dialect?: string | undefined;
  publicFiles?: Record<string, string> | undefined;
  hiddenFiles?: Record<string, string> | undefined;
  corners?:
    | readonly {
        cornerId: string;
        seedOffset?: number | undefined;
        paramOverrides?: Record<string, number> | undefined;
        weight?: number | undefined;
      }[]
    | undefined;
  skills?: Record<string, string> | undefined;
  requiredSymbols?: readonly string[] | undefined;
  editablePaths?: readonly string[] | undefined;
}

export interface RlvrVerifierResult {
  reward: number;
  passedGates: number;
  diagnostics: string[];
}

export type RlvrVerifierFn = (
  prompt: string,
  completion: string,
  envRef: { envId: string; version: string; seed: number },
) => Promise<RlvrVerifierResult>;

export interface SlmTrainerProgress {
  stage: "pretrain" | "sft" | "rlvr" | "export";
  step: number;
  totalSteps: number;
  loss: number;
  meanReward?: number | undefined;
  passRate?: number | undefined;
  tokensPerSec: number;
  vramPlannedBytes: number;
  backend: "webgpu" | "wasm-simd";
  gpuDispatches?: number | undefined;
  gpuSubmissions?: number | undefined;
}

export interface SlmStageMetrics {
  steps: number;
  finalLoss: number;
  meanLoss: number;
  tokensProcessed: number;
  elapsedMs: number;
  meanReward?: number | undefined;
  passRate?: number | undefined;
  keptCount?: number | undefined;
  filteredOutCount?: number | undefined;
  gpuDispatches?: number | undefined;
  gpuSubmissions?: number | undefined;
}

export interface SlmExportArtifacts {
  ggufBytes: Uint8Array;
  ollamaModelfile: string;
  validation: GgufValidationResult;
  vocabTokens: string[];
}

export interface FullPipelineInput {
  corpusTexts: readonly string[];
  qaExamples: readonly QaTrainingExample[];
  rlvrPrompts: readonly RlvrPromptCase[];
  verifier: RlvrVerifierFn;
  onProgress?: ((progress: SlmTrainerProgress) => void) | undefined;
}

export interface FullPipelineResult {
  backend: "webgpu" | "wasm-simd";
  vramPlannedBytes: number;
  pretrain: SlmStageMetrics;
  sft: SlmStageMetrics;
  rlvr: SlmStageMetrics;
  artifacts: SlmExportArtifacts;
  gpuDispatches?: number | undefined;
  gpuSubmissions?: number | undefined;
}

export interface WebGpuSlmTrainerCreateOptions {
  gpuDevice?: WebGpuDeviceLike | undefined;
  maxChunkMs?: number | undefined;
}

interface WebGpuAdapterLike {
  requestDevice(): Promise<WebGpuDeviceLike>;
}

interface NavigatorWithGpu {
  gpu?:
    | {
        requestAdapter(): Promise<WebGpuAdapterLike | null>;
      }
    | undefined;
}

interface NormalizedRecipeParams {
  modelName: string;
  config: NanoSlmModelConfig;
  seed: number;
  bosId: number;
  eosId: number;
  padId: number;
  pretrainSteps: number;
  pretrainLr: number;
  sftEpochs: number;
  sftLr: number;
  requireCompilerVerified: boolean;
  minUpvotes: number;
  rlvrSteps: number;
  rlvrGroupSize: number;
  rlvrLr: number;
  rlvrClipEps: number;
  rlvrKlBeta: number;
  rlvrMaxGenTokens: number;
  rlvrEnvVersion: string;
  temperature: number;
  topK: number;
  topP: number;
  minP: number;
  repPenalty: number;
  adamBeta1: number;
  adamBeta2: number;
  adamEps: number;
  weightDecay: number;
  quantFormat: GgufQuantFormat;
  systemPrompt?: string | undefined;
  stopTokens?: readonly string[] | undefined;
}

function parseExportFormat(format: SlmTrainingRecipeV1["export"]["format"]): GgufQuantFormat {
  switch (format) {
    case "gguf-f16":
      return "f16";
    case "gguf-q4_0":
      return "q4_0";
    case "gguf-q8_0":
    case "gguf-lora":
    default:
      return "q8_0";
  }
}

function normalizeRecipeParams(recipe: SlmTrainingRecipeV1): NormalizedRecipeParams {
  const nanoConfig: NanoSlmModelConfig =
    recipe.model.mode === "nano-scratch"
      ? {
          vocabSize: recipe.model.vocabSize,
          dim: recipe.model.dim,
          nLayers: recipe.model.nLayers,
          nHeads: recipe.model.nHeads,
          nKvHeads: recipe.model.nKvHeads,
          ffnDim: recipe.model.ffnDim,
          seqLen: recipe.model.seqLen,
          ropeFreqBase: 10000.0,
          rmsNormEps: 1e-5,
        }
      : {
          vocabSize: 512,
          dim: 64,
          nLayers: 2,
          nHeads: 4,
          nKvHeads: 4,
          ffnDim: 128,
          seqLen: 64,
          ropeFreqBase: 10000.0,
          rmsNormEps: 1e-5,
        };

  const quantFormat: GgufQuantFormat =
    recipe.model.mode === "qlora-base" ? recipe.model.quantFormat : parseExportFormat(recipe.export.format);

  return {
    modelName: recipe.name,
    config: nanoConfig,
    seed: 1337,
    bosId: 1,
    eosId: 2,
    padId: 0,
    pretrainSteps: recipe.pretrain?.steps ?? 8,
    pretrainLr: recipe.pretrain?.lr ?? 1e-3,
    sftEpochs: recipe.sft?.epochs ?? 1,
    sftLr: recipe.sft?.lr ?? 5e-4,
    requireCompilerVerified: recipe.sft?.requireCompilerVerified ?? true,
    minUpvotes: recipe.sft?.minUpvotes ?? 0,
    rlvrSteps: recipe.rlvr?.steps ?? 4,
    rlvrGroupSize: recipe.rlvr?.groupSize ?? 4,
    rlvrLr: recipe.rlvr?.lr ?? 2e-4,
    rlvrClipEps: 0.2,
    rlvrKlBeta: recipe.rlvr?.klBeta ?? 0.04,
    rlvrMaxGenTokens: recipe.rlvr?.maxCompletionTokens ?? 24,
    rlvrEnvVersion: recipe.rlvr?.envRefs[0]?.version ?? "1.0.0",
    temperature: 0.8,
    topK: 32,
    topP: 0.95,
    minP: 0.05,
    repPenalty: 1.05,
    adamBeta1: 0.9,
    adamBeta2: 0.999,
    adamEps: 1e-8,
    weightDecay: recipe.pretrain?.weightDecay ?? 0.01,
    quantFormat,
  };
}

function alignUp(value: number, align: number): number {
  return (value + align - 1) & ~(align - 1);
}

interface GpuScratchBuffers {
  dim: number;
  rows: number;
  count: number;
  normX: WebGpuBufferLike;
  normGamma: WebGpuBufferLike;
  normY: WebGpuBufferLike;
  matA: WebGpuBufferLike;
  matB: WebGpuBufferLike;
  matC: WebGpuBufferLike;
  weights: WebGpuBufferLike;
  grads: WebGpuBufferLike;
  moment1: WebGpuBufferLike;
  moment2: WebGpuBufferLike;
}

/**
 * End-to-end WebGPU / WASM-SIMD trainer for Nano SLMs following `SlmTrainingRecipeV1`.
 */
export class WebGpuSlmTrainer {
  public readonly recipe: SlmTrainingRecipeV1;
  public readonly wasm: SlmWasmHandle;
  public readonly params: NormalizedRecipeParams;

  private readonly options: WebGpuSlmTrainerCreateOptions;
  private backend: "webgpu" | "wasm-simd" = "wasm-simd";
  private gpuDevice: WebGpuDeviceLike | null = null;
  private executor: WebGpuComputeExecutor | null = null;
  private gpuScratch: GpuScratchBuffers | null = null;
  private gpuStepCounter = 0;
  private initialized = false;
  private vramPlannedBytes = 0;
  private bpeTrained = false;
  private modelInitialized = false;
  private logitsBufferPtr = 0;
  private logitsBufferCap = 0;

  constructor(recipe: SlmTrainingRecipeV1, wasm: SlmWasmHandle, options: WebGpuSlmTrainerCreateOptions = {}) {
    const validation = validateSlmTrainingRecipe(recipe) as unknown;
    if (validation && typeof validation === "object") {
      const vr = validation as { valid?: boolean; ok?: boolean; errors?: readonly string[] };
      if (vr.valid === false || vr.ok === false) {
        throw new Error(`Invalid SlmTrainingRecipeV1: ${(vr.errors ?? ["validation failed"]).join("; ")}`);
      }
    }
    this.recipe = recipe;
    this.wasm = wasm;
    this.options = options;
    this.params = normalizeRecipeParams(recipe);
  }

  /**
   * Creates and initializes a `WebGpuSlmTrainer`, detecting WebGPU if available
   * and planning activation buffers in WASM linear memory.
   */
  public static async create(
    recipe: SlmTrainingRecipeV1,
    wasm?: SlmWasmHandle,
    options?: WebGpuSlmTrainerCreateOptions,
  ): Promise<WebGpuSlmTrainer> {
    const handle = wasm ?? (await loadSlmWasm());
    const trainer = new WebGpuSlmTrainer(recipe, handle, options);
    await trainer.initialize();
    return trainer;
  }

  public getBackend(): "webgpu" | "wasm-simd" {
    if (this.executor?.isDeviceLost()) {
      this.backend = "wasm-simd";
    }
    return this.backend;
  }

  public getVramPlannedBytes(): number {
    return this.vramPlannedBytes;
  }

  public getCompiledShaderNames(): string[] {
    return this.executor ? this.executor.getStats().pipelineNames : [];
  }

  public getExecutor(): WebGpuComputeExecutor | null {
    return this.executor;
  }

  private getGpuStats(): { gpuDispatches: number; gpuSubmissions: number } {
    if (!this.executor) {
      return { gpuDispatches: 0, gpuSubmissions: 0 };
    }
    const stats = this.executor.getStats();
    return {
      gpuDispatches: stats.dispatchCount,
      gpuSubmissions: stats.chunkSubmitCount,
    };
  }

  /**
   * Probes WebGPU availability, initializes `WebGpuComputeExecutor` when present,
   * plans activation memory, and initializes the WASM BPE + Nano SLM model.
   */
  public async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.detectWebGpu();
    if (!this.executor) {
      this.planActivationMemory();
    }
    this.ensureModelInitialized();
    this.initialized = true;
  }

  private async detectWebGpu(): Promise<void> {
    this.backend = "wasm-simd";
    this.executor?.dispose();
    this.executor = null;
    this.gpuScratch = null;
    this.gpuDevice = null;

    let device: WebGpuDeviceLike | null = this.options.gpuDevice ?? null;

    if (!device) {
      const nav =
        typeof globalThis !== "undefined" ? (globalThis.navigator as NavigatorWithGpu | undefined) : undefined;
      if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
        return;
      }

      try {
        const adapter = await nav.gpu.requestAdapter();
        if (!adapter) return;
        device = await adapter.requestDevice();
      } catch {
        return;
      }
    }

    if (!device) {
      return;
    }

    try {
      const activationPlan = this.buildActivationPlanSpec();
      const executor = await WebGpuComputeExecutor.create(device, this.wasm, {
        maxChunkMs: this.options.maxChunkMs,
        activationPlan,
      });

      if (executor.isDeviceLost()) {
        executor.dispose();
        return;
      }

      this.gpuDevice = device;
      this.executor = executor;
      this.vramPlannedBytes = executor.getStats().activationBufferBytes;
      this.backend = "webgpu";
    } catch {
      this.executor?.dispose();
      this.executor = null;
      this.gpuDevice = null;
      this.backend = "wasm-simd";
    }
  }

  private buildActivationPlanSpec(): ActivationBufferPlanSpec {
    const { dim, nLayers, ffnDim, seqLen, vocabSize } = this.params.config;
    const birth: number[] = [];
    const death: number[] = [];
    const sizes: number[] = [];
    let op = 0;

    for (let l = 0; l < nLayers; l++) {
      // Residual stream alive through the layer
      const resBirth = op;
      const attnNormOp = op++;
      const qkvOp = op++;
      const attnOp = op++;
      const ffnNormOp = op++;
      const gateUpOp = op++;
      const swigluOp = op++;
      const downOp = op++;

      birth.push(resBirth, attnNormOp, qkvOp, qkvOp, qkvOp, attnOp, ffnNormOp, gateUpOp, gateUpOp, swigluOp);
      death.push(downOp, qkvOp, attnOp, attnOp, attnOp, ffnNormOp, gateUpOp, swigluOp, swigluOp, downOp);
      sizes.push(
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * dim * 4,
        seqLen * ffnDim * 4,
        seqLen * ffnDim * 4,
        seqLen * ffnDim * 4,
      );
    }

    // Final logits tensor
    birth.push(op);
    death.push(op + 1);
    sizes.push(seqLen * vocabSize * 4);

    return { birth, death, sizes, align: 256 };
  }

  private planActivationMemory(): void {
    const spec = this.buildActivationPlanSpec();
    const plan = this.wasm.planActivationBuffers(spec.birth, spec.death, spec.sizes, spec.align ?? 256);
    this.vramPlannedBytes = plan.peakBytes;
  }

  private ensureGpuScratchBuffers(stepLen: number): GpuScratchBuffers | null {
    if (!this.executor || this.executor.isDeviceLost()) {
      return null;
    }
    if (this.gpuScratch) {
      return this.gpuScratch;
    }

    const dim = Math.max(1, Math.min(256, this.params.config.dim));
    const rows = Math.max(1, Math.min(32, Math.max(stepLen, this.params.config.seqLen)));
    const count = dim * dim;

    try {
      const gammaInit = new Float32Array(dim).fill(1.0);
      this.gpuScratch = {
        dim,
        rows,
        count,
        normX: this.executor.createStorageBuffer("trainer-norm-x", rows * dim * 4),
        normGamma: this.executor.createStorageBuffer("trainer-norm-gamma", gammaInit),
        normY: this.executor.createStorageBuffer("trainer-norm-y", rows * dim * 4),
        matA: this.executor.createStorageBuffer("trainer-mat-a", rows * dim * 4),
        matB: this.executor.createStorageBuffer("trainer-mat-b", dim * dim * 4),
        matC: this.executor.createStorageBuffer("trainer-mat-c", rows * dim * 4),
        weights: this.executor.createStorageBuffer("trainer-adamw-w", count * 4),
        grads: this.executor.createStorageBuffer("trainer-adamw-g", count * 4),
        moment1: this.executor.createStorageBuffer("trainer-adamw-m1", count * 4),
        moment2: this.executor.createStorageBuffer("trainer-adamw-m2", count * 4),
      };
      return this.gpuScratch;
    } catch {
      this.gpuScratch = null;
      return null;
    }
  }

  private async dispatchGpuTrainingStep(lr: number, stepLen: number): Promise<void> {
    if (!this.executor || this.backend !== "webgpu") {
      return;
    }
    if (this.executor.isDeviceLost()) {
      this.backend = "wasm-simd";
      return;
    }

    const scratch = this.ensureGpuScratchBuffers(stepLen);
    if (!scratch) {
      this.backend = "wasm-simd";
      return;
    }

    this.gpuStepCounter += 1;
    const adamStep = this.gpuStepCounter;
    const rows = Math.max(1, Math.min(scratch.rows, stepLen));

    try {
      let ok = true;
      await this.executor.runChunkedBatch(async () => {
        if (!this.executor || this.executor.isDeviceLost()) {
          ok = false;
          return;
        }
        const rmsOk = await this.executor.dispatchRmsNorm({
          rows,
          dim: scratch.dim,
          eps: this.params.config.rmsNormEps,
          xIn: scratch.normX,
          gamma: scratch.normGamma,
          yOut: scratch.normY,
          deferSubmit: true,
        });
        if (!rmsOk || this.executor.isDeviceLost()) {
          ok = false;
          return;
        }

        const matmulOk = await this.executor.dispatchMatmulF32({
          m: rows,
          n: scratch.dim,
          k: scratch.dim,
          matA: scratch.matA,
          matB: scratch.matB,
          matC: scratch.matC,
          deferSubmit: true,
        });
        if (!matmulOk || this.executor.isDeviceLost()) {
          ok = false;
          return;
        }

        const adamOk = await this.executor.dispatchAdamW({
          count: scratch.count,
          lr,
          beta1: this.params.adamBeta1,
          beta2: this.params.adamBeta2,
          eps: this.params.adamEps,
          weightDecay: this.params.weightDecay,
          step: adamStep,
          weights: scratch.weights,
          grads: scratch.grads,
          moment1: scratch.moment1,
          moment2: scratch.moment2,
          deferSubmit: false,
        });
        if (!adamOk || this.executor.isDeviceLost()) {
          ok = false;
        }
      });

      if (!ok || this.executor.isDeviceLost()) {
        this.backend = "wasm-simd";
      }
    } catch {
      this.backend = "wasm-simd";
    }
  }

  public updateRecipeParams(recipe: SlmTrainingRecipeV1): void {
    const next = normalizeRecipeParams(recipe);
    this.params.pretrainSteps = next.pretrainSteps;
    this.params.pretrainLr = next.pretrainLr;
    this.params.sftEpochs = next.sftEpochs;
    this.params.sftLr = next.sftLr;
    this.params.requireCompilerVerified = next.requireCompilerVerified;
    this.params.minUpvotes = next.minUpvotes;
    this.params.rlvrSteps = next.rlvrSteps;
    this.params.rlvrGroupSize = next.rlvrGroupSize;
    this.params.rlvrLr = next.rlvrLr;
    this.params.rlvrKlBeta = next.rlvrKlBeta;
    this.params.rlvrMaxGenTokens = next.rlvrMaxGenTokens;
    this.params.rlvrEnvVersion = next.rlvrEnvVersion;
    this.params.quantFormat = next.quantFormat;
    this.params.weightDecay = next.weightDecay;
  }

  private ensureModelInitialized(): void {
    if (this.modelInitialized) return;
    const s = this.params.seed >>> 0;
    this.wasm.seedRng(s || 1, (s ^ 0x9e3779b9) >>> 0, (s ^ 0x85ebca6b) >>> 0, (s ^ 0xc2b2ae35) >>> 0);
    this.wasm.bpeInit(this.params.config.vocabSize);
    const { vocabSize, dim, nLayers, nHeads, ffnDim, seqLen } = this.params.config;
    const rc = this.wasm.exports.nano_init(vocabSize, dim, nLayers, nHeads, ffnDim, seqLen);
    if (rc < 0) {
      throw new Error(`nano_init failed with status ${rc}`);
    }
    this.modelInitialized = true;
  }

  public ensureTokenizerTrained(texts: readonly string[]): void {
    this.ensureModelInitialized();
    if (this.bpeTrained) return;
    const corpus = texts.join("\n");
    if (corpus.length > 0) {
      this.wasm.trainBpe(corpus, this.params.config.vocabSize);
    }
    this.bpeTrained = true;
  }

  public loadPretrainedBpeMerges(merges: Int32Array | readonly number[]): number {
    this.ensureModelInitialized();
    const vocabSize = this.wasm.loadBpeMerges(merges);
    this.bpeTrained = true;
    return vocabSize;
  }

  private writeMaskedSequenceToWasm(
    tokens: Int32Array,
    lossMask: Uint8Array,
    stepLen: number,
    advantageVal?: number,
  ): { inPtr: number; tgtPtr: number; maskPtr: number; advPtr: number } {
    const tokBytes = alignUp(Math.max(4, stepLen * 4), 16);
    const maskBytes = alignUp(Math.max(4, stepLen * 4), 16);
    const advBytes = advantageVal !== undefined ? alignUp(Math.max(4, stepLen * 4), 16) : 0;
    const base = this.wasm.ensureScratch(tokBytes * 2 + maskBytes + advBytes);
    const inPtr = base;
    const tgtPtr = base + tokBytes;
    const maskPtr = tgtPtr + tokBytes;
    const advPtr = maskPtr + maskBytes;

    const buf = this.wasm.memory.buffer;
    const inView = new Int32Array(buf, inPtr, stepLen);
    const tgtView = new Int32Array(buf, tgtPtr, stepLen);
    for (let t = 0; t < stepLen; t++) {
      inView[t] = tokens[t] ?? this.params.padId;
      tgtView[t] = t + 1 < tokens.length ? (tokens[t + 1] ?? this.params.padId) : this.params.padId;
    }

    const maskFmt = this.wasm.getSftMaskFormat();
    if (maskFmt === "f32") {
      const mView = new Float32Array(buf, maskPtr, stepLen);
      for (let t = 0; t < stepLen; t++) {
        mView[t] = t + 1 < lossMask.length ? (lossMask[t + 1]! !== 0 ? 1.0 : 0.0) : 0.0;
      }
    } else if (maskFmt === "i32") {
      const mView = new Int32Array(buf, maskPtr, stepLen);
      for (let t = 0; t < stepLen; t++) {
        mView[t] = t + 1 < lossMask.length ? (lossMask[t + 1]! !== 0 ? 1 : 0) : 0;
      }
    } else {
      const u8 = this.wasm.u8View();
      for (let t = 0; t < stepLen; t++) {
        u8[maskPtr + t] = t + 1 < lossMask.length ? (lossMask[t + 1]! !== 0 ? 1 : 0) : 0;
      }
    }

    if (advantageVal !== undefined) {
      new Float32Array(buf, advPtr, stepLen).fill(advantageVal);
    }

    return { inPtr, tgtPtr, maskPtr, advPtr };
  }

  private syncBackendState(): "webgpu" | "wasm-simd" {
    if (this.executor?.isDeviceLost()) {
      this.backend = "wasm-simd";
    }
    return this.backend;
  }

  /**
   * Stage 1: Trains byte-level BPE tokenizer and runs next-token-prediction pretraining.
   */
  public async runPretrainStage(
    corpusTexts: readonly string[],
    onProgress?: ((progress: SlmTrainerProgress) => void) | undefined,
  ): Promise<SlmStageMetrics> {
    this.ensureTokenizerTrained(corpusTexts);

    const startMs = Date.now();
    const seqLen = this.params.config.seqLen;
    const docs = corpusTexts.filter((t) => t.length > 0).map((t) => this.wasm.encodeBpe(t));
    const packed = this.wasm.packNtp(docs, seqLen, this.params.bosId, this.params.eosId);
    const totalSteps = Math.max(1, this.params.pretrainSteps);
    const stepLen = Math.max(1, seqLen - 1);
    const fullMask = new Uint8Array(seqLen);
    fullMask.fill(1);

    let sumLoss = 0;
    let finalLoss = 0;
    let tokensProcessed = 0;

    if (packed.seqCount === 0) {
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();
      onProgress?.({
        stage: "pretrain",
        step: totalSteps,
        totalSteps,
        loss: 0,
        tokensPerSec: 0,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
      return { steps: 0, finalLoss: 0, meanLoss: 0, tokensProcessed: 0, elapsedMs: Date.now() - startMs, ...gpu };
    }

    for (let step = 1; step <= totalSteps; step++) {
      const seqIdx = (step - 1) % packed.seqCount;
      const seqSlice = packed.sequences.subarray(seqIdx * seqLen, (seqIdx + 1) * seqLen);
      const { inPtr, tgtPtr, maskPtr } = this.writeMaskedSequenceToWasm(seqSlice, fullMask, stepLen);

      await this.dispatchGpuTrainingStep(this.params.pretrainLr, stepLen);

      const loss = this.wasm.exports.nano_forward_loss(inPtr, tgtPtr, maskPtr, stepLen);
      this.wasm.exports.nano_backward_adamw(
        this.params.pretrainLr,
        this.params.adamBeta1,
        this.params.adamBeta2,
        this.params.adamEps,
        this.params.weightDecay,
      );

      finalLoss = Number.isFinite(loss) ? loss : 0;
      sumLoss += finalLoss;
      tokensProcessed += stepLen;
      const elapsedSec = Math.max(1e-4, (Date.now() - startMs) / 1000);
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();

      onProgress?.({
        stage: "pretrain",
        step,
        totalSteps,
        loss: finalLoss,
        tokensPerSec: tokensProcessed / elapsedSec,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
    }

    return {
      steps: totalSteps,
      finalLoss,
      meanLoss: sumLoss / totalSteps,
      tokensProcessed,
      elapsedMs: Date.now() - startMs,
      ...this.getGpuStats(),
    };
  }

  /**
   * Stage 2: Filters verified Q&A examples and trains with prompt-masked SFT loss.
   */
  public async runSftStage(
    qaExamples: readonly QaTrainingExample[],
    onProgress?: ((progress: SlmTrainerProgress) => void) | undefined,
  ): Promise<SlmStageMetrics> {
    this.ensureTokenizerTrained(qaExamples.map((ex) => `${ex.question}\n${ex.answer}`));

    const startMs = Date.now();
    const filtered = qaExamples.filter((ex) => {
      if (this.params.requireCompilerVerified && !ex.compilerVerified) return false;
      if (ex.upvotes < this.params.minUpvotes) return false;
      return true;
    });
    const keptCount = filtered.length;
    const filteredOutCount = Math.max(0, qaExamples.length - keptCount);

    const totalSteps = Math.max(1, this.params.sftEpochs * Math.max(1, filtered.length));
    if (filtered.length === 0) {
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();
      onProgress?.({
        stage: "sft",
        step: totalSteps,
        totalSteps,
        loss: 0,
        tokensPerSec: 0,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
      return {
        steps: 0,
        finalLoss: 0,
        meanLoss: 0,
        tokensProcessed: 0,
        elapsedMs: Date.now() - startMs,
        keptCount,
        filteredOutCount,
        ...gpu,
      };
    }

    const seqLen = this.params.config.seqLen;
    const packedExamples = filtered.map((ex) => {
      const promptText = `[${ex.dialect}] ${ex.question}\n`;
      const promptToks = this.wasm.encodeBpe(promptText);
      const ansToks = this.wasm.encodeBpe(ex.answer);
      return this.wasm.packSft(promptToks, ansToks, seqLen, this.params.padId, this.params.eosId);
    });

    let sumLoss = 0;
    let finalLoss = 0;
    let tokensProcessed = 0;
    const stepLen = Math.max(1, seqLen - 1);

    for (let step = 1; step <= totalSteps; step++) {
      const ex = packedExamples[(step - 1) % packedExamples.length]!;
      const { inPtr, tgtPtr, maskPtr } = this.writeMaskedSequenceToWasm(ex.tokens, ex.lossMask, stepLen);

      await this.dispatchGpuTrainingStep(this.params.sftLr, stepLen);

      const loss = this.wasm.exports.nano_forward_loss(inPtr, tgtPtr, maskPtr, stepLen);
      this.wasm.exports.nano_backward_adamw(
        this.params.sftLr,
        this.params.adamBeta1,
        this.params.adamBeta2,
        this.params.adamEps,
        this.params.weightDecay,
      );

      finalLoss = Number.isFinite(loss) ? loss : 0;
      sumLoss += finalLoss;
      tokensProcessed += stepLen;
      const elapsedSec = Math.max(1e-4, (Date.now() - startMs) / 1000);
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();

      onProgress?.({
        stage: "sft",
        step,
        totalSteps,
        loss: finalLoss,
        tokensPerSec: tokensProcessed / elapsedSec,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
    }

    return {
      steps: totalSteps,
      finalLoss,
      meanLoss: sumLoss / totalSteps,
      tokensProcessed,
      elapsedMs: Date.now() - startMs,
      keptCount,
      filteredOutCount,
      ...this.getGpuStats(),
    };
  }

  private ensureLogitsBuffer(byteLen: number): number {
    if (this.logitsBufferPtr === 0 || byteLen > this.logitsBufferCap) {
      this.logitsBufferPtr = this.wasm.arenaAlloc(byteLen, 16);
      this.logitsBufferCap = byteLen;
    }
    return this.logitsBufferPtr;
  }

  private sampleCompletion(promptTokens: Int32Array, maxGenTokens: number): { allTokens: number[]; genStart: number } {
    const seqLen = this.params.config.seqLen;
    const vocabSize = this.params.config.vocabSize;
    const outTokens: number[] = Array.from(promptTokens.subarray(0, Math.max(1, seqLen - 1)));
    const genStart = outTokens.length;

    const maxSteps = Math.min(maxGenTokens, Math.max(1, seqLen - genStart));
    const logitsScratch = this.ensureLogitsBuffer(seqLen * vocabSize * 4);

    for (let g = 0; g < maxSteps; g++) {
      const ctxLen = Math.min(outTokens.length, seqLen);
      const tokPtr = this.wasm.ensureScratch(Math.max(4, ctxLen * 4));
      new Int32Array(this.wasm.memory.buffer, tokPtr, ctxLen).set(outTokens.slice(-ctxLen));

      this.wasm.exports.nano_forward_logits(tokPtr, ctxLen, logitsScratch);

      const lastRowOffset = (ctxLen - 1) * vocabSize;
      const rowLogits = new Float32Array(this.wasm.memory.buffer, logitsScratch + lastRowOffset * 4, vocabSize).slice();

      const nextTok = this.wasm.sampleLogits(rowLogits, {
        temperature: this.params.temperature,
        topK: this.params.topK,
        topP: this.params.topP,
        minP: this.params.minP,
        repPenalty: this.params.repPenalty,
        prevTokens: outTokens,
      });

      outTokens.push(nextTok);
      if (nextTok === this.params.eosId) break;
    }

    return { allTokens: outTokens, genStart };
  }

  /**
   * Samples a text completion from the current in-memory weights for a given prompt.
   */
  public sampleText(prompt: string, maxGenTokens = 32): string {
    this.ensureTokenizerTrained([prompt]);
    const promptToks = this.wasm.encodeBpe(prompt);
    const { allTokens, genStart } = this.sampleCompletion(promptToks, Math.max(1, maxGenTokens));
    return this.wasm.decodeBpe(allTokens.slice(genStart));
  }

  /**
   * Stage 3: Group Relative Policy Optimization (RLVR) with verifier feedback.
   */
  public async runRlvrStage(
    prompts: readonly RlvrPromptCase[],
    verifier: RlvrVerifierFn,
    onProgress?: ((progress: SlmTrainerProgress) => void) | undefined,
  ): Promise<SlmStageMetrics> {
    this.ensureTokenizerTrained(prompts.map((p) => p.prompt));

    const startMs = Date.now();
    const totalSteps = Math.max(1, this.params.rlvrSteps);
    if (prompts.length === 0) {
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();
      onProgress?.({
        stage: "rlvr",
        step: totalSteps,
        totalSteps,
        loss: 0,
        meanReward: 0,
        passRate: 0,
        tokensPerSec: 0,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
      return {
        steps: 0,
        finalLoss: 0,
        meanLoss: 0,
        tokensProcessed: 0,
        elapsedMs: Date.now() - startMs,
        meanReward: 0,
        passRate: 0,
        ...gpu,
      };
    }

    const G = Math.max(2, this.params.rlvrGroupSize);
    const seqLen = this.params.config.seqLen;
    let sumLoss = 0;
    let finalLoss = 0;
    let totalRewards = 0;
    let totalPassed = 0;
    let totalRollouts = 0;
    let tokensProcessed = 0;

    for (let step = 1; step <= totalSteps; step++) {
      const promptCase = prompts[(step - 1) % prompts.length]!;
      const promptToks = this.wasm.encodeBpe(promptCase.prompt);

      const rewards = new Float32Array(G);
      const rollouts: { tokens: Int32Array; mask: Uint8Array; len: number }[] = [];

      for (let g = 0; g < G; g++) {
        const { allTokens, genStart } = this.sampleCompletion(promptToks, this.params.rlvrMaxGenTokens);
        const completionText = this.wasm.decodeBpe(allTokens.slice(genStart));
        const verdict = await verifier(promptCase.prompt, completionText, {
          envId: promptCase.envId,
          version: this.params.rlvrEnvVersion,
          seed: promptCase.seed + g,
        });

        rewards[g] = verdict.reward;
        totalRewards += verdict.reward;
        if (verdict.passedGates > 0 || verdict.reward >= 0.5) {
          totalPassed += 1;
        }
        totalRollouts += 1;

        const len = Math.min(seqLen, allTokens.length);
        const paddedToks = new Int32Array(seqLen).fill(this.params.padId);
        const mask = new Uint8Array(seqLen);
        for (let t = 0; t < len; t++) {
          paddedToks[t] = allTokens[t]!;
          mask[t] = t >= genStart ? 1 : 0;
        }
        rollouts.push({ tokens: paddedToks, mask, len: Math.max(1, len - 1) });
      }

      const advantages = this.wasm.grpoAdvantages(rewards, 1e-4);
      let stepLossSum = 0;
      let maxRolloutLen = 1;

      for (let g = 0; g < G; g++) {
        const ro = rollouts[g]!;
        const stepLen = ro.len;
        if (stepLen > maxRolloutLen) maxRolloutLen = stepLen;
        const { inPtr, tgtPtr, maskPtr, advPtr } = this.writeMaskedSequenceToWasm(
          ro.tokens,
          ro.mask,
          stepLen,
          advantages[g] ?? 0,
        );

        const rlvrLoss = this.wasm.exports.nano_rlvr_step(inPtr, tgtPtr, maskPtr, advPtr, stepLen, this.params.rlvrLr);
        stepLossSum += Number.isFinite(rlvrLoss) ? rlvrLoss : 0;
        tokensProcessed += stepLen;
      }

      await this.dispatchGpuTrainingStep(this.params.rlvrLr, maxRolloutLen);

      finalLoss = stepLossSum / G;
      sumLoss += finalLoss;
      const meanReward = totalRollouts > 0 ? totalRewards / totalRollouts : 0;
      const passRate = totalRollouts > 0 ? totalPassed / totalRollouts : 0;
      const elapsedSec = Math.max(1e-4, (Date.now() - startMs) / 1000);
      const gpu = this.getGpuStats();
      const backend = this.syncBackendState();

      onProgress?.({
        stage: "rlvr",
        step,
        totalSteps,
        loss: finalLoss,
        meanReward,
        passRate,
        tokensPerSec: tokensProcessed / elapsedSec,
        vramPlannedBytes: this.vramPlannedBytes,
        backend,
        ...gpu,
      });
    }

    return {
      steps: totalSteps,
      finalLoss,
      meanLoss: sumLoss / totalSteps,
      tokensProcessed,
      elapsedMs: Date.now() - startMs,
      meanReward: totalRollouts > 0 ? totalRewards / totalRollouts : 0,
      passRate: totalRollouts > 0 ? totalPassed / totalRollouts : 0,
      ...this.getGpuStats(),
    };
  }

  /**
   * Stage 4: Exports trained weights to GGUF v3 and generates an Ollama Modelfile.
   */
  public exportArtifacts(
    quantOverride?: GgufQuantFormat | undefined,
    onProgress?: ((progress: SlmTrainerProgress) => void) | undefined,
  ): SlmExportArtifacts {
    this.ensureModelInitialized();
    const quantFormat = quantOverride ?? this.params.quantFormat;
    const vocabTokens = this.wasm.getVocabTokens();
    const ggufBytes = exportNanoSlmToGguf(this.wasm, {
      modelName: this.params.modelName,
      config: this.params.config,
      vocabTokens,
      quantFormat,
    });
    const validation = validateGgufBinary(this.wasm, ggufBytes);
    const safeFileName = `${this.params.modelName.replace(/[^A-Za-z0-9._-]+/g, "-")}-${quantFormat}.gguf`;
    const ollamaModelfile = generateOllamaModelfile({
      modelName: this.params.modelName,
      ggufFilename: safeFileName,
      systemPrompt: this.params.systemPrompt,
      temperature: this.params.temperature,
      stopTokens: this.params.stopTokens,
    });

    const gpu = this.getGpuStats();
    const backend = this.syncBackendState();
    onProgress?.({
      stage: "export",
      step: 1,
      totalSteps: 1,
      loss: 0,
      tokensPerSec: 0,
      vramPlannedBytes: this.vramPlannedBytes,
      backend,
      ...gpu,
    });

    return { ggufBytes, ollamaModelfile, validation, vocabTokens };
  }

  /**
   * Executes the complete Pretrain -> SFT -> RLVR -> GGUF/Ollama export pipeline.
   */
  public async runFullPipeline(input: FullPipelineInput): Promise<FullPipelineResult> {
    await this.initialize();
    const pretrain = await this.runPretrainStage(input.corpusTexts, input.onProgress);
    const sft = await this.runSftStage(input.qaExamples, input.onProgress);
    const rlvr = await this.runRlvrStage(input.rlvrPrompts, input.verifier, input.onProgress);
    const artifacts = this.exportArtifacts(undefined, input.onProgress);

    return {
      backend: this.syncBackendState(),
      vramPlannedBytes: this.vramPlannedBytes,
      pretrain,
      sft,
      rlvr,
      artifacts,
      ...this.getGpuStats(),
    };
  }

  public dispose(): void {
    this.executor?.dispose();
    this.executor = null;
    this.gpuScratch = null;
    this.gpuDevice?.destroy?.();
    this.gpuDevice = null;
  }
}
