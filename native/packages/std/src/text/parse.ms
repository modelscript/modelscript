// SPDX-License-Identifier: AGPL-3.0-or-later
// Strict number parsing for `String`. Rejects empty input, stray characters and overflow via `throws Error`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function parseMagnitude(text: String, limit: u64): u64 throws Error {
  if (text.len <= 0) throw Error.new(ErrorKind.InvalidInput, 0);
  let ten = 10 as u64;
  let acc = 0 as u64;
  for (let i: isize = 0; i < text.len; i += 1) {
    let c = strByteAt(text, i) as i32;
    if (c < 48 || c > 57) throw Error.new(ErrorKind.InvalidInput, 0);
    let digit = (c - 48) as u64;
    if (acc > (limit - digit) / ten) throw Error.new(ErrorKind.OutOfBounds, 0);
    acc = acc * ten + digit;
  }
  return acc;
}

export function parseI64(text: String): i64 throws Error {
  let negative = text.len > 0 && strByteAt(text, 0) == 45u8;
  let digits = text;
  if (negative || (text.len > 0 && strByteAt(text, 0) == 43u8)) digits = text.slice(1, text.len);
  let limit = 9223372036854775807 as u64;
  if (negative) limit = limit + (1 as u64);
  let magnitude = parseMagnitude(digits, limit);
  if (negative) return ((0 as u64) - magnitude) as i64;
  return magnitude as i64;
}

function digitValueForRadix(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;       // '0'..'9'
  if (c >= 65 && c <= 90) return c - 55;       // 'A'..'Z'
  if (c >= 97 && c <= 122) return c - 87;      // 'a'..'z'
  return -1;
}

function parseMagnitudeRadix(text: String, radix: i32, limit: u64): u64 throws Error {
  if (radix < 2 || radix > 36) throw Error.new(ErrorKind.InvalidInput, 0);
  if (text.len <= 0) throw Error.new(ErrorKind.InvalidInput, 0);
  let r = radix as u64;
  let acc = 0 as u64;
  for (let i: isize = 0; i < text.len; i += 1) {
    let dv = digitValueForRadix(strByteAt(text, i) as i32);
    if (dv < 0 || dv >= radix) throw Error.new(ErrorKind.InvalidInput, 0);
    let digit = dv as u64;
    if (acc > (limit - digit) / r) throw Error.new(ErrorKind.OutOfBounds, 0);
    acc = acc * r + digit;
  }
  return acc;
}

export function parseI64Radix(text: String, radix: i32): i64 throws Error {
  if (radix < 2 || radix > 36) throw Error.new(ErrorKind.InvalidInput, 0);
  let negative = text.len > 0 && strByteAt(text, 0) == 45u8;
  let digits = text;
  if (negative || (text.len > 0 && strByteAt(text, 0) == 43u8)) digits = text.slice(1, text.len);
  let limit = 9223372036854775807 as u64;
  if (negative) limit = limit + (1 as u64);
  let magnitude = parseMagnitudeRadix(digits, radix, limit);
  if (negative) return ((0 as u64) - magnitude) as i64;
  return magnitude as i64;
}

export function parseU64Radix(text: String, radix: i32): u64 throws Error {
  if (radix < 2 || radix > 36) throw Error.new(ErrorKind.InvalidInput, 0);
  let digits = text;
  if (text.len > 0 && strByteAt(text, 0) == 43u8) digits = text.slice(1, text.len);
  return parseMagnitudeRadix(digits, radix, 0xFFFFFFFFFFFFFFFF as u64);
}

export function parseU64(text: String): u64 throws Error {
  return parseU64Radix(text, 10);
}

export function parseI32(text: String): i32 throws Error {
  let wide = parseI64(text);
  if (wide < (-2147483648 as i64) || wide > (2147483647 as i64)) {
    throw Error.new(ErrorKind.OutOfBounds, 0);
  }
  return wide as i32;
}

const FP_MAX_DIGITS: i32 = 768;
const FP_BIG_WORDS: i32 = 224;

function fpBiMulAddU32(a: u32*, len: i32, mul: u32, add: u32): i32 {
  let carry = add as u64;
  let m64 = mul as u64;
  let curLen = len;
  unsafe {
    for (let i = 0; i < curLen; i += 1) {
      let prod = (a[i] as u64) * m64 + carry;
      a[i] = prod as u32;
      carry = prod >> 32;
    }
    if (carry != (0 as u64) && curLen < FP_BIG_WORDS) {
      a[curLen] = carry as u32;
      curLen += 1;
    }
  }
  return curLen;
}

function fpBiMulPow5(a: u32*, len: i32, exp: i32): i32 {
  let curLen = len;
  let e = exp;
  while (e >= 9) {
    curLen = fpBiMulAddU32(a, curLen, 1953125 as u32, 0 as u32);
    e -= 9;
  }
  if (e > 0) {
    let p = 1 as u32;
    for (let k = 0; k < e; k += 1) p = p * (5 as u32);
    curLen = fpBiMulAddU32(a, curLen, p, 0 as u32);
  }
  return curLen;
}

function fpBiShl(a: u32*, len: i32, bits: i32): i32 {
  if (len <= 0 || bits <= 0) return len;
  let wordShift = bits >> 5;
  let bitShift = bits & 31;
  unsafe {
    if (bitShift == 0) {
      let newLen = len + wordShift;
      if (newLen > FP_BIG_WORDS) newLen = FP_BIG_WORDS;
      for (let i = newLen - 1; i >= wordShift; i -= 1) {
        let src = i - wordShift;
        a[i] = a[src] if src < len else (0 as u32);
      }
      let zeroEnd = wordShift if wordShift < FP_BIG_WORDS else FP_BIG_WORDS;
      for (let i = 0; i < zeroEnd; i += 1) a[i] = 0 as u32;
      while (newLen > 0 && a[newLen - 1] == (0 as u32)) newLen -= 1;
      return newLen;
    }
    let inv = 32 - bitShift;
    let newLen = len + wordShift + 1;
    if (newLen > FP_BIG_WORDS) newLen = FP_BIG_WORDS;
    for (let i = newLen - 1; i >= 0; i -= 1) {
      let hi = 0 as u32;
      let lo = 0 as u32;
      let srcHi = i - wordShift;
      let srcLo = srcHi - 1;
      if (srcHi >= 0 && srcHi < len) hi = a[srcHi] << bitShift;
      if (srcLo >= 0 && srcLo < len) lo = a[srcLo] >> inv;
      a[i] = hi | lo;
    }
    while (newLen > 0 && a[newLen - 1] == (0 as u32)) newLen -= 1;
    return newLen;
  }
}

function fpBiCopyShl(dst: u32*, src: u32*, len: i32, bits: i32): i32 {
  if (len <= 0) return 0;
  let copyLen = len if len <= FP_BIG_WORDS else FP_BIG_WORDS;
  unsafe {
    for (let i = 0; i < copyLen; i += 1) dst[i] = src[i];
  }
  return fpBiShl(dst, copyLen, bits);
}

function fpBiShr1(a: u32*, len: i32): i32 {
  let carry = 0 as u32;
  unsafe {
    for (let i = len - 1; i >= 0; i -= 1) {
      let w = a[i];
      a[i] = (w >> 1) | carry;
      carry = (w & (1 as u32)) << 31;
    }
    let curLen = len;
    while (curLen > 0 && a[curLen - 1] == (0 as u32)) curLen -= 1;
    return curLen;
  }
}

function fpBiBitLen(a: u32*, len: i32): i32 {
  if (len <= 0) return 0;
  let top: u32 = 0 as u32;
  unsafe {
    top = a[len - 1];
  }
  let b = 0;
  while (top != (0 as u32)) {
    b += 1;
    top = top >> 1;
  }
  return (len - 1) * 32 + b;
}

function fpBiCmp(a: u32*, al: i32, b: u32*, bl: i32): i32 {
  if (al != bl) return 1 if al > bl else -1;
  unsafe {
    for (let i = al - 1; i >= 0; i -= 1) {
      let av = a[i];
      let bv = b[i];
      if (av != bv) return 1 if av > bv else -1;
    }
  }
  return 0;
}

function fpBiSub(a: u32*, al: i32, b: u32*, bl: i32): i32 {
  let borrow = 0 as u64;
  let base = (1 as u64) << 32;
  unsafe {
    for (let i = 0; i < al; i += 1) {
      let av = a[i] as u64;
      let bv = (b[i] as u64) if i < bl else (0 as u64);
      let sub = bv + borrow;
      if (av >= sub) {
        a[i] = (av - sub) as u32;
        borrow = 0 as u64;
      } else {
        a[i] = (base + av - sub) as u32;
        borrow = 1 as u64;
      }
    }
    let curLen = al;
    while (curLen > 0 && a[curLen - 1] == (0 as u32)) curLen -= 1;
    return curLen;
  }
}

function fpBitsToF64(bits: u64, buf: usize): f64 {
  unsafe {
    (buf as u64*)[0] = bits;
    return (buf as f64*)[0];
  }
}

function fpBuildDecimal(num: u32*, digits: u8*, count: i32): i32 {
  let len = 0;
  let i = 0;
  while (i < count) {
    let chunk = 0 as u32;
    let mul = 1 as u32;
    let end = i + 9;
    if (end > count) end = count;
    unsafe {
      while (i < end) {
        chunk = chunk * (10 as u32) + (digits[i] as u32);
        mul = mul * (10 as u32);
        i += 1;
      }
    }
    len = fpBiMulAddU32(num, len, mul, chunk);
  }
  return len;
}

function fpDecimalToF64(digits: u8*, sigDigitsIn: i32, decExpIn: i32, stickyTrunc: bool): f64 {
  let sigDigits = sigDigitsIn;
  let decExp = decExpIn;
  unsafe {
    while (sigDigits > 0 && (digits[sigDigits - 1] as i32) == 0) {
      sigDigits -= 1;
      decExp += 1;
    }
  }
  if (sigDigits == 0) return 0.0;

  // Fast path (Clinger 1990): exact in binary64 when M < 10^15 and |e| <= 22.
  if (!stickyTrunc && sigDigits <= 15 && decExp >= -22 && decExp <= 22) {
    let m = 0 as u64;
    unsafe {
      for (let k = 0; k < sigDigits; k += 1) {
        m = m * (10 as u64) + (digits[k] as u64);
      }
    }
    let mf = m as f64;
    if (decExp == 0) return mf;
    let absExp = decExp if decExp > 0 else -decExp;
    let p10 = 1.0;
    for (let k = 0; k < absExp; k += 1) p10 = p10 * 10.0;
    if (decExp > 0) return mf * p10;
    return mf / p10;
  }

  let bitsBuf = scratchAlloc(8);
  let posInfBits = (0x7ff00000 as u64) << 32;
  let sciExp = decExp + sigDigits;
  if (sciExp < -326) return 0.0;
  if (sciExp > 310) return fpBitsToF64(posInfBits, bitsBuf);

  // Exact BigInt fallback: V = (num / den) * 2^binExp.
  let num: u32* = 0 as u32*;
  let den: u32* = 0 as u32*;
  let tmp: u32* = 0 as u32*;
  unsafe {
    num = scratchAlloc(FP_BIG_WORDS * 4) as u32*;
    den = scratchAlloc(FP_BIG_WORDS * 4) as u32*;
    tmp = scratchAlloc(FP_BIG_WORDS * 4) as u32*;
  }
  let numLen = fpBuildDecimal(num, digits, sigDigits);
  unsafe {
    den[0] = 1 as u32;
  }
  let denLen = 1;
  let binExp = decExp;
  if (decExp > 0) {
    numLen = fpBiMulPow5(num, numLen, decExp);
  } else if (decExp < 0) {
    denLen = fpBiMulPow5(den, denLen, -decExp);
  }

  // Exact floor(log2(V)) = e2 so 2^e2 <= V < 2^(e2 + 1).
  let nl = fpBiBitLen(num, numLen);
  let dl = fpBiBitLen(den, denLen);
  let e2 = nl - dl + binExp;
  let ge = false;
  if (dl >= nl) {
    let tLen = fpBiCopyShl(tmp, num, numLen, dl - nl);
    ge = fpBiCmp(tmp, tLen, den, denLen) >= 0;
  } else {
    let tLen = fpBiCopyShl(tmp, den, denLen, nl - dl);
    ge = fpBiCmp(num, numLen, tmp, tLen) >= 0;
  }
  if (!ge) e2 -= 1;

  if (e2 > 1023) return fpBitsToF64(posInfBits, bitsBuf);
  if (e2 < -1076) return 0.0;

  let lsbExp = (e2 - 52) if e2 >= -1022 else -1074;
  let shift = binExp - lsbExp;
  if (shift > 0) {
    numLen = fpBiShl(num, numLen, shift);
  } else if (shift < 0) {
    denLen = fpBiShl(den, denLen, -shift);
  }

  // Exact binary integer division: q = floor(num / den), num = num % den.
  let q = 0 as u64;
  let qnl = fpBiBitLen(num, numLen);
  let qdl = fpBiBitLen(den, denLen);
  if (qnl >= qdl) {
    let diff = qnl - qdl;
    let tmpLen = fpBiCopyShl(tmp, den, denLen, diff);
    for (let bit = diff; bit >= 0; bit -= 1) {
      q = q << 1;
      if (fpBiCmp(num, numLen, tmp, tmpLen) >= 0) {
        numLen = fpBiSub(num, numLen, tmp, tmpLen);
        q = q | (1 as u64);
      }
      if (bit > 0) {
        tmpLen = fpBiShr1(tmp, tmpLen);
      }
    }
  }

  // Round-to-nearest-even using exact remainder comparison 2*rem vs den.
  numLen = fpBiShl(num, numLen, 1);
  let cmp = fpBiCmp(num, numLen, den, denLen);
  if (cmp > 0) {
    q = q + (1 as u64);
  } else if (cmp == 0) {
    if (stickyTrunc || ((q & (1 as u64)) != (0 as u64))) {
      q = q + (1 as u64);
    }
  }

  if (lsbExp == -1074) {
    return fpBitsToF64(q, bitsBuf);
  }
  let one52 = (1 as u64) << 52;
  let one53 = (1 as u64) << 53;
  let mantMask = one52 - (1 as u64);
  if (q >= one53) {
    q = q >> 1;
    lsbExp += 1;
  }
  let expField = lsbExp + 52 + 1023;
  if (expField >= 2047) {
    return fpBitsToF64(posInfBits, bitsBuf);
  }
  let bits = ((expField as u64) << 52) | (q & mantMask);
  return fpBitsToF64(bits, bitsBuf);
}

function toLowerAsciiByte(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return (b as i32 + 32) as u8;
  return b;
}

function eqAsciiIgnoreCase(text: String, start: isize, lit: String): bool {
  if (text.len - start != lit.len) return false;
  for (let k: isize = 0; k < lit.len; k += 1) {
    if (toLowerAsciiByte(strByteAt(text, start + k)) != toLowerAsciiByte(strByteAt(lit, k))) {
      return false;
    }
  }
  return true;
}

// Parses `[+-](digits[.digits][(e|E)[+-]digits] | inf | infinity | nan)` with exact IEEE-754 round-to-nearest-even conversion.
export function parseF64(text: String): f64 throws Error {
  let n = text.len;
  let i: isize = 0;
  if (n <= 0) throw Error.new(ErrorKind.InvalidInput, 0);
  let negative = false;
  if (strByteAt(text, 0) == 45u8) {
    negative = true;
    i = 1;
  } else if (strByteAt(text, 0) == 43u8) {
    i = 1;
  }
  let start = i;
  if (start >= n) throw Error.new(ErrorKind.InvalidInput, 0);
  if (
    eqAsciiIgnoreCase(text, start, String.fromCString("inf" as usize)) ||
    eqAsciiIgnoreCase(text, start, String.fromCString("infinity" as usize))
  ) {
    let mark = scratchMark();
    let bitsBuf = scratchAlloc(8);
    let infBits = ((0xfff00000 as u64) << 32) if negative else ((0x7ff00000 as u64) << 32);
    let val = fpBitsToF64(infBits, bitsBuf);
    scratchReset(mark);
    return val;
  }
  if (eqAsciiIgnoreCase(text, start, String.fromCString("nan" as usize))) {
    let mark = scratchMark();
    let bitsBuf = scratchAlloc(8);
    let val = fpBitsToF64((0x7ff80000 as u64) << 32, bitsBuf);
    scratchReset(mark);
    return val;
  }
  let sawDigit = false;
  while (i < n && strByteAt(text, i) >= 48u8 && strByteAt(text, i) <= 57u8) {
    sawDigit = true;
    i += 1;
  }
  if (i < n && strByteAt(text, i) == 46u8) {
    i += 1;
    while (i < n && strByteAt(text, i) >= 48u8 && strByteAt(text, i) <= 57u8) {
      sawDigit = true;
      i += 1;
    }
  }
  if (!sawDigit) throw Error.new(ErrorKind.InvalidInput, 0);
  if (i < n && (strByteAt(text, i) == 101u8 || strByteAt(text, i) == 69u8)) {
    i += 1;
    if (i < n && (strByteAt(text, i) == 45u8 || strByteAt(text, i) == 43u8)) {
      i += 1;
    }
    let sawExp = false;
    while (i < n && strByteAt(text, i) >= 48u8 && strByteAt(text, i) <= 57u8) {
      sawExp = true;
      i += 1;
    }
    if (!sawExp) throw Error.new(ErrorKind.InvalidInput, 0);
  }
  if (i != n) throw Error.new(ErrorKind.InvalidInput, 0);

  let mark = scratchMark();
  let digits: u8* = 0 as u8*;
  unsafe {
    digits = scratchAlloc(FP_MAX_DIGITS + 2) as u8*;
  }
  let sigDigits = 0;
  let decExp = 0;
  let stickyTrunc = false;
  let p = start;
  while (p < n && strByteAt(text, p) >= 48u8 && strByteAt(text, p) <= 57u8) {
    let dv = (strByteAt(text, p) as i32) - 48;
    if (sigDigits == 0 && dv == 0) {
      // skip leading zeros
    } else if (sigDigits < FP_MAX_DIGITS) {
      unsafe {
        digits[sigDigits] = dv as u8;
      }
      sigDigits += 1;
    } else {
      decExp += 1;
      if (dv != 0) stickyTrunc = true;
    }
    p += 1;
  }
  if (p < n && strByteAt(text, p) == 46u8) {
    p += 1;
    while (p < n && strByteAt(text, p) >= 48u8 && strByteAt(text, p) <= 57u8) {
      let dv = (strByteAt(text, p) as i32) - 48;
      if (sigDigits == 0 && dv == 0) {
        decExp -= 1;
      } else if (sigDigits < FP_MAX_DIGITS) {
        unsafe {
          digits[sigDigits] = dv as u8;
        }
        sigDigits += 1;
        decExp -= 1;
      } else {
        if (dv != 0) stickyTrunc = true;
      }
      p += 1;
    }
  }
  if (p < n && (strByteAt(text, p) == 101u8 || strByteAt(text, p) == 69u8)) {
    p += 1;
    let expNeg = false;
    if (p < n && (strByteAt(text, p) == 45u8 || strByteAt(text, p) == 43u8)) {
      expNeg = strByteAt(text, p) == 45u8;
      p += 1;
    }
    let expVal = 0;
    while (p < n && strByteAt(text, p) >= 48u8 && strByteAt(text, p) <= 57u8) {
      if (expVal < 100000) expVal = expVal * 10 + ((strByteAt(text, p) as i32) - 48);
      p += 1;
    }
    if (expNeg) decExp -= expVal;
    else decExp += expVal;
  }
  let value = fpDecimalToF64(digits, sigDigits, decExp, stickyTrunc);
  scratchReset(mark);
  if (value == 0.0) return -0.0 if negative else 0.0;
  return -value if negative else value;
}
