// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time SI unit dimension algebra (zero runtime cost).
// Dimensions (L, M, T, I, K) are packed into 20 bits of an i32 using 4-bit
// signed exponents in [-7, +7] encoded as ((e + 7) & 15) ^ 7 so that
// DIM_ZERO == 0 represents dimensionless (0, 0, 0, 0, 0).
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";

export const DIM_ZERO: i32 = 0;

function clampExp(e: i32): i32 {
  if (e < -7) return -7;
  if (e > 7) return 7;
  return e;
}

function encodeExp(e: i32): i32 {
  return ((clampExp(e) + 7) & 15) ^ 7;
}

function decodeExp(nibble: i32): i32 {
  return ((nibble & 15) ^ 7) - 7;
}

export function packDim(l: i32, m: i32, t: i32, i: i32, k: i32): i32 {
  return (
    encodeExp(l) |
    (encodeExp(m) << 4) |
    (encodeExp(t) << 8) |
    (encodeExp(i) << 12) |
    (encodeExp(k) << 16)
  );
}

export function dimL(d: i32): i32 { return decodeExp(d); }
export function dimM(d: i32): i32 { return decodeExp(d >> 4); }
export function dimT(d: i32): i32 { return decodeExp(d >> 8); }
export function dimI(d: i32): i32 { return decodeExp(d >> 12); }
export function dimK(d: i32): i32 { return decodeExp(d >> 16); }

export function dimAdd(a: i32, b: i32): i32 {
  if (a == DIM_ZERO) return b;
  if (b == DIM_ZERO) return a;
  return packDim(
    dimL(a) + dimL(b),
    dimM(a) + dimM(b),
    dimT(a) + dimT(b),
    dimI(a) + dimI(b),
    dimK(a) + dimK(b)
  );
}

export function dimSub(a: i32, b: i32): i32 {
  if (b == DIM_ZERO) return a;
  return packDim(
    dimL(a) - dimL(b),
    dimM(a) - dimM(b),
    dimT(a) - dimT(b),
    dimI(a) - dimI(b),
    dimK(a) - dimK(b)
  );
}

export function dimPow(a: i32, exp: i32): i32 {
  if (exp == 0 || a == DIM_ZERO) return DIM_ZERO;
  if (exp == 1) return a;
  return packDim(
    dimL(a) * exp,
    dimM(a) * exp,
    dimT(a) * exp,
    dimI(a) * exp,
    dimK(a) * exp
  );
}

export function parseUnitName(ptr: usize, len: i32, outDim: i32*, outScale: f64*): bool {
  if (len <= 0 || ptr == 0) return false;
  // Base SI units
  if (len == 1) {
    let c = (ptr as u8*)[0] as i32;
    if (c == 'm') { outDim[0] = packDim(1, 0, 0, 0, 0); outScale[0] = 1.0; return true; }
    if (c == 'g') { outDim[0] = packDim(0, 1, 0, 0, 0); outScale[0] = 0.001; return true; }
    if (c == 's') { outDim[0] = packDim(0, 0, 1, 0, 0); outScale[0] = 1.0; return true; }
    if (c == 'A') { outDim[0] = packDim(0, 0, 0, 1, 0); outScale[0] = 1.0; return true; }
    if (c == 'K') { outDim[0] = packDim(0, 0, 0, 0, 1); outScale[0] = 1.0; return true; }
    // Derived single-letter SI units
    if (c == 'N') { outDim[0] = packDim(1, 1, -2, 0, 0); outScale[0] = 1.0; return true; }
    if (c == 'J') { outDim[0] = packDim(2, 1, -2, 0, 0); outScale[0] = 1.0; return true; }
    if (c == 'W') { outDim[0] = packDim(2, 1, -3, 0, 0); outScale[0] = 1.0; return true; }
    if (c == 'V') { outDim[0] = packDim(2, 1, -3, -1, 0); outScale[0] = 1.0; return true; }
    if (c == 'C') { outDim[0] = packDim(0, 0, 1, 1, 0); outScale[0] = 1.0; return true; }
    if (c == 'F') { outDim[0] = packDim(-2, -1, 4, 2, 0); outScale[0] = 1.0; return true; }
    if (c == 'H') { outDim[0] = packDim(2, 1, -2, -2, 0); outScale[0] = 1.0; return true; }
    return false;
  }
  if (len == 2) {
    if (bytesSliceEqual(ptr, 2, "kg" as usize, 2)) { outDim[0] = packDim(0, 1, 0, 0, 0); outScale[0] = 1.0; return true; }
    if (bytesSliceEqual(ptr, 2, "mg" as usize, 2)) { outDim[0] = packDim(0, 1, 0, 0, 0); outScale[0] = 0.000001; return true; }
    if (bytesSliceEqual(ptr, 2, "km" as usize, 2)) { outDim[0] = packDim(1, 0, 0, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "cm" as usize, 2)) { outDim[0] = packDim(1, 0, 0, 0, 0); outScale[0] = 0.01; return true; }
    if (bytesSliceEqual(ptr, 2, "mm" as usize, 2)) { outDim[0] = packDim(1, 0, 0, 0, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "um" as usize, 2)) { outDim[0] = packDim(1, 0, 0, 0, 0); outScale[0] = 0.000001; return true; }
    if (bytesSliceEqual(ptr, 2, "ms" as usize, 2)) { outDim[0] = packDim(0, 0, 1, 0, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "us" as usize, 2)) { outDim[0] = packDim(0, 0, 1, 0, 0); outScale[0] = 0.000001; return true; }
    if (bytesSliceEqual(ptr, 2, "ns" as usize, 2)) { outDim[0] = packDim(0, 0, 1, 0, 0); outScale[0] = 0.000000001; return true; }
    if (bytesSliceEqual(ptr, 2, "mA" as usize, 2)) { outDim[0] = packDim(0, 0, 0, 1, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "kA" as usize, 2)) { outDim[0] = packDim(0, 0, 0, 1, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "mV" as usize, 2)) { outDim[0] = packDim(2, 1, -3, -1, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "kV" as usize, 2)) { outDim[0] = packDim(2, 1, -3, -1, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "mW" as usize, 2)) { outDim[0] = packDim(2, 1, -3, 0, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "kW" as usize, 2)) { outDim[0] = packDim(2, 1, -3, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "MW" as usize, 2)) { outDim[0] = packDim(2, 1, -3, 0, 0); outScale[0] = 1000000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "Hz" as usize, 2)) { outDim[0] = packDim(0, 0, -1, 0, 0); outScale[0] = 1.0; return true; }
    if (bytesSliceEqual(ptr, 2, "Pa" as usize, 2)) { outDim[0] = packDim(-1, 1, -2, 0, 0); outScale[0] = 1.0; return true; }
    if (bytesSliceEqual(ptr, 2, "kN" as usize, 2)) { outDim[0] = packDim(1, 1, -2, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "kJ" as usize, 2)) { outDim[0] = packDim(2, 1, -2, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 2, "uF" as usize, 2)) { outDim[0] = packDim(-2, -1, 4, 2, 0); outScale[0] = 0.000001; return true; }
    if (bytesSliceEqual(ptr, 2, "nF" as usize, 2)) { outDim[0] = packDim(-2, -1, 4, 2, 0); outScale[0] = 0.000000001; return true; }
    if (bytesSliceEqual(ptr, 2, "mH" as usize, 2)) { outDim[0] = packDim(2, 1, -2, -2, 0); outScale[0] = 0.001; return true; }
    if (bytesSliceEqual(ptr, 2, "uH" as usize, 2)) { outDim[0] = packDim(2, 1, -2, -2, 0); outScale[0] = 0.000001; return true; }
    return false;
  }
  if (len == 3) {
    if (bytesSliceEqual(ptr, 3, "Ohm" as usize, 3)) { outDim[0] = packDim(2, 1, -3, -2, 0); outScale[0] = 1.0; return true; }
    if (bytesSliceEqual(ptr, 3, "kHz" as usize, 3)) { outDim[0] = packDim(0, 0, -1, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 3, "MHz" as usize, 3)) { outDim[0] = packDim(0, 0, -1, 0, 0); outScale[0] = 1000000.0; return true; }
    if (bytesSliceEqual(ptr, 3, "GHz" as usize, 3)) { outDim[0] = packDim(0, 0, -1, 0, 0); outScale[0] = 1000000000.0; return true; }
    if (bytesSliceEqual(ptr, 3, "kPa" as usize, 3)) { outDim[0] = packDim(-1, 1, -2, 0, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 3, "MPa" as usize, 3)) { outDim[0] = packDim(-1, 1, -2, 0, 0); outScale[0] = 1000000.0; return true; }
    return false;
  }
  if (len == 4) {
    if (bytesSliceEqual(ptr, 4, "kOhm" as usize, 4)) { outDim[0] = packDim(2, 1, -3, -2, 0); outScale[0] = 1000.0; return true; }
    if (bytesSliceEqual(ptr, 4, "MOhm" as usize, 4)) { outDim[0] = packDim(2, 1, -3, -2, 0); outScale[0] = 1000000.0; return true; }
    return false;
  }
  return false;
}

function isUnitSpace(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

function isUnitAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function isUnitDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

export function parseUnitExpr(ptr: usize, len: i32, outDim: i32*): bool {
  if (ptr == 0 || len <= 0) return false;
  let bytes = ptr as u8*;
  let pos = 0;
  let curDim = DIM_ZERO;
  let isDiv = false;
  let sawAny = false;
  let mark = scratchMark();
  let tmpDim = scratchAlloc(4) as i32*;
  let tmpScale = scratchAlloc(8) as f64*;

  while (pos < len) {
    while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
    if (pos >= len) break;

    let fDim = DIM_ZERO;
    if (!sawAny && (bytes[pos] as i32) == 49) {
      // Leading dimensionless '1' as in "1/s"
      pos += 1;
      fDim = DIM_ZERO;
    } else if (isUnitAlpha(bytes[pos] as i32)) {
      let idStart = pos;
      while (pos < len && (isUnitAlpha(bytes[pos] as i32) || isUnitDigit(bytes[pos] as i32))) {
        pos += 1;
      }
      if (!parseUnitName(ptr + (idStart as usize), pos - idStart, tmpDim, tmpScale)) {
        scratchReset(mark);
        return false;
      }
      fDim = tmpDim[0];
    } else {
      scratchReset(mark);
      return false;
    }

    while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
    if (pos < len && (bytes[pos] as i32) == 94) {
      // '^' exponent
      pos += 1;
      while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
      let neg = false;
      if (pos < len && (bytes[pos] as i32) == 45) {
        neg = true;
        pos += 1;
        while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
      }
      let expStart = pos;
      let expVal = 0;
      while (pos < len && isUnitDigit(bytes[pos] as i32)) {
        expVal = expVal * 10 + ((bytes[pos] as i32) - 48);
        pos += 1;
      }
      if (pos == expStart) {
        scratchReset(mark);
        return false;
      }
      if (neg) expVal = -expVal;
      fDim = dimPow(fDim, expVal);
    }

    if (isDiv) curDim = dimSub(curDim, fDim);
    else curDim = dimAdd(curDim, fDim);
    sawAny = true;

    while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
    if (pos >= len) break;
    let sep = bytes[pos] as i32;
    if (sep == 42) {
      // '*'
      isDiv = false;
      pos += 1;
    } else if (sep == 47) {
      // '/'
      isDiv = true;
      pos += 1;
    } else {
      scratchReset(mark);
      return false;
    }
  }

  scratchReset(mark);
  if (!sawAny) return false;
  outDim[0] = curDim;
  return true;
}
