// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation RFC 8446 TLS 1.3 Record & Handshake Layer + RFC-verified Crypto Primitives:
//   - FIPS 180-4 SHA-256 (streaming + one-shot)
//   - RFC 2104 HMAC-SHA-256
//   - RFC 5869 / RFC 8446 Section 7.1 HKDF-Extract & HKDF-Expand-Label ("tls13 ")
//   - RFC 8439 ChaCha20, Poly1305, and AEAD_CHACHA20_POLY1305
//   - RFC 8446 ClientHello / ServerHello / Key Schedule / Record Seal & Open
// Architecture-neutral across x86_64, AArch64 (byte-safe for Device memory), RISC-V32, and WASM.

import {
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
} from "../sys/core/types";
import {
  getBe16,
  getBe32,
  putBe16,
  putBe32,
} from "./netstack";

// --- TLS 1.3 Constants (RFC 8446) ---
export const TLS_REC_CHANGE_CIPHER_SPEC: i32 = 20;
export const TLS_REC_ALERT: i32 = 21;
export const TLS_REC_HANDSHAKE: i32 = 22;
export const TLS_REC_APPDATA: i32 = 23;

export const TLS_VERSION_12: i32 = 0x0303;
export const TLS_VERSION_13: i32 = 0x0304;
export const TLS_CIPHER_CHACHA20_POLY1305_SHA256: i32 = 0x1303;

export const TLS_HS_CLIENT_HELLO: i32 = 1;
export const TLS_HS_SERVER_HELLO: i32 = 2;
export const TLS_NAMED_GROUP_X25519: i32 = 0x001D;
export const TLS_EXT_SUPPORTED_VERSIONS: i32 = 0x002B;
export const TLS_EXT_KEY_SHARE: i32 = 0x0033;

export const TLS_STATE_INIT: i32 = 0;
export const TLS_STATE_CLIENT_HELLO: i32 = 1;
export const TLS_STATE_SERVER_HELLO: i32 = 2;
export const TLS_STATE_ESTABLISHED: i32 = 3;

const TLS_MAX_PLAINTEXT_LEN: i32 = 16384;
const TLS_AEAD_TAG_LEN: i32 = 16;

// --- Byte-safe helpers (unaligned / AArch64 Device-memory safe) ---

function copyBytes(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

function copyBytesOverlapSafe(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0 || dst == src) return;
  if (dst < src) {
    for (let i: i32 = 0; i < len; i++) {
      store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    }
  } else {
    let i: i32 = len - 1;
    while (i >= 0) {
      store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
      i -= 1;
    }
  }
}

function zeroBytes(dst: usize, len: i32): void {
  if (dst == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), 0 as u8);
  }
}

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

function getLe32U32(ptr: usize, off: i32): u32 {
  let b0: u32 = load<u8>(ptr + (off as usize)) as u32;
  let b1: u32 = load<u8>(ptr + ((off + 1) as usize)) as u32;
  let b2: u32 = load<u8>(ptr + ((off + 2) as usize)) as u32;
  let b3: u32 = load<u8>(ptr + ((off + 3) as usize)) as u32;
  return b0 | (b1 << (8 as u32)) | (b2 << (16 as u32)) | (b3 << (24 as u32));
}

function getLe32I64(ptr: usize, off: i32): i64 {
  let b0: i64 = load<u8>(ptr + (off as usize)) as i64;
  let b1: i64 = load<u8>(ptr + ((off + 1) as usize)) as i64;
  let b2: i64 = load<u8>(ptr + ((off + 2) as usize)) as i64;
  let b3: i64 = load<u8>(ptr + ((off + 3) as usize)) as i64;
  return b0 | (b1 << (8 as i64)) | (b2 << (16 as i64)) | (b3 << (24 as i64));
}

function putLe32U32(ptr: usize, off: i32, v: u32): void {
  store<u8>(ptr + (off as usize), (v & (0xFF as u32)) as u8);
  store<u8>(ptr + ((off + 1) as usize), ((v >> (8 as u32)) & (0xFF as u32)) as u8);
  store<u8>(ptr + ((off + 2) as usize), ((v >> (16 as u32)) & (0xFF as u32)) as u8);
  store<u8>(ptr + ((off + 3) as usize), ((v >> (24 as u32)) & (0xFF as u32)) as u8);
}

function putLe32I64(ptr: usize, off: i32, v: i64): void {
  store<u8>(ptr + (off as usize), (v & (0xFF as i64)) as u8);
  store<u8>(ptr + ((off + 1) as usize), ((v >> (8 as i64)) & (0xFF as i64)) as u8);
  store<u8>(ptr + ((off + 2) as usize), ((v >> (16 as i64)) & (0xFF as i64)) as u8);
  store<u8>(ptr + ((off + 3) as usize), ((v >> (24 as i64)) & (0xFF as i64)) as u8);
}

function putLe64I64(ptr: usize, off: i32, v: i64): void {
  let i: i32 = 0;
  while (i < 8) {
    store<u8>(ptr + ((off + i) as usize), ((v >> ((i * 8) as i64)) & (0xFF as i64)) as u8);
    i += 1;
  }
}

function rotr32(x: u32, n: i32): u32 {
  let s: u32 = (n & 31) as u32;
  if (s == (0 as u32)) return x;
  return (x >> s) | (x << ((32 as u32) - s));
}

function rotl32(x: u32, n: i32): u32 {
  let s: u32 = (n & 31) as u32;
  if (s == (0 as u32)) return x;
  return (x << s) | (x >> ((32 as u32) - s));
}

// ============================================================================
// 1. FIPS 180-4 SHA-256 (Streaming + One-Shot, Zero Heap Allocation)
// ============================================================================

export struct Sha256Ctx {
  h0: u32; h1: u32; h2: u32; h3: u32;
  h4: u32; h5: u32; h6: u32; h7: u32;
  b0: i64; b1: i64; b2: i64; b3: i64;
  b4: i64; b5: i64; b6: i64; b7: i64;
  totalBytes: i64;
  bufLen: i32;
  _pad: i32;
}

struct Sha256W {
  w0: u32;  w1: u32;  w2: u32;  w3: u32;  w4: u32;  w5: u32;  w6: u32;  w7: u32;
  w8: u32;  w9: u32;  w10: u32; w11: u32; w12: u32; w13: u32; w14: u32; w15: u32;
  w16: u32; w17: u32; w18: u32; w19: u32; w20: u32; w21: u32; w22: u32; w23: u32;
  w24: u32; w25: u32; w26: u32; w27: u32; w28: u32; w29: u32; w30: u32; w31: u32;
  w32: u32; w33: u32; w34: u32; w35: u32; w36: u32; w37: u32; w38: u32; w39: u32;
  w40: u32; w41: u32; w42: u32; w43: u32; w44: u32; w45: u32; w46: u32; w47: u32;
  w48: u32; w49: u32; w50: u32; w51: u32; w52: u32; w53: u32; w54: u32; w55: u32;
  w56: u32; w57: u32; w58: u32; w59: u32; w60: u32; w61: u32; w62: u32; w63: u32;
}

function sha256K(t: i32): u32 {
  if (t < 16) {
    if (t == 0)  return 0x428a2f98 as u32;
    if (t == 1)  return 0x71374491 as u32;
    if (t == 2)  return 0xb5c0fbcf as u32;
    if (t == 3)  return 0xe9b5dba5 as u32;
    if (t == 4)  return 0x3956c25b as u32;
    if (t == 5)  return 0x59f111f1 as u32;
    if (t == 6)  return 0x923f82a4 as u32;
    if (t == 7)  return 0xab1c5ed5 as u32;
    if (t == 8)  return 0xd807aa98 as u32;
    if (t == 9)  return 0x12835b01 as u32;
    if (t == 10) return 0x243185be as u32;
    if (t == 11) return 0x550c7dc3 as u32;
    if (t == 12) return 0x72be5d74 as u32;
    if (t == 13) return 0x80deb1fe as u32;
    if (t == 14) return 0x9bdc06a7 as u32;
    return 0xc19bf174 as u32;
  }
  if (t < 32) {
    if (t == 16) return 0xe49b69c1 as u32;
    if (t == 17) return 0xefbe4786 as u32;
    if (t == 18) return 0x0fc19dc6 as u32;
    if (t == 19) return 0x240ca1cc as u32;
    if (t == 20) return 0x2de92c6f as u32;
    if (t == 21) return 0x4a7484aa as u32;
    if (t == 22) return 0x5cb0a9dc as u32;
    if (t == 23) return 0x76f988da as u32;
    if (t == 24) return 0x983e5152 as u32;
    if (t == 25) return 0xa831c66d as u32;
    if (t == 26) return 0xb00327c8 as u32;
    if (t == 27) return 0xbf597fc7 as u32;
    if (t == 28) return 0xc6e00bf3 as u32;
    if (t == 29) return 0xd5a79147 as u32;
    if (t == 30) return 0x06ca6351 as u32;
    return 0x14292967 as u32;
  }
  if (t < 48) {
    if (t == 32) return 0x27b70a85 as u32;
    if (t == 33) return 0x2e1b2138 as u32;
    if (t == 34) return 0x4d2c6dfc as u32;
    if (t == 35) return 0x53380d13 as u32;
    if (t == 36) return 0x650a7354 as u32;
    if (t == 37) return 0x766a0abb as u32;
    if (t == 38) return 0x81c2c92e as u32;
    if (t == 39) return 0x92722c85 as u32;
    if (t == 40) return 0xa2bfe8a1 as u32;
    if (t == 41) return 0xa81a664b as u32;
    if (t == 42) return 0xc24b8b70 as u32;
    if (t == 43) return 0xc76c51a3 as u32;
    if (t == 44) return 0xd192e819 as u32;
    if (t == 45) return 0xd6990624 as u32;
    if (t == 46) return 0xf40e3585 as u32;
    return 0x106aa070 as u32;
  }
  if (t == 48) return 0x19a4c116 as u32;
  if (t == 49) return 0x1e376c08 as u32;
  if (t == 50) return 0x2748774c as u32;
  if (t == 51) return 0x34b0bcb5 as u32;
  if (t == 52) return 0x391c0cb3 as u32;
  if (t == 53) return 0x4ed8aa4a as u32;
  if (t == 54) return 0x5b9cca4f as u32;
  if (t == 55) return 0x682e6ff3 as u32;
  if (t == 56) return 0x748f82ee as u32;
  if (t == 57) return 0x78a5636f as u32;
  if (t == 58) return 0x84c87814 as u32;
  if (t == 59) return 0x8cc70208 as u32;
  if (t == 60) return 0x90befffa as u32;
  if (t == 61) return 0xa4506ceb as u32;
  if (t == 62) return 0xbef9a3f7 as u32;
  return 0xc67178f2 as u32;
}

function sha256Init(ctxPtr: usize): void {
  let ctx: Sha256Ctx = changetype<Sha256Ctx>(ctxPtr);
  ctx.h0 = 0x6a09e667 as u32;
  ctx.h1 = 0xbb67ae85 as u32;
  ctx.h2 = 0x3c6ef372 as u32;
  ctx.h3 = 0xa54ff53a as u32;
  ctx.h4 = 0x510e527f as u32;
  ctx.h5 = 0x9b05688c as u32;
  ctx.h6 = 0x1f83d9ab as u32;
  ctx.h7 = 0x5be0cd19 as u32;
  ctx.b0 = 0 as i64; ctx.b1 = 0 as i64; ctx.b2 = 0 as i64; ctx.b3 = 0 as i64;
  ctx.b4 = 0 as i64; ctx.b5 = 0 as i64; ctx.b6 = 0 as i64; ctx.b7 = 0 as i64;
  ctx.totalBytes = 0 as i64;
  ctx.bufLen = 0;
  ctx._pad = 0;
}

function sha256CopyCtx(dstPtr: usize, srcPtr: usize): void {
  copyBytes(dstPtr, srcPtr, sizeof(Sha256Ctx));
}

function sha256CompressBlock(ctxPtr: usize, blkPtr: usize): void {
  let ctx: Sha256Ctx = changetype<Sha256Ctx>(ctxPtr);
  let wBuf: Sha256W = Sha256W {
    w0: 0 as u32, w1: 0 as u32, w2: 0 as u32, w3: 0 as u32,
    w4: 0 as u32, w5: 0 as u32, w6: 0 as u32, w7: 0 as u32,
    w8: 0 as u32, w9: 0 as u32, w10: 0 as u32, w11: 0 as u32,
    w12: 0 as u32, w13: 0 as u32, w14: 0 as u32, w15: 0 as u32,
    w16: 0 as u32, w17: 0 as u32, w18: 0 as u32, w19: 0 as u32,
    w20: 0 as u32, w21: 0 as u32, w22: 0 as u32, w23: 0 as u32,
    w24: 0 as u32, w25: 0 as u32, w26: 0 as u32, w27: 0 as u32,
    w28: 0 as u32, w29: 0 as u32, w30: 0 as u32, w31: 0 as u32,
    w32: 0 as u32, w33: 0 as u32, w34: 0 as u32, w35: 0 as u32,
    w36: 0 as u32, w37: 0 as u32, w38: 0 as u32, w39: 0 as u32,
    w40: 0 as u32, w41: 0 as u32, w42: 0 as u32, w43: 0 as u32,
    w44: 0 as u32, w45: 0 as u32, w46: 0 as u32, w47: 0 as u32,
    w48: 0 as u32, w49: 0 as u32, w50: 0 as u32, w51: 0 as u32,
    w52: 0 as u32, w53: 0 as u32, w54: 0 as u32, w55: 0 as u32,
    w56: 0 as u32, w57: 0 as u32, w58: 0 as u32, w59: 0 as u32,
    w60: 0 as u32, w61: 0 as u32, w62: 0 as u32, w63: 0 as u32,
  };
  let wp: usize = (&wBuf.w0) as usize;

  for (let t: i32 = 0; t < 16; t++) {
    let word: u32 = getBe32(blkPtr, t * 4) as u32;
    store<u32>(wp + ((t * 4) as usize), word);
  }
  for (let t: i32 = 16; t < 64; t++) {
    let wm15: u32 = load<u32>(wp + (((t - 15) * 4) as usize));
    let wm2: u32 = load<u32>(wp + (((t - 2) * 4) as usize));
    let wm16: u32 = load<u32>(wp + (((t - 16) * 4) as usize));
    let wm7: u32 = load<u32>(wp + (((t - 7) * 4) as usize));
    let s0: u32 = rotr32(wm15, 7) ^ rotr32(wm15, 18) ^ (wm15 >> (3 as u32));
    let s1: u32 = rotr32(wm2, 17) ^ rotr32(wm2, 19) ^ (wm2 >> (10 as u32));
    store<u32>(wp + ((t * 4) as usize), wm16 + s0 + wm7 + s1);
  }

  let a: u32 = ctx.h0;
  let b: u32 = ctx.h1;
  let c: u32 = ctx.h2;
  let d: u32 = ctx.h3;
  let e: u32 = ctx.h4;
  let f: u32 = ctx.h5;
  let g: u32 = ctx.h6;
  let h: u32 = ctx.h7;

  for (let t: i32 = 0; t < 64; t++) {
    let wt: u32 = load<u32>(wp + ((t * 4) as usize));
    let bigS1: u32 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    let ch: u32 = (e & f) ^ ((~e) & g);
    let temp1: u32 = h + bigS1 + ch + sha256K(t) + wt;
    let bigS0: u32 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    let maj: u32 = (a & b) ^ (a & c) ^ (b & c);
    let temp2: u32 = bigS0 + maj;

    h = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  ctx.h0 = ctx.h0 + a;
  ctx.h1 = ctx.h1 + b;
  ctx.h2 = ctx.h2 + c;
  ctx.h3 = ctx.h3 + d;
  ctx.h4 = ctx.h4 + e;
  ctx.h5 = ctx.h5 + f;
  ctx.h6 = ctx.h6 + g;
  ctx.h7 = ctx.h7 + h;
}

function sha256Update(ctxPtr: usize, dataPtr: usize, len: i32): void {
  if (dataPtr == 0 || len <= 0) return;
  let ctx: Sha256Ctx = changetype<Sha256Ctx>(ctxPtr);
  let blkPtr: usize = (&ctx.b0) as usize;
  let off: i32 = 0;
  ctx.totalBytes = ctx.totalBytes + (len as i64);

  if (ctx.bufLen > 0) {
    let take: i32 = 64 - ctx.bufLen;
    if (len < take) take = len;
    copyBytes(blkPtr + (ctx.bufLen as usize), dataPtr, take);
    ctx.bufLen = ctx.bufLen + take;
    off += take;
    if (ctx.bufLen == 64) {
      sha256CompressBlock(ctxPtr, blkPtr);
      ctx.bufLen = 0;
    }
  }

  while (off + 64 <= len) {
    sha256CompressBlock(ctxPtr, dataPtr + (off as usize));
    off += 64;
  }

  if (off < len) {
    let rem: i32 = len - off;
    copyBytes(blkPtr, dataPtr + (off as usize), rem);
    ctx.bufLen = rem;
  }
}

function sha256UpdateByte(ctxPtr: usize, bVal: i32): void {
  let ctx: Sha256Ctx = changetype<Sha256Ctx>(ctxPtr);
  let blkPtr: usize = (&ctx.b0) as usize;
  ctx.totalBytes = ctx.totalBytes + (1 as i64);
  store<u8>(blkPtr + (ctx.bufLen as usize), (bVal & 0xFF) as u8);
  ctx.bufLen = ctx.bufLen + 1;
  if (ctx.bufLen == 64) {
    sha256CompressBlock(ctxPtr, blkPtr);
    ctx.bufLen = 0;
  }
}

function sha256Final(ctxPtr: usize, out32Ptr: usize): void {
  if (out32Ptr == 0) return;
  let ctx: Sha256Ctx = changetype<Sha256Ctx>(ctxPtr);
  let blkPtr: usize = (&ctx.b0) as usize;
  let totalBits: i64 = ctx.totalBytes * (8 as i64);
  let mask32: i64 = (((1 as i64) << (32 as i64)) - (1 as i64));

  store<u8>(blkPtr + (ctx.bufLen as usize), 0x80 as u8);
  ctx.bufLen = ctx.bufLen + 1;

  if (ctx.bufLen > 56) {
    zeroBytes(blkPtr + (ctx.bufLen as usize), 64 - ctx.bufLen);
    sha256CompressBlock(ctxPtr, blkPtr);
    zeroBytes(blkPtr, 56);
  } else {
    zeroBytes(blkPtr + (ctx.bufLen as usize), 56 - ctx.bufLen);
  }

  putBe32(blkPtr, 56, ((totalBits >> (32 as i64)) & mask32) as i32);
  putBe32(blkPtr, 60, (totalBits & mask32) as i32);
  sha256CompressBlock(ctxPtr, blkPtr);

  putBe32(out32Ptr, 0, ctx.h0 as i32);
  putBe32(out32Ptr, 4, ctx.h1 as i32);
  putBe32(out32Ptr, 8, ctx.h2 as i32);
  putBe32(out32Ptr, 12, ctx.h3 as i32);
  putBe32(out32Ptr, 16, ctx.h4 as i32);
  putBe32(out32Ptr, 20, ctx.h5 as i32);
  putBe32(out32Ptr, 24, ctx.h6 as i32);
  putBe32(out32Ptr, 28, ctx.h7 as i32);
}

// Compute FIPS 180-4 SHA-256 digest of `len` bytes at `dataPtr` into `out32Ptr` (32 bytes).
export function sha256(dataPtr: usize, len: i32, out32Ptr: usize): void {
  if (out32Ptr == 0) return;
  let ctx: Sha256Ctx = Sha256Ctx {
    h0: 0 as u32, h1: 0 as u32, h2: 0 as u32, h3: 0 as u32,
    h4: 0 as u32, h5: 0 as u32, h6: 0 as u32, h7: 0 as u32,
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
    totalBytes: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let ctxPtr: usize = (&ctx.h0) as usize;
  sha256Init(ctxPtr);
  if (dataPtr != 0 && len > 0) {
    sha256Update(ctxPtr, dataPtr, len);
  }
  sha256Final(ctxPtr, out32Ptr);
}

// ============================================================================
// 2. RFC 2104 HMAC-SHA-256 & RFC 5869 / RFC 8446 HKDF
// ============================================================================

struct Buf64 {
  b0: i64; b1: i64; b2: i64; b3: i64;
  b4: i64; b5: i64; b6: i64; b7: i64;
}

function hmacPreparePad(keyPtr: usize, keyLen: i32, padPtr: usize, xorByte: i32): void {
  zeroBytes(padPtr, 64);
  if (keyPtr != 0 && keyLen > 0) {
    if (keyLen > 64) {
      sha256(keyPtr, keyLen, padPtr);
    } else {
      copyBytes(padPtr, keyPtr, keyLen);
    }
  }
  for (let i: i32 = 0; i < 64; i++) {
    let v: i32 = (load<u8>(padPtr + (i as usize)) as i32) ^ xorByte;
    store<u8>(padPtr + (i as usize), v as u8);
  }
}

// Compute RFC 2104 HMAC-SHA-256 into `out32Ptr` (32 bytes).
export function hmacSha256(
  keyPtr: usize,
  keyLen: i32,
  dataPtr: usize,
  dataLen: i32,
  out32Ptr: usize
): void {
  if (out32Ptr == 0) return;
  let padBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let padPtr: usize = (&padBuf.b0) as usize;
  let innerBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let innerPtr: usize = (&innerBuf.b0) as usize;

  hmacPreparePad(keyPtr, keyLen, padPtr, 0x36);
  let ctx: Sha256Ctx = Sha256Ctx {
    h0: 0 as u32, h1: 0 as u32, h2: 0 as u32, h3: 0 as u32,
    h4: 0 as u32, h5: 0 as u32, h6: 0 as u32, h7: 0 as u32,
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
    totalBytes: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let ctxPtr: usize = (&ctx.h0) as usize;
  sha256Init(ctxPtr);
  sha256Update(ctxPtr, padPtr, 64);
  if (dataPtr != 0 && dataLen > 0) {
    sha256Update(ctxPtr, dataPtr, dataLen);
  }
  sha256Final(ctxPtr, innerPtr);

  hmacPreparePad(keyPtr, keyLen, padPtr, 0x5c);
  sha256Init(ctxPtr);
  sha256Update(ctxPtr, padPtr, 64);
  sha256Update(ctxPtr, innerPtr, 32);
  sha256Final(ctxPtr, out32Ptr);
}

// Compute RFC 5869 HKDF-Extract(salt, ikm) -> 32-byte PRK at `outPrk32Ptr`.
export function hkdfExtract(
  saltPtr: usize,
  saltLen: i32,
  ikmPtr: usize,
  ikmLen: i32,
  outPrk32Ptr: usize
): void {
  if (outPrk32Ptr == 0) return;
  if (saltPtr == 0 || saltLen <= 0) {
    let zSalt: Buf64 = Buf64 {
      b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
      b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
    };
    let zPtr: usize = (&zSalt.b0) as usize;
    hmacSha256(zPtr, 32, ikmPtr, ikmLen, outPrk32Ptr);
  } else {
    hmacSha256(saltPtr, saltLen, ikmPtr, ikmLen, outPrk32Ptr);
  }
}

// Compute RFC 8446 Section 7.1 HKDF-Expand-Label using streaming HMAC-SHA-256 (zero dynamic alloc).
// Prepends "tls13 " (6 bytes) to `labelPtr[0..labelLen]`.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function hkdfExpandLabel(
  prk32Ptr: usize,
  labelPtr: usize,
  labelLen: i32,
  ctxPtr: usize,
  ctxLen: i32,
  outPtr: usize,
  outLen: i32
): i32 {
  if (prk32Ptr == 0 || outPtr == 0 || outLen < 0 || outLen > 255 * 32) return KERR_INVAL;
  if (labelLen < 0 || labelLen > 249 || ctxLen < 0 || ctxLen > 255) return KERR_INVAL;
  if (labelLen > 0 && labelPtr == 0) return KERR_INVAL;
  if (ctxLen > 0 && ctxPtr == 0) return KERR_INVAL;
  if (outLen == 0) return KERR_OK;

  let ipadBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let ipadPtr: usize = (&ipadBuf.b0) as usize;
  let opadBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let opadPtr: usize = (&opadBuf.b0) as usize;
  hmacPreparePad(prk32Ptr, 32, ipadPtr, 0x36);
  hmacPreparePad(prk32Ptr, 32, opadPtr, 0x5c);

  let tPrevBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let tPrevPtr: usize = (&tPrevBuf.b0) as usize;
  let innerBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let innerPtr: usize = (&innerBuf.b0) as usize;
  let ctx: Sha256Ctx = Sha256Ctx {
    h0: 0 as u32, h1: 0 as u32, h2: 0 as u32, h3: 0 as u32,
    h4: 0 as u32, h5: 0 as u32, h6: 0 as u32, h7: 0 as u32,
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
    totalBytes: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let ctxPtr2: usize = (&ctx.h0) as usize;
  sha256Init(ctxPtr2);

  let tPrevLen: i32 = 0;
  let written: i32 = 0;
  let blockIdx: i32 = 1;

  while (written < outLen) {
    sha256Init(ctxPtr2);
    sha256Update(ctxPtr2, ipadPtr, 64);
    if (tPrevLen > 0) {
      sha256Update(ctxPtr2, tPrevPtr, tPrevLen);
    }
    // HkdfLabel = uint16 length || opaque label<7..255> || opaque context<0..255>
    sha256UpdateByte(ctxPtr2, (outLen >> 8) & 0xFF);
    sha256UpdateByte(ctxPtr2, outLen & 0xFF);
    sha256UpdateByte(ctxPtr2, 6 + labelLen);
    // "tls13 " = 0x74 0x6c 0x73 0x31 0x33 0x20
    sha256UpdateByte(ctxPtr2, 0x74);
    sha256UpdateByte(ctxPtr2, 0x6c);
    sha256UpdateByte(ctxPtr2, 0x73);
    sha256UpdateByte(ctxPtr2, 0x31);
    sha256UpdateByte(ctxPtr2, 0x33);
    sha256UpdateByte(ctxPtr2, 0x20);
    if (labelLen > 0) {
      sha256Update(ctxPtr2, labelPtr, labelLen);
    }
    sha256UpdateByte(ctxPtr2, ctxLen);
    if (ctxLen > 0) {
      sha256Update(ctxPtr2, ctxPtr, ctxLen);
    }
    sha256UpdateByte(ctxPtr2, blockIdx);
    sha256Final(ctxPtr2, innerPtr);

    sha256Init(ctxPtr2);
    sha256Update(ctxPtr2, opadPtr, 64);
    sha256Update(ctxPtr2, innerPtr, 32);
    sha256Final(ctxPtr2, tPrevPtr);
    tPrevLen = 32;

    let take: i32 = outLen - written;
    if (take > 32) take = 32;
    copyBytes(outPtr + (written as usize), tPrevPtr, take);
    written += take;
    blockIdx += 1;
  }

  return KERR_OK;
}

// ============================================================================
// 3. RFC 8439 ChaCha20, Poly1305 & AEAD_CHACHA20_POLY1305
// ============================================================================

struct ChaChaState {
  s0: u32;  s1: u32;  s2: u32;  s3: u32;
  s4: u32;  s5: u32;  s6: u32;  s7: u32;
  s8: u32;  s9: u32;  s10: u32; s11: u32;
  s12: u32; s13: u32; s14: u32; s15: u32;
}

function chachaQR(st: ChaChaState, aIdx: i32, bIdx: i32, cIdx: i32, dIdx: i32): void {
  let p: usize = (&st.s0) as usize;
  let a: u32 = load<u32>(p + ((aIdx * 4) as usize));
  let b: u32 = load<u32>(p + ((bIdx * 4) as usize));
  let c: u32 = load<u32>(p + ((cIdx * 4) as usize));
  let d: u32 = load<u32>(p + ((dIdx * 4) as usize));

  a = a + b; d = rotl32(d ^ a, 16);
  c = c + d; b = rotl32(b ^ c, 12);
  a = a + b; d = rotl32(d ^ a, 8);
  c = c + d; b = rotl32(b ^ c, 7);

  store<u32>(p + ((aIdx * 4) as usize), a);
  store<u32>(p + ((bIdx * 4) as usize), b);
  store<u32>(p + ((cIdx * 4) as usize), c);
  store<u32>(p + ((dIdx * 4) as usize), d);
}

// Generate a 64-byte RFC 8439 Section 2.3 ChaCha20 keystream block into `out64Ptr`.
export function chacha20Block(
  key32Ptr: usize,
  counter: u32,
  nonce12Ptr: usize,
  out64Ptr: usize
): void {
  if (key32Ptr == 0 || nonce12Ptr == 0 || out64Ptr == 0) return;

  let init: ChaChaState = ChaChaState {
    s0: 0x61707865 as u32,
    s1: 0x3320646e as u32,
    s2: 0x79622d32 as u32,
    s3: 0x6b206574 as u32,
    s4: getLe32U32(key32Ptr, 0),
    s5: getLe32U32(key32Ptr, 4),
    s6: getLe32U32(key32Ptr, 8),
    s7: getLe32U32(key32Ptr, 12),
    s8: getLe32U32(key32Ptr, 16),
    s9: getLe32U32(key32Ptr, 20),
    s10: getLe32U32(key32Ptr, 24),
    s11: getLe32U32(key32Ptr, 28),
    s12: counter,
    s13: getLe32U32(nonce12Ptr, 0),
    s14: getLe32U32(nonce12Ptr, 4),
    s15: getLe32U32(nonce12Ptr, 8),
  };

  let x: ChaChaState = ChaChaState {
    s0: init.s0, s1: init.s1, s2: init.s2, s3: init.s3,
    s4: init.s4, s5: init.s5, s6: init.s6, s7: init.s7,
    s8: init.s8, s9: init.s9, s10: init.s10, s11: init.s11,
    s12: init.s12, s13: init.s13, s14: init.s14, s15: init.s15,
  };

  for (let i: i32 = 0; i < 10; i++) {
    // Column rounds
    chachaQR(x, 0, 4, 8, 12);
    chachaQR(x, 1, 5, 9, 13);
    chachaQR(x, 2, 6, 10, 14);
    chachaQR(x, 3, 7, 11, 15);
    // Diagonal rounds
    chachaQR(x, 0, 5, 10, 15);
    chachaQR(x, 1, 6, 11, 12);
    chachaQR(x, 2, 7, 8, 13);
    chachaQR(x, 3, 4, 9, 14);
  }

  let initPtr: usize = (&init.s0) as usize;
  let xPtr: usize = (&x.s0) as usize;
  for (let i: i32 = 0; i < 16; i++) {
    let w: u32 = load<u32>(xPtr + ((i * 4) as usize)) + load<u32>(initPtr + ((i * 4) as usize));
    putLe32U32(out64Ptr, i * 4, w);
  }
}

struct Poly1305Ctx {
  r0: i64; r1: i64; r2: i64; r3: i64; r4: i64;
  s1: i64; s2: i64; s3: i64; s4: i64;
  h0: i64; h1: i64; h2: i64; h3: i64; h4: i64;
  k0: i64; k1: i64; k2: i64; k3: i64;
  b0: i64; b1: i64;
  bufLen: i32;
  _pad: i32;
}

function poly1305Init(ctxPtr: usize, key32Ptr: usize): void {
  let ctx: Poly1305Ctx = changetype<Poly1305Ctx>(ctxPtr);
  let rb: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let rPtr: usize = (&rb.b0) as usize;
  copyBytes(rPtr, key32Ptr, 16);

  // Clamp r per RFC 8439 Section 2.5
  store<u8>(rPtr + (3 as usize), (load<u8>(rPtr + (3 as usize)) & (15 as u8)));
  store<u8>(rPtr + (7 as usize), (load<u8>(rPtr + (7 as usize)) & (15 as u8)));
  store<u8>(rPtr + (11 as usize), (load<u8>(rPtr + (11 as usize)) & (15 as u8)));
  store<u8>(rPtr + (15 as usize), (load<u8>(rPtr + (15 as usize)) & (15 as u8)));
  store<u8>(rPtr + (4 as usize), (load<u8>(rPtr + (4 as usize)) & (252 as u8)));
  store<u8>(rPtr + (8 as usize), (load<u8>(rPtr + (8 as usize)) & (252 as u8)));
  store<u8>(rPtr + (12 as usize), (load<u8>(rPtr + (12 as usize)) & (252 as u8)));

  let t0: i64 = getLe32I64(rPtr, 0);
  let t1: i64 = getLe32I64(rPtr, 4);
  let t2: i64 = getLe32I64(rPtr, 8);
  let t3: i64 = getLe32I64(rPtr, 12);
  let mask26: i64 = 0x3ffffff as i64;

  ctx.r0 = t0 & mask26;
  ctx.r1 = ((t0 >> (26 as i64)) | (t1 << (6 as i64))) & mask26;
  ctx.r2 = ((t1 >> (20 as i64)) | (t2 << (12 as i64))) & mask26;
  ctx.r3 = ((t2 >> (14 as i64)) | (t3 << (18 as i64))) & mask26;
  ctx.r4 = (t3 >> (8 as i64)) & mask26;

  ctx.s1 = ctx.r1 * (5 as i64);
  ctx.s2 = ctx.r2 * (5 as i64);
  ctx.s3 = ctx.r3 * (5 as i64);
  ctx.s4 = ctx.r4 * (5 as i64);

  ctx.h0 = 0 as i64;
  ctx.h1 = 0 as i64;
  ctx.h2 = 0 as i64;
  ctx.h3 = 0 as i64;
  ctx.h4 = 0 as i64;

  ctx.k0 = getLe32I64(key32Ptr, 16);
  ctx.k1 = getLe32I64(key32Ptr, 20);
  ctx.k2 = getLe32I64(key32Ptr, 24);
  ctx.k3 = getLe32I64(key32Ptr, 28);

  ctx.b0 = 0 as i64;
  ctx.b1 = 0 as i64;
  ctx.bufLen = 0;
  ctx._pad = 0;
}

function poly1305ProcessBlock(ctxPtr: usize, blkPtr: usize, nBytes: i32): void {
  let ctx: Poly1305Ctx = changetype<Poly1305Ctx>(ctxPtr);
  let pad: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let p: usize = (&pad.b0) as usize;
  copyBytes(p, blkPtr, nBytes);
  store<u8>(p + (nBytes as usize), 1 as u8);

  let m0: i64 = getLe32I64(p, 0);
  let m1: i64 = getLe32I64(p, 4);
  let m2: i64 = getLe32I64(p, 8);
  let m3: i64 = getLe32I64(p, 12);
  let hibit: i64 = load<u8>(p + (16 as usize)) as i64;
  let mask26: i64 = 0x3ffffff as i64;

  let h0: i64 = ctx.h0 + (m0 & mask26);
  let h1: i64 = ctx.h1 + (((m0 >> (26 as i64)) | (m1 << (6 as i64))) & mask26);
  let h2: i64 = ctx.h2 + (((m1 >> (20 as i64)) | (m2 << (12 as i64))) & mask26);
  let h3: i64 = ctx.h3 + (((m2 >> (14 as i64)) | (m3 << (18 as i64))) & mask26);
  let h4: i64 = ctx.h4 + ((m3 >> (8 as i64)) | (hibit << (24 as i64)));

  let d0: i64 = h0 * ctx.r0 + h1 * ctx.s4 + h2 * ctx.s3 + h3 * ctx.s2 + h4 * ctx.s1;
  let d1: i64 = h0 * ctx.r1 + h1 * ctx.r0 + h2 * ctx.s4 + h3 * ctx.s3 + h4 * ctx.s2;
  let d2: i64 = h0 * ctx.r2 + h1 * ctx.r1 + h2 * ctx.r0 + h3 * ctx.s4 + h4 * ctx.s3;
  let d3: i64 = h0 * ctx.r3 + h1 * ctx.r2 + h2 * ctx.r1 + h3 * ctx.r0 + h4 * ctx.s4;
  let d4: i64 = h0 * ctx.r4 + h1 * ctx.r3 + h2 * ctx.r2 + h3 * ctx.r1 + h4 * ctx.r0;

  let c: i64 = d0 >> (26 as i64); h0 = d0 & mask26; d1 = d1 + c;
  c = d1 >> (26 as i64); h1 = d1 & mask26; d2 = d2 + c;
  c = d2 >> (26 as i64); h2 = d2 & mask26; d3 = d3 + c;
  c = d3 >> (26 as i64); h3 = d3 & mask26; d4 = d4 + c;
  c = d4 >> (26 as i64); h4 = d4 & mask26; h0 = h0 + c * (5 as i64);
  c = h0 >> (26 as i64); h0 = h0 & mask26; h1 = h1 + c;

  ctx.h0 = h0;
  ctx.h1 = h1;
  ctx.h2 = h2;
  ctx.h3 = h3;
  ctx.h4 = h4;
}

function poly1305Update(ctxPtr: usize, dataPtr: usize, len: i32): void {
  if (dataPtr == 0 || len <= 0) return;
  let ctx: Poly1305Ctx = changetype<Poly1305Ctx>(ctxPtr);
  let blkPtr: usize = (&ctx.b0) as usize;
  let off: i32 = 0;

  if (ctx.bufLen > 0) {
    let take: i32 = 16 - ctx.bufLen;
    if (len < take) take = len;
    copyBytes(blkPtr + (ctx.bufLen as usize), dataPtr, take);
    ctx.bufLen = ctx.bufLen + take;
    off += take;
    if (ctx.bufLen == 16) {
      poly1305ProcessBlock(ctxPtr, blkPtr, 16);
      ctx.bufLen = 0;
    }
  }

  while (off + 16 <= len) {
    poly1305ProcessBlock(ctxPtr, dataPtr + (off as usize), 16);
    off += 16;
  }

  if (off < len) {
    let rem: i32 = len - off;
    copyBytes(blkPtr, dataPtr + (off as usize), rem);
    ctx.bufLen = rem;
  }
}

function poly1305UpdateZeros(ctxPtr: usize, count: i32): void {
  if (count <= 0) return;
  let z: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let zPtr: usize = (&z.b0) as usize;
  let rem: i32 = count;
  while (rem > 0) {
    let chunk: i32 = rem > 64 ? 64 : rem;
    poly1305Update(ctxPtr, zPtr, chunk);
    rem -= chunk;
  }
}

function poly1305Final(ctxPtr: usize, out16Ptr: usize): void {
  let ctx: Poly1305Ctx = changetype<Poly1305Ctx>(ctxPtr);
  if (ctx.bufLen > 0) {
    let blkPtr: usize = (&ctx.b0) as usize;
    poly1305ProcessBlock(ctxPtr, blkPtr, ctx.bufLen);
    ctx.bufLen = 0;
  }

  let mask26: i64 = 0x3ffffff as i64;
  let mask32: i64 = (((1 as i64) << (32 as i64)) - (1 as i64));

  let h0: i64 = ctx.h0;
  let h1: i64 = ctx.h1;
  let h2: i64 = ctx.h2;
  let h3: i64 = ctx.h3;
  let h4: i64 = ctx.h4;

  let c: i64 = h1 >> (26 as i64); h1 = h1 & mask26; h2 = h2 + c;
  c = h2 >> (26 as i64); h2 = h2 & mask26; h3 = h3 + c;
  c = h3 >> (26 as i64); h3 = h3 & mask26; h4 = h4 + c;
  c = h4 >> (26 as i64); h4 = h4 & mask26; h0 = h0 + c * (5 as i64);
  c = h0 >> (26 as i64); h0 = h0 & mask26; h1 = h1 + c;

  // Compute g = h + 5 - 2^130 to conditionally select in constant time
  let g0: i64 = h0 + (5 as i64); c = g0 >> (26 as i64); g0 = g0 & mask26;
  let g1: i64 = h1 + c; c = g1 >> (26 as i64); g1 = g1 & mask26;
  let g2: i64 = h2 + c; c = g2 >> (26 as i64); g2 = g2 & mask26;
  let g3: i64 = h3 + c; c = g3 >> (26 as i64); g3 = g3 & mask26;
  let g4: i64 = h4 + c - ((1 as i64) << (26 as i64));

  // If g4 < 0, h < 2^130 - 5 so keep h (mask = -1); else select g (mask = 0)
  let mask: i64 = g4 >> (63 as i64);
  let gMask: i64 = ~mask;
  h0 = (h0 & mask) | (g0 & gMask);
  h1 = (h1 & mask) | (g1 & gMask);
  h2 = (h2 & mask) | (g2 & gMask);
  h3 = (h3 & mask) | (g3 & gMask);
  h4 = (h4 & mask) | (g4 & gMask);

  // Pack 26-bit limbs back to 4 x 32-bit words mod 2^128 and add s
  let f0: i64 = (h0 | (h1 << (26 as i64))) & mask32;
  let f1: i64 = ((h1 >> (6 as i64)) | (h2 << (20 as i64))) & mask32;
  let f2: i64 = ((h2 >> (12 as i64)) | (h3 << (14 as i64))) & mask32;
  let f3: i64 = ((h3 >> (18 as i64)) | (h4 << (8 as i64))) & mask32;

  f0 = f0 + ctx.k0;
  f1 = f1 + (f0 >> (32 as i64));
  f0 = f0 & mask32;

  f1 = f1 + ctx.k1;
  f2 = f2 + (f1 >> (32 as i64));
  f1 = f1 & mask32;

  f2 = f2 + ctx.k2;
  f3 = f3 + (f2 >> (32 as i64));
  f2 = f2 & mask32;

  f3 = (f3 + ctx.k3) & mask32;

  putLe32I64(out16Ptr, 0, f0);
  putLe32I64(out16Ptr, 4, f1);
  putLe32I64(out16Ptr, 8, f2);
  putLe32I64(out16Ptr, 12, f3);
}

// Compute RFC 8439 Section 2.5 Poly1305 16-byte MAC into `out16Ptr`.
export function poly1305Mac(
  key32Ptr: usize,
  dataPtr: usize,
  len: i32,
  out16Ptr: usize
): void {
  if (key32Ptr == 0 || out16Ptr == 0 || len < 0) return;
  if (len > 0 && dataPtr == 0) return;
  let ctx: Poly1305Ctx = Poly1305Ctx {
    r0: 0 as i64, r1: 0 as i64, r2: 0 as i64, r3: 0 as i64, r4: 0 as i64,
    s1: 0 as i64, s2: 0 as i64, s3: 0 as i64, s4: 0 as i64,
    h0: 0 as i64, h1: 0 as i64, h2: 0 as i64, h3: 0 as i64, h4: 0 as i64,
    k0: 0 as i64, k1: 0 as i64, k2: 0 as i64, k3: 0 as i64,
    b0: 0 as i64, b1: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let ctxPtr: usize = (&ctx.r0) as usize;
  poly1305Init(ctxPtr, key32Ptr);
  if (len > 0) {
    poly1305Update(ctxPtr, dataPtr, len);
  }
  poly1305Final(ctxPtr, out16Ptr);
}

function chacha20XorStream(
  key32Ptr: usize,
  initCounter: u32,
  nonce12Ptr: usize,
  inPtr: usize,
  len: i32,
  outPtr: usize
): void {
  let ks: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let ksPtr: usize = (&ks.b0) as usize;
  let off: i32 = 0;
  let ctr: u32 = initCounter;
  while (off < len) {
    chacha20Block(key32Ptr, ctr, nonce12Ptr, ksPtr);
    let chunk: i32 = len - off;
    if (chunk > 64) chunk = 64;
    for (let i: i32 = 0; i < chunk; i++) {
      let p: u8 = load<u8>(inPtr + ((off + i) as usize));
      let k: u8 = load<u8>(ksPtr + (i as usize));
      store<u8>(outPtr + ((off + i) as usize), p ^ k);
    }
    off += chunk;
    ctr = ctr + (1 as u32);
  }
}

function aeadComputePolyTag(
  otk32Ptr: usize,
  aadPtr: usize,
  aadLen: i32,
  ctPtr: usize,
  ctLen: i32,
  outTag16Ptr: usize
): void {
  let ctx: Poly1305Ctx = Poly1305Ctx {
    r0: 0 as i64, r1: 0 as i64, r2: 0 as i64, r3: 0 as i64, r4: 0 as i64,
    s1: 0 as i64, s2: 0 as i64, s3: 0 as i64, s4: 0 as i64,
    h0: 0 as i64, h1: 0 as i64, h2: 0 as i64, h3: 0 as i64, h4: 0 as i64,
    k0: 0 as i64, k1: 0 as i64, k2: 0 as i64, k3: 0 as i64,
    b0: 0 as i64, b1: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let ctxPtr: usize = (&ctx.r0) as usize;
  poly1305Init(ctxPtr, otk32Ptr);
  if (aadLen > 0) {
    poly1305Update(ctxPtr, aadPtr, aadLen);
    let padAad: i32 = (16 - (aadLen & 15)) & 15;
    if (padAad > 0) poly1305UpdateZeros(ctxPtr, padAad);
  }
  if (ctLen > 0) {
    poly1305Update(ctxPtr, ctPtr, ctLen);
    let padCt: i32 = (16 - (ctLen & 15)) & 15;
    if (padCt > 0) poly1305UpdateZeros(ctxPtr, padCt);
  }
  let lensBuf: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let lensPtr: usize = (&lensBuf.b0) as usize;
  putLe64I64(lensPtr, 0, aadLen as i64);
  putLe64I64(lensPtr, 8, ctLen as i64);
  poly1305Update(ctxPtr, lensPtr, 16);
  poly1305Final(ctxPtr, outTag16Ptr);
}

// RFC 8439 Section 2.8 AEAD_CHACHA20_POLY1305 Seal.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function chacha20Poly1305Seal(
  key32Ptr: usize,
  nonce12Ptr: usize,
  aadPtr: usize,
  aadLen: i32,
  ptPtr: usize,
  ptLen: i32,
  ctOutPtr: usize,
  tag16OutPtr: usize
): i32 {
  if (key32Ptr == 0 || nonce12Ptr == 0 || tag16OutPtr == 0 || aadLen < 0 || ptLen < 0) {
    return KERR_INVAL;
  }
  if (aadLen > 0 && aadPtr == 0) return KERR_INVAL;
  if (ptLen > 0 && (ptPtr == 0 || ctOutPtr == 0)) return KERR_INVAL;

  let otkBlock: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let otkPtr: usize = (&otkBlock.b0) as usize;
  chacha20Block(key32Ptr, 0 as u32, nonce12Ptr, otkPtr);

  if (ptLen > 0) {
    chacha20XorStream(key32Ptr, 1 as u32, nonce12Ptr, ptPtr, ptLen, ctOutPtr);
  }
  aeadComputePolyTag(otkPtr, aadPtr, aadLen, ctOutPtr, ptLen, tag16OutPtr);
  return KERR_OK;
}

// RFC 8439 Section 2.8 AEAD_CHACHA20_POLY1305 Open with constant-time tag verification.
// Returns KERR_OK (0) on success, KERR_PERM on authentication failure, or KERR_INVAL on bad args.
export function chacha20Poly1305Open(
  key32Ptr: usize,
  nonce12Ptr: usize,
  aadPtr: usize,
  aadLen: i32,
  ctPtr: usize,
  ctLen: i32,
  tag16Ptr: usize,
  ptOutPtr: usize
): i32 {
  if (key32Ptr == 0 || nonce12Ptr == 0 || tag16Ptr == 0 || aadLen < 0 || ctLen < 0) {
    return KERR_INVAL;
  }
  if (aadLen > 0 && aadPtr == 0) return KERR_INVAL;
  if (ctLen > 0 && (ctPtr == 0 || ptOutPtr == 0)) return KERR_INVAL;

  let otkBlock: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let otkPtr: usize = (&otkBlock.b0) as usize;
  chacha20Block(key32Ptr, 0 as u32, nonce12Ptr, otkPtr);

  let calcTag: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let calcTagPtr: usize = (&calcTag.b0) as usize;
  aeadComputePolyTag(otkPtr, aadPtr, aadLen, ctPtr, ctLen, calcTagPtr);

  let diff: i32 = 0;
  for (let i: i32 = 0; i < 16; i++) {
    diff = diff | ((load<u8>(calcTagPtr + (i as usize)) as i32) ^ (load<u8>(tag16Ptr + (i as usize)) as i32));
  }
  if (diff != 0) return KERR_PERM;

  if (ctLen > 0) {
    chacha20XorStream(key32Ptr, 1 as u32, nonce12Ptr, ctPtr, ctLen, ptOutPtr);
  }
  return KERR_OK;
}

// ============================================================================
// 4. RFC 8446 TLS 1.3 Session & Record Layer
// ============================================================================

export struct Tls13Session {
  isServer: i32;
  state: i32;
  cipherSuite: i32;
  _pad0: i32;
  writeSeq: i64;
  readSeq: i64;
  writeKeyPtr: usize;
  writeIvPtr: usize;
  readKeyPtr: usize;
  readIvPtr: usize;
  clientRandPtr: usize;
  serverRandPtr: usize;
  transcriptCtxPtr: usize;
  scratchPtr: usize;
}

const TLS_SCRATCH_BYTES: i32 = 256;

export function tls13RequiredBytes(): usize {
  let hdr: i32 = align8I32(sizeof(Tls13Session));
  let ctxBytes: i32 = align8I32(sizeof(Sha256Ctx));
  // writeKey(32) + writeIv(16) + readKey(32) + readIv(16) + clientRand(32) + serverRand(32) = 160
  return (hdr + 160 + ctxBytes + TLS_SCRATCH_BYTES) as usize;
}

export function tls13InitAt(memPtr: usize, isServer: i32): i32 {
  if (memPtr == 0) return KERR_INVAL;
  let totalBytes: i32 = tls13RequiredBytes() as i32;
  zeroBytes(memPtr, totalBytes);

  let hdr: i32 = align8I32(sizeof(Tls13Session));
  let ctxBytes: i32 = align8I32(sizeof(Sha256Ctx));
  let base: usize = memPtr + (hdr as usize);

  let sess: Tls13Session = changetype<Tls13Session>(memPtr);
  sess.isServer = isServer != 0 ? 1 : 0;
  sess.state = TLS_STATE_INIT;
  sess.cipherSuite = TLS_CIPHER_CHACHA20_POLY1305_SHA256;
  sess.writeSeq = 0 as i64;
  sess.readSeq = 0 as i64;
  sess.writeKeyPtr = base;
  sess.writeIvPtr = base + (32 as usize);
  sess.readKeyPtr = base + (48 as usize);
  sess.readIvPtr = base + (80 as usize);
  sess.clientRandPtr = base + (96 as usize);
  sess.serverRandPtr = base + (128 as usize);
  sess.transcriptCtxPtr = base + (160 as usize);
  sess.scratchPtr = base + ((160 + ctxBytes) as usize);

  sha256Init(sess.transcriptCtxPtr);
  return KERR_OK;
}

function putBe24(bufPtr: usize, off: i32, val: i32): void {
  store<u8>(bufPtr + (off as usize), ((val >> 16) & 0xFF) as u8);
  store<u8>(bufPtr + ((off + 1) as usize), ((val >> 8) & 0xFF) as u8);
  store<u8>(bufPtr + ((off + 2) as usize), (val & 0xFF) as u8);
}

function getBe24(bufPtr: usize, off: i32): i32 {
  return (
    ((load<u8>(bufPtr + (off as usize)) as i32) << 16) |
    ((load<u8>(bufPtr + ((off + 1) as usize)) as i32) << 8) |
    (load<u8>(bufPtr + ((off + 2) as usize)) as i32)
  );
}

// Build a TLS 1.3 ClientHello TLSPlaintext record (101 bytes) with TLS_CHACHA20_POLY1305_SHA256
// and X25519 key_share + supported_versions(0x0304) extensions.
// Returns total TLS record byte length (101), or negative KERR_*.
export function tls13BuildClientHello(
  sessPtr: usize,
  clientRand32Ptr: usize,
  pubKey32Ptr: usize,
  outRecPtr: usize,
  outCap: i32
): i32 {
  if (sessPtr == 0 || clientRand32Ptr == 0 || pubKey32Ptr == 0 || outRecPtr == 0) {
    return KERR_INVAL;
  }
  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.isServer != 0 || sess.state != TLS_STATE_INIT) return KERR_INVAL;

  // Body = 2(legacy_ver) + 32(random) + 1(sid_len=0) + 4(ciphers) + 2(comp) + 2(ext_len) + 49(exts) = 92
  let bodyLen: i32 = 92;
  let hsLen: i32 = 4 + bodyLen; // 96
  let recLen: i32 = 5 + hsLen;  // 101
  if (outCap < recLen) return KERR_NOSPC;

  // TLSPlaintext header (5 bytes)
  store<u8>(outRecPtr + (0 as usize), TLS_REC_HANDSHAKE as u8);
  putBe16(outRecPtr, 1, 0x0301);
  putBe16(outRecPtr, 3, hsLen);

  // Handshake header (4 bytes)
  let hsPtr: usize = outRecPtr + (5 as usize);
  store<u8>(hsPtr + (0 as usize), TLS_HS_CLIENT_HELLO as u8);
  putBe24(hsPtr, 1, bodyLen);

  let p: usize = hsPtr + (4 as usize);
  putBe16(p, 0, TLS_VERSION_12);
  copyBytes(p + (2 as usize), clientRand32Ptr, 32);
  copyBytes(sess.clientRandPtr, clientRand32Ptr, 32);
  store<u8>(p + (34 as usize), 0 as u8); // legacy_session_id len = 0

  // cipher_suites: len=2, 0x1303
  putBe16(p, 35, 2);
  putBe16(p, 37, TLS_CIPHER_CHACHA20_POLY1305_SHA256);

  // legacy_compression_methods: len=1, null=0
  store<u8>(p + (39 as usize), 1 as u8);
  store<u8>(p + (40 as usize), 0 as u8);

  // extensions total len = 49
  putBe16(p, 41, 49);
  let ext: usize = p + (43 as usize);
  // 1) supported_versions (0x002b), extLen=3, listLen=2, TLS 1.3 (0x0304)
  putBe16(ext, 0, TLS_EXT_SUPPORTED_VERSIONS);
  putBe16(ext, 2, 3);
  store<u8>(ext + (4 as usize), 2 as u8);
  putBe16(ext, 5, TLS_VERSION_13);

  // 2) key_share (0x0033), extLen=38, client_shares_len=36, group=x25519(0x001d), key_len=32
  putBe16(ext, 7, TLS_EXT_KEY_SHARE);
  putBe16(ext, 9, 38);
  putBe16(ext, 11, 36);
  putBe16(ext, 13, TLS_NAMED_GROUP_X25519);
  putBe16(ext, 15, 32);
  copyBytes(ext + (17 as usize), pubKey32Ptr, 32);

  sha256Update(sess.transcriptCtxPtr, hsPtr, hsLen);
  sess.state = TLS_STATE_CLIENT_HELLO;
  return recLen;
}

// Parse & validate an incoming TLS 1.3 ClientHello record on the server session,
// extracting the client's 32-byte X25519 key_share into `outClientPub32Ptr`.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function tls13ProcessClientHello(
  sessPtr: usize,
  recPtr: usize,
  recLen: i32,
  outClientPub32Ptr: usize
): i32 {
  if (sessPtr == 0 || recPtr == 0 || outClientPub32Ptr == 0) return KERR_INVAL;
  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.isServer == 0 || sess.state != TLS_STATE_INIT) return KERR_INVAL;
  if (recLen < 5 + 4 + 39) return KERR_INVAL;

  if ((load<u8>(recPtr + (0 as usize)) as i32) != TLS_REC_HANDSHAKE) return KERR_INVAL;
  let recVer: i32 = getBe16(recPtr, 1);
  if (recVer != 0x0301 && recVer != TLS_VERSION_12) return KERR_INVAL;
  let recPayloadLen: i32 = getBe16(recPtr, 3);
  if (recPayloadLen < 4 + 39 || 5 + recPayloadLen > recLen) return KERR_INVAL;

  let hsPtr: usize = recPtr + (5 as usize);
  if ((load<u8>(hsPtr + (0 as usize)) as i32) != TLS_HS_CLIENT_HELLO) return KERR_INVAL;
  let bodyLen: i32 = getBe24(hsPtr, 1);
  if (4 + bodyLen != recPayloadLen) return KERR_INVAL;

  let body: usize = hsPtr + (4 as usize);
  if (getBe16(body, 0) != TLS_VERSION_12) return KERR_INVAL;
  let off: i32 = 34;
  if (off >= bodyLen) return KERR_INVAL;
  let sidLen: i32 = load<u8>(body + (off as usize)) as i32;
  off += 1 + sidLen;
  if (off + 2 > bodyLen) return KERR_INVAL;

  let csLen: i32 = getBe16(body, off);
  off += 2;
  if (csLen < 2 || (csLen & 1) != 0 || off + csLen > bodyLen) return KERR_INVAL;
  let hasCipher: i32 = 0;
  for (let i: i32 = 0; i < csLen; i += 2) {
    if (getBe16(body, off + i) == TLS_CIPHER_CHACHA20_POLY1305_SHA256) {
      hasCipher = 1;
    }
  }
  if (hasCipher == 0) return KERR_INVAL;
  off += csLen;

  if (off >= bodyLen) return KERR_INVAL;
  let compLen: i32 = load<u8>(body + (off as usize)) as i32;
  off += 1 + compLen;
  if (compLen < 1 || off + 2 > bodyLen) return KERR_INVAL;

  let extsLen: i32 = getBe16(body, off);
  off += 2;
  if (off + extsLen > bodyLen) return KERR_INVAL;
  let extsEnd: i32 = off + extsLen;

  let hasTls13: i32 = 0;
  let hasKeyShare: i32 = 0;
  while (off + 4 <= extsEnd) {
    let extType: i32 = getBe16(body, off);
    let extLen: i32 = getBe16(body, off + 2);
    off += 4;
    if (off + extLen > extsEnd) return KERR_INVAL;

    if (extType == TLS_EXT_SUPPORTED_VERSIONS) {
      if (extLen < 3) return KERR_INVAL;
      let vLen: i32 = load<u8>(body + (off as usize)) as i32;
      if (1 + vLen > extLen || (vLen & 1) != 0) return KERR_INVAL;
      for (let i: i32 = 0; i < vLen; i += 2) {
        if (getBe16(body, off + 1 + i) == TLS_VERSION_13) {
          hasTls13 = 1;
        }
      }
    } else if (extType == TLS_EXT_KEY_SHARE) {
      if (extLen < 2) return KERR_INVAL;
      let sharesLen: i32 = getBe16(body, off);
      if (2 + sharesLen > extLen) return KERR_INVAL;
      let sOff: i32 = off + 2;
      let sEnd: i32 = sOff + sharesLen;
      while (sOff + 4 <= sEnd) {
        let grp: i32 = getBe16(body, sOff);
        let kLen: i32 = getBe16(body, sOff + 2);
        sOff += 4;
        if (sOff + kLen > sEnd) return KERR_INVAL;
        if (grp == TLS_NAMED_GROUP_X25519 && kLen == 32) {
          copyBytes(outClientPub32Ptr, body + (sOff as usize), 32);
          hasKeyShare = 1;
        }
        sOff += kLen;
      }
    }
    off += extLen;
  }

  if (hasTls13 == 0 || hasKeyShare == 0) return KERR_INVAL;

  copyBytes(sess.clientRandPtr, body + (2 as usize), 32);
  sha256Update(sess.transcriptCtxPtr, hsPtr, recPayloadLen);
  sess.state = TLS_STATE_CLIENT_HELLO;
  return KERR_OK;
}

// Build a TLS 1.3 ServerHello TLSPlaintext record (95 bytes).
// Returns total TLS record byte length (95), or negative KERR_*.
export function tls13BuildServerHello(
  sessPtr: usize,
  serverRand32Ptr: usize,
  serverPub32Ptr: usize,
  outRecPtr: usize,
  outCap: i32
): i32 {
  if (sessPtr == 0 || serverRand32Ptr == 0 || serverPub32Ptr == 0 || outRecPtr == 0) {
    return KERR_INVAL;
  }
  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.isServer == 0 || sess.state != TLS_STATE_CLIENT_HELLO) return KERR_INVAL;

  // Body = 2(legacy_ver) + 32(random) + 1(sid_echo=0) + 2(cipher) + 1(comp=0) + 2(ext_len) + 46(exts) = 86
  let bodyLen: i32 = 86;
  let hsLen: i32 = 4 + bodyLen; // 90
  let recLen: i32 = 5 + hsLen;  // 95
  if (outCap < recLen) return KERR_NOSPC;

  store<u8>(outRecPtr + (0 as usize), TLS_REC_HANDSHAKE as u8);
  putBe16(outRecPtr, 1, TLS_VERSION_12);
  putBe16(outRecPtr, 3, hsLen);

  let hsPtr: usize = outRecPtr + (5 as usize);
  store<u8>(hsPtr + (0 as usize), TLS_HS_SERVER_HELLO as u8);
  putBe24(hsPtr, 1, bodyLen);

  let p: usize = hsPtr + (4 as usize);
  putBe16(p, 0, TLS_VERSION_12);
  copyBytes(p + (2 as usize), serverRand32Ptr, 32);
  copyBytes(sess.serverRandPtr, serverRand32Ptr, 32);
  store<u8>(p + (34 as usize), 0 as u8); // legacy_session_id_echo len = 0
  putBe16(p, 35, TLS_CIPHER_CHACHA20_POLY1305_SHA256);
  store<u8>(p + (37 as usize), 0 as u8); // legacy_compression_method = 0

  // extensions total len = 46
  putBe16(p, 38, 46);
  let ext: usize = p + (40 as usize);
  // 1) supported_versions (0x002b), extLen=2, selected_version=0x0304
  putBe16(ext, 0, TLS_EXT_SUPPORTED_VERSIONS);
  putBe16(ext, 2, 2);
  putBe16(ext, 4, TLS_VERSION_13);

  // 2) key_share (0x0033), extLen=36, group=x25519(0x001d), key_len=32
  putBe16(ext, 6, TLS_EXT_KEY_SHARE);
  putBe16(ext, 8, 36);
  putBe16(ext, 10, TLS_NAMED_GROUP_X25519);
  putBe16(ext, 12, 32);
  copyBytes(ext + (14 as usize), serverPub32Ptr, 32);

  sha256Update(sess.transcriptCtxPtr, hsPtr, hsLen);
  sess.state = TLS_STATE_SERVER_HELLO;
  return recLen;
}

// Parse & validate an incoming TLS 1.3 ServerHello record on the client session,
// extracting the server's 32-byte X25519 key_share into `outServerPub32Ptr`.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function tls13ProcessServerHello(
  sessPtr: usize,
  recPtr: usize,
  recLen: i32,
  outServerPub32Ptr: usize
): i32 {
  if (sessPtr == 0 || recPtr == 0 || outServerPub32Ptr == 0) return KERR_INVAL;
  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.isServer != 0 || sess.state != TLS_STATE_CLIENT_HELLO) return KERR_INVAL;
  if (recLen < 5 + 4 + 38) return KERR_INVAL;

  if ((load<u8>(recPtr + (0 as usize)) as i32) != TLS_REC_HANDSHAKE) return KERR_INVAL;
  let recVer: i32 = getBe16(recPtr, 1);
  if (recVer != TLS_VERSION_12 && recVer != 0x0301) return KERR_INVAL;
  let recPayloadLen: i32 = getBe16(recPtr, 3);
  if (recPayloadLen < 4 + 38 || 5 + recPayloadLen > recLen) return KERR_INVAL;

  let hsPtr: usize = recPtr + (5 as usize);
  if ((load<u8>(hsPtr + (0 as usize)) as i32) != TLS_HS_SERVER_HELLO) return KERR_INVAL;
  let bodyLen: i32 = getBe24(hsPtr, 1);
  if (4 + bodyLen != recPayloadLen) return KERR_INVAL;

  let body: usize = hsPtr + (4 as usize);
  if (getBe16(body, 0) != TLS_VERSION_12) return KERR_INVAL;
  let off: i32 = 34;
  if (off >= bodyLen) return KERR_INVAL;
  let sidLen: i32 = load<u8>(body + (off as usize)) as i32;
  off += 1 + sidLen;
  if (off + 5 > bodyLen) return KERR_INVAL;

  if (getBe16(body, off) != TLS_CIPHER_CHACHA20_POLY1305_SHA256) return KERR_INVAL;
  if ((load<u8>(body + ((off + 2) as usize)) as i32) != 0) return KERR_INVAL;
  off += 3;

  let extsLen: i32 = getBe16(body, off);
  off += 2;
  if (off + extsLen > bodyLen) return KERR_INVAL;
  let extsEnd: i32 = off + extsLen;

  let hasTls13: i32 = 0;
  let hasKeyShare: i32 = 0;
  while (off + 4 <= extsEnd) {
    let extType: i32 = getBe16(body, off);
    let extLen: i32 = getBe16(body, off + 2);
    off += 4;
    if (off + extLen > extsEnd) return KERR_INVAL;

    if (extType == TLS_EXT_SUPPORTED_VERSIONS) {
      if (extLen != 2) return KERR_INVAL;
      if (getBe16(body, off) == TLS_VERSION_13) {
        hasTls13 = 1;
      }
    } else if (extType == TLS_EXT_KEY_SHARE) {
      if (extLen < 4) return KERR_INVAL;
      let grp: i32 = getBe16(body, off);
      let kLen: i32 = getBe16(body, off + 2);
      if (4 + kLen > extLen) return KERR_INVAL;
      if (grp == TLS_NAMED_GROUP_X25519 && kLen == 32) {
        copyBytes(outServerPub32Ptr, body + ((off + 4) as usize), 32);
        hasKeyShare = 1;
      }
    }
    off += extLen;
  }

  if (hasTls13 == 0 || hasKeyShare == 0) return KERR_INVAL;

  copyBytes(sess.serverRandPtr, body + (2 as usize), 32);
  sha256Update(sess.transcriptCtxPtr, hsPtr, recPayloadLen);
  sess.state = TLS_STATE_SERVER_HELLO;
  return KERR_OK;
}

// Derive RFC 8446 Section 7.1 / 7.3 traffic keys & IVs from transcript hash + 32-byte ECDHE shared secret.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function tls13DeriveTrafficKeys(sessPtr: usize, sharedSecret32Ptr: usize): i32 {
  if (sessPtr == 0 || sharedSecret32Ptr == 0) return KERR_INVAL;
  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.state != TLS_STATE_SERVER_HELLO) return KERR_INVAL;

  // Snapshot transcript SHA-256 digest without mutating running transcriptCtx
  let snapCtx: Sha256Ctx = Sha256Ctx {
    h0: 0 as u32, h1: 0 as u32, h2: 0 as u32, h3: 0 as u32,
    h4: 0 as u32, h5: 0 as u32, h6: 0 as u32, h7: 0 as u32,
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
    totalBytes: 0 as i64,
    bufLen: 0,
    _pad: 0,
  };
  let snapPtr: usize = (&snapCtx.h0) as usize;
  sha256CopyCtx(snapPtr, sess.transcriptCtxPtr);

  let s: usize = sess.scratchPtr;
  // Scratch layout (256 bytes):
  // [0..31]:   transcriptHash
  // [32..63]:  emptyHash
  // [64..95]:  zeros32
  // [96..127]: secretA (early -> handshake -> master)
  // [128..159]: secretB (derived)
  // [160..191]: clientTrafficSecret
  // [192..223]: serverTrafficSecret
  let thPtr: usize = s;
  let ehPtr: usize = s + (32 as usize);
  let zPtr: usize = s + (64 as usize);
  let secAPtr: usize = s + (96 as usize);
  let secBPtr: usize = s + (128 as usize);
  let cTraffPtr: usize = s + (160 as usize);
  let sTraffPtr: usize = s + (192 as usize);

  sha256Final(snapPtr, thPtr);
  sha256(0 as usize, 0, ehPtr);
  zeroBytes(zPtr, 32);

  // early_secret = HKDF-Extract(0, 0_32)
  hkdfExtract(zPtr, 32, zPtr, 32, secAPtr);
  // derived = Derive-Secret(early_secret, "derived", "")
  let rc: i32 = hkdfExpandLabel(secAPtr, "derived" as usize, 7, ehPtr, 32, secBPtr, 32);
  if (rc != KERR_OK) return rc;

  // handshake_secret = HKDF-Extract(derived, shared_secret)
  hkdfExtract(secBPtr, 32, sharedSecret32Ptr, 32, secAPtr);
  // derived2 = Derive-Secret(handshake_secret, "derived", "")
  rc = hkdfExpandLabel(secAPtr, "derived" as usize, 7, ehPtr, 32, secBPtr, 32);
  if (rc != KERR_OK) return rc;

  // master_secret = HKDF-Extract(derived2, 0_32)
  hkdfExtract(secBPtr, 32, zPtr, 32, secAPtr);

  // client_application_traffic_secret_0 & server_application_traffic_secret_0
  rc = hkdfExpandLabel(secAPtr, "c ap traffic" as usize, 12, thPtr, 32, cTraffPtr, 32);
  if (rc != KERR_OK) return rc;
  rc = hkdfExpandLabel(secAPtr, "s ap traffic" as usize, 12, thPtr, 32, sTraffPtr, 32);
  if (rc != KERR_OK) return rc;

  if (sess.isServer == 0) {
    rc = hkdfExpandLabel(cTraffPtr, "key" as usize, 3, 0 as usize, 0, sess.writeKeyPtr, 32);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(cTraffPtr, "iv" as usize, 2, 0 as usize, 0, sess.writeIvPtr, 12);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(sTraffPtr, "key" as usize, 3, 0 as usize, 0, sess.readKeyPtr, 32);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(sTraffPtr, "iv" as usize, 2, 0 as usize, 0, sess.readIvPtr, 12);
    if (rc != KERR_OK) return rc;
  } else {
    rc = hkdfExpandLabel(sTraffPtr, "key" as usize, 3, 0 as usize, 0, sess.writeKeyPtr, 32);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(sTraffPtr, "iv" as usize, 2, 0 as usize, 0, sess.writeIvPtr, 12);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(cTraffPtr, "key" as usize, 3, 0 as usize, 0, sess.readKeyPtr, 32);
    if (rc != KERR_OK) return rc;
    rc = hkdfExpandLabel(cTraffPtr, "iv" as usize, 2, 0 as usize, 0, sess.readIvPtr, 12);
    if (rc != KERR_OK) return rc;
  }

  sess.writeSeq = 0 as i64;
  sess.readSeq = 0 as i64;
  sess.state = TLS_STATE_ESTABLISHED;
  return KERR_OK;
}

function tls13MakeNonce(iv12Ptr: usize, seq: i64, outNonce12Ptr: usize): void {
  for (let i: i32 = 0; i < 4; i++) {
    store<u8>(outNonce12Ptr + (i as usize), load<u8>(iv12Ptr + (i as usize)));
  }
  for (let i: i32 = 0; i < 8; i++) {
    let shift: i64 = ((7 - i) * 8) as i64;
    let seqByte: u8 = ((seq >> shift) & (0xFF as i64)) as u8;
    let ivByte: u8 = load<u8>(iv12Ptr + ((4 + i) as usize));
    store<u8>(outNonce12Ptr + ((4 + i) as usize), ivByte ^ seqByte);
  }
}

// Encrypt application data into an RFC 8446 TLSCiphertext record at `outRecPtr`.
// Appends inner content type 23 (application_data), 16-byte Poly1305 tag, and increments `writeSeq`.
// Returns total TLSCiphertext record byte length (5 + ptLen + 1 + 16), or negative KERR_*.
export function tls13EncryptAppData(
  sessPtr: usize,
  ptPtr: usize,
  ptLen: i32,
  outRecPtr: usize,
  outCap: i32
): i32 {
  if (sessPtr == 0 || outRecPtr == 0 || ptLen < 0 || ptLen > TLS_MAX_PLAINTEXT_LEN) {
    return KERR_INVAL;
  }
  if (ptLen > 0 && ptPtr == 0) return KERR_INVAL;

  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.state != TLS_STATE_ESTABLISHED) return KERR_INVAL;

  let innerLen: i32 = ptLen + 1 + TLS_AEAD_TAG_LEN;
  let totalLen: i32 = 5 + innerLen;
  if (outCap < totalLen) return KERR_NOSPC;

  // Copy plaintext first (overlap-safe) before writing header at outRecPtr[0..4]
  let payloadPtr: usize = outRecPtr + (5 as usize);
  if (ptLen > 0) {
    copyBytesOverlapSafe(payloadPtr, ptPtr, ptLen);
  }
  store<u8>(payloadPtr + (ptLen as usize), TLS_REC_APPDATA as u8);

  // Outer 5-byte TLSCiphertext header (serves as AEAD AAD)
  store<u8>(outRecPtr + (0 as usize), TLS_REC_APPDATA as u8);
  putBe16(outRecPtr, 1, TLS_VERSION_12);
  putBe16(outRecPtr, 3, innerLen);

  let noncePtr: usize = sess.scratchPtr;
  tls13MakeNonce(sess.writeIvPtr, sess.writeSeq, noncePtr);

  let rc: i32 = chacha20Poly1305Seal(
    sess.writeKeyPtr,
    noncePtr,
    outRecPtr,
    5,
    payloadPtr,
    ptLen + 1,
    payloadPtr,
    payloadPtr + ((ptLen + 1) as usize)
  );
  if (rc != KERR_OK) return rc;

  sess.writeSeq = sess.writeSeq + (1 as i64);
  return totalLen;
}

// Verify, authenticate, and decrypt an RFC 8446 TLSCiphertext record into `outPtPtr`.
// Verifies 5-byte record header AAD & 16-byte Poly1305 tag before writing any plaintext,
// strips inner content type 23 and trailing zero padding, and increments `readSeq`.
// Returns decrypted plaintext byte length (>= 0) on success, KERR_PERM on auth failure, or KERR_*.
export function tls13DecryptAppData(
  sessPtr: usize,
  recPtr: usize,
  recLen: i32,
  outPtPtr: usize,
  outCap: i32
): i32 {
  if (sessPtr == 0 || recPtr == 0 || outCap < 0) return KERR_INVAL;
  if (outCap > 0 && outPtPtr == 0) return KERR_INVAL;

  let sess: Tls13Session = changetype<Tls13Session>(sessPtr);
  if (sess.state != TLS_STATE_ESTABLISHED) return KERR_INVAL;
  if (recLen < 5 + 1 + TLS_AEAD_TAG_LEN) return KERR_INVAL;

  if ((load<u8>(recPtr + (0 as usize)) as i32) != TLS_REC_APPDATA) return KERR_PERM;
  if (getBe16(recPtr, 1) != TLS_VERSION_12) return KERR_PERM;
  let innerLen: i32 = getBe16(recPtr, 3);
  if (innerLen < 1 + TLS_AEAD_TAG_LEN || innerLen > TLS_MAX_PLAINTEXT_LEN + 256 + TLS_AEAD_TAG_LEN) {
    return KERR_INVAL;
  }
  if (5 + innerLen > recLen) return KERR_INVAL;

  let ctWithTypeLen: i32 = innerLen - TLS_AEAD_TAG_LEN;
  let ctPtr: usize = recPtr + (5 as usize);
  let tagPtr: usize = ctPtr + (ctWithTypeLen as usize);

  let noncePtr: usize = sess.scratchPtr;
  tls13MakeNonce(sess.readIvPtr, sess.readSeq, noncePtr);

  // 1. Verify Poly1305 tag over AAD (5B) || ciphertext BEFORE exposing any plaintext
  let otkBlock: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let otkPtr: usize = (&otkBlock.b0) as usize;
  chacha20Block(sess.readKeyPtr, 0 as u32, noncePtr, otkPtr);

  let calcTag: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let calcTagPtr: usize = (&calcTag.b0) as usize;
  aeadComputePolyTag(otkPtr, recPtr, 5, ctPtr, ctWithTypeLen, calcTagPtr);

  let diff: i32 = 0;
  for (let i: i32 = 0; i < 16; i++) {
    diff = diff | ((load<u8>(calcTagPtr + (i as usize)) as i32) ^ (load<u8>(tagPtr + (i as usize)) as i32));
  }
  if (diff != 0) return KERR_PERM;

  // 2. Scan backwards from the end of decrypted inner plaintext to strip zero padding & find ContentType
  let ks: Buf64 = Buf64 {
    b0: 0 as i64, b1: 0 as i64, b2: 0 as i64, b3: 0 as i64,
    b4: 0 as i64, b5: 0 as i64, b6: 0 as i64, b7: 0 as i64,
  };
  let ksPtr: usize = (&ks.b0) as usize;
  let cachedBlkIdx: i32 = -1;
  let contentType: i32 = 0;
  let contentIdx: i32 = -1;
  let pos: i32 = ctWithTypeLen - 1;
  while (pos >= 0) {
    let blkIdx: i32 = pos >> 6;
    if (blkIdx != cachedBlkIdx) {
      chacha20Block(sess.readKeyPtr, (1 + blkIdx) as u32, noncePtr, ksPtr);
      cachedBlkIdx = blkIdx;
    }
    let ptByte: i32 = ((load<u8>(ctPtr + (pos as usize)) as i32) ^ (load<u8>(ksPtr + ((pos & 63) as usize)) as i32)) & 0xFF;
    if (ptByte != 0) {
      contentType = ptByte;
      contentIdx = pos;
      break;
    }
    pos -= 1;
  }

  if (contentIdx < 0 || contentType != TLS_REC_APPDATA) return KERR_PERM;
  if (outCap < contentIdx) return KERR_NOSPC;

  // 3. Decrypt exact plaintext bytes [0..contentIdx-1] into caller's `outPtPtr`
  if (contentIdx > 0) {
    chacha20XorStream(sess.readKeyPtr, 1 as u32, noncePtr, ctPtr, contentIdx, outPtPtr);
  }

  sess.readSeq = sess.readSeq + (1 as i64);
  return contentIdx;
}
