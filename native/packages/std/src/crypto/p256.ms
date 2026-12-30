// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript NIST P-256 (secp256r1 / prime256v1) ECDSA implementation
// (`@modelscript/std/crypto/p256`).
// Zero heap allocation: all 256-bit integers and Jacobian points are value structs.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

// Little-endian 256-bit unsigned integer (a0 is least-significant limb).
struct U256 {
  a0: u32;
  a1: u32;
  a2: u32;
  a3: u32;
  a4: u32;
  a5: u32;
  a6: u32;
  a7: u32;
}

struct P256Point {
  x: U256;
  y: U256;
  z: U256;
  inf: bool;
}

function u256Zero(): U256 {
  return U256 { a0: 0u32, a1: 0u32, a2: 0u32, a3: 0u32, a4: 0u32, a5: 0u32, a6: 0u32, a7: 0u32 };
}

function u256One(): U256 {
  return U256 { a0: 1u32, a1: 0u32, a2: 0u32, a3: 0u32, a4: 0u32, a5: 0u32, a6: 0u32, a7: 0u32 };
}

function p256P(): U256 {
  return U256 {
    a0: 0xFFFFFFFFu32,
    a1: 0xFFFFFFFFu32,
    a2: 0xFFFFFFFFu32,
    a3: 0x00000000u32,
    a4: 0x00000000u32,
    a5: 0x00000000u32,
    a6: 0x00000001u32,
    a7: 0xFFFFFFFFu32,
  };
}

function p256PMinus2(): U256 {
  return U256 {
    a0: 0xFFFFFFFDu32,
    a1: 0xFFFFFFFFu32,
    a2: 0xFFFFFFFFu32,
    a3: 0x00000000u32,
    a4: 0x00000000u32,
    a5: 0x00000000u32,
    a6: 0x00000001u32,
    a7: 0xFFFFFFFFu32,
  };
}

function p256N(): U256 {
  return U256 {
    a0: 0xFC632551u32,
    a1: 0xF3B9CAC2u32,
    a2: 0xA7179E84u32,
    a3: 0xBCE6FAADu32,
    a4: 0xFFFFFFFFu32,
    a5: 0xFFFFFFFFu32,
    a6: 0x00000000u32,
    a7: 0xFFFFFFFFu32,
  };
}

function p256NMinus2(): U256 {
  return U256 {
    a0: 0xFC63254Fu32,
    a1: 0xF3B9CAC2u32,
    a2: 0xA7179E84u32,
    a3: 0xBCE6FAADu32,
    a4: 0xFFFFFFFFu32,
    a5: 0xFFFFFFFFu32,
    a6: 0x00000000u32,
    a7: 0xFFFFFFFFu32,
  };
}

function p256B(): U256 {
  return U256 {
    a0: 0x27D2604Bu32,
    a1: 0x3BCE3C3Eu32,
    a2: 0xCC53B0F6u32,
    a3: 0x651D06B0u32,
    a4: 0x769886BCu32,
    a5: 0xB3EBBD55u32,
    a6: 0xAA3A93E7u32,
    a7: 0x5AC635D8u32,
  };
}

function p256Gx(): U256 {
  return U256 {
    a0: 0xD898C296u32,
    a1: 0xF4A13945u32,
    a2: 0x2DEB33A0u32,
    a3: 0x77037D81u32,
    a4: 0x63A440F2u32,
    a5: 0xF8BCE6E5u32,
    a6: 0xE12C4247u32,
    a7: 0x6B17D1F2u32,
  };
}

function p256Gy(): U256 {
  return U256 {
    a0: 0x37BF51F5u32,
    a1: 0xCBB64068u32,
    a2: 0x6B315ECEu32,
    a3: 0x2BCE3357u32,
    a4: 0x7C0F9E16u32,
    a5: 0x8EE7EB4Au32,
    a6: 0xFE1A7F9Bu32,
    a7: 0x4FE342E2u32,
  };
}

function u256IsZero(a: U256): bool {
  return (a.a0 | a.a1 | a.a2 | a.a3 | a.a4 | a.a5 | a.a6 | a.a7) == 0u32;
}

function u256Eq(a: U256, b: U256): bool {
  return a.a0 == b.a0 && a.a1 == b.a1 && a.a2 == b.a2 && a.a3 == b.a3 &&
    a.a4 == b.a4 && a.a5 == b.a5 && a.a6 == b.a6 && a.a7 == b.a7;
}

// Returns -1 if a < b, 0 if a == b, 1 if a > b.
function u256Cmp(a: U256, b: U256): i32 {
  if (a.a7 != b.a7) return -1 if a.a7 < b.a7 else 1;
  if (a.a6 != b.a6) return -1 if a.a6 < b.a6 else 1;
  if (a.a5 != b.a5) return -1 if a.a5 < b.a5 else 1;
  if (a.a4 != b.a4) return -1 if a.a4 < b.a4 else 1;
  if (a.a3 != b.a3) return -1 if a.a3 < b.a3 else 1;
  if (a.a2 != b.a2) return -1 if a.a2 < b.a2 else 1;
  if (a.a1 != b.a1) return -1 if a.a1 < b.a1 else 1;
  if (a.a0 != b.a0) return -1 if a.a0 < b.a0 else 1;
  return 0;
}

function u256Bit(a: U256, idx: i32): bool {
  let limb = idx >> 5;
  let bit = (idx & 31) as u32;
  let v: u32 = 0u32;
  if (limb == 0) v = a.a0;
  else if (limb == 1) v = a.a1;
  else if (limb == 2) v = a.a2;
  else if (limb == 3) v = a.a3;
  else if (limb == 4) v = a.a4;
  else if (limb == 5) v = a.a5;
  else if (limb == 6) v = a.a6;
  else if (limb == 7) v = a.a7;
  return ((v >> bit) & 1u32) != 0u32;
}

function readBeU32(p: u8*, off: isize): u32 {
  unsafe {
    return ((p[off] as u32) << (24 as u32)) |
      ((p[off + 1] as u32) << (16 as u32)) |
      ((p[off + 2] as u32) << (8 as u32)) |
      (p[off + 3] as u32);
  }
}

function writeBeU32(p: u8*, off: isize, v: u32): void {
  unsafe {
    p[off] = ((v >> (24 as u32)) & 0xFFu32) as u8;
    p[off + 1] = ((v >> (16 as u32)) & 0xFFu32) as u8;
    p[off + 2] = ((v >> (8 as u32)) & 0xFFu32) as u8;
    p[off + 3] = (v & 0xFFu32) as u8;
  }
}

function u256FromBe(src: u8*): U256 {
  return U256 {
    a7: readBeU32(src, 0),
    a6: readBeU32(src, 4),
    a5: readBeU32(src, 8),
    a4: readBeU32(src, 12),
    a3: readBeU32(src, 16),
    a2: readBeU32(src, 20),
    a1: readBeU32(src, 24),
    a0: readBeU32(src, 28),
  };
}

function u256ToBe(a: U256, dst: u8*): void {
  writeBeU32(dst, 0, a.a7);
  writeBeU32(dst, 4, a.a6);
  writeBeU32(dst, 8, a.a5);
  writeBeU32(dst, 12, a.a4);
  writeBeU32(dst, 16, a.a3);
  writeBeU32(dst, 20, a.a2);
  writeBeU32(dst, 24, a.a1);
  writeBeU32(dst, 28, a.a0);
}

function u256SubRaw(a: U256, b: U256): U256 {
  let borrow: i64 = 0 as i64;
  let d0 = (a.a0 as i64) - (b.a0 as i64) - borrow;
  borrow = (1 as i64) if d0 < (0 as i64) else (0 as i64);
  let r0 = d0 as u32;
  let d1 = (a.a1 as i64) - (b.a1 as i64) - borrow;
  borrow = (1 as i64) if d1 < (0 as i64) else (0 as i64);
  let r1 = d1 as u32;
  let d2 = (a.a2 as i64) - (b.a2 as i64) - borrow;
  borrow = (1 as i64) if d2 < (0 as i64) else (0 as i64);
  let r2 = d2 as u32;
  let d3 = (a.a3 as i64) - (b.a3 as i64) - borrow;
  borrow = (1 as i64) if d3 < (0 as i64) else (0 as i64);
  let r3 = d3 as u32;
  let d4 = (a.a4 as i64) - (b.a4 as i64) - borrow;
  borrow = (1 as i64) if d4 < (0 as i64) else (0 as i64);
  let r4 = d4 as u32;
  let d5 = (a.a5 as i64) - (b.a5 as i64) - borrow;
  borrow = (1 as i64) if d5 < (0 as i64) else (0 as i64);
  let r5 = d5 as u32;
  let d6 = (a.a6 as i64) - (b.a6 as i64) - borrow;
  borrow = (1 as i64) if d6 < (0 as i64) else (0 as i64);
  let r6 = d6 as u32;
  let d7 = (a.a7 as i64) - (b.a7 as i64) - borrow;
  let r7 = d7 as u32;
  return U256 { a0: r0, a1: r1, a2: r2, a3: r3, a4: r4, a5: r5, a6: r6, a7: r7 };
}

function modReduce(a: U256, m: U256): U256 {
  if (u256Cmp(a, m) >= 0) return u256SubRaw(a, m);
  return a;
}

function modAdd(a: U256, b: U256, m: U256): U256 {
  let carry: u64 = 0 as u64;
  let s0 = (a.a0 as u64) + (b.a0 as u64) + carry;
  let r0 = s0 as u32; carry = s0 >> (32 as u64);
  let s1 = (a.a1 as u64) + (b.a1 as u64) + carry;
  let r1 = s1 as u32; carry = s1 >> (32 as u64);
  let s2 = (a.a2 as u64) + (b.a2 as u64) + carry;
  let r2 = s2 as u32; carry = s2 >> (32 as u64);
  let s3 = (a.a3 as u64) + (b.a3 as u64) + carry;
  let r3 = s3 as u32; carry = s3 >> (32 as u64);
  let s4 = (a.a4 as u64) + (b.a4 as u64) + carry;
  let r4 = s4 as u32; carry = s4 >> (32 as u64);
  let s5 = (a.a5 as u64) + (b.a5 as u64) + carry;
  let r5 = s5 as u32; carry = s5 >> (32 as u64);
  let s6 = (a.a6 as u64) + (b.a6 as u64) + carry;
  let r6 = s6 as u32; carry = s6 >> (32 as u64);
  let s7 = (a.a7 as u64) + (b.a7 as u64) + carry;
  let r7 = s7 as u32; carry = s7 >> (32 as u64);
  let sum = U256 { a0: r0, a1: r1, a2: r2, a3: r3, a4: r4, a5: r5, a6: r6, a7: r7 };
  if (carry != (0 as u64) || u256Cmp(sum, m) >= 0) {
    return u256SubRaw(sum, m);
  }
  return sum;
}

function modSub(a: U256, b: U256, m: U256): U256 {
  if (u256Cmp(a, b) >= 0) {
    return u256SubRaw(a, b);
  }
  // (a - b) + m = m - (b - a)
  return u256SubRaw(m, u256SubRaw(b, a));
}

function u256Limb(a: U256, idx: i32): u32 {
  if (idx == 0) return a.a0;
  if (idx == 1) return a.a1;
  if (idx == 2) return a.a2;
  if (idx == 3) return a.a3;
  if (idx == 4) return a.a4;
  if (idx == 5) return a.a5;
  if (idx == 6) return a.a6;
  return a.a7;
}

// Montgomery constants for NIST P-256 group order n (radix R = 2^256).
// P256_N_PRIME = -n[0]^(-1) mod 2^32.
const P256_N_PRIME: u32 = 0xEE00BC4Fu32;

// R^2 mod n, little-endian limbs.
function p256NR2(): U256 {
  return U256 {
    a0: 0xBE79EEA2u32,
    a1: 0x83244C95u32,
    a2: 0x49BD6FA6u32,
    a3: 0x4699799Cu32,
    a4: 0x2B6BEC59u32,
    a5: 0x2845B239u32,
    a6: 0xF3D95620u32,
    a7: 0x66E12D94u32,
  };
}

// Zero-allocation CIOS Montgomery multiplication mod n: returns a * b * R^(-1) mod n.
function fnMontMul(a: U256, b: U256): U256 {
  let n = p256N();
  let n0 = n.a0 as u64; let n1 = n.a1 as u64; let n2 = n.a2 as u64; let n3 = n.a3 as u64;
  let n4 = n.a4 as u64; let n5 = n.a5 as u64; let n6 = n.a6 as u64; let n7 = n.a7 as u64;
  let a0 = a.a0 as u64; let a1 = a.a1 as u64; let a2 = a.a2 as u64; let a3 = a.a3 as u64;
  let a4 = a.a4 as u64; let a5 = a.a5 as u64; let a6 = a.a6 as u64; let a7 = a.a7 as u64;
  let m32: u64 = 0xFFFFFFFF as u64;

  let t0: u64 = 0 as u64; let t1: u64 = 0 as u64; let t2: u64 = 0 as u64; let t3: u64 = 0 as u64;
  let t4: u64 = 0 as u64; let t5: u64 = 0 as u64; let t6: u64 = 0 as u64; let t7: u64 = 0 as u64;
  let t8: u64 = 0 as u64; let t9: u64 = 0 as u64;

  for (let i: i32 = 0; i < 8; i += 1) {
    let bi = u256Limb(b, i) as u64;
    let s = t0 + a0 * bi; t0 = s & m32; let c = s >> (32 as u64);
    s = t1 + a1 * bi + c; t1 = s & m32; c = s >> (32 as u64);
    s = t2 + a2 * bi + c; t2 = s & m32; c = s >> (32 as u64);
    s = t3 + a3 * bi + c; t3 = s & m32; c = s >> (32 as u64);
    s = t4 + a4 * bi + c; t4 = s & m32; c = s >> (32 as u64);
    s = t5 + a5 * bi + c; t5 = s & m32; c = s >> (32 as u64);
    s = t6 + a6 * bi + c; t6 = s & m32; c = s >> (32 as u64);
    s = t7 + a7 * bi + c; t7 = s & m32; c = s >> (32 as u64);
    s = t8 + c; t8 = s & m32; t9 = s >> (32 as u64);

    let m = ((t0 as u32) * P256_N_PRIME) as u64;
    s = t0 + m * n0; c = s >> (32 as u64);
    s = t1 + m * n1 + c; t0 = s & m32; c = s >> (32 as u64);
    s = t2 + m * n2 + c; t1 = s & m32; c = s >> (32 as u64);
    s = t3 + m * n3 + c; t2 = s & m32; c = s >> (32 as u64);
    s = t4 + m * n4 + c; t3 = s & m32; c = s >> (32 as u64);
    s = t5 + m * n5 + c; t4 = s & m32; c = s >> (32 as u64);
    s = t6 + m * n6 + c; t5 = s & m32; c = s >> (32 as u64);
    s = t7 + m * n7 + c; t6 = s & m32; c = s >> (32 as u64);
    s = t8 + c; t7 = s & m32; t8 = t9 + (s >> (32 as u64)); t9 = 0 as u64;
  }

  let r = U256 {
    a0: t0 as u32,
    a1: t1 as u32,
    a2: t2 as u32,
    a3: t3 as u32,
    a4: t4 as u32,
    a5: t5 as u32,
    a6: t6 as u32,
    a7: t7 as u32,
  };
  if (t8 != (0 as u64) || u256Cmp(r, n) >= 0) {
    return u256SubRaw(r, n);
  }
  return r;
}

function u256Select(cond: bool, a: U256, b: U256): U256 {
  let mask: u32 = (0u32 - 1u32) if cond else 0u32;
  let nmask: u32 = ~mask;
  return U256 {
    a0: (a.a0 & mask) | (b.a0 & nmask),
    a1: (a.a1 & mask) | (b.a1 & nmask),
    a2: (a.a2 & mask) | (b.a2 & nmask),
    a3: (a.a3 & mask) | (b.a3 & nmask),
    a4: (a.a4 & mask) | (b.a4 & nmask),
    a5: (a.a5 & mask) | (b.a5 & nmask),
    a6: (a.a6 & mask) | (b.a6 & nmask),
    a7: (a.a7 & mask) | (b.a7 & nmask),
  };
}

function p256PointSelect(cond: bool, a: P256Point, b: P256Point): P256Point {
  return P256Point {
    x: u256Select(cond, a.x, b.x),
    y: u256Select(cond, a.y, b.y),
    z: u256Select(cond, a.z, b.z),
    inf: a.inf if cond else b.inf,
  };
}

function u256AddRaw(a: U256, b: U256): U256 {
  let carry: u64 = 0 as u64;
  let s0 = (a.a0 as u64) + (b.a0 as u64) + carry; let r0 = s0 as u32; carry = s0 >> (32 as u64);
  let s1 = (a.a1 as u64) + (b.a1 as u64) + carry; let r1 = s1 as u32; carry = s1 >> (32 as u64);
  let s2 = (a.a2 as u64) + (b.a2 as u64) + carry; let r2 = s2 as u32; carry = s2 >> (32 as u64);
  let s3 = (a.a3 as u64) + (b.a3 as u64) + carry; let r3 = s3 as u32; carry = s3 >> (32 as u64);
  let s4 = (a.a4 as u64) + (b.a4 as u64) + carry; let r4 = s4 as u32; carry = s4 >> (32 as u64);
  let s5 = (a.a5 as u64) + (b.a5 as u64) + carry; let r5 = s5 as u32; carry = s5 >> (32 as u64);
  let s6 = (a.a6 as u64) + (b.a6 as u64) + carry; let r6 = s6 as u32; carry = s6 >> (32 as u64);
  let s7 = (a.a7 as u64) + (b.a7 as u64) + carry; let r7 = s7 as u32;
  return U256 { a0: r0, a1: r1, a2: r2, a3: r3, a4: r4, a5: r5, a6: r6, a7: r7 };
}

// Fast 8x8 -> 16-limb schoolbook multiply + FIPS 186-4 §D.2.3 NIST P-256 Solinas reduction.
// Zero heap allocation and ~100x faster than bitwise modMul.
function fpMul(a: U256, b: U256): U256 {
  let a0 = a.a0 as u64; let a1 = a.a1 as u64; let a2 = a.a2 as u64; let a3 = a.a3 as u64;
  let a4 = a.a4 as u64; let a5 = a.a5 as u64; let a6 = a.a6 as u64; let a7 = a.a7 as u64;
  let b0 = b.a0 as u64; let b1 = b.a1 as u64; let b2 = b.a2 as u64; let b3 = b.a3 as u64;
  let b4 = b.a4 as u64; let b5 = b.a5 as u64; let b6 = b.a6 as u64; let b7 = b.a7 as u64;
  let m32: u64 = 0xFFFFFFFF as u64;
  let k: u64 = 0 as u64;
  let p: u64 = 0 as u64;

  // Row 0: a * b0
  p = a0 * b0; let c0 = p & m32; k = p >> (32 as u64);
  p = a1 * b0 + k; let c1 = p & m32; k = p >> (32 as u64);
  p = a2 * b0 + k; let c2 = p & m32; k = p >> (32 as u64);
  p = a3 * b0 + k; let c3 = p & m32; k = p >> (32 as u64);
  p = a4 * b0 + k; let c4 = p & m32; k = p >> (32 as u64);
  p = a5 * b0 + k; let c5 = p & m32; k = p >> (32 as u64);
  p = a6 * b0 + k; let c6 = p & m32; k = p >> (32 as u64);
  p = a7 * b0 + k; let c7 = p & m32; let c8 = p >> (32 as u64);

  // Row 1: a * b1
  p = c1 + a0 * b1; c1 = p & m32; k = p >> (32 as u64);
  p = c2 + a1 * b1 + k; c2 = p & m32; k = p >> (32 as u64);
  p = c3 + a2 * b1 + k; c3 = p & m32; k = p >> (32 as u64);
  p = c4 + a3 * b1 + k; c4 = p & m32; k = p >> (32 as u64);
  p = c5 + a4 * b1 + k; c5 = p & m32; k = p >> (32 as u64);
  p = c6 + a5 * b1 + k; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a6 * b1 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a7 * b1 + k; c8 = p & m32; let c9 = p >> (32 as u64);

  // Row 2: a * b2
  p = c2 + a0 * b2; c2 = p & m32; k = p >> (32 as u64);
  p = c3 + a1 * b2 + k; c3 = p & m32; k = p >> (32 as u64);
  p = c4 + a2 * b2 + k; c4 = p & m32; k = p >> (32 as u64);
  p = c5 + a3 * b2 + k; c5 = p & m32; k = p >> (32 as u64);
  p = c6 + a4 * b2 + k; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a5 * b2 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a6 * b2 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a7 * b2 + k; c9 = p & m32; let c10 = p >> (32 as u64);

  // Row 3: a * b3
  p = c3 + a0 * b3; c3 = p & m32; k = p >> (32 as u64);
  p = c4 + a1 * b3 + k; c4 = p & m32; k = p >> (32 as u64);
  p = c5 + a2 * b3 + k; c5 = p & m32; k = p >> (32 as u64);
  p = c6 + a3 * b3 + k; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a4 * b3 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a5 * b3 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a6 * b3 + k; c9 = p & m32; k = p >> (32 as u64);
  p = c10 + a7 * b3 + k; c10 = p & m32; let c11 = p >> (32 as u64);

  // Row 4: a * b4
  p = c4 + a0 * b4; c4 = p & m32; k = p >> (32 as u64);
  p = c5 + a1 * b4 + k; c5 = p & m32; k = p >> (32 as u64);
  p = c6 + a2 * b4 + k; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a3 * b4 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a4 * b4 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a5 * b4 + k; c9 = p & m32; k = p >> (32 as u64);
  p = c10 + a6 * b4 + k; c10 = p & m32; k = p >> (32 as u64);
  p = c11 + a7 * b4 + k; c11 = p & m32; let c12 = p >> (32 as u64);

  // Row 5: a * b5
  p = c5 + a0 * b5; c5 = p & m32; k = p >> (32 as u64);
  p = c6 + a1 * b5 + k; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a2 * b5 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a3 * b5 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a4 * b5 + k; c9 = p & m32; k = p >> (32 as u64);
  p = c10 + a5 * b5 + k; c10 = p & m32; k = p >> (32 as u64);
  p = c11 + a6 * b5 + k; c11 = p & m32; k = p >> (32 as u64);
  p = c12 + a7 * b5 + k; c12 = p & m32; let c13 = p >> (32 as u64);

  // Row 6: a * b6
  p = c6 + a0 * b6; c6 = p & m32; k = p >> (32 as u64);
  p = c7 + a1 * b6 + k; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a2 * b6 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a3 * b6 + k; c9 = p & m32; k = p >> (32 as u64);
  p = c10 + a4 * b6 + k; c10 = p & m32; k = p >> (32 as u64);
  p = c11 + a5 * b6 + k; c11 = p & m32; k = p >> (32 as u64);
  p = c12 + a6 * b6 + k; c12 = p & m32; k = p >> (32 as u64);
  p = c13 + a7 * b6 + k; c13 = p & m32; let c14 = p >> (32 as u64);

  // Row 7: a * b7
  p = c7 + a0 * b7; c7 = p & m32; k = p >> (32 as u64);
  p = c8 + a1 * b7 + k; c8 = p & m32; k = p >> (32 as u64);
  p = c9 + a2 * b7 + k; c9 = p & m32; k = p >> (32 as u64);
  p = c10 + a3 * b7 + k; c10 = p & m32; k = p >> (32 as u64);
  p = c11 + a4 * b7 + k; c11 = p & m32; k = p >> (32 as u64);
  p = c12 + a5 * b7 + k; c12 = p & m32; k = p >> (32 as u64);
  p = c13 + a6 * b7 + k; c13 = p & m32; k = p >> (32 as u64);
  p = c14 + a7 * b7 + k; c14 = p & m32; let c15 = p >> (32 as u64);

  // FIPS 186-4 §D.2.3 Solinas reduction mod p = B^8 - B^7 + B^6 + B^3 - 1
  let w0 = c0 as i64; let w1 = c1 as i64; let w2 = c2 as i64; let w3 = c3 as i64;
  let w4 = c4 as i64; let w5 = c5 as i64; let w6 = c6 as i64; let w7 = c7 as i64;
  let w8 = c8 as i64; let w9 = c9 as i64; let w10 = c10 as i64; let w11 = c11 as i64;
  let w12 = c12 as i64; let w13 = c13 as i64; let w14 = c14 as i64; let w15 = c15 as i64;

  let t0 = w0 + w8 + w9 - w11 - w12 - w13 - w14;
  let t1 = w1 + w9 + w10 - w12 - w13 - w14 - w15;
  let t2 = w2 + w10 + w11 - w13 - w14 - w15;
  let t3 = w3 + (w11 + w12) * (2 as i64) + w13 - w15 - w8 - w9;
  let t4 = w4 + (w12 + w13) * (2 as i64) + w14 - w9 - w10;
  let t5 = w5 + (w13 + w14) * (2 as i64) + w15 - w10 - w11;
  let t6 = w6 + w14 * (3 as i64) + w15 * (2 as i64) + w13 - w8 - w9;
  let t7 = w7 + w15 * (3 as i64) + w8 - w10 - w11 - w12 - w13;

  let carry: i64 = 0 as i64;
  let acc = t0 + carry; let r0 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t1 + carry; let r1 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t2 + carry; let r2 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t3 + carry; let r3 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t4 + carry; let r4 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t5 + carry; let r5 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t6 + carry; let r6 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);
  acc = t7 + carry; let r7 = (acc & (0xFFFFFFFF as i64)) as u32; carry = acc >> (32 as i64);

  let r = U256 { a0: r0, a1: r1, a2: r2, a3: r3, a4: r4, a5: r5, a6: r6, a7: r7 };
  let prime = p256P();
  while (carry > (0 as i64)) {
    let borrow = (1 as i64) if u256Cmp(r, prime) < 0 else (0 as i64);
    r = u256SubRaw(r, prime);
    carry -= borrow;
  }
  while (carry < (0 as i64)) {
    let sCarry = (r.a0 as u64) + (prime.a0 as u64);
    sCarry = (r.a1 as u64) + (prime.a1 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a2 as u64) + (prime.a2 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a3 as u64) + (prime.a3 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a4 as u64) + (prime.a4 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a5 as u64) + (prime.a5 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a6 as u64) + (prime.a6 as u64) + (sCarry >> (32 as u64));
    sCarry = (r.a7 as u64) + (prime.a7 as u64) + (sCarry >> (32 as u64));
    r = u256AddRaw(r, prime);
    carry += (sCarry >> (32 as u64)) as i64;
  }
  if (u256Cmp(r, prime) >= 0) {
    r = u256SubRaw(r, prime);
  }
  return r;
}

function fpAdd(a: U256, b: U256): U256 { return modAdd(a, b, p256P()); }
function fpSub(a: U256, b: U256): U256 { return modSub(a, b, p256P()); }
function fpSqr(a: U256): U256 { return fpMul(a, a); }
function fpInv(a: U256): U256 {
  let exp = p256PMinus2();
  let res = u256One();
  let base = modReduce(a, p256P());
  for (let i: i32 = 255; i >= 0; i -= 1) {
    res = fpMul(res, res);
    res = u256Select(u256Bit(exp, i), fpMul(res, base), res);
  }
  return res;
}

function fnAdd(a: U256, b: U256): U256 { return modAdd(a, b, p256N()); }
function fnMul(a: U256, b: U256): U256 {
  let n = p256N();
  return fnMontMul(fnMontMul(modReduce(a, n), modReduce(b, n)), p256NR2());
}
function fnInv(a: U256): U256 {
  let exp = p256NMinus2();
  let r2 = p256NR2();
  let baseM = fnMontMul(modReduce(a, p256N()), r2);
  let resM = fnMontMul(u256One(), r2);
  for (let i: i32 = 255; i >= 0; i -= 1) {
    resM = fnMontMul(resM, resM);
    resM = u256Select(u256Bit(exp, i), fnMontMul(resM, baseM), resM);
  }
  return fnMontMul(resM, u256One());
}

function p256Infinity(): P256Point {
  return P256Point { x: u256Zero(), y: u256One(), z: u256Zero(), inf: true };
}

function p256Double(p: P256Point): P256Point {
  if (p.inf || u256IsZero(p.y)) return p256Infinity();
  let delta = fpSqr(p.z);
  let gamma = fpSqr(p.y);
  let beta = fpMul(p.x, gamma);
  let t1 = fpSub(p.x, delta);
  let t2 = fpAdd(p.x, delta);
  let prod = fpMul(t1, t2);
  let alpha = fpAdd(fpAdd(prod, prod), prod); // 3 * (X - Z^2) * (X + Z^2)

  let beta2 = fpAdd(beta, beta);
  let beta4 = fpAdd(beta2, beta2);
  let beta8 = fpAdd(beta4, beta4);
  let x3 = fpSub(fpSqr(alpha), beta8);

  let yz = fpAdd(p.y, p.z);
  let z3 = fpSub(fpSub(fpSqr(yz), gamma), delta);

  let gamma2 = fpSqr(gamma);
  let g2 = fpAdd(gamma2, gamma2);
  let g4 = fpAdd(g2, g2);
  let g8 = fpAdd(g4, g4);
  let y3 = fpSub(fpMul(alpha, fpSub(beta4, x3)), g8);
  return P256Point { x: x3, y: y3, z: z3, inf: false };
}

function p256Add(p: P256Point, q: P256Point): P256Point {
  if (p.inf) return q;
  if (q.inf) return p;

  let z1z1 = fpSqr(p.z);
  let z2z2 = fpSqr(q.z);
  let u1 = fpMul(p.x, z2z2);
  let u2 = fpMul(q.x, z1z1);
  let s1 = fpMul(p.y, fpMul(q.z, z2z2));
  let s2 = fpMul(q.y, fpMul(p.z, z1z1));

  if (u256Eq(u1, u2)) {
    if (u256Eq(s1, s2)) return p256Double(p);
    return p256Infinity();
  }

  let h = fpSub(u2, u1);
  let h2 = fpAdd(h, h);
  let iVal = fpSqr(h2);
  let j = fpMul(h, iVal);
  let ds = fpSub(s2, s1);
  let r = fpAdd(ds, ds);
  let v = fpMul(u1, iVal);

  let x3 = fpSub(fpSub(fpSqr(r), j), fpAdd(v, v));
  let s1j = fpMul(s1, j);
  let y3 = fpSub(fpMul(r, fpSub(v, x3)), fpAdd(s1j, s1j));
  let zSum = fpAdd(p.z, q.z);
  let z3 = fpMul(fpSub(fpSub(fpSqr(zSum), z1z1), z2z2), h);
  return P256Point { x: x3, y: y3, z: z3, inf: false };
}

function p256ScalarMul(k: U256, p: P256Point): P256Point {
  let acc = p256Infinity();
  for (let i: i32 = 255; i >= 0; i -= 1) {
    acc = p256Double(acc);
    let added = p256Add(acc, p);
    acc = p256PointSelect(u256Bit(k, i), added, acc);
  }
  return acc;
}

function p256BaseMul(k: U256): P256Point {
  let g = P256Point { x: p256Gx(), y: p256Gy(), z: u256One(), inf: false };
  return p256ScalarMul(k, g);
}

function p256OnCurve(x: U256, y: U256): bool {
  let p = p256P();
  if (u256Cmp(x, p) >= 0 || u256Cmp(y, p) >= 0) return false;
  let lhs = fpSqr(y);
  let x2 = fpSqr(x);
  let x3 = fpMul(x2, x);
  let threeX = fpAdd(fpAdd(x, x), x);
  let rhs = fpAdd(fpSub(x3, threeX), p256B());
  return u256Eq(lhs, rhs);
}

struct P256Affine {
  x: U256;
  y: U256;
  ok: bool;
}

// Converts Jacobian point to affine (x, y). `ok` is false if point is at infinity.
function p256ToAffine(pt: P256Point): P256Affine {
  if (pt.inf || u256IsZero(pt.z)) {
    return P256Affine { x: u256Zero(), y: u256Zero(), ok: false };
  }
  let zInv = fpInv(pt.z);
  let zInv2 = fpSqr(zInv);
  let zInv3 = fpMul(zInv2, zInv);
  return P256Affine { x: fpMul(pt.x, zInv2), y: fpMul(pt.y, zInv3), ok: true };
}

// Derives the uncompressed 65-byte SEC1 public key (`0x04 || X || Y`) from a 32-byte private scalar.
export function p256PublicKeyFromPrivate(priv32: u8*, outPub65: u8*): bool {
  if ((priv32 as usize) == 0 || (outPub65 as usize) == 0) return false;
  let d = u256FromBe(priv32);
  if (u256IsZero(d) || u256Cmp(d, p256N()) >= 0) return false;
  let aff = p256ToAffine(p256BaseMul(d));
  if (!aff.ok) return false;
  unsafe {
    outPub65[0] = 0x04u8;
    u256ToBe(aff.x, ((outPub65 as usize) + 1) as u8*);
    u256ToBe(aff.y, ((outPub65 as usize) + 33) as u8*);
  }
  return true;
}

// Deterministic ECDSA P-256 signing using caller-supplied nonce `k32` (RFC 6979 or CSPRNG).
export function p256SignDeterministic(
  priv32: u8*,
  msgHash32: u8*,
  k32: u8*,
  outR32: u8*,
  outS32: u8*,
): bool {
  if ((priv32 as usize) == 0 || (msgHash32 as usize) == 0 || (k32 as usize) == 0) return false;
  if ((outR32 as usize) == 0 || (outS32 as usize) == 0) return false;
  let n = p256N();
  let d = u256FromBe(priv32);
  let k = u256FromBe(k32);
  if (u256IsZero(d) || u256Cmp(d, n) >= 0) return false;
  if (u256IsZero(k) || u256Cmp(k, n) >= 0) return false;

  let aff = p256ToAffine(p256BaseMul(k));
  if (!aff.ok) return false;

  let r = modReduce(aff.x, n);
  if (u256IsZero(r)) return false;

  let z = modReduce(u256FromBe(msgHash32), n);
  let kInv = fnInv(k);
  let s = fnMul(kInv, fnAdd(z, fnMul(r, d)));
  if (u256IsZero(s)) return false;

  u256ToBe(r, outR32);
  u256ToBe(s, outS32);
  return true;
}

// Verifies an ECDSA P-256 signature `(sigR32, sigS32)` over 32-byte `msgHash32` against
// uncompressed 65-byte SEC1 public key `pub65`.
export function p256Verify(pub65: u8*, msgHash32: u8*, sigR32: u8*, sigS32: u8*): bool {
  if ((pub65 as usize) == 0 || (msgHash32 as usize) == 0 || (sigR32 as usize) == 0 || (sigS32 as usize) == 0) {
    return false;
  }
  unsafe {
    if (pub65[0] != 0x04u8) return false;
  }
  let qx = u256Zero();
  let qy = u256Zero();
  unsafe {
    qx = u256FromBe(((pub65 as usize) + 1) as u8*);
    qy = u256FromBe(((pub65 as usize) + 33) as u8*);
  }
  if (!p256OnCurve(qx, qy)) return false;

  let n = p256N();
  let r = u256FromBe(sigR32);
  let s = u256FromBe(sigS32);
  if (u256IsZero(r) || u256Cmp(r, n) >= 0) return false;
  if (u256IsZero(s) || u256Cmp(s, n) >= 0) return false;

  let z = modReduce(u256FromBe(msgHash32), n);
  let w = fnInv(s);
  let u1 = fnMul(z, w);
  let u2 = fnMul(r, w);

  let qPt = P256Point { x: qx, y: qy, z: u256One(), inf: false };
  let aff = p256ToAffine(p256Add(p256BaseMul(u1), p256ScalarMul(u2, qPt)));
  if (!aff.ok) return false;
  return u256Eq(modReduce(aff.x, n), r);
}

function writeDerInt(out: ByteBuffer, bytes32: u8*): void {
  let start: isize = 0;
  unsafe {
    while (start < 31 && bytes32[start] == 0u8) start += 1;
    let needPad = (bytes32[start] & 0x80u8) != 0u8;
    let intLen = (32 - start) + (1 if needPad else 0);
    out.writeByte(0x02);
    out.writeByte(intLen as i32);
    if (needPad) out.writeByte(0x00);
    out.writeBytes(((bytes32 as usize) + (start as usize)) as u8*, 32 - start);
  }
}

// Encodes raw 32-byte `(r32, s32)` ECDSA signature into ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }`.
export function encodeEcdsaDerSig(r32: u8*, s32: u8*): ByteBuffer {
  let body = new ByteBuffer(72);
  writeDerInt(body, r32);
  writeDerInt(body, s32);
  let out = new ByteBuffer(body.len + 2);
  out.writeByte(0x30);
  out.writeByte(body.len as i32);
  out.writeBytes(body.data, body.len);
  return out;
}

function readDerIntTo32(der: u8*, end: isize, pos: isize, out32: u8*): isize {
  unsafe {
    if (pos + 2 > end || der[pos] != 0x02u8) return -1;
    let intLen = der[pos + 1] as isize;
    let p = pos + 2;
    if (intLen <= 0 || p + intLen > end) return -1;
    // Strip single leading 0x00 sign pad if present.
    let srcStart = p;
    let srcLen = intLen;
    if (srcLen > 1 && der[srcStart] == 0u8) {
      srcStart += 1;
      srcLen -= 1;
    }
    if (srcLen > 32) return -1;
    for (let i: isize = 0; i < 32; i += 1) out32[i] = 0u8;
    let dstOff = 32 - srcLen;
    for (let j: isize = 0; j < srcLen; j += 1) {
      out32[dstOff + j] = der[srcStart + j];
    }
    return p + intLen;
  }
}

// Decodes ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }` into fixed 32-byte big-endian `(outR32, outS32)`.
export function decodeEcdsaDerSig(der: u8*, len: isize, outR32: u8*, outS32: u8*): bool {
  if ((der as usize) == 0 || len < 8 || (outR32 as usize) == 0 || (outS32 as usize) == 0) return false;
  unsafe {
    if (der[0] != 0x30u8) return false;
    let seqLen = der[1] as isize;
    if (seqLen + 2 != len) return false;
  }
  let pos = readDerIntTo32(der, len, 2, outR32);
  if (pos < 0) return false;
  pos = readDerIntTo32(der, len, pos, outS32);
  return pos == len;
}
