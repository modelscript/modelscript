// SPDX-License-Identifier: AGPL-3.0-or-later
// BLAKE3 cryptographic hash function (`@modelscript/std/crypto/blake3`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { loadLe32, storeLe32 } from "./chacha20";
import { bytesToLowerHex } from "./sha256";

export const BLAKE3_BLOCK_LEN: isize = 64;
export const BLAKE3_CHUNK_LEN: isize = 1024;
export const BLAKE3_OUT_LEN: isize = 32;

const FLAG_CHUNK_START: u32 = 1 as u32;
const FLAG_CHUNK_END: u32 = 2 as u32;
const FLAG_PARENT: u32 = 4 as u32;
const FLAG_ROOT: u32 = 8 as u32;
const MAX_CV_STACK: isize = 54;

function rotr32(x: u32, n: u32): u32 {
  return (x >> n) | (x << ((32 as u32) - n));
}

function ivWord(i: i32): u32 {
  switch (i) {
    case 0: return 0x6A09E667 as u32;
    case 1: return 0xBB67AE85 as u32;
    case 2: return 0x3C6EF372 as u32;
    case 3: return 0xA54FF53A as u32;
    case 4: return 0x510E527F as u32;
    case 5: return 0x9B05688C as u32;
    case 6: return 0x1F83D9AB as u32;
    default: return 0x5BE0CD19 as u32;
  }
}

function msgPerm(i: i32): i32 {
  switch (i) {
    case 0: return 2;
    case 1: return 6;
    case 2: return 3;
    case 3: return 10;
    case 4: return 7;
    case 5: return 0;
    case 6: return 4;
    case 7: return 13;
    case 8: return 1;
    case 9: return 11;
    case 10: return 12;
    case 11: return 5;
    case 12: return 9;
    case 13: return 14;
    case 14: return 15;
    default: return 8;
  }
}

function gMix(state: u32*, a: i32, b: i32, c: i32, d: i32, mx: u32, my: u32): void {
  unsafe {
    state[a] = state[a] + state[b] + mx;
    state[d] = rotr32(state[d] ^ state[a], 16 as u32);
    state[c] = state[c] + state[d];
    state[b] = rotr32(state[b] ^ state[c], 12 as u32);
    state[a] = state[a] + state[b] + my;
    state[d] = rotr32(state[d] ^ state[a], 8 as u32);
    state[c] = state[c] + state[d];
    state[b] = rotr32(state[b] ^ state[c], 7 as u32);
  }
}

function blake3Round(state: u32*, m: u32*): void {
  unsafe {
    // Columns
    gMix(state, 0, 4, 8, 12, m[0], m[1]);
    gMix(state, 1, 5, 9, 13, m[2], m[3]);
    gMix(state, 2, 6, 10, 14, m[4], m[5]);
    gMix(state, 3, 7, 11, 15, m[6], m[7]);
    // Diagonals
    gMix(state, 0, 5, 10, 15, m[8], m[9]);
    gMix(state, 1, 6, 11, 12, m[10], m[11]);
    gMix(state, 2, 7, 8, 13, m[12], m[13]);
    gMix(state, 3, 4, 9, 14, m[14], m[15]);
  }
}

function blake3Compress(
  cv: u32*,
  block: u8*,
  blockLen: u32,
  counter: u64,
  flags: u32,
  outWords: u32*
): void {
  unsafe {
    let m = alloc(16 * 4) as u32*;
    let tmp = alloc(16 * 4) as u32*;
    for (let i: i32 = 0; i < 16; i += 1) {
      m[i] = loadLe32(block, (i * 4) as isize);
    }

    let s = alloc(16 * 4) as u32*;
    for (let i: i32 = 0; i < 8; i += 1) {
      s[i] = cv[i];
    }
    s[8] = ivWord(0);
    s[9] = ivWord(1);
    s[10] = ivWord(2);
    s[11] = ivWord(3);
    s[12] = (counter & (0xffffffff as u64)) as u32;
    s[13] = ((counter >> (32 as u64)) & (0xffffffff as u64)) as u32;
    s[14] = blockLen;
    s[15] = flags;

    for (let r: i32 = 0; r < 7; r += 1) {
      blake3Round(s, m);
      if (r < 6) {
        for (let i: i32 = 0; i < 16; i += 1) {
          tmp[i] = m[msgPerm(i)];
        }
        for (let i: i32 = 0; i < 16; i += 1) {
          m[i] = tmp[i];
        }
      }
    }

    for (let i: i32 = 0; i < 8; i += 1) {
      outWords[i] = s[i] ^ s[i + 8];
    }
  }
}

function parentCv(leftCv: u32*, rightCv: u32*, flags: u32, outWords: u32*): void {
  unsafe {
    let block = alloc(64) as u8*;
    let iv = alloc(8 * 4) as u32*;
    for (let i: i32 = 0; i < 8; i += 1) {
      iv[i] = ivWord(i);
      storeLe32(block, (i * 4) as isize, leftCv[i]);
      storeLe32(block, ((i + 8) * 4) as isize, rightCv[i]);
    }
    blake3Compress(iv, block, 64 as u32, 0 as u64, FLAG_PARENT | flags, outWords);
  }
}

// Streaming BLAKE3 cryptographic hasher (32-byte digest).
export class Blake3 {
  private cv: u32*;
  private chunkCounter: u64;
  private buf: u8*;
  private bufLen: isize;
  private blocksCompressed: u32;
  private cvStack: u32*;
  private cvStackLen: isize;
  private work: u32*;
  private padBuf: u8*;

  constructor() {
    unsafe {
      this.cv = alloc(8 * 4) as u32*;
      this.buf = alloc(BLAKE3_BLOCK_LEN as usize) as u8*;
      this.cvStack = alloc((MAX_CV_STACK * 8 * 4) as usize) as u32*;
      this.work = alloc(8 * 4) as u32*;
      this.padBuf = alloc(BLAKE3_BLOCK_LEN as usize) as u8*;
    }
    this.chunkCounter = 0 as u64;
    this.bufLen = 0;
    this.blocksCompressed = 0 as u32;
    this.cvStackLen = 0;
    this.reset();
  }

  reset(): void {
    unsafe {
      for (let i: i32 = 0; i < 8; i += 1) {
        this.cv[i] = ivWord(i);
      }
    }
    this.chunkCounter = 0 as u64;
    this.bufLen = 0;
    this.blocksCompressed = 0 as u32;
    this.cvStackLen = 0;
    zeroBytes(this.buf as usize, BLAKE3_BLOCK_LEN as usize);
  }

  private startFlag(): u32 {
    return FLAG_CHUNK_START if this.blocksCompressed == (0 as u32) else (0 as u32);
  }

  private chunkLen(): isize {
    return ((this.blocksCompressed as isize) * BLAKE3_BLOCK_LEN) + this.bufLen;
  }

  private pushCv(newCv: u32*, totalChunks: u64): void {
    unsafe {
      let cur = alloc(8 * 4) as u32*;
      for (let i: i32 = 0; i < 8; i += 1) {
        cur[i] = newCv[i];
      }
      let t = totalChunks;
      while ((t & (1 as u64)) == (0 as u64)) {
        this.cvStackLen -= 1;
        let left = ((this.cvStack as usize) + ((this.cvStackLen * 8 * 4) as usize)) as u32*;
        let next = alloc(8 * 4) as u32*;
        parentCv(left, cur, 0 as u32, next);
        cur = next;
        t = t >> (1 as u64);
      }
      let dst = ((this.cvStack as usize) + ((this.cvStackLen * 8 * 4) as usize)) as u32*;
      for (let i: i32 = 0; i < 8; i += 1) {
        dst[i] = cur[i];
      }
    }
    this.cvStackLen += 1;
  }

  private finalizeCurrentChunkToCv(outCv: u32*): void {
    zeroBytes(this.padBuf as usize, BLAKE3_BLOCK_LEN as usize);
    if (this.bufLen > 0) {
      copyBytes(this.padBuf as usize, this.buf as usize, this.bufLen as usize);
    }
    let flags = this.startFlag() | FLAG_CHUNK_END;
    blake3Compress(this.cv, this.padBuf, this.bufLen as u32, this.chunkCounter, flags, outCv);
  }

  update(data: u8*, len: isize): void {
    if ((data as usize) == 0 || len <= 0) return;
    let off: isize = 0;
    while (off < len) {
      if (this.chunkLen() == BLAKE3_CHUNK_LEN) {
        let chunkCv: u32* = 0 as u32*;
        unsafe {
          chunkCv = alloc(8 * 4) as u32*;
        }
        this.finalizeCurrentChunkToCv(chunkCv);
        let totalChunks = this.chunkCounter + (1 as u64);
        this.pushCv(chunkCv, totalChunks);
        this.chunkCounter = totalChunks;
        unsafe {
          for (let i: i32 = 0; i < 8; i += 1) {
            this.cv[i] = ivWord(i);
          }
        }
        this.bufLen = 0;
        this.blocksCompressed = 0 as u32;
        zeroBytes(this.buf as usize, BLAKE3_BLOCK_LEN as usize);
      }

      if (this.bufLen == BLAKE3_BLOCK_LEN) {
        blake3Compress(this.cv, this.buf, BLAKE3_BLOCK_LEN as u32, this.chunkCounter, this.startFlag(), this.work);
        unsafe {
          for (let i: i32 = 0; i < 8; i += 1) {
            this.cv[i] = this.work[i];
          }
        }
        this.blocksCompressed = this.blocksCompressed + (1 as u32);
        this.bufLen = 0;
      }

      let space = BLAKE3_BLOCK_LEN - this.bufLen;
      let rem = len - off;
      let take = rem if rem < space else space;
      copyBytes((this.buf as usize) + (this.bufLen as usize), (data as usize) + (off as usize), take as usize);
      this.bufLen += take;
      off += take;
    }
  }

  updateView(v: String): void {
    this.update(v.data, v.len);
  }

  // Writes the 32-byte digest into `out32` without mutating hasher state (idempotent).
  finish(out32: u8*): void {
    if ((out32 as usize) == 0) return;
    zeroBytes(this.padBuf as usize, BLAKE3_BLOCK_LEN as usize);
    if (this.bufLen > 0) {
      copyBytes(this.padBuf as usize, this.buf as usize, this.bufLen as usize);
    }

    let flags = this.startFlag() | FLAG_CHUNK_END;
    unsafe {
      let outWords = alloc(8 * 4) as u32*;

      if (this.cvStackLen == 0) {
        blake3Compress(this.cv, this.padBuf, this.bufLen as u32, this.chunkCounter, flags | FLAG_ROOT, outWords);
      } else {
        let cur = alloc(8 * 4) as u32*;
        blake3Compress(this.cv, this.padBuf, this.bufLen as u32, this.chunkCounter, flags, cur);
        let idx = this.cvStackLen;
        while (idx > 0) {
          idx -= 1;
          let left = ((this.cvStack as usize) + ((idx * 8 * 4) as usize)) as u32*;
          let rootFlag: u32 = FLAG_ROOT if idx == 0 else (0 as u32);
          let next = alloc(8 * 4) as u32*;
          parentCv(left, cur, rootFlag, next);
          cur = next;
        }
        for (let i: i32 = 0; i < 8; i += 1) {
          outWords[i] = cur[i];
        }
      }

      for (let i: i32 = 0; i < 8; i += 1) {
        storeLe32(out32, (i * 4) as isize, outWords[i]);
      }
    }
  }
}

export function blake3(data: u8*, len: isize, out32: u8*): void {
  let h = new Blake3();
  h.update(data, len);
  h.finish(out32);
}

export function blake3Hex(v: String): String {
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(BLAKE3_OUT_LEN as usize) as u8*;
  }
  blake3(v.data, v.len, digest);
  return bytesToLowerHex(digest, BLAKE3_OUT_LEN);
}
