// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Zero-copy WebAssembly C-ABI Bridge.
 *
 * Wraps the AssemblyScript kernel (`build/release.wasm`) with safe typed-array
 * views that automatically re-bind when `WebAssembly.Memory` grows, reusable
 * scratch sub-allocations for training loops, and Node.js + browser loaders.
 */

export interface SlmWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly __heap_base?: WebAssembly.Global | number;
  readonly _start?: () => void;

  // Linear Arena Allocator
  arena_init?(baseOffset: number): void;
  arena_alloc?(bytes: number, align: number): number;
  arena_reset?(): void;
  arena_used?(): number;
  arena_base?(): number;
  slm_arena_init?(baseOffset: number): void;
  slm_arena_alloc?(bytes: number, align: number): number;
  slm_arena_reset?(): void;
  slm_arena_used?(): number;
  slm_arena_base?(): number;

  // Byte-Level BPE Tokenizer
  bpe_init(maxVocab: number): void;
  bpe_train(textPtr: number, textLen: number, targetVocabSize: number): number;
  bpe_encode(textPtr: number, textLen: number, outTokensPtr: number, maxTokens: number): number;
  bpe_decode(tokensPtr: number, tokenCount: number, outBytesPtr: number, maxBytes: number): number;
  bpe_get_token_bytes(tokenId: number, outPtr: number, maxLen: number): number;
  bpe_get_vocab_size(): number;
  bpe_get_merge(tokenId: number, outPairPtr: number): number;
  bpe_load_merges(pairsPtr: number, mergeCount: number): number;

  // Deterministic PRNG (xoshiro128+)
  rng_seed(s0: number, s1: number, s2: number, s3: number): void;
  rng_next_f32(): number;

  // Sequence Packing & Activation Memory Planner
  pack_ntp_sequences(
    tokensPtr: number,
    docCount: number,
    docLengthsPtr: number,
    seqLen: number,
    bosId: number,
    eosId: number,
    outSeqsPtr: number,
    maxSeqs: number,
  ): number;
  pack_sft_example(
    promptTokensPtr: number,
    promptLen: number,
    answerTokensPtr: number,
    answerLen: number,
    seqLen: number,
    padId: number,
    eosId: number,
    outTokensPtr: number,
    outLossMaskPtr: number,
  ): number;
  slm_plan_activation_buffers(
    tensorCount: number,
    birthPtr: number,
    deathPtr: number,
    sizesPtr: number,
    align: number,
    outOffsetsPtr: number,
  ): number;

  // Sampling & GRPO RLVR
  sample_logits(
    logitsPtr: number,
    vocabSize: number,
    temperature: number,
    topK: number,
    topP: number,
    minP: number,
    repPenalty: number,
    prevTokensPtr: number,
    prevCount: number,
  ): number;
  grpo_compute_advantages(rewardsPtr: number, groupSize: number, eps: number, outAdvPtr: number): void;
  grpo_clipped_surrogate_loss(
    logpNewPtr: number,
    logpOldPtr: number,
    logpRefPtr: number,
    advPtr: number,
    count: number,
    clipEps: number,
    klBeta: number,
    outGradLogpPtr: number,
  ): number;

  // Quantization & LoRA Merge
  f32_to_f16_bits(val: number): number;
  f16_bits_to_f32(h: number): number;
  quantize_f32_to_f16(srcPtr: number, dstPtr: number, count: number): void;
  dequantize_f16_to_f32(srcPtr: number, dstPtr: number, count: number): void;
  quantize_f32_to_q8_0(srcPtr: number, dstPtr: number, count: number): number;
  dequantize_q8_0_to_f32(srcPtr: number, dstPtr: number, count: number): void;
  quantize_f32_to_q4_0(srcPtr: number, dstPtr: number, count: number): number;
  dequantize_q4_0_to_f32(srcPtr: number, dstPtr: number, count: number): void;
  lora_merge_f32(
    basePtr: number,
    aPtr: number,
    bPtr: number,
    outDim: number,
    inDim: number,
    rank: number,
    alpha: number,
  ): void;

  // GGUF v3 Binary Serialization & Header Reader
  gguf_begin(outPtr: number, maxBytes: number, tensorCount: number, kvCount: number): number;
  gguf_write_kv_string(keyPtr: number, keyLen: number, valPtr: number, valLen: number): number;
  gguf_write_kv_u32(keyPtr: number, keyLen: number, val: number): number;
  gguf_write_kv_f32(keyPtr: number, keyLen: number, val: number): number;
  gguf_write_kv_string_array_begin(keyPtr: number, keyLen: number, count: number): number;
  gguf_write_kv_string_array_item(valPtr: number, valLen: number): number;
  gguf_write_tensor_info(
    namePtr: number,
    nameLen: number,
    nDims: number,
    dimsPtr: number,
    ggmlType: number,
    dataOffset: number,
  ): number;
  gguf_align_data_section(alignment: number): number;
  gguf_write_tensor_bytes(srcPtr: number, byteLen: number): number;
  gguf_finish(): number;
  gguf_read_header(bufPtr: number, bufLen: number, outMetaPtr: number): number;

  // Nano Transformer Core (CPU / WASM-SIMD Fallback & Parity Kernel)
  nano_init(vocabSize: number, dim: number, nLayers: number, nHeads: number, ffnDim: number, seqLen: number): number;
  nano_forward_loss(tokensPtr: number, targetPtr: number, maskPtr: number, len: number): number;
  nano_zero_grads(): void;
  nano_backward_accumulate(): void;
  nano_apply_adamw(lr: number, beta1: number, beta2: number, eps: number, weightDecay: number): void;
  nano_backward_adamw(lr: number, beta1: number, beta2: number, eps: number, weightDecay: number): void;
  nano_policy_logprobs(
    tokensPtr: number,
    targetPtr: number,
    maskPtr: number,
    len: number,
    outLogprobsPtr: number,
  ): number;
  nano_rlvr_step(
    tokensPtr: number,
    targetPtr: number,
    maskPtr: number,
    advPtr: number,
    len: number,
    lr: number,
  ): number;
  nano_forward_logits(tokensPtr: number, len: number, outLogitsPtr: number): void;
  nano_get_tensor_count(): number;
  nano_get_tensor_info(idx: number, outInfoPtr: number): number;
  nano_get_weights_ptr(): number;
  nano_get_grads_ptr(): number;
  nano_get_param_count(): number;
}

export interface SampleLogitsOptions {
  temperature?: number | undefined;
  topK?: number | undefined;
  topP?: number | undefined;
  minP?: number | undefined;
  repPenalty?: number | undefined;
  prevTokens?: Int32Array | readonly number[] | undefined;
}

export interface PackedNtpResult {
  sequences: Int32Array;
  seqCount: number;
}

export interface PackedSftResult {
  tokens: Int32Array;
  lossMask: Uint8Array;
  validLen: number;
}

export interface ActivationPlanResult {
  offsets: Int32Array;
  peakBytes: number;
}

export interface GrpoLossResult {
  loss: number;
  gradLogp: Float32Array;
}

export interface GgufHeaderReadResult {
  valid: boolean;
  version: number;
  tensorCount: number;
  kvCount: number;
  status: number;
}

export type SftMaskFormat = "u8" | "i32" | "f32";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Standard GPT-2 byte-to-Unicode bijection table so all 256 byte tokens map to
 * distinct printable Unicode codepoints without U+FFFD replacement collisions.
 */
const GPT2_BYTE_TO_CHAR: string[] = (() => {
  const direct = new Set<number>();
  for (let b = 33; b <= 126; b++) direct.add(b);
  for (let b = 161; b <= 172; b++) direct.add(b);
  for (let b = 174; b <= 255; b++) direct.add(b);

  const table = new Array<string>(256);
  let nextExtra = 256;
  for (let b = 0; b < 256; b++) {
    table[b] = direct.has(b) ? String.fromCodePoint(b) : String.fromCodePoint(nextExtra++);
  }
  return table;
})();

export function bytesToGpt2Unicode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += GPT2_BYTE_TO_CHAR[bytes[i]!]!;
  }
  return out;
}

function alignUp(value: number, align: number): number {
  const a = Math.max(1, align);
  return (value + a - 1) & ~(a - 1);
}

/**
 * High-level zero-copy handle around the `@modelscript/webgpu-slm` WebAssembly instance.
 */
export class SlmWasmHandle {
  public readonly exports: SlmWasmExports;
  private scratchPtr = 0;
  private scratchCap = 0;
  private detectedMaskFormat: SftMaskFormat | null = null;

  constructor(exports: SlmWasmExports) {
    this.exports = exports;
  }

  public get memory(): WebAssembly.Memory {
    return this.exports.memory;
  }

  public u8View(): Uint8Array {
    return new Uint8Array(this.exports.memory.buffer);
  }

  public i32View(): Int32Array {
    return new Int32Array(this.exports.memory.buffer);
  }

  public u32View(): Uint32Array {
    return new Uint32Array(this.exports.memory.buffer);
  }

  public f32View(): Float32Array {
    return new Float32Array(this.exports.memory.buffer);
  }

  public arenaInit(baseOffset: number): void {
    this.scratchPtr = 0;
    this.scratchCap = 0;
    const initFn = this.exports.slm_arena_init ?? this.exports.arena_init;
    initFn!(baseOffset >>> 0);
  }

  public arenaAlloc(bytes: number, align = 16): number {
    const allocFn = this.exports.slm_arena_alloc ?? this.exports.arena_alloc;
    const ptr = allocFn!(Math.max(1, bytes | 0), align | 0);
    if (ptr === 0) {
      throw new Error(`SlmWasmHandle.arenaAlloc(${bytes}, ${align}) failed (out of memory).`);
    }
    return ptr;
  }

  public arenaReset(): void {
    this.scratchPtr = 0;
    this.scratchCap = 0;
    const resetFn = this.exports.slm_arena_reset ?? this.exports.arena_reset;
    resetFn!();
  }

  public arenaUsed(): number {
    const usedFn = this.exports.slm_arena_used ?? this.exports.arena_used;
    return usedFn!();
  }

  public arenaBase(): number {
    const baseFn = this.exports.slm_arena_base ?? this.exports.arena_base;
    return baseFn!();
  }

  /**
   * Returns a persistent reusable scratch buffer of at least `minBytes` without
   * calling `arena_reset()` (so persistent model / BPE state in the arena stays intact).
   */
  public ensureScratch(minBytes: number): number {
    const needed = alignUp(Math.max(64, minBytes), 16);
    if (this.scratchPtr === 0 || needed > this.scratchCap) {
      const nextCap = Math.max(needed, this.scratchCap * 2, 65536);
      this.scratchPtr = this.arenaAlloc(nextCap, 16);
      this.scratchCap = nextCap;
    }
    return this.scratchPtr;
  }

  /**
   * Encodes a JS string as UTF-8 into a freshly arena-allocated region.
   */
  public writeUtf8(text: string): { ptr: number; len: number } {
    const bytes = textEncoder.encode(text);
    const ptr = this.arenaAlloc(Math.max(1, bytes.length), 4);
    this.u8View().set(bytes, ptr);
    return { ptr, len: bytes.length };
  }

  /**
   * Decodes UTF-8 bytes from WASM linear memory.
   */
  public readUtf8(ptr: number, len: number): string {
    if (len <= 0) return "";
    const slice = this.u8View().subarray(ptr, ptr + len);
    return textDecoder.decode(slice);
  }

  public writeF32(data: Float32Array | readonly number[]): number {
    const arr = data instanceof Float32Array ? data : Float32Array.from(data);
    const ptr = this.arenaAlloc(Math.max(4, arr.byteLength), 16);
    new Float32Array(this.exports.memory.buffer, ptr, arr.length).set(arr);
    return ptr;
  }

  public readF32(ptr: number, count: number): Float32Array {
    if (count <= 0) return new Float32Array(0);
    return new Float32Array(this.exports.memory.buffer, ptr, count).slice();
  }

  public writeI32(data: Int32Array | readonly number[]): number {
    const arr = data instanceof Int32Array ? data : Int32Array.from(data);
    const ptr = this.arenaAlloc(Math.max(4, arr.byteLength), 16);
    new Int32Array(this.exports.memory.buffer, ptr, arr.length).set(arr);
    return ptr;
  }

  public readI32(ptr: number, count: number): Int32Array {
    if (count <= 0) return new Int32Array(0);
    return new Int32Array(this.exports.memory.buffer, ptr, count).slice();
  }

  public writeU32(data: Uint32Array | readonly number[]): number {
    const arr = data instanceof Uint32Array ? data : Uint32Array.from(data);
    const ptr = this.arenaAlloc(Math.max(4, arr.byteLength), 16);
    new Uint32Array(this.exports.memory.buffer, ptr, arr.length).set(arr);
    return ptr;
  }

  public readU32(ptr: number, count: number): Uint32Array {
    if (count <= 0) return new Uint32Array(0);
    return new Uint32Array(this.exports.memory.buffer, ptr, count).slice();
  }

  // ── BPE Tokenizer ──────────────────────────────────────────────────────────

  public bpeInit(maxVocab: number): void {
    this.exports.bpe_init(maxVocab | 0);
  }

  public trainBpe(corpusText: string, targetVocabSize: number): number {
    const bytes = textEncoder.encode(corpusText);
    const base = this.ensureScratch(Math.max(16, bytes.length));
    this.u8View().set(bytes, base);
    return this.exports.bpe_train(base, bytes.length, targetVocabSize | 0);
  }

  public encodeBpe(text: string, maxTokens?: number): Int32Array {
    const bytes = textEncoder.encode(text);
    const capTokens = Math.max(16, maxTokens ?? bytes.length + 16);
    const textBytesAligned = alignUp(Math.max(1, bytes.length), 16);
    const base = this.ensureScratch(textBytesAligned + capTokens * 4);
    const textPtr = base;
    const outPtr = base + textBytesAligned;
    this.u8View().set(bytes, textPtr);
    const count = this.exports.bpe_encode(textPtr, bytes.length, outPtr, capTokens);
    if (count <= 0) return new Int32Array(0);
    return new Int32Array(this.exports.memory.buffer, outPtr, count).slice();
  }

  public decodeBpe(tokens: Int32Array | readonly number[], maxBytes?: number): string {
    const tokArr = tokens instanceof Int32Array ? tokens : Int32Array.from(tokens);
    if (tokArr.length === 0) return "";
    const outCap = Math.max(64, maxBytes ?? tokArr.length * 16);
    const tokBytesAligned = alignUp(tokArr.byteLength, 16);
    const base = this.ensureScratch(tokBytesAligned + outCap);
    const tokPtr = base;
    const outPtr = base + tokBytesAligned;
    new Int32Array(this.exports.memory.buffer, tokPtr, tokArr.length).set(tokArr);
    const outLen = this.exports.bpe_decode(tokPtr, tokArr.length, outPtr, outCap);
    if (outLen <= 0) return "";
    return textDecoder.decode(this.u8View().subarray(outPtr, outPtr + outLen));
  }

  public getVocabSize(): number {
    return this.exports.bpe_get_vocab_size();
  }

  public exportBpeMerges(): Int32Array {
    const vocabSize = this.exports.bpe_get_vocab_size();
    const mergeCount = Math.max(0, vocabSize - 256);
    if (mergeCount === 0) return new Int32Array(0);
    const pairPtr = this.ensureScratch(8);
    const out = new Int32Array(mergeCount * 2);
    let writeCount = 0;
    for (let id = 256; id < vocabSize; id++) {
      const ok = this.exports.bpe_get_merge(id, pairPtr);
      if (ok !== 1) break;
      const view = new Int32Array(this.exports.memory.buffer, pairPtr, 2);
      out[writeCount * 2] = view[0]!;
      out[writeCount * 2 + 1] = view[1]!;
      writeCount++;
    }
    return writeCount === mergeCount ? out : out.subarray(0, writeCount * 2);
  }

  public loadBpeMerges(merges: Int32Array | readonly number[]): number {
    const mergeCount = Math.floor(merges.length / 2);
    if (mergeCount <= 0) {
      this.exports.bpe_init(256);
      return this.exports.bpe_get_vocab_size();
    }
    const ptr = this.ensureScratch(Math.max(8, mergeCount * 2 * 4));
    const view = new Int32Array(this.exports.memory.buffer, ptr, mergeCount * 2);
    if (merges instanceof Int32Array) {
      view.set(merges.subarray(0, mergeCount * 2));
    } else {
      for (let i = 0; i < mergeCount * 2; i++) {
        view[i] = merges[i]! | 0;
      }
    }
    return this.exports.bpe_load_merges(ptr, mergeCount);
  }

  public getVocabTokens(): string[] {
    const vocabSize = this.exports.bpe_get_vocab_size();
    const outCap = 256;
    const outPtr = this.ensureScratch(outCap);
    const result: string[] = [];
    for (let id = 0; id < vocabSize; id++) {
      const len = this.exports.bpe_get_token_bytes(id, outPtr, outCap);
      if (len > 0) {
        const bytes = this.u8View().subarray(outPtr, outPtr + Math.min(len, outCap));
        result.push(bytesToGpt2Unicode(bytes));
      } else {
        result.push(`<tok_${id}>`);
      }
    }
    return result;
  }

  // ── RNG ────────────────────────────────────────────────────────────────────

  public seedRng(s0: number, s1: number, s2: number, s3: number): void {
    this.exports.rng_seed(s0 >>> 0, s1 >>> 0, s2 >>> 0, s3 >>> 0);
  }

  public nextRngF32(): number {
    return this.exports.rng_next_f32();
  }

  // ── Sequence Packing & Activation Memory Planner ───────────────────────────

  public packNtp(
    docs: readonly (Int32Array | readonly number[])[],
    seqLen: number,
    bosId: number,
    eosId: number,
    maxSeqs?: number,
  ): PackedNtpResult {
    const docCount = docs.length;
    if (docCount === 0 || seqLen <= 0) {
      return { sequences: new Int32Array(0), seqCount: 0 };
    }

    let totalTokens = 0;
    const docLengths = new Int32Array(docCount);
    for (let i = 0; i < docCount; i++) {
      const len = docs[i]!.length;
      docLengths[i] = len;
      totalTokens += len;
    }

    const estMaxSeqs = Math.max(1, maxSeqs ?? Math.ceil((totalTokens + docCount * 2) / seqLen) + 2);
    const tokBytes = alignUp(Math.max(4, totalTokens * 4), 16);
    const lenBytes = alignUp(docCount * 4, 16);
    const outBytes = alignUp(estMaxSeqs * seqLen * 4, 16);

    const base = this.ensureScratch(tokBytes + lenBytes + outBytes);
    const tokensPtr = base;
    const docLengthsPtr = base + tokBytes;
    const outSeqsPtr = docLengthsPtr + lenBytes;

    const tokDst = new Int32Array(this.exports.memory.buffer, tokensPtr, Math.max(1, totalTokens));
    let cursor = 0;
    for (let i = 0; i < docCount; i++) {
      const doc = docs[i]!;
      for (let j = 0; j < doc.length; j++) {
        tokDst[cursor++] = doc[j]!;
      }
    }
    new Int32Array(this.exports.memory.buffer, docLengthsPtr, docCount).set(docLengths);

    const seqCount = this.exports.pack_ntp_sequences(
      tokensPtr,
      docCount,
      docLengthsPtr,
      seqLen | 0,
      bosId | 0,
      eosId | 0,
      outSeqsPtr,
      estMaxSeqs | 0,
    );
    const clampedSeqs = Math.max(0, seqCount);
    const sequences =
      clampedSeqs > 0
        ? new Int32Array(this.exports.memory.buffer, outSeqsPtr, clampedSeqs * seqLen).slice()
        : new Int32Array(0);
    return { sequences, seqCount: clampedSeqs };
  }

  public packSft(
    promptTokens: Int32Array | readonly number[],
    answerTokens: Int32Array | readonly number[],
    seqLen: number,
    padId: number,
    eosId: number,
  ): PackedSftResult {
    const pArr = promptTokens instanceof Int32Array ? promptTokens : Int32Array.from(promptTokens);
    const aArr = answerTokens instanceof Int32Array ? answerTokens : Int32Array.from(answerTokens);
    const pBytes = alignUp(Math.max(4, pArr.byteLength), 16);
    const aBytes = alignUp(Math.max(4, aArr.byteLength), 16);
    const outTokBytes = alignUp(Math.max(4, seqLen * 4), 16);
    const outMaskBytes = alignUp(Math.max(8, seqLen * 4 + 16), 16);

    const base = this.ensureScratch(pBytes + aBytes + outTokBytes + outMaskBytes);
    const pPtr = base;
    const aPtr = pPtr + pBytes;
    const outTokPtr = aPtr + aBytes;
    const outMaskPtr = outTokPtr + outTokBytes;

    if (pArr.length > 0) {
      new Int32Array(this.exports.memory.buffer, pPtr, pArr.length).set(pArr);
    }
    if (aArr.length > 0) {
      new Int32Array(this.exports.memory.buffer, aPtr, aArr.length).set(aArr);
    }

    // Fill mask scratch with sentinel 0xAA to detect u8 vs i32/f32 stride reliably
    this.u8View().fill(0xaa, outMaskPtr, outMaskPtr + seqLen * 4 + 4);

    const validLen = this.exports.pack_sft_example(
      pPtr,
      pArr.length,
      aPtr,
      aArr.length,
      seqLen | 0,
      padId | 0,
      eosId | 0,
      outTokPtr,
      outMaskPtr,
    );

    const tokens = new Int32Array(this.exports.memory.buffer, outTokPtr, seqLen).slice();
    const u8 = this.u8View();
    if (this.detectedMaskFormat === null && seqLen > 0) {
      if (u8[outMaskPtr + seqLen] === 0xaa) {
        this.detectedMaskFormat = "u8";
      } else {
        const u32 = new Uint32Array(this.exports.memory.buffer, outMaskPtr, seqLen);
        let looksF32 = false;
        for (let i = 0; i < seqLen; i++) {
          if (u32[i] === 0x3f800000) {
            looksF32 = true;
            break;
          }
        }
        this.detectedMaskFormat = looksF32 ? "f32" : "i32";
      }
    }

    const lossMask = new Uint8Array(seqLen);
    if (this.detectedMaskFormat === "f32") {
      const f32 = new Float32Array(this.exports.memory.buffer, outMaskPtr, seqLen);
      for (let i = 0; i < seqLen; i++) lossMask[i] = f32[i]! > 0.5 ? 1 : 0;
    } else if (this.detectedMaskFormat === "i32") {
      const i32 = new Int32Array(this.exports.memory.buffer, outMaskPtr, seqLen);
      for (let i = 0; i < seqLen; i++) lossMask[i] = i32[i]! !== 0 ? 1 : 0;
    } else {
      for (let i = 0; i < seqLen; i++) lossMask[i] = u8[outMaskPtr + i]! !== 0 ? 1 : 0;
    }

    return { tokens, lossMask, validLen };
  }

  /**
   * Returns the detected loss-mask stride format (`"u8"`, `"i32"`, or `"f32"`),
   * defaulting to `"u8"` if `packSft` has not been called yet.
   */
  public getSftMaskFormat(): SftMaskFormat {
    return this.detectedMaskFormat ?? "u8";
  }

  /** Returns a zero-copy `Float32Array` view over the initialized nano transformer weights. */
  public getWeightsView(): Float32Array {
    const ptr = this.exports.nano_get_weights_ptr();
    const count = this.exports.nano_get_param_count();
    if (ptr === 0 || count <= 0) return new Float32Array(0);
    return new Float32Array(this.exports.memory.buffer, ptr, count);
  }

  /** Returns a zero-copy `Float32Array` view over the initialized nano transformer gradients. */
  public getGradsView(): Float32Array {
    const ptr = this.exports.nano_get_grads_ptr();
    const count = this.exports.nano_get_param_count();
    if (ptr === 0 || count <= 0) return new Float32Array(0);
    return new Float32Array(this.exports.memory.buffer, ptr, count);
  }

  /** Copies the current nano transformer weights into a detached `Float32Array`. */
  public copyWeightsOut(): Float32Array {
    return this.getWeightsView().slice();
  }

  /** Overwrites the current nano transformer weights from a `Float32Array`. */
  public loadWeightsIn(weights: Float32Array): void {
    const view = this.getWeightsView();
    if (view.length === 0) {
      throw new Error("Nano model must be initialized before loading weights.");
    }
    if (weights.length !== view.length) {
      throw new Error(`Weight length mismatch: expected ${view.length}, got ${weights.length}.`);
    }
    view.set(weights);
  }

  public planActivationBuffers(
    birth: Int32Array | readonly number[],
    death: Int32Array | readonly number[],
    sizes: Int32Array | readonly number[],
    align = 256,
  ): ActivationPlanResult {
    const count = birth.length;
    if (count === 0) {
      return { offsets: new Int32Array(0), peakBytes: 0 };
    }
    const bArr = birth instanceof Int32Array ? birth : Int32Array.from(birth);
    const dArr = death instanceof Int32Array ? death : Int32Array.from(death);
    const sArr = sizes instanceof Int32Array ? sizes : Int32Array.from(sizes);

    const arrBytes = alignUp(count * 4, 16);
    const base = this.ensureScratch(arrBytes * 4);
    const bPtr = base;
    const dPtr = bPtr + arrBytes;
    const sPtr = dPtr + arrBytes;
    const outPtr = sPtr + arrBytes;

    new Int32Array(this.exports.memory.buffer, bPtr, count).set(bArr);
    new Int32Array(this.exports.memory.buffer, dPtr, count).set(dArr);
    new Int32Array(this.exports.memory.buffer, sPtr, count).set(sArr);

    const peakBytes = this.exports.slm_plan_activation_buffers(count, bPtr, dPtr, sPtr, align | 0, outPtr);
    const offsets = new Int32Array(this.exports.memory.buffer, outPtr, count).slice();
    return { offsets, peakBytes };
  }

  // ── Sampling & GRPO ────────────────────────────────────────────────────────

  public sampleLogits(logits: Float32Array | readonly number[], options: SampleLogitsOptions = {}): number {
    const lArr = logits instanceof Float32Array ? logits : Float32Array.from(logits);
    const prevArr = options.prevTokens
      ? options.prevTokens instanceof Int32Array
        ? options.prevTokens
        : Int32Array.from(options.prevTokens)
      : new Int32Array(0);

    const lBytes = alignUp(Math.max(4, lArr.byteLength), 16);
    const pBytes = alignUp(Math.max(4, prevArr.byteLength), 16);
    const base = this.ensureScratch(lBytes + pBytes);
    const lPtr = base;
    const pPtr = base + lBytes;

    new Float32Array(this.exports.memory.buffer, lPtr, lArr.length).set(lArr);
    if (prevArr.length > 0) {
      new Int32Array(this.exports.memory.buffer, pPtr, prevArr.length).set(prevArr);
    }

    return this.exports.sample_logits(
      lPtr,
      lArr.length,
      options.temperature ?? 0.8,
      options.topK ?? 40,
      options.topP ?? 0.95,
      options.minP ?? 0.05,
      options.repPenalty ?? 1.0,
      prevArr.length > 0 ? pPtr : 0,
      prevArr.length,
    );
  }

  public grpoAdvantages(rewards: Float32Array | readonly number[], eps = 1e-4): Float32Array {
    const rArr = rewards instanceof Float32Array ? rewards : Float32Array.from(rewards);
    if (rArr.length === 0) return new Float32Array(0);
    const bytes = alignUp(rArr.byteLength, 16);
    const base = this.ensureScratch(bytes * 2);
    const rPtr = base;
    const outPtr = base + bytes;
    new Float32Array(this.exports.memory.buffer, rPtr, rArr.length).set(rArr);
    this.exports.grpo_compute_advantages(rPtr, rArr.length, eps, outPtr);
    return new Float32Array(this.exports.memory.buffer, outPtr, rArr.length).slice();
  }

  public grpoLoss(
    logpNew: Float32Array | readonly number[],
    logpOld: Float32Array | readonly number[],
    logpRef: Float32Array | readonly number[],
    advantages: Float32Array | readonly number[],
    clipEps = 0.2,
    klBeta = 0.04,
  ): GrpoLossResult {
    const nArr = logpNew instanceof Float32Array ? logpNew : Float32Array.from(logpNew);
    const oArr = logpOld instanceof Float32Array ? logpOld : Float32Array.from(logpOld);
    const rArr = logpRef instanceof Float32Array ? logpRef : Float32Array.from(logpRef);
    const aArr = advantages instanceof Float32Array ? advantages : Float32Array.from(advantages);
    const count = nArr.length;
    if (count === 0) {
      return { loss: 0, gradLogp: new Float32Array(0) };
    }
    const bytes = alignUp(count * 4, 16);
    const base = this.ensureScratch(bytes * 5);
    const nPtr = base;
    const oPtr = base + bytes;
    const rPtr = base + bytes * 2;
    const aPtr = base + bytes * 3;
    const gPtr = base + bytes * 4;

    const buf = this.exports.memory.buffer;
    new Float32Array(buf, nPtr, count).set(nArr);
    new Float32Array(buf, oPtr, count).set(oArr);
    new Float32Array(buf, rPtr, count).set(rArr);
    new Float32Array(buf, aPtr, count).set(aArr);

    const loss = this.exports.grpo_clipped_surrogate_loss(nPtr, oPtr, rPtr, aPtr, count, clipEps, klBeta, gPtr);
    const gradLogp = new Float32Array(this.exports.memory.buffer, gPtr, count).slice();
    return { loss, gradLogp };
  }

  // ── Quantization & LoRA ────────────────────────────────────────────────────

  public f32ToF16Bits(val: number): number {
    return this.exports.f32_to_f16_bits(val) >>> 0;
  }

  public f16BitsToF32(bits: number): number {
    return this.exports.f16_bits_to_f32(bits >>> 0);
  }

  public quantizeF16(src: Float32Array | readonly number[]): Uint16Array {
    const arr = src instanceof Float32Array ? src : Float32Array.from(src);
    if (arr.length === 0) return new Uint16Array(0);
    const srcBytes = alignUp(arr.byteLength, 16);
    const dstBytes = alignUp(arr.length * 2, 16);
    const base = this.ensureScratch(srcBytes + dstBytes);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    new Float32Array(this.exports.memory.buffer, srcPtr, arr.length).set(arr);
    this.exports.quantize_f32_to_f16(srcPtr, dstPtr, arr.length);
    return new Uint16Array(this.exports.memory.buffer, dstPtr, arr.length).slice();
  }

  public dequantizeF16(src: Uint16Array | readonly number[]): Float32Array {
    const arr = src instanceof Uint16Array ? src : Uint16Array.from(src);
    if (arr.length === 0) return new Float32Array(0);
    const srcBytes = alignUp(arr.byteLength, 16);
    const dstBytes = alignUp(arr.length * 4, 16);
    const base = this.ensureScratch(srcBytes + dstBytes);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    new Uint16Array(this.exports.memory.buffer, srcPtr, arr.length).set(arr);
    this.exports.dequantize_f16_to_f32(srcPtr, dstPtr, arr.length);
    return new Float32Array(this.exports.memory.buffer, dstPtr, arr.length).slice();
  }

  public quantizeQ8_0(src: Float32Array | readonly number[]): Uint8Array {
    const arr = src instanceof Float32Array ? src : Float32Array.from(src);
    if (arr.length === 0) return new Uint8Array(0);
    const blocks = Math.ceil(arr.length / 32);
    const srcBytes = alignUp(arr.byteLength, 16);
    const dstCap = alignUp(blocks * 34 + 16, 16);
    const base = this.ensureScratch(srcBytes + dstCap);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    new Float32Array(this.exports.memory.buffer, srcPtr, arr.length).set(arr);
    const written = this.exports.quantize_f32_to_q8_0(srcPtr, dstPtr, arr.length);
    const byteLen = written > 0 ? written : blocks * 34;
    return this.u8View()
      .subarray(dstPtr, dstPtr + byteLen)
      .slice();
  }

  public dequantizeQ8_0(src: Uint8Array, count: number): Float32Array {
    if (count <= 0) return new Float32Array(0);
    const srcBytes = alignUp(Math.max(1, src.byteLength), 16);
    const dstBytes = alignUp(count * 4, 16);
    const base = this.ensureScratch(srcBytes + dstBytes);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    this.u8View().set(src, srcPtr);
    this.exports.dequantize_q8_0_to_f32(srcPtr, dstPtr, count);
    return new Float32Array(this.exports.memory.buffer, dstPtr, count).slice();
  }

  public quantizeQ4_0(src: Float32Array | readonly number[]): Uint8Array {
    const arr = src instanceof Float32Array ? src : Float32Array.from(src);
    if (arr.length === 0) return new Uint8Array(0);
    const blocks = Math.ceil(arr.length / 32);
    const srcBytes = alignUp(arr.byteLength, 16);
    const dstCap = alignUp(blocks * 18 + 16, 16);
    const base = this.ensureScratch(srcBytes + dstCap);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    new Float32Array(this.exports.memory.buffer, srcPtr, arr.length).set(arr);
    const written = this.exports.quantize_f32_to_q4_0(srcPtr, dstPtr, arr.length);
    const byteLen = written > 0 ? written : blocks * 18;
    return this.u8View()
      .subarray(dstPtr, dstPtr + byteLen)
      .slice();
  }

  public dequantizeQ4_0(src: Uint8Array, count: number): Float32Array {
    if (count <= 0) return new Float32Array(0);
    const srcBytes = alignUp(Math.max(1, src.byteLength), 16);
    const dstBytes = alignUp(count * 4, 16);
    const base = this.ensureScratch(srcBytes + dstBytes);
    const srcPtr = base;
    const dstPtr = base + srcBytes;
    this.u8View().set(src, srcPtr);
    this.exports.dequantize_q4_0_to_f32(srcPtr, dstPtr, count);
    return new Float32Array(this.exports.memory.buffer, dstPtr, count).slice();
  }

  public loraMergeF32(
    baseWeights: Float32Array,
    a: Float32Array,
    b: Float32Array,
    outDim: number,
    inDim: number,
    rank: number,
    alpha: number,
  ): Float32Array {
    const baseBytes = alignUp(Math.max(4, baseWeights.byteLength), 16);
    const aBytes = alignUp(Math.max(4, a.byteLength), 16);
    const bBytes = alignUp(Math.max(4, b.byteLength), 16);
    const basePtr = this.ensureScratch(baseBytes + aBytes + bBytes);
    const aPtr = basePtr + baseBytes;
    const bPtr = aPtr + aBytes;

    const memBuf = this.exports.memory.buffer;
    new Float32Array(memBuf, basePtr, baseWeights.length).set(baseWeights);
    new Float32Array(memBuf, aPtr, a.length).set(a);
    new Float32Array(memBuf, bPtr, b.length).set(b);

    this.exports.lora_merge_f32(basePtr, aPtr, bPtr, outDim | 0, inDim | 0, rank | 0, alpha);
    return new Float32Array(this.exports.memory.buffer, basePtr, baseWeights.length).slice();
  }

  // ── GGUF Header Reader ─────────────────────────────────────────────────────

  public readGgufHeader(bytes: Uint8Array): GgufHeaderReadResult {
    const bufBytes = alignUp(Math.max(32, bytes.byteLength), 16);
    const metaBytes = 64;
    const base = this.ensureScratch(bufBytes + metaBytes);
    const bufPtr = base;
    const metaPtr = base + bufBytes;

    this.u8View().set(bytes, bufPtr);
    this.u8View().fill(0, metaPtr, metaPtr + metaBytes);

    const status = this.exports.gguf_read_header(bufPtr, bytes.byteLength, metaPtr);
    if (status < 0) {
      return { valid: false, version: 0, tensorCount: 0, kvCount: 0, status };
    }

    // Parse standard GGUF v3 header fields directly if buffer >= 24 bytes and starts with "GGUF"
    if (bytes.byteLength >= 24 && bytes[0] === 0x47 && bytes[1] === 0x47 && bytes[2] === 0x55 && bytes[3] === 0x46) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const version = dv.getUint32(4, true);
      const tensorCount = Number(dv.getBigUint64(8, true));
      const kvCount = Number(dv.getBigUint64(16, true));
      return {
        valid: version >= 2 && version <= 3,
        version,
        tensorCount,
        kvCount,
        status,
      };
    }

    // Fallback to reading [version, tensorCount, kvCount] from outMetaPtr
    const metaU32 = new Uint32Array(this.exports.memory.buffer, metaPtr, 8);
    const version = metaU32[0] ?? 0;
    const tensorCount = metaU32[1] ?? 0;
    const kvCount = metaU32[2] ?? 0;
    return {
      valid: version >= 2 && version <= 3,
      version,
      tensorCount,
      kvCount,
      status,
    };
  }
}

async function resolveWasmBytes(wasmInput?: string | URL | Uint8Array | ArrayBuffer): Promise<BufferSource> {
  if (wasmInput instanceof Uint8Array) {
    return wasmInput as BufferSource;
  }
  if (wasmInput instanceof ArrayBuffer) {
    return wasmInput;
  }

  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  const candidateUrls: URL[] = [];
  if (wasmInput instanceof URL) {
    candidateUrls.push(wasmInput);
  } else if (typeof wasmInput === "string") {
    if (wasmInput.startsWith("http://") || wasmInput.startsWith("https://") || wasmInput.startsWith("blob:")) {
      const res = await fetch(wasmInput);
      if (!res.ok) {
        throw new Error(`Failed to fetch SLM WASM from '${wasmInput}': ${res.status} ${res.statusText}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
    if (wasmInput.startsWith("file://")) {
      candidateUrls.push(new URL(wasmInput));
    } else if (isNode) {
      const fs = await import("node:fs/promises");
      const bytes = await fs.readFile(wasmInput);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } else {
      const res = await fetch(wasmInput);
      if (!res.ok) {
        throw new Error(`Failed to fetch SLM WASM from '${wasmInput}': ${res.status} ${res.statusText}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
  } else if (isNode) {
    candidateUrls.push(new URL(/* @vite-ignore */ "../../dsl/dist/modelscript-core.wasm", import.meta.url));
    candidateUrls.push(new URL(/* @vite-ignore */ "../../../dsl/dist/modelscript-core.wasm", import.meta.url));
    candidateUrls.push(new URL(/* @vite-ignore */ "../build/release.wasm", import.meta.url));
    candidateUrls.push(new URL(/* @vite-ignore */ "../../build/release.wasm", import.meta.url));
  } else {
    const baseHref = typeof globalThis.location?.href === "string" ? globalThis.location.href : "http://localhost/";
    candidateUrls.push(new URL("/lsp/server/dist/modelscript-core.wasm", baseHref));
    candidateUrls.push(new URL("/wasm/modelscript-core.wasm", baseHref));
  }

  if (isNode) {
    const fs = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    let lastErr: unknown;
    for (const url of candidateUrls) {
      if (url.protocol === "file:") {
        try {
          const fsPath = fileURLToPath(url);
          const bytes = await fs.readFile(fsPath);
          return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        } catch (err) {
          lastErr = err;
        }
      } else {
        const res = await fetch(url);
        if (res.ok) {
          return new Uint8Array(await res.arrayBuffer());
        }
      }
    }
    throw new Error(
      `Unable to load SLM WASM binary (${candidateUrls.map((u) => u.href).join(", ")}): ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`,
    );
  }

  const targetUrl = candidateUrls[0]!;
  const res = await fetch(targetUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch SLM WASM from '${targetUrl.href}': ${res.status} ${res.statusText}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function resolveInitialArenaBase(exports: SlmWasmExports): number {
  const rawHeapBase = exports.__heap_base;
  if (typeof rawHeapBase === "number" && Number.isFinite(rawHeapBase) && rawHeapBase > 0) {
    return alignUp(rawHeapBase, 16);
  }
  if (rawHeapBase && typeof rawHeapBase === "object" && "value" in rawHeapBase) {
    const val = Number((rawHeapBase as WebAssembly.Global).value);
    if (Number.isFinite(val) && val > 0) {
      return alignUp(val, 16);
    }
  }
  const memBytes = exports.memory.buffer.byteLength;
  return memBytes >= 2 * 1024 * 1024 ? 1024 * 1024 : alignUp(Math.floor(memBytes / 4), 16);
}

/**
 * Loads and instantiates the `@modelscript/webgpu-slm` AssemblyScript WASM module
 * in either Node.js or browser environments.
 */
export async function loadSlmWasm(wasmInput?: string | URL | Uint8Array | ArrayBuffer): Promise<SlmWasmHandle> {
  const bytes = await resolveWasmBytes(wasmInput);
  const imports: WebAssembly.Imports = {
    env: {
      abort: (_msgPtr?: number, _filePtr?: number, line?: number, col?: number) => {
        throw new Error(`[webgpu-slm:wasm] abort invoked at ${line ?? 0}:${col ?? 0}`);
      },
      seed: () => Date.now(),
    },
    parser: { logInt: () => {} },
    engine: { debugLog: () => {} },
    host: { runHostQuery: () => 0 },
  };

  const { instance } = await WebAssembly.instantiate(bytes, imports);
  const exports = instance.exports as unknown as SlmWasmExports;
  if (typeof exports._start === "function") {
    exports._start();
  }
  const baseFn = exports.slm_arena_base ?? exports.arena_base;
  const initFn = exports.slm_arena_init ?? exports.arena_init;
  if (baseFn && initFn && baseFn() === 0) {
    initFn(resolveInitialArenaBase(exports));
  }
  return new SlmWasmHandle(exports);
}
