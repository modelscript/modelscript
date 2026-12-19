// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC cryptographic primitives (`@modelscript/std/crypto`): SHA-256 (FIPS 180-4),
// HMAC-SHA256 (RFC 2104 / RFC 4231), and constant-time digest comparison.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

const SHA256_BLOCK_SIZE: isize = 64;
const SHA256_DIGEST_SIZE: isize = 32;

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

function bytesToLowerHex(data: u8*, len: isize): StringView {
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

  updateView(sv: StringView): void {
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

export function sha256View(sv: StringView, out32: u8*): void {
  sha256(sv.data, sv.len, out32);
}

export function sha256Hex(sv: StringView): StringView {
  let digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  sha256View(sv, digest);
  return bytesToLowerHex(digest, SHA256_DIGEST_SIZE);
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
}

export function hmacSha256View(key: StringView, msg: StringView, out32: u8*): void {
  hmacSha256(key.data, key.len, msg.data, msg.len, out32);
}

export function hmacSha256Hex(key: StringView, msg: StringView): StringView {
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
