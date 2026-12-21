// SPDX-License-Identifier: AGPL-3.0-or-later
// Poly1305 message authentication code (RFC 8439 §2.5) — 100% @effects(no_alloc) (`@modelscript/std/crypto/poly1305`).
import { loadLe32, storeLe32 } from "./chacha20";

// RFC 8439 §2.5: Poly1305 accumulator using exact 5×26-bit limbs modulo 2^130 - 5.
export struct Poly1305 {
  r0: u64;
  r1: u64;
  r2: u64;
  r3: u64;
  r4: u64;
  s1: u64;
  s2: u64;
  s3: u64;
  s4: u64;
  h0: u64;
  h1: u64;
  h2: u64;
  h3: u64;
  h4: u64;
  pad0: u32;
  pad1: u32;
  pad2: u32;
  pad3: u32;

  static fromWords(
    k0: u32,
    k1: u32,
    k2: u32,
    k3: u32,
    k4: u32,
    k5: u32,
    k6: u32,
    k7: u32
  ): Poly1305 {
    // Clamp `r` per RFC 8439 §2.5.1:
    // r[3]&=15, r[7]&=15, r[11]&=15, r[15]&=15, r[4]&=252, r[8]&=252, r[12]&=252
    let t0 = k0 as u64;
    let t1 = k1 as u64;
    let t2 = k2 as u64;
    let t3 = k3 as u64;
    let r0 = t0 & (0x3ffffff as u64);
    let r1 = ((t0 >> (26 as u64)) | (t1 << (6 as u64))) & (0x3ffff03 as u64);
    let r2 = ((t1 >> (20 as u64)) | (t2 << (12 as u64))) & (0x3ffc0ff as u64);
    let r3 = ((t2 >> (14 as u64)) | (t3 << (18 as u64))) & (0x3f03fff as u64);
    let r4 = (t3 >> (8 as u64)) & (0x00fffff as u64);
    return Poly1305 {
      r0: r0,
      r1: r1,
      r2: r2,
      r3: r3,
      r4: r4,
      s1: r1 * (5 as u64),
      s2: r2 * (5 as u64),
      s3: r3 * (5 as u64),
      s4: r4 * (5 as u64),
      h0: 0 as u64,
      h1: 0 as u64,
      h2: 0 as u64,
      h3: 0 as u64,
      h4: 0 as u64,
      pad0: k4,
      pad1: k5,
      pad2: k6,
      pad3: k7,
    };
  }

  static fromKey(key32: u8*): Poly1305 {
    return Poly1305.fromWords(
      loadLe32(key32, 0),
      loadLe32(key32, 4),
      loadLe32(key32, 8),
      loadLe32(key32, 12),
      loadLe32(key32, 16),
      loadLe32(key32, 20),
      loadLe32(key32, 24),
      loadLe32(key32, 28)
    );
  }

  processBlock(m0: u32, m1: u32, m2: u32, m3: u32, hibit: u64): void {
    let w0 = m0 as u64;
    let w1 = m1 as u64;
    let w2 = m2 as u64;
    let w3 = m3 as u64;
    let mask26 = 0x3ffffff as u64;

    let h0 = this.h0 + (w0 & mask26);
    let h1 = this.h1 + (((w0 >> (26 as u64)) | (w1 << (6 as u64))) & mask26);
    let h2 = this.h2 + (((w1 >> (20 as u64)) | (w2 << (12 as u64))) & mask26);
    let h3 = this.h3 + (((w2 >> (14 as u64)) | (w3 << (18 as u64))) & mask26);
    let h4 = this.h4 + ((w3 >> (8 as u64)) | hibit);

    let r0 = this.r0;
    let r1 = this.r1;
    let r2 = this.r2;
    let r3 = this.r3;
    let r4 = this.r4;
    let s1 = this.s1;
    let s2 = this.s2;
    let s3 = this.s3;
    let s4 = this.s4;

    let d0 = h0 * r0 + h1 * s4 + h2 * s3 + h3 * s2 + h4 * s1;
    let d1 = h0 * r1 + h1 * r0 + h2 * s4 + h3 * s3 + h4 * s2;
    let d2 = h0 * r2 + h1 * r1 + h2 * r0 + h3 * s4 + h4 * s3;
    let d3 = h0 * r3 + h1 * r2 + h2 * r1 + h3 * r0 + h4 * s4;
    let d4 = h0 * r4 + h1 * r3 + h2 * r2 + h3 * r1 + h4 * r0;

    let c = d0 >> (26 as u64);
    h0 = d0 & mask26;
    d1 = d1 + c;
    c = d1 >> (26 as u64);
    h1 = d1 & mask26;
    d2 = d2 + c;
    c = d2 >> (26 as u64);
    h2 = d2 & mask26;
    d3 = d3 + c;
    c = d3 >> (26 as u64);
    h3 = d3 & mask26;
    d4 = d4 + c;
    c = d4 >> (26 as u64);
    h4 = d4 & mask26;
    h0 = h0 + c * (5 as u64);
    c = h0 >> (26 as u64);
    h0 = h0 & mask26;
    h1 = h1 + c;

    this.h0 = h0;
    this.h1 = h1;
    this.h2 = h2;
    this.h3 = h3;
    this.h4 = h4;
  }

  processPaddedBytes(data: u8*, len: isize, appendOne: bool): void {
    if (len <= 0 || (data as usize) == 0) return;
    let hibit = (1 as u64) << (24 as u64);
    let offset: isize = 0;
    while (offset + 16 <= len) {
      this.processBlock(
        loadLe32(data, offset),
        loadLe32(data, offset + 4),
        loadLe32(data, offset + 8),
        loadLe32(data, offset + 12),
        hibit
      );
      offset += 16;
    }
    let rem = len - offset;
    if (rem > 0) {
      let w0: u32 = 0 as u32;
      let w1: u32 = 0 as u32;
      let w2: u32 = 0 as u32;
      let w3: u32 = 0 as u32;
      for (let i: isize = 0; i < rem; i += 1) {
        let bv: u32 = 0 as u32;
        unsafe {
          bv = data[offset + i] as u32;
        }
        let wordIdx = i >> 2;
        let shift = ((i & 3) * 8) as u32;
        if (wordIdx == 0) w0 = w0 | (bv << shift);
        else if (wordIdx == 1) w1 = w1 | (bv << shift);
        else if (wordIdx == 2) w2 = w2 | (bv << shift);
        else w3 = w3 | (bv << shift);
      }
      if (appendOne) {
        let wordIdx = rem >> 2;
        let shift = ((rem & 3) * 8) as u32;
        let oneBit = (1 as u32) << shift;
        if (wordIdx == 0) w0 = w0 | oneBit;
        else if (wordIdx == 1) w1 = w1 | oneBit;
        else if (wordIdx == 2) w2 = w2 | oneBit;
        else w3 = w3 | oneBit;
        this.processBlock(w0, w1, w2, w3, 0 as u64);
      } else {
        this.processBlock(w0, w1, w2, w3, hibit);
      }
    }
  }

  // Finalizes h mod (2^130 - 5), adds s mod 2^128, and writes the 16-byte tag.
  finish(tagOut16: u8*): void {
    let mask26 = 0x3ffffff as u64;
    let h0 = this.h0;
    let h1 = this.h1;
    let h2 = this.h2;
    let h3 = this.h3;
    let h4 = this.h4;

    let c = h1 >> (26 as u64); h1 = h1 & mask26;
    h2 = h2 + c; c = h2 >> (26 as u64); h2 = h2 & mask26;
    h3 = h3 + c; c = h3 >> (26 as u64); h3 = h3 & mask26;
    h4 = h4 + c; c = h4 >> (26 as u64); h4 = h4 & mask26;
    h0 = h0 + c * (5 as u64); c = h0 >> (26 as u64); h0 = h0 & mask26;
    h1 = h1 + c;

    let g0 = h0 + (5 as u64); c = g0 >> (26 as u64); g0 = g0 & mask26;
    let g1 = h1 + c; c = g1 >> (26 as u64); g1 = g1 & mask26;
    let g2 = h2 + c; c = g2 >> (26 as u64); g2 = g2 & mask26;
    let g3 = h3 + c; c = g3 >> (26 as u64); g3 = g3 & mask26;
    let g4 = h4 + c - ((1 as u64) << (26 as u64));

    let mask = (g4 >> (63 as u64)) - (1 as u64);
    let nmask = ~mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);

    let mask32 = 0xffffffff as u64;
    let f0 = (h0 | (h1 << (26 as u64))) & mask32;
    let f1 = ((h1 >> (6 as u64)) | (h2 << (20 as u64))) & mask32;
    let f2 = ((h2 >> (12 as u64)) | (h3 << (14 as u64))) & mask32;
    let f3 = ((h3 >> (18 as u64)) | (h4 << (8 as u64))) & mask32;

    let t = f0 + (this.pad0 as u64);
    storeLe32(tagOut16, 0, (t & mask32) as u32);
    t = f1 + (this.pad1 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 4, (t & mask32) as u32);
    t = f2 + (this.pad2 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 8, (t & mask32) as u32);
    t = f3 + (this.pad3 as u64) + (t >> (32 as u64));
    storeLe32(tagOut16, 12, (t & mask32) as u32);
  }

  finishEquals(expectedTag16: u8*): bool {
    let mask26 = 0x3ffffff as u64;
    let h0 = this.h0;
    let h1 = this.h1;
    let h2 = this.h2;
    let h3 = this.h3;
    let h4 = this.h4;

    let c = h1 >> (26 as u64); h1 = h1 & mask26;
    h2 = h2 + c; c = h2 >> (26 as u64); h2 = h2 & mask26;
    h3 = h3 + c; c = h3 >> (26 as u64); h3 = h3 & mask26;
    h4 = h4 + c; c = h4 >> (26 as u64); h4 = h4 & mask26;
    h0 = h0 + c * (5 as u64); c = h0 >> (26 as u64); h0 = h0 & mask26;
    h1 = h1 + c;

    let g0 = h0 + (5 as u64); c = g0 >> (26 as u64); g0 = g0 & mask26;
    let g1 = h1 + c; c = g1 >> (26 as u64); g1 = g1 & mask26;
    let g2 = h2 + c; c = g2 >> (26 as u64); g2 = g2 & mask26;
    let g3 = h3 + c; c = g3 >> (26 as u64); g3 = g3 & mask26;
    let g4 = h4 + c - ((1 as u64) << (26 as u64));

    let mask = (g4 >> (63 as u64)) - (1 as u64);
    let nmask = ~mask;
    h0 = (h0 & nmask) | (g0 & mask);
    h1 = (h1 & nmask) | (g1 & mask);
    h2 = (h2 & nmask) | (g2 & mask);
    h3 = (h3 & nmask) | (g3 & mask);
    h4 = (h4 & nmask) | (g4 & mask);

    let mask32 = 0xffffffff as u64;
    let f0 = (h0 | (h1 << (26 as u64))) & mask32;
    let f1 = ((h1 >> (6 as u64)) | (h2 << (20 as u64))) & mask32;
    let f2 = ((h2 >> (12 as u64)) | (h3 << (14 as u64))) & mask32;
    let f3 = ((h3 >> (18 as u64)) | (h4 << (8 as u64))) & mask32;

    let t = f0 + (this.pad0 as u64);
    let o0 = (t & mask32) as u32;
    t = f1 + (this.pad1 as u64) + (t >> (32 as u64));
    let o1 = (t & mask32) as u32;
    t = f2 + (this.pad2 as u64) + (t >> (32 as u64));
    let o2 = (t & mask32) as u32;
    t = f3 + (this.pad3 as u64) + (t >> (32 as u64));
    let o3 = (t & mask32) as u32;

    let diff = (o0 ^ loadLe32(expectedTag16, 0))
      | (o1 ^ loadLe32(expectedTag16, 4))
      | (o2 ^ loadLe32(expectedTag16, 8))
      | (o3 ^ loadLe32(expectedTag16, 12));
    return diff == (0 as u32);
  }
}

// RFC 8439 §2.5: Computes the 16-byte Poly1305 authentication tag.
export function poly1305Mac(key32: u8*, msg: u8*, msgLen: isize, tagOut16: u8*): void {
  if ((key32 as usize) == 0 || (tagOut16 as usize) == 0) return;
  let st = Poly1305.fromKey(key32);
  st.processPaddedBytes(msg, msgLen, true);
  st.finish(tagOut16);
}
