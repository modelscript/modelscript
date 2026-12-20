// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC cryptographic primitives (`@modelscript/std/crypto`): SHA-256 (FIPS 180-4),
// HMAC-SHA256 (RFC 2104 / RFC 4231), HKDF-SHA256 (RFC 5869), constant-time digest
// comparison, and `@effects(no_alloc)` ChaCha20-Poly1305 AEAD (RFC 8439).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const SHA256_BLOCK_SIZE: isize = 64;
const SHA256_DIGEST_SIZE: isize = 32;

// Rounds `len` up to a multiple of `blockSize` (returns `len` on overflow).
export function paddedBlockLen(len: isize, blockSize: isize): isize {
  require len >= 0 && blockSize > 0;
  ensure result >= len;
  let rem = len % blockSize;
  if (rem == 0) return len;
  let pad = blockSize - rem;
  let total = len + pad;
  if (total < len) return len;
  return total;
}

function rotr32(x: u32, n: u32): u32 {
  return (x >> n) | (x << ((32 as u32) - n));
}

function sha256K(i: i32): u32 {
  switch (i) {
    case 0: return 0x428a2f98 as u32;
    case 1: return 0x71374491 as u32;
    case 2: return 0xb5c0fbcf as u32;
    case 3: return 0xe9b5dba5 as u32;
    case 4: return 0x3956c25b as u32;
    case 5: return 0x59f111f1 as u32;
    case 6: return 0x923f82a4 as u32;
    case 7: return 0xab1c5ed5 as u32;
    case 8: return 0xd807aa98 as u32;
    case 9: return 0x12835b01 as u32;
    case 10: return 0x243185be as u32;
    case 11: return 0x550c7dc3 as u32;
    case 12: return 0x72be5d74 as u32;
    case 13: return 0x80deb1fe as u32;
    case 14: return 0x9bdc06a7 as u32;
    case 15: return 0xc19bf174 as u32;
    case 16: return 0xe49b69c1 as u32;
    case 17: return 0xefbe4786 as u32;
    case 18: return 0x0fc19dc6 as u32;
    case 19: return 0x240ca1cc as u32;
    case 20: return 0x2de92c6f as u32;
    case 21: return 0x4a7484aa as u32;
    case 22: return 0x5cb0a9dc as u32;
    case 23: return 0x76f988da as u32;
    case 24: return 0x983e5152 as u32;
    case 25: return 0xa831c66d as u32;
    case 26: return 0xb00327c8 as u32;
    case 27: return 0xbf597fc7 as u32;
    case 28: return 0xc6e00bf3 as u32;
    case 29: return 0xd5a79147 as u32;
    case 30: return 0x06ca6351 as u32;
    case 31: return 0x14292967 as u32;
    case 32: return 0x27b70a85 as u32;
    case 33: return 0x2e1b2138 as u32;
    case 34: return 0x4d2c6dfc as u32;
    case 35: return 0x53380d13 as u32;
    case 36: return 0x650a7354 as u32;
    case 37: return 0x766a0abb as u32;
    case 38: return 0x81c2c92e as u32;
    case 39: return 0x92722c85 as u32;
    case 40: return 0xa2bfe8a1 as u32;
    case 41: return 0xa81a664b as u32;
    case 42: return 0xc24b8b70 as u32;
    case 43: return 0xc76c51a3 as u32;
    case 44: return 0xd192e819 as u32;
    case 45: return 0xd6990624 as u32;
    case 46: return 0xf40e3585 as u32;
    case 47: return 0x106aa070 as u32;
    case 48: return 0x19a4c116 as u32;
    case 49: return 0x1e376c08 as u32;
    case 50: return 0x2748774c as u32;
    case 51: return 0x34b0bcb5 as u32;
    case 52: return 0x391c0cb3 as u32;
    case 53: return 0x4ed8aa4a as u32;
    case 54: return 0x5b9cca4f as u32;
    case 55: return 0x682e6ff3 as u32;
    case 56: return 0x748f82ee as u32;
    case 57: return 0x78a5636f as u32;
    case 58: return 0x84c87814 as u32;
    case 59: return 0x8cc70208 as u32;
    case 60: return 0x90befffa as u32;
    case 61: return 0xa4506ceb as u32;
    case 62: return 0xbef9a3f7 as u32;
    default: return 0xc67178f2 as u32;
  }
}

function loadBe32(p: u8*, offset: isize): u32 {
  return ((p[offset] as u32) << (24 as u32))
    | ((p[offset + 1] as u32) << (16 as u32))
    | ((p[offset + 2] as u32) << (8 as u32))
    | (p[offset + 3] as u32);
}

function storeBe32(p: u8*, offset: isize, v: u32): void {
  p[offset] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
  p[offset + 1] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
  p[offset + 2] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
  p[offset + 3] = (v & (0xff as u32)) as u8;
}

function storeBe64(p: u8*, offset: isize, v: u64): void {
  p[offset] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
  p[offset + 1] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
  p[offset + 2] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
  p[offset + 3] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
  p[offset + 4] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
  p[offset + 5] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
  p[offset + 6] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
  p[offset + 7] = (v & (0xff as u64)) as u8;
}

function compressBlock(state: u32*, block: u8*, w: u32*): void {
  for (let i = 0; i < 16; i += 1) {
    w[i] = loadBe32(block, (i * 4) as isize);
  }
  for (let i = 16; i < 64; i += 1) {
    let w15 = w[i - 15];
    let w2 = w[i - 2];
    let s0 = rotr32(w15, 7 as u32) ^ rotr32(w15, 18 as u32) ^ (w15 >> (3 as u32));
    let s1 = rotr32(w2, 17 as u32) ^ rotr32(w2, 19 as u32) ^ (w2 >> (10 as u32));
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

  for (let i = 0; i < 64; i += 1) {
    let bigS1 = rotr32(e, 6 as u32) ^ rotr32(e, 11 as u32) ^ rotr32(e, 25 as u32);
    let ch = (e & f) ^ ((~e) & g);
    let temp1 = h + bigS1 + ch + sha256K(i) + w[i];
    let bigS0 = rotr32(a, 2 as u32) ^ rotr32(a, 13 as u32) ^ rotr32(a, 22 as u32);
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

function bytesToLowerHex(data: u8*, len: isize): String {
  let digits = "0123456789abcdef" as u8*;
  let out = new ByteBuffer(len * 2);
  for (let i: isize = 0; i < len; i += 1) {
    let b = data[i] as i32;
    out.writeByte(digits[(b >> 4) & 15] as i32);
    out.writeByte(digits[b & 15] as i32);
  }
  return out.toView();
}

export class Sha256 {
  private state: u32*;
  private buf: u8*;
  private work: u32*;
  private bufLen: isize;
  private totalBytes: u64;

  constructor() {
    this.state = alloc(8 * 4) as u32*;
    this.buf = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
    this.work = alloc(64 * 4) as u32*;
    this.bufLen = 0;
    this.totalBytes = 0 as u64;
    this.reset();
  }

  reset(): void {
    this.state[0] = 0x6a09e667 as u32;
    this.state[1] = 0xbb67ae85 as u32;
    this.state[2] = 0x3c6ef372 as u32;
    this.state[3] = 0xa54ff53a as u32;
    this.state[4] = 0x510e527f as u32;
    this.state[5] = 0x9b05688c as u32;
    this.state[6] = 0x1f83d9ab as u32;
    this.state[7] = 0x5be0cd19 as u32;
    this.bufLen = 0;
    this.totalBytes = 0 as u64;
  }

  update(data: u8*, len: isize): void {
    if (len <= 0 || (data as usize) == 0) return;
    let offset: isize = 0;
    this.totalBytes = this.totalBytes + (len as u64);

    if (this.bufLen > 0) {
      let space = SHA256_BLOCK_SIZE - this.bufLen;
      let take = len if len < space else space;
      copyBytes((this.buf as usize) + (this.bufLen as usize), data as usize, take as usize);
      this.bufLen += take;
      offset += take;
      if (this.bufLen == SHA256_BLOCK_SIZE) {
        compressBlock(this.state, this.buf, this.work);
        this.bufLen = 0;
      }
    }

    while (offset + SHA256_BLOCK_SIZE <= len) {
      compressBlock(this.state, ((data as usize) + (offset as usize)) as u8*, this.work);
      offset += SHA256_BLOCK_SIZE;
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

  finalize(out32: u8*): void {
    let savedState = alloc(8 * 4) as u32*;
    let padBuf = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
    copyBytes(savedState as usize, this.state as usize, 8 * 4);
    zeroBytes(padBuf as usize, SHA256_BLOCK_SIZE as usize);
    if (this.bufLen > 0) {
      copyBytes(padBuf as usize, this.buf as usize, this.bufLen as usize);
    }

    let idx = this.bufLen;
    padBuf[idx] = 0x80u8;
    idx += 1;

    if (idx > 56) {
      compressBlock(savedState, padBuf, this.work);
      zeroBytes(padBuf as usize, SHA256_BLOCK_SIZE as usize);
    }

    let bitLen = this.totalBytes << (3 as u64);
    storeBe64(padBuf, 56, bitLen);
    compressBlock(savedState, padBuf, this.work);

    for (let i = 0; i < 8; i += 1) {
      storeBe32(out32, (i * 4) as isize, savedState[i]);
    }
  }
}

export function sha256(data: u8*, len: isize, out32: u8*): void {
  let hasher = new Sha256();
  hasher.update(data, len);
  hasher.finalize(out32);
}

export function sha256View(sv: String, out32: u8*): void {
  sha256(sv.data, sv.len, out32);
}

export function sha256Hex(sv: String): String {
  let digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  sha256View(sv, digest);
  return bytesToLowerHex(digest, SHA256_DIGEST_SIZE);
}

// Branchless constant-time u32 selection: returns `a` if `cond != 0`, else `b`.
export function ctSelectU32(cond: u32, a: u32, b: u32): u32 {
  let nz: u32 = (1 as u32) if cond != (0 as u32) else (0 as u32);
  let mask: u32 = (0 as u32) - nz;
  return (mask & a) | ((~mask) & b);
}

// Volatile memory scrub to prevent dead-store elimination of cryptographic secrets.
export function memZeroize(ptr: u8*, len: isize): void {
  if ((ptr as usize) == 0 || len <= 0) return;
  let i: isize = 0;
  while (i < len) {
    volatileStore<u8>(ptr + i, 0 as u8);
    i += 1;
  }
}

export function hmacSha256(key: u8*, keyLen: isize, msg: u8*, msgLen: isize, out32: u8*): void {
  let keyBlock = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let ipad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let opad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let innerDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  zeroBytes(keyBlock as usize, SHA256_BLOCK_SIZE as usize);

  if (keyLen > SHA256_BLOCK_SIZE) {
    sha256(key, keyLen, keyBlock);
  } else if (keyLen > 0 && (key as usize) != 0) {
    copyBytes(keyBlock as usize, key as usize, keyLen as usize);
  }

  for (let i: isize = 0; i < SHA256_BLOCK_SIZE; i += 1) {
    ipad[i] = keyBlock[i] ^ 0x36u8;
    opad[i] = keyBlock[i] ^ 0x5cu8;
  }

  let inner = new Sha256();
  inner.update(ipad, SHA256_BLOCK_SIZE);
  inner.update(msg, msgLen);
  inner.finalize(innerDigest);

  let outer = new Sha256();
  outer.update(opad, SHA256_BLOCK_SIZE);
  outer.update(innerDigest, SHA256_DIGEST_SIZE);
  outer.finalize(out32);

  memZeroize(keyBlock, SHA256_BLOCK_SIZE);
  memZeroize(ipad, SHA256_BLOCK_SIZE);
  memZeroize(opad, SHA256_BLOCK_SIZE);
  memZeroize(innerDigest, SHA256_DIGEST_SIZE);
}

export function hmacSha256View(key: String, msg: String, out32: u8*): void {
  hmacSha256(key.data, key.len, msg.data, msg.len, out32);
}

export function hmacSha256Hex(key: String, msg: String): String {
  let digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  hmacSha256View(key, msg, digest);
  return bytesToLowerHex(digest, SHA256_DIGEST_SIZE);
}

export function constantTimeEqual(a: u8*, b: u8*, len: isize): bool {
  if (len < 0) return false;
  if (len == 0) return true;
  if ((a as usize) == 0 || (b as usize) == 0) return false;
  let diff: i32 = 0;
  for (let i: isize = 0; i < len; i += 1) {
    diff = diff | ((a[i] ^ b[i]) as i32);
  }
  return diff == 0;
}

// ============================================================================
// HKDF-SHA256 (RFC 5869)
// ============================================================================

const HKDF_MAX_OUTPUT: isize = 255 * SHA256_DIGEST_SIZE;

// RFC 5869 §2.2: HKDF-Extract(salt, IKM) -> PRK (32 bytes).
// If `saltLen <= 0`, uses a string of 32 zero bytes as specified by the RFC.
export function hkdfExtractSha256(
  salt: u8*,
  saltLen: isize,
  ikm: u8*,
  ikmLen: isize,
  prkOut: u8*
): void {
  if (saltLen <= 0 || (salt as usize) == 0) {
    let zeroSalt = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    zeroBytes(zeroSalt as usize, SHA256_DIGEST_SIZE as usize);
    hmacSha256(zeroSalt, SHA256_DIGEST_SIZE, ikm, ikmLen, prkOut);
    return;
  }
  hmacSha256(salt, saltLen, ikm, ikmLen, prkOut);
}

// RFC 5869 §2.3: HKDF-Expand(PRK, info, L) -> OKM (`okmLen` bytes).
// Returns `false` if `okmLen < 0 || okmLen > 255 * 32`.
export function hkdfExpandSha256(
  prk: u8*,
  prkLen: isize,
  info: u8*,
  infoLen: isize,
  okmOut: u8*,
  okmLen: isize
): bool {
  if (okmLen < 0 || okmLen > HKDF_MAX_OUTPUT) return false;
  if (okmLen == 0) return true;
  if ((okmOut as usize) == 0) return false;

  // Precompute HMAC ipad/opad for PRK once across all output blocks.
  let keyBlock = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let ipad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let opad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
  let innerDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  let tBlock = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  let ctrBuf = alloc(1) as u8*;
  zeroBytes(keyBlock as usize, SHA256_BLOCK_SIZE as usize);

  if (prkLen > SHA256_BLOCK_SIZE) {
    sha256(prk, prkLen, keyBlock);
  } else if (prkLen > 0 && (prk as usize) != 0) {
    copyBytes(keyBlock as usize, prk as usize, prkLen as usize);
  }

  for (let i: isize = 0; i < SHA256_BLOCK_SIZE; i += 1) {
    ipad[i] = keyBlock[i] ^ 0x36u8;
    opad[i] = keyBlock[i] ^ 0x5cu8;
  }

  let inner = new Sha256();
  let outer = new Sha256();
  let blocks = (okmLen + SHA256_DIGEST_SIZE - 1) / SHA256_DIGEST_SIZE;
  let written: isize = 0;
  let hasPrev = false;

  for (let b: isize = 1; b <= blocks; b += 1) {
    ctrBuf[0] = b as u8;

    inner.reset();
    inner.update(ipad, SHA256_BLOCK_SIZE);
    if (hasPrev) {
      inner.update(tBlock, SHA256_DIGEST_SIZE);
    }
    if (infoLen > 0 && (info as usize) != 0) {
      inner.update(info, infoLen);
    }
    inner.update(ctrBuf, 1);
    inner.finalize(innerDigest);

    outer.reset();
    outer.update(opad, SHA256_BLOCK_SIZE);
    outer.update(innerDigest, SHA256_DIGEST_SIZE);
    outer.finalize(tBlock);

    let rem = okmLen - written;
    let take = SHA256_DIGEST_SIZE if rem > SHA256_DIGEST_SIZE else rem;
    copyBytes((okmOut as usize) + (written as usize), tBlock as usize, take as usize);
    written += take;
    hasPrev = true;
  }

  return true;
}

// RFC 5869: One-shot HKDF-SHA256 (Extract then Expand).
export function hkdfSha256(
  salt: u8*,
  saltLen: isize,
  ikm: u8*,
  ikmLen: isize,
  info: u8*,
  infoLen: isize,
  okmOut: u8*,
  okmLen: isize
): bool {
  if (okmLen < 0 || okmLen > HKDF_MAX_OUTPUT) return false;
  let prk = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  hkdfExtractSha256(salt, saltLen, ikm, ikmLen, prk);
  return hkdfExpandSha256(prk, SHA256_DIGEST_SIZE, info, infoLen, okmOut, okmLen);
}

// ============================================================================
// ChaCha20-Poly1305 AEAD (RFC 8439) — 100% @effects(no_alloc), bare-metal safe
// ============================================================================

function rotl32(x: u32, n: u32): u32 {
  return (x << n) | (x >> ((32 as u32) - n));
}

function loadLe32(p: u8*, offset: isize): u32 {
  return (p[offset] as u32)
    | ((p[offset + 1] as u32) << (8 as u32))
    | ((p[offset + 2] as u32) << (16 as u32))
    | ((p[offset + 3] as u32) << (24 as u32));
}

function storeLe32(p: u8*, offset: isize, v: u32): void {
  p[offset] = (v & (0xff as u32)) as u8;
  p[offset + 1] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
  p[offset + 2] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
  p[offset + 3] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
}

function xorWordBytes(input: u8*, output: u8*, offset: isize, limit: isize, word: u32): void {
  if (offset < limit) output[offset] = input[offset] ^ ((word & (0xff as u32)) as u8);
  if (offset + 1 < limit) output[offset + 1] = input[offset + 1] ^ (((word >> (8 as u32)) & (0xff as u32)) as u8);
  if (offset + 2 < limit) output[offset + 2] = input[offset + 2] ^ (((word >> (16 as u32)) & (0xff as u32)) as u8);
  if (offset + 3 < limit) output[offset + 3] = input[offset + 3] ^ (((word >> (24 as u32)) & (0xff as u32)) as u8);
}

// RFC 8439 §2.3: Computes a single 64-byte ChaCha20 keystream block.
export function chacha20Block(key: u8*, counter: u32, nonce: u8*, out64: u8*): void {
  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key, 0);
  let s5 = loadLe32(key, 4);
  let s6 = loadLe32(key, 8);
  let s7 = loadLe32(key, 12);
  let s8 = loadLe32(key, 16);
  let s9 = loadLe32(key, 20);
  let s10 = loadLe32(key, 24);
  let s11 = loadLe32(key, 28);
  let s12 = counter;
  let s13 = loadLe32(nonce, 0);
  let s14 = loadLe32(nonce, 4);
  let s15 = loadLe32(nonce, 8);

  let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
  let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
  let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
  let x12 = s12; let x13 = s13; let x14 = s14; let x15 = s15;

  for (let i = 0; i < 10; i += 1) {
    // Column rounds
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 16 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 12 as u32);
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 8 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 7 as u32);

    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 16 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 12 as u32);
    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 8 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 7 as u32);

    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 16 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 12 as u32);
    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 8 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 7 as u32);

    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 16 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 12 as u32);
    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 8 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 7 as u32);

    // Diagonal rounds
    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 16 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 12 as u32);
    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 8 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 7 as u32);

    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 16 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 12 as u32);
    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 8 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 7 as u32);

    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 16 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 12 as u32);
    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 8 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 7 as u32);

    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 16 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 12 as u32);
    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 8 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 7 as u32);
  }

  storeLe32(out64, 0, x0 + s0);
  storeLe32(out64, 4, x1 + s1);
  storeLe32(out64, 8, x2 + s2);
  storeLe32(out64, 12, x3 + s3);
  storeLe32(out64, 16, x4 + s4);
  storeLe32(out64, 20, x5 + s5);
  storeLe32(out64, 24, x6 + s6);
  storeLe32(out64, 28, x7 + s7);
  storeLe32(out64, 32, x8 + s8);
  storeLe32(out64, 36, x9 + s9);
  storeLe32(out64, 40, x10 + s10);
  storeLe32(out64, 44, x11 + s11);
  storeLe32(out64, 48, x12 + s12);
  storeLe32(out64, 52, x13 + s13);
  storeLe32(out64, 56, x14 + s14);
  storeLe32(out64, 60, x15 + s15);
}

// RFC 8439 §2.4: ChaCha20 XOR stream cipher. Safe in-place when `output == input`.
export function chacha20Xor(
  key: u8*,
  counter: u32,
  nonce: u8*,
  input: u8*,
  output: u8*,
  len: isize
): void {
  if (len <= 0 || (input as usize) == 0 || (output as usize) == 0) return;

  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key, 0);
  let s5 = loadLe32(key, 4);
  let s6 = loadLe32(key, 8);
  let s7 = loadLe32(key, 12);
  let s8 = loadLe32(key, 16);
  let s9 = loadLe32(key, 20);
  let s10 = loadLe32(key, 24);
  let s11 = loadLe32(key, 28);
  let blkCounter = counter;
  let s13 = loadLe32(nonce, 0);
  let s14 = loadLe32(nonce, 4);
  let s15 = loadLe32(nonce, 8);

  let offset: isize = 0;
  while (offset < len) {
    let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
    let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
    let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
    let x12 = blkCounter; let x13 = s13; let x14 = s14; let x15 = s15;

    for (let i = 0; i < 10; i += 1) {
      x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 16 as u32);
      x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 12 as u32);
      x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 8 as u32);
      x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 7 as u32);

      x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 16 as u32);
      x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 12 as u32);
      x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 8 as u32);
      x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 7 as u32);

      x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 16 as u32);
      x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 12 as u32);
      x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 8 as u32);
      x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 7 as u32);

      x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 16 as u32);
      x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 12 as u32);
      x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 8 as u32);
      x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 7 as u32);

      x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 16 as u32);
      x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 12 as u32);
      x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 8 as u32);
      x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 7 as u32);

      x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 16 as u32);
      x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 12 as u32);
      x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 8 as u32);
      x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 7 as u32);

      x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 16 as u32);
      x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 12 as u32);
      x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 8 as u32);
      x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 7 as u32);

      x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 16 as u32);
      x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 12 as u32);
      x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 8 as u32);
      x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 7 as u32);
    }

    xorWordBytes(input, output, offset, len, x0 + s0);
    xorWordBytes(input, output, offset + 4, len, x1 + s1);
    xorWordBytes(input, output, offset + 8, len, x2 + s2);
    xorWordBytes(input, output, offset + 12, len, x3 + s3);
    xorWordBytes(input, output, offset + 16, len, x4 + s4);
    xorWordBytes(input, output, offset + 20, len, x5 + s5);
    xorWordBytes(input, output, offset + 24, len, x6 + s6);
    xorWordBytes(input, output, offset + 28, len, x7 + s7);
    xorWordBytes(input, output, offset + 32, len, x8 + s8);
    xorWordBytes(input, output, offset + 36, len, x9 + s9);
    xorWordBytes(input, output, offset + 40, len, x10 + s10);
    xorWordBytes(input, output, offset + 44, len, x11 + s11);
    xorWordBytes(input, output, offset + 48, len, x12 + blkCounter);
    xorWordBytes(input, output, offset + 52, len, x13 + s13);
    xorWordBytes(input, output, offset + 56, len, x14 + s14);
    xorWordBytes(input, output, offset + 60, len, x15 + s15);

    offset += 64;
    blkCounter = blkCounter + (1 as u32);
  }
}

// RFC 8439 §2.5: Poly1305 accumulator using exact 5×26-bit limbs modulo 2^130 - 5.
struct Poly1305 {
  r0: u64;
  r1: u64;
  r2: u64;
  r3: u64;
  r4: u64;
  s1: u64;
  s2: u64;
  s3: u64;
  s4: u64;
  h0: u64;
  h1: u64;
  h2: u64;
  h3: u64;
  h4: u64;
  pad0: u32;
  pad1: u32;
  pad2: u32;
  pad3: u32;

  static fromWords(
    k0: u32,
    k1: u32,
    k2: u32,
    k3: u32,
    k4: u32,
    k5: u32,
    k6: u32,
    k7: u32
  ): Poly1305 {
    // Clamp `r` per RFC 8439 §2.5.1:
    // r[3]&=15, r[7]&=15, r[11]&=15, r[15]&=15, r[4]&=252, r[8]&=252, r[12]&=252
    let t0 = k0 as u64;
    let t1 = k1 as u64;
    let t2 = k2 as u64;
    let t3 = k3 as u64;
    let r0 = t0 & (0x3ffffff as u64);
    let r1 = ((t0 >> (26 as u64)) | (t1 << (6 as u64))) & (0x3ffff03 as u64);
    let r2 = ((t1 >> (20 as u64)) | (t2 << (12 as u64))) & (0x3ffc0ff as u64);
    let r3 = ((t2 >> (14 as u64)) | (t3 << (18 as u64))) & (0x3f03fff as u64);
    let r4 = (t3 >> (8 as u64)) & (0x00fffff as u64);
    return Poly1305 {
      r0: r0,
      r1: r1,
      r2: r2,
      r3: r3,
      r4: r4,
      s1: r1 * (5 as u64),
      s2: r2 * (5 as u64),
      s3: r3 * (5 as u64),
      s4: r4 * (5 as u64),
      h0: 0 as u64,
      h1: 0 as u64,
      h2: 0 as u64,
      h3: 0 as u64,
      h4: 0 as u64,
      pad0: k4,
      pad1: k5,
      pad2: k6,
      pad3: k7,
    };
  }

  static fromKey(key32: u8*): Poly1305 {
    return Poly1305.fromWords(
      loadLe32(key32, 0),
      loadLe32(key32, 4),
      loadLe32(key32, 8),
      loadLe32(key32, 12),
      loadLe32(key32, 16),
      loadLe32(key32, 20),
      loadLe32(key32, 24),
      loadLe32(key32, 28)
    );
  }

  processBlock(m0: u32, m1: u32, m2: u32, m3: u32, hibit: u64): void {
    let w0 = m0 as u64;
    let w1 = m1 as u64;
    let w2 = m2 as u64;
    let w3 = m3 as u64;
    let mask26 = 0x3ffffff as u64;

    let h0 = this.h0 + (w0 & mask26);
    let h1 = this.h1 + (((w0 >> (26 as u64)) | (w1 << (6 as u64))) & mask26);
    let h2 = this.h2 + (((w1 >> (20 as u64)) | (w2 << (12 as u64))) & mask26);
    let h3 = this.h3 + (((w2 >> (14 as u64)) | (w3 << (18 as u64))) & mask26);
    let h4 = this.h4 + ((w3 >> (8 as u64)) | hibit);

    let r0 = this.r0;
    let r1 = this.r1;
    let r2 = this.r2;
    let r3 = this.r3;
    let r4 = this.r4;
    let s1 = this.s1;
    let s2 = this.s2;
    let s3 = this.s3;
    let s4 = this.s4;

    let d0 = h0 * r0 + h1 * s4 + h2 * s3 + h3 * s2 + h4 * s1;
    let d1 = h0 * r1 + h1 * r0 + h2 * s4 + h3 * s3 + h4 * s2;
    let d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s4 + h4 * s3;
    let d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s4;
    let d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0;

    let c = d0 >> (26 as u64);
    h0 = d0 & mask26;
    d1 = d1 + c;
    c = d1 >> (26 as u64);
    h1 = d1 & mask26;
    d2 = d2 + c;
    c = d2 >> (26 as u64);
    h2 = d2 & mask26;
    d3 = d3 + c;
    c = d3 >> (26 as u64);
    h3 = d3 & mask26;
    d4 = d4 + c;
    c = d4 >> (26 as u64);
    h4 = d4 & mask26;
    h0 = h0 + c * (5 as u64);
    c = h0 >> (26 as u64);
    h0 = h0 & mask26;
    h1 = h1 + c;

    this.h0 = h0;
    this.h1 = h1;
    this.h2 = h2;
    this.h3 = h3;
    this.h4 = h4;
  }

  processPaddedBytes(data: u8*, len: isize, appendOne: bool): void {
    if (len <= 0 || (data as usize) == 0) return;
    let hibit = (1 as u64) << (24 as u64);
    let offset: isize = 0;
    while (offset + 16 <= len) {
      this.processBlock(
        loadLe32(data, offset),
        loadLe32(data, offset + 4),
        loadLe32(data, offset + 8),
        loadLe32(data, offset + 12),
        hibit
      );
      offset += 16;
    }
    let rem = len - offset;
    if (rem > 0) {
      let w0: u32 = 0 as u32;
      let w1: u32 = 0 as u32;
      let w2: u32 = 0 as u32;
      let w3: u32 = 0 as u32;
      for (let i: isize = 0; i < rem; i += 1) {
        let bv = data[offset + i] as u32;
        let wordIdx = i >> 2;
        let shift = ((i & 3) * 8) as u32;
        if (wordIdx == 0) w0 = w0 | (bv << shift);
        else if (wordIdx == 1) w1 = w1 | (bv << shift);
        else if (wordIdx == 2) w2 = w2 | (bv << shift);
        else w3 = w3 | (bv << shift);
      }
      if (appendOne) {
        let wordIdx = rem >> 2;
        let shift = ((rem & 3) * 8) as u32;
        let oneBit = (1 as u32) << shift;
        if (wordIdx == 0) w0 = w0 | oneBit;
        else if (wordIdx == 1) w1 = w1 | oneBit;
        else if (wordIdx == 2) w2 = w2 | oneBit;
        else w3 = w3 | oneBit;
        this.processBlock(w0, w1, w2, w3, 0 as u64);
      } else {
        this.processBlock(w0, w1, w2, w3, hibit);
      }
    }
  }

  // Finalizes h mod (2^130 - 5), adds s mod 2^128, and writes the 16-byte tag.
  finish(tagOut16: u8*): void {
    let mask26 = 0x3ffffff as u64;
    let h0 = this.h0;
    let h1 = this.h1;
    let h2 = this.h2;
    let h3 = this.h3;
    let h4 = this.h4;

    let c = h1 >> (26 as u64); h1 = h1 & mask26;
    h2 = h2 + c; c = h2 >> (26 as u64); h2 = h2 & mask26;
    h3 = h3 + c; c = h3 >> (26 as u64); h3 = h3 & mask26;
    h4 = h4 + c; c = h4 >> (26 as u64); h4 = h4 & mask26;
    h0 = h0 + c * (5 as u64); c = h0 >> (26 as u64); h0 = h0 & mask26;
    h1 = h1 + c;

    let g0 = h0 + (5 as u64); c = g0 >> (26 as u64); g0 = g0 & mask26;
    let g1 = h1 + c; c = g1 >> (26 as u64); g1 = g1 & mask26;
    let g2 = h2 + c; c = g2 >> (26 as u64); g2 = g2 & mask26;
    let g3 = h3 + c; c = g3 >> (26 as u64); g3 = g3 & mask26;
    let g4 = h4 + c - ((1 as u64) << (26 as u64));

    let mask = (g4 >> (63 as u64)) - (1 as u64);
    let nmask = ~mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);

    let mask32 = 0xffffffff as u64;
    let f0 = (h0 | (h1 << (26 as u64))) & mask32;
    let f1 = ((h1 >> (6 as u64)) | (h2 << (20 as u64))) & mask32;
    let f2 = ((h2 >> (12 as u64)) | (h3 << (14 as u64))) & mask32;
    let f3 = ((h3 >> (18 as u64)) | (h4 << (8 as u64))) & mask32;

    let t = f0 + (this.pad0 as u64);
    storeLe32(tagOut16, 0, (t & mask32) as u32);
    t = f1 + (this.pad1 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 4, (t & mask32) as u32);
    t = f2 + (this.pad2 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 8, (t & mask32) as u32);
    t = f3 + (this.pad3 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 12, (t & mask32) as u32);
  }

  finishEquals(expectedTag16: u8*): bool {
    let mask26 = 0x3ffffff as u64;
    let h0 = this.h0;
    let h1 = this.h1;
    let h2 = this.h2;
    let h3 = this.h3;
    let h4 = this.h4;

    let c = h1 >> (26 as u64); h1 = h1 & mask26;
    h2 = h2 + c; c = h2 >> (26 as u64); h2 = h2 & mask26;
    h3 = h3 + c; c = h3 >> (26 as u64); h3 = h3 & mask26;
    h4 = h4 + c; c = h4 >> (26 as u64); h4 = h4 & mask26;
    h0 = h0 + c * (5 as u64); c = h0 >> (26 as u64); h0 = h0 & mask26;
    h1 = h1 + c;

    let g0 = h0 + (5 as u64); c = g0 >> (26 as u64); g0 = g0 & mask26;
    let g1 = h1 + c; c = g1 >> (26 as u64); g1 = g1 & mask26;
    let g2 = h2 + c; c = g2 >> (26 as u64); g2 = g2 & mask26;
    let g3 = h3 + c; c = g3 >> (26 as u64); g3 = g3 & mask26;
    let g4 = h4 + c - ((1 as u64) << (26 as u64));

    let mask = (g4 >> (63 as u64)) - (1 as u64);
    let nmask = ~mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);

    let mask32 = 0xffffffff as u64;
    let f0 = (h0 | (h1 << (26 as u64))) & mask32;
    let f1 = ((h1 >> (6 as u64)) | (h2 << (20 as u64))) & mask32;
    let f2 = ((h2 >> (12 as u64)) | (h3 << (14 as u64))) & mask32;
    let f3 = ((h3 >> (18 as u64)) | (h4 << (8 as u64))) & mask32;

    let t = f0 + (this.pad0 as u64);
    let o0 = (t & mask32) as u32;
    t = f1 + (this.pad1 as u64) + (t >> (32 as u64));
    let o1 = (t & mask32) as u32;
    t = f2 + (this.pad2 as u64) + (t >> (32 as u64));
    let o2 = (t & mask32) as u32;
    t = f3 + (this.pad3 as u64) + (t >> (32 as u64));
    let o3 = (t & mask32) as u32;

    let diff = (o0 ^ loadLe32(expectedTag16, 0))
      | (o1 ^ loadLe32(expectedTag16, 4))
      | (o2 ^ loadLe32(expectedTag16, 8))
      | (o3 ^ loadLe32(expectedTag16, 12));
    return diff == (0 as u32);
  }
}

// RFC 8439 §2.5: Computes the 16-byte Poly1305 authentication tag.
export function poly1305Mac(key32: u8*, msg: u8*, msgLen: isize, tagOut16: u8*): void {
  if ((key32 as usize) == 0 || (tagOut16 as usize) == 0) return;
  let st = Poly1305.fromKey(key32);
  st.processPaddedBytes(msg, msgLen, true);
  st.finish(tagOut16);
}

// RFC 8439 §2.6: Derives a Poly1305 one-time key using ChaCha20 block counter = 0.
function initPoly1305ForAead(key32: u8*, nonce12: u8*): Poly1305 {
  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key32, 0);
  let s5 = loadLe32(key32, 4);
  let s6 = loadLe32(key32, 8);
  let s7 = loadLe32(key32, 12);
  let s8 = loadLe32(key32, 16);
  let s9 = loadLe32(key32, 20);
  let s10 = loadLe32(key32, 24);
  let s11 = loadLe32(key32, 28);
  let s12: u32 = 0 as u32;
  let s13 = loadLe32(nonce12, 0);
  let s14 = loadLe32(nonce12, 4);
  let s15 = loadLe32(nonce12, 8);

  let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
  let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
  let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
  let x12 = s12; let x13 = s13; let x14 = s14; let x15 = s15;

  for (let i = 0; i < 10; i += 1) {
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 16 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 12 as u32);
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 8 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 7 as u32);

    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 16 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 12 as u32);
    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 8 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 7 as u32);

    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 16 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 12 as u32);
    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 8 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 7 as u32);

    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 16 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 12 as u32);
    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 8 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 7 as u32);

    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 16 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 12 as u32);
    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 8 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 7 as u32);

    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 16 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 12 as u32);
    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 8 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 7 as u32);

    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 16 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 12 as u32);
    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 8 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 7 as u32);

    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 16 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 12 as u32);
    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 8 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 7 as u32);
  }

  return Poly1305.fromWords(
    x0 + s0,
    x1 + s1,
    x2 + s2,
    x3 + s3,
    x4 + s4,
    x5 + s5,
    x6 + s6,
    x7 + s7
  );
}

function feedAeadPoly1305(
  st: Poly1305,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  ctLen: isize
): Poly1305 {
  let safeAadLen = aadLen if aadLen > 0 && (aad as usize) != 0 else 0;
  let safeCtLen = ctLen if ctLen > 0 && (ciphertext as usize) != 0 else 0;
  st.processPaddedBytes(aad, safeAadLen, false);
  st.processPaddedBytes(ciphertext, safeCtLen, false);
  let uAad = safeAadLen as u64;
  let uCt = safeCtLen as u64;
  let mask32 = 0xffffffff as u64;
  st.processBlock(
    (uAad & mask32) as u32,
    (uAad >> (32 as u64)) as u32,
    (uCt & mask32) as u32,
    (uCt >> (32 as u64)) as u32,
    (1 as u64) << (24 as u64)
  );
  return st;
}

// RFC 8439 §2.8: ChaCha20-Poly1305 AEAD authenticated encryption.
// Safe in-place when `ciphertextOut == plaintext` (MAC is computed after encryption).
export function chacha20Poly1305Seal(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  plaintext: u8*,
  len: isize,
  ciphertextOut: u8*,
  tagOut16: u8*
): void {
  if ((key32 as usize) == 0 || (nonce12 as usize) == 0 || (tagOut16 as usize) == 0) return;
  chacha20Xor(key32, 1 as u32, nonce12, plaintext, ciphertextOut, len);
  let st = feedAeadPoly1305(initPoly1305ForAead(key32, nonce12), aad, aadLen, ciphertextOut, len);
  st.finish(tagOut16);
}

// RFC 8439 §2.8: ChaCha20-Poly1305 AEAD authenticated decryption.
// Verifies the 16-byte tag in constant time BEFORE decrypting; returns `false` on tamper
// without modifying `plaintextOut`. Safe in-place when `plaintextOut == ciphertext`.
export function chacha20Poly1305Open(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  len: isize,
  tag16: u8*,
  plaintextOut: u8*
): bool {
  if ((key32 as usize) == 0 || (nonce12 as usize) == 0 || (tag16 as usize) == 0) return false;
  let st = feedAeadPoly1305(initPoly1305ForAead(key32, nonce12), aad, aadLen, ciphertext, len);
  if (!st.finishEquals(tag16)) return false;
  chacha20Xor(key32, 1 as u32, nonce12, ciphertext, plaintextOut, len);
  return true;
}

// Volatile-safe zeroization barrier so dead-store elimination cannot erase secret wiping.
export function secureZeroBytes(dst: usize, len: usize): void {
  if (dst == 0 || len == 0) return;
  memZeroize(dst as u8*, len as isize);
}

// Owned secret byte buffer with explicit zeroize() and RAII close() support.
export class SecretBytes {
  data: u8*;
  len: isize;
  wiped: bool;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len;
    this.wiped = false;
  }

  static fromBytes(src: u8*, len: isize): SecretBytes {
    let n = len if len > 0 else 0;
    let buf = alloc((n if n > 0 else 1) as usize) as u8*;
    if (n > 0 && (src as usize) != 0) copyBytes(buf as usize, src as usize, n as usize);
    return new SecretBytes(buf, n);
  }

  zeroize(): void {
    if (!this.wiped && this.len > 0) {
      secureZeroBytes(this.data as usize, this.len as usize);
    }
    this.wiped = true;
  }

  close(): void {
    this.zeroize();
  }

  equalsConstantTime(other: SecretBytes): bool {
    if (this.len != other.len) return false;
    return constantTimeEqual(this.data, other.data, this.len);
  }
}
