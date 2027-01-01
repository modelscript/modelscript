// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure IEEE-754 / ML low-precision float conversion helpers (L0, zero deps, @no_gc @no_alloc):
//   - binary16 (f16):   1 sign, 5 exp (bias 15), 10 mantissa
//   - bfloat16 (bf16):  1 sign, 8 exp (bias 127), 7 mantissa
//   - fp8 e4m3fn:       1 sign, 4 exp (bias 7), 3 mantissa (no Inf; 0x7F/0xFF = NaN)
//   - fp8 e5m2:         1 sign, 5 exp (bias 15), 2 mantissa (IEEE Inf/NaN)
// Provides both bit-level (u32 <-> u16/u8) and value-level (f32 <-> u16/u8) conversions
// with round-to-nearest-even (RNE) and full subnormal / Inf / NaN / signed-zero handling.

@no_gc @no_alloc
export function pow2F32(exp: i32): f32 {
  if (exp > 127) return (1.0f32) / (0.0f32);
  if (exp < -149) return 0.0f32;
  let r: f32 = 1.0f32;
  let e: i32 = exp;
  if (e >= 0) {
    let base: f32 = 2.0f32;
    while (e > 0) {
      if ((e & 1) != 0) r = r * base;
      e = e >> 1;
      if (e > 0) base = base * base;
    }
    return r;
  }
  e = -e;
  // Handle subnormal scaling safely (avoid 2^128 overflow)
  let base: f32 = 0.5f32;
  while (e > 0) {
    if ((e & 1) != 0) r = r * base;
    e = e >> 1;
    if (e > 0) base = base * base;
  }
  return r;
}

@no_gc @no_alloc
function isNaNF32(x: f32): bool {
  return x != x;
}

@no_gc @no_alloc
function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

@no_gc @no_alloc
function signBitF32(x: f32): i32 {
  if (x < (0.0f32)) return 1;
  if (x == (0.0f32) && ((1.0f32) / x) < (0.0f32)) return 1;
  return 0;
}

// Extract (unbiasedExp, significand in [1, 2)) for finite positive normal/subnormal x.
// Uses binary scaling to stay exact and fast without requiring bit-cast intrinsics.
@no_gc @no_alloc
function frexpPosF32(ax: f32): i32 {
  let e: i32 = 0;
  let v: f32 = ax;
  while (v >= (18446744073709551616.0f32)) { v = v * (5.421010862427522e-20f32); e += 64; }
  while (v >= (65536.0f32)) { v = v * (1.52587890625e-5f32); e += 16; }
  while (v >= (16.0f32)) { v = v * (0.0625f32); e += 4; }
  while (v >= (2.0f32)) { v = v * (0.5f32); e += 1; }
  while (v < (5.421010862427522e-20f32)) { v = v * (18446744073709551616.0f32); e -= 64; }
  while (v < (1.52587890625e-5f32)) { v = v * (65536.0f32); e -= 16; }
  while (v < (0.0625f32)) { v = v * (16.0f32); e -= 4; }
  while (v < (1.0f32)) { v = v * (2.0f32); e -= 1; }
  return e;
}

// ============================================================================
// Pure bit-level conversions: IEEE-754 f32 bits (u32) <-> f16 / bf16 / f8
// ============================================================================

@no_gc @no_alloc
export function f16ToF32Bits(h: u16): u32 {
  let bits: u32 = (h as u32) & (0xffffu32);
  let sign: u32 = (bits >> (15u32)) << (31u32);
  let exp: i32 = ((bits >> (10u32)) & (0x1fu32)) as i32;
  let mant: u32 = bits & (0x3ffu32);
  if (exp == 0) {
    if (mant == (0u32)) return sign;
    let e: i32 = -14;
    let m: u32 = mant;
    while ((m & (0x400u32)) == (0u32)) {
      m = m << (1u32);
      e -= 1;
    }
    m = m & (0x3ffu32);
    let fExp: u32 = (e + 127) as u32;
    return sign | (fExp << (23u32)) | (m << (13u32));
  }
  if (exp == 31) {
    if (mant == (0u32)) return sign | (0x7f800000u32);
    return sign | (0x7fc00000u32) | (mant << (13u32));
  }
  let fExp: u32 = (exp + 112) as u32;
  return sign | (fExp << (23u32)) | (mant << (13u32));
}

@no_gc @no_alloc
export function f32BitsToF16(bits: u32): u16 {
  let sign: u32 = (bits >> (16u32)) & (0x8000u32);
  let exp: i32 = ((bits >> (23u32)) & (0xffu32)) as i32;
  let mant: u32 = bits & (0x7fffffu32);
  if (exp == 255) {
    if (mant == (0u32)) return (sign | (0x7c00u32)) as u16;
    return (sign | (0x7e00u32)) as u16;
  }
  let hExp: i32 = exp - 127 + 15;
  if (hExp >= 31) {
    return (sign | (0x7c00u32)) as u16;
  }
  if (hExp <= 0) {
    if (hExp < -10) return sign as u16;
    let shift: u32 = (14 - hExp) as u32;
    let fullMant: u32 = mant | (0x800000u32);
    let roundBit: u32 = (1u32) << (shift - (1u32));
    let remMask: u32 = ((1u32) << shift) - (1u32);
    let rem: u32 = fullMant & remMask;
    let q: u32 = fullMant >> shift;
    if (rem > roundBit || (rem == roundBit && (q & (1u32)) != (0u32))) {
      q += (1u32);
    }
    return (sign | q) as u16;
  }
  let rem: u32 = mant & (0x1fffu32);
  let q: u32 = mant >> (13u32);
  if (rem > (0x1000u32) || (rem == (0x1000u32) && (q & (1u32)) != (0u32))) {
    q += (1u32);
    if (q == (0x400u32)) {
      q = 0u32;
      hExp += 1;
      if (hExp >= 31) return (sign | (0x7c00u32)) as u16;
    }
  }
  return (sign | ((hExp as u32) << (10u32)) | q) as u16;
}

@no_gc @no_alloc
export function bf16ToF32Bits(b: u16): u32 {
  return ((b as u32) & (0xffffu32)) << (16u32);
}

@no_gc @no_alloc
export function f32BitsToBf16(bits: u32): u16 {
  let exp: i32 = ((bits >> (23u32)) & (0xffu32)) as i32;
  let mant: u32 = bits & (0x7fffffu32);
  if (exp == 255 && mant != (0u32)) {
    return ((bits >> (16u32)) | (0x0040u32)) as u16; // quiet NaN
  }
  let lsb: u32 = (bits >> (16u32)) & (1u32);
  let roundingBias: u32 = (0x7fffu32) + lsb;
  return ((bits + roundingBias) >> (16u32)) as u16;
}

@no_gc @no_alloc
export function f8e4m3ToF32Bits(b: u8): u32 {
  let bits: u32 = (b as u32) & (0xffu32);
  let sign: u32 = (bits >> (7u32)) << (31u32);
  let exp: i32 = ((bits >> (3u32)) & (0xfu32)) as i32;
  let mant: u32 = bits & (0x7u32);
  if (exp == 0) {
    if (mant == (0u32)) return sign;
    let e: i32 = -6;
    let m: u32 = mant;
    while ((m & (0x8u32)) == (0u32)) {
      m = m << (1u32);
      e -= 1;
    }
    m = m & (0x7u32);
    return sign | (((e + 127) as u32) << (23u32)) | (m << (20u32));
  }
  // E4M3FN: only exp==15 && mant==7 is NaN (no Inf; exp==15, mant==0..6 are finite up to 448.0)
  if (exp == 15 && mant == (7u32)) {
    return sign | (0x7fc00000u32);
  }
  return sign | (((exp - 7 + 127) as u32) << (23u32)) | (mant << (20u32));
}

@no_gc @no_alloc
export function f32BitsToF8e4m3(bits: u32): u8 {
  let sign: u32 = (bits >> (24u32)) & (0x80u32);
  let exp: i32 = ((bits >> (23u32)) & (0xffu32)) as i32;
  let mant: u32 = bits & (0x7fffffu32);
  if (exp == 255) {
    return (sign | (0x7fu32)) as u8; // E4M3FN has no Inf -> clamp/NaN
  }
  let e8: i32 = exp - 127 + 7;
  if (e8 >= 16) return (sign | (0x7eu32)) as u8; // saturate to max finite 448.0
  if (e8 <= 0) {
    if (e8 < -3) return sign as u8;
    let shift: u32 = (21 - e8) as u32;
    let fullMant: u32 = mant | (0x800000u32);
    let roundBit: u32 = (1u32) << (shift - (1u32));
    let remMask: u32 = ((1u32) << shift) - (1u32);
    let rem: u32 = fullMant & remMask;
    let q: u32 = fullMant >> shift;
    if (rem > roundBit || (rem == roundBit && (q & (1u32)) != (0u32))) {
      q += (1u32);
    }
    return (sign | q) as u8;
  }
  let rem: u32 = mant & (0xfffffu32);
  let q: u32 = mant >> (20u32);
  if (rem > (0x80000u32) || (rem == (0x80000u32) && (q & (1u32)) != (0u32))) {
    q += (1u32);
    if (q == (8u32)) {
      q = 0u32;
      e8 += 1;
    }
  }
  if (e8 > 15 || (e8 == 15 && q == (7u32))) {
    return (sign | (0x7eu32)) as u8; // max finite 448.0
  }
  return (sign | ((e8 as u32) << (3u32)) | q) as u8;
}

@no_gc @no_alloc
export function f8e5m2ToF32Bits(b: u8): u32 {
  let bits: u32 = (b as u32) & (0xffu32);
  let sign: u32 = (bits >> (7u32)) << (31u32);
  let exp: i32 = ((bits >> (2u32)) & (0x1fu32)) as i32;
  let mant: u32 = bits & (0x3u32);
  if (exp == 0) {
    if (mant == (0u32)) return sign;
    let e: i32 = -14;
    let m: u32 = mant;
    while ((m & (0x4u32)) == (0u32)) {
      m = m << (1u32);
      e -= 1;
    }
    m = m & (0x3u32);
    return sign | (((e + 127) as u32) << (23u32)) | (m << (21u32));
  }
  if (exp == 31) {
    if (mant == (0u32)) return sign | (0x7f800000u32);
    return sign | (0x7fc00000u32) | (mant << (21u32));
  }
  return sign | (((exp - 15 + 127) as u32) << (23u32)) | (mant << (21u32));
}

@no_gc @no_alloc
export function f32BitsToF8e5m2(bits: u32): u8 {
  let sign: u32 = (bits >> (24u32)) & (0x80u32);
  let exp: i32 = ((bits >> (23u32)) & (0xffu32)) as i32;
  let mant: u32 = bits & (0x7fffffu32);
  if (exp == 255) {
    if (mant == (0u32)) return (sign | (0x7cu32)) as u8;
    return (sign | (0x7eu32)) as u8;
  }
  let e8: i32 = exp - 127 + 15;
  if (e8 >= 31) return (sign | (0x7cu32)) as u8;
  if (e8 <= 0) {
    if (e8 < -2) return sign as u8;
    let shift: u32 = (22 - e8) as u32;
    let fullMant: u32 = mant | (0x800000u32);
    let roundBit: u32 = (1u32) << (shift - (1u32));
    let remMask: u32 = ((1u32) << shift) - (1u32);
    let rem: u32 = fullMant & remMask;
    let q: u32 = fullMant >> shift;
    if (rem > roundBit || (rem == roundBit && (q & (1u32)) != (0u32))) {
      q += (1u32);
    }
    return (sign | q) as u8;
  }
  let rem: u32 = mant & (0x1fffffu32);
  let q: u32 = mant >> (21u32);
  if (rem > (0x100000u32) || (rem == (0x100000u32) && (q & (1u32)) != (0u32))) {
    q += (1u32);
    if (q == (4u32)) {
      q = 0u32;
      e8 += 1;
      if (e8 >= 31) return (sign | (0x7cu32)) as u8;
    }
  }
  return (sign | ((e8 as u32) << (2u32)) | q) as u8;
}

// ============================================================================
// Pure value-level conversions: f32 <-> f16 / bf16 / f8e4m3 / f8e5m2
// (Zero global state, zero allocation, portable across all CPU/WASM/GPU targets)
// ============================================================================

@no_gc @no_alloc
export function f16ToF32(h: u16): f32 {
  let bits: i32 = (h as i32) & 0xffff;
  let sign: i32 = (bits >> 15) & 1;
  let exp: i32 = (bits >> 10) & 0x1f;
  let mant: i32 = bits & 0x3ff;
  let v: f32 = 0.0f32;
  if (exp == 0) {
    if (mant == 0) return -0.0f32 if sign != 0 else 0.0f32;
    v = (mant as f32) * pow2F32(-24);
  } else if (exp == 31) {
    if (mant == 0) {
      let inf: f32 = (1.0f32) / (0.0f32);
      return -inf if sign != 0 else inf;
    }
    return (0.0f32) / (0.0f32);
  } else {
    v = ((1024 + mant) as f32) * pow2F32(exp - 25);
  }
  return -v if sign != 0 else v;
}

@no_gc @no_alloc
export function f32ToF16(x: f32): u16 {
  if (isNaNF32(x)) return 0x7e00u16;
  let sign: u32 = 0x8000u32 if signBitF32(x) != 0 else 0u32;
  let ax: f32 = absF32(x);
  if (ax == (0.0f32)) return sign as u16;
  if (ax > (65504.0f32)) {
    // Overflow to Inf (IEEE-754 RNE threshold is 65520.0; handle Inf too)
    if (ax >= (65520.0f32)) return (sign | (0x7c00u32)) as u16;
    return (sign | (0x7bffu32)) as u16;
  }
  let e: i32 = frexpPosF32(ax);
  let scaled: f32 = ax * pow2F32(-e); // in [1.0, 2.0)
  let hExp: i32 = e + 15;
  if (hExp <= 0) {
    // Subnormal: units of 2^-24
    let raw: f32 = ax * pow2F32(24);
    let q: i32 = raw as i32;
    let frac: f32 = raw - (q as f32);
    if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) q += 1;
    if (q >= 1024) return (sign | (0x0400u32)) as u16;
    return (sign | (q as u32)) as u16;
  }
  let raw: f32 = (scaled - (1.0f32)) * (1024.0f32);
  let q: i32 = raw as i32;
  let frac: f32 = raw - (q as f32);
  if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) {
    q += 1;
    if (q >= 1024) {
      q = 0;
      hExp += 1;
      if (hExp >= 31) return (sign | (0x7c00u32)) as u16;
    }
  }
  return (sign | ((hExp as u32) << (10u32)) | (q as u32)) as u16;
}

@no_gc @no_alloc
export function bf16ToF32(b: u16): f32 {
  let bits: i32 = (b as i32) & 0xffff;
  let sign: i32 = (bits >> 15) & 1;
  let exp: i32 = (bits >> 7) & 0xff;
  let mant: i32 = bits & 0x7f;
  let v: f32 = 0.0f32;
  if (exp == 0) {
    if (mant == 0) return -0.0f32 if sign != 0 else 0.0f32;
    v = (mant as f32) * pow2F32(-133);
  } else if (exp == 255) {
    if (mant == 0) {
      let inf: f32 = (1.0f32) / (0.0f32);
      return -inf if sign != 0 else inf;
    }
    return (0.0f32) / (0.0f32);
  } else {
    v = ((128 + mant) as f32) * pow2F32(exp - 134);
  }
  return -v if sign != 0 else v;
}

@no_gc @no_alloc
export function f32ToBf16(x: f32): u16 {
  if (isNaNF32(x)) return 0x7fc0u16;
  let sign: u32 = 0x8000u32 if signBitF32(x) != 0 else 0u32;
  let ax: f32 = absF32(x);
  if (ax == (0.0f32)) return sign as u16;
  if (ax == ((1.0f32) / (0.0f32))) return (sign | (0x7f80u32)) as u16;
  let e: i32 = frexpPosF32(ax);
  let scaled: f32 = ax * pow2F32(-e);
  let bExp: i32 = e + 127;
  if (bExp >= 255) return (sign | (0x7f80u32)) as u16;
  if (bExp <= 0) {
    let raw: f32 = ax * pow2F32(133);
    let q: i32 = raw as i32;
    let frac: f32 = raw - (q as f32);
    if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) q += 1;
    if (q >= 128) return (sign | (0x0080u32)) as u16;
    return (sign | (q as u32)) as u16;
  }
  let raw: f32 = (scaled - (1.0f32)) * (128.0f32);
  let q: i32 = raw as i32;
  let frac: f32 = raw - (q as f32);
  if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) {
    q += 1;
    if (q >= 128) {
      q = 0;
      bExp += 1;
      if (bExp >= 255) return (sign | (0x7f80u32)) as u16;
    }
  }
  return (sign | ((bExp as u32) << (7u32)) | (q as u32)) as u16;
}

@no_gc @no_alloc
export function f8e4m3ToF32(b: u8): f32 {
  let bits: i32 = (b as i32) & 0xff;
  let sign: i32 = (bits >> 7) & 1;
  let exp: i32 = (bits >> 3) & 0xf;
  let mant: i32 = bits & 0x7;
  let v: f32 = 0.0f32;
  if (exp == 0) {
    if (mant == 0) return -0.0f32 if sign != 0 else 0.0f32;
    v = (mant as f32) * pow2F32(-9);
  } else if (exp == 15 && mant == 7) {
    return (0.0f32) / (0.0f32);
  } else {
    v = ((8 + mant) as f32) * pow2F32(exp - 10);
  }
  return -v if sign != 0 else v;
}

@no_gc @no_alloc
export function f32ToF8e4m3(x: f32): u8 {
  if (isNaNF32(x)) return 0x7fu8;
  let sign: u32 = 0x80u32 if signBitF32(x) != 0 else 0u32;
  let ax: f32 = absF32(x);
  if (ax == (0.0f32)) return sign as u8;
  if (ax == ((1.0f32) / (0.0f32))) return (sign | (0x7fu32)) as u8;
  if (ax >= (448.0f32)) return (sign | (0x7eu32)) as u8;
  let e: i32 = frexpPosF32(ax);
  let scaled: f32 = ax * pow2F32(-e);
  let e8: i32 = e + 7;
  if (e8 <= 0) {
    let raw: f32 = ax * pow2F32(9);
    let q: i32 = raw as i32;
    let frac: f32 = raw - (q as f32);
    if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) q += 1;
    if (q >= 8) return (sign | (0x08u32)) as u8;
    return (sign | (q as u32)) as u8;
  }
  let raw: f32 = (scaled - (1.0f32)) * (8.0f32);
  let q: i32 = raw as i32;
  let frac: f32 = raw - (q as f32);
  if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) {
    q += 1;
    if (q >= 8) {
      q = 0;
      e8 += 1;
    }
  }
  if (e8 > 15 || (e8 == 15 && q >= 7)) return (sign | (0x7eu32)) as u8;
  return (sign | ((e8 as u32) << (3u32)) | (q as u32)) as u8;
}

@no_gc @no_alloc
export function f8e5m2ToF32(b: u8): f32 {
  let bits: i32 = (b as i32) & 0xff;
  let sign: i32 = (bits >> 7) & 1;
  let exp: i32 = (bits >> 2) & 0x1f;
  let mant: i32 = bits & 0x3;
  let v: f32 = 0.0f32;
  if (exp == 0) {
    if (mant == 0) return -0.0f32 if sign != 0 else 0.0f32;
    v = (mant as f32) * pow2F32(-16);
  } else if (exp == 31) {
    if (mant == 0) {
      let inf: f32 = (1.0f32) / (0.0f32);
      return -inf if sign != 0 else inf;
    }
    return (0.0f32) / (0.0f32);
  } else {
    v = ((4 + mant) as f32) * pow2F32(exp - 17);
  }
  return -v if sign != 0 else v;
}

@no_gc @no_alloc
export function f32ToF8e5m2(x: f32): u8 {
  if (isNaNF32(x)) return 0x7eu8;
  let sign: u32 = 0x80u32 if signBitF32(x) != 0 else 0u32;
  let ax: f32 = absF32(x);
  if (ax == (0.0f32)) return sign as u8;
  if (ax > (57344.0f32)) {
    if (ax >= (65536.0f32)) return (sign | (0x7cu32)) as u8;
    return (sign | (0x7bu32)) as u8;
  }
  let e: i32 = frexpPosF32(ax);
  let scaled: f32 = ax * pow2F32(-e);
  let e8: i32 = e + 15;
  if (e8 <= 0) {
    let raw: f32 = ax * pow2F32(16);
    let q: i32 = raw as i32;
    let frac: f32 = raw - (q as f32);
    if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) q += 1;
    if (q >= 4) return (sign | (0x04u32)) as u8;
    return (sign | (q as u32)) as u8;
  }
  let raw: f32 = (scaled - (1.0f32)) * (4.0f32);
  let q: i32 = raw as i32;
  let frac: f32 = raw - (q as f32);
  if (frac > (0.5f32) || (frac == (0.5f32) && (q & 1) != 0)) {
    q += 1;
    if (q >= 4) {
      q = 0;
      e8 += 1;
      if (e8 >= 31) return (sign | (0x7cu32)) as u8;
    }
  }
  return (sign | ((e8 as u32) << (2u32)) | (q as u32)) as u8;
}
