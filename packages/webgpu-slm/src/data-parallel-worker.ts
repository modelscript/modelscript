// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Data-Parallel CPU Worker Replica.
 *
 * Holds one isolated WASM SIMD128 nano transformer replica in a browser
 * WebWorker (`DedicatedWorkerGlobalScope`), evaluates assigned micro-batch
 * sequences against broadcast weights, and returns `Transferable` Float32Array
 * gradients without requiring `SharedArrayBuffer` / COOP-COEP headers.
 */

import type { NanoSlmModelConfig } from "./gguf-ollama.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";

export interface DpWorkerInitRequest {
  id: string;
  type: "init";
  wasmUrl?: string | undefined;
  wasmBytes?: ArrayBuffer | undefined;
  config: Pick<NanoSlmModelConfig, "vocabSize" | "dim" | "nLayers" | "nHeads" | "ffnDim" | "seqLen">;
}

export interface DpWorkerStepRequest {
  id: string;
  type: "step";
  weights: Float32Array;
  sequences: Int32Array;
  seqLen: number;
  padId?: number | undefined;
}

export interface DpWorkerDisposeRequest {
  id: string;
  type: "dispose";
}

export type DpWorkerRequest = DpWorkerInitRequest | DpWorkerStepRequest | DpWorkerDisposeRequest;

export interface DpWorkerResponse {
  id: string;
  type: "ready" | "grads" | "disposed" | "error";
  loss?: number | undefined;
  tokensProcessed?: number | undefined;
  microBatches?: number | undefined;
  grads?: Float32Array | undefined;
  error?: string | undefined;
}

function alignUp(value: number, align: number): number {
  return (value + align - 1) & ~(align - 1);
}

/**
 * Evaluates a flat batch of `sequences` (`N * seqLen` int32 tokens) on a WASM
 * replica after loading `weights`, returning summed gradients and mean loss.
 */
export function evaluateWasmMicroBatchGrads(
  wasm: SlmWasmHandle,
  weights: Float32Array,
  sequences: Int32Array,
  seqLen: number,
  padId = 0,
): { loss: number; tokensProcessed: number; microBatches: number; grads: Float32Array } {
  wasm.loadWeightsIn(weights);
  wasm.exports.nano_zero_grads();

  const stepLen = Math.max(1, seqLen - 1);
  const microBatches = Math.max(1, Math.floor(sequences.length / seqLen));
  const tokBytes = alignUp(Math.max(4, stepLen * 4), 16);
  const base = wasm.ensureScratch(tokBytes * 2);
  const inPtr = base;
  const tgtPtr = base + tokBytes;

  let lossSum = 0;
  let tokensProcessed = 0;

  for (let b = 0; b < microBatches; b++) {
    const seqStart = b * seqLen;
    const buf = wasm.memory.buffer;
    const inView = new Int32Array(buf, inPtr, stepLen);
    const tgtView = new Int32Array(buf, tgtPtr, stepLen);
    for (let t = 0; t < stepLen; t++) {
      inView[t] = sequences[seqStart + t] ?? padId;
      tgtView[t] = t + 1 < seqLen ? (sequences[seqStart + t + 1] ?? padId) : padId;
    }

    const loss = wasm.exports.nano_forward_loss(inPtr, tgtPtr, 0, stepLen);
    wasm.exports.nano_backward_accumulate();
    lossSum += Number.isFinite(loss) ? loss : 0;
    tokensProcessed += stepLen;
  }

  return {
    loss: lossSum / microBatches,
    tokensProcessed,
    microBatches,
    grads: wasm.getGradsView().slice(),
  };
}

export function createDataParallelWorkerHandler(
  postMessage: (msg: DpWorkerResponse, transfer?: Transferable[]) => void,
): (ev: DpWorkerRequest | { data: DpWorkerRequest }) => Promise<void> {
  let wasm: SlmWasmHandle | null = null;

  return async (ev: DpWorkerRequest | { data: DpWorkerRequest }): Promise<void> => {
    const req = "data" in ev && ev.data ? ev.data : (ev as DpWorkerRequest);
    try {
      if (req.type === "dispose") {
        wasm = null;
        postMessage({ id: req.id, type: "disposed" });
        return;
      }

      if (req.type === "init") {
        wasm = await loadSlmWasm(req.wasmBytes ?? req.wasmUrl);
        const c = req.config;
        const rc = wasm.exports.nano_init(c.vocabSize, c.dim, c.nLayers, c.nHeads, c.ffnDim, c.seqLen);
        if (rc < 0) {
          throw new Error(`nano_init failed in DP worker (${rc})`);
        }
        postMessage({ id: req.id, type: "ready" });
        return;
      }

      if (req.type === "step") {
        if (!wasm) {
          throw new Error("Data-parallel worker received 'step' before 'init'.");
        }
        const res = evaluateWasmMicroBatchGrads(wasm, req.weights, req.sequences, req.seqLen, req.padId ?? 0);
        postMessage(
          {
            id: req.id,
            type: "grads",
            loss: res.loss,
            tokensProcessed: res.tokensProcessed,
            microBatches: res.microBatches,
            grads: res.grads,
          },
          [res.grads.buffer],
        );
        return;
      }
    } catch (err) {
      postMessage({
        id: req.id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

const dpWorkerGlobal = globalThis as {
  DedicatedWorkerGlobalScope?: unknown;
  postMessage?: ((message: DpWorkerResponse, transfer?: Transferable[]) => void) | undefined;
  addEventListener?: ((type: string, listener: (ev: { data: DpWorkerRequest }) => void) => void) | undefined;
};

if (
  typeof dpWorkerGlobal.DedicatedWorkerGlobalScope === "function" &&
  dpWorkerGlobal instanceof (dpWorkerGlobal.DedicatedWorkerGlobalScope as new () => object) &&
  typeof dpWorkerGlobal.postMessage === "function" &&
  typeof dpWorkerGlobal.addEventListener === "function"
) {
  const handle = createDataParallelWorkerHandler((msg, transfer) => {
    dpWorkerGlobal.postMessage!(msg, transfer ?? []);
  });
  dpWorkerGlobal.addEventListener("message", (ev) => {
    void handle(ev);
  });
}
