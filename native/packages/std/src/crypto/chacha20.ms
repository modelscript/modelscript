// SPDX-License-Identifier: AGPL-3.0-or-later
// ChaCha20 stream cipher (RFC 8439 §2.3–2.4) — 100% @effects(no_alloc) (`@modelscript/std/crypto/chacha20`).

export function rotl32(x: u32, n: u32): u32 {
  return (x << n) | (x >> ((32 as u32) - n));
}

export function loadLe32(p: u8*, offset: isize): u32 {
  unsafe {
    return (p[offset] as u32)
      | ((p[offset + 1] as u32) << (8 as u32))
      | ((p[offset + 2] as u32) << (16 as u32))
      | ((p[offset + 3] as u32) << (24 as u32));
  }
}

export function storeLe32(p: u8*, offset: isize, v: u32): void {
  unsafe {
    p[offset] = (v & (0xff as u32)) as u8;
    p[offset + 1] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
    p[offset + 2] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
    p[offset + 3] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
  }
}

function xorWordBytes(input: u8*, output: u8*, offset: isize, limit: isize, word: u32): void {
  unsafe {
    if (offset < limit) output[offset] = input[offset] ^ ((word & (0xff as u32)) as u8);
    if (offset + 1 < limit) output[offset + 1] = input[offset + 1] ^ (((word >> (8 as u32)) & (0xff as u32)) as u8);
    if (offset + 2 < limit) output[offset + 2] = input[offset + 2] ^ (((word >> (16 as u32)) & (0xff as u32)) as u8);
    if (offset + 3 < limit) output[offset + 3] = input[offset + 3] ^ (((word >> (24 as u32)) & (0xff as u32)) as u8);
  }
}

// RFC 8439 §2.3: Computes a single 64-byte ChaCha20 keystream block.
export function chacha20Block(key: u8*, counter: u32, nonce: u8*, out64: u8*): void {
  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key, 0);
  let s5 = loadLe32(key, 4);
  let s6 = loadLe32(key, 8);
  let s7 = loadLe32(key, 12);
  let s8 = loadLe32(key, 16);
  let s9 = loadLe32(key, 20);
  let s10 = loadLe32(key, 24);
  let s11 = loadLe32(key, 28);
  let s12 = counter;
  let s13 = loadLe32(nonce, 0);
  let s14 = loadLe32(nonce, 4);
  let s15 = loadLe32(nonce, 8);

  let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
  let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
  let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
  let x12 = s12; let x13 = s13; let x14 = s14; let x15 = s15;

  for (let i = 0; i < 10; i += 1) {
    // Column rounds
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 16 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 12 as u32);
    x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 8 as u32);
    x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 7 as u32);

    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 16 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 12 as u32);
    x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 8 as u32);
    x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 7 as u32);

    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 16 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 12 as u32);
    x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 8 as u32);
    x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 7 as u32);

    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 16 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 12 as u32);
    x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 8 as u32);
    x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 7 as u32);

    // Diagonal rounds
    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 16 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 12 as u32);
    x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 8 as u32);
    x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 7 as u32);

    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 16 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 12 as u32);
    x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 8 as u32);
    x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 7 as u32);

    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 16 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 12 as u32);
    x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 8 as u32);
    x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 7 as u32);

    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 16 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 12 as u32);
    x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 8 as u32);
    x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 7 as u32);
  }

  storeLe32(out64, 0, x0 + s0);
  storeLe32(out64, 4, x1 + s1);
  storeLe32(out64, 8, x2 + s2);
  storeLe32(out64, 12, x3 + s3);
  storeLe32(out64, 16, x4 + s4);
  storeLe32(out64, 20, x5 + s5);
  storeLe32(out64, 24, x6 + s6);
  storeLe32(out64, 28, x7 + s7);
  storeLe32(out64, 32, x8 + s8);
  storeLe32(out64, 36, x9 + s9);
  storeLe32(out64, 40, x10 + s10);
  storeLe32(out64, 44, x11 + s11);
  storeLe32(out64, 48, x12 + s12);
  storeLe32(out64, 52, x13 + s13);
  storeLe32(out64, 56, x14 + s14);
  storeLe32(out64, 60, x15 + s15);
}

// RFC 8439 §2.4: ChaCha20 XOR stream cipher. Safe in-place when `output == input`.
export function chacha20Xor(
  key: u8*,
  counter: u32,
  nonce: u8*,
  input: u8*,
  output: u8*,
  len: isize
): void {
  if (len <= 0 || (input as usize) == 0 || (output as usize) == 0) return;

  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key, 0);
  let s5 = loadLe32(key, 4);
  let s6 = loadLe32(key, 8);
  let s7 = loadLe32(key, 12);
  let s8 = loadLe32(key, 16);
  let s9 = loadLe32(key, 20);
  let s10 = loadLe32(key, 24);
  let s11 = loadLe32(key, 28);
  let blkCounter = counter;
  let s13 = loadLe32(nonce, 0);
  let s14 = loadLe32(nonce, 4);
  let s15 = loadLe32(nonce, 8);

  let offset: isize = 0;
  while (offset < len) {
    let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
    let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
    let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
    let x12 = blkCounter; let x13 = s13; let x14 = s14; let x15 = s15;

    for (let i = 0; i < 10; i += 1) {
      x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 16 as u32);
      x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 12 as u32);
      x0 = x0 + x4; x12 = rotl32(x12 ^ x0, 8 as u32);
      x8 = x8 + x12; x4 = rotl32(x4 ^ x8, 7 as u32);

      x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 16 as u32);
      x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 12 as u32);
      x1 = x1 + x5; x13 = rotl32(x13 ^ x1, 8 as u32);
      x9 = x9 + x13; x5 = rotl32(x5 ^ x9, 7 as u32);

      x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 16 as u32);
      x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 12 as u32);
      x2 = x2 + x6; x14 = rotl32(x14 ^ x2, 8 as u32);
      x10 = x10 + x14; x6 = rotl32(x6 ^ x10, 7 as u32);

      x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 16 as u32);
      x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 12 as u32);
      x3 = x3 + x7; x15 = rotl32(x15 ^ x3, 8 as u32);
      x11 = x11 + x15; x7 = rotl32(x7 ^ x11, 7 as u32);

      x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 16 as u32);
      x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 12 as u32);
      x0 = x0 + x5; x15 = rotl32(x15 ^ x0, 8 as u32);
      x10 = x10 + x15; x5 = rotl32(x5 ^ x10, 7 as u32);

      x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 16 as u32);
      x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 12 as u32);
      x1 = x1 + x6; x12 = rotl32(x12 ^ x1, 8 as u32);
      x11 = x11 + x12; x6 = rotl32(x6 ^ x11, 7 as u32);

      x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 16 as u32);
      x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 12 as u32);
      x2 = x2 + x7; x13 = rotl32(x13 ^ x2, 8 as u32);
      x8 = x8 + x13; x7 = rotl32(x7 ^ x8, 7 as u32);

      x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 16 as u32);
      x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 12 as u32);
      x3 = x3 + x4; x14 = rotl32(x14 ^ x3, 8 as u32);
      x9 = x9 + x14; x4 = rotl32(x4 ^ x9, 7 as u32);
    }

    xorWordBytes(input, output, offset, len, x0 + s0);
    xorWordBytes(input, output, offset + 4, len, x1 + s1);
    xorWordBytes(input, output, offset + 8, len, x2 + s2);
    xorWordBytes(input, output, offset + 12, len, x3 + s3);
    xorWordBytes(input, output, offset + 16, len, x4 + s4);
    xorWordBytes(input, output, offset + 20, len, x5 + s5);
    xorWordBytes(input, output, offset + 24, len, x6 + s6);
    xorWordBytes(input, output, offset + 28, len, x7 + s7);
    xorWordBytes(input, output, offset + 32, len, x8 + s8);
    xorWordBytes(input, output, offset + 36, len, x9 + s9);
    xorWordBytes(input, output, offset + 40, len, x10 + s10);
    xorWordBytes(input, output, offset + 44, len, x11 + s11);
    xorWordBytes(input, output, offset + 48, len, x12 + blkCounter);
    xorWordBytes(input, output, offset + 52, len, x13 + s13);
    xorWordBytes(input, output, offset + 56, len, x14 + s14);
    xorWordBytes(input, output, offset + 60, len, x15 + s15);

    offset += 64;
    blkCounter = blkCounter + (1 as u32);
  }
}
