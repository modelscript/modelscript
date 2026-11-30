// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — SharedWebLLMEngine-Compatible Chat Adapter (`wllama` + WASM Fallback).
 *
 * Exposes `createWllamaOrWasmChatEngine` returning an OpenAI-compatible
 * `chat.completions.create` interface matching `SharedWebLLMEngine`.
 */

import { validateGgufBinary } from "./gguf-ollama.js";
import type { SlmWasmHandle } from "./wasm-bridge.js";

export interface SlmChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface SlmChatCompletionParams {
  messages: SlmChatMessage[];
  temperature?: number | undefined;
  max_tokens?: number | undefined;
  stream?: false | undefined;
  extra_body?: Record<string, unknown> | undefined;
}

export interface SlmChatCompletionResponse {
  id?: string | undefined;
  model?: string | undefined;
  choices?:
    | {
        index?: number | undefined;
        message?: {
          role?: "assistant" | undefined;
          content?: string | null | undefined;
        };
        finish_reason?: "stop" | "length" | undefined;
      }[]
    | undefined;
}

export interface SlmSharedChatEngine {
  readonly backend: "wllama" | "wasm-nano";
  readonly modelName: string;
  chat: {
    completions: {
      create(params: SlmChatCompletionParams): Promise<SlmChatCompletionResponse>;
    };
  };
  dispose?: (() => Promise<void> | void) | undefined;
}

export interface WllamaWasmPaths {
  default?: string | undefined;
  "single-thread/wllama.wasm"?: string | undefined;
  "multi-thread/wllama.wasm"?: string | undefined;
  [key: string]: string | undefined;
}

export interface CreateWllamaOrWasmChatEngineOptions {
  ggufBytes: Uint8Array;
  wasm: SlmWasmHandle;
  modelName: string;
  preferWllama?: boolean | undefined;
  wasmPaths?: WllamaWasmPaths | undefined;
  vocabSize?: number | undefined;
  seqLen?: number | undefined;
  eosId?: number | undefined;
  topK?: number | undefined;
  topP?: number | undefined;
  minP?: number | undefined;
  repPenalty?: number | undefined;
}

interface WllamaInstanceLike {
  loadModel(blobs: Blob[], config?: Record<string, unknown>): Promise<void>;
  createChatCompletion?: (options: {
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    temperature?: number;
    max_tokens?: number;
    stream?: false;
  }) => Promise<{ choices?: { message?: { content?: string | null } }[] }>;
  createCompletion?: (
    prompt: string,
    options?: { nPredict?: number; sampling?: { temp?: number; top_k?: number; top_p?: number } },
  ) => Promise<string | { choices?: { text?: string }[] }>;
  exit?: (() => Promise<void>) | undefined;
}

type WllamaConstructorLike = new (paths?: Record<string, string>) => WllamaInstanceLike;

function formatChatMessages(messages: readonly SlmChatMessage[]): string {
  const parts: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    parts.push(`<|${msg.role}|>\n${msg.content}<|endoftext|>`);
  }
  parts.push("<|assistant|>\n");
  return parts.join("\n");
}

function readGgufDimensionHint(bytes: Uint8Array): { vocabSize?: number; seqLen?: number } {
  // Check if KV pairs include llama.context_length or tokenizer.ggml.tokens count if needed,
  // falling back cleanly to caller-provided or WASM defaults.
  if (bytes.byteLength < 24) return {};
  return {};
}

/**
 * Resolves self-hosted `/wllama/` WASM asset paths with optional caller overrides.
 */
export function resolveWllamaWasmPaths(wasmPaths?: WllamaWasmPaths): Record<string, string> {
  const resolved: Record<string, string> = {
    default: "/wllama/wllama.wasm",
    "single-thread/wllama.wasm": "/wllama/single-thread/wllama.wasm",
    "multi-thread/wllama.wasm": "/wllama/multi-thread/wllama.wasm",
  };
  if (wasmPaths) {
    for (const [key, value] of Object.entries(wasmPaths)) {
      if (typeof value === "string" && value.length > 0) {
        resolved[key] = value;
      }
    }
  }
  return resolved;
}

async function tryCreateWllamaInstance(
  ggufBytes: Uint8Array,
  wasmPaths?: WllamaWasmPaths,
): Promise<WllamaInstanceLike | null> {
  if (typeof Blob === "undefined") return null;

  const globalRec = globalThis as Record<string, unknown>;
  let Ctor = globalRec["Wllama"] as WllamaConstructorLike | undefined;

  if (!Ctor && typeof window !== "undefined") {
    try {
      const modId = "@wllama/wllama";
      const mod = (await import(/* @vite-ignore */ modId)) as { Wllama?: WllamaConstructorLike };
      Ctor = mod.Wllama;
    } catch {
      Ctor = undefined;
    }
  }

  if (typeof Ctor !== "function") return null;

  try {
    const instance = new Ctor(resolveWllamaWasmPaths(wasmPaths));
    const copy = new Uint8Array(ggufBytes.byteLength);
    copy.set(ggufBytes);
    const blob = new Blob([copy.buffer], { type: "application/octet-stream" });
    await instance.loadModel([blob]);
    return instance;
  } catch {
    return null;
  }
}

/**
 * Creates a `SharedWebLLMEngine`-compatible chat engine backed by `@wllama/wllama`
 * when available and requested, or directly by the deterministic WASM Nano SLM
 * (`nano_forward_logits` + `sample_logits` + `bpe_encode`/`bpe_decode`).
 */
export async function createWllamaOrWasmChatEngine(
  options: CreateWllamaOrWasmChatEngineOptions,
): Promise<SlmSharedChatEngine> {
  const validation = validateGgufBinary(options.wasm, options.ggufBytes);
  if (!validation.valid) {
    throw new Error(
      `Invalid GGUF binary provided to createWllamaOrWasmChatEngine (version=${validation.version}, tensors=${validation.tensorCount}).`,
    );
  }

  if (options.preferWllama) {
    const wllama = await tryCreateWllamaInstance(options.ggufBytes, options.wasmPaths);
    if (wllama) {
      return {
        backend: "wllama",
        modelName: options.modelName,
        chat: {
          completions: {
            create: async (params: SlmChatCompletionParams): Promise<SlmChatCompletionResponse> => {
              let content = "";
              if (typeof wllama.createChatCompletion === "function") {
                const resp = await wllama.createChatCompletion({
                  messages: params.messages,
                  max_tokens: params.max_tokens ?? 64,
                  temperature: params.temperature ?? 0.2,
                  stream: false,
                });
                content = resp.choices?.[0]?.message?.content ?? "";
              } else if (typeof wllama.createCompletion === "function") {
                const prompt = formatChatMessages(params.messages);
                const raw = await wllama.createCompletion(prompt, {
                  nPredict: params.max_tokens ?? 64,
                  sampling: {
                    temp: params.temperature ?? 0.2,
                    top_k: options.topK ?? 40,
                    top_p: options.topP ?? 0.95,
                  },
                });
                content = typeof raw === "string" ? raw : (raw.choices?.[0]?.text ?? "");
              }
              return {
                id: `slm-wllama-${Date.now()}`,
                model: options.modelName,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content },
                    finish_reason: "stop",
                  },
                ],
              };
            },
          },
        },
        dispose: async () => {
          await wllama.exit?.();
        },
      };
    }
  }

  readGgufDimensionHint(options.ggufBytes);
  const wasm = options.wasm;
  const wasmVocab = wasm.getVocabSize();
  const vocabSize = Math.max(1, options.vocabSize ?? (wasmVocab > 0 ? wasmVocab : 512));
  const seqLen = Math.max(8, options.seqLen ?? 64);
  const eosId = options.eosId ?? 2;

  let logitsPtr = 0;
  let logitsCap = 0;
  const ensureLogitsBuf = (bytes: number): number => {
    if (logitsPtr === 0 || bytes > logitsCap) {
      logitsPtr = wasm.arenaAlloc(bytes, 16);
      logitsCap = bytes;
    }
    return logitsPtr;
  };

  return {
    backend: "wasm-nano",
    modelName: options.modelName,
    chat: {
      completions: {
        create: async (params: SlmChatCompletionParams): Promise<SlmChatCompletionResponse> => {
          const prompt = formatChatMessages(params.messages);
          const promptTokens = wasm.encodeBpe(prompt);
          const contextTokens: number[] =
            promptTokens.length > 0 ? Array.from(promptTokens.subarray(-(seqLen - 1))) : [1];
          const genTokens: number[] = [];

          const maxNew = Math.max(1, Math.min(params.max_tokens ?? 32, seqLen));
          const temperature = params.temperature ?? 0.2;
          const outPtr = ensureLogitsBuf(seqLen * vocabSize * 4);

          let finishReason: "stop" | "length" = "length";
          for (let step = 0; step < maxNew; step++) {
            const windowToks = contextTokens.slice(-seqLen);
            const ctxLen = windowToks.length;
            const tokPtr = wasm.ensureScratch(Math.max(4, ctxLen * 4));
            new Int32Array(wasm.memory.buffer, tokPtr, ctxLen).set(windowToks);

            wasm.exports.nano_forward_logits(tokPtr, ctxLen, outPtr);
            const rowOffset = (ctxLen - 1) * vocabSize;
            const rowLogits = new Float32Array(wasm.memory.buffer, outPtr + rowOffset * 4, vocabSize).slice();

            const nextTok = wasm.sampleLogits(rowLogits, {
              temperature,
              topK: options.topK ?? 32,
              topP: options.topP ?? 0.95,
              minP: options.minP ?? 0.05,
              repPenalty: options.repPenalty ?? 1.05,
              prevTokens: contextTokens,
            });

            if (nextTok === eosId) {
              finishReason = "stop";
              break;
            }
            contextTokens.push(nextTok);
            genTokens.push(nextTok);
          }

          const content = genTokens.length > 0 ? wasm.decodeBpe(genTokens) : "";
          return {
            id: `slm-wasm-${Date.now()}`,
            model: options.modelName,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: finishReason,
              },
            ],
          };
        },
      },
    },
  };
}
