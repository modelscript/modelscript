// SPDX-License-Identifier: AGPL-3.0-or-later
// Memory-hard password KDFs (`@modelscript/std/crypto/kdf`):
// - scrypt (RFC 7914): Salsa20/8 + BlockMix + SMix + PBKDF2-HMAC-SHA256.
// - Argon2id (RFC 9106 v1.3, type = 2, parallelism/lanes = 1, secret = "", ad = ""):
//   Uses BLAKE2b-512 and variable-length H', 4 slices per pass, memory rounded down to
//   a multiple of 4 KiB blocks (`m' = 4 * floor(memKiB / 4)`), with data-independent
//   addressing on pass 0 slices 0..1 and data-dependent addressing thereafter.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { loadLe32, rotl32, storeLe32 } from "./chacha20";
import { pbkdf2HmacSha256 } from "./hkdf";
import { memZeroize } from "./subtle";

function kdfErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

function rotr64(x: u64, n: u64): u64 {
  return (x >> n) | (x << ((64 as u64) - n));
}

function loadLe64(p: u8*, off: isize): u64 {
  unsafe {
    return (p[off] as u64)
      | ((p[off + 1] as u64) << (8 as u64))
      | ((p[off + 2] as u64) << (16 as u64))
      | ((p[off + 3] as u64) << (24 as u64))
      | ((p[off + 4] as u64) << (32 as u64))
      | ((p[off + 5] as u64) << (40 as u64))
      | ((p[off + 6] as u64) << (48 as u64))
      | ((p[off + 7] as u64) << (56 as u64));
  }
}

function storeLe64(p: u8*, off: isize, v: u64): void {
  unsafe {
    p[off] = (v & (0xff as u64)) as u8;
    p[off + 1] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[off + 2] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[off + 3] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[off + 4] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[off + 5] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[off + 6] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[off + 7] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
  }
}

// ---------- scrypt (RFC 7914) ----------

function salsa20_8(b: u8*, x: u32*): void {
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      x[i] = loadLe32(b, (i * 4) as isize);
    }
    let x0 = x[0];  let x1 = x[1];  let x2 = x[2];  let x3 = x[3];
    let x4 = x[4];  let x5 = x[5];  let x6 = x[6];  let x7 = x[7];
    let x8 = x[8];  let x9 = x[9];  let x10 = x[10]; let x11 = x[11];
    let x12 = x[12]; let x13 = x[13]; let x14 = x[14]; let x15 = x[15];

    for (let i: i32 = 0; i < 4; i += 1) {
      // Column round
      x4 = x4 ^ rotl32(x0 + x12, 7 as u32);
      x8 = x8 ^ rotl32(x4 + x0, 9 as u32);
      x12 = x12 ^ rotl32(x8 + x4, 13 as u32);
      x0 = x0 ^ rotl32(x12 + x8, 18 as u32);

      x9 = x9 ^ rotl32(x5 + x1, 7 as u32);
      x13 = x13 ^ rotl32(x9 + x5, 9 as u32);
      x1 = x1 ^ rotl32(x13 + x9, 13 as u32);
      x5 = x5 ^ rotl32(x1 + x13, 18 as u32);

      x14 = x14 ^ rotl32(x10 + x6, 7 as u32);
      x2 = x2 ^ rotl32(x14 + x10, 9 as u32);
      x6 = x6 ^ rotl32(x2 + x14, 13 as u32);
      x10 = x10 ^ rotl32(x6 + x2, 18 as u32);

      x3 = x3 ^ rotl32(x15 + x11, 7 as u32);
      x7 = x7 ^ rotl32(x3 + x15, 9 as u32);
      x11 = x11 ^ rotl32(x7 + x3, 13 as u32);
      x15 = x15 ^ rotl32(x11 + x7, 18 as u32);

      // Row round
      x1 = x1 ^ rotl32(x0 + x3, 7 as u32);
      x2 = x2 ^ rotl32(x1 + x0, 9 as u32);
      x3 = x3 ^ rotl32(x2 + x1, 13 as u32);
      x0 = x0 ^ rotl32(x3 + x2, 18 as u32);

      x6 = x6 ^ rotl32(x5 + x4, 7 as u32);
      x7 = x7 ^ rotl32(x6 + x5, 9 as u32);
      x4 = x4 ^ rotl32(x7 + x6, 13 as u32);
      x5 = x5 ^ rotl32(x4 + x7, 18 as u32);

      x11 = x11 ^ rotl32(x10 + x9, 7 as u32);
      x8 = x8 ^ rotl32(x11 + x10, 9 as u32);
      x9 = x9 ^ rotl32(x8 + x11, 13 as u32);
      x10 = x10 ^ rotl32(x9 + x8, 18 as u32);

      x12 = x12 ^ rotl32(x15 + x14, 7 as u32);
      x13 = x13 ^ rotl32(x12 + x15, 9 as u32);
      x14 = x14 ^ rotl32(x13 + x12, 13 as u32);
      x15 = x15 ^ rotl32(x14 + x13, 18 as u32);
    }

    storeLe32(b, 0, x[0] + x0);   storeLe32(b, 4, x[1] + x1);
    storeLe32(b, 8, x[2] + x2);   storeLe32(b, 12, x[3] + x3);
    storeLe32(b, 16, x[4] + x4);  storeLe32(b, 20, x[5] + x5);
    storeLe32(b, 24, x[6] + x6);  storeLe32(b, 28, x[7] + x7);
    storeLe32(b, 32, x[8] + x8);  storeLe32(b, 36, x[9] + x9);
    storeLe32(b, 40, x[10] + x10); storeLe32(b, 44, x[11] + x11);
    storeLe32(b, 48, x[12] + x12); storeLe32(b, 52, x[13] + x13);
    storeLe32(b, 56, x[14] + x14); storeLe32(b, 60, x[15] + x15);
  }
}

function scryptBlockMix(src: u8*, dst: u8*, r: isize, xBuf: u8*, salsaTmp: u32*): void {
  let numSub = 2 * r;
  copyBytes(xBuf as usize, (src as usize) + (((numSub - 1) * 64) as usize), 64);

  for (let i: isize = 0; i < numSub; i += 1) {
    unsafe {
      let bi = ((src as usize) + ((i * 64) as usize)) as u8*;
      for (let k: isize = 0; k < 64; k += 1) {
        xBuf[k] = xBuf[k] ^ bi[k];
      }
    }
    salsa20_8(xBuf, salsaTmp);
    let outIdx = (i / 2) if ((i & 1) == 0) else (r + (i / 2));
    copyBytes((dst as usize) + ((outIdx * 64) as usize), xBuf as usize, 64);
  }
}

function scryptSMix(block: u8*, r: isize, n: i32, vBuf: u8*, yBuf: u8*, xBuf: u8*, salsaTmp: u32*): void {
  let blockLen: isize = 128 * r;
  let intOff: isize = (2 * r - 1) * 64;
  let mask: u32 = (n - 1) as u32;

  for (let i: i32 = 0; i < n; i += 1) {
    let vi = (vBuf as usize) + ((i as usize) * (blockLen as usize));
    copyBytes(vi, block as usize, blockLen as usize);
    scryptBlockMix(block, yBuf, r, xBuf, salsaTmp);
    copyBytes(block as usize, yBuf as usize, blockLen as usize);
  }

  for (let i: i32 = 0; i < n; i += 1) {
    let j: u32 = loadLe32(block, intOff) & mask;
    unsafe {
      let vj = ((vBuf as usize) + ((j as usize) * (blockLen as usize))) as u8*;
      for (let k: isize = 0; k < blockLen; k += 1) {
        block[k] = block[k] ^ vj[k];
      }
    }
    scryptBlockMix(block, yBuf, r, xBuf, salsaTmp);
    copyBytes(block as usize, yBuf as usize, blockLen as usize);
  }
}

// RFC 7914: scrypt password-based key derivation function.
export function scrypt(
  password: u8*,
  passLen: isize,
  salt: u8*,
  saltLen: isize,
  N: i32,
  r: i32,
  p: i32,
  out: u8*,
  outLen: isize
): void throws Error {
  if (N < 2 || (N & (N - 1)) != 0) {
    throw kdfErr("scrypt: N must be a power of 2 >= 2" as u8*);
  }
  if (r < 1 || p < 1) {
    throw kdfErr("scrypt: r and p must be >= 1" as u8*);
  }
  if (passLen < 0 || saltLen < 0 || outLen < 0) {
    throw kdfErr("scrypt: negative length" as u8*);
  }
  if (outLen == 0) return;
  if ((out as usize) == 0) {
    throw kdfErr("scrypt: null output buffer" as u8*);
  }

  let blockLen64: i64 = (128 as i64) * (r as i64);
  let totalB64: i64 = blockLen64 * (p as i64);
  let totalV64: i64 = blockLen64 * (N as i64);
  if (blockLen64 <= 0 || totalB64 <= 0 || totalV64 <= 0 || totalB64 > 0x40000000 || totalV64 > 0x40000000) {
    throw kdfErr("scrypt: parameters overflow or exceed memory limit" as u8*);
  }

  let blockLen = blockLen64 as isize;
  let totalB = totalB64 as isize;
  let totalV = totalV64 as isize;

  let bBuf: u8* = 0 as u8*;
  let vBuf: u8* = 0 as u8*;
  let yBuf: u8* = 0 as u8*;
  let xBuf: u8* = 0 as u8*;
  let salsaTmp: u32* = 0 as u32*;
  unsafe {
    bBuf = alloc(totalB as usize) as u8*;
    vBuf = alloc(totalV as usize) as u8*;
    yBuf = alloc(blockLen as usize) as u8*;
    xBuf = alloc(64) as u8*;
    salsaTmp = alloc(16 * 4) as u32*;
  }

  if (!pbkdf2HmacSha256(password, passLen, salt, saltLen, 1 as u32, bBuf, totalB)) {
    throw kdfErr("scrypt: initial PBKDF2 failed" as u8*);
  }

  for (let i: i32 = 0; i < p; i += 1) {
    let bi: u8* = 0 as u8*;
    unsafe {
      bi = ((bBuf as usize) + ((i as usize) * (blockLen as usize))) as u8*;
    }
    scryptSMix(bi, r as isize, N, vBuf, yBuf, xBuf, salsaTmp);
  }

  if (!pbkdf2HmacSha256(password, passLen, bBuf, totalB, 1 as u32, out, outLen)) {
    memZeroize(bBuf, totalB);
    memZeroize(vBuf, totalV);
    memZeroize(yBuf, blockLen);
    memZeroize(xBuf, 64);
    throw kdfErr("scrypt: final PBKDF2 failed" as u8*);
  }

  memZeroize(bBuf, totalB);
  memZeroize(vBuf, totalV);
  memZeroize(yBuf, blockLen);
  memZeroize(xBuf, 64);
}

// ---------- BLAKE2b (RFC 7693) for Argon2id ----------

function blake2bIv(i: i32): u64 {
  switch (i) {
    case 0: return 0x6a09e667f3bcc908 as u64;
    case 1: return 0xbb67ae8584caa73b as u64;
    case 2: return 0x3c6ef372fe94f82b as u64;
    case 3: return 0xa54ff53a5f1d36f1 as u64;
    case 4: return 0x510e527fade682d1 as u64;
    case 5: return 0x9b05688c2b3e6c1f as u64;
    case 6: return 0x1f83d9abfb41bd6b as u64;
    default: return 0x5be0cd19137e2179 as u64;
  }
}

function blake2bSigma(round: i32, idx: i32): i32 {
  let r = round % 10;
  let k = r * 16 + idx;
  switch (k) {
    case 0: return 0;  case 1: return 1;  case 2: return 2;  case 3: return 3;
    case 4: return 4;  case 5: return 5;  case 6: return 6;  case 7: return 7;
    case 8: return 8;  case 9: return 9;  case 10: return 10; case 11: return 11;
    case 12: return 12; case 13: return 13; case 14: return 14; case 15: return 15;
    case 16: return 14; case 17: return 10; case 18: return 4; case 19: return 8;
    case 20: return 9; case 21: return 15; case 22: return 13; case 23: return 6;
    case 24: return 1; case 25: return 12; case 26: return 0; case 27: return 2;
    case 28: return 11; case 29: return 7; case 30: return 5; case 31: return 3;
    case 32: return 11; case 33: return 8; case 34: return 12; case 35: return 0;
    case 36: return 5; case 37: return 2; case 38: return 15; case 39: return 13;
    case 40: return 10; case 41: return 14; case 42: return 3; case 43: return 6;
    case 44: return 7; case 45: return 1; case 46: return 9; case 47: return 4;
    case 48: return 7; case 49: return 9; case 50: return 3; case 51: return 1;
    case 52: return 13; case 53: return 12; case 54: return 11; case 55: return 14;
    case 56: return 2; case 57: return 6; case 58: return 5; case 59: return 10;
    case 60: return 4; case 61: return 0; case 62: return 15; case 63: return 8;
    case 64: return 9; case 65: return 0; case 66: return 5; case 67: return 7;
    case 68: return 2; case 69: return 4; case 70: return 10; case 71: return 15;
    case 72: return 14; case 73: return 1; case 74: return 11; case 75: return 12;
    case 76: return 6; case 77: return 8; case 78: return 3; case 79: return 13;
    case 80: return 2; case 81: return 12; case 82: return 6; case 83: return 10;
    case 84: return 0; case 85: return 11; case 86: return 8; case 87: return 3;
    case 88: return 4; case 89: return 13; case 90: return 7; case 91: return 5;
    case 92: return 15; case 93: return 14; case 94: return 1; case 95: return 9;
    case 96: return 12; case 97: return 5; case 98: return 1; case 99: return 15;
    case 100: return 14; case 101: return 13; case 102: return 4; case 103: return 10;
    case 104: return 0; case 105: return 7; case 106: return 6; case 107: return 3;
    case 108: return 9; case 109: return 2; case 110: return 8; case 111: return 11;
    case 112: return 13; case 113: return 11; case 114: return 7; case 115: return 14;
    case 116: return 12; case 117: return 1; case 118: return 3; case 119: return 9;
    case 120: return 5; case 121: return 0; case 122: return 15; case 123: return 4;
    case 124: return 8; case 125: return 6; case 126: return 2; case 127: return 10;
    case 128: return 6; case 129: return 15; case 130: return 14; case 131: return 9;
    case 132: return 11; case 133: return 3; case 134: return 0; case 135: return 8;
    case 136: return 12; case 137: return 2; case 138: return 13; case 139: return 7;
    case 140: return 1; case 141: return 4; case 142: return 10; case 143: return 5;
    case 144: return 10; case 145: return 2; case 146: return 8; case 147: return 4;
    case 148: return 7; case 149: return 6; case 150: return 1; case 151: return 5;
    case 152: return 15; case 153: return 11; case 154: return 9; case 155: return 14;
    case 156: return 3; case 157: return 12; case 158: return 13; default: return 0;
  }
}

function blake2bG(v: u64*, a: i32, b: i32, c: i32, d: i32, x: u64, y: u64): void {
  unsafe {
    v[a] = v[a] + v[b] + x;
    v[d] = rotr64(v[d] ^ v[a], 32 as u64);
    v[c] = v[c] + v[d];
    v[b] = rotr64(v[b] ^ v[c], 24 as u64);
    v[a] = v[a] + v[b] + y;
    v[d] = rotr64(v[d] ^ v[a], 16 as u64);
    v[c] = v[c] + v[d];
    v[b] = rotr64(v[b] ^ v[c], 63 as u64);
  }
}

function blake2bCompress(h: u64*, block: u8*, t: u64, last: bool, v: u64*, m: u64*): void {
  unsafe {
    for (let i: i32 = 0; i < 8; i += 1) {
      v[i] = h[i];
      v[i + 8] = blake2bIv(i);
    }
    v[12] = v[12] ^ t;
    if (last) {
      v[14] = ~v[14];
    }
    for (let i: i32 = 0; i < 16; i += 1) {
      m[i] = loadLe64(block, (i * 8) as isize);
    }
    for (let r: i32 = 0; r < 12; r += 1) {
      blake2bG(v, 0, 4, 8, 12, m[blake2bSigma(r, 0)], m[blake2bSigma(r, 1)]);
      blake2bG(v, 1, 5, 9, 13, m[blake2bSigma(r, 2)], m[blake2bSigma(r, 3)]);
      blake2bG(v, 2, 6, 10, 14, m[blake2bSigma(r, 4)], m[blake2bSigma(r, 5)]);
      blake2bG(v, 3, 7, 11, 15, m[blake2bSigma(r, 6)], m[blake2bSigma(r, 7)]);
      blake2bG(v, 0, 5, 10, 15, m[blake2bSigma(r, 8)], m[blake2bSigma(r, 9)]);
      blake2bG(v, 1, 6, 11, 12, m[blake2bSigma(r, 10)], m[blake2bSigma(r, 11)]);
      blake2bG(v, 2, 7, 8, 13, m[blake2bSigma(r, 12)], m[blake2bSigma(r, 13)]);
      blake2bG(v, 3, 4, 9, 14, m[blake2bSigma(r, 14)], m[blake2bSigma(r, 15)]);
    }
    for (let i: i32 = 0; i < 8; i += 1) {
      h[i] = h[i] ^ v[i] ^ v[i + 8];
    }
  }
}

function blake2b(data: u8*, len: isize, out: u8*, outLen: isize): void {
  unsafe {
    let h = alloc(8 * 8) as u64*;
    let v = alloc(16 * 8) as u64*;
    let m = alloc(16 * 8) as u64*;
    let buf = alloc(128) as u8*;
    let digest = alloc(64) as u8*;

    for (let i: i32 = 0; i < 8; i += 1) {
      h[i] = blake2bIv(i);
    }
    h[0] = h[0] ^ ((0x01010000 as u64) | (outLen as u64));

    let off: isize = 0;
    let t: u64 = 0 as u64;
    while (len - off > 128) {
      t = t + (128 as u64);
      blake2bCompress(h, ((data as usize) + (off as usize)) as u8*, t, false, v, m);
      off += 128;
    }

    let rem = len - off;
    zeroBytes(buf as usize, 128);
    if (rem > 0) {
      copyBytes(buf as usize, (data as usize) + (off as usize), rem as usize);
    }
    t = t + (rem as u64);
    blake2bCompress(h, buf, t, true, v, m);

    for (let i: isize = 0; i < 8; i += 1) {
      storeLe64(digest, i * 8, h[i]);
    }
    copyBytes(out as usize, digest as usize, outLen as usize);
    memZeroize(buf, 128);
    memZeroize(digest, 64);
  }
}

// RFC 9106 §3.3 variable-length hash H'(tau, X).
function argon2HPrime(data: u8*, len: isize, out: u8*, tau: isize): void {
  unsafe {
    let inBuf = alloc((4 + len) as usize) as u8*;
    storeLe32(inBuf, 0, tau as u32);
    if (len > 0) {
      copyBytes((inBuf as usize) + 4, data as usize, len as usize);
    }

    if (tau <= 64) {
      blake2b(inBuf, 4 + len, out, tau);
      memZeroize(inBuf, 4 + len);
      return;
    }

    let r: isize = ((tau + 31) / 32) - 2;
    let vPrev = alloc(64) as u8*;
    let vCurr = alloc(64) as u8*;
    blake2b(inBuf, 4 + len, vPrev, 64);
    copyBytes(out as usize, vPrev as usize, 32);

    for (let i: isize = 1; i < r; i += 1) {
      blake2b(vPrev, 64, vCurr, 64);
      copyBytes((out as usize) + ((i * 32) as usize), vCurr as usize, 32);
      copyBytes(vPrev as usize, vCurr as usize, 64);
    }

    let lastLen = tau - (r * 32);
    blake2b(vPrev, 64, ((out as usize) + ((r * 32) as usize)) as u8*, lastLen);

    memZeroize(inBuf, 4 + len);
    memZeroize(vPrev, 64);
    memZeroize(vCurr, 64);
  }
}

// ---------- Argon2id (RFC 9106, v1.3, single lane p = 1) ----------

function argon2GB(v: u64*, a: i32, b: i32, c: i32, d: i32): void {
  unsafe {
    let aLo = v[a] & (0xffffffff as u64);
    let bLo = v[b] & (0xffffffff as u64);
    v[a] = v[a] + v[b] + ((2 as u64) * aLo * bLo);
    v[d] = rotr64(v[d] ^ v[a], 32 as u64);

    let cLo = v[c] & (0xffffffff as u64);
    let dLo = v[d] & (0xffffffff as u64);
    v[c] = v[c] + v[d] + ((2 as u64) * cLo * dLo);
    v[b] = rotr64(v[b] ^ v[c], 24 as u64);

    aLo = v[a] & (0xffffffff as u64);
    bLo = v[b] & (0xffffffff as u64);
    v[a] = v[a] + v[b] + ((2 as u64) * aLo * bLo);
    v[d] = rotr64(v[d] ^ v[a], 16 as u64);

    cLo = v[c] & (0xffffffff as u64);
    dLo = v[d] & (0xffffffff as u64);
    v[c] = v[c] + v[d] + ((2 as u64) * cLo * dLo);
    v[b] = rotr64(v[b] ^ v[c], 63 as u64);
  }
}

function argon2P(v: u64*, i0: i32, i1: i32, i2: i32, i3: i32, i4: i32, i5: i32, i6: i32, i7: i32,
                 i8: i32, i9: i32, i10: i32, i11: i32, i12: i32, i13: i32, i14: i32, i15: i32): void {
  argon2GB(v, i0, i4, i8, i12);
  argon2GB(v, i1, i5, i9, i13);
  argon2GB(v, i2, i6, i10, i14);
  argon2GB(v, i3, i7, i11, i15);
  argon2GB(v, i0, i5, i10, i15);
  argon2GB(v, i1, i6, i11, i12);
  argon2GB(v, i2, i7, i8, i13);
  argon2GB(v, i3, i4, i9, i14);
}

// RFC 9106 §3.5 compression function G(X, Y) over 1024-byte (128 u64) blocks.
function argon2Compress(x: u64*, y: u64*, out: u64*, rBuf: u64*): void {
  unsafe {
    for (let i: i32 = 0; i < 128; i += 1) {
      let rv = x[i] ^ y[i];
      rBuf[i] = rv;
      out[i] = rv;
    }
  }

  // Apply P to each of the 8 rows
  for (let i: i32 = 0; i < 8; i += 1) {
    let b = i * 16;
    argon2P(out, b, b + 1, b + 2, b + 3, b + 4, b + 5, b + 6, b + 7,
            b + 8, b + 9, b + 10, b + 11, b + 12, b + 13, b + 14, b + 15);
  }

  // Apply P to each of the 8 columns
  for (let i: i32 = 0; i < 8; i += 1) {
    let b = i * 2;
    argon2P(out, b, b + 1, b + 16, b + 17, b + 32, b + 33, b + 48, b + 49,
            b + 64, b + 65, b + 80, b + 81, b + 96, b + 97, b + 112, b + 113);
  }

  unsafe {
    for (let i: i32 = 0; i < 128; i += 1) {
      out[i] = out[i] ^ rBuf[i];
    }
  }
}

function argon2BlockPtr(mem: u64*, idx: i32): u64* {
  unsafe {
    return ((mem as usize) + ((idx as usize) * 1024)) as u64*;
  }
}

// RFC 9106 Argon2id (version = 0x13, type = 2, parallelism = 1, empty secret and ad).
// `memKiB` must be >= 8 (rounded down to a multiple of 4 KiB blocks); `timeCost >= 1`.
export function argon2id(
  password: u8*,
  passLen: isize,
  salt: u8*,
  saltLen: isize,
  timeCost: i32,
  memKiB: i32,
  out: u8*,
  outLen: isize
): void throws Error {
  if (timeCost < 1) {
    throw kdfErr("argon2id: timeCost must be >= 1" as u8*);
  }
  if (memKiB < 8) {
    throw kdfErr("argon2id: memKiB must be >= 8" as u8*);
  }
  if (passLen < 0 || saltLen < 0 || outLen < 4) {
    throw kdfErr("argon2id: invalid length (outLen must be >= 4)" as u8*);
  }
  if ((out as usize) == 0) {
    throw kdfErr("argon2id: null output buffer" as u8*);
  }
  if (memKiB > 1048576) {
    throw kdfErr("argon2id: memKiB exceeds 1 GiB limit" as u8*);
  }

  let mPrime: i32 = 4 * (memKiB / 4);
  let q: i32 = mPrime / 4; // segment length (blocks per slice)

  unsafe {
    // Compute H_0 (64 bytes)
    let h0InLen: isize = 40 + passLen + saltLen;
    let h0In = alloc(h0InLen as usize) as u8*;
    storeLe32(h0In, 0, 1 as u32);           // p = 1 lane
    storeLe32(h0In, 4, outLen as u32);      // tau = tagLen
    storeLe32(h0In, 8, memKiB as u32);      // m = requested memory in KiB
    storeLe32(h0In, 12, timeCost as u32);   // t = passes
    storeLe32(h0In, 16, 0x13 as u32);       // v = version 19
    storeLe32(h0In, 20, 2 as u32);          // y = Argon2id
    storeLe32(h0In, 24, passLen as u32);
    let off: isize = 28;
    if (passLen > 0 && (password as usize) != 0) {
      copyBytes((h0In as usize) + (off as usize), password as usize, passLen as usize);
    }
    off += passLen;
    storeLe32(h0In, off, saltLen as u32);
    off += 4;
    if (saltLen > 0 && (salt as usize) != 0) {
      copyBytes((h0In as usize) + (off as usize), salt as usize, saltLen as usize);
    }
    off += saltLen;
    storeLe32(h0In, off, 0 as u32);         // |K| = 0
    storeLe32(h0In, off + 4, 0 as u32);     // |X| = 0

    let h0 = alloc(64) as u8*;
    blake2b(h0In, h0InLen, h0, 64);
    memZeroize(h0In, h0InLen);

    // Allocate lane memory (m' * 1024 bytes)
    let memBytes: usize = (mPrime as usize) * 1024;
    let mem = alloc(memBytes) as u64*;
    zeroBytes(mem as usize, memBytes);

    let seedBuf = alloc(72) as u8*;
    copyBytes(seedBuf as usize, h0 as usize, 64);
    storeLe32(seedBuf, 64, 0 as u32);
    storeLe32(seedBuf, 68, 0 as u32);
    argon2HPrime(seedBuf, 72, argon2BlockPtr(mem, 0) as u8*, 1024);

    storeLe32(seedBuf, 64, 1 as u32);
    storeLe32(seedBuf, 68, 0 as u32);
    argon2HPrime(seedBuf, 72, argon2BlockPtr(mem, 1) as u8*, 1024);
    memZeroize(seedBuf, 72);
    memZeroize(h0, 64);

    let zeroBlk = alloc(1024) as u64*;
    let inputBlk = alloc(1024) as u64*;
    let addrBlk = alloc(1024) as u64*;
    let tmpBlk = alloc(1024) as u64*;
    let rBuf = alloc(1024) as u64*;
    zeroBytes(zeroBlk as usize, 1024);

    for (let pass: i32 = 0; pass < timeCost; pass += 1) {
      for (let slice: i32 = 0; slice < 4; slice += 1) {
        let dataIndep = (pass == 0 && slice < 2);
        if (dataIndep) {
          zeroBytes(inputBlk as usize, 1024);
          inputBlk[0] = pass as u64;
          inputBlk[1] = 0 as u64;          // lane = 0
          inputBlk[2] = slice as u64;
          inputBlk[3] = mPrime as u64;
          inputBlk[4] = timeCost as u64;
          inputBlk[5] = 2 as u64;          // Argon2id
          inputBlk[6] = 0 as u64;          // counter
        }

        let startIdx: i32 = 2 if (pass == 0 && slice == 0) else 0;
        for (let idx: i32 = startIdx; idx < q; idx += 1) {
          let currOffset = slice * q + idx;
          let prevOffset = (currOffset - 1) if currOffset > 0 else (mPrime - 1);

          let j1: u64 = 0 as u64;
          if (dataIndep) {
            let addrIdx = idx % 128;
            if (addrIdx == 0 || (pass == 0 && slice == 0 && idx == 2)) {
              inputBlk[6] = inputBlk[6] + (1 as u64);
              argon2Compress(zeroBlk, inputBlk, tmpBlk, rBuf);
              argon2Compress(zeroBlk, tmpBlk, addrBlk, rBuf);
            }
            j1 = addrBlk[addrIdx] & (0xffffffff as u64);
          } else {
            j1 = argon2BlockPtr(mem, prevOffset)[0] & (0xffffffff as u64);
          }

          let refAreaSize: i32 = 0;
          let startPos: i32 = 0;
          if (pass == 0) {
            startPos = 0;
            if (slice == 0) {
              refAreaSize = idx - 1;
            } else {
              refAreaSize = slice * q + idx - 1;
            }
          } else {
            startPos = 0 if slice == 3 else ((slice + 1) * q);
            refAreaSize = 3 * q + idx - 1;
          }

          let x = (j1 * j1) >> (32 as u64);
          let y = ((refAreaSize as u64) * x) >> (32 as u64);
          let z = (refAreaSize as u64) - (1 as u64) - y;
          let refOffset = ((startPos as i64) + (z as i64)) % (mPrime as i64);

          let prevPtr = argon2BlockPtr(mem, prevOffset);
          let refPtr = argon2BlockPtr(mem, refOffset as i32);
          let currPtr = argon2BlockPtr(mem, currOffset);
          argon2Compress(prevPtr, refPtr, tmpBlk, rBuf);
          if (pass == 0) {
            copyBytes(currPtr as usize, tmpBlk as usize, 1024);
          } else {
            for (let k: i32 = 0; k < 128; k += 1) {
              currPtr[k] = currPtr[k] ^ tmpBlk[k];
            }
          }
        }
      }
    }

    argon2HPrime(argon2BlockPtr(mem, mPrime - 1) as u8*, 1024, out, outLen);

    memZeroize(mem as u8*, memBytes as isize);
    memZeroize(inputBlk as u8*, 1024);
    memZeroize(addrBlk as u8*, 1024);
    memZeroize(tmpBlk as u8*, 1024);
    memZeroize(rBuf as u8*, 1024);
  }
}
