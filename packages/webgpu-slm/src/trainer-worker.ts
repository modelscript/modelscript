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
import type { GgufQuantFormat } from "./gguf-ollama.js";
import { createModelScriptRlvrVerifier, type ModelScriptRlvrVerifierOptions } from "./rlvr-verifier-bridge.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";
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

export interface TrainerWorkerRequest {
  id: string;
  type: "start" | "run_pretrain" | "run_sft" | "run_rlvr" | "sample" | "export" | "cancel";
  recipe?: SlmTrainingRecipeV1 | undefined;
  input?: TrainerWorkerInput | undefined;
  quantOverride?: GgufQuantFormat | undefined;
  wasmUrl?: string | undefined;
  samplePrompt?: string | undefined;
  maxGenTokens?: number | undefined;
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
}

export type TrainerWorkerResult =
  FullPipelineResult | TrainerWorkerStageResult | SlmExportArtifacts | { cancelled: boolean };

export interface TrainerWorkerResponse {
  id: string;
  type: "progress" | "done" | "error";
  progress?: SlmTrainerProgress | undefined;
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

/**
 * Creates a stateful message handler for `TrainerWorkerRequest` messages
 * (`"start" | "export" | "cancel"`), streaming `"progress"`, `"done"`, and `"error"`
 * responses through `postMessage`.
 */
export function createTrainerWorkerHandler(postMessage: TrainerWorkerPostMessageFn): TrainerWorkerMessageHandler {
  let activeTrainer: WebGpuSlmTrainer | null = null;
  let activeModelKey: string | null = null;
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
    activeTrainer?.dispose();
    const wasm = await resolveWasm(req);
    const trainer = await WebGpuSlmTrainer.create(req.recipe, wasm);
    activeTrainer = trainer;
    activeModelKey = nextKey;
    return trainer;
  };

  return async (eventOrRequest: TrainerWorkerRequest | { data: TrainerWorkerRequest }): Promise<void> => {
    const req = unwrapRequest(eventOrRequest);

    try {
      if (req.type === "cancel") {
        cancelled = true;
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
        if (!req.recipe) {
          postMessage({ id: req.id, type: "error", error: "Trainer worker 'run_rlvr' request requires a recipe." });
          return;
        }
        cancelled = false;
        const trainer = await ensureTrainer(req, false);
        const rlvrPrompts = req.input?.rlvrPrompts ?? [];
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
