// SPDX-License-Identifier: AGPL-3.0-or-later
// ChaCha20-Poly1305 AEAD (RFC 8439 §2.8) — free functions 100% @effects(no_alloc) (`@modelscript/std/crypto/aead`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { chacha20Xor, loadLe32, rotl32 } from "./chacha20";
import { Poly1305 } from "./poly1305";
import { memZeroize } from "./subtle";

// RFC 8439 §2.6: Derives a Poly1305 one-time key using ChaCha20 block counter = 0.
function initPoly1305ForAead(key32: u8*, nonce12: u8*): Poly1305 {
  let s0: u32 = 0x61707865 as u32;
  let s1: u32 = 0x3320646e as u32;
  let s2: u32 = 0x79622d32 as u32;
  let s3: u32 = 0x6b206574 as u32;
  let s4 = loadLe32(key32, 0);
  let s5 = loadLe32(key32, 4);
  let s6 = loadLe32(key32, 8);
  let s7 = loadLe32(key32, 12);
  let s8 = loadLe32(key32, 16);
  let s9 = loadLe32(key32, 20);
  let s10 = loadLe32(key32, 24);
  let s11 = loadLe32(key32, 28);
  let s12: u32 = 0 as u32;
  let s13 = loadLe32(nonce12, 0);
  let s14 = loadLe32(nonce12, 4);
  let s15 = loadLe32(nonce12, 8);

  let x0 = s0; let x1 = s1; let x2 = s2; let x3 = s3;
  let x4 = s4; let x5 = s5; let x6 = s6; let x7 = s7;
  let x8 = s8; let x9 = s9; let x10 = s10; let x11 = s11;
  let x12 = s12; let x13 = s13; let x14 = s14; let x15 = s15;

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

  return Poly1305.fromWords(
    x0 + s0,
    x1 + s1,
    x2 + s2,
    x3 + s3,
    x4 + s4,
    x5 + s5,
    x6 + s6,
    x7 + s7
  );
}

function feedAeadPoly1305(
  st: Poly1305,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  ctLen: isize
): Poly1305 {
  let safeAadLen = aadLen if aadLen > 0 && (aad as usize) != 0 else 0;
  let safeCtLen = ctLen if ctLen > 0 && (ciphertext as usize) != 0 else 0;
  st.processPaddedBytes(aad, safeAadLen, false);
  st.processPaddedBytes(ciphertext, safeCtLen, false);
  let uAad = safeAadLen as u64;
  let uCt = safeCtLen as u64;
  let mask32 = 0xffffffff as u64;
  st.processBlock(
    (uAad & mask32) as u32,
    (uAad >> (32 as u64)) as u32,
    (uCt & mask32) as u32,
    (uCt >> (32 as u64)) as u32,
    (1 as u64) << (24 as u64)
  );
  return st;
}

// RFC 8439 §2.8: ChaCha20-Poly1305 AEAD authenticated encryption.
// Safe in-place when `ciphertextOut == plaintext` (MAC is computed after encryption).
export function chacha20Poly1305Seal(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  plaintext: u8*,
  len: isize,
  ciphertextOut: u8*,
  tagOut16: u8*
): void {
  if ((key32 as usize) == 0 || (nonce12 as usize) == 0 || (tagOut16 as usize) == 0) return;
  chacha20Xor(key32, 1 as u32, nonce12, plaintext, ciphertextOut, len);
  let st = feedAeadPoly1305(initPoly1305ForAead(key32, nonce12), aad, aadLen, ciphertextOut, len);
  st.finish(tagOut16);
}

// RFC 8439 §2.8: ChaCha20-Poly1305 AEAD authenticated decryption.
// Verifies the 16-byte tag in constant time BEFORE decrypting; returns `false` on tamper
// without modifying `plaintextOut`. Safe in-place when `plaintextOut == ciphertext`.
export function chacha20Poly1305Open(
  key32: u8*,
  nonce12: u8*,
  aad: u8*,
  aadLen: isize,
  ciphertext: u8*,
  len: isize,
  tag16: u8*,
  plaintextOut: u8*
): bool {
  if ((key32 as usize) == 0 || (nonce12 as usize) == 0 || (tag16 as usize) == 0) return false;
  let st = feedAeadPoly1305(initPoly1305ForAead(key32, nonce12), aad, aadLen, ciphertext, len);
  if (!st.finishEquals(tag16)) return false;
  chacha20Xor(key32, 1 as u32, nonce12, ciphertext, plaintextOut, len);
  return true;
}

// Stateful ChaCha20-Poly1305 AEAD cipher holding a zeroizable copy of the 256-bit key.
export class ChaCha20Poly1305 {
  private key: u8*;
  private wiped: bool;

  constructor(key32: u8*) {
    unsafe {
      this.key = alloc(32) as u8*;
    }
    if ((key32 as usize) != 0) {
      copyBytes(this.key as usize, key32 as usize, 32);
    }
    this.wiped = false;
  }

  seal(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    plaintext: u8*,
    len: isize,
    ciphertextOut: u8*,
    tagOut16: u8*
  ): void {
    chacha20Poly1305Seal(this.key, nonce12, aad, aadLen, plaintext, len, ciphertextOut, tagOut16);
  }

  open(
    nonce12: u8*,
    aad: u8*,
    aadLen: isize,
    ciphertext: u8*,
    len: isize,
    tag16: u8*,
    plaintextOut: u8*
  ): bool {
    return chacha20Poly1305Open(this.key, nonce12, aad, aadLen, ciphertext, len, tag16, plaintextOut);
  }

  zeroize(): void {
    if (!this.wiped) {
      memZeroize(this.key, 32);
      this.wiped = true;
    }
  }

  close(): void {
    this.zeroize();
  }
}
