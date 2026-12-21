// SPDX-License-Identifier: AGPL-3.0-or-later
// Arbitrary-precision signed integer (`@modelscript/std/core/bigint`).
// Sign-magnitude representation using base-2^32 limbs in little-endian order.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { growCapacity } from "@modelscript/std/core/num";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const LIMB_BASE: u64 = (1 as u64) << (32 as u64);
const LIMB_MASK: u64 = 0xFFFFFFFF as u64;
const DEC_CHUNK_BASE: u32 = 1000000000 as u32; // 10^9

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function allocLimbs(cap: isize): u32* {
  if (cap <= 0) return 0 as u32*;
  unsafe {
    return alloc((cap as usize) * 4) as u32*;
  }
}

function bitLenLimbs(limbs: u32*, len: isize): i32 {
  if (len <= 0) return 0;
  let top: u32 = 0 as u32;
  unsafe {
    top = limbs[len - 1];
  }
  let b = 0;
  while (top != (0 as u32)) {
    b += 1;
    top = top >> 1;
  }
  return ((len - 1) as i32) * 32 + b;
}

function getBit(limbs: u32*, len: isize, bitIdx: i32): u32 {
  let w = (bitIdx >> 5) as isize;
  if (w < 0 || w >= len) return 0 as u32;
  unsafe {
    return (limbs[w] >> (bitIdx & 31)) & (1 as u32);
  }
}

function cmpMag(a: u32*, al: isize, b: u32*, bl: isize): i32 {
  if (al != bl) return 1 if al > bl else -1;
  unsafe {
    let i = al - 1;
    while (i >= 0) {
      let av = a[i];
      let bv = b[i];
      if (av != bv) return 1 if av > bv else -1;
      i -= 1;
    }
  }
  return 0;
}

function trimLen(limbs: u32*, len: isize): isize {
  let n = len;
  unsafe {
    while (n > 0 && limbs[n - 1] == (0 as u32)) n -= 1;
  }
  return n;
}

function addMag(a: u32*, al: isize, b: u32*, bl: isize): BigInt {
  let maxLen = al if al > bl else bl;
  let out = allocLimbs(maxLen + 1);
  let carry = 0 as u64;
  unsafe {
    for (let i: isize = 0; i < maxLen; i += 1) {
      let av = (a[i] as u64) if i < al else (0 as u64);
      let bv = (b[i] as u64) if i < bl else (0 as u64);
      let sum = av + bv + carry;
      out[i] = (sum & LIMB_MASK) as u32;
      carry = sum >> (32 as u64);
    }
  }
  let outLen = maxLen;
  if (carry != (0 as u64)) {
    unsafe {
      out[outLen] = carry as u32;
    }
    outLen += 1;
  }
  outLen = trimLen(out, outLen);
  if (outLen == 0) return BigInt.zero();
  return BigInt.fromRaw(1, out, outLen);
}

// Assumes |a| >= |b|.
function subMag(a: u32*, al: isize, b: u32*, bl: isize): BigInt {
  let out = allocLimbs(al);
  let borrow = 0 as u64;
  unsafe {
    for (let i: isize = 0; i < al; i += 1) {
      let av = a[i] as u64;
      let bv = (b[i] as u64) if i < bl else (0 as u64);
      let sub = bv + borrow;
      if (av >= sub) {
        out[i] = (av - sub) as u32;
        borrow = 0 as u64;
      } else {
        out[i] = (LIMB_BASE + av - sub) as u32;
        borrow = 1 as u64;
      }
    }
  }
  let outLen = trimLen(out, al);
  if (outLen == 0) return BigInt.zero();
  return BigInt.fromRaw(1, out, outLen);
}

function mulMag(a: u32*, al: isize, b: u32*, bl: isize): BigInt {
  if (al == 0 || bl == 0) return BigInt.zero();
  let total = al + bl;
  let out = allocLimbs(total);
  unsafe {
    for (let i: isize = 0; i < total; i += 1) out[i] = 0 as u32;
    for (let i: isize = 0; i < al; i += 1) {
      let av = a[i] as u64;
      if (av == (0 as u64)) continue;
      let carry = 0 as u64;
      for (let j: isize = 0; j < bl; j += 1) {
        let cur = (out[i + j] as u64) + av * (b[j] as u64) + carry;
        out[i + j] = (cur & LIMB_MASK) as u32;
        carry = cur >> (32 as u64);
      }
      let k = i + bl;
      while (carry != (0 as u64)) {
        let cur = (out[k] as u64) + carry;
        out[k] = (cur & LIMB_MASK) as u32;
        carry = cur >> (32 as u64);
        k += 1;
      }
    }
  }
  let outLen = trimLen(out, total);
  if (outLen == 0) return BigInt.zero();
  return BigInt.fromRaw(1, out, outLen);
}

function divRemU32(a: u32*, al: isize, d: u32): BigInt {
  let d64 = d as u64;
  let out = allocLimbs(al);
  let rem = 0 as u64;
  unsafe {
    let i = al - 1;
    while (i >= 0) {
      let cur = (rem << (32 as u64)) | (a[i] as u64);
      out[i] = (cur / d64) as u32;
      rem = cur % d64;
      i -= 1;
    }
  }
  let outLen = trimLen(out, al);
  if (outLen == 0) return BigInt.zero();
  return BigInt.fromRaw(1, out, outLen);
}

function modU32(a: u32*, al: isize, d: u32): u32 {
  let d64 = d as u64;
  let rem = 0 as u64;
  unsafe {
    let i = al - 1;
    while (i >= 0) {
      let cur = (rem << (32 as u64)) | (a[i] as u64);
      rem = cur % d64;
      i -= 1;
    }
  }
  return rem as u32;
}

function shl1InPlace(a: u32*, len: isize, cap: isize): isize {
  let carry = 0 as u32;
  unsafe {
    for (let i: isize = 0; i < len; i += 1) {
      let w = a[i];
      a[i] = (w << 1) | carry;
      carry = w >> 31;
    }
    if (carry != (0 as u32) && len < cap) {
      a[len] = carry;
      return len + 1;
    }
  }
  return len;
}

function subInPlace(a: u32*, al: isize, b: u32*, bl: isize): isize {
  let borrow = 0 as u64;
  unsafe {
    for (let i: isize = 0; i < al; i += 1) {
      let av = a[i] as u64;
      let bv = (b[i] as u64) if i < bl else (0 as u64);
      let sub = bv + borrow;
      if (av >= sub) {
        a[i] = (av - sub) as u32;
        borrow = 0 as u64;
      } else {
        a[i] = (LIMB_BASE + av - sub) as u32;
        borrow = 1 as u64;
      }
    }
  }
  return trimLen(a, al);
}

struct DivModMagResult {
  q: BigInt;
  r: BigInt;
}

function divModMag(a: u32*, al: isize, b: u32*, bl: isize): DivModMagResult {
  let cmp = cmpMag(a, al, b, bl);
  if (cmp < 0) {
    let rBuf = allocLimbs(al);
    if (al > 0) copyBytes(rBuf as usize, a as usize, al * 4);
    let rVal = BigInt.zero() if al == 0 else BigInt.fromRaw(1, rBuf, al);
    return DivModMagResult { q: BigInt.zero(), r: rVal };
  }
  if (bl == 1) {
    let d: u32 = 0 as u32;
    unsafe {
      d = b[0];
    }
    let qVal = divRemU32(a, al, d);
    let rem = modU32(a, al, d);
    let rVal = BigInt.zero();
    if (rem != (0 as u32)) {
      let rBuf = allocLimbs(1);
      unsafe {
        rBuf[0] = rem;
      }
      rVal = BigInt.fromRaw(1, rBuf, 1);
    }
    return DivModMagResult { q: qVal, r: rVal };
  }

  let q = allocLimbs(al);
  unsafe {
    for (let i: isize = 0; i < al; i += 1) q[i] = 0 as u32;
  }
  let remCap = bl + 1;
  let rem = allocLimbs(remCap);
  let remLen: isize = 0;

  let bits = bitLenLimbs(a, al);
  let bitIdx = bits - 1;
  while (bitIdx >= 0) {
    remLen = shl1InPlace(rem, remLen, remCap);
    let bit = getBit(a, al, bitIdx);
    if (bit != (0 as u32)) {
      unsafe {
        if (remLen == 0) {
          rem[0] = 1 as u32;
          remLen = 1;
        } else {
          rem[0] = rem[0] | (1 as u32);
        }
      }
    }
    if (cmpMag(rem, remLen, b, bl) >= 0) {
      remLen = subInPlace(rem, remLen, b, bl);
      let qw = (bitIdx >> 5) as isize;
      unsafe {
        q[qw] = q[qw] | ((1 as u32) << (bitIdx & 31));
      }
    }
    bitIdx -= 1;
  }

  let qLen = trimLen(q, al);
  remLen = trimLen(rem, remLen);
  let qVal = BigInt.zero() if qLen == 0 else BigInt.fromRaw(1, q, qLen);
  let rVal = BigInt.zero() if remLen == 0 else BigInt.fromRaw(1, rem, remLen);
  return DivModMagResult { q: qVal, r: rVal };
}

function mulAddU32InPlace(a: u32*, len: isize, cap: isize, mul: u32, add: u32): isize {
  let carry = add as u64;
  let m64 = mul as u64;
  unsafe {
    for (let i: isize = 0; i < len; i += 1) {
      let prod = (a[i] as u64) * m64 + carry;
      a[i] = (prod & LIMB_MASK) as u32;
      carry = prod >> (32 as u64);
    }
    let curLen = len;
    if (carry != (0 as u64) && curLen < cap) {
      a[curLen] = carry as u32;
      curLen += 1;
    }
    return curLen;
  }
}

export class BigInt {
  sign: i32; // -1, 0, or 1
  limbs: u32*;
  len: isize;

  private constructor(sign: i32, limbs: u32*, len: isize) {
    this.sign = sign;
    this.limbs = limbs;
    this.len = len;
  }

  static zero(): BigInt {
    return new BigInt(0, 0 as u32*, 0);
  }

  static fromRaw(sign: i32, limbs: u32*, len: isize): BigInt {
    let n = trimLen(limbs, len);
    if (n == 0 || sign == 0) return BigInt.zero();
    return new BigInt(1 if sign > 0 else -1, limbs, n);
  }

  static fromI64(value: i64): BigInt {
    if (value == (0 as i64)) return BigInt.zero();
    let neg = value < (0 as i64);
    let mag: u64 = ((0 as u64) - (value as u64)) if neg else (value as u64);
    let lo = (mag & LIMB_MASK) as u32;
    let hi = (mag >> (32 as u64)) as u32;
    if (hi == (0 as u32)) {
      let limbs = allocLimbs(1);
      unsafe {
        limbs[0] = lo;
      }
      return new BigInt(-1 if neg else 1, limbs, 1);
    }
    let limbs = allocLimbs(2);
    unsafe {
      limbs[0] = lo;
      limbs[1] = hi;
    }
    return new BigInt(-1 if neg else 1, limbs, 2);
  }

  static fromString(text: String): BigInt throws Error {
    let n = text.len;
    if (n <= 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("bigint: empty string" as usize));
    }
    let i: isize = 0;
    let neg = false;
    if (strByteAt(text, 0) == 45u8) {
      neg = true;
      i = 1;
    } else if (strByteAt(text, 0) == 43u8) {
      i = 1;
    }
    if (i >= n) {
      throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("bigint: missing digits" as usize));
    }
    while (i < n && strByteAt(text, i) == 48u8) i += 1;
    if (i >= n) return BigInt.zero();

    // Validate all remaining bytes before allocating.
    let digitStart = i;
    for (let k = digitStart; k < n; k += 1) {
      let c = strByteAt(text, k);
      if (c < 48u8 || c > 57u8) {
        throw Error.withMessage(ErrorKind.InvalidInput, k as i32, String.fromCString("bigint: invalid digit" as usize));
      }
    }

    let digitCount = n - digitStart;
    // Upper bound on base-2^32 limbs: ceil(digitCount / 9) + 1.
    let initCap = (digitCount / 9) + 2;
    let cap: isize = growCapacity(0, initCap as usize, 4) as isize;
    let limbs = allocLimbs(cap);
    let len: isize = 0;

    let p = digitStart;
    while (p < n) {
      let chunk = 0 as u32;
      let mul = 1 as u32;
      let end = p + 9;
      if (end > n) end = n;
      while (p < end) {
        chunk = chunk * (10 as u32) + ((strByteAt(text, p) - 48u8) as u32);
        mul = mul * (10 as u32);
        p += 1;
      }
      if (len >= cap) {
        let newCap = growCapacity(cap as usize, (len + 1) as usize, 4) as isize;
        let next = allocLimbs(newCap);
        copyBytes(next as usize, limbs as usize, len * 4);
        limbs = next;
        cap = newCap;
      }
      len = mulAddU32InPlace(limbs, len, cap, mul, chunk);
    }
    return BigInt.fromRaw(-1 if neg else 1, limbs, len);
  }

  isZero(): bool {
    return this.sign == 0 || this.len == 0;
  }

  neg(): BigInt {
    if (this.isZero()) return BigInt.zero();
    return new BigInt(-this.sign, this.limbs, this.len);
  }

  abs(): BigInt {
    if (this.isZero()) return BigInt.zero();
    if (this.sign > 0) return this;
    return new BigInt(1, this.limbs, this.len);
  }

  compare(other: BigInt): i32 {
    if (this.sign != other.sign) return 1 if this.sign > other.sign else -1;
    if (this.sign == 0) return 0;
    let magCmp = cmpMag(this.limbs, this.len, other.limbs, other.len);
    return magCmp if this.sign > 0 else -magCmp;
  }

  equals(other: BigInt): bool {
    return this.compare(other) == 0;
  }

  add(other: BigInt): BigInt {
    if (this.isZero()) return other;
    if (other.isZero()) return this;
    if (this.sign == other.sign) {
      let sum = addMag(this.limbs, this.len, other.limbs, other.len);
      return BigInt.fromRaw(this.sign, sum.limbs, sum.len);
    }
    let cmp = cmpMag(this.limbs, this.len, other.limbs, other.len);
    if (cmp == 0) return BigInt.zero();
    if (cmp > 0) {
      let diff = subMag(this.limbs, this.len, other.limbs, other.len);
      return BigInt.fromRaw(this.sign, diff.limbs, diff.len);
    }
    let diff = subMag(other.limbs, other.len, this.limbs, this.len);
    return BigInt.fromRaw(other.sign, diff.limbs, diff.len);
  }

  sub(other: BigInt): BigInt {
    if (other.isZero()) return this;
    return this.add(other.neg());
  }

  mul(other: BigInt): BigInt {
    if (this.isZero() || other.isZero()) return BigInt.zero();
    let prod = mulMag(this.limbs, this.len, other.limbs, other.len);
    let s = 1 if this.sign == other.sign else -1;
    return BigInt.fromRaw(s, prod.limbs, prod.len);
  }

  div(other: BigInt): BigInt throws Error {
    if (other.isZero()) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("bigint: division by zero" as usize));
    }
    if (this.isZero()) return BigInt.zero();
    let dm = divModMag(this.limbs, this.len, other.limbs, other.len);
    if (dm.q.isZero()) return BigInt.zero();
    let s = 1 if this.sign == other.sign else -1;
    return BigInt.fromRaw(s, dm.q.limbs, dm.q.len);
  }

  rem(other: BigInt): BigInt throws Error {
    if (other.isZero()) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("bigint: division by zero" as usize));
    }
    if (this.isZero()) return BigInt.zero();
    let dm = divModMag(this.limbs, this.len, other.limbs, other.len);
    if (dm.r.isZero()) return BigInt.zero();
    return BigInt.fromRaw(this.sign, dm.r.limbs, dm.r.len);
  }

  toString(): String {
    if (this.isZero()) return String.fromCString("0" as usize);
    let workLen = this.len;
    let work = allocLimbs(workLen);
    copyBytes(work as usize, this.limbs as usize, workLen * 4);

    let chunkCap = workLen + 2;
    let chunks = allocLimbs(chunkCap);
    let chunkCount: isize = 0;
    let base64 = DEC_CHUNK_BASE as u64;

    while (workLen > 0) {
      let rem = 0 as u64;
      unsafe {
        let i = workLen - 1;
        while (i >= 0) {
          let cur = (rem << (32 as u64)) | (work[i] as u64);
          work[i] = (cur / base64) as u32;
          rem = cur % base64;
          i -= 1;
        }
      }
      workLen = trimLen(work, workLen);
      unsafe {
        chunks[chunkCount] = rem as u32;
      }
      chunkCount += 1;
    }

    let out = new ByteBuffer(chunkCount * 9 + 2);
    if (this.sign < 0) out.writeByte(45); // '-'
    let topIdx = chunkCount - 1;
    unsafe {
      out.writeDecimalU64(chunks[topIdx] as u64);
    }
    let ci = topIdx - 1;
    while (ci >= 0) {
      let c: u32 = 0 as u32;
      unsafe {
        c = chunks[ci];
      }
      let place = 100000000 as u32;
      while (place > (0 as u32)) {
        out.writeByte(48 + (((c / place) % (10 as u32)) as i32));
        place = place / (10 as u32);
      }
      ci -= 1;
    }
    return out.toView();
  }
}
