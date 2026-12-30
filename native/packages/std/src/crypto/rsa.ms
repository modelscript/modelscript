// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript RSA-PKCS#1 v1.5 & RSA-PSS (SHA-256) verification (RFC 8017)
// (`@modelscript/std/crypto/rsa`).
// Supports 512..4096-bit RSA moduli using CIOS Montgomery modular exponentiation.
import { alloc } from "@modelscript/std/mem/arena";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { sha256 } from "./sha256";
import { constantTimeEqual } from "./subtle";

function byteAt(p: u8*, off: isize): u8 {
  unsafe {
    return p[off];
  }
}

function setByteAt(p: u8*, off: isize, v: u8): void {
  unsafe {
    p[off] = v;
  }
}

function ptrAdd(p: u8*, off: isize): u8* {
  unsafe {
    return ((p as usize) + (off as usize)) as u8*;
  }
}

function u32At(p: u32*, idx: isize): u32 {
  unsafe {
    return p[idx];
  }
}

function setU32At(p: u32*, idx: isize, v: u32): void {
  unsafe {
    p[idx] = v;
  }
}

function allocU32(count: isize): u32* {
  let ptr: u32* = 0 as u32*;
  unsafe {
    ptr = alloc((count * 4) as usize) as u32*;
    zeroBytes(ptr as usize, (count * 4) as usize);
  }
  return ptr;
}

function allocBytes(n: isize): u8* {
  let ptr: u8* = 0 as u8*;
  unsafe {
    ptr = alloc(n as usize) as u8*;
    zeroBytes(ptr as usize, n as usize);
  }
  return ptr;
}

// Computes -n0^(-1) mod 2^32 for odd n0 via 5 Newton-Raphson iterations.
function montInv32(n0: u32): u32 {
  let inv: u32 = 1u32;
  inv = inv * (2u32 - n0 * inv);
  inv = inv * (2u32 - n0 * inv);
  inv = inv * (2u32 - n0 * inv);
  inv = inv * (2u32 - n0 * inv);
  inv = inv * (2u32 - n0 * inv);
  return 0u32 - inv;
}

function bigFromBe(src: u8*, len: isize, limbCount: isize): u32* {
  let out = allocU32(limbCount);
  for (let i: isize = 0; i < len; i += 1) {
    let b = byteAt(src, len - 1 - i) as u32;
    let limbIdx = i >> 2;
    let shift = ((i & 3) << 3) as u32;
    setU32At(out, limbIdx, u32At(out, limbIdx) | (b << shift));
  }
  return out;
}

function bigToBe(limbs: u32*, limbCount: isize, dst: u8*, dstLen: isize): void {
  let _lc = limbCount;
  for (let i: isize = 0; i < dstLen; i += 1) {
    let limbIdx = i >> 2;
    let shift = ((i & 3) << 3) as u32;
    let v = (u32At(limbs, limbIdx) >> shift) & 0xFFu32;
    setByteAt(dst, dstLen - 1 - i, v as u8);
  }
}

function bigCmp(a: u32*, b: u32*, n: isize): i32 {
  for (let i: isize = n - 1; i >= 0; i -= 1) {
    let av = u32At(a, i);
    let bv = u32At(b, i);
    if (av != bv) return -1 if av < bv else 1;
  }
  return 0;
}

function bigSubInPlace(a: u32*, b: u32*, n: isize): void {
  let borrow: i64 = 0 as i64;
  for (let i: isize = 0; i < n; i += 1) {
    let d = (u32At(a, i) as i64) - (u32At(b, i) as i64) - borrow;
    if (d < (0 as i64)) {
      borrow = 1 as i64;
    } else {
      borrow = 0 as i64;
    }
    setU32At(a, i, d as u32);
  }
}

// Computes R^2 mod mod (R = 2^(32*n)) by 2 * 32 * n modular doublings starting from 1.
function bigMontR2(mod: u32*, n: isize): u32* {
  let r = allocU32(n);
  setU32At(r, 0, 1u32);
  let totalBits = n * 64;
  for (let bit: isize = 0; bit < totalBits; bit += 1) {
    let carry: u32 = 0u32;
    for (let i: isize = 0; i < n; i += 1) {
      let v = u32At(r, i);
      let nextCarry = v >> 31u32;
      setU32At(r, i, (v << 1u32) | carry);
      carry = nextCarry;
    }
    if (carry != 0u32 || bigCmp(r, mod, n) >= 0) {
      bigSubInPlace(r, mod, n);
    }
  }
  return r;
}

// CIOS Montgomery multiplication: out = a * b * R^(-1) mod mod.
function bigMontMul(a: u32*, b: u32*, mod: u32*, n: isize, nPrime: u32, tBuf: u32*, out: u32*): void {
  let m32: u64 = 0xFFFFFFFF as u64;
  zeroBytes(tBuf as usize, ((n + 2) * 4) as usize);

  for (let i: isize = 0; i < n; i += 1) {
    let bi = u32At(b, i) as u64;
    let carry: u64 = 0 as u64;
    for (let j: isize = 0; j < n; j += 1) {
      let s = (u32At(tBuf, j) as u64) + (u32At(a, j) as u64) * bi + carry;
      setU32At(tBuf, j, (s & m32) as u32);
      carry = s >> (32 as u64);
    }
    let sn = (u32At(tBuf, n) as u64) + carry;
    setU32At(tBuf, n, (sn & m32) as u32);
    setU32At(tBuf, n + 1, (sn >> (32 as u64)) as u32);

    let m = (u32At(tBuf, 0) * nPrime) as u64;
    let s0 = (u32At(tBuf, 0) as u64) + m * (u32At(mod, 0) as u64);
    let c = s0 >> (32 as u64);
    for (let j: isize = 1; j < n; j += 1) {
      let s = (u32At(tBuf, j) as u64) + m * (u32At(mod, j) as u64) + c;
      setU32At(tBuf, j - 1, (s & m32) as u32);
      c = s >> (32 as u64);
    }
    let sr = (u32At(tBuf, n) as u64) + c;
    setU32At(tBuf, n - 1, (sr & m32) as u32);
    setU32At(tBuf, n, ((u32At(tBuf, n + 1) as u64) + (sr >> (32 as u64))) as u32);
    setU32At(tBuf, n + 1, 0u32);
  }

  for (let i: isize = 0; i < n; i += 1) {
    setU32At(out, i, u32At(tBuf, i));
  }
  if (u32At(tBuf, n) != 0u32 || bigCmp(out, mod, n) >= 0) {
    bigSubInPlace(out, mod, n);
  }
}

// Big-endian RSA modular exponentiation: outBe[0..modLen] = baseBe^expBe mod modBe.
// Supports 512..4096-bit odd moduli (64..512 bytes).
export function rsaModPowBe(
  baseBe: u8*,
  baseLen: isize,
  expBe: u8*,
  expLen: isize,
  modBe: u8*,
  modLen: isize,
  outBe: u8*,
): bool {
  if ((baseBe as usize) == 0 || (expBe as usize) == 0 || (modBe as usize) == 0 || (outBe as usize) == 0) {
    return false;
  }
  // Strip leading zero bytes from modulus and exponent.
  let mOff: isize = 0;
  while (mOff < modLen && byteAt(modBe, mOff) == 0u8) mOff += 1;
  let mLen = modLen - mOff;
  if (mLen < 64 || mLen > 512) return false;
  let mPtr = ptrAdd(modBe, mOff);
  if ((byteAt(mPtr, mLen - 1) & 1u8) == 0u8) return false;

  let eOff: isize = 0;
  while (eOff < expLen && byteAt(expBe, eOff) == 0u8) eOff += 1;
  let eLen = expLen - eOff;
  if (eLen <= 0) return false;
  let ePtr = ptrAdd(expBe, eOff);

  let bOff: isize = 0;
  while (bOff < baseLen && byteAt(baseBe, bOff) == 0u8) bOff += 1;
  let bLen = baseLen - bOff;
  if (bLen > mLen) return false;
  let bPtr = ptrAdd(baseBe, bOff);

  let n = (mLen + 3) >> 2;
  let modLimbs = bigFromBe(mPtr, mLen, n);
  let baseLimbs = bigFromBe(bPtr, bLen, n);
  if (bigCmp(baseLimbs, modLimbs, n) >= 0) return false;

  let nPrime = montInv32(u32At(modLimbs, 0));
  let r2 = bigMontR2(modLimbs, n);
  let tBuf = allocU32(n + 2);
  let one = allocU32(n);
  setU32At(one, 0, 1u32);

  let baseM = allocU32(n);
  let resM = allocU32(n);
  let tmp = allocU32(n);
  bigMontMul(baseLimbs, r2, modLimbs, n, nPrime, tBuf, baseM);
  bigMontMul(one, r2, modLimbs, n, nPrime, tBuf, resM);

  // MSB-to-LSB binary square-and-multiply.
  let started = false;
  for (let i: isize = 0; i < eLen; i += 1) {
    let eb = byteAt(ePtr, i) as i32;
    for (let bit: i32 = 7; bit >= 0; bit -= 1) {
      let isSet = ((eb >> bit) & 1) != 0;
      if (!started) {
        if (!isSet) continue;
        started = true;
        for (let j: isize = 0; j < n; j += 1) setU32At(resM, j, u32At(baseM, j));
        continue;
      }
      bigMontMul(resM, resM, modLimbs, n, nPrime, tBuf, tmp);
      for (let j: isize = 0; j < n; j += 1) setU32At(resM, j, u32At(tmp, j));
      if (isSet) {
        bigMontMul(resM, baseM, modLimbs, n, nPrime, tBuf, tmp);
        for (let j: isize = 0; j < n; j += 1) setU32At(resM, j, u32At(tmp, j));
      }
    }
  }

  bigMontMul(resM, one, modLimbs, n, nPrime, tBuf, tmp);
  bigToBe(tmp, n, outBe, mLen);
  return true;
}

export struct RsaPublicKey {
  n: ByteBuffer;
  e: ByteBuffer;
  ok: bool;
}

function readDerLenAt(der: u8*, end: isize, pos: isize, outNextPos: isize*): isize {
  if (pos >= end) return -1;
  let b0 = byteAt(der, pos) as isize;
  if (b0 < 0x80) {
    unsafe { outNextPos[0] = pos + 1; }
    return b0;
  }
  let numBytes = b0 & 0x7F;
  if (numBytes <= 0 || numBytes > 4 || pos + 1 + numBytes > end) return -1;
  let val: isize = 0;
  for (let i: isize = 0; i < numBytes; i += 1) {
    val = (val << 8) | (byteAt(der, pos + 1 + i) as isize);
  }
  unsafe { outNextPos[0] = pos + 1 + numBytes; }
  return val;
}

function readDerPositiveInt(der: u8*, end: isize, pos: isize, outNextPos: isize*): ByteBuffer? {
  if (pos + 2 > end || byteAt(der, pos) != 0x02u8) return null;
  let valStart = readDerLenAt(der, end, pos + 1, outNextPos);
  if (valStart < 0) return null;
  let contentPos: isize = 0;
  unsafe { contentPos = outNextPos[0]; }
  if (contentPos + valStart > end) return null;
  let nextPos = contentPos + valStart;
  let srcStart = contentPos;
  let srcLen = valStart;
  while (srcLen > 1 && byteAt(der, srcStart) == 0u8) {
    srcStart += 1;
    srcLen -= 1;
  }
  if (srcLen <= 0) return null;
  let out = new ByteBuffer(srcLen);
  out.writeBytes(ptrAdd(der, srcStart), srcLen);
  unsafe { outNextPos[0] = nextPos; }
  return out;
}

// Parses ASN.1 DER `RSAPublicKey ::= SEQUENCE { modulus INTEGER, publicExponent INTEGER }`.
export function parseRsaPublicKeyDer(der: u8*, len: isize): RsaPublicKey {
  let bad = RsaPublicKey { n: new ByteBuffer(0), e: new ByteBuffer(0), ok: false };
  if ((der as usize) == 0 || len < 16 || byteAt(der, 0) != 0x30u8) return bad;
  let nextPtr: isize* = 0 as isize*;
  unsafe { nextPtr = alloc(8) as isize*; }
  let seqLen = readDerLenAt(der, len, 1, nextPtr);
  if (seqLen < 0) return bad;
  let pos: isize = 0;
  unsafe { pos = nextPtr[0]; }
  if (pos + seqLen > len) return bad;
  let seqEnd = pos + seqLen;

  let nBuf = readDerPositiveInt(der, seqEnd, pos, nextPtr);
  if (nBuf == null) return bad;
  unsafe { pos = nextPtr[0]; }
  let eBuf = readDerPositiveInt(der, seqEnd, pos, nextPtr);
  if (eBuf == null) return bad;

  if (nBuf.len < 64 || nBuf.len > 512) return bad;
  if ((byteAt(nBuf.data, nBuf.len - 1) & 1u8) == 0u8) return bad;
  if (eBuf.len <= 0 || (byteAt(eBuf.data, eBuf.len - 1) & 1u8) == 0u8) return bad;
  if (eBuf.len == 1 && byteAt(eBuf.data, 0) < 3u8) return bad;
  return RsaPublicKey { n: nBuf, e: eBuf, ok: true };
}

// RFC 8017 §B.2.1 MGF1 using SHA-256.
export function mgf1Sha256(seed: u8*, seedLen: isize, out: u8*, outLen: isize): void {
  let tmp = allocBytes(seedLen + 4);
  for (let i: isize = 0; i < seedLen; i += 1) {
    setByteAt(tmp, i, byteAt(seed, i));
  }
  let digest = allocBytes(32);
  let offset: isize = 0;
  let counter: u32 = 0u32;
  while (offset < outLen) {
    setByteAt(tmp, seedLen, ((counter >> 24u32) & 0xFFu32) as u8);
    setByteAt(tmp, seedLen + 1, ((counter >> 16u32) & 0xFFu32) as u8);
    setByteAt(tmp, seedLen + 2, ((counter >> 8u32) & 0xFFu32) as u8);
    setByteAt(tmp, seedLen + 3, (counter & 0xFFu32) as u8);
    unsafe { sha256(tmp, seedLen + 4, digest); }
    let take = outLen - offset;
    if (take > 32) take = 32;
    for (let j: isize = 0; j < take; j += 1) {
      setByteAt(out, offset + j, byteAt(digest, j));
    }
    offset += take;
    counter = counter + 1u32;
  }
}

// RFC 8017 §8.2.2 RSASSA-PKCS1-v1_5 verification with SHA-256.
export function rsaVerifyPkcs1v15Sha256(
  modBe: u8*,
  modLen: isize,
  expBe: u8*,
  expLen: isize,
  msgHash32: u8*,
  sigBe: u8*,
  sigLen: isize,
): bool {
  if ((msgHash32 as usize) == 0 || (sigBe as usize) == 0) return false;
  let mOff: isize = 0;
  while (mOff < modLen && byteAt(modBe, mOff) == 0u8) mOff += 1;
  let k = modLen - mOff;
  if (k < 64 || k > 512) return false;
  let mPtr = ptrAdd(modBe, mOff);

  let sOff: isize = 0;
  while (sOff < sigLen && byteAt(sigBe, sOff) == 0u8) sOff += 1;
  if (sigLen - sOff > k) return false;
  let sPtr = ptrAdd(sigBe, sOff);
  let sLen = sigLen - sOff;

  // SHA-256 DigestInfo DER prefix (19 bytes) + 32-byte digest = 51 bytes.
  let tLen: isize = 19 + 32;
  if (k < tLen + 11) return false;

  let em = allocBytes(k);
  if (!rsaModPowBe(sPtr, sLen, expBe, expLen, mPtr, k, em)) return false;

  let expected = allocBytes(k);
  setByteAt(expected, 0, 0x00u8);
  setByteAt(expected, 1, 0x01u8);
  let padEnd = k - tLen - 1;
  for (let i: isize = 2; i < padEnd; i += 1) {
    setByteAt(expected, i, 0xFFu8);
  }
  setByteAt(expected, padEnd, 0x00u8);
  let p = padEnd + 1;
  setByteAt(expected, p + 0, 0x30u8);
  setByteAt(expected, p + 1, 0x31u8);
  setByteAt(expected, p + 2, 0x30u8);
  setByteAt(expected, p + 3, 0x0Du8);
  setByteAt(expected, p + 4, 0x06u8);
  setByteAt(expected, p + 5, 0x09u8);
  setByteAt(expected, p + 6, 0x60u8);
  setByteAt(expected, p + 7, 0x86u8);
  setByteAt(expected, p + 8, 0x48u8);
  setByteAt(expected, p + 9, 0x01u8);
  setByteAt(expected, p + 10, 0x65u8);
  setByteAt(expected, p + 11, 0x03u8);
  setByteAt(expected, p + 12, 0x04u8);
  setByteAt(expected, p + 13, 0x02u8);
  setByteAt(expected, p + 14, 0x01u8);
  setByteAt(expected, p + 15, 0x05u8);
  setByteAt(expected, p + 16, 0x00u8);
  setByteAt(expected, p + 17, 0x04u8);
  setByteAt(expected, p + 18, 0x20u8);
  for (let i: isize = 0; i < 32; i += 1) {
    setByteAt(expected, p + 19 + i, byteAt(msgHash32, i));
  }
  return constantTimeEqual(em, expected, k);
}

function byteBitLen(b: u8): i32 {
  let v = b as i32;
  let r: i32 = 0;
  while (v != 0) {
    v = v >> 1;
    r += 1;
  }
  return r;
}

// RFC 8017 §8.1.2 / §9.1.2 RSASSA-PSS verification with SHA-256 and MGF1-SHA256.
// Pass `saltLen = -1` to auto-detect salt length (e.g. X.509 certificates).
export function rsaVerifyPssSha256(
  modBe: u8*,
  modLen: isize,
  expBe: u8*,
  expLen: isize,
  msgHash32: u8*,
  sigBe: u8*,
  sigLen: isize,
  saltLen: i32 = 32,
): bool {
  if ((msgHash32 as usize) == 0 || (sigBe as usize) == 0) return false;
  let mOff: isize = 0;
  while (mOff < modLen && byteAt(modBe, mOff) == 0u8) mOff += 1;
  let k = modLen - mOff;
  if (k < 64 || k > 512) return false;
  let mPtr = ptrAdd(modBe, mOff);

  let sOff: isize = 0;
  while (sOff < sigLen && byteAt(sigBe, sOff) == 0u8) sOff += 1;
  if (sigLen - sOff > k) return false;
  let sPtr = ptrAdd(sigBe, sOff);
  let sLen = sigLen - sOff;

  let modBits = ((k - 1) as i32) * 8 + byteBitLen(byteAt(mPtr, 0));
  let emBits = modBits - 1;
  let emLen = ((emBits + 7) / 8) as isize;
  let hLen: isize = 32;
  if (emLen < hLen + 2) return false;
  if (saltLen >= 0 && emLen < hLen + (saltLen as isize) + 2) return false;

  let fullEm = allocBytes(k);
  if (!rsaModPowBe(sPtr, sLen, expBe, expLen, mPtr, k, fullEm)) return false;

  let em = fullEm;
  if (emLen == k - 1) {
    if (byteAt(fullEm, 0) != 0u8) return false;
    em = ptrAdd(fullEm, 1);
  } else if (emLen != k) {
    return false;
  }

  if (byteAt(em, emLen - 1) != 0xBCu8) return false;
  let dbLen = emLen - hLen - 1;
  let hPtr = ptrAdd(em, dbLen);

  let zeroBits = ((emLen as i32) * 8) - emBits;
  let topMask: u8 = (0xFFu32 << ((8 - zeroBits) as u32)) as u8 if zeroBits > 0 else 0u8;
  if ((byteAt(em, 0) & topMask) != 0u8) return false;

  let dbMask = allocBytes(dbLen);
  mgf1Sha256(hPtr, hLen, dbMask, dbLen);
  let db = allocBytes(dbLen);
  for (let i: isize = 0; i < dbLen; i += 1) {
    setByteAt(db, i, byteAt(em, i) ^ byteAt(dbMask, i));
  }
  if (zeroBits > 0) {
    setByteAt(db, 0, byteAt(db, 0) & (~topMask));
  }

  let actualSaltLen: isize = 0;
  let saltStart: isize = 0;
  if (saltLen >= 0) {
    actualSaltLen = saltLen as isize;
    let sepIdx = dbLen - actualSaltLen - 1;
    for (let i: isize = 0; i < sepIdx; i += 1) {
      if (byteAt(db, i) != 0u8) return false;
    }
    if (byteAt(db, sepIdx) != 0x01u8) return false;
    saltStart = sepIdx + 1;
  } else {
    let idx: isize = 0;
    while (idx < dbLen && byteAt(db, idx) == 0u8) idx += 1;
    if (idx >= dbLen || byteAt(db, idx) != 0x01u8) return false;
    saltStart = idx + 1;
    actualSaltLen = dbLen - saltStart;
  }

  let mPrime = allocBytes(8 + hLen + actualSaltLen);
  for (let i: isize = 0; i < 32; i += 1) {
    setByteAt(mPrime, 8 + i, byteAt(msgHash32, i));
  }
  for (let i: isize = 0; i < actualSaltLen; i += 1) {
    setByteAt(mPrime, 8 + 32 + i, byteAt(db, saltStart + i));
  }
  let hPrime = allocBytes(32);
  unsafe { sha256(mPrime, 8 + hLen + actualSaltLen, hPrime); }
  return constantTimeEqual(hPtr, hPrime, 32);
}
