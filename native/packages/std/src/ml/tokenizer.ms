// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight Vocabulary & Greedy Longest-Match / BPE-Style Tokenizer for LLM Inference.
// Reuses `alloc` from `@modelscript/std/mem/arena`.

import { alloc } from "../mem/arena";

export class VocabTable {
  cap: i32;
  count: i32;
  offsets: i32*;
  lengths: i32*;
  strArena: u8*;
  strLen: i32;
  strCap: i32;
}

export function vocabNew(maxTokens: i32, arenaBytes: i32): VocabTable {
  let c: i32 = maxTokens if maxTokens > 0 else 256;
  let sc: i32 = arenaBytes if arenaBytes > 0 else 4096;
  let v = new VocabTable();
  v.cap = c;
  v.count = 0;
  v.strLen = 0;
  v.strCap = sc;
  unsafe {
    v.offsets = alloc((c as usize) * 4) as i32*;
    v.lengths = alloc((c as usize) * 4) as i32*;
    v.strArena = alloc(sc as usize) as u8*;
  }
  return v;
}

export function vocabAddPiece(v: VocabTable, piece: u8*, len: i32): i32 {
  unsafe {
    if ((v as usize) == 0) return -1;
    if (len < 0 || v.count >= v.cap || v.strLen + len > v.strCap) return -1;
    let id: i32 = v.count;
    v.offsets[id] = v.strLen;
    v.lengths[id] = len;
    for (let i: i32 = 0; i < len; i += 1) {
      v.strArena[v.strLen + i] = piece[i];
    }
    v.strLen += len;
    v.count += 1;
    return id;
  }
}

// Greedy longest-match encoding into `outIds[0..maxOut-1]`; falls back to byte value if unmatched.
export function vocabEncodeGreedy(
  v: VocabTable,
  text: u8*,
  textLen: i32,
  outIds: i32*,
  maxOut: i32
): i32 {
  unsafe {
    if ((v as usize) == 0) return 0;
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
          if (v.strArena[poff + k] != text[pos + k]) {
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
        outIds[outCount] = text[pos] as i32;
        pos += 1;
      }
      outCount += 1;
    }
    return outCount;
  }
}

export function vocabDecode(
  v: VocabTable,
  ids: i32*,
  numIds: i32,
  outText: u8*,
  maxBytes: i32
): i32 {
  unsafe {
    if ((v as usize) == 0) return 0;
    let written: i32 = 0;
    for (let i: i32 = 0; i < numIds; i += 1) {
      let id: i32 = ids[i];
      if (id < 0 || id >= v.count) continue;
      let plen: i32 = v.lengths[id];
      let poff: i32 = v.offsets[id];
      for (let k: i32 = 0; k < plen && written < maxBytes; k += 1) {
        outText[written] = v.strArena[poff + k];
        written += 1;
      }
    }
    return written;
  }
}
