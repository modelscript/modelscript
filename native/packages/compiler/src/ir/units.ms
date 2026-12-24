// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time SI unit dimension algebra (zero runtime cost).
// All 7 SI base dimensions (L, M, T, I, K, N, J) are packed into 28 bits of an
// i32 using 4-bit signed exponents in [-7, +7] encoded as ((e + 7) & 15) ^ 7 so
// that DIM_ZERO == 0 represents dimensionless (0, 0, 0, 0, 0, 0, 0) and bit 31
// stays 0 so DIM_OVERFLOW == -1 and `d < 0` checks remain valid.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";

export const DIM_ZERO: i32 = 0;
export const DIM_OVERFLOW: i32 = -1;

function expInRange(e: i32): bool {
  return e >= -7 && e <= 7;
}

function encodeExp(e: i32): i32 {
  return ((e + 7) & 15) ^ 7;
}

function decodeExp(nibble: i32): i32 {
  return ((nibble & 15) ^ 7) - 7;
}

export function packDim7(l: i32, m: i32, t: i32, i: i32, k: i32, n: i32, j: i32): i32 {
  if (
    !expInRange(l) ||
    !expInRange(m) ||
    !expInRange(t) ||
    !expInRange(i) ||
    !expInRange(k) ||
    !expInRange(n) ||
    !expInRange(j)
  ) {
    return DIM_OVERFLOW;
  }
  return (
    encodeExp(l) |
    (encodeExp(m) << 4) |
    (encodeExp(t) << 8) |
    (encodeExp(i) << 12) |
    (encodeExp(k) << 16) |
    (encodeExp(n) << 20) |
    (encodeExp(j) << 24)
  );
}

export function packDim(l: i32, m: i32, t: i32, i: i32, k: i32): i32 {
  return packDim7(l, m, t, i, k, 0, 0);
}

export function dimL(d: i32): i32 { return decodeExp(d); }
export function dimM(d: i32): i32 { return decodeExp(d >> 4); }
export function dimT(d: i32): i32 { return decodeExp(d >> 8); }
export function dimI(d: i32): i32 { return decodeExp(d >> 12); }
export function dimK(d: i32): i32 { return decodeExp(d >> 16); }
export function dimN(d: i32): i32 { return decodeExp(d >> 20); }
export function dimJ(d: i32): i32 { return decodeExp(d >> 24); }

export function dimAdd(a: i32, b: i32): i32 {
  if (a < 0 || b < 0) return DIM_OVERFLOW;
  if (a == DIM_ZERO) return b;
  if (b == DIM_ZERO) return a;
  return packDim7(
    dimL(a) + dimL(b),
    dimM(a) + dimM(b),
    dimT(a) + dimT(b),
    dimI(a) + dimI(b),
    dimK(a) + dimK(b),
    dimN(a) + dimN(b),
    dimJ(a) + dimJ(b)
  );
}

export function dimSub(a: i32, b: i32): i32 {
  if (a < 0 || b < 0) return DIM_OVERFLOW;
  if (b == DIM_ZERO) return a;
  return packDim7(
    dimL(a) - dimL(b),
    dimM(a) - dimM(b),
    dimT(a) - dimT(b),
    dimI(a) - dimI(b),
    dimK(a) - dimK(b),
    dimN(a) - dimN(b),
    dimJ(a) - dimJ(b)
  );
}

export function dimPow(a: i32, exp: i32): i32 {
  if (a < 0) return DIM_OVERFLOW;
  if (exp == 0 || a == DIM_ZERO) return DIM_ZERO;
  if (exp == 1) return a;
  if (exp < -7 || exp > 7) return DIM_OVERFLOW;
  return packDim7(
    dimL(a) * exp,
    dimM(a) * exp,
    dimT(a) * exp,
    dimI(a) * exp,
    dimK(a) * exp,
    dimN(a) * exp,
    dimJ(a) * exp
  );
}

function isGramUnit(ptr: usize, len: i32): bool {
  unsafe { return len == 1 && ((ptr as u8*)[0] as i32) == 'g'; }
}

function parseSiUnitDim(ptr: usize, len: i32): i32 {
  if (len == 1) {
    unsafe { let c = (ptr as u8*)[0] as i32;
    switch (c) {
      // Base SI units (mass base is kg; g is scaled by 1e-3)
      case 'm': return packDim7(1, 0, 0, 0, 0, 0, 0);
      case 'g': return packDim7(0, 1, 0, 0, 0, 0, 0);
      case 's': return packDim7(0, 0, 1, 0, 0, 0, 0);
      case 'A': return packDim7(0, 0, 0, 1, 0, 0, 0);
      case 'K': return packDim7(0, 0, 0, 0, 1, 0, 0);
      // Derived single-letter SI units
      case 'N': return packDim7(1, 1, -2, 0, 0, 0, 0);
      case 'J': return packDim7(2, 1, -2, 0, 0, 0, 0);
      case 'W': return packDim7(2, 1, -3, 0, 0, 0, 0);
      case 'V': return packDim7(2, 1, -3, -1, 0, 0, 0);
      case 'C': return packDim7(0, 0, 1, 1, 0, 0, 0);
      case 'F': return packDim7(-2, -1, 4, 2, 0, 0, 0);
      case 'H': return packDim7(2, 1, -2, -2, 0, 0, 0);
      case 'S': return packDim7(-2, -1, 3, 2, 0, 0, 0);
      case 'T': return packDim7(0, 1, -2, -1, 0, 0, 0);
      default: return -1;
    } }
  }
  if (len == 2) {
    if (bytesSliceEqual(ptr, 2, "cd" as usize, 2)) return packDim7(0, 0, 0, 0, 0, 0, 1);
    if (bytesSliceEqual(ptr, 2, "Hz" as usize, 2)) return packDim7(0, 0, -1, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 2, "Pa" as usize, 2)) return packDim7(-1, 1, -2, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 2, "Wb" as usize, 2)) return packDim7(2, 1, -2, -1, 0, 0, 0);
    if (bytesSliceEqual(ptr, 2, "lm" as usize, 2)) return packDim7(0, 0, 0, 0, 0, 0, 1);
    if (bytesSliceEqual(ptr, 2, "lx" as usize, 2)) return packDim7(-2, 0, 0, 0, 0, 0, 1);
    if (bytesSliceEqual(ptr, 2, "sr" as usize, 2)) return DIM_ZERO;
    return -1;
  }
  if (len == 3) {
    if (bytesSliceEqual(ptr, 3, "mol" as usize, 3)) return packDim7(0, 0, 0, 0, 0, 1, 0);
    if (bytesSliceEqual(ptr, 3, "Ohm" as usize, 3)) return packDim7(2, 1, -3, -2, 0, 0, 0);
    if (bytesSliceEqual(ptr, 3, "rad" as usize, 3)) return DIM_ZERO;
    return -1;
  }
  return -1;
}

function parseEngUnitDim(ptr: usize, len: i32): i32 {
  if (len == 2) {
    if (bytesSliceEqual(ptr, 2, "hr" as usize, 2)) return packDim7(0, 0, 1, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 2, "eV" as usize, 2)) return packDim7(2, 1, -2, 0, 0, 0, 0);
    return -1;
  }
  if (len == 3) {
    if (bytesSliceEqual(ptr, 3, "deg" as usize, 3)) return DIM_ZERO;
    if (bytesSliceEqual(ptr, 3, "min" as usize, 3)) return packDim7(0, 0, 1, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 3, "bar" as usize, 3)) return packDim7(-1, 1, -2, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 3, "atm" as usize, 3)) return packDim7(-1, 1, -2, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 3, "rpm" as usize, 3)) return packDim7(0, 0, -1, 0, 0, 0, 0);
    if (bytesSliceEqual(ptr, 3, "kWh" as usize, 3)) return packDim7(2, 1, -2, 0, 0, 0, 0);
    return -1;
  }
  if (len == 4) {
    if (bytesSliceEqual(ptr, 4, "degC" as usize, 4)) return packDim7(0, 0, 0, 0, 1, 0, 0);
    if (bytesSliceEqual(ptr, 4, "degF" as usize, 4)) return packDim7(0, 0, 0, 0, 1, 0, 0);
    return -1;
  }
  return -1;
}

function parseEngUnitScale(ptr: usize, len: i32): f64 {
  if (len == 2) {
    if (bytesSliceEqual(ptr, 2, "hr" as usize, 2)) return 3600.0;
    if (bytesSliceEqual(ptr, 2, "eV" as usize, 2)) return 1.602176634e-19;
    return 1.0;
  }
  if (len == 3) {
    if (bytesSliceEqual(ptr, 3, "deg" as usize, 3)) return 0.017453292519943295;
    if (bytesSliceEqual(ptr, 3, "min" as usize, 3)) return 60.0;
    if (bytesSliceEqual(ptr, 3, "bar" as usize, 3)) return 100000.0;
    if (bytesSliceEqual(ptr, 3, "atm" as usize, 3)) return 101325.0;
    if (bytesSliceEqual(ptr, 3, "rpm" as usize, 3)) return 1.0 / 60.0;
    if (bytesSliceEqual(ptr, 3, "kWh" as usize, 3)) return 3600000.0;
    return 1.0;
  }
  if (len == 4) {
    if (bytesSliceEqual(ptr, 4, "degC" as usize, 4)) return 1.0;
    if (bytesSliceEqual(ptr, 4, "degF" as usize, 4)) return 5.0 / 9.0;
    return 1.0;
  }
  return 1.0;
}

export function parseUnitOffset(ptr: usize, len: i32): f64 {
  if (ptr == 0 || len != 4) return 0.0;
  if (bytesSliceEqual(ptr, 4, "degC" as usize, 4)) return 273.15;
  if (bytesSliceEqual(ptr, 4, "degF" as usize, 4)) return 255.3722222222222;
  return 0.0;
}

function siPrefixScale(c: i32): f64 {
  switch (c) {
    case 'p': return 1.0e-12;
    case 'n': return 1.0e-9;
    case 'u': return 1.0e-6;
    case 'm': return 1.0e-3;
    case 'c': return 1.0e-2;
    case 'd': return 1.0e-1;
    case 'h': return 1.0e2;
    case 'k': return 1.0e3;
    case 'M': return 1.0e6;
    case 'G': return 1.0e9;
    case 'T': return 1.0e12;
    default: return 0.0;
  }
}

function gramPrefixScale(c: i32): f64 {
  switch (c) {
    case 'p': return 1.0e-15;
    case 'n': return 1.0e-12;
    case 'u': return 1.0e-9;
    case 'm': return 1.0e-6;
    case 'c': return 1.0e-5;
    case 'd': return 1.0e-4;
    case 'h': return 1.0e-1;
    case 'k': return 1.0;
    case 'M': return 1.0e3;
    case 'G': return 1.0e6;
    case 'T': return 1.0e9;
    default: return 0.0;
  }
}

export function parseUnitDim(ptr: usize, len: i32): i32 {
  if (len <= 0 || ptr == 0) return -1;
  // Exact unit names match before SI prefix stripping so e.g. m, mol, min, cd,
  // Pa, T, S, sr, hr, deg, kWh, eV are never misread as prefixed units.
  let exact = parseSiUnitDim(ptr, len);
  if (exact >= 0) return exact;
  let eng = parseEngUnitDim(ptr, len);
  if (eng >= 0) return eng;

  unsafe { let bytes = ptr as u8*;
  // Two-character SI prefix: "da" (deca = 10)
  if (len >= 3 && (bytes[0] as i32) == 'd' && (bytes[1] as i32) == 'a') {
    let restDim = parseSiUnitDim(ptr + (2 as usize), len - 2);
    if (restDim >= 0) return restDim;
  }
  // Single-character SI prefix
  if (len >= 2 && siPrefixScale(bytes[0] as i32) != 0.0) {
    let restDim = parseSiUnitDim(ptr + (1 as usize), len - 1);
    if (restDim >= 0) return restDim;
  } }
  return -1;
}

export function parseUnitScale(ptr: usize, len: i32): f64 {
  if (len <= 0 || ptr == 0) return 1.0;
  if (parseSiUnitDim(ptr, len) >= 0) {
    return 0.001 if isGramUnit(ptr, len) else 1.0;
  }
  if (parseEngUnitDim(ptr, len) >= 0) {
    return parseEngUnitScale(ptr, len);
  }

  unsafe { let bytes = ptr as u8*;
  // Two-character SI prefix: "da" (deca = 10)
  if (len >= 3 && (bytes[0] as i32) == 'd' && (bytes[1] as i32) == 'a') {
    let restPtr = ptr + (2 as usize);
    let restLen = len - 2;
    if (parseSiUnitDim(restPtr, restLen) >= 0) {
      return 0.01 if isGramUnit(restPtr, restLen) else 10.0;
    }
  }
  // Single-character SI prefix
  if (len >= 2) {
    let pChar = bytes[0] as i32;
    let pScale = siPrefixScale(pChar);
    if (pScale != 0.0) {
      let restPtr = ptr + (1 as usize);
      let restLen = len - 1;
      if (parseSiUnitDim(restPtr, restLen) >= 0) {
        if (isGramUnit(restPtr, restLen)) return gramPrefixScale(pChar);
        return pScale;
      }
    }
  } }
  return 1.0;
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

function parseUnitGroup(ptr: usize, bytes: u8*, len: i32, posOut: i32*, stopOnRparen: bool, depth: i32): i32 {
  if (depth > 16) return -1;
  unsafe { let pos = posOut[0];
  let curDim = DIM_ZERO;
  let isDiv = false;
  let sawAny = false;

  while (pos < len) {
    while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
    if (pos >= len) {
      if (stopOnRparen) return -1;
      break;
    }

    let ch = bytes[pos] as i32;
    if (ch == 41) {
      // ')'
      if (!stopOnRparen || !sawAny) return -1;
      posOut[0] = pos + 1;
      return curDim;
    }

    let fDim = DIM_ZERO;
    if (ch == 40) {
      // '('
      posOut[0] = pos + 1;
      fDim = parseUnitGroup(ptr, bytes, len, posOut, true, depth + 1);
      if (fDim < 0) return -1;
      pos = posOut[0];
    } else if (!sawAny && ch == 49) {
      // Leading dimensionless '1' as in "1/s" or "1/(s*m)"
      pos += 1;
      fDim = DIM_ZERO;
    } else if (isUnitAlpha(ch)) {
      let idStart = pos;
      while (pos < len && (isUnitAlpha(bytes[pos] as i32) || isUnitDigit(bytes[pos] as i32))) {
        pos += 1;
      }
      let tokPtr = ptr + (idStart as usize);
      let tokLen = pos - idStart;
      fDim = parseUnitDim(tokPtr, tokLen);
      if (fDim < 0) return -1;
      // Reject scaled/prefixed or affine units (e.g., km, ms, degC, degF) in type annotations so
      // unit types always represent canonical SI scale (1.0, offset 0.0) with zero runtime cost.
      if (parseUnitScale(tokPtr, tokLen) != 1.0 || parseUnitOffset(tokPtr, tokLen) != 0.0) return -1;
    } else {
      return -1;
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
        if (expVal < 1000) expVal = expVal * 10 + ((bytes[pos] as i32) - 48);
        pos += 1;
      }
      if (pos == expStart) return -1;
      if (neg) expVal = -expVal;
      fDim = dimPow(fDim, expVal);
      if (fDim < 0) return -1;
    }

    if (isDiv) curDim = dimSub(curDim, fDim);
    else curDim = dimAdd(curDim, fDim);
    if (curDim < 0) return -1;
    sawAny = true;

    while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
    if (pos >= len) {
      if (stopOnRparen) return -1;
      break;
    }
    let sep = bytes[pos] as i32;
    if (sep == 41) {
      if (!stopOnRparen) return -1;
      posOut[0] = pos + 1;
      return curDim;
    } else if (sep == 42) {
      // '*'
      isDiv = false;
      pos += 1;
      while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
      if (pos >= len || (bytes[pos] as i32) == 41) return -1;
    } else if (sep == 47) {
      // '/'
      isDiv = true;
      pos += 1;
      while (pos < len && isUnitSpace(bytes[pos] as i32)) pos += 1;
      if (pos >= len || (bytes[pos] as i32) == 41) return -1;
    } else {
      return -1;
    }
  }

  if (stopOnRparen || !sawAny) return -1;
  posOut[0] = pos;
  return curDim; }
}

export function parseUnitExpr(ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return -1;
  unsafe { let posBuf = alloc(4) as i32*;
  posBuf[0] = 0;
  return parseUnitGroup(ptr, ptr as u8*, len, posBuf, false, 0); }
}

// Acausal connector causality inferred from SI packed dimensions:
//   - CAUSALITY_POTENTIAL (across): V, m, m/s, K, Pa, 1/s (rad/s), Wb
//   - CAUSALITY_FLOW (through): A, N, W (heat flow), kg/s, m^3/s, mol/s
export const CAUSALITY_UNKNOWN: i32 = 0;
export const CAUSALITY_POTENTIAL: i32 = 1;
export const CAUSALITY_FLOW: i32 = 2;

export function dimInferConnectorRole(d: i32): i32 {
  if (d <= 0) return CAUSALITY_UNKNOWN;
  let l = dimL(d);
  let m = dimM(d);
  let t = dimT(d);
  let i = dimI(d);
  let k = dimK(d);
  let n = dimN(d);
  let j = dimJ(d);
  if (j != 0) return CAUSALITY_UNKNOWN;
  // Through / Flow quantities:
  //   A: (0,0,0,1,0,0), N: (1,1,-2,0,0,0), W: (2,1,-3,0,0,0),
  //   kg/s: (0,1,-1,0,0,0), m^3/s: (3,0,-1,0,0,0), mol/s: (0,0,-1,0,0,1)
  if (l == 0 && m == 0 && t == 0 && i == 1 && k == 0 && n == 0) return CAUSALITY_FLOW;
  if (l == 1 && m == 1 && t == -2 && i == 0 && k == 0 && n == 0) return CAUSALITY_FLOW;
  if (l == 2 && m == 1 && t == -3 && i == 0 && k == 0 && n == 0) return CAUSALITY_FLOW;
  if (l == 0 && m == 1 && t == -1 && i == 0 && k == 0 && n == 0) return CAUSALITY_FLOW;
  if (l == 3 && m == 0 && t == -1 && i == 0 && k == 0 && n == 0) return CAUSALITY_FLOW;
  if (l == 0 && m == 0 && t == -1 && i == 0 && k == 0 && n == 1) return CAUSALITY_FLOW;
  // Across / Potential quantities:
  //   V: (2,1,-3,-1,0,0), m: (1,0,0,0,0,0), m/s: (1,0,-1,0,0,0),
  //   K: (0,0,0,0,1,0), Pa: (-1,1,-2,0,0,0), 1/s: (0,0,-1,0,0,0), Wb: (2,1,-2,-1,0,0)
  if (l == 2 && m == 1 && t == -3 && i == -1 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == 1 && m == 0 && t == 0 && i == 0 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == 1 && m == 0 && t == -1 && i == 0 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == 0 && m == 0 && t == 0 && i == 0 && k == 1 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == -1 && m == 1 && t == -2 && i == 0 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == 0 && m == 0 && t == -1 && i == 0 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  if (l == 2 && m == 1 && t == -2 && i == -1 && k == 0 && n == 0) return CAUSALITY_POTENTIAL;
  return CAUSALITY_UNKNOWN;
}
