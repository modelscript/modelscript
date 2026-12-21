// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 8032 §5.1 Ed25519 digital signatures over GF(2^255 - 19) using extended
// twisted Edwards coordinates (`@modelscript/std/crypto/ed25519`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { Sha512 } from "./sha512";
import { constantTimeEqual, memZeroize } from "./subtle";

export const ED25519_SEED_SIZE: isize = 32;
export const ED25519_PUBLIC_KEY_SIZE: isize = 32;
export const ED25519_SIGNATURE_SIZE: isize = 64;

// Field element mod p = 2^255 - 19 represented as 16 signed 64-bit limbs (radix 2^16).
function feAlloc(): i64* {
  let p: i64* = 0 as i64*;
  unsafe {
    p = alloc(16 * 8) as i64*;
  }
  zeroBytes(p as usize, 16 * 8);
  return p;
}

function feCopy(o: i64*, a: i64*): void {
  copyBytes(o as usize, a as usize, 16 * 8);
}

function feSet0(o: i64*): void {
  zeroBytes(o as usize, 16 * 8);
}

function feSet1(o: i64*): void {
  zeroBytes(o as usize, 16 * 8);
  unsafe {
    o[0] = 1 as i64;
  }
}

function feAdd(o: i64*, a: i64*, b: i64*): void {
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      o[i] = a[i] + b[i];
    }
  }
}

function feSub(o: i64*, a: i64*, b: i64*): void {
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      o[i] = a[i] - b[i];
    }
  }
}

function feNeg(o: i64*, a: i64*): void {
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      o[i] = -a[i];
    }
  }
}

function car25519(o: i64*): void {
  let base: i64 = (1 as i64) << (16 as i64);
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      o[i] = o[i] + base;
      let c: i64 = o[i] >> (16 as i64);
      if (i < 15) {
        o[i + 1] = o[i + 1] + (c - (1 as i64));
      } else {
        o[0] = o[0] + (38 as i64) * (c - (1 as i64));
      }
      o[i] = o[i] - (c << (16 as i64));
    }
  }
}

function sel25519(p: i64*, q: i64*, b: i64): void {
  let c: i64 = ~(b - (1 as i64));
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      let t: i64 = c & (p[i] ^ q[i]);
      p[i] = p[i] ^ t;
      q[i] = q[i] ^ t;
    }
  }
}

function feMul(o: i64*, a: i64*, b: i64*, t: i64*): void {
  unsafe {
    for (let i: i32 = 0; i < 31; i += 1) {
      t[i] = 0 as i64;
    }
    for (let i: i32 = 0; i < 16; i += 1) {
      let ai = a[i];
      for (let j: i32 = 0; j < 16; j += 1) {
        t[i + j] = t[i + j] + (ai * b[j]);
      }
    }
    for (let i: i32 = 0; i < 15; i += 1) {
      t[i] = t[i] + ((38 as i64) * t[i + 16]);
    }
    for (let i: i32 = 0; i < 16; i += 1) {
      o[i] = t[i];
    }
  }
  car25519(o);
  car25519(o);
}

function feSq(o: i64*, a: i64*, t: i64*): void {
  feMul(o, a, a, t);
}

// o = inp^(2^255 - 21) mod p
function feInv(o: i64*, inp: i64*, tmp: i64*): void {
  let c = feAlloc();
  let cur = feAlloc();
  feCopy(c, inp);
  for (let a: i32 = 253; a >= 0; a -= 1) {
    feSq(cur, c, tmp);
    if (a != 2 && a != 4) {
      feMul(c, cur, inp, tmp);
    } else {
      feCopy(c, cur);
    }
  }
  feCopy(o, c);
}

// o = inp^((p - 5) / 8) = inp^(2^252 - 3) mod p
function fePow2523(o: i64*, inp: i64*, tmp: i64*): void {
  let c = feAlloc();
  let cur = feAlloc();
  feCopy(c, inp);
  for (let a: i32 = 250; a >= 0; a -= 1) {
    feSq(cur, c, tmp);
    if (a != 1) {
      feMul(c, cur, inp, tmp);
    } else {
      feCopy(c, cur);
    }
  }
  feCopy(o, c);
}

function fePack(o: u8*, n: i64*): void {
  let t = feAlloc();
  let m = feAlloc();
  feCopy(t, n);
  car25519(t);
  car25519(t);
  car25519(t);
  unsafe {
    for (let j: i32 = 0; j < 2; j += 1) {
      m[0] = t[0] - (0xffed as i64);
      for (let i: i32 = 1; i < 15; i += 1) {
        m[i] = t[i] - (0xffff as i64) - ((m[i - 1] >> (16 as i64)) & (1 as i64));
        m[i - 1] = m[i - 1] & (0xffff as i64);
      }
      m[15] = t[15] - (0x7fff as i64) - ((m[14] >> (16 as i64)) & (1 as i64));
      let b: i64 = (m[15] >> (16 as i64)) & (1 as i64);
      m[14] = m[14] & (0xffff as i64);
      sel25519(t, m, (1 as i64) - b);
    }
    for (let i: i32 = 0; i < 16; i += 1) {
      let off = (i * 2) as isize;
      o[off] = (t[i] & (0xff as i64)) as u8;
      o[off + 1] = ((t[i] >> (8 as i64)) & (0xff as i64)) as u8;
    }
  }
}

function feIsZero(a: i64*): bool {
  let p: u8* = 0 as u8*;
  unsafe {
    p = alloc(32) as u8*;
  }
  fePack(p, a);
  let diff: u8 = 0u8;
  unsafe {
    for (let i: isize = 0; i < 32; i += 1) {
      diff = diff | p[i];
    }
  }
  return diff == 0u8;
}

function feEq(a: i64*, b: i64*): bool {
  let pa: u8* = 0 as u8*;
  let pb: u8* = 0 as u8*;
  unsafe {
    pa = alloc(32) as u8*;
    pb = alloc(32) as u8*;
  }
  fePack(pa, a);
  fePack(pb, b);
  return constantTimeEqual(pa, pb, 32);
}

function feParity(a: i64*): u8 {
  let p: u8* = 0 as u8*;
  unsafe {
    p = alloc(32) as u8*;
  }
  fePack(p, a);
  unsafe {
    return p[0] & 1u8;
  }
}

function feLoadD(o: i64*): void {
  // d = -121665 / 121666 mod p
  unsafe {
    o[0] = 30883 as i64;  o[1] = 4953 as i64;   o[2] = 19914 as i64;  o[3] = 30187 as i64;
    o[4] = 55467 as i64;  o[5] = 16705 as i64;  o[6] = 2637 as i64;   o[7] = 112 as i64;
    o[8] = 59544 as i64;  o[9] = 30585 as i64;  o[10] = 16505 as i64; o[11] = 36039 as i64;
    o[12] = 65139 as i64; o[13] = 11119 as i64; o[14] = 27886 as i64; o[15] = 20995 as i64;
  }
}

function feLoadD2(o: i64*): void {
  // d2 = 2 * d mod p
  unsafe {
    o[0] = 61785 as i64;  o[1] = 9906 as i64;   o[2] = 39828 as i64;  o[3] = 60374 as i64;
    o[4] = 45398 as i64;  o[5] = 33411 as i64;  o[6] = 5274 as i64;   o[7] = 224 as i64;
    o[8] = 53552 as i64;  o[9] = 61171 as i64;  o[10] = 33010 as i64; o[11] = 6542 as i64;
    o[12] = 64743 as i64; o[13] = 22239 as i64; o[14] = 55772 as i64; o[15] = 9222 as i64;
  }
}

function feLoadSqrtM1(o: i64*): void {
  // sqrt(-1) = 2^((p - 1) / 4) mod p
  unsafe {
    o[0] = 41136 as i64;  o[1] = 18958 as i64;  o[2] = 6951 as i64;   o[3] = 50414 as i64;
    o[4] = 58488 as i64;  o[5] = 44335 as i64;  o[6] = 6150 as i64;   o[7] = 12099 as i64;
    o[8] = 55207 as i64;  o[9] = 15867 as i64;  o[10] = 153 as i64;   o[11] = 11085 as i64;
    o[12] = 57099 as i64; o[13] = 20417 as i64; o[14] = 9344 as i64;  o[15] = 11139 as i64;
  }
}

function feLoadBaseX(o: i64*): void {
  unsafe {
    o[0] = 54554 as i64;  o[1] = 36645 as i64;  o[2] = 11616 as i64;  o[3] = 51542 as i64;
    o[4] = 42930 as i64;  o[5] = 38181 as i64;  o[6] = 51040 as i64;  o[7] = 26924 as i64;
    o[8] = 56412 as i64;  o[9] = 64982 as i64;  o[10] = 57905 as i64; o[11] = 49316 as i64;
    o[12] = 21502 as i64; o[13] = 52590 as i64; o[14] = 14035 as i64; o[15] = 8553 as i64;
  }
}

function feLoadBaseY(o: i64*): void {
  unsafe {
    o[0] = 26200 as i64;  o[1] = 26214 as i64;  o[2] = 26214 as i64;  o[3] = 26214 as i64;
    o[4] = 26214 as i64;  o[5] = 26214 as i64;  o[6] = 26214 as i64;  o[7] = 26214 as i64;
    o[8] = 26214 as i64;  o[9] = 26214 as i64;  o[10] = 26214 as i64; o[11] = 26214 as i64;
    o[12] = 26214 as i64; o[13] = 26214 as i64; o[14] = 26214 as i64; o[15] = 26214 as i64;
  }
}

// Group order L = 2^252 + 27742317777372353535851937790883648493 (little-endian bytes).
function orderLByte(i: i32): i64 {
  switch (i) {
    case 0: return 237 as i64;
    case 1: return 211 as i64;
    case 2: return 245 as i64;
    case 3: return 92 as i64;
    case 4: return 26 as i64;
    case 5: return 99 as i64;
    case 6: return 18 as i64;
    case 7: return 88 as i64;
    case 8: return 214 as i64;
    case 9: return 156 as i64;
    case 10: return 247 as i64;
    case 11: return 162 as i64;
    case 12: return 222 as i64;
    case 13: return 249 as i64;
    case 14: return 222 as i64;
    case 15: return 20 as i64;
    case 31: return 16 as i64;
    default: return 0 as i64;
  }
}

// Checks whether a 32-byte little-endian unsigned scalar is strictly less than L.
function scalarIsCanonical(s: u8*): bool {
  for (let i: i32 = 31; i >= 0; i -= 1) {
    let b: i64 = 0 as i64;
    unsafe {
      b = s[i] as i64;
    }
    let l = orderLByte(i);
    if (b < l) return true;
    if (b > l) return false;
  }
  return false;
}

// Reduces a 64-limb signed byte array `x` modulo L and writes the 32-byte LE result to `r`.
function modL(r: u8*, x: i64*): void {
  unsafe {
    for (let i: i32 = 63; i >= 32; i -= 1) {
      let carry: i64 = 0 as i64;
      let k: i32 = i - 12;
      for (let j: i32 = i - 32; j < k; j += 1) {
        x[j] = x[j] + carry - (16 as i64) * x[i] * orderLByte(j - (i - 32));
        carry = (x[j] + (128 as i64)) >> (8 as i64);
        x[j] = x[j] - carry * (256 as i64);
      }
      x[k] = x[k] + carry;
      x[i] = 0 as i64;
    }
    let carry: i64 = 0 as i64;
    for (let j: i32 = 0; j < 32; j += 1) {
      x[j] = x[j] + carry - (x[31] >> (4 as i64)) * orderLByte(j);
      carry = x[j] >> (8 as i64);
      x[j] = x[j] - (carry << (8 as i64));
    }
    for (let j: i32 = 0; j < 32; j += 1) {
      x[j] = x[j] - carry * orderLByte(j);
    }
    for (let i: i32 = 0; i < 32; i += 1) {
      x[i + 1] = x[i + 1] + (x[i] >> (8 as i64));
      r[i] = (x[i] & (255 as i64)) as u8;
    }
  }
}

function reduce64(r: u8*, h64: u8*): void {
  let x: i64* = 0 as i64*;
  unsafe {
    x = alloc(64 * 8) as i64*;
    for (let i: i32 = 0; i < 64; i += 1) {
      x[i] = h64[i] as i64;
    }
  }
  modL(r, x);
  unsafe {
    memZeroize(x as u8*, 64 * 8);
  }
}

// Extended twisted Edwards point (X, Y, Z, T) packed into 64 i64 limbs (4 * 16).
function ptAlloc(): i64* {
  let p: i64* = 0 as i64*;
  unsafe {
    p = alloc(64 * 8) as i64*;
  }
  zeroBytes(p as usize, 64 * 8);
  return p;
}

function ptX(p: i64*): i64* { return p; }
function ptY(p: i64*): i64* { unsafe { return ((p as usize) + (16 * 8)) as i64*; } }
function ptZ(p: i64*): i64* { unsafe { return ((p as usize) + (32 * 8)) as i64*; } }
function ptT(p: i64*): i64* { unsafe { return ((p as usize) + (48 * 8)) as i64*; } }

function ptCopy(dst: i64*, src: i64*): void {
  copyBytes(dst as usize, src as usize, 64 * 8);
}

function ptSetIdentity(p: i64*): void {
  feSet0(ptX(p));
  feSet1(ptY(p));
  feSet1(ptZ(p));
  feSet0(ptT(p));
}

function ptSetBase(p: i64*, mulTmp: i64*): void {
  feLoadBaseX(ptX(p));
  feLoadBaseY(ptY(p));
  feSet1(ptZ(p));
  feMul(ptT(p), ptX(p), ptY(p), mulTmp);
}

function ptCswap(p: i64*, q: i64*, b: i64): void {
  sel25519(ptX(p), ptX(q), b);
  sel25519(ptY(p), ptY(q), b);
  sel25519(ptZ(p), ptZ(q), b);
  sel25519(ptT(p), ptT(q), b);
}

// Complete extended twisted Edwards addition (RFC 8032 §5.1.4, a = -1).
function ptAdd(out: i64*, p: i64*, q: i64*, d2: i64*, mulTmp: i64*): void {
  let a = feAlloc();
  let b = feAlloc();
  let c = feAlloc();
  let d = feAlloc();
  let e = feAlloc();
  let f = feAlloc();
  let g = feAlloc();
  let h = feAlloc();
  let t0 = feAlloc();
  let t1 = feAlloc();

  feSub(t0, ptY(p), ptX(p));
  feSub(t1, ptY(q), ptX(q));
  feMul(a, t0, t1, mulTmp);

  feAdd(t0, ptY(p), ptX(p));
  feAdd(t1, ptY(q), ptX(q));
  feMul(b, t0, t1, mulTmp);

  feMul(t0, ptT(p), d2, mulTmp);
  feMul(c, t0, ptT(q), mulTmp);

  feAdd(t0, ptZ(p), ptZ(p));
  feMul(d, t0, ptZ(q), mulTmp);

  feSub(e, b, a);
  feSub(f, d, c);
  feAdd(g, d, c);
  feAdd(h, b, a);

  feMul(ptX(out), e, f, mulTmp);
  feMul(ptY(out), g, h, mulTmp);
  feMul(ptT(out), e, h, mulTmp);
  feMul(ptZ(out), f, g, mulTmp);
}

// Constant-time double-and-add scalar multiplication: out = [s] * base.
function ptScalarMult(out: i64*, base: i64*, s32: u8*, d2: i64*, mulTmp: i64*): void {
  let r0 = ptAlloc();
  let r1 = ptAlloc();
  ptSetIdentity(r0);
  ptCopy(r1, base);

  let swap: i64 = 0 as i64;
  for (let i: i32 = 255; i >= 0; i -= 1) {
    let bit: i64 = 0 as i64;
    unsafe {
      bit = ((s32[(i >> 3) as isize] >> ((i & 7) as u8)) & 1u8) as i64;
    }
    let sw = swap ^ bit;
    ptCswap(r0, r1, sw);
    swap = bit;
    ptAdd(r1, r0, r1, d2, mulTmp);
    ptAdd(r0, r0, r0, d2, mulTmp);
  }
  ptCswap(r0, r1, swap);
  ptCopy(out, r0);
}

// Compresses an extended point into its 32-byte RFC 8032 encoding.
function ptPack(out32: u8*, p: i64*, mulTmp: i64*): void {
  let zi = feAlloc();
  let tx = feAlloc();
  let ty = feAlloc();
  feInv(zi, ptZ(p), mulTmp);
  feMul(tx, ptX(p), zi, mulTmp);
  feMul(ty, ptY(p), zi, mulTmp);
  fePack(out32, ty);
  unsafe {
    out32[31] = out32[31] ^ (feParity(tx) << 7u8);
  }
}

// Checks whether a 255-bit little-endian integer (with bit 255 cleared) is strictly < p = 2^255 - 19.
function yBytesAreCanonical(in32: u8*): bool {
  unsafe {
    let top = in32[31] & 0x7fu8;
    if (top != 0x7fu8) return true;
    for (let i: isize = 30; i >= 1; i -= 1) {
      if (in32[i] != 0xffu8) return true;
    }
    return in32[0] < 0xedu8;
  }
}

// Strictly decodes a 32-byte RFC 8032 §5.1.3 point into extended coordinates.
function ptUnpack(out: i64*, in32: u8*, d: i64*, sqrtM1: i64*, mulTmp: i64*): bool {
  if (!yBytesAreCanonical(in32)) return false;

  let sign: u8 = 0u8;
  let y = feAlloc();
  unsafe {
    sign = (in32[31] >> 7u8) & 1u8;
    for (let i: i32 = 0; i < 16; i += 1) {
      let off = (i * 2) as isize;
      y[i] = (in32[off] as i64) + ((in32[off + 1] as i64) << (8 as i64));
    }
    y[15] = y[15] & (0x7fff as i64);
  }

  let one = feAlloc();
  let y2 = feAlloc();
  let u = feAlloc();
  let v = feAlloc();
  let v3 = feAlloc();
  let v7 = feAlloc();
  let uv3 = feAlloc();
  let uv7 = feAlloc();
  let t = feAlloc();
  let x = feAlloc();
  let vx2 = feAlloc();
  let negU = feAlloc();

  feSet1(one);
  feSq(y2, y, mulTmp);
  feSub(u, y2, one);           // u = y^2 - 1
  feMul(v, y2, d, mulTmp);
  feAdd(v, v, one);            // v = d*y^2 + 1

  feSq(t, v, mulTmp);
  feMul(v3, t, v, mulTmp);     // v^3
  feSq(t, v3, mulTmp);
  feMul(v7, t, v, mulTmp);     // v^7

  feMul(uv3, u, v3, mulTmp);   // u * v^3
  feMul(uv7, u, v7, mulTmp);   // u * v^7
  fePow2523(t, uv7, mulTmp);   // (u * v^7)^((p - 5) / 8)
  feMul(x, uv3, t, mulTmp);    // candidate x

  feSq(t, x, mulTmp);
  feMul(vx2, v, t, mulTmp);    // v * x^2
  if (!feEq(vx2, u)) {
    feNeg(negU, u);
    if (!feEq(vx2, negU)) {
      return false;
    }
    feMul(x, x, sqrtM1, mulTmp);
  }

  if (feIsZero(x) && sign == 1u8) return false;
  if (feParity(x) != sign) {
    feNeg(x, x);
  }

  feCopy(ptX(out), x);
  feCopy(ptY(out), y);
  feSet1(ptZ(out));
  feMul(ptT(out), x, y, mulTmp);
  return true;
}

// Clamps the lower 32 bytes of SHA-512(seed) per RFC 8032 §5.1.5.
function expandSeed(seed32: u8*, clampedOut32: u8*, prefixOut32: u8*): void {
  unsafe {
    let h = alloc(64) as u8*;
    let hasher = new Sha512();
    hasher.update(seed32, 32);
    hasher.finish(h);
    copyBytes(clampedOut32 as usize, h as usize, 32);
    copyBytes(prefixOut32 as usize, (h as usize) + 32, 32);
    clampedOut32[0] = clampedOut32[0] & 248u8;
    clampedOut32[31] = (clampedOut32[31] & 127u8) | 64u8;
    memZeroize(h, 64);
  }
}

// RFC 8032 §5.1.5: Derives the 32-byte Ed25519 public key from a 32-byte seed.
export function ed25519PublicKey(seed32: u8*, pubOut32: u8*): void {
  if ((seed32 as usize) == 0 || (pubOut32 as usize) == 0) return;
  unsafe {
    let a = alloc(32) as u8*;
    let prefix = alloc(32) as u8*;
    expandSeed(seed32, a, prefix);

    let d2 = feAlloc();
    let mulTmp = alloc(31 * 8) as i64*;
    let base = ptAlloc();
    let pubPt = ptAlloc();
    feLoadD2(d2);
    ptSetBase(base, mulTmp);
    ptScalarMult(pubPt, base, a, d2, mulTmp);
    ptPack(pubOut32, pubPt, mulTmp);

    memZeroize(a, 32);
    memZeroize(prefix, 32);
  }
}

// RFC 8032 §5.1.6: Signs `msg[0..msgLen)` using a 32-byte seed, writing 64 bytes to `sigOut64`.
export function ed25519Sign(seed32: u8*, msg: u8*, msgLen: isize, sigOut64: u8*): void {
  if ((seed32 as usize) == 0 || (sigOut64 as usize) == 0) return;
  let actualLen: isize = msgLen if (msgLen > 0 && (msg as usize) != 0) else 0;

  unsafe {
    let a = alloc(32) as u8*;
    let prefix = alloc(32) as u8*;
    expandSeed(seed32, a, prefix);

    let d2 = feAlloc();
    let mulTmp = alloc(31 * 8) as i64*;
    let base = ptAlloc();
    let pubPt = ptAlloc();
    let pubBytes = alloc(32) as u8*;
    feLoadD2(d2);
    ptSetBase(base, mulTmp);
    ptScalarMult(pubPt, base, a, d2, mulTmp);
    ptPack(pubBytes, pubPt, mulTmp);

    // r = SHA-512(prefix || msg) mod L
    let digest = alloc(64) as u8*;
    let rScalar = alloc(32) as u8*;
    let hasher = new Sha512();
    hasher.update(prefix, 32);
    if (actualLen > 0) hasher.update(msg, actualLen);
    hasher.finish(digest);
    reduce64(rScalar, digest);

    // R = [r] * B
    let rPt = ptAlloc();
    ptScalarMult(rPt, base, rScalar, d2, mulTmp);
    ptPack(sigOut64, rPt, mulTmp);

    // k = SHA-512(R || A || msg) mod L
    let kScalar = alloc(32) as u8*;
    hasher.reset();
    hasher.update(sigOut64, 32);
    hasher.update(pubBytes, 32);
    if (actualLen > 0) hasher.update(msg, actualLen);
    hasher.finish(digest);
    reduce64(kScalar, digest);

    // S = (r + k * a) mod L
    let x = alloc(64 * 8) as i64*;
    for (let i: i32 = 0; i < 64; i += 1) x[i] = 0 as i64;
    for (let i: i32 = 0; i < 32; i += 1) x[i] = rScalar[i] as i64;
    for (let i: i32 = 0; i < 32; i += 1) {
      let ki = kScalar[i] as i64;
      for (let j: i32 = 0; j < 32; j += 1) {
        x[i + j] = x[i + j] + ki * (a[j] as i64);
      }
    }
    modL(((sigOut64 as usize) + 32) as u8*, x);

    memZeroize(a, 32);
    memZeroize(prefix, 32);
    memZeroize(rScalar, 32);
    memZeroize(kScalar, 32);
    memZeroize(digest, 64);
    memZeroize(x as u8*, 64 * 8);
  }
}

// RFC 8032 §5.1.7: Verifies a 64-byte Ed25519 signature against `pub32` and `msg[0..msgLen)`.
export function ed25519Verify(pub32: u8*, msg: u8*, msgLen: isize, sig64: u8*): bool {
  if ((pub32 as usize) == 0 || (sig64 as usize) == 0) return false;
  let actualLen: isize = msgLen if (msgLen > 0 && (msg as usize) != 0) else 0;

  let sBytes: u8* = 0 as u8*;
  unsafe {
    sBytes = ((sig64 as usize) + 32) as u8*;
  }
  if (!scalarIsCanonical(sBytes)) return false;

  let d = feAlloc();
  let d2 = feAlloc();
  let sqrtM1 = feAlloc();
  let mulTmp: i64* = 0 as i64*;
  unsafe {
    mulTmp = alloc(31 * 8) as i64*;
  }
  feLoadD(d);
  feLoadD2(d2);
  feLoadSqrtM1(sqrtM1);

  let aPt = ptAlloc();
  if (!ptUnpack(aPt, pub32, d, sqrtM1, mulTmp)) return false;

  let rPt = ptAlloc();
  if (!ptUnpack(rPt, sig64, d, sqrtM1, mulTmp)) return false;

  // k = SHA-512(R || A || msg) mod L
  let digest: u8* = 0 as u8*;
  let kScalar: u8* = 0 as u8*;
  unsafe {
    digest = alloc(64) as u8*;
    kScalar = alloc(32) as u8*;
  }
  let hasher = new Sha512();
  hasher.update(sig64, 32);
  hasher.update(pub32, 32);
  if (actualLen > 0) hasher.update(msg, actualLen);
  hasher.finish(digest);
  reduce64(kScalar, digest);

  // Verify [S]B == R + [k]A
  let base = ptAlloc();
  let lhs = ptAlloc();
  let ka = ptAlloc();
  let rhs = ptAlloc();
  ptSetBase(base, mulTmp);
  ptScalarMult(lhs, base, sBytes, d2, mulTmp);
  ptScalarMult(ka, aPt, kScalar, d2, mulTmp);
  ptAdd(rhs, rPt, ka, d2, mulTmp);

  let lhsPacked: u8* = 0 as u8*;
  let rhsPacked: u8* = 0 as u8*;
  unsafe {
    lhsPacked = alloc(32) as u8*;
    rhsPacked = alloc(32) as u8*;
  }
  ptPack(lhsPacked, lhs, mulTmp);
  ptPack(rhsPacked, rhs, mulTmp);
  return constantTimeEqual(lhsPacked, rhsPacked, 32);
}

// Convenience wrapper holding an Ed25519 seed and derived public key.
export class Ed25519Keypair {
  seed: u8*;
  publicKey: u8*;

  constructor(seed32: u8*) {
    unsafe {
      this.seed = alloc(ED25519_SEED_SIZE as usize) as u8*;
      this.publicKey = alloc(ED25519_PUBLIC_KEY_SIZE as usize) as u8*;
    }
    if ((seed32 as usize) != 0) {
      copyBytes(this.seed as usize, seed32 as usize, ED25519_SEED_SIZE as usize);
    } else {
      zeroBytes(this.seed as usize, ED25519_SEED_SIZE as usize);
    }
    ed25519PublicKey(this.seed, this.publicKey);
  }

  static fromSeed(seed32: u8*): Ed25519Keypair {
    return new Ed25519Keypair(seed32);
  }

  sign(msg: u8*, msgLen: isize, sigOut64: u8*): void {
    ed25519Sign(this.seed, msg, msgLen, sigOut64);
  }

  verify(msg: u8*, msgLen: isize, sig64: u8*): bool {
    return ed25519Verify(this.publicKey, msg, msgLen, sig64);
  }
}
