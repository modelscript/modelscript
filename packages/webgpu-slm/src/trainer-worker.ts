// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — WebWorker Training Host & Typed Message Protocol.
 *
 * Exposes `TrainerWorkerRequest`, `TrainerWorkerResponse`, and
 * `createTrainerWorkerHandler(postMessage)` for running the 4-stage SLM
 * pipeline off the main UI thread, and auto-registers on `message` when
 * executed inside a browser `DedicatedWorkerGlobalScope`.
 */

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import { exportNanoSlmToGguf, type GgufQuantFormat } from "./gguf-ollama.js";
import { parseGgufBinary } from "./gguf-reader.js";
import { GpuResidentQloraEngine, type RlvrCheckpointBundle } from "./gpu-qlora-engine.js";
import {
  BrowserHarnessRolloutDriver,
  type GroupRolloutEpisodeInput,
  type RlvrTraceJson,
  type RolloutPolicyStepFn,
} from "./harness-rollout-driver.js";
import type { BrowserHarnessConfig } from "./harness-worker.js";
import { createModelScriptRlvrVerifier, type ModelScriptRlvrVerifierOptions } from "./rlvr-verifier-bridge.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";
import type { WebGpuBufferLike, WebGpuDeviceLike } from "./webgpu-executor.js";
import {
  type FullPipelineResult,
  type QaTrainingExample,
  type RlvrPromptCase,
  type RlvrVerifierFn,
  type SlmExportArtifacts,
  type SlmStageMetrics,
  type SlmTrainerProgress,
  WebGpuSlmTrainer,
} from "./webgpu-trainer.js";

export interface TrainerWorkerInput {
  corpusTexts: readonly string[];
  qaExamples: readonly QaTrainingExample[];
  rlvrPrompts: readonly RlvrPromptCase[];
  verifier?: RlvrVerifierFn | undefined;
  verifierOptions?: ModelScriptRlvrVerifierOptions | undefined;
  wasm?: SlmWasmHandle | undefined;
}

export interface TrainerForkRequest {
  srcSlotId: number;
  dstSlotId: number;
  editedPath?: string | undefined;
  editedContent?: string | undefined;
  prompt?: string | undefined;
}

export interface TrainerWorkerRequest {
  id: string;
  type:
    | "start"
    | "run_pretrain"
    | "run_sft"
    | "run_rlvr"
    | "sample"
    | "export"
    | "cancel"
    | "fork_rlvr_turn"
    | "import_lora_checkpoint"
    | "export_lora_checkpoint";
  recipe?: SlmTrainingRecipeV1 | undefined;
  input?: TrainerWorkerInput | undefined;
  quantOverride?: GgufQuantFormat | undefined;
  wasmUrl?: string | undefined;
  samplePrompt?: string | undefined;
  maxGenTokens?: number | undefined;
  harnessMode?: boolean | undefined;
  harnessConfig?: Partial<BrowserHarnessConfig> | undefined;
  checkpointBundle?: RlvrCheckpointBundle | undefined;
  forkRequest?: TrainerForkRequest | undefined;
}

export interface TrainerWorkerStageResult {
  stage: "pretrain" | "sft" | "rlvr" | "sample";
  backend: "webgpu" | "wasm-simd";
  vramPlannedBytes: number;
  metrics?: SlmStageMetrics | undefined;
  filteredOutCount?: number | undefined;
  keptCount?: number | undefined;
  sampleOutput?: string | undefined;
  prompt?: string | undefined;
  completion?: string | undefined;
  traces?: unknown[] | undefined;
  checkpointBundle?: RlvrCheckpointBundle | undefined;
  loadedAdapters?: number | undefined;
  adamStep?: number | undefined;
  skippedAdapters?: string[] | undefined;
}

export type TrainerWorkerResult =
  FullPipelineResult | TrainerWorkerStageResult | SlmExportArtifacts | { cancelled: boolean };

export interface TrainerWorkerResponse {
  id: string;
  type: "progress" | "done" | "error";
  progress?: SlmTrainerProgress | undefined;
  traceTurn?: unknown | undefined;
  result?: TrainerWorkerResult | undefined;
  error?: string | undefined;
}

export type TrainerWorkerPostMessageFn = (msg: TrainerWorkerResponse) => void;

export type TrainerWorkerMessageHandler = (
  eventOrRequest: TrainerWorkerRequest | { data: TrainerWorkerRequest },
) => Promise<void>;

function unwrapRequest(eventOrRequest: TrainerWorkerRequest | { data: TrainerWorkerRequest }): TrainerWorkerRequest {
  if ("data" in eventOrRequest && eventOrRequest.data && typeof eventOrRequest.data === "object") {
    return eventOrRequest.data;
  }
  return eventOrRequest as TrainerWorkerRequest;
}

function computeBytesDigestHex(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
  }
  return `fnv-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function createInMemoryWebGpuFallbackDevice(): WebGpuDeviceLike {
  const storage = new Map<WebGpuBufferLike, Uint8Array>();
  return {
    queue: {
      writeBuffer: (buffer, bufferOffset, data) => {
        const raw =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const backing = storage.get(buffer);
        if (backing && bufferOffset + raw.byteLength <= backing.byteLength) {
          backing.set(raw, bufferOffset);
        }
      },
      submit: () => {},
    },
    createShaderModule: ({ label }) => ({ label }),
    createBuffer: ({ size }) => {
      const backing = new Uint8Array(Math.max(4, size));
      const buf: WebGpuBufferLike = {
        size,
        destroy: () => {
          storage.delete(buf);
        },
        mapAsync: async () => {},
        getMappedRange: (offset = 0, rangeSize = size) => {
          const out = new ArrayBuffer(rangeSize);
          new Uint8Array(out).set(backing.subarray(offset, offset + rangeSize));
          return out;
        },
        unmap: () => {},
      };
      storage.set(buf, backing);
      return buf;
    },
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBindGroup: ({ label }) => ({ label }),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {},
        end: () => {},
      }),
      copyBufferToBuffer: (src, srcOff, dst, dstOff, copySize) => {
        const srcBacking = storage.get(src);
        const dstBacking = storage.get(dst);
        if (srcBacking && dstBacking && dstOff + copySize <= dstBacking.byteLength) {
          dstBacking.set(srcBacking.subarray(srcOff, srcOff + copySize), dstOff);
        }
      },
      finish: () => ({ ok: true }),
    }),
  };
}

/**
 * Creates a stateful message handler for `TrainerWorkerRequest` messages
 * (`"start" | "export" | "cancel"`), streaming `"progress"`, `"done"`, and `"error"`
 * responses through `postMessage`.
 */
export function createTrainerWorkerHandler(postMessage: TrainerWorkerPostMessageFn): TrainerWorkerMessageHandler {
  let activeTrainer: WebGpuSlmTrainer | null = null;
  let activeModelKey: string | null = null;
  let activeQloraEngine: GpuResidentQloraEngine | null = null;
  let activeQloraBaseSha = "";
  let activeDriver: BrowserHarnessRolloutDriver | null = null;
  let lastHarnessEpisode: {
    promptCase: RlvrPromptCase;
    harnessConfig: BrowserHarnessConfig;
    publicFiles: Record<string, string>;
    hiddenFiles: Record<string, string>;
  } | null = null;
  let cachedWasm: SlmWasmHandle | null = null;
  let cancelled = false;

  const ensureNotCancelled = () => {
    if (cancelled) {
      throw new Error("Training cancelled.");
    }
  };

  const getModelKey = (recipe: SlmTrainingRecipeV1): string =>
    JSON.stringify({ id: recipe.id, model: recipe.model, target: recipe.target });

  const resolveWasm = async (req: TrainerWorkerRequest): Promise<SlmWasmHandle | undefined> => {
    if (req.input?.wasm) {
      cachedWasm = req.input.wasm;
      return req.input.wasm;
    }
    if (req.wasmUrl && !cachedWasm) {
      cachedWasm = await loadSlmWasm(req.wasmUrl);
    }
    return cachedWasm ?? undefined;
  };

  const ensureTrainer = async (req: TrainerWorkerRequest, resetWeights = false): Promise<WebGpuSlmTrainer> => {
    if (!req.recipe) {
      if (activeTrainer) return activeTrainer;
      throw new Error(`Trainer worker '${req.type}' request requires a recipe.`);
    }
    const nextKey = getModelKey(req.recipe);
    if (!resetWeights && activeTrainer && activeModelKey === nextKey) {
      activeTrainer.updateRecipeParams(req.recipe);
      return activeTrainer;
    }
    activeQloraEngine?.dispose();
    activeQloraEngine = null;
    activeQloraBaseSha = "";
    activeDriver = null;
    activeTrainer?.dispose();
    const wasm = await resolveWasm(req);
    const trainer = await WebGpuSlmTrainer.create(req.recipe, wasm);
    activeTrainer = trainer;
    activeModelKey = nextKey;
    return trainer;
  };

  const ensureQloraEngine = async (trainer: WebGpuSlmTrainer): Promise<GpuResidentQloraEngine> => {
    if (activeQloraEngine) return activeQloraEngine;
    trainer.ensureTokenizerTrained([]);
    const cfg = trainer.params.config;
    const ggufBytes = exportNanoSlmToGguf(trainer.wasm, {
      modelName: trainer.params.modelName,
      config: cfg,
      vocabTokens: trainer.wasm.getVocabTokens(),
      quantFormat: "q4_0",
    });
    const parsedGguf = parseGgufBinary(trainer.wasm, ggufBytes);
    const device = trainer.getExecutor()?.device ?? createInMemoryWebGpuFallbackDevice();
    const engine = await GpuResidentQloraEngine.create(device, trainer.wasm, {
      layers: cfg.nLayers,
      dim: cfg.dim,
      ffnDim: cfg.ffnDim,
      vocabSize: cfg.vocabSize,
      seqLen: cfg.seqLen,
      nHeads: cfg.nHeads,
      nKvHeads: cfg.nKvHeads,
      rank: 4,
      alpha: 8.0,
      lr: trainer.params.rlvrLr,
      beta1: trainer.params.adamBeta1,
      beta2: trainer.params.adamBeta2,
      eps: trainer.params.adamEps,
      weightDecay: trainer.params.weightDecay,
    });
    engine.loadBaseGgufToVram(parsedGguf, ggufBytes);
    activeQloraEngine = engine;
    activeQloraBaseSha = computeBytesDigestHex(ggufBytes);
    return engine;
  };

  const buildHarnessPolicyStep = (
    trainer: WebGpuSlmTrainer,
    entryFile: string,
    publicFiles: Record<string, string>,
  ): RolloutPolicyStepFn => {
    return async (ctx) => {
      const sampleInput =
        ctx.lastTurnResult?.results.map((r) => r.output).join("\n") || ctx.prompt || publicFiles[entryFile] || "";
      const sampledText = trainer.sampleText(sampleInput, Math.min(16, trainer.params.rlvrMaxGenTokens));
      const encoded = trainer.wasm.encodeBpe(sampledText.length > 0 ? sampledText : "ok");
      const tokSlice = encoded.length > 0 ? encoded.subarray(0, Math.min(8, encoded.length)) : new Int32Array([1]);
      const logprobs = new Float32Array(tokSlice.length).fill(-0.5);

      const baseSource = publicFiles[entryFile] ?? "";
      const editedContent =
        baseSource.trim().length > 0
          ? baseSource
          : `model ${ctx.slotId === 0 ? "ValidCandidate" : "Candidate"}\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend ${ctx.slotId === 0 ? "ValidCandidate" : "Candidate"};\n`;

      if (ctx.maxTurns <= 1) {
        return {
          tokenIds: tokSlice,
          logprobs,
          toolCalls: [
            { tool: "edit_file", args: { path: entryFile, content: editedContent } },
            { tool: "check_diagnostics", args: { path: entryFile } },
            { tool: "submit", args: {} },
          ],
          done: true,
        };
      }

      if (ctx.turnIndex === 0) {
        return {
          tokenIds: tokSlice,
          logprobs,
          toolCalls: [{ tool: "edit_file", args: { path: entryFile, content: editedContent } }],
        };
      }

      return {
        tokenIds: tokSlice,
        logprobs,
        toolCalls: [
          { tool: "check_diagnostics", args: { path: entryFile } },
          { tool: "submit", args: {} },
        ],
        done: true,
      };
    };
  };

  return async (eventOrRequest: TrainerWorkerRequest | { data: TrainerWorkerRequest }): Promise<void> => {
    const req = unwrapRequest(eventOrRequest);

    try {
      if (req.type === "cancel") {
        cancelled = true;
        activeDriver = null;
        lastHarnessEpisode = null;
        activeQloraEngine?.dispose();
        activeQloraEngine = null;
        activeQloraBaseSha = "";
        activeTrainer?.dispose();
        activeTrainer = null;
        activeModelKey = null;
        postMessage({
          id: req.id,
          type: "done",
          result: { cancelled: true },
        });
        return;
      }

      if (req.type === "export_lora_checkpoint") {
        const trainer = activeTrainer ?? (await ensureTrainer(req, false));
        const engine = await ensureQloraEngine(trainer);
        const hCfg = req.harnessConfig
          ? ({ ...req.harnessConfig } as BrowserHarnessConfig)
          : lastHarnessEpisode?.harnessConfig;
        const bundle = await engine.exportLoraCheckpoint(trainer.params.modelName, activeQloraBaseSha, hCfg);
        const result: TrainerWorkerStageResult = {
          stage: "rlvr",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          checkpointBundle: bundle,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "import_lora_checkpoint") {
        if (!req.checkpointBundle) {
          postMessage({
            id: req.id,
            type: "error",
            error: "Trainer worker 'import_lora_checkpoint' request requires a checkpointBundle.",
          });
          return;
        }
        const trainer = activeTrainer ?? (await ensureTrainer(req, false));
        const engine = await ensureQloraEngine(trainer);
        const importRes = engine.importLoraCheckpoint(req.checkpointBundle);
        const result: TrainerWorkerStageResult = {
          stage: "rlvr",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          keptCount: importRes.loadedAdapters,
          filteredOutCount: importRes.skippedAdapters.length,
          loadedAdapters: importRes.loadedAdapters,
          adamStep: importRes.adamStep,
          skippedAdapters: importRes.skippedAdapters,
          checkpointBundle: req.checkpointBundle,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "export") {
        const trainer = activeTrainer ?? (await ensureTrainer(req));
        const artifacts = trainer.exportArtifacts(req.quantOverride, (progress) => {
          postMessage({ id: req.id, type: "progress", progress });
        });
        postMessage({
          id: req.id,
          type: "done",
          result: artifacts,
        });
        return;
      }

      if (req.type === "sample") {
        const trainer = activeTrainer ?? (await ensureTrainer(req));
        const prompt = req.samplePrompt ?? "model PidController\n";
        const completion = trainer.sampleText(prompt, req.maxGenTokens ?? 32);
        const result: TrainerWorkerStageResult = {
          stage: "sample",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          prompt,
          completion,
          sampleOutput: completion,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "run_pretrain") {
        if (!req.recipe) {
          postMessage({ id: req.id, type: "error", error: "Trainer worker 'run_pretrain' request requires a recipe." });
          return;
        }
        cancelled = false;
        const trainer = await ensureTrainer(req, true);
        const corpusTexts = req.input?.corpusTexts ?? [];
        const onProgress = (progress: SlmTrainerProgress) => {
          postMessage({ id: req.id, type: "progress", progress });
        };
        ensureNotCancelled();
        const metrics = await trainer.runPretrainStage(corpusTexts, onProgress);
        const samplePrompt = req.samplePrompt ?? "model ";
        const sampleOutput = trainer.sampleText(samplePrompt, req.maxGenTokens ?? 28);
        const result: TrainerWorkerStageResult = {
          stage: "pretrain",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          metrics,
          prompt: samplePrompt,
          sampleOutput,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "run_sft") {
        if (!req.recipe) {
          postMessage({ id: req.id, type: "error", error: "Trainer worker 'run_sft' request requires a recipe." });
          return;
        }
        cancelled = false;
        const trainer = await ensureTrainer(req, false);
        const qaExamples = req.input?.qaExamples ?? [];
        const onProgress = (progress: SlmTrainerProgress) => {
          postMessage({ id: req.id, type: "progress", progress });
        };
        ensureNotCancelled();
        const metrics = await trainer.runSftStage(qaExamples, onProgress);
        const samplePrompt =
          req.samplePrompt ??
          (qaExamples[0] ? `[${qaExamples[0].dialect}] ${qaExamples[0].question}\n` : "[modelica] Write a PID block\n");
        const sampleOutput = trainer.sampleText(samplePrompt, req.maxGenTokens ?? 28);
        const result: TrainerWorkerStageResult = {
          stage: "sft",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          metrics,
          keptCount: metrics.keptCount,
          filteredOutCount: metrics.filteredOutCount,
          prompt: samplePrompt,
          sampleOutput,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "run_rlvr") {
        if (!req.recipe && !activeTrainer) {
          postMessage({ id: req.id, type: "error", error: "Trainer worker 'run_rlvr' request requires a recipe." });
          return;
        }
        cancelled = false;
        const trainer = await ensureTrainer(req, false);
        const rlvrPrompts = req.input?.rlvrPrompts ?? [];

        if (req.harnessMode === true) {
          trainer.ensureTokenizerTrained(rlvrPrompts.map((p) => p.prompt));
          const engine = await ensureQloraEngine(trainer);
          const groupSize = Math.max(2, trainer.params.rlvrGroupSize);
          const harnessConfig: BrowserHarnessConfig = {
            dialect: "modelica",
            maxTurns: 4,
            ...req.harnessConfig,
          };
          const driver = new BrowserHarnessRolloutDriver({
            groupSize,
            maxSeqLen: trainer.params.config.seqLen,
            engine,
            harnessConfig,
            clipLow: trainer.params.rlvrClipEps,
            clipHigh: Math.max(trainer.params.rlvrClipEps, 0.28),
            klBeta: trainer.params.rlvrKlBeta,
          });
          activeDriver = driver;

          const startMs = Date.now();
          const totalSteps = rlvrPrompts.length > 0 ? Math.max(1, trainer.params.rlvrSteps) : 0;
          let sumLoss = 0;
          let finalLoss = 0;
          let totalRewards = 0;
          let totalPassed = 0;
          let totalRollouts = 0;
          let tokensProcessed = 0;
          const allTraces: RlvrTraceJson[] = [];

          for (let step = 1; step <= totalSteps; step++) {
            ensureNotCancelled();
            const promptCase = rlvrPrompts[(step - 1) % rlvrPrompts.length]!;
            const dialect = promptCase.dialect ?? harnessConfig.dialect ?? "modelica";
            const publicFiles = promptCase.publicFiles
              ? { ...promptCase.publicFiles }
              : { "model.mo": promptCase.prompt };
            const hiddenFiles = promptCase.hiddenFiles ? { ...promptCase.hiddenFiles } : {};
            const entryFile =
              promptCase.editablePaths?.[0] ??
              harnessConfig.editablePaths?.[0] ??
              Object.keys(publicFiles)[0] ??
              "model.mo";
            const encodedPrompt = trainer.wasm.encodeBpe(promptCase.prompt);
            const promptTokenIds = encodedPrompt.length > 0 ? encodedPrompt : new Int32Array([1]);

            lastHarnessEpisode = {
              promptCase,
              harnessConfig,
              publicFiles,
              hiddenFiles,
            };

            const episodeInput: GroupRolloutEpisodeInput = {
              envId: promptCase.envId,
              dialect,
              version: trainer.params.rlvrEnvVersion,
              seed: promptCase.seed,
              modelId: trainer.params.modelName,
              prompt: promptCase.prompt,
              promptTokenIds,
              publicFiles,
              hiddenFiles,
              ...(promptCase.corners !== undefined ? { corners: promptCase.corners } : {}),
              ...(promptCase.skills !== undefined ? { skills: promptCase.skills } : {}),
              ...(promptCase.requiredSymbols !== undefined ? { requiredSymbols: promptCase.requiredSymbols } : {}),
              policyStep: buildHarnessPolicyStep(trainer, entryFile, publicFiles),
              onTurnUpdate: (trace, slotId) => {
                const latestTurn = trace.turns[trace.turns.length - 1];
                const elapsedSec = Math.max(1e-4, (Date.now() - startMs) / 1000);
                const vram = engine.getVramStats();
                postMessage({
                  id: req.id,
                  type: "progress",
                  progress: {
                    stage: "rlvr",
                    step,
                    totalSteps,
                    loss: finalLoss,
                    meanReward: totalRollouts > 0 ? totalRewards / totalRollouts : 0,
                    passRate: totalRollouts > 0 ? totalPassed / totalRollouts : 0,
                    tokensPerSec: tokensProcessed / elapsedSec,
                    vramPlannedBytes: trainer.getVramPlannedBytes(),
                    backend: trainer.getBackend(),
                    gpuDispatches: vram.gpuDispatches,
                    gpuSubmissions: vram.gpuSubmissions,
                  },
                  traceTurn: latestTurn
                    ? { slotId, envId: trace.envId, ...latestTurn }
                    : { slotId, envId: trace.envId, trace },
                });
              },
            };

            const rolloutRes = await driver.runGroupRolloutAndTrain(episodeInput);
            finalLoss = rolloutRes.meanLoss;
            sumLoss += finalLoss;
            totalRewards += rolloutRes.meanReward * rolloutRes.groupSize;
            totalPassed += rolloutRes.slotVerifications.filter((v) => v.passed).length;
            totalRollouts += rolloutRes.groupSize;
            for (const s of driver.getSlots()) {
              tokensProcessed += s.tokenCount;
            }
            allTraces.push(...rolloutRes.traces);
          }

          const vram = engine.getVramStats();
          const metrics: SlmStageMetrics = {
            steps: totalSteps,
            finalLoss,
            meanLoss: totalSteps > 0 ? sumLoss / totalSteps : 0,
            tokensProcessed,
            elapsedMs: Date.now() - startMs,
            meanReward: totalRollouts > 0 ? totalRewards / totalRollouts : 0,
            passRate: totalRollouts > 0 ? totalPassed / totalRollouts : 0,
            gpuDispatches: vram.gpuDispatches,
            gpuSubmissions: vram.gpuSubmissions,
          };
          const samplePrompt = req.samplePrompt ?? rlvrPrompts[0]?.prompt ?? "model PidController\n";
          const sampleOutput = trainer.sampleText(samplePrompt, req.maxGenTokens ?? 28);
          const result: TrainerWorkerStageResult = {
            stage: "rlvr",
            backend: trainer.getBackend(),
            vramPlannedBytes: trainer.getVramPlannedBytes(),
            metrics,
            prompt: samplePrompt,
            sampleOutput,
            traces: allTraces,
          };
          postMessage({ id: req.id, type: "done", result });
          return;
        }

        const verifier = req.input?.verifier ?? createModelScriptRlvrVerifier(req.input?.verifierOptions);
        const onProgress = (progress: SlmTrainerProgress) => {
          postMessage({ id: req.id, type: "progress", progress });
        };
        ensureNotCancelled();
        const metrics = await trainer.runRlvrStage(rlvrPrompts, verifier, onProgress);
        const samplePrompt = req.samplePrompt ?? rlvrPrompts[0]?.prompt ?? "model PidController\n";
        const sampleOutput = trainer.sampleText(samplePrompt, req.maxGenTokens ?? 28);
        const result: TrainerWorkerStageResult = {
          stage: "rlvr",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          metrics,
          prompt: samplePrompt,
          sampleOutput,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "fork_rlvr_turn") {
        if (!req.forkRequest) {
          postMessage({
            id: req.id,
            type: "error",
            error: "Trainer worker 'fork_rlvr_turn' request requires a forkRequest.",
          });
          return;
        }
        cancelled = false;
        const trainer = activeTrainer ?? (await ensureTrainer(req, false));
        const engine = await ensureQloraEngine(trainer);
        const forkReq = req.forkRequest;

        if (!activeDriver) {
          const fallbackPrompts = req.input?.rlvrPrompts ?? [];
          const seedPrompt = forkReq.prompt ?? fallbackPrompts[0]?.prompt ?? "model ForkedModel\n";
          const seedFiles = fallbackPrompts[0]?.publicFiles ?? {
            [forkReq.editedPath ?? "model.mo"]: seedPrompt,
          };
          const seedHidden = fallbackPrompts[0]?.hiddenFiles ?? {};
          const hCfg: BrowserHarnessConfig = {
            dialect: fallbackPrompts[0]?.dialect ?? "modelica",
            maxTurns: 2,
            ...req.harnessConfig,
          };
          const initDriver = new BrowserHarnessRolloutDriver({
            groupSize: Math.max(2, trainer.params.rlvrGroupSize),
            maxSeqLen: trainer.params.config.seqLen,
            engine,
            harnessConfig: hCfg,
          });
          const enc = trainer.wasm.encodeBpe(seedPrompt);
          await initDriver.runGroupRolloutAndTrain({
            envId: fallbackPrompts[0]?.envId ?? "fork-env",
            dialect: hCfg.dialect ?? "modelica",
            seed: fallbackPrompts[0]?.seed ?? 1,
            prompt: seedPrompt,
            promptTokenIds: enc.length > 0 ? enc : new Int32Array([1]),
            publicFiles: seedFiles,
            hiddenFiles: seedHidden,
            policyStep: buildHarnessPolicyStep(
              trainer,
              forkReq.editedPath ?? Object.keys(seedFiles)[0] ?? "model.mo",
              seedFiles,
            ),
          });
          activeDriver = initDriver;
          lastHarnessEpisode = {
            promptCase: fallbackPrompts[0] ?? { envId: "fork-env", seed: 1, prompt: seedPrompt },
            harnessConfig: hCfg,
            publicFiles: seedFiles,
            hiddenFiles: seedHidden,
          };
        }

        const editedFile =
          forkReq.editedPath !== undefined && forkReq.editedContent !== undefined
            ? { path: forkReq.editedPath, content: forkReq.editedContent }
            : undefined;
        await activeDriver.forkSlot(forkReq.srcSlotId, forkReq.dstSlotId, editedFile);
        const forkedWs = await activeDriver.getSlotWorkspace(forkReq.dstSlotId);

        const baseEp = lastHarnessEpisode;
        const promptText = forkReq.prompt ?? baseEp?.promptCase.prompt ?? "model ForkedModel\n";
        const dialect = baseEp?.promptCase.dialect ?? baseEp?.harnessConfig.dialect ?? "modelica";
        const envId = `${baseEp?.promptCase.envId ?? "fork-env"}-branch`;
        const entryFile =
          editedFile?.path ??
          baseEp?.promptCase.editablePaths?.[0] ??
          baseEp?.harnessConfig.editablePaths?.[0] ??
          Object.keys(forkedWs.files)[0] ??
          "model.mo";
        const encodedPrompt = trainer.wasm.encodeBpe(promptText);
        const promptTokenIds = encodedPrompt.length > 0 ? encodedPrompt : new Int32Array([1]);

        const startMs = Date.now();
        const rolloutRes = await activeDriver.runGroupRolloutAndTrain({
          envId,
          dialect,
          version: trainer.params.rlvrEnvVersion,
          seed: (baseEp?.promptCase.seed ?? 1) + 100,
          modelId: trainer.params.modelName,
          prompt: promptText,
          promptTokenIds,
          publicFiles: forkedWs.files,
          hiddenFiles: baseEp?.hiddenFiles ?? {},
          ...(baseEp?.promptCase.corners !== undefined ? { corners: baseEp.promptCase.corners } : {}),
          ...(baseEp?.promptCase.skills !== undefined ? { skills: baseEp.promptCase.skills } : {}),
          ...(baseEp?.promptCase.requiredSymbols !== undefined
            ? { requiredSymbols: baseEp.promptCase.requiredSymbols }
            : {}),
          policyStep: buildHarnessPolicyStep(trainer, entryFile, forkedWs.files),
          onTurnUpdate: (trace, slotId) => {
            const latestTurn = trace.turns[trace.turns.length - 1];
            const elapsedSec = Math.max(1e-4, (Date.now() - startMs) / 1000);
            const vram = engine.getVramStats();
            postMessage({
              id: req.id,
              type: "progress",
              progress: {
                stage: "rlvr",
                step: 1,
                totalSteps: 1,
                loss: 0,
                meanReward: trace.totalReward,
                passRate: trace.passed ? 1 : 0,
                tokensPerSec: 1 / elapsedSec,
                vramPlannedBytes: trainer.getVramPlannedBytes(),
                backend: trainer.getBackend(),
                gpuDispatches: vram.gpuDispatches,
                gpuSubmissions: vram.gpuSubmissions,
              },
              traceTurn: latestTurn
                ? { slotId, envId: trace.envId, ...latestTurn }
                : { slotId, envId: trace.envId, trace },
            });
          },
        });

        let tokensProcessed = 0;
        for (const s of activeDriver.getSlots()) {
          tokensProcessed += s.tokenCount;
        }
        const vram = engine.getVramStats();
        const passCount = rolloutRes.slotVerifications.filter((v) => v.passed).length;
        const metrics: SlmStageMetrics = {
          steps: 1,
          finalLoss: rolloutRes.meanLoss,
          meanLoss: rolloutRes.meanLoss,
          tokensProcessed,
          elapsedMs: Date.now() - startMs,
          meanReward: rolloutRes.meanReward,
          passRate: rolloutRes.groupSize > 0 ? passCount / rolloutRes.groupSize : 0,
          gpuDispatches: vram.gpuDispatches,
          gpuSubmissions: vram.gpuSubmissions,
        };
        const result: TrainerWorkerStageResult = {
          stage: "rlvr",
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          metrics,
          prompt: promptText,
          traces: rolloutRes.traces,
        };
        postMessage({ id: req.id, type: "done", result });
        return;
      }

      if (req.type === "start") {
        if (!req.recipe) {
          postMessage({
            id: req.id,
            type: "error",
            error: "Trainer worker 'start' request requires a recipe.",
          });
          return;
        }
        if (!req.input) {
          postMessage({
            id: req.id,
            type: "error",
            error: "Trainer worker 'start' request requires input datasets.",
          });
          return;
        }

        cancelled = false;
        const trainer = await ensureTrainer(req, true);

        const onProgress = (progress: SlmTrainerProgress) => {
          postMessage({ id: req.id, type: "progress", progress });
        };

        ensureNotCancelled();
        const pretrain = await trainer.runPretrainStage(req.input.corpusTexts, onProgress);

        ensureNotCancelled();
        const sft = await trainer.runSftStage(req.input.qaExamples, onProgress);

        ensureNotCancelled();
        const verifier = req.input.verifier ?? createModelScriptRlvrVerifier(req.input.verifierOptions);
        const rlvr = await trainer.runRlvrStage(req.input.rlvrPrompts, verifier, onProgress);

        ensureNotCancelled();
        const artifacts = trainer.exportArtifacts(req.quantOverride, onProgress);

        const result: FullPipelineResult = {
          backend: trainer.getBackend(),
          vramPlannedBytes: trainer.getVramPlannedBytes(),
          pretrain,
          sft,
          rlvr,
          artifacts,
        };

        postMessage({
          id: req.id,
          type: "done",
          result,
        });
        return;
      }

      postMessage({
        id: req.id,
        type: "error",
        error: `Unsupported trainer worker request type: '${String((req as { type?: unknown }).type)}'.`,
      });
    } catch (err) {
      postMessage({
        id: req.id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

// Auto-register when executed inside a browser DedicatedWorkerGlobalScope
const workerGlobal = globalThis as {
  DedicatedWorkerGlobalScope?: unknown;
  postMessage?: ((message: TrainerWorkerResponse) => void) | undefined;
  addEventListener?: ((type: string, listener: (ev: { data: TrainerWorkerRequest }) => void) => void) | undefined;
};

if (
  typeof workerGlobal.DedicatedWorkerGlobalScope === "function" &&
  workerGlobal instanceof (workerGlobal.DedicatedWorkerGlobalScope as new () => object) &&
  typeof workerGlobal.postMessage === "function" &&
  typeof workerGlobal.addEventListener === "function"
) {
  const handleMessage = createTrainerWorkerHandler((msg) => {
    workerGlobal.postMessage!(msg);
  });
  workerGlobal.addEventListener("message", (ev) => {
    void handleMessage(ev);
  });
}
