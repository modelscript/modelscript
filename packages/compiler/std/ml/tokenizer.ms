// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight Vocabulary & Greedy Longest-Match / BPE-Style Tokenizer for LLM Inference.

import { stdAlloc } from "../alloc/arena";

export struct VocabTable {
  cap: i32;
  count: i32;
  offsets: ptr<i32>;
  lengths: ptr<i32>;
  strArena: ptr<u8>;
  strLen: i32;
  strCap: i32;
}

export function vocabNew(maxTokens: i32, arenaBytes: i32): usize {
  let c: i32 = maxTokens if maxTokens > 0 else 256;
  let sc: i32 = arenaBytes if arenaBytes > 0 else 4096;
  let vp: usize = stdAlloc(sizeof(VocabTable));
  let v: VocabTable = (vp as VocabTable);
  v.cap = c;
  v.count = 0;
  v.offsets = stdAlloc(c * 4) as ptr<i32>;
  v.lengths = stdAlloc(c * 4) as ptr<i32>;
  v.strArena = stdAlloc(sc) as ptr<u8>;
  v.strLen = 0;
  v.strCap = sc;
  return vp;
}

export function vocabAddPiece(vp: usize, piece: ptr<u8>, len: i32): i32 {
  if (vp == 0) return -1;
  let v: VocabTable = (vp as VocabTable);
  if (v.count >= v.cap || v.strLen + len > v.strCap) return -1;
  let id: i32 = v.count;
  v.offsets[id] = v.strLen;
  v.lengths[id] = len;
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>((v.strArena as usize) + ((v.strLen + i) as usize), load<u8>((piece as usize) + (i as usize)));
  }
  v.strLen += len;
  v.count += 1;
  return id;
}

// Greedy longest-match encoding into `outIds[0..maxOut-1]`; falls back to byte value if unmatched.
export function vocabEncodeGreedy(
  vp: usize,
  text: ptr<u8>,
  textLen: i32,
  outIds: ptr<i32>,
  maxOut: i32
): i32 {
  if (vp == 0) return 0;
  let v: VocabTable = (vp as VocabTable);
  let pos: i32 = 0;
  let outCount: i32 = 0;
  while (pos < textLen && outCount < maxOut) {
    let bestId: i32 = -1;
    let bestLen: i32 = 0;
    for (let id: i32 = 0; id < v.count; id += 1) {
      let plen: i32 = v.lengths[id];
      if (plen <= bestLen || pos + plen > textLen) continue;
      let poff: i32 = v.offsets[id];
      let eq: bool = true;
      for (let k: i32 = 0; k < plen; k += 1) {
        if (load<u8>((v.strArena as usize) + ((poff + k) as usize)) != load<u8>((text as usize) + ((pos + k) as usize))) {
          eq = false;
          break;
        }
      }
      if (eq) {
        bestId = id;
        bestLen = plen;
      }
    }
    if (bestId >= 0) {
      outIds[outCount] = bestId;
      pos += bestLen;
    } else {
      outIds[outCount] = load<u8>((text as usize) + (pos as usize)) as i32;
      pos += 1;
    }
    outCount += 1;
  }
  return outCount;
}

export function vocabDecode(
  vp: usize,
  ids: ptr<i32>,
  numIds: i32,
  outText: ptr<u8>,
  maxBytes: i32
): i32 {
  if (vp == 0) return 0;
  let v: VocabTable = (vp as VocabTable);
  let written: i32 = 0;
  for (let i: i32 = 0; i < numIds; i += 1) {
    let id: i32 = ids[i];
    if (id < 0 || id >= v.count) continue;
    let plen: i32 = v.lengths[id];
    let poff: i32 = v.offsets[id];
    for (let k: i32 = 0; k < plen && written < maxBytes; k += 1) {
      store<u8>((outText as usize) + (written as usize), load<u8>((v.strArena as usize) + ((poff + k) as usize)));
      written += 1;
    }
  }
  return written;
}
