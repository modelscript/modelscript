// SPDX-License-Identifier: AGPL-3.0-or-later

// xoshiro128** deterministic PRNG and NTP / SFT token sequence packers.

let rng_s0: u32 = 0x9E3779B9;
let rng_s1: u32 = 0x243F6A88;
let rng_s2: u32 = 0xB7E15162;
let rng_s3: u32 = 0x8AED2A6B;

@inline
function rotl32(x: u32, k: i32): u32 {
  return (x << k) | (x >>> (32 - k));
}

export function rng_seed(s0: u32, s1: u32, s2: u32, s3: u32): void {
  if ((s0 | s1 | s2 | s3) == 0) {
    rng_s0 = 0x9E3779B9;
    rng_s1 = 0x243F6A88;
    rng_s2 = 0xB7E15162;
    rng_s3 = 0x8AED2A6B;
    return;
  }
  rng_s0 = s0;
  rng_s1 = s1;
  rng_s2 = s2;
  rng_s3 = s3;
}

@inline
function rng_next_u32(): u32 {
  const result: u32 = rotl32(rng_s1 * 5, 7) * 9;
  const t: u32 = rng_s1 << 9;

  rng_s2 ^= rng_s0;
  rng_s3 ^= rng_s1;
  rng_s1 ^= rng_s2;
  rng_s0 ^= rng_s3;

  rng_s2 ^= t;
  rng_s3 = rotl32(rng_s3, 11);

  return result;
}

export function rng_next_f32(): f32 {
  // 24 bits of mantissa precision scaled by 2^-24 => strictly in [0, 1)
  return ((rng_next_u32() >>> 8) as f32) * (5.960464477539063e-8 as f32);
}

/**
 * Packs concatenated variable-length documents into fixed-length NTP training sequences
 * separated by optional BOS (>=0) and EOS (>=0) tokens.
 * Returns number of full `seqLen` sequences written to `outSeqsPtr`.
 */
export function pack_ntp_sequences(
  tokensPtr: usize,
  docCount: i32,
  docLengthsPtr: usize,
  seqLen: i32,
  bosId: i32,
  eosId: i32,
  outSeqsPtr: usize,
  maxSeqs: i32
): i32 {
  if (docCount <= 0 || seqLen <= 0 || maxSeqs <= 0) return 0;

  let seqIdx: i32 = 0;
  let posInSeq: i32 = 0;
  let inOffset: i32 = 0;

  for (let d: i32 = 0; d < docCount; d++) {
    const docLen: i32 = load<i32>(docLengthsPtr + ((d as usize) << 2));
    if (docLen < 0) continue;

    // Optional BOS
    if (bosId >= 0) {
      const outBase: usize = outSeqsPtr + (((seqIdx * seqLen + posInSeq) as usize) << 2);
      store<i32>(outBase, bosId);
      posInSeq++;
      if (posInSeq == seqLen) {
        seqIdx++;
        posInSeq = 0;
        if (seqIdx >= maxSeqs) return seqIdx;
      }
    }

    // Document tokens
    for (let i: i32 = 0; i < docLen; i++) {
      const tok: i32 = load<i32>(tokensPtr + (((inOffset + i) as usize) << 2));
      const outBase: usize = outSeqsPtr + (((seqIdx * seqLen + posInSeq) as usize) << 2);
      store<i32>(outBase, tok);
      posInSeq++;
      if (posInSeq == seqLen) {
        seqIdx++;
        posInSeq = 0;
        if (seqIdx >= maxSeqs) return seqIdx;
      }
    }
    inOffset += docLen;

    // Optional EOS
    if (eosId >= 0) {
      const outBase: usize = outSeqsPtr + (((seqIdx * seqLen + posInSeq) as usize) << 2);
      store<i32>(outBase, eosId);
      posInSeq++;
      if (posInSeq == seqLen) {
        seqIdx++;
        posInSeq = 0;
        if (seqIdx >= maxSeqs) return seqIdx;
      }
    }
  }

  return seqIdx;
}

/**
 * Packs a single prompt + answer SFT example into fixed-length `seqLen` buffers:
 * - outTokensPtr: i32[seqLen]
 * - outLossMaskPtr: u8[seqLen] (0 on prompt & pad, 1 on answer & eos)
 * Returns the count of non-pad tokens written.
 */
export function pack_sft_example(
  promptTokensPtr: usize,
  promptLen: i32,
  answerTokensPtr: usize,
  answerLen: i32,
  seqLen: i32,
  padId: i32,
  eosId: i32,
  outTokensPtr: usize,
  outLossMaskPtr: usize
): i32 {
  if (seqLen <= 0) return 0;

  let pos: i32 = 0;
  const pLen: i32 = promptLen > 0 ? promptLen : 0;
  for (let i: i32 = 0; i < pLen && pos < seqLen; i++) {
    const tok: i32 = load<i32>(promptTokensPtr + ((i as usize) << 2));
    store<i32>(outTokensPtr + ((pos as usize) << 2), tok);
    store<u8>(outLossMaskPtr + (pos as usize), 0);
    pos++;
  }

  const aLen: i32 = answerLen > 0 ? answerLen : 0;
  for (let i: i32 = 0; i < aLen && pos < seqLen; i++) {
    const tok: i32 = load<i32>(answerTokensPtr + ((i as usize) << 2));
    store<i32>(outTokensPtr + ((pos as usize) << 2), tok);
    store<u8>(outLossMaskPtr + (pos as usize), 1);
    pos++;
  }

  if (eosId >= 0 && pos < seqLen) {
    store<i32>(outTokensPtr + ((pos as usize) << 2), eosId);
    store<u8>(outLossMaskPtr + (pos as usize), 1);
    pos++;
  }

  const nonPadCount: i32 = pos;
  while (pos < seqLen) {
    store<i32>(outTokensPtr + ((pos as usize) << 2), padId);
    store<u8>(outLossMaskPtr + (pos as usize), 0);
    pos++;
  }

  return nonPadCount;
}
