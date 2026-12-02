// SPDX-License-Identifier: AGPL-3.0-or-later

import { arena_alloc, persistentAlloc, scratchPush, scratchPop } from "./arena";

// Byte-level BPE tokenizer in linear memory (256 base bytes + learned merges up to MAX_VOCAB).

const MAX_VOCAB: i32 = 8192;
const TOKEN_POOL_CAP: i32 = 524288; // 512 KiB for all token byte strings
const PAIR_MAP_CAP: i32 = 32768;    // Power of 2, > 2 * MAX_VOCAB
const PAIR_MAP_MASK: u32 = (PAIR_MAP_CAP - 1) as u32;
const EMPTY_PAIR_KEY: u64 = 0xFFFFFFFFFFFFFFFF;

let g_bpeAllocated: bool = false;
let g_tokOffsetPtr: usize = 0; // i32[MAX_VOCAB]
let g_tokLenPtr: usize = 0;    // i32[MAX_VOCAB]
let g_mergeLeftPtr: usize = 0; // i32[MAX_VOCAB]
let g_mergeRightPtr: usize = 0;// i32[MAX_VOCAB]
let g_tokPoolPtr: usize = 0;   // u8[TOKEN_POOL_CAP]
let g_pairKeyPtr: usize = 0;   // u64[PAIR_MAP_CAP]
let g_pairValPtr: usize = 0;   // i32[PAIR_MAP_CAP]

let g_maxVocab: i32 = 8192;
let g_vocabSize: i32 = 0;
let g_tokPoolUsed: i32 = 0;

@inline
function hashPair(left: i32, right: i32): u32 {
  let k: u64 = ((left as u64) << 32) | ((right as u64) & 0xFFFFFFFF);
  k *= 0x9E3779B97F4A7C15;
  k ^= k >>> 30;
  k *= 0xBF58476D1CE4E5B9;
  k ^= k >>> 27;
  return (k as u32) & PAIR_MAP_MASK;
}

@inline
function pairKey(left: i32, right: i32): u64 {
  return ((left as u64) << 32) | ((right as u64) & 0xFFFFFFFF);
}

function insertPairRank(left: i32, right: i32, mergedId: i32): void {
  const key: u64 = pairKey(left, right);
  let slot: u32 = hashPair(left, right);
  while (true) {
    const existing: u64 = load<u64>(g_pairKeyPtr + ((slot as usize) << 3));
    if (existing == EMPTY_PAIR_KEY || existing == key) {
      store<u64>(g_pairKeyPtr + ((slot as usize) << 3), key);
      store<i32>(g_pairValPtr + ((slot as usize) << 2), mergedId);
      return;
    }
    slot = (slot + 1) & PAIR_MAP_MASK;
  }
}

@inline
function lookupPairRank(left: i32, right: i32): i32 {
  const key: u64 = pairKey(left, right);
  let slot: u32 = hashPair(left, right);
  while (true) {
    const existing: u64 = load<u64>(g_pairKeyPtr + ((slot as usize) << 3));
    if (existing == EMPTY_PAIR_KEY) return -1;
    if (existing == key) {
      return load<i32>(g_pairValPtr + ((slot as usize) << 2));
    }
    slot = (slot + 1) & PAIR_MAP_MASK;
  }
}

function ensureAllocated(): void {
  if (g_bpeAllocated) return;
  g_tokOffsetPtr = persistentAlloc((MAX_VOCAB as usize) << 2, 4);
  g_tokLenPtr = persistentAlloc((MAX_VOCAB as usize) << 2, 4);
  g_mergeLeftPtr = persistentAlloc((MAX_VOCAB as usize) << 2, 4);
  g_mergeRightPtr = persistentAlloc((MAX_VOCAB as usize) << 2, 4);
  g_tokPoolPtr = persistentAlloc(TOKEN_POOL_CAP as usize, 16);
  g_pairKeyPtr = persistentAlloc((PAIR_MAP_CAP as usize) << 3, 8);
  g_pairValPtr = persistentAlloc((PAIR_MAP_CAP as usize) << 2, 4);
  g_bpeAllocated = true;
}

export function bpe_init(maxVocab: i32): void {
  ensureAllocated();
  let mv: i32 = maxVocab;
  if (mv < 256) mv = 256;
  if (mv > MAX_VOCAB) mv = MAX_VOCAB;
  g_maxVocab = mv;

  memory.fill(g_mergeLeftPtr, 0xFF, (MAX_VOCAB as usize) << 2);
  memory.fill(g_mergeRightPtr, 0xFF, (MAX_VOCAB as usize) << 2);

  for (let i: i32 = 0; i < 256; i++) {
    store<i32>(g_tokOffsetPtr + ((i as usize) << 2), i);
    store<i32>(g_tokLenPtr + ((i as usize) << 2), 1);
    store<u8>(g_tokPoolPtr + (i as usize), i as u8);
  }
  g_tokPoolUsed = 256;
  g_vocabSize = 256;

  memory.fill(g_pairKeyPtr, 0xFF, (PAIR_MAP_CAP as usize) << 3);
}

import { nextPow2Bounded } from "../../wasm-core/assembly/ds/hash";

@inline
function nextPow2(v: i32): i32 {
  return nextPow2Bounded(v, 1024, 262144);
}

export function bpe_train(textPtr: usize, textLen: i32, targetVocabSize: i32): i32 {
  if (g_vocabSize == 0) {
    bpe_init(MAX_VOCAB);
  }

  let target: i32 = targetVocabSize;
  if (target > g_maxVocab) target = g_maxVocab;
  if (target <= g_vocabSize || textPtr == 0 || textLen < 2) {
    return g_vocabSize;
  }

  scratchPush();
  const seqPtr: usize = arena_alloc((textLen as usize) << 2, 4);
  const tableCap: i32 = nextPow2(textLen * 2);
  const tableMask: u32 = (tableCap - 1) as u32;
  const freqKeysPtr: usize = arena_alloc((tableCap as usize) << 3, 8);
  const freqValsPtr: usize = arena_alloc((tableCap as usize) << 2, 4);

  if (seqPtr == 0 || freqKeysPtr == 0 || freqValsPtr == 0) {
    scratchPop();
    return g_vocabSize;
  }

  for (let i: i32 = 0; i < textLen; i++) {
    store<i32>(seqPtr + ((i as usize) << 2), load<u8>(textPtr + (i as usize)) as i32);
  }

  let curLen: i32 = textLen;

  while (g_vocabSize < target && curLen >= 2) {
    memory.fill(freqKeysPtr, 0xFF, (tableCap as usize) << 3);

    let bestFreq: i32 = 0;
    let bestLeft: i32 = 0;
    let bestRight: i32 = 0;

    for (let i: i32 = 0; i < curLen - 1; i++) {
      const l: i32 = load<i32>(seqPtr + ((i as usize) << 2));
      const r: i32 = load<i32>(seqPtr + (((i + 1) as usize) << 2));
      const key: u64 = pairKey(l, r);

      let k: u64 = key * 0x9E3779B97F4A7C15;
      k ^= k >>> 30;
      k *= 0xBF58476D1CE4E5B9;
      k ^= k >>> 27;
      let slot: u32 = (k as u32) & tableMask;

      while (true) {
        const ex: u64 = load<u64>(freqKeysPtr + ((slot as usize) << 3));
        if (ex == EMPTY_PAIR_KEY) {
          store<u64>(freqKeysPtr + ((slot as usize) << 3), key);
          store<i32>(freqValsPtr + ((slot as usize) << 2), 1);
          if (bestFreq < 1 || (bestFreq == 1 && (l < bestLeft || (l == bestLeft && r < bestRight)))) {
            bestFreq = 1;
            bestLeft = l;
            bestRight = r;
          }
          break;
        }
        if (ex == key) {
          const newCount: i32 = load<i32>(freqValsPtr + ((slot as usize) << 2)) + 1;
          store<i32>(freqValsPtr + ((slot as usize) << 2), newCount);
          if (
            newCount > bestFreq ||
            (newCount == bestFreq && (l < bestLeft || (l == bestLeft && r < bestRight)))
          ) {
            bestFreq = newCount;
            bestLeft = l;
            bestRight = r;
          }
          break;
        }
        slot = (slot + 1) & tableMask;
      }
    }

    if (bestFreq < 2) break;

    const lenL: i32 = load<i32>(g_tokLenPtr + ((bestLeft as usize) << 2));
    const lenR: i32 = load<i32>(g_tokLenPtr + ((bestRight as usize) << 2));
    const offL: i32 = load<i32>(g_tokOffsetPtr + ((bestLeft as usize) << 2));
    const offR: i32 = load<i32>(g_tokOffsetPtr + ((bestRight as usize) << 2));
    if (g_tokPoolUsed + lenL + lenR > TOKEN_POOL_CAP) break;

    const newId: i32 = g_vocabSize;
    store<i32>(g_tokOffsetPtr + ((newId as usize) << 2), g_tokPoolUsed);
    store<i32>(g_tokLenPtr + ((newId as usize) << 2), lenL + lenR);
    store<i32>(g_mergeLeftPtr + ((newId as usize) << 2), bestLeft);
    store<i32>(g_mergeRightPtr + ((newId as usize) << 2), bestRight);
    memory.copy(g_tokPoolPtr + (g_tokPoolUsed as usize), g_tokPoolPtr + (offL as usize), lenL as usize);
    memory.copy(g_tokPoolPtr + ((g_tokPoolUsed + lenL) as usize), g_tokPoolPtr + (offR as usize), lenR as usize);
    g_tokPoolUsed += lenL + lenR;
    g_vocabSize++;

    insertPairRank(bestLeft, bestRight, newId);

    // Merge occurrences in-place
    let writeIdx: i32 = 0;
    let i: i32 = 0;
    while (i < curLen) {
      if (
        i + 1 < curLen &&
        load<i32>(seqPtr + ((i as usize) << 2)) == bestLeft &&
        load<i32>(seqPtr + (((i + 1) as usize) << 2)) == bestRight
      ) {
        store<i32>(seqPtr + ((writeIdx as usize) << 2), newId);
        writeIdx++;
        i += 2;
      } else {
        store<i32>(seqPtr + ((writeIdx as usize) << 2), load<i32>(seqPtr + ((i as usize) << 2)));
        writeIdx++;
        i += 1;
      }
    }
    curLen = writeIdx;
  }

  scratchPop();
  return g_vocabSize;
}

export function bpe_encode(
  textPtr: usize,
  textLen: i32,
  outTokensPtr: usize,
  maxTokens: i32
): i32 {
  if (g_vocabSize == 0) {
    bpe_init(MAX_VOCAB);
  }
  if (textPtr == 0 || textLen <= 0 || outTokensPtr == 0 || maxTokens <= 0) return 0;

  scratchPush();
  const seqPtr: usize = arena_alloc((textLen as usize) << 2, 4);
  if (seqPtr == 0) {
    scratchPop();
    return 0;
  }

  for (let i: i32 = 0; i < textLen; i++) {
    store<i32>(seqPtr + ((i as usize) << 2), load<u8>(textPtr + (i as usize)) as i32);
  }

  let curLen: i32 = textLen;
  while (curLen >= 2) {
    let bestRank: i32 = 0x7FFFFFFF;
    let bestLeft: i32 = -1;
    let bestRight: i32 = -1;

    for (let i: i32 = 0; i < curLen - 1; i++) {
      const l: i32 = load<i32>(seqPtr + ((i as usize) << 2));
      const r: i32 = load<i32>(seqPtr + (((i + 1) as usize) << 2));
      const rank: i32 = lookupPairRank(l, r);
      if (rank >= 0 && rank < bestRank) {
        bestRank = rank;
        bestLeft = l;
        bestRight = r;
      }
    }

    if (bestRank == 0x7FFFFFFF) break;

    let writeIdx: i32 = 0;
    let i: i32 = 0;
    while (i < curLen) {
      if (
        i + 1 < curLen &&
        load<i32>(seqPtr + ((i as usize) << 2)) == bestLeft &&
        load<i32>(seqPtr + (((i + 1) as usize) << 2)) == bestRight
      ) {
        store<i32>(seqPtr + ((writeIdx as usize) << 2), bestRank);
        writeIdx++;
        i += 2;
      } else {
        store<i32>(seqPtr + ((writeIdx as usize) << 2), load<i32>(seqPtr + ((i as usize) << 2)));
        writeIdx++;
        i += 1;
      }
    }
    curLen = writeIdx;
  }

  const outCount: i32 = curLen < maxTokens ? curLen : maxTokens;
  memory.copy(outTokensPtr, seqPtr, (outCount as usize) << 2);
  scratchPop();
  return outCount;
}

export function bpe_decode(
  tokensPtr: usize,
  tokenCount: i32,
  outBytesPtr: usize,
  maxBytes: i32
): i32 {
  if (g_vocabSize == 0 || tokensPtr == 0 || tokenCount <= 0 || outBytesPtr == 0 || maxBytes <= 0) {
    return 0;
  }

  let written: i32 = 0;
  for (let i: i32 = 0; i < tokenCount; i++) {
    const tok: i32 = load<i32>(tokensPtr + ((i as usize) << 2));
    if (tok < 0 || tok >= g_vocabSize) continue;

    const len: i32 = load<i32>(g_tokLenPtr + ((tok as usize) << 2));
    const off: i32 = load<i32>(g_tokOffsetPtr + ((tok as usize) << 2));
    const avail: i32 = maxBytes - written;
    const toCopy: i32 = len < avail ? len : avail;
    if (toCopy > 0) {
      memory.copy(outBytesPtr + (written as usize), g_tokPoolPtr + (off as usize), toCopy as usize);
      written += toCopy;
    }
    if (written >= maxBytes) break;
  }

  return written;
}

export function bpe_get_token_bytes(tokenId: i32, outPtr: usize, maxLen: i32): i32 {
  if (g_vocabSize == 0) {
    bpe_init(MAX_VOCAB);
  }
  if (tokenId < 0 || tokenId >= g_vocabSize || outPtr == 0 || maxLen < 0) return -1;
  const len: i32 = load<i32>(g_tokLenPtr + ((tokenId as usize) << 2));
  const off: i32 = load<i32>(g_tokOffsetPtr + ((tokenId as usize) << 2));
  const toCopy: i32 = len < maxLen ? len : maxLen;
  if (toCopy > 0) {
    memory.copy(outPtr, g_tokPoolPtr + (off as usize), toCopy as usize);
  }
  return toCopy;
}

export function bpe_get_vocab_size(): i32 {
  return g_vocabSize;
}

export function bpe_get_merge(tokenId: i32, outPairPtr: usize): i32 {
  if (g_vocabSize == 0 || tokenId < 256 || tokenId >= g_vocabSize || outPairPtr == 0) {
    return 0;
  }
  const left: i32 = load<i32>(g_mergeLeftPtr + ((tokenId as usize) << 2));
  const right: i32 = load<i32>(g_mergeRightPtr + ((tokenId as usize) << 2));
  if (left < 0 || right < 0) return 0;
  store<i32>(outPairPtr, left);
  store<i32>(outPairPtr + 4, right);
  return 1;
}

export function bpe_load_merges(pairsPtr: usize, mergeCount: i32): i32 {
  let targetMax: i32 = 256 + (mergeCount > 0 ? mergeCount : 0);
  if (targetMax > MAX_VOCAB) targetMax = MAX_VOCAB;
  bpe_init(targetMax);
  if (pairsPtr == 0 || mergeCount <= 0) {
    return g_vocabSize;
  }

  for (let m: i32 = 0; m < mergeCount; m++) {
    if (g_vocabSize >= g_maxVocab) break;
    const left: i32 = load<i32>(pairsPtr + (((m * 2) as usize) << 2));
    const right: i32 = load<i32>(pairsPtr + (((m * 2 + 1) as usize) << 2));
    if (left < 0 || left >= g_vocabSize || right < 0 || right >= g_vocabSize) {
      break;
    }

    const lenL: i32 = load<i32>(g_tokLenPtr + ((left as usize) << 2));
    const lenR: i32 = load<i32>(g_tokLenPtr + ((right as usize) << 2));
    const offL: i32 = load<i32>(g_tokOffsetPtr + ((left as usize) << 2));
    const offR: i32 = load<i32>(g_tokOffsetPtr + ((right as usize) << 2));
    if (g_tokPoolUsed + lenL + lenR > TOKEN_POOL_CAP) break;

    const newId: i32 = g_vocabSize;
    store<i32>(g_tokOffsetPtr + ((newId as usize) << 2), g_tokPoolUsed);
    store<i32>(g_tokLenPtr + ((newId as usize) << 2), lenL + lenR);
    store<i32>(g_mergeLeftPtr + ((newId as usize) << 2), left);
    store<i32>(g_mergeRightPtr + ((newId as usize) << 2), right);
    memory.copy(g_tokPoolPtr + (g_tokPoolUsed as usize), g_tokPoolPtr + (offL as usize), lenL as usize);
    memory.copy(g_tokPoolPtr + ((g_tokPoolUsed + lenL) as usize), g_tokPoolPtr + (offR as usize), lenR as usize);
    g_tokPoolUsed += lenL + lenR;
    g_vocabSize++;
    insertPairRank(left, right, newId);
  }

  return g_vocabSize;
}
