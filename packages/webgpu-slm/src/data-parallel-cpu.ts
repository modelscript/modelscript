// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Multi-Worker Data-Parallel WASM SIMD128 CPU Trainer.
 *
 * Targets multi-core CPUs (e.g. 16-core Intel Core Ultra 9 285H) in the browser
 * without requiring `SharedArrayBuffer` or COOP/COEP headers. Coordinates `K`
 * WebWorker (or isolated in-process WASM) replicas over `Transferable`
 * Float32Array weights/gradients, averages gradients, and applies cosine-scheduled
 * AdamW updates on the coordinator.
 */

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import { evaluateWasmMicroBatchGrads, type DpWorkerRequest, type DpWorkerResponse } from "./data-parallel-worker.js";
import {
  exportNanoSlmToGguf,
  generateOllamaModelfile,
  validateGgufBinary,
  type GgufQuantFormat,
  type NanoSlmModelConfig,
} from "./gguf-ollama.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";
import type { SlmExportArtifacts, SlmStageMetrics } from "./webgpu-trainer.js";

export interface DataParallelCpuConfig {
  workerCount?: number | undefined;
  microBatchSize?: number | undefined;
  steps?: number | undefined;
  durationBudgetMs?: number | undefined;
  shouldStop?: (() => boolean) | undefined;
  probeIntervalSteps?: number | undefined;
  probePrompt?: string | undefined;
  lr?: number | undefined;
  minLr?: number | undefined;
  warmupSteps?: number | undefined;
  weightDecay?: number | undefined;
  wasmUrl?: string | undefined;
  workerUrl?: string | URL | undefined;
  createWorker?: (() => Worker) | undefined;
  seed?: number | undefined;
}

export interface DataParallelProgress {
  step: number;
  totalSteps: number;
  loss: number;
  lr: number;
  tokensPerSec: number;
  workerCount: number;
  paramCount: number;
  tokensProcessed: number;
  elapsedMs: number;
  remainingMs?: number | undefined;
  sampleOutput?: string | undefined;
}

export interface DataParallelRunResult {
  metrics: SlmStageMetrics;
  workerCount: number;
  paramCount: number;
  sampleOutput: string;
  artifacts?: SlmExportArtifacts | undefined;
}

interface ReplicaHandle {
  step(
    weights: Float32Array,
    sequences: Int32Array,
    seqLen: number,
    padId: number,
  ): Promise<{ loss: number; tokensProcessed: number; microBatches: number; grads: Float32Array }>;
  dispose(): void;
}

export function computeCosineLr(
  step: number,
  totalSteps: number,
  warmupSteps: number,
  peakLr: number,
  minLr: number,
): number {
  const s = Math.max(1, step);
  const w = Math.max(0, warmupSteps);
  if (w > 0 && s <= w) {
    return peakLr * (s / w);
  }
  const decaySteps = Math.max(1, totalSteps - w);
  const progress = Math.min(1, Math.max(0, (s - w) / decaySteps));
  const cosine = 0.5 * (1 + Math.cos(Math.PI * progress));
  return minLr + (peakLr - minLr) * cosine;
}

export function detectOptimalCpuWorkers(): number {
  if (typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number") {
    return Math.min(14, Math.max(2, navigator.hardwareConcurrency - 2));
  }
  return 4;
}

async function createWebWorkerReplica(
  workerFactory: () => Worker,
  wasmUrl: string | undefined,
  config: Pick<NanoSlmModelConfig, "vocabSize" | "dim" | "nLayers" | "nHeads" | "ffnDim" | "seqLen">,
): Promise<ReplicaHandle> {
  const worker = workerFactory();
  const resolvedWasmUrl =
    wasmUrl && typeof window !== "undefined" ? new URL(wasmUrl, window.location.href).href : wasmUrl;
  let reqSeq = 0;

  const call = (req: DpWorkerRequest, transfer: Transferable[] = []): Promise<DpWorkerResponse> =>
    new Promise((resolve, reject) => {
      const onMsg = (ev: MessageEvent<DpWorkerResponse>) => {
        const msg = ev.data;
        if (!msg || msg.id !== req.id) return;
        cleanup();
        if (msg.type === "error") {
          reject(new Error(msg.error || "DP worker error"));
        } else {
          resolve(msg);
        }
      };
      const onErr = (err: ErrorEvent) => {
        cleanup();
        reject(new Error(err.message || "DP worker execution error"));
      };
      const cleanup = () => {
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
      };
      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage(req, transfer);
    });

  await call({ id: `dp-init-${++reqSeq}`, type: "init", wasmUrl: resolvedWasmUrl, config });

  return {
    async step(weights, sequences, seqLen, padId) {
      const wCopy = weights.slice();
      const sCopy = sequences.slice();
      const res = await call(
        {
          id: `dp-step-${++reqSeq}`,
          type: "step",
          weights: wCopy,
          sequences: sCopy,
          seqLen,
          padId,
        },
        [wCopy.buffer, sCopy.buffer],
      );
      return {
        loss: res.loss ?? 0,
        tokensProcessed: res.tokensProcessed ?? 0,
        microBatches: res.microBatches ?? 1,
        grads: res.grads ?? new Float32Array(weights.length),
      };
    },
    dispose() {
      worker.terminate();
    },
  };
}

async function createInProcessReplica(
  wasmInput: string | URL | Uint8Array | ArrayBuffer | undefined,
  config: Pick<NanoSlmModelConfig, "vocabSize" | "dim" | "nLayers" | "nHeads" | "ffnDim" | "seqLen">,
): Promise<ReplicaHandle> {
  const wasm = await loadSlmWasm(wasmInput);
  const rc = wasm.exports.nano_init(
    config.vocabSize,
    config.dim,
    config.nLayers,
    config.nHeads,
    config.ffnDim,
    config.seqLen,
  );
  if (rc < 0) {
    throw new Error(`nano_init failed in DP replica (${rc})`);
  }
  return {
    async step(weights, sequences, seqLen, padId) {
      return evaluateWasmMicroBatchGrads(wasm, weights, sequences, seqLen, padId);
    },
    dispose() {
      // Nothing to terminate
    },
  };
}

/**
 * Multi-worker WASM SIMD128 data-parallel CPU trainer for Nano SLMs.
 */
export class DataParallelCpuTrainer {
  public readonly recipe: SlmTrainingRecipeV1;
  public readonly config: NanoSlmModelConfig;
  private readonly coordinator: SlmWasmHandle;
  private readonly replicas: ReplicaHandle[];
  private bpeTrained = false;

  private constructor(
    recipe: SlmTrainingRecipeV1,
    config: NanoSlmModelConfig,
    coordinator: SlmWasmHandle,
    replicas: ReplicaHandle[],
  ) {
    this.recipe = recipe;
    this.config = config;
    this.coordinator = coordinator;
    this.replicas = replicas;
  }

  public static async create(
    recipe: SlmTrainingRecipeV1,
    options: DataParallelCpuConfig = {},
    coordinatorWasm?: SlmWasmHandle,
  ): Promise<DataParallelCpuTrainer> {
    if (recipe.model.mode !== "nano-scratch") {
      throw new Error("DataParallelCpuTrainer requires a 'nano-scratch' model configuration.");
    }
    const m = recipe.model;
    const config: NanoSlmModelConfig = {
      vocabSize: m.vocabSize,
      dim: m.dim,
      nLayers: m.nLayers,
      nHeads: m.nHeads,
      nKvHeads: m.nKvHeads,
      ffnDim: m.ffnDim,
      seqLen: m.seqLen,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };

    const coordinator = coordinatorWasm ?? (await loadSlmWasm(options.wasmUrl));
    const seed = (options.seed ?? 1337) >>> 0;
    coordinator.seedRng(seed || 1, (seed ^ 0x9e3779b9) >>> 0, (seed ^ 0x85ebca6b) >>> 0, (seed ^ 0xc2b2ae35) >>> 0);
    coordinator.bpeInit(config.vocabSize);
    const rc = coordinator.exports.nano_init(
      config.vocabSize,
      config.dim,
      config.nLayers,
      config.nHeads,
      config.ffnDim,
      config.seqLen,
    );
    if (rc < 0) {
      throw new Error(`Coordinator nano_init failed (${rc})`);
    }

    const workerCount = Math.max(1, Math.min(16, Math.floor(options.workerCount ?? detectOptimalCpuWorkers())));
    const workerFactory =
      options.createWorker ??
      (options.workerUrl ? () => new Worker(options.workerUrl!, { type: "module" }) : undefined);
    const useWebWorkers = Boolean(workerFactory && typeof Worker !== "undefined");
    const replicas = await Promise.all(
      Array.from({ length: workerCount }, () =>
        useWebWorkers
          ? createWebWorkerReplica(workerFactory!, options.wasmUrl, config)
          : createInProcessReplica(options.wasmUrl, config),
      ),
    );

    return new DataParallelCpuTrainer(recipe, config, coordinator, replicas);
  }

  public getWorkerCount(): number {
    return this.replicas.length;
  }

  public getParamCount(): number {
    return this.coordinator.exports.nano_get_param_count();
  }

  public getWeights(): Float32Array {
    return this.coordinator.copyWeightsOut();
  }

  public loadWeights(weights: Float32Array): void {
    this.coordinator.loadWeightsIn(weights);
  }

  public ensureTokenizerTrained(texts: readonly string[]): void {
    if (this.bpeTrained) return;
    const corpus = texts.join("\n");
    if (corpus.length > 0) {
      this.coordinator.trainBpe(corpus, this.config.vocabSize);
    }
    this.bpeTrained = true;
  }

  public loadPretrainedBpeMerges(merges: Int32Array | readonly number[]): number {
    const vocabSize = this.coordinator.loadBpeMerges(merges);
    this.bpeTrained = true;
    return vocabSize;
  }

  /**
   * Trains across all `K` data-parallel WASM SIMD128 replicas with gradient averaging
   * and cosine-scheduled AdamW updates from raw text documents.
   */
  public async runPretrain(
    corpusTexts: readonly string[],
    options: DataParallelCpuConfig = {},
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    this.ensureTokenizerTrained(corpusTexts);

    const seqLen = this.config.seqLen;
    const docs = corpusTexts.filter((t) => t.length > 0).map((t) => this.coordinator.encodeBpe(t));
    const packed = this.coordinator.packNtp(docs, seqLen, 1, 2);
    return this.runPretrainPackedSequences(packed.sequences, packed.seqCount, options, onProgress);
  }

  /**
   * Trains across all `K` data-parallel WASM SIMD128 replicas directly from a
   * pre-tokenized flat `Uint16Array` or `Int32Array` token shard, supporting
   * timed training budgets (e.g. 3-minute runs) and cooperative cancellation.
   */
  public async runPretrainFromTokens(
    tokenIds: Uint16Array | Int32Array,
    options: DataParallelCpuConfig = {},
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    const seqLen = this.config.seqLen;
    const seqCount = Math.floor(tokenIds.length / seqLen);
    return this.runPretrainPackedSequences(tokenIds, seqCount, options, onProgress);
  }

  private async runPretrainPackedSequences(
    flatTokens: Uint16Array | Int32Array,
    seqCount: number,
    options: DataParallelCpuConfig,
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    const startMs = Date.now();
    const seqLen = this.config.seqLen;
    const durationBudgetMs =
      typeof options.durationBudgetMs === "number" && options.durationBudgetMs > 0
        ? options.durationBudgetMs
        : undefined;
    const totalSteps = Math.max(1, options.steps ?? (durationBudgetMs ? 100000 : (this.recipe.pretrain?.steps ?? 16)));
    const microBatchSize = Math.max(1, options.microBatchSize ?? this.recipe.pretrain?.microBatchSize ?? 2);
    const peakLr = Math.max(1e-6, options.lr ?? this.recipe.pretrain?.lr ?? 3e-3);
    const minLr = Math.max(1e-7, options.minLr ?? peakLr * 0.1);
    const warmupSteps = Math.max(
      0,
      options.warmupSteps ??
        this.recipe.pretrain?.warmupSteps ??
        Math.min(12, Math.max(2, Math.floor((durationBudgetMs ? 80 : totalSteps) / 4))),
    );
    const weightDecay = Math.max(0, options.weightDecay ?? this.recipe.pretrain?.weightDecay ?? 0.01);
    const paramCount = this.getParamCount();

    if (seqCount === 0) {
      return {
        metrics: { steps: 0, finalLoss: 0, meanLoss: 0, tokensProcessed: 0, elapsedMs: Date.now() - startMs },
        workerCount: this.replicas.length,
        paramCount,
        sampleOutput: "",
      };
    }

    const K = this.replicas.length;
    const avgGrads = new Float32Array(paramCount);
    const probePrompt = options.probePrompt ?? "<|user|> Hello! Who are you?\n<|assistant|> ";
    const probeInterval =
      typeof options.probeIntervalSteps === "number" && options.probeIntervalSteps > 0
        ? Math.floor(options.probeIntervalSteps)
        : 0;

    let sumLoss = 0;
    let finalLoss = 0;
    let tokensProcessed = 0;
    let seqCursor = 0;
    let stepsCompleted = 0;

    for (let step = 1; step <= totalSteps; step++) {
      if (options.shouldStop?.()) break;
      if (durationBudgetMs !== undefined && step > 1 && Date.now() - startMs >= durationBudgetMs) break;

      const weightsSnapshot = this.coordinator.copyWeightsOut();
      const workerPromises = this.replicas.map((replica) => {
        const batchSeqs = new Int32Array(microBatchSize * seqLen);
        for (let b = 0; b < microBatchSize; b++) {
          const idx = seqCursor % seqCount;
          seqCursor++;
          const srcBase = idx * seqLen;
          const dstBase = b * seqLen;
          for (let t = 0; t < seqLen; t++) {
            batchSeqs[dstBase + t] = flatTokens[srcBase + t]!;
          }
        }
        return replica.step(weightsSnapshot, batchSeqs, seqLen, 0);
      });

      const results = await Promise.all(workerPromises);

      avgGrads.fill(0);
      let totalBatches = 0;
      let stepLossSum = 0;
      for (const r of results) {
        const weight = r.microBatches;
        stepLossSum += r.loss * weight;
        totalBatches += weight;
        tokensProcessed += r.tokensProcessed;
        for (let i = 0; i < paramCount; i++) {
          avgGrads[i] = avgGrads[i]! + r.grads[i]!;
        }
      }

      const invTotal = totalBatches > 0 ? 1 / totalBatches : 1 / K;
      for (let i = 0; i < paramCount; i++) {
        avgGrads[i] = avgGrads[i]! * invTotal;
      }

      this.coordinator.getGradsView().set(avgGrads);
      const stepLr = computeCosineLr(step, totalSteps, warmupSteps, peakLr, minLr);
      this.coordinator.exports.nano_apply_adamw(stepLr, 0.9, 0.999, 1e-8, weightDecay);

      stepsCompleted = step;
      finalLoss = stepLossSum * invTotal;
      sumLoss += finalLoss;
      const elapsedMs = Date.now() - startMs;
      const elapsedSec = Math.max(1e-4, elapsedMs / 1000);
      const remainingMs = durationBudgetMs !== undefined ? Math.max(0, durationBudgetMs - elapsedMs) : undefined;
      const sampleOutput =
        probeInterval > 0 && step % probeInterval === 0 ? this.sampleText(probePrompt, 36) : undefined;

      onProgress?.({
        step,
        totalSteps,
        loss: finalLoss,
        lr: stepLr,
        tokensPerSec: tokensProcessed / elapsedSec,
        workerCount: K,
        paramCount,
        tokensProcessed,
        elapsedMs,
        remainingMs,
        sampleOutput,
      });

      if (options.shouldStop?.()) break;
      if (durationBudgetMs !== undefined && elapsedMs >= durationBudgetMs) break;
    }

    const finalSample = this.sampleText(probePrompt, 36);
    return {
      metrics: {
        steps: stepsCompleted,
        finalLoss,
        meanLoss: stepsCompleted > 0 ? sumLoss / stepsCompleted : 0,
        tokensProcessed,
        elapsedMs: Date.now() - startMs,
      },
      workerCount: K,
      paramCount,
      sampleOutput: finalSample,
    };
  }

  public sampleText(prompt: string, maxGenTokens = 32): string {
    this.ensureTokenizerTrained([prompt]);
    const promptToks = this.coordinator.encodeBpe(prompt);
    const outTokens: number[] = Array.from(promptToks.subarray(0, Math.max(1, this.config.seqLen - 1)));
    const genStart = outTokens.length;
    const maxSteps = Math.min(maxGenTokens, Math.max(1, this.config.seqLen - genStart));
    const logitsPtr = this.coordinator.arenaAlloc(this.config.seqLen * this.config.vocabSize * 4, 16);

    for (let g = 0; g < maxSteps; g++) {
      const ctxLen = Math.min(outTokens.length, this.config.seqLen);
      const tokPtr = this.coordinator.ensureScratch(Math.max(4, ctxLen * 4));
      new Int32Array(this.coordinator.memory.buffer, tokPtr, ctxLen).set(outTokens.slice(-ctxLen));
      this.coordinator.exports.nano_forward_logits(tokPtr, ctxLen, logitsPtr);
      const lastRowOffset = (ctxLen - 1) * this.config.vocabSize;
      const rowLogits = new Float32Array(
        this.coordinator.memory.buffer,
        logitsPtr + lastRowOffset * 4,
        this.config.vocabSize,
      ).slice();
      const nextTok = this.coordinator.sampleLogits(rowLogits, {
        temperature: 0.7,
        topK: 32,
        topP: 0.95,
        minP: 0.05,
        repPenalty: 1.05,
        prevTokens: outTokens,
      });
      outTokens.push(nextTok);
      if (nextTok === 2) break;
    }

    return this.coordinator.decodeBpe(outTokens.slice(genStart));
  }

  public exportArtifacts(quantFormat: GgufQuantFormat = "q4_0"): SlmExportArtifacts {
    const vocabTokens = this.coordinator.getVocabTokens();
    const ggufBytes = exportNanoSlmToGguf(this.coordinator, {
      modelName: this.recipe.name,
      config: this.config,
      vocabTokens,
      quantFormat,
    });
    const validation = validateGgufBinary(this.coordinator, ggufBytes);
    const safeFileName = `${this.recipe.name.replace(/[^A-Za-z0-9._-]+/g, "-")}-${quantFormat}.gguf`;
    const ollamaModelfile = generateOllamaModelfile({
      modelName: this.recipe.name,
      ggufFilename: safeFileName,
      systemPrompt: "You are a concise ModelScript engineering assistant.",
      temperature: 0.7,
    });
    return { ggufBytes, ollamaModelfile, validation, vocabTokens };
  }

  public dispose(): void {
    for (const replica of this.replicas) {
      replica.dispose();
    }
    this.replicas.length = 0;
  }
}
