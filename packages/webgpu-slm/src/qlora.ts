// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — QLoRA Adapter Initialization & WASM Merge Bridge.
 *
 * Creates low-rank `loraA [rank, inDim]` and `loraB [outDim, rank]` adapter layers
 * for targeted GGUF weight tensors and merges trained deltas back into FP32 base
 * weights via the WASM `lora_merge_f32` C-ABI primitive.
 */

import type { GgufParsedFile } from "./gguf-reader.js";
import type { SlmWasmHandle } from "./wasm-bridge.js";

export interface QloraAdapterLayer {
  name: string;
  outDim: number;
  inDim: number;
  rank: number;
  alpha: number;
  loraA: Float32Array;
  loraB: Float32Array;
}

export interface QloraAdapterConfig {
  rank: number;
  alpha: number;
  targetModules: readonly string[];
}

function matchesTargetModule(tensorName: string, targetModules: readonly string[]): boolean {
  for (let i = 0; i < targetModules.length; i++) {
    const target = targetModules[i]!;
    if (target.length > 0 && tensorName.includes(target)) {
      return true;
    }
  }
  return false;
}

function deterministicKaimingInit(len: number, inDim: number, seedOffset: number): Float32Array {
  const out = new Float32Array(len);
  const scale = 1.0 / Math.sqrt(Math.max(1, inDim));
  for (let i = 0; i < len; i++) {
    const x = Math.sin((i + 1 + seedOffset) * 12.9898) * 43758.5453;
    const frac = x - Math.floor(x);
    out[i] = (frac * 2.0 - 1.0) * scale;
  }
  return out;
}

/**
 * Allocates QLoRA `(A, B)` adapter pairs for every 2D tensor in a parsed GGUF file
 * matching `config.targetModules`. `loraA` uses deterministic scaled initialization
 * and `loraB` starts at zero so the initial merged delta is zero.
 */
export function createQloraAdaptersFromGguf(parsed: GgufParsedFile, config: QloraAdapterConfig): QloraAdapterLayer[] {
  const rank = Math.max(1, Math.floor(config.rank));
  const alpha = config.alpha;
  const adapters: QloraAdapterLayer[] = [];

  for (let i = 0; i < parsed.tensors.length; i++) {
    const t = parsed.tensors[i]!;
    if (t.dims.length < 2) continue;
    if (!matchesTargetModule(t.name, config.targetModules)) continue;

    // GGUF stores dimensions in inner-most-first order: [inDim, outDim]
    const inDim = t.dims[0]!;
    const outDim = t.dims[1]!;
    if (inDim <= 0 || outDim <= 0) continue;

    const loraA = deterministicKaimingInit(rank * inDim, inDim, (i + 1) * 131);
    const loraB = new Float32Array(outDim * rank);

    adapters.push({
      name: t.name,
      outDim,
      inDim,
      rank,
      alpha,
      loraA,
      loraB,
    });
  }

  return adapters;
}

/**
 * Merges a QLoRA adapter layer into a dequantized FP32 base tensor:
 * `merged[outDim, inDim] = baseF32 + (alpha / rank) * (loraB @ loraA)`.
 */
export function mergeQloraIntoBaseTensor(
  wasm: SlmWasmHandle,
  baseF32: Float32Array,
  adapter: QloraAdapterLayer,
): Float32Array {
  const expectedBaseLen = adapter.outDim * adapter.inDim;
  const expectedALen = adapter.rank * adapter.inDim;
  const expectedBLen = adapter.outDim * adapter.rank;

  if (baseF32.length !== expectedBaseLen) {
    throw new Error(
      `Base tensor '${adapter.name}' length mismatch: got ${baseF32.length}, expected ${expectedBaseLen} (${adapter.outDim}x${adapter.inDim}).`,
    );
  }
  if (adapter.loraA.length !== expectedALen) {
    throw new Error(
      `LoRA A tensor '${adapter.name}' length mismatch: got ${adapter.loraA.length}, expected ${expectedALen}.`,
    );
  }
  if (adapter.loraB.length !== expectedBLen) {
    throw new Error(
      `LoRA B tensor '${adapter.name}' length mismatch: got ${adapter.loraB.length}, expected ${expectedBLen}.`,
    );
  }

  return wasm.loraMergeF32(
    baseF32,
    adapter.loraA,
    adapter.loraB,
    adapter.outDim,
    adapter.inDim,
    adapter.rank,
    adapter.alpha,
  );
}
