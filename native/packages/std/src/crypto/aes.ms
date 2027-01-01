// SPDX-License-Identifier: AGPL-3.0-or-later
// FIPS 197 AES-128 / AES-256 block cipher and NIST SP 800-38D AES-256-GCM AEAD (`@modelscript/std/crypto/aes`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { constantTimeEqual, memZeroize } from "./subtle";

export const AES_BLOCK_SIZE: isize = 16;
export const AES128_KEY_SIZE: isize = 16;
export const AES256_KEY_SIZE: isize = 32;
export const AES_GCM_NONCE_SIZE: isize = 12;
export const AES_GCM_TAG_SIZE: isize = 16;

// 16-lane bitsliced AES S-box / InvS-box over GF(2^8) mod x^8 + x^4 + x^3 + x + 1 (0x11b).
// Eliminates secret-indexed 256-byte lookup tables (zero cache-timing side channels, zero S-box heap state).
const BS_LANE_MASK: u32 = 0xffffu32;

function bsPtrAdd(p: u32*, off: isize): u32* {
  unsafe {
    return ((p as usize) + ((off as usize) * 4)) as u32*;
  }
}

function bsPack16(s: u8*, planes: u32*): void {
  unsafe {
    for (let k: isize = 0; k < 8; k += 1) {
      let acc: u32 = 0u32;
      for (let i: isize = 0; i < 16; i += 1) {
        let bit = ((s[i] as u32) >> (k as u32)) & 1u32;
        acc = acc | (bit << (i as u32));
      }
      planes[k] = acc;
    }
  }
}

function bsUnpack16(planes: u32*, s: u8*): void {
  unsafe {
    for (let i: isize = 0; i < 16; i += 1) {
      let shift = i as u32;
      let b0 = (planes[0] >> shift) & 1u32;
      let b1 = (planes[1] >> shift) & 1u32;
      let b2 = (planes[2] >> shift) & 1u32;
      let b3 = (planes[3] >> shift) & 1u32;
      let b4 = (planes[4] >> shift) & 1u32;
      let b5 = (planes[5] >> shift) & 1u32;
      let b6 = (planes[6] >> shift) & 1u32;
      let b7 = (planes[7] >> shift) & 1u32;
      s[i] = (b0 | (b1 << 1u32) | (b2 << 2u32) | (b3 << 3u32) | (b4 << 4u32) | (b5 << 5u32) | (b6 << 6u32) | (b7 << 7u32)) as u8;
    }
  }
}

// Linear GF(2^8) squaring mod 0x11b (basis squares: 01, 04, 10, 40, 1b, 6c, ab, 9a).
function bsGfSq(a: u32*, out: u32*): void {
  unsafe {
    let a0 = a[0]; let a1 = a[1]; let a2 = a[2]; let a3 = a[3];
    let a4 = a[4]; let a5 = a[5]; let a6 = a[6]; let a7 = a[7];
    out[0] = a0 ^ a4 ^ a6;
    out[1] = a4 ^ a6 ^ a7;
    out[2] = a1 ^ a5;
    out[3] = a4 ^ a5 ^ a6 ^ a7;
    out[4] = a2 ^ a4 ^ a7;
    out[5] = a5 ^ a6;
    out[6] = a3 ^ a5;
    out[7] = a6 ^ a7;
  }
}

// Branchless bitsliced GF(2^8) multiply mod 0x11b (`t` is an 8-word scratch slice).
function bsGfMul(a: u32*, b: u32*, out: u32*, t: u32*): void {
  unsafe {
    for (let i: isize = 0; i < 8; i += 1) {
      t[i] = a[i];
      out[i] = 0u32;
    }
    for (let k: isize = 0; k < 8; k += 1) {
      let bk = b[k];
      for (let i: isize = 0; i < 8; i += 1) {
        out[i] = out[i] ^ (t[i] & bk);
      }
      let t7 = t[7];
      t[7] = t[6];
      t[6] = t[5];
      t[5] = t[4];
      t[4] = t[3] ^ t7;
      t[3] = t[2] ^ t7;
      t[2] = t[1];
      t[1] = t[0] ^ t7;
      t[0] = t7;
    }
  }
}

// Constant-time multiplicative inverse in GF(2^8): x^254 (0 -> 0).
// `work` must hold 40 u32 words (5 x 8-plane scratch slots).
function bsGfInv(x: u32*, out: u32*, work: u32*): void {
  let s0 = work;               // holds x2
  let s1 = bsPtrAdd(work, 8);  // x3 -> x15 -> x60 -> x240
  let s2 = bsPtrAdd(work, 16); // x6 -> x30 -> x120 -> x252
  let s3 = bsPtrAdd(work, 24); // holds x12
  let tmp = bsPtrAdd(work, 32);
  bsGfSq(x, s0);                 // x2
  bsGfMul(s0, x, s1, tmp);       // x3
  bsGfSq(s1, s2);                // x6
  bsGfSq(s2, s3);                // x12
  bsGfMul(s3, s1, out, tmp);     // x15 (no aliasing)
  bsGfSq(out, s2);               // x30
  bsGfSq(s2, s1);                // x60
  bsGfSq(s1, s2);                // x120
  bsGfSq(s2, s1);                // x240
  bsGfMul(s1, s3, s2, tmp);      // x252 (no aliasing)
  bsGfMul(s2, s0, out, tmp);     // x254 (no aliasing)
}

// AES forward affine transform: y_i = x_i ^ x_{(i+4)%8} ^ x_{(i+5)%8} ^ x_{(i+6)%8} ^ x_{(i+7)%8} ^ c_i (c = 0x63).
function bsAffine(x: u32*, out: u32*): void {
  unsafe {
    let x0 = x[0]; let x1 = x[1]; let x2 = x[2]; let x3 = x[3];
    let x4 = x[4]; let x5 = x[5]; let x6 = x[6]; let x7 = x[7];
    out[0] = (x0 ^ x4 ^ x5 ^ x6 ^ x7 ^ BS_LANE_MASK);
    out[1] = (x1 ^ x5 ^ x6 ^ x7 ^ x0 ^ BS_LANE_MASK);
    out[2] = (x2 ^ x6 ^ x7 ^ x0 ^ x1);
    out[3] = (x3 ^ x7 ^ x0 ^ x1 ^ x2);
    out[4] = (x4 ^ x0 ^ x1 ^ x2 ^ x3);
    out[5] = (x5 ^ x1 ^ x2 ^ x3 ^ x4 ^ BS_LANE_MASK);
    out[6] = (x6 ^ x2 ^ x3 ^ x4 ^ x5 ^ BS_LANE_MASK);
    out[7] = (x7 ^ x3 ^ x4 ^ x5 ^ x6);
  }
}

// AES inverse affine transform: y_i = x_{(i+2)%8} ^ x_{(i+5)%8} ^ x_{(i+7)%8} ^ d_i (d = 0x05).
function bsInvAffine(x: u32*, out: u32*): void {
  unsafe {
    let x0 = x[0]; let x1 = x[1]; let x2 = x[2]; let x3 = x[3];
    let x4 = x[4]; let x5 = x[5]; let x6 = x[6]; let x7 = x[7];
    out[0] = (x2 ^ x5 ^ x7 ^ BS_LANE_MASK);
    out[1] = (x3 ^ x6 ^ x0);
    out[2] = (x4 ^ x7 ^ x1 ^ BS_LANE_MASK);
    out[3] = (x5 ^ x0 ^ x2);
    out[4] = (x6 ^ x1 ^ x3);
    out[5] = (x7 ^ x2 ^ x4);
    out[6] = (x0 ^ x3 ^ x5);
    out[7] = (x1 ^ x4 ^ x6);
  }
}

// `bsWork` must hold 56 u32 words (in[8], out[8], invWork[40]).
function ctSubBytes16(s: u8*, bsWork: u32*): void {
  let inP = bsWork;
  let outP = bsPtrAdd(bsWork, 8);
  let invWork = bsPtrAdd(bsWork, 16);
  bsPack16(s, inP);
  bsGfInv(inP, outP, invWork);
  bsAffine(outP, inP);
  bsUnpack16(inP, s);
}

// `bsWork` must hold 56 u32 words (in[8], out[8], invWork[40]).
function ctInvSubBytes16(s: u8*, bsWork: u32*): void {
  let inP = bsWork;
  let outP = bsPtrAdd(bsWork, 8);
  let invWork = bsPtrAdd(bsWork, 16);
  bsPack16(s, inP);
  bsInvAffine(inP, outP);
  bsGfInv(outP, inP, invWork);
  bsUnpack16(inP, s);
}

function ctSubWord(w: u32, blockBuf: u8*, bsWork: u32*): u32 {
  zeroBytes(blockBuf as usize, 16);
  storeBe32(blockBuf, 0, w);
  ctSubBytes16(blockBuf, bsWork);
  return loadBe32(blockBuf, 0);
}

function xtime(a: u8): u8 {
  let v = a as u32;
  let hi = (0 as u32) - ((v >> (7 as u32)) & (1 as u32));
  return (((v << (1 as u32)) ^ ((0x1b as u32) & hi)) & (0xff as u32)) as u8;
}

function loadBe32(p: u8*, off: isize): u32 {
  unsafe {
    return ((p[off] as u32) << (24 as u32))
      | ((p[off + 1] as u32) << (16 as u32))
      | ((p[off + 2] as u32) << (8 as u32))
      | (p[off + 3] as u32);
  }
}

function storeBe32(p: u8*, off: isize, v: u32): void {
  unsafe {
    p[off] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
    p[off + 1] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
    p[off + 2] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
    p[off + 3] = (v & (0xff as u32)) as u8;
  }
}

function loadBe64(p: u8*, off: isize): u64 {
  unsafe {
    return ((p[off] as u64) << (56 as u64))
      | ((p[off + 1] as u64) << (48 as u64))
      | ((p[off + 2] as u64) << (40 as u64))
      | ((p[off + 3] as u64) << (32 as u64))
      | ((p[off + 4] as u64) << (24 as u64))
      | ((p[off + 5] as u64) << (16 as u64))
      | ((p[off + 6] as u64) << (8 as u64))
      | (p[off + 7] as u64);
  }
}

function storeBe64(p: u8*, off: isize, v: u64): void {
  unsafe {
    p[off] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
    p[off + 1] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[off + 2] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[off + 3] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[off + 4] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[off + 5] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[off + 6] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[off + 7] = (v & (0xff as u64)) as u8;
  }
}

function rotWord(w: u32): u32 {
  return (w << (8 as u32)) | (w >> (24 as u32));
}

function gfMul0e(a: u8): u8 {
  let x2 = xtime(a);
  let x4 = xtime(x2);
  let x8 = xtime(x4);
  return x8 ^ x4 ^ x2;
}

function gfMul0d(a: u8): u8 {
  let x2 = xtime(a);
  let x4 = xtime(x2);
  let x8 = xtime(x4);
  return x8 ^ x4 ^ a;
}

function gfMul0b(a: u8): u8 {
  let x2 = xtime(a);
  let x4 = xtime(x2);
  let x8 = xtime(x4);
  return x8 ^ x2 ^ a;
}

function gfMul09(a: u8): u8 {
  let x2 = xtime(a);
  let x4 = xtime(x2);
  let x8 = xtime(x4);
  return x8 ^ a;
}

// Expands an AES-128 (16-byte) or AES-256 (32-byte) key into `rk` (up to 60 u32 words).
// Returns the number of rounds (10 or 14), or 0 on invalid key length.
function expandKey(key: u8*, keyLen: isize, rk: u32*): i32 {
  if (keyLen != 16 && keyLen != 32) return 0;
  let blockBuf: u8* = 0 as u8*;
  let bsWork: u32* = 0 as u32*;
  unsafe {
    blockBuf = alloc(16) as u8*;
    bsWork = alloc(56 * 4) as u32*;
  }
  let nk: i32 = (keyLen / 4) as i32;
  let nr: i32 = nk + 6;
  let totalWords: i32 = 4 * (nr + 1);
  unsafe {
    for (let i: i32 = 0; i < nk; i += 1) {
      rk[i] = loadBe32(key, (i * 4) as isize);
    }
    let rcon: u8 = 1u8;
    for (let i: i32 = nk; i < totalWords; i += 1) {
      let temp = rk[i - 1];
      if ((i % nk) == 0) {
        temp = ctSubWord(rotWord(temp), blockBuf, bsWork) ^ ((rcon as u32) << (24 as u32));
        rcon = xtime(rcon);
      } else if (nk > 6 && (i % nk) == 4) {
        temp = ctSubWord(temp, blockBuf, bsWork);
      }
      rk[i] = rk[i - nk] ^ temp;
    }
  }
  return nr;
}

function addRoundKey(state: u8*, rk: u32*, round: i32): void {
  let base: i32 = round * 4;
  unsafe {
    for (let c: i32 = 0; c < 4; c += 1) {
      let w = rk[base + c];
      let off = (c * 4) as isize;
      state[off] = state[off] ^ (((w >> (24 as u32)) & (0xff as u32)) as u8);
      state[off + 1] = state[off + 1] ^ (((w >> (16 as u32)) & (0xff as u32)) as u8);
      state[off + 2] = state[off + 2] ^ (((w >> (8 as u32)) & (0xff as u32)) as u8);
      state[off + 3] = state[off + 3] ^ ((w & (0xff as u32)) as u8);
    }
  }
}

function encryptBlockExpanded(rk: u32*, nr: i32, in16: u8*, out16: u8*): void {
  let s: u8* = 0 as u8*;
  let bsWork: u32* = 0 as u32*;
  unsafe {
    s = alloc(16) as u8*;
    bsWork = alloc(56 * 4) as u32*;
  }
  copyBytes(s as usize, in16 as usize, 16);

  addRoundKey(s, rk, 0);

  unsafe {
    for (let r: i32 = 1; r <= nr; r += 1) {
      // Constant-time bitsliced SubBytes
      ctSubBytes16(s, bsWork);
      // ShiftRows (column-major layout: index = 4*c + row)
      let t1 = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t1;
      let t2 = s[2]; s[2] = s[10]; s[10] = t2;
      let t6 = s[6]; s[6] = s[14]; s[14] = t6;
      let t15 = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t15;

      // MixColumns (omitted on final round)
      if (r < nr) {
        for (let c: isize = 0; c < 4; c += 1) {
          let o = c * 4;
          let a0 = s[o];
          let a1 = s[o + 1];
          let a2 = s[o + 2];
          let a3 = s[o + 3];
          let x0 = xtime(a0);
          let x1 = xtime(a1);
          let x2 = xtime(a2);
          let x3 = xtime(a3);
          s[o] = x0 ^ (x1 ^ a1) ^ a2 ^ a3;
          s[o + 1] = a0 ^ x1 ^ (x2 ^ a2) ^ a3;
          s[o + 2] = a0 ^ a1 ^ x2 ^ (x3 ^ a3);
          s[o + 3] = (x0 ^ a0) ^ a1 ^ a2 ^ x3;
        }
      }

      addRoundKey(s, rk, r);
    }
  }

  copyBytes(out16 as usize, s as usize, 16);
}

function decryptBlockExpanded(rk: u32*, nr: i32, in16: u8*, out16: u8*): void {
  let s: u8* = 0 as u8*;
  let bsWork: u32* = 0 as u32*;
  unsafe {
    s = alloc(16) as u8*;
    bsWork = alloc(56 * 4) as u32*;
  }
  copyBytes(s as usize, in16 as usize, 16);

  addRoundKey(s, rk, nr);

  unsafe {
    for (let r: i32 = nr - 1; r >= 0; r -= 1) {
      // InvShiftRows
      let t13 = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t13;
      let t2 = s[2]; s[2] = s[10]; s[10] = t2;
      let t6 = s[6]; s[6] = s[14]; s[14] = t6;
      let t3 = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t3;

      // Constant-time bitsliced InvSubBytes
      ctInvSubBytes16(s, bsWork);

      addRoundKey(s, rk, r);

      // InvMixColumns (omitted when r == 0)
      if (r > 0) {
        for (let c: isize = 0; c < 4; c += 1) {
          let o = c * 4;
          let a0 = s[o];
          let a1 = s[o + 1];
          let a2 = s[o + 2];
          let a3 = s[o + 3];
          s[o] = gfMul0e(a0) ^ gfMul0b(a1) ^ gfMul0d(a2) ^ gfMul09(a3);
          s[o + 1] = gfMul09(a0) ^ gfMul0e(a1) ^ gfMul0b(a2) ^ gfMul0d(a3);
          s[o + 2] = gfMul0d(a0) ^ gfMul09(a1) ^ gfMul0e(a2) ^ gfMul0b(a3);
          s[o + 3] = gfMul0b(a0) ^ gfMul0d(a1) ^ gfMul09(a2) ^ gfMul0e(a3);
        }
      }
    }
  }

  copyBytes(out16 as usize, s as usize, 16);
}

// FIPS 197: Encrypts a single 16-byte block under an AES-128 (16B) or AES-256 (32B) key.
export function aesEncryptBlock(key: u8*, keyLen: isize, in16: u8*, out16: u8*): void {
  if ((key as usize) == 0 || (in16 as usize) == 0 || (out16 as usize) == 0) return;
  if (keyLen != 16 && keyLen != 32) return;
  unsafe {
    let rk = alloc(60 * 4) as u32*;
    let nr = expandKey(key, keyLen, rk);
    encryptBlockExpanded(rk, nr, in16, out16);
    memZeroize(rk as u8*, 60 * 4);
  }
}

// FIPS 197: Decrypts a single 16-byte block under an AES-128 (16B) or AES-256 (32B) key.
export function aesDecryptBlock(key: u8*, keyLen: isize, in16: u8*, out16: u8*): void {
  if ((key as usize) == 0 || (in16 as usize) == 0 || (out16 as usize) == 0) return;
  if (keyLen != 16 && keyLen != 32) return;
  unsafe {
    let rk = alloc(60 * 4) as u32*;
    let nr = expandKey(key, keyLen, rk);
    decryptBlockExpanded(rk, nr, in16, out16);
    memZeroize(rk as u8*, 60 * 4);
  }
}

// NIST SP 800-38D §6.3: Constant-time multiplication in GF(2^128).
// Inputs and outputs are represented as big-endian (hi, lo) u64 pairs.
function ghashMul(xHi: u64, xLo: u64, yHi: u64, yLo: u64, outHiLo: u64*): void {
  let zHi: u64 = 0 as u64;
  let zLo: u64 = 0 as u64;
  let vHi: u64 = yHi;
  let vLo: u64 = yLo;
  let rConst: u64 = 0xe100000000000000 as u64;

  for (let i: i32 = 0; i < 128; i += 1) {
    let bit: u64 = 0 as u64;
    if (i < 64) {
      bit = (xHi >> ((63 - i) as u64)) & (1 as u64);
    } else {
      bit = (xLo >> ((127 - i) as u64)) & (1 as u64);
    }
    let mask: u64 = (0 as u64) - bit;
    zHi = zHi ^ (vHi & mask);
    zLo = zLo ^ (vLo & mask);

    let lsb: u64 = vLo & (1 as u64);
    let rmask: u64 = (0 as u64) - lsb;
    let carry: u64 = (vHi & (1 as u64)) << (63 as u64);
    vLo = (vLo >> (1 as u64)) | carry;
    vHi = (vHi >> (1 as u64)) ^ (rConst & rmask);
  }

  unsafe {
    outHiLo[0] = zHi;
    outHiLo[1] = zLo;
  }
}

function ghashUpdateBytes(acc: u64*, hHi: u64, hLo: u64, data: u8*, len: isize, tmp: u64*): void {
  if ((data as usize) == 0 || len <= 0) return;
  let off: isize = 0;
  unsafe {
    while (off + 16 <= len) {
      let bHi = loadBe64(data, off);
      let bLo = loadBe64(data, off + 8);
      ghashMul(acc[0] ^ bHi, acc[1] ^ bLo, hHi, hLo, tmp);
      acc[0] = tmp[0];
      acc[1] = tmp[1];
      off += 16;
    }
    let rem = len - off;
    if (rem > 0) {
      let pad = alloc(16) as u8*;
      zeroBytes(pad as usize, 16);
      copyBytes(pad as usize, (data as usize) + (off as usize), rem as usize);
      let bHi = loadBe64(pad, 0);
      let bLo = loadBe64(pad, 8);
      ghashMul(acc[0] ^ bHi, acc[1] ^ bLo, hHi, hLo, tmp);
      acc[0] = tmp[0];
      acc[1] = tmp[1];
    }
  }
}

function computeGcmTag(
  rk: u32*,
  nr: i32,
  hHi: u64,
  hLo: u64,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  ct: u8*,
  ctLen: isize,
  tagOut16: u8*
): void {
  let safeAadLen: isize = aadLen if (aadLen > 0 && (aad as usize) != 0) else 0;
  let safeCtLen: isize = ctLen if (ctLen > 0 && (ct as usize) != 0) else 0;

  unsafe {
    let acc = alloc(16) as u64*;
    let tmp = alloc(16) as u64*;
    acc[0] = 0 as u64;
    acc[1] = 0 as u64;

    ghashUpdateBytes(acc, hHi, hLo, aad, safeAadLen, tmp);
    ghashUpdateBytes(acc, hHi, hLo, ct, safeCtLen, tmp);

    let lenBlock = alloc(16) as u8*;
    storeBe64(lenBlock, 0, (safeAadLen as u64) << (3 as u64));
    storeBe64(lenBlock, 8, (safeCtLen as u64) << (3 as u64));
    ghashMul(acc[0] ^ loadBe64(lenBlock, 0), acc[1] ^ loadBe64(lenBlock, 8), hHi, hLo, tmp);
    acc[0] = tmp[0];
    acc[1] = tmp[1];

    // J0 = nonce12 || 0x00000001
    let j0 = alloc(16) as u8*;
    copyBytes(j0 as usize, nonce12 as usize, 12);
    storeBe32(j0, 12, 1 as u32);
    let ej0 = alloc(16) as u8*;
    encryptBlockExpanded(rk, nr, j0, ej0);

    let sBytes = alloc(16) as u8*;
    storeBe64(sBytes, 0, acc[0]);
    storeBe64(sBytes, 8, acc[1]);
    for (let i: isize = 0; i < 16; i += 1) {
      tagOut16[i] = sBytes[i] ^ ej0[i];
    }
  }
}

function gcmCtrXor(rk: u32*, nr: i32, nonce12: u8*, input: u8*, output: u8*, len: isize): void {
  if (len <= 0 || (input as usize) == 0 || (output as usize) == 0) return;
  unsafe {
    let ctrBlock = alloc(16) as u8*;
    let stream = alloc(16) as u8*;
    copyBytes(ctrBlock as usize, nonce12 as usize, 12);
    let counter: u32 = 2 as u32;
    let off: isize = 0;
    while (off < len) {
      storeBe32(ctrBlock, 12, counter);
      encryptBlockExpanded(rk, nr, ctrBlock, stream);
      let take = len - off;
      if (take > 16) take = 16;
      for (let i: isize = 0; i < take; i += 1) {
        output[off + i] = input[off + i] ^ stream[i];
      }
      counter = counter + (1 as u32);
      off += take;
    }
  }
}

// Stateful NIST SP 800-38D AES-128-GCM AEAD holding a zeroizable key schedule and hash subkey.
export class Aes128Gcm {
  private rk: u32*;
  private hHi: u64;
  private hLo: u64;
  private nr: i32;
  private wiped: bool;

  constructor(key16: u8*) {
    unsafe {
      this.rk = alloc(60 * 4) as u32*;
    }
    zeroBytes(this.rk as usize, 60 * 4);
    this.hHi = 0 as u64;
    this.hLo = 0 as u64;
    this.nr = 0;
    this.wiped = false;
    if ((key16 as usize) != 0) {
      this.nr = expandKey(key16, 16, this.rk);
      let z: u8* = 0 as u8*;
      let h: u8* = 0 as u8*;
      unsafe {
        z = alloc(16) as u8*;
        h = alloc(16) as u8*;
      }
      zeroBytes(z as usize, 16);
      encryptBlockExpanded(this.rk, this.nr, z, h);
      this.hHi = loadBe64(h, 0);
      this.hLo = loadBe64(h, 8);
      memZeroize(h, 16);
    }
  }

  seal(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    plaintext: u8*,
    len: isize,
    ciphertextOut: u8*,
    tagOut16: u8*
  ): void {
    if (this.wiped || this.nr == 0) return;
    if ((nonce12 as usize) == 0 || (tagOut16 as usize) == 0) return;
    gcmCtrXor(this.rk, this.nr, nonce12, plaintext, ciphertextOut, len);
    computeGcmTag(this.rk, this.nr, this.hHi, this.hLo, nonce12, aad, aadLen, ciphertextOut, len, tagOut16);
  }

  open(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    ciphertext: u8*,
    len: isize,
    tag16: u8*,
    plaintextOut: u8*
  ): bool {
    if (this.wiped || this.nr == 0) return false;
    if ((nonce12 as usize) == 0 || (tag16 as usize) == 0) return false;
    let expected: u8* = 0 as u8*;
    unsafe {
      expected = alloc(16) as u8*;
    }
    computeGcmTag(this.rk, this.nr, this.hHi, this.hLo, nonce12, aad, aadLen, ciphertext, len, expected);
    if (!constantTimeEqual(expected, tag16, 16)) {
      memZeroize(expected, 16);
      return false;
    }
    memZeroize(expected, 16);
    gcmCtrXor(this.rk, this.nr, nonce12, ciphertext, plaintextOut, len);
    return true;
  }

  zeroize(): void {
    if (!this.wiped) {
      unsafe {
        memZeroize(this.rk as u8*, 60 * 4);
      }
      this.hHi = 0 as u64;
      this.hLo = 0 as u64;
      this.nr = 0;
      this.wiped = true;
    }
  }

  close(): void {
    this.zeroize();
  }
}

// One-shot AES-128-GCM authenticated encryption (96-bit nonce, 128-bit tag).
// Safe in-place when `ciphertextOut == plaintext`.
export function aes128GcmSeal(
  key16: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  plaintext: u8*,
  len: isize,
  ciphertextOut: u8*,
  tagOut16: u8*
): void {
  let gcm = new Aes128Gcm(key16);
  gcm.seal(nonce12, aad, aadLen, plaintext, len, ciphertextOut, tagOut16);
  gcm.zeroize();
}

// One-shot AES-128-GCM authenticated decryption.
// Verifies the 16-byte tag in constant time BEFORE decrypting; returns `false` on tamper
// without modifying `plaintextOut`. Safe in-place when `plaintextOut == ciphertext`.
export function aes128GcmOpen(
  key16: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  len: isize,
  tag16: u8*,
  plaintextOut: u8*
): bool {
  let gcm = new Aes128Gcm(key16);
  let ok = gcm.open(nonce12, aad, aadLen, ciphertext, len, tag16, plaintextOut);
  gcm.zeroize();
  return ok;
}

// Stateful NIST SP 800-38D AES-256-GCM AEAD holding a zeroizable key schedule and hash subkey.
export class Aes256Gcm {
  private rk: u32*;
  private hHi: u64;
  private hLo: u64;
  private nr: i32;
  private wiped: bool;

  constructor(key32: u8*) {
    unsafe {
      this.rk = alloc(60 * 4) as u32*;
    }
    zeroBytes(this.rk as usize, 60 * 4);
    this.hHi = 0 as u64;
    this.hLo = 0 as u64;
    this.nr = 0;
    this.wiped = false;
    if ((key32 as usize) != 0) {
      this.nr = expandKey(key32, 32, this.rk);
      let z: u8* = 0 as u8*;
      let h: u8* = 0 as u8*;
      unsafe {
        z = alloc(16) as u8*;
        h = alloc(16) as u8*;
      }
      zeroBytes(z as usize, 16);
      encryptBlockExpanded(this.rk, this.nr, z, h);
      this.hHi = loadBe64(h, 0);
      this.hLo = loadBe64(h, 8);
      memZeroize(h, 16);
    }
  }

  seal(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    plaintext: u8*,
    len: isize,
    ciphertextOut: u8*,
    tagOut16: u8*
  ): void {
    if (this.wiped || this.nr == 0) return;
    if ((nonce12 as usize) == 0 || (tagOut16 as usize) == 0) return;
    gcmCtrXor(this.rk, this.nr, nonce12, plaintext, ciphertextOut, len);
    computeGcmTag(this.rk, this.nr, this.hHi, this.hLo, nonce12, aad, aadLen, ciphertextOut, len, tagOut16);
  }

  open(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    ciphertext: u8*,
    len: isize,
    tag16: u8*,
    plaintextOut: u8*
  ): bool {
    if (this.wiped || this.nr == 0) return false;
    if ((nonce12 as usize) == 0 || (tag16 as usize) == 0) return false;
    let expected: u8* = 0 as u8*;
    unsafe {
      expected = alloc(16) as u8*;
    }
    computeGcmTag(this.rk, this.nr, this.hHi, this.hLo, nonce12, aad, aadLen, ciphertext, len, expected);
    if (!constantTimeEqual(expected, tag16, 16)) {
      memZeroize(expected, 16);
      return false;
    }
    memZeroize(expected, 16);
    gcmCtrXor(this.rk, this.nr, nonce12, ciphertext, plaintextOut, len);
    return true;
  }

  zeroize(): void {
    if (!this.wiped) {
      unsafe {
        memZeroize(this.rk as u8*, 60 * 4);
      }
      this.hHi = 0 as u64;
      this.hLo = 0 as u64;
      this.nr = 0;
      this.wiped = true;
    }
  }

  close(): void {
    this.zeroize();
  }
}

// One-shot AES-256-GCM authenticated encryption (96-bit nonce, 128-bit tag).
// Safe in-place when `ciphertextOut == plaintext`.
export function aes256GcmSeal(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  plaintext: u8*,
  len: isize,
  ciphertextOut: u8*,
  tagOut16: u8*
): void {
  let gcm = new Aes256Gcm(key32);
  gcm.seal(nonce12, aad, aadLen, plaintext, len, ciphertextOut, tagOut16);
  gcm.zeroize();
}

// One-shot AES-256-GCM authenticated decryption.
// Verifies the 16-byte tag in constant time BEFORE decrypting; returns `false` on tamper
// without modifying `plaintextOut`. Safe in-place when `plaintextOut == ciphertext`.
export function aes256GcmOpen(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  len: isize,
  tag16: u8*,
  plaintextOut: u8*
): bool {
  let gcm = new Aes256Gcm(key32);
  let ok = gcm.open(nonce12, aad, aadLen, ciphertext, len, tag16, plaintextOut);
  gcm.zeroize();
  return ok;
}
