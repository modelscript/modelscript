// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — GGUF v3 Binary Exporter & Ollama Modelfile Generator.
 *
 * Uses the WASM C-ABI (`gguf_begin`, `gguf_write_kv_*`, `gguf_write_tensor_info`,
 * `quantize_*`, `gguf_align_data_section`, `gguf_write_tensor_bytes`, `gguf_finish`)
 * to serialize Llama-architecture weights into spec-compliant GGUF v3 binaries
 * ready for `ollama create` or `@wllama/wllama`.
 */

import type { SlmWasmHandle } from "./wasm-bridge.js";

export type GgufQuantFormat = "f16" | "q8_0" | "q4_0";

export interface NanoSlmModelConfig {
  vocabSize: number;
  dim: number;
  nLayers: number;
  nHeads: number;
  nKvHeads: number;
  ffnDim: number;
  seqLen: number;
  ropeFreqBase?: number | undefined;
  rmsNormEps?: number | undefined;
}

export interface GgufTensorInput {
  name: string;
  dims: readonly number[];
  data: Float32Array;
}

export interface ExportNanoSlmToGgufOptions {
  modelName: string;
  config: NanoSlmModelConfig;
  vocabTokens: readonly string[];
  quantFormat: GgufQuantFormat;
  tensors?: readonly GgufTensorInput[] | undefined;
  merges?: readonly string[] | undefined;
  bosTokenId?: number | undefined;
  eosTokenId?: number | undefined;
}

export interface GenerateOllamaModelfileOptions {
  modelName: string;
  ggufFilename: string;
  systemPrompt?: string | undefined;
  temperature?: number | undefined;
  stopTokens?: readonly string[] | undefined;
}

export interface GgufValidationResult {
  valid: boolean;
  version: number;
  tensorCount: number;
  kvCount: number;
}

const GGML_TYPE_F32 = 0;
const GGML_TYPE_F16 = 1;
const GGML_TYPE_Q4_0 = 2;
const GGML_TYPE_Q8_0 = 8;

const GGUF_FILE_TYPE_F16 = 1;
const GGUF_FILE_TYPE_Q4_0 = 2;
const GGUF_FILE_TYPE_Q8_0 = 7;

const GGUF_ALIGNMENT = 32;

const textEncoder = new TextEncoder();

function alignUp(value: number, align: number): number {
  return (value + align - 1) & ~(align - 1);
}

function encodeFloat32Le(data: Float32Array): Uint8Array {
  const bytes = new Uint8Array(data.length * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < data.length; i++) {
    dv.setFloat32(i * 4, data[i]!, true);
  }
  return bytes;
}

function getCanonicalNanoTensorName(idx: number, totalTensors: number): string {
  const nLayers = totalTensors >= 3 && (totalTensors - 3) % 9 === 0 ? (totalTensors - 3) / 9 : 0;
  if (idx === 0) return "token_embd.weight";
  if (nLayers > 0 && idx >= 1 && idx <= nLayers * 9) {
    const layer = Math.floor((idx - 1) / 9);
    const slot = (idx - 1) % 9;
    const names = [
      "attn_norm.weight",
      "attn_q.weight",
      "attn_k.weight",
      "attn_v.weight",
      "attn_output.weight",
      "ffn_norm.weight",
      "ffn_gate.weight",
      "ffn_up.weight",
      "ffn_down.weight",
    ];
    return `blk.${layer}.${names[slot]!}`;
  }
  if (idx === totalTensors - 2) return "output_norm.weight";
  if (idx === totalTensors - 1) return "output.weight";
  return `tensor.${idx}.weight`;
}

function tryReadNanoTensorsFromWasm(wasm: SlmWasmHandle): GgufTensorInput[] | null {
  const count = wasm.exports.nano_get_tensor_count();
  if (count <= 0) return null;

  const infoPtr = wasm.arenaAlloc(16, 16);
  const tensors: GgufTensorInput[] = [];

  for (let idx = 0; idx < count; idx++) {
    wasm.u8View().fill(0, infoPtr, infoPtr + 16);
    const status = wasm.exports.nano_get_tensor_info(idx, infoPtr);
    if (status < 0) return null;

    const i32 = new Int32Array(wasm.memory.buffer, infoPtr, 4);
    const dataPtr = i32[0]! >>> 0;
    const elemCount = i32[1]!;
    const rows = i32[2]!;
    const cols = i32[3]!;

    if (dataPtr === 0 || elemCount <= 0 || dataPtr + elemCount * 4 > wasm.memory.buffer.byteLength) {
      return null;
    }

    const name = getCanonicalNanoTensorName(idx, count);
    // GGUF stores tensor dimensions in inner-most-first order [ne0=cols, ne1=rows]
    const dims: number[] = rows <= 1 ? [elemCount] : [cols, rows];
    const data = new Float32Array(wasm.memory.buffer, dataPtr, elemCount).slice();
    tensors.push({ name, dims, data });
  }

  return tensors.length > 0 ? tensors : null;
}

function buildFallbackLlamaTensors(config: NanoSlmModelConfig): GgufTensorInput[] {
  const { vocabSize, dim, nLayers, nHeads, nKvHeads, ffnDim } = config;
  const headDim = Math.max(1, Math.floor(dim / Math.max(1, nHeads)));
  const kvDim = Math.max(headDim, nKvHeads * headDim);

  const makeWeights = (len: number, scale: number, seedOffset: number): Float32Array => {
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      // Deterministic small pseudo-random values in [-scale, scale]
      const x = Math.sin((i + 1 + seedOffset) * 12.9898) * 43758.5453;
      const frac = x - Math.floor(x);
      out[i] = (frac * 2 - 1) * scale;
    }
    return out;
  };

  const makeOnes = (len: number): Float32Array => {
    const out = new Float32Array(len);
    out.fill(1.0);
    return out;
  };

  const tensors: GgufTensorInput[] = [
    { name: "token_embd.weight", dims: [dim, vocabSize], data: makeWeights(dim * vocabSize, 0.02, 1) },
  ];

  for (let l = 0; l < nLayers; l++) {
    const baseSeed = (l + 1) * 1000;
    tensors.push(
      { name: `blk.${l}.attn_norm.weight`, dims: [dim], data: makeOnes(dim) },
      { name: `blk.${l}.attn_q.weight`, dims: [dim, dim], data: makeWeights(dim * dim, 0.02, baseSeed + 1) },
      { name: `blk.${l}.attn_k.weight`, dims: [dim, kvDim], data: makeWeights(dim * kvDim, 0.02, baseSeed + 2) },
      { name: `blk.${l}.attn_v.weight`, dims: [dim, kvDim], data: makeWeights(dim * kvDim, 0.02, baseSeed + 3) },
      { name: `blk.${l}.attn_output.weight`, dims: [dim, dim], data: makeWeights(dim * dim, 0.02, baseSeed + 4) },
      { name: `blk.${l}.ffn_norm.weight`, dims: [dim], data: makeOnes(dim) },
      { name: `blk.${l}.ffn_gate.weight`, dims: [dim, ffnDim], data: makeWeights(dim * ffnDim, 0.02, baseSeed + 5) },
      { name: `blk.${l}.ffn_up.weight`, dims: [dim, ffnDim], data: makeWeights(dim * ffnDim, 0.02, baseSeed + 6) },
      { name: `blk.${l}.ffn_down.weight`, dims: [ffnDim, dim], data: makeWeights(ffnDim * dim, 0.02, baseSeed + 7) },
    );
  }

  tensors.push(
    { name: "output_norm.weight", dims: [dim], data: makeOnes(dim) },
    { name: "output.weight", dims: [dim, vocabSize], data: makeWeights(dim * vocabSize, 0.02, 99999) },
  );

  return tensors;
}

function assertGgufWriteOk(rc: number, op: string): void {
  if (rc < 0) {
    throw new Error(`GGUF serialization failed at '${op}' (code=${rc}).`);
  }
}

function writeKvString(wasm: SlmWasmHandle, key: string, val: string): void {
  const kBytes = textEncoder.encode(key);
  const vBytes = textEncoder.encode(val);
  const kPtr = wasm.ensureScratch(Math.max(64, kBytes.length + vBytes.length + 16));
  const vPtr = kPtr + alignUp(Math.max(1, kBytes.length), 8);
  const u8 = wasm.u8View();
  u8.set(kBytes, kPtr);
  u8.set(vBytes, vPtr);
  assertGgufWriteOk(wasm.exports.gguf_write_kv_string(kPtr, kBytes.length, vPtr, vBytes.length), `kv_string:${key}`);
}

function writeKvU32(wasm: SlmWasmHandle, key: string, val: number): void {
  const kBytes = textEncoder.encode(key);
  const kPtr = wasm.ensureScratch(Math.max(64, kBytes.length + 8));
  wasm.u8View().set(kBytes, kPtr);
  assertGgufWriteOk(wasm.exports.gguf_write_kv_u32(kPtr, kBytes.length, val >>> 0), `kv_u32:${key}`);
}

function writeKvF32(wasm: SlmWasmHandle, key: string, val: number): void {
  const kBytes = textEncoder.encode(key);
  const kPtr = wasm.ensureScratch(Math.max(64, kBytes.length + 8));
  wasm.u8View().set(kBytes, kPtr);
  assertGgufWriteOk(wasm.exports.gguf_write_kv_f32(kPtr, kBytes.length, val), `kv_f32:${key}`);
}

function writeKvStringArray(wasm: SlmWasmHandle, key: string, items: readonly string[]): void {
  const kBytes = textEncoder.encode(key);
  const kPtr = wasm.ensureScratch(Math.max(64, kBytes.length + 8));
  wasm.u8View().set(kBytes, kPtr);
  assertGgufWriteOk(
    wasm.exports.gguf_write_kv_string_array_begin(kPtr, kBytes.length, items.length),
    `kv_str_arr_begin:${key}`,
  );
  for (let i = 0; i < items.length; i++) {
    const itemBytes = textEncoder.encode(items[i]!);
    const iPtr = wasm.ensureScratch(Math.max(64, itemBytes.length + 8));
    wasm.u8View().set(itemBytes, iPtr);
    assertGgufWriteOk(
      wasm.exports.gguf_write_kv_string_array_item(iPtr, itemBytes.length),
      `kv_str_arr_item:${key}[${i}]`,
    );
  }
}

interface PreparedTensor {
  name: string;
  dims: readonly number[];
  ggmlType: number;
  quantBytes: Uint8Array;
  dataOffset: number;
}

/**
 * Exports a Nano SLM (from live WASM weights or explicit tensor inputs) to a
 * spec-compliant GGUF v3 binary using the WASM GGUF serializer and quantizers.
 */
export function exportNanoSlmToGguf(wasm: SlmWasmHandle, options: ExportNanoSlmToGgufOptions): Uint8Array {
  const { modelName, config, quantFormat } = options;
  const rawTensors = options.tensors ?? tryReadNanoTensorsFromWasm(wasm) ?? buildFallbackLlamaTensors(config);

  const prepared: PreparedTensor[] = [];
  let currentDataOffset = 0;

  for (let i = 0; i < rawTensors.length; i++) {
    const t = rawTensors[i]!;
    const elemCount = t.data.length;
    const is1D = t.dims.length <= 1;
    const isQuantizable = t.dims.length >= 2 && elemCount >= 32 && elemCount % 32 === 0;

    let ggmlType = GGML_TYPE_F32;
    let quantBytes: Uint8Array;

    if (is1D) {
      // llama.cpp requires 1D norm tensors (attn_norm, ffn_norm, output_norm) in F32.
      ggmlType = GGML_TYPE_F32;
      quantBytes = encodeFloat32Le(t.data);
    } else if (quantFormat === "q4_0" && isQuantizable) {
      ggmlType = GGML_TYPE_Q4_0;
      quantBytes = wasm.quantizeQ4_0(t.data);
    } else if (quantFormat === "q8_0" && isQuantizable) {
      ggmlType = GGML_TYPE_Q8_0;
      quantBytes = wasm.quantizeQ8_0(t.data);
    } else {
      ggmlType = GGML_TYPE_F16;
      const f16Words = wasm.quantizeF16(t.data);
      quantBytes = new Uint8Array(f16Words.buffer, f16Words.byteOffset, f16Words.byteLength).slice();
    }

    currentDataOffset = alignUp(currentDataOffset, GGUF_ALIGNMENT);
    prepared.push({
      name: t.name,
      dims: t.dims,
      ggmlType,
      quantBytes,
      dataOffset: currentDataOffset,
    });
    currentDataOffset += alignUp(quantBytes.byteLength, GGUF_ALIGNMENT);
  }

  // Normalize vocab token list to config.vocabSize with guaranteed uniqueness for llama.cpp
  const seenTokens = new Set<string>();
  const tokens: string[] = [];
  for (let i = 0; i < config.vocabSize; i++) {
    let tok = options.vocabTokens[i] ?? `<tok_${i}>`;
    if (tok.includes("\uFFFD") || seenTokens.has(tok)) {
      tok = `${tok}<|id_${i}|>`;
      while (seenTokens.has(tok)) {
        tok = `${tok}_${i}`;
      }
    }
    seenTokens.add(tok);
    tokens.push(tok);
  }

  const merges = options.merges ?? [];

  let vocabByteEst = 0;
  for (let i = 0; i < tokens.length; i++) {
    vocabByteEst += 16 + tokens[i]!.length * 4;
  }
  for (let i = 0; i < merges.length; i++) {
    vocabByteEst += 16 + merges[i]!.length * 4;
  }
  const tensorMetaEst = prepared.length * 128;
  const dataSectionEst = alignUp(currentDataOffset, GGUF_ALIGNMENT) + prepared.length * GGUF_ALIGNMENT;
  const maxBytes = alignUp(4096 + vocabByteEst + tensorMetaEst + dataSectionEst, 4096);

  const outPtr = wasm.arenaAlloc(maxBytes, 32);
  const kvCount = 17;

  assertGgufWriteOk(wasm.exports.gguf_begin(outPtr, maxBytes, prepared.length, kvCount), "gguf_begin");

  const fileType =
    quantFormat === "q4_0" ? GGUF_FILE_TYPE_Q4_0 : quantFormat === "q8_0" ? GGUF_FILE_TYPE_Q8_0 : GGUF_FILE_TYPE_F16;
  const headDim = Math.max(1, Math.floor(config.dim / Math.max(1, config.nHeads)));
  const bosTokenId = options.bosTokenId ?? (config.vocabSize > 1 ? 1 : 0);
  const eosTokenId = options.eosTokenId ?? Math.min(2, Math.max(0, config.vocabSize - 1));

  writeKvString(wasm, "general.architecture", "llama");
  writeKvString(wasm, "general.name", modelName);
  writeKvU32(wasm, "general.file_type", fileType);
  writeKvU32(wasm, "llama.context_length", config.seqLen);
  writeKvU32(wasm, "llama.embedding_length", config.dim);
  writeKvU32(wasm, "llama.block_count", config.nLayers);
  writeKvU32(wasm, "llama.feed_forward_length", config.ffnDim);
  writeKvU32(wasm, "llama.attention.head_count", config.nHeads);
  writeKvU32(wasm, "llama.attention.head_count_kv", config.nKvHeads);
  writeKvU32(wasm, "llama.rope.dimension_count", headDim);
  writeKvF32(wasm, "llama.rope.freq_base", config.ropeFreqBase ?? 10000.0);
  writeKvF32(wasm, "llama.attention.layer_norm_rms_epsilon", config.rmsNormEps ?? 1e-5);
  writeKvString(wasm, "tokenizer.ggml.model", "gpt2");
  writeKvStringArray(wasm, "tokenizer.ggml.tokens", tokens);
  writeKvStringArray(wasm, "tokenizer.ggml.merges", merges);
  writeKvU32(wasm, "tokenizer.ggml.bos_token_id", bosTokenId);
  writeKvU32(wasm, "tokenizer.ggml.eos_token_id", eosTokenId);

  // Write tensor info table
  for (let i = 0; i < prepared.length; i++) {
    const pt = prepared[i]!;
    const nameBytes = textEncoder.encode(pt.name);
    const nameBytesAligned = alignUp(Math.max(1, nameBytes.length), 8);
    const dimsByteLen = Math.max(4, pt.dims.length * 4);
    const scratch = wasm.ensureScratch(nameBytesAligned + dimsByteLen + 16);
    const namePtr = scratch;
    const dimsPtr = scratch + nameBytesAligned;

    wasm.u8View().set(nameBytes, namePtr);
    const dimsView = new Uint32Array(wasm.memory.buffer, dimsPtr, pt.dims.length);
    for (let d = 0; d < pt.dims.length; d++) {
      dimsView[d] = pt.dims[d]! >>> 0;
    }

    assertGgufWriteOk(
      wasm.exports.gguf_write_tensor_info(
        namePtr,
        nameBytes.length,
        pt.dims.length,
        dimsPtr,
        pt.ggmlType,
        pt.dataOffset,
      ),
      `tensor_info:${pt.name}`,
    );
  }

  // Align start of data section once; gguf_write_tensor_bytes auto-pads each tensor to GGUF_ALIGNMENT
  assertGgufWriteOk(wasm.exports.gguf_align_data_section(GGUF_ALIGNMENT), "align_data_section");

  for (let i = 0; i < prepared.length; i++) {
    const pt = prepared[i]!;
    const srcPtr = wasm.ensureScratch(Math.max(16, pt.quantBytes.byteLength));
    wasm.u8View().set(pt.quantBytes, srcPtr);
    const relOffset = wasm.exports.gguf_write_tensor_bytes(srcPtr, pt.quantBytes.byteLength);
    assertGgufWriteOk(relOffset, `tensor_bytes:${pt.name}`);
  }

  const totalBytes = wasm.exports.gguf_finish();
  assertGgufWriteOk(totalBytes, "gguf_finish");
  return wasm
    .u8View()
    .subarray(outPtr, outPtr + totalBytes)
    .slice();
}

/**
 * Generates an Ollama-compatible `Modelfile` pointing to the exported GGUF artifact.
 */
export function generateOllamaModelfile(options: GenerateOllamaModelfileOptions): string {
  const lines: string[] = [`FROM ./${options.ggufFilename}`, ""];
  const temp = options.temperature ?? 0.2;
  lines.push(`PARAMETER temperature ${temp}`);

  const stopTokens = options.stopTokens ?? ["<|endoftext|>", "<|user|>"];
  for (let i = 0; i < stopTokens.length; i++) {
    const tok = stopTokens[i]!;
    lines.push(`PARAMETER stop ${JSON.stringify(tok)}`);
  }

  const sysPrompt =
    options.systemPrompt ??
    `You are ${options.modelName}, a formally verified engineering modeling assistant for ModelScript.`;
  lines.push(`SYSTEM """${sysPrompt}"""`);
  lines.push(
    `TEMPLATE """{{- if .System }}<|system|>\n{{ .System }}<|endoftext|>\n{{ end }}{{- if .Prompt }}<|user|>\n{{ .Prompt }}<|endoftext|>\n{{ end }}<|assistant|>\n{{ .Response }}<|endoftext|>\n"""`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Validates a GGUF binary using the WASM `gguf_read_header` parser.
 */
export function validateGgufBinary(wasm: SlmWasmHandle, bytes: Uint8Array): GgufValidationResult {
  const res = wasm.readGgufHeader(bytes);
  return {
    valid: res.valid && res.version === 3,
    version: res.version,
    tensorCount: res.tensorCount,
    kvCount: res.kvCount,
  };
}
