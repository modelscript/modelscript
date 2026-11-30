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
import type { SlmWasmHandle } from "./wasm-bridge.js";
import {
  type FullPipelineResult,
  type QaTrainingExample,
  type RlvrPromptCase,
  type RlvrVerifierFn,
  type SlmExportArtifacts,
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
  type: "start" | "export" | "cancel";
  recipe?: SlmTrainingRecipeV1 | undefined;
  input?: TrainerWorkerInput | undefined;
  quantOverride?: GgufQuantFormat | undefined;
}

export type TrainerWorkerResult = FullPipelineResult | SlmExportArtifacts | { cancelled: boolean };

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
  let cancelled = false;

  const ensureNotCancelled = () => {
    if (cancelled) {
      throw new Error("Training cancelled.");
    }
  };

  return async (eventOrRequest: TrainerWorkerRequest | { data: TrainerWorkerRequest }): Promise<void> => {
    const req = unwrapRequest(eventOrRequest);

    try {
      if (req.type === "cancel") {
        cancelled = true;
        activeTrainer?.dispose();
        activeTrainer = null;
        postMessage({
          id: req.id,
          type: "done",
          result: { cancelled: true },
        });
        return;
      }

      if (req.type === "export") {
        if (!activeTrainer) {
          if (!req.recipe) {
            postMessage({
              id: req.id,
              type: "error",
              error: "Cannot export: no active trainer and no recipe provided.",
            });
            return;
          }
          activeTrainer = await WebGpuSlmTrainer.create(req.recipe, req.input?.wasm);
        }

        const artifacts = activeTrainer.exportArtifacts(req.quantOverride, (progress) => {
          postMessage({ id: req.id, type: "progress", progress });
        });
        postMessage({
          id: req.id,
          type: "done",
          result: artifacts,
        });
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
        activeTrainer?.dispose();
        const trainer = await WebGpuSlmTrainer.create(req.recipe, req.input.wasm);
        activeTrainer = trainer;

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
