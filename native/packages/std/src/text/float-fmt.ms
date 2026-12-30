// SPDX-License-Identifier: AGPL-3.0-or-later
// Exact shortest round-trip IEEE-754 binary64 formatter using Dragon4 (Burger-Dybvig)
// and ECMA-262 §7.1.12.1 / RFC 8785 §3.2.2.3 decimal formatting rules (`@modelscript/std/text/float-fmt`).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "./byte-buffer";
import { String } from "./string";

// 48 x 32-bit limbs = 1536 bits (comfortably covers full binary64 range [-1074, 971] + 10^324).
const BIG_MAX_LIMBS: isize = 48;

struct BigBuf {
  limbs: u32*;
  len: isize;
}

function bigZero(limbs: u32*): BigBuf {
  unsafe {
    limbs[0] = 0u32;
  }
  return BigBuf { limbs: limbs, len: 0 };
}

function bigFromU64(limbs: u32*, v: u64): BigBuf {
  if (v == (0 as u64)) {
    unsafe { limbs[0] = 0u32; }
    return BigBuf { limbs: limbs, len: 0 };
  }
  let lo = (v & (0xffffffff as u64)) as u32;
  let hi = (v >> (32 as u64)) as u32;
  unsafe {
    limbs[0] = lo;
    if (hi != 0u32) {
      limbs[1] = hi;
      return BigBuf { limbs: limbs, len: 2 };
    }
  }
  return BigBuf { limbs: limbs, len: 1 };
}

function bigCopy(dst: u32*, src: BigBuf): BigBuf {
  unsafe {
    for (let i: isize = 0; i < src.len; i += 1) {
      dst[i] = src.limbs[i];
    }
  }
  return BigBuf { limbs: dst, len: src.len };
}

function bigTrim(a: BigBuf): BigBuf {
  let n = a.len;
  unsafe {
    while (n > 0 && a.limbs[n - 1] == 0u32) {
      n -= 1;
    }
  }
  return BigBuf { limbs: a.limbs, len: n };
}

function bigCompare(a: BigBuf, b: BigBuf): i32 {
  if (a.len != b.len) {
    return 1 if a.len > b.len else -1;
  }
  let i = a.len - 1;
  unsafe {
    while (i >= 0) {
      let av = a.limbs[i];
      let bv = b.limbs[i];
      if (av != bv) {
        return 1 if av > bv else -1;
      }
      i -= 1;
    }
  }
  return 0;
}

function bigMulSmall(a: BigBuf, mul: u32): BigBuf {
  if (a.len == 0 || mul == 0u32) {
    return bigZero(a.limbs);
  }
  if (mul == 1u32) return a;
  let carry: u64 = 0 as u64;
  let m = mul as u64;
  let n = a.len;
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      let prod = (a.limbs[i] as u64) * m + carry;
      a.limbs[i] = (prod & (0xffffffff as u64)) as u32;
      carry = prod >> (32 as u64);
    }
    if (carry != (0 as u64) && n < BIG_MAX_LIMBS) {
      a.limbs[n] = carry as u32;
      n += 1;
    }
  }
  return BigBuf { limbs: a.limbs, len: n };
}

function bigMulPow5(a: BigBuf, exp: i32): BigBuf {
  let rem = exp;
  let cur = a;
  while (rem >= 13) {
    cur = bigMulSmall(cur, 1220703125u32); // 5^13
    rem -= 13;
  }
  while (rem >= 4) {
    cur = bigMulSmall(cur, 625u32); // 5^4
    rem -= 4;
  }
  while (rem > 0) {
    cur = bigMulSmall(cur, 5u32);
    rem -= 1;
  }
  return cur;
}

function bigShiftLeft(a: BigBuf, shift: i32): BigBuf {
  if (a.len == 0 || shift <= 0) return a;
  let wordShift = (shift / 32) as isize;
  let bitShift = shift % 32;
  let oldLen = a.len;
  let newLen = oldLen + wordShift;
  if (newLen >= BIG_MAX_LIMBS) newLen = BIG_MAX_LIMBS;
  unsafe {
    if (bitShift == 0) {
      let i = oldLen - 1;
      while (i >= 0) {
        let dst = i + wordShift;
        if (dst < BIG_MAX_LIMBS) a.limbs[dst] = a.limbs[i];
        i -= 1;
      }
    } else {
      let invShift = 32 - bitShift;
      let carry: u32 = 0u32;
      // Shift from top down after computing possible extra limb.
      let topCarry = a.limbs[oldLen - 1] >> (invShift as u32);
      if (topCarry != 0u32 && newLen < BIG_MAX_LIMBS) {
        a.limbs[newLen] = topCarry;
        newLen += 1;
      }
      let i = oldLen - 1;
      while (i >= 0) {
        let cur = a.limbs[i];
        let prev = a.limbs[i - 1] if i > 0 else 0u32;
        let dst = i + wordShift;
        if (dst < BIG_MAX_LIMBS) {
          a.limbs[dst] = (cur << (bitShift as u32)) | (prev >> (invShift as u32));
        }
        i -= 1;
      }
      let _c = carry;
    }
    for (let z: isize = 0; z < wordShift && z < BIG_MAX_LIMBS; z += 1) {
      a.limbs[z] = 0u32;
    }
  }
  return bigTrim(BigBuf { limbs: a.limbs, len: newLen });
}

function bigMulPow10(a: BigBuf, exp: i32): BigBuf {
  if (exp <= 0) return a;
  return bigShiftLeft(bigMulPow5(a, exp), exp);
}

// Writes `a + b` into `out`.
function bigAddInto(out: u32*, a: BigBuf, b: BigBuf): BigBuf {
  let maxLen = a.len if a.len >= b.len else b.len;
  let carry: u64 = 0 as u64;
  unsafe {
    for (let i: isize = 0; i < maxLen; i += 1) {
      let av = (a.limbs[i] as u64) if i < a.len else (0 as u64);
      let bv = (b.limbs[i] as u64) if i < b.len else (0 as u64);
      let sum = av + bv + carry;
      out[i] = (sum & (0xffffffff as u64)) as u32;
      carry = sum >> (32 as u64);
    }
    let len = maxLen;
    if (carry != (0 as u64) && len < BIG_MAX_LIMBS) {
      out[len] = carry as u32;
      len += 1;
    }
    return bigTrim(BigBuf { limbs: out, len: len });
  }
}

// Computes `a = a - b` assuming `a >= b`.
function bigSubInPlace(a: BigBuf, b: BigBuf): BigBuf {
  let borrow: i64 = 0 as i64;
  unsafe {
    for (let i: isize = 0; i < a.len; i += 1) {
      let av = a.limbs[i] as i64;
      let bv = (b.limbs[i] as i64) if i < b.len else (0 as i64);
      let diff = av - bv - borrow;
      if (diff < (0 as i64)) {
        diff += (4294967296 as i64);
        borrow = 1 as i64;
      } else {
        borrow = 0 as i64;
      }
      a.limbs[i] = diff as u32;
    }
  }
  return bigTrim(a);
}

@alloc(ManualScratch)
function f64ToU64Bits(value: f64): u64 {
  let mark = scratchMark();
  let bits: u64 = 0 as u64;
  unsafe {
    let slot = scratchAlloc(8);
    store<f64>(slot, value);
    bits = load<u64>(slot);
  }
  scratchReset(mark);
  return bits;
}

function highestBitIndexU64(v: u64): i32 {
  let idx: i32 = 0;
  let x = v;
  while (x > (1 as u64)) {
    x = x >> (1 as u64);
    idx += 1;
  }
  return idx;
}

function floorDivLog10(bitExp: i32): i32 {
  // Approximate floor(bitExp * log10(2)) using 30103 / 100000 (safe underestimate for negative too).
  let num = bitExp * 30103;
  if (num >= 0) return num / 100000;
  return (num - 99999) / 100000;
}

function copyToString(s: ByteBuffer): String {
  let n = s.len;
  if (n <= 0) return String.new(0, 0);
  let dst = alloc(n as usize);
  unsafe {
    let d = dst as u8*;
    for (let i: isize = 0; i < n; i += 1) {
      d[i] = s.data[i];
    }
  }
  return String.new(dst, n);
}

@alloc(ManualScratch)
function formatF64Internal(value: f64, preserveNegZero: bool): String {
  let bits = f64ToU64Bits(value);
  let sign = (bits >> (63 as u64)) != (0 as u64);
  let expBits = ((bits >> (52 as u64)) & (0x7ff as u64)) as i32;
  let frac = bits & (0x000fffffffffffff as u64);

  if (expBits == 0x7ff) {
    if (frac != (0 as u64)) return String.fromCString("NaN" as usize);
    return String.fromCString("-Infinity" as usize) if sign else String.fromCString("Infinity" as usize);
  }
  if (expBits == 0 && frac == (0 as u64)) {
    if (preserveNegZero && sign) return String.fromCString("-0" as usize);
    return String.fromCString("0" as usize);
  }

  // Fast path for exact integers in [-(2^53), 2^53].
  let absBits = bits & (0x7fffffffffffffff as u64);
  if (absBits <= (0x4340000000000000 as u64)) {
    let asInt = value as i64;
    if ((asInt as f64) == value) {
      let ib = new ByteBuffer(24);
      ib.writeDecimalI64(asInt);
      return copyToString(ib);
    }
  }

  let m: u64 = frac;
  let e2: i32 = -1074;
  let lowBoundaryTight = false;
  if (expBits != 0) {
    m = (0x0010000000000000 as u64) | frac;
    e2 = expBits - 1075;
    lowBoundaryTight = (frac == (0 as u64)) && (expBits > 1);
  }
  let acceptBounds = (m & (1 as u64)) == (0 as u64);

  let mark = scratchMark();
  let digitsPtr: u8* = 0 as u8*;
  let digitCount: i32 = 0;
  let decPoint: i32 = 0; // ECMA-262 `n`: decimal point position from left of digits[0..digitCount)

  unsafe {
    let stride = (BIG_MAX_LIMBS as usize) * 4;
    let rBuf = scratchAlloc(stride) as u32*;
    let sBuf = scratchAlloc(stride) as u32*;
    let mpBuf = scratchAlloc(stride) as u32*;
    let mmBuf = scratchAlloc(stride) as u32*;
    let tmpBuf = scratchAlloc(stride) as u32*;
    digitsPtr = scratchAlloc(32) as u8*;

    let fShift: i32 = 1 if lowBoundaryTight else 0;
    let r = bigFromU64(rBuf, m);
    let s = bigFromU64(sBuf, 1 as u64);
    let mPlus = bigFromU64(mpBuf, 1 as u64);
    let mMinus = bigFromU64(mmBuf, 1 as u64);

    if (e2 >= 0) {
      r = bigShiftLeft(r, e2 + 1 + fShift);
      s = bigShiftLeft(s, 1 + fShift);
      mPlus = bigShiftLeft(mPlus, e2 + fShift);
      mMinus = bigShiftLeft(mMinus, e2);
    } else {
      r = bigShiftLeft(r, 1 + fShift);
      s = bigShiftLeft(s, -e2 + 1 + fShift);
      mPlus = bigShiftLeft(mPlus, fShift);
      // mMinus remains 1.
    }

    // Estimate base-10 exponent `estK` such that value ~= 0.d0 d1 ... * 10^estK.
    let bitPos = highestBitIndexU64(m) + e2;
    let estK = floorDivLog10(bitPos) + 1;
    if (estK >= 0) {
      s = bigMulPow10(s, estK);
    } else {
      let negK = -estK;
      r = bigMulPow10(r, negK);
      mPlus = bigMulPow10(mPlus, negK);
      mMinus = bigMulPow10(mMinus, negK);
    }

    // Fixup estK so that 0.1 <= value / 10^estK < 1.0 (at most 1-2 iterations).
    while (true) {
      let hi = bigAddInto(tmpBuf, r, mPlus);
      let cmp = bigCompare(hi, s);
      if ((acceptBounds && cmp >= 0) || (!acceptBounds && cmp > 0)) {
        s = bigMulSmall(s, 10u32);
        estK += 1;
      } else {
        break;
      }
    }
    while (true) {
      let hi = bigAddInto(tmpBuf, r, mPlus);
      let hi10 = bigMulSmall(hi, 10u32);
      let cmp = bigCompare(hi10, s);
      if ((acceptBounds && cmp < 0) || (!acceptBounds && cmp <= 0)) {
        r = bigMulSmall(r, 10u32);
        mPlus = bigMulSmall(mPlus, 10u32);
        mMinus = bigMulSmall(mMinus, 10u32);
        estK -= 1;
      } else {
        break;
      }
    }

    decPoint = estK;

    // Extract shortest decimal digits.
    while (digitCount < 24) {
      r = bigMulSmall(r, 10u32);
      mPlus = bigMulSmall(mPlus, 10u32);
      mMinus = bigMulSmall(mMinus, 10u32);

      let q: i32 = 0;
      while (q < 9 && bigCompare(r, s) >= 0) {
        r = bigSubInPlace(r, s);
        q += 1;
      }

      let cmpLow = bigCompare(r, mMinus);
      let low = (cmpLow <= 0) if acceptBounds else (cmpLow < 0);

      let hi = bigAddInto(tmpBuf, r, mPlus);
      let cmpHigh = bigCompare(hi, s);
      let high = (cmpHigh >= 0) if acceptBounds else (cmpHigh > 0);

      if (!low && !high) {
        digitsPtr[digitCount] = (48 + q) as u8;
        digitCount += 1;
      } else if (low && !high) {
        digitsPtr[digitCount] = (48 + q) as u8;
        digitCount += 1;
        break;
      } else if (!low && high) {
        digitsPtr[digitCount] = (48 + q + 1) as u8;
        digitCount += 1;
        break;
      } else {
        // Both low & high: choose closer boundary, ties to even digit.
        let r2 = bigCopy(tmpBuf, r);
        r2 = bigShiftLeft(r2, 1);
        let cmp2 = bigCompare(r2, s);
        if (cmp2 < 0 || (cmp2 == 0 && (q & 1) == 0)) {
          digitsPtr[digitCount] = (48 + q) as u8;
        } else {
          digitsPtr[digitCount] = (48 + q + 1) as u8;
        }
        digitCount += 1;
        break;
      }
    }

    // Propagate carry if last rounded digit became ':' (58).
    let ci = digitCount - 1;
    while (ci >= 0 && digitsPtr[ci] == 58u8) {
      digitsPtr[ci] = 48u8;
      if (ci == 0) {
        for (let sh = digitCount; sh > 0; sh -= 1) {
          digitsPtr[sh] = digitsPtr[sh - 1];
        }
        digitsPtr[0] = 49u8;
        digitCount += 1;
        decPoint += 1;
        break;
      }
      digitsPtr[ci - 1] = (digitsPtr[ci - 1] + 1u8);
      ci -= 1;
    }

    // Trim trailing zeros.
    while (digitCount > 1 && digitsPtr[digitCount - 1] == 48u8) {
      digitCount -= 1;
    }

    // Format per ECMA-262 §7.1.12.1 (RFC 8785 §3.2.2.3).
    let out = new ByteBuffer(digitCount + 16);
    if (sign) out.writeByte(45); // '-'
    let k = digitCount;
    let n = decPoint;

    if (k <= n && n <= 21) {
      out.writeBytes(digitsPtr, k as isize);
      for (let z = k; z < n; z += 1) out.writeByte(48);
    } else if (n > 0 && n <= 21) {
      out.writeBytes(digitsPtr, n as isize);
      out.writeByte(46); // '.'
      out.writeBytes(((digitsPtr as usize) + (n as usize)) as u8*, (k - n) as isize);
    } else if (n > -6 && n <= 0) {
      out.writeString("0." as u8*);
      for (let z = 0; z < -n; z += 1) out.writeByte(48);
      out.writeBytes(digitsPtr, k as isize);
    } else {
      out.writeByte(digitsPtr[0] as i32);
      if (k > 1) {
        out.writeByte(46); // '.'
        out.writeBytes(((digitsPtr as usize) + (1 as usize)) as u8*, (k - 1) as isize);
      }
      out.writeByte(101); // 'e'
      let sciExp = n - 1;
      if (sciExp >= 0) {
        out.writeByte(43); // '+'
      }
      out.writeDecimalI64(sciExp as i64);
    }

    scratchReset(mark);
    return copyToString(out);
  }
}

// Formats an IEEE-754 binary64 using exact shortest round-trip digits per ECMA-262 §7.1.12.1
// and RFC 8785 (JCS) §3.2.2.3 (`-0.0` normalizes to `"0"`).
export function formatF64Ecma(value: f64): String {
  return formatF64Internal(value, false);
}

// Formats an IEEE-754 binary64 using exact shortest round-trip digits, preserving `"-0"`.
export function formatF64Shortest(value: f64): String {
  return formatF64Internal(value, true);
}
