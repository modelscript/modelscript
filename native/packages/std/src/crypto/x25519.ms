// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 7748 §5 X25519 Elliptic Curve Diffie-Hellman key exchange (`@modelscript/std/crypto/x25519`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { memZeroize } from "./subtle";

export const X25519_KEY_SIZE: isize = 32;

// Field element mod 2^255 - 19 represented as 16 signed 64-bit limbs (radix 2^16).
function feAlloc(): i64* {
  let p: i64* = 0 as i64*;
  unsafe {
    p = alloc(16 * 8) as i64*;
  }
  zeroBytes(p as usize, 16 * 8);
  return p;
}

function feCopy(dst: i64*, src: i64*): void {
  copyBytes(dst as usize, src as usize, 16 * 8);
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

// Computes o = i^(2^255 - 21) mod (2^255 - 19).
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

function feUnpack(o: i64*, n: u8*): void {
  unsafe {
    for (let i: i32 = 0; i < 16; i += 1) {
      let off = (i * 2) as isize;
      o[i] = (n[off] as i64) + ((n[off + 1] as i64) << (8 as i64));
    }
    o[15] = o[15] & (0x7fff as i64);
  }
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

// RFC 7748 §5: X25519 scalar multiplication on Curve25519.
// Writes the 32-byte little-endian u-coordinate result to `out32`.
export function x25519(scalar32: u8*, uCoord32: u8*, out32: u8*): void {
  if ((scalar32 as usize) == 0 || (uCoord32 as usize) == 0 || (out32 as usize) == 0) return;

  let z: u8* = 0 as u8*;
  unsafe {
    z = alloc(32) as u8*;
  }
  copyBytes(z as usize, scalar32 as usize, 32);
  // RFC 7748 clamping
  unsafe {
    z[0] = z[0] & 248u8;
    z[31] = (z[31] & 127u8) | 64u8;
  }

  let x = feAlloc();
  feUnpack(x, uCoord32);

  let a = feAlloc();
  let b = feAlloc();
  let c = feAlloc();
  let d = feAlloc();
  let e = feAlloc();
  let f = feAlloc();
  let c121665 = feAlloc();
  let mulTmp: i64* = 0 as i64*;
  unsafe {
    mulTmp = alloc(31 * 8) as i64*;
  }

  feSet1(a);
  feSet0(b);
  feCopy(b, x);
  feSet0(c);
  feSet1(d);
  unsafe {
    c121665[0] = 0xdb41 as i64;
    c121665[1] = 1 as i64;
  }

  // Montgomery ladder with constant-time conditional swap
  let swap: i64 = 0 as i64;
  for (let i: i32 = 254; i >= 0; i -= 1) {
    let r: i64 = 0 as i64;
    unsafe {
      r = ((z[(i >> 3) as isize] >> ((i & 7) as u8)) & 1u8) as i64;
    }
    let sw = swap ^ r;
    sel25519(a, b, sw);
    sel25519(c, d, sw);
    swap = r;

    feAdd(e, a, c);
    feSub(a, a, c);
    feAdd(c, b, d);
    feSub(b, b, d);
    feSq(d, e, mulTmp);
    feSq(f, a, mulTmp);
    feMul(a, c, a, mulTmp);
    feMul(c, b, e, mulTmp);
    feAdd(e, a, c);
    feSub(a, a, c);
    feSq(b, a, mulTmp);
    feSub(c, d, f);
    feMul(a, c, c121665, mulTmp);
    feAdd(a, a, d);
    feMul(c, c, a, mulTmp);
    feMul(a, d, f, mulTmp);
    feMul(d, b, x, mulTmp);
    feSq(b, e, mulTmp);
  }
  sel25519(a, b, swap);
  sel25519(c, d, swap);

  feInv(c, c, mulTmp);
  feMul(a, a, c, mulTmp);
  fePack(out32, a);

  memZeroize(z, 32);
}

// RFC 7748 §5: Computes X25519 public key from 32-byte private scalar using base point u = 9.
export function x25519Base(scalar32: u8*, out32: u8*): void {
  let base: u8* = 0 as u8*;
  unsafe {
    base = alloc(32) as u8*;
  }
  zeroBytes(base as usize, 32);
  unsafe {
    base[0] = 9u8;
  }
  x25519(scalar32, base, out32);
}
