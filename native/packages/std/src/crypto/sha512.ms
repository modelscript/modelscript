// SPDX-License-Identifier: AGPL-3.0-or-later
// SHA-512 (FIPS 180-4) incremental hasher and one-shot helpers (`@modelscript/std/crypto/sha512`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { bytesToLowerHex } from "./sha256";

const SHA512_BLOCK_SIZE: isize = 128;
const SHA512_DIGEST_SIZE: isize = 64;

function rotr64(x: u64, n: u64): u64 {
  return (x >> n) | (x << ((64 as u64) - n));
}

function sha512K(i: i32): u64 {
  switch (i) {
    case 0: return 0x428a2f98d728ae22 as u64;
    case 1: return 0x7137449123ef65cd as u64;
    case 2: return 0xb5c0fbcfec4d3b2f as u64;
    case 3: return 0xe9b5dba58189dbbc as u64;
    case 4: return 0x3956c25bf348b538 as u64;
    case 5: return 0x59f111f1b605d019 as u64;
    case 6: return 0x923f82a4af194f9b as u64;
    case 7: return 0xab1c5ed5da6d8118 as u64;
    case 8: return 0xd807aa98a3030242 as u64;
    case 9: return 0x12835b0145706fbe as u64;
    case 10: return 0x243185be4ee4b28c as u64;
    case 11: return 0x550c7dc3d5ffb4e2 as u64;
    case 12: return 0x72be5d74f27b896f as u64;
    case 13: return 0x80deb1fe3b1696b1 as u64;
    case 14: return 0x9bdc06a725c71235 as u64;
    case 15: return 0xc19bf174cf692694 as u64;
    case 16: return 0xe49b69c19ef14ad2 as u64;
    case 17: return 0xefbe4786384f25e3 as u64;
    case 18: return 0x0fc19dc68b8cd5b5 as u64;
    case 19: return 0x240ca1cc77ac9c65 as u64;
    case 20: return 0x2de92c6f592b0275 as u64;
    case 21: return 0x4a7484aa6ea6e483 as u64;
    case 22: return 0x5cb0a9dcbd41fbd4 as u64;
    case 23: return 0x76f988da831153b5 as u64;
    case 24: return 0x983e5152ee66dfab as u64;
    case 25: return 0xa831c66d2db43210 as u64;
    case 26: return 0xb00327c898fb213f as u64;
    case 27: return 0xbf597fc7beef0ee4 as u64;
    case 28: return 0xc6e00bf33da88fc2 as u64;
    case 29: return 0xd5a79147930aa725 as u64;
    case 30: return 0x06ca6351e003826f as u64;
    case 31: return 0x142929670a0e6e70 as u64;
    case 32: return 0x27b70a8546d22ffc as u64;
    case 33: return 0x2e1b21385c26c926 as u64;
    case 34: return 0x4d2c6dfc5ac42aed as u64;
    case 35: return 0x53380d139d95b3df as u64;
    case 36: return 0x650a73548baf63de as u64;
    case 37: return 0x766a0abb3c77b2a8 as u64;
    case 38: return 0x81c2c92e47edaee6 as u64;
    case 39: return 0x92722c851482353b as u64;
    case 40: return 0xa2bfe8a14cf10364 as u64;
    case 41: return 0xa81a664bbc423001 as u64;
    case 42: return 0xc24b8b70d0f89791 as u64;
    case 43: return 0xc76c51a30654be30 as u64;
    case 44: return 0xd192e819d6ef5218 as u64;
    case 45: return 0xd69906245565a910 as u64;
    case 46: return 0xf40e35855771202a as u64;
    case 47: return 0x106aa07032bbd1b8 as u64;
    case 48: return 0x19a4c116b8d2d0c8 as u64;
    case 49: return 0x1e376c085141ab53 as u64;
    case 50: return 0x2748774cdf8eeb99 as u64;
    case 51: return 0x34b0bcb5e19b48a8 as u64;
    case 52: return 0x391c0cb3c5c95a63 as u64;
    case 53: return 0x4ed8aa4ae3418acb as u64;
    case 54: return 0x5b9cca4f7763e373 as u64;
    case 55: return 0x682e6ff3d6b2b8a3 as u64;
    case 56: return 0x748f82ee5defb2fc as u64;
    case 57: return 0x78a5636f43172f60 as u64;
    case 58: return 0x84c87814a1f0ab72 as u64;
    case 59: return 0x8cc702081a6439ec as u64;
    case 60: return 0x90befffa23631e28 as u64;
    case 61: return 0xa4506cebde82bde9 as u64;
    case 62: return 0xbef9a3f7b2c67915 as u64;
    case 63: return 0xc67178f2e372532b as u64;
    case 64: return 0xca273eceea26619c as u64;
    case 65: return 0xd186b8c721c0c207 as u64;
    case 66: return 0xeada7dd6cde0eb1e as u64;
    case 67: return 0xf57d4f7fee6ed178 as u64;
    case 68: return 0x06f067aa72176fba as u64;
    case 69: return 0x0a637dc5a2c898a6 as u64;
    case 70: return 0x113f9804bef90dae as u64;
    case 71: return 0x1b710b35131c471b as u64;
    case 72: return 0x28db77f523047d84 as u64;
    case 73: return 0x32caab7b40c72493 as u64;
    case 74: return 0x3c9ebe0a15c9bebc as u64;
    case 75: return 0x431d67c49c100d4c as u64;
    case 76: return 0x4cc5d4becb3e42b6 as u64;
    case 77: return 0x597f299cfc657e2a as u64;
    case 78: return 0x5fcb6fab3ad6faec as u64;
    default: return 0x6c44198c4a475817 as u64;
  }
}

function loadBe64(p: u8*, offset: isize): u64 {
  unsafe {
    return ((p[offset] as u64) << (56 as u64))
      | ((p[offset + 1] as u64) << (48 as u64))
      | ((p[offset + 2] as u64) << (40 as u64))
      | ((p[offset + 3] as u64) << (32 as u64))
      | ((p[offset + 4] as u64) << (24 as u64))
      | ((p[offset + 5] as u64) << (16 as u64))
      | ((p[offset + 6] as u64) << (8 as u64))
      | (p[offset + 7] as u64);
  }
}

function storeBe64(p: u8*, offset: isize, v: u64): void {
  unsafe {
    p[offset] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
    p[offset + 1] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[offset + 2] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[offset + 3] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[offset + 4] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[offset + 5] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[offset + 6] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[offset + 7] = (v & (0xff as u64)) as u8;
  }
}

function compressBlock512(state: u64*, block: u8*, w: u64*): void {
  unsafe {
    for (let i = 0; i < 16; i += 1) {
      w[i] = loadBe64(block, (i * 8) as isize);
    }
    for (let i = 16; i < 80; i += 1) {
      let w15 = w[i - 15];
      let w2 = w[i - 2];
      let s0 = rotr64(w15, 1 as u64) ^ rotr64(w15, 8 as u64) ^ (w15 >> (7 as u64));
      let s1 = rotr64(w2, 19 as u64) ^ rotr64(w2, 61 as u64) ^ (w2 >> (6 as u64));
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let i = 0; i < 80; i += 1) {
      let bigS1 = rotr64(e, 14 as u64) ^ rotr64(e, 18 as u64) ^ rotr64(e, 41 as u64);
      let ch = (e & f) ^ ((~e) & g);
      let temp1 = h + bigS1 + ch + sha512K(i) + w[i];
      let bigS0 = rotr64(a, 28 as u64) ^ rotr64(a, 34 as u64) ^ rotr64(a, 39 as u64);
      let maj = (a & b) ^ (a & c) ^ (b & c);
      let temp2 = bigS0 + maj;

      h = g;
      g = f;
      f = e;
      e = d + temp1;
      d = c;
      c = b;
      b = a;
      a = temp1 + temp2;
    }

    state[0] = state[0] + a;
    state[1] = state[1] + b;
    state[2] = state[2] + c;
    state[3] = state[3] + d;
    state[4] = state[4] + e;
    state[5] = state[5] + f;
    state[6] = state[6] + g;
    state[7] = state[7] + h;
  }
}

export class Sha512 {
  private state: u64*;
  private buf: u8*;
  private work: u64*;
  private bufLen: isize;
  private totalLo: u64;
  private totalHi: u64;

  constructor() {
    unsafe {
      this.state = alloc(8 * 8) as u64*;
      this.buf = alloc(SHA512_BLOCK_SIZE as usize) as u8*;
      this.work = alloc(80 * 8) as u64*;
    }
    this.bufLen = 0;
    this.totalLo = 0 as u64;
    this.totalHi = 0 as u64;
    this.reset();
  }

  reset(): void {
    unsafe {
      this.state[0] = 0x6a09e667f3bcc908 as u64;
      this.state[1] = 0xbb67ae8584caa73b as u64;
      this.state[2] = 0x3c6ef372fe94f82b as u64;
      this.state[3] = 0xa54ff53a5f1d36f1 as u64;
      this.state[4] = 0x510e527fade682d1 as u64;
      this.state[5] = 0x9b05688c2b3e6c1f as u64;
      this.state[6] = 0x1f83d9abfb41bd6b as u64;
      this.state[7] = 0x5be0cd19137e2179 as u64;
    }
    this.bufLen = 0;
    this.totalLo = 0 as u64;
    this.totalHi = 0 as u64;
  }

  update(data: u8*, len: isize): void {
    if (len <= 0 || (data as usize) == 0) return;
    let offset: isize = 0;
    let add = len as u64;
    let nextLo = this.totalLo + add;
    if (nextLo < this.totalLo) {
      this.totalHi = this.totalHi + (1 as u64);
    }
    this.totalLo = nextLo;

    if (this.bufLen > 0) {
      let space = SHA512_BLOCK_SIZE - this.bufLen;
      let take = len if len < space else space;
      copyBytes((this.buf as usize) + (this.bufLen as usize), data as usize, take as usize);
      this.bufLen += take;
      offset += take;
      if (this.bufLen == SHA512_BLOCK_SIZE) {
        compressBlock512(this.state, this.buf, this.work);
        this.bufLen = 0;
      }
    }

    while (offset + SHA512_BLOCK_SIZE <= len) {
      unsafe {
        compressBlock512(this.state, ((data as usize) + (offset as usize)) as u8*, this.work);
      }
      offset += SHA512_BLOCK_SIZE;
    }

    let rem = len - offset;
    if (rem > 0) {
      copyBytes(this.buf as usize, (data as usize) + (offset as usize), rem as usize);
      this.bufLen = rem;
    }
  }

  updateView(sv: String): void {
    this.update(sv.data, sv.len);
  }

  finish(out64: u8*): void {
    let savedState: u64* = 0 as u64*;
    let padBuf: u8* = 0 as u8*;
    unsafe {
      savedState = alloc(8 * 8) as u64*;
      padBuf = alloc(SHA512_BLOCK_SIZE as usize) as u8*;
    }
    copyBytes(savedState as usize, this.state as usize, 8 * 8);
    zeroBytes(padBuf as usize, SHA512_BLOCK_SIZE as usize);
    if (this.bufLen > 0) {
      copyBytes(padBuf as usize, this.buf as usize, this.bufLen as usize);
    }

    let idx = this.bufLen;
    unsafe {
      padBuf[idx] = 0x80u8;
    }
    idx += 1;

    if (idx > 112) {
      compressBlock512(savedState, padBuf, this.work);
      zeroBytes(padBuf as usize, SHA512_BLOCK_SIZE as usize);
    }

    let bitLo = this.totalLo << (3 as u64);
    let bitHi = (this.totalHi << (3 as u64)) | (this.totalLo >> (61 as u64));
    storeBe64(padBuf, 112, bitHi);
    storeBe64(padBuf, 120, bitLo);
    compressBlock512(savedState, padBuf, this.work);

    unsafe {
      for (let i = 0; i < 8; i += 1) {
        storeBe64(out64, (i * 8) as isize, savedState[i]);
      }
    }
  }
}

export function sha512(data: u8*, len: isize, out64: u8*): void {
  let hasher = new Sha512();
  hasher.update(data, len);
  hasher.finish(out64);
}

export function sha512Hex(sv: String): String {
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(SHA512_DIGEST_SIZE as usize) as u8*;
  }
  sha512(sv.data, sv.len, digest);
  return bytesToLowerHex(digest, SHA512_DIGEST_SIZE);
}
