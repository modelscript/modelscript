// SPDX-License-Identifier: AGPL-3.0-or-later
// NIST FIPS 202 SHA3-256 & SHA3-512 (Keccak-f[1600] sponge with domain separator 0x06)
// (`@modelscript/std/crypto/sha3`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { bytesToLowerHex } from "./sha256";

export const SHA3_256_RATE: isize = 136;
export const SHA3_256_DIGEST_SIZE: isize = 32;
export const SHA3_512_RATE: isize = 72;
export const SHA3_512_DIGEST_SIZE: isize = 64;

function rotl64(x: u64, n: u64): u64 {
  return (x << n) | (x >> ((64 as u64) - n));
}

function loadLe64(p: u8*, off: isize): u64 {
  unsafe {
    return (p[off] as u64)
      | ((p[off + 1] as u64) << (8 as u64))
      | ((p[off + 2] as u64) << (16 as u64))
      | ((p[off + 3] as u64) << (24 as u64))
      | ((p[off + 4] as u64) << (32 as u64))
      | ((p[off + 5] as u64) << (40 as u64))
      | ((p[off + 6] as u64) << (48 as u64))
      | ((p[off + 7] as u64) << (56 as u64));
  }
}

function storeLe64(p: u8*, off: isize, v: u64): void {
  unsafe {
    p[off] = (v & (0xff as u64)) as u8;
    p[off + 1] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[off + 2] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[off + 3] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[off + 4] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[off + 5] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[off + 6] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[off + 7] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
  }
}

function keccakRC(round: i32): u64 {
  switch (round) {
    case 0: return 0x0000000000000001 as u64;
    case 1: return 0x0000000000008082 as u64;
    case 2: return 0x800000000000808a as u64;
    case 3: return 0x8000000080008000 as u64;
    case 4: return 0x000000000000808b as u64;
    case 5: return 0x0000000080000001 as u64;
    case 6: return 0x8000000080008081 as u64;
    case 7: return 0x8000000000008009 as u64;
    case 8: return 0x000000000000008a as u64;
    case 9: return 0x0000000000000088 as u64;
    case 10: return 0x0000000080008009 as u64;
    case 11: return 0x000000008000000a as u64;
    case 12: return 0x000000008000808b as u64;
    case 13: return 0x800000000000008b as u64;
    case 14: return 0x8000000000008089 as u64;
    case 15: return 0x8000000000008003 as u64;
    case 16: return 0x8000000000008002 as u64;
    case 17: return 0x8000000000000080 as u64;
    case 18: return 0x000000000000800a as u64;
    case 19: return 0x800000008000000a as u64;
    case 20: return 0x8000000080008081 as u64;
    case 21: return 0x8000000000008080 as u64;
    case 22: return 0x0000000080000001 as u64;
    default: return 0x8000000080008008 as u64;
  }
}

function keccakRot(i: i32): u64 {
  switch (i) {
    case 0: return 1 as u64;
    case 1: return 3 as u64;
    case 2: return 6 as u64;
    case 3: return 10 as u64;
    case 4: return 15 as u64;
    case 5: return 21 as u64;
    case 6: return 28 as u64;
    case 7: return 36 as u64;
    case 8: return 45 as u64;
    case 9: return 55 as u64;
    case 10: return 2 as u64;
    case 11: return 14 as u64;
    case 12: return 27 as u64;
    case 13: return 41 as u64;
    case 14: return 56 as u64;
    case 15: return 8 as u64;
    case 16: return 25 as u64;
    case 17: return 43 as u64;
    case 18: return 62 as u64;
    case 19: return 18 as u64;
    case 20: return 39 as u64;
    case 21: return 61 as u64;
    case 22: return 20 as u64;
    default: return 44 as u64;
  }
}

function keccakPiLane(i: i32): i32 {
  switch (i) {
    case 0: return 10;
    case 1: return 7;
    case 2: return 11;
    case 3: return 17;
    case 4: return 18;
    case 5: return 3;
    case 6: return 5;
    case 7: return 16;
    case 8: return 8;
    case 9: return 21;
    case 10: return 24;
    case 11: return 4;
    case 12: return 15;
    case 13: return 23;
    case 14: return 19;
    case 15: return 13;
    case 16: return 12;
    case 17: return 2;
    case 18: return 20;
    case 19: return 14;
    case 20: return 22;
    case 21: return 9;
    case 22: return 6;
    default: return 1;
  }
}

function keccakF1600(st: u64*, bc: u64*): void {
  unsafe {
    for (let round: i32 = 0; round < 24; round += 1) {
      // Theta
      for (let i: i32 = 0; i < 5; i += 1) {
        bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
      }
      for (let i: i32 = 0; i < 5; i += 1) {
        let t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1 as u64);
        for (let j: i32 = 0; j < 25; j += 5) {
          st[j + i] = st[j + i] ^ t;
        }
      }

      // Rho and Pi
      let t = st[1];
      for (let i: i32 = 0; i < 24; i += 1) {
        let j = keccakPiLane(i);
        bc[0] = st[j];
        st[j] = rotl64(t, keccakRot(i));
        t = bc[0];
      }

      // Chi
      for (let j: i32 = 0; j < 25; j += 5) {
        for (let i: i32 = 0; i < 5; i += 1) {
          bc[i] = st[j + i];
        }
        for (let i: i32 = 0; i < 5; i += 1) {
          st[j + i] = st[j + i] ^ ((~bc[(i + 1) % 5]) & bc[(i + 2) % 5]);
        }
      }

      // Iota
      st[0] = st[0] ^ keccakRC(round);
    }
  }
}

function absorbBlock(st: u64*, block: u8*, rate: isize, bc: u64*): void {
  let lanes = rate / 8;
  unsafe {
    for (let i: isize = 0; i < lanes; i += 1) {
      st[i] = st[i] ^ loadLe64(block, i * 8);
    }
  }
  keccakF1600(st, bc);
}

// Streaming SHA3-256 (FIPS 202, rate = 136 bytes, digest = 32 bytes).
export class Sha3_256 {
  private st: u64*;
  private bc: u64*;
  private buf: u8*;
  private bufLen: isize;

  constructor() {
    unsafe {
      this.st = alloc(25 * 8) as u64*;
      this.bc = alloc(5 * 8) as u64*;
      this.buf = alloc(SHA3_256_RATE as usize) as u8*;
    }
    this.bufLen = 0;
    this.reset();
  }

  reset(): void {
    zeroBytes(this.st as usize, 25 * 8);
    zeroBytes(this.buf as usize, SHA3_256_RATE as usize);
    this.bufLen = 0;
  }

  update(data: u8*, len: isize): void {
    if (len <= 0 || (data as usize) == 0) return;
    let off: isize = 0;
    if (this.bufLen > 0) {
      let space = SHA3_256_RATE - this.bufLen;
      let take = len if len < space else space;
      copyBytes((this.buf as usize) + (this.bufLen as usize), data as usize, take as usize);
      this.bufLen += take;
      off += take;
      if (this.bufLen == SHA3_256_RATE) {
        absorbBlock(this.st, this.buf, SHA3_256_RATE, this.bc);
        this.bufLen = 0;
      }
    }
    while (off + SHA3_256_RATE <= len) {
      unsafe {
        absorbBlock(this.st, ((data as usize) + (off as usize)) as u8*, SHA3_256_RATE, this.bc);
      }
      off += SHA3_256_RATE;
    }
    let rem = len - off;
    if (rem > 0) {
      copyBytes(this.buf as usize, (data as usize) + (off as usize), rem as usize);
      this.bufLen = rem;
    }
  }

  updateView(sv: String): void {
    this.update(sv.data, sv.len);
  }

  // Idempotent finish: writes the 32-byte digest into `out32` without mutating state.
  finish(out32: u8*): void {
    if ((out32 as usize) == 0) return;
    let saved: u64* = 0 as u64*;
    let pad: u8* = 0 as u8*;
    unsafe {
      saved = alloc(25 * 8) as u64*;
      pad = alloc(SHA3_256_RATE as usize) as u8*;
    }
    copyBytes(saved as usize, this.st as usize, 25 * 8);
    zeroBytes(pad as usize, SHA3_256_RATE as usize);
    if (this.bufLen > 0) {
      copyBytes(pad as usize, this.buf as usize, this.bufLen as usize);
    }
    unsafe {
      pad[this.bufLen] = pad[this.bufLen] ^ 0x06u8;
      pad[SHA3_256_RATE - 1] = pad[SHA3_256_RATE - 1] ^ 0x80u8;
    }
    absorbBlock(saved, pad, SHA3_256_RATE, this.bc);
    unsafe {
      for (let i: isize = 0; i < 4; i += 1) {
        storeLe64(out32, i * 8, saved[i]);
      }
    }
  }
}

export function sha3_256(data: u8*, len: isize, out32: u8*): void {
  let h = new Sha3_256();
  h.update(data, len);
  h.finish(out32);
}

export function sha3_256Hex(sv: String): String {
  let d: u8* = 0 as u8*;
  unsafe {
    d = alloc(SHA3_256_DIGEST_SIZE as usize) as u8*;
  }
  sha3_256(sv.data, sv.len, d);
  return bytesToLowerHex(d, SHA3_256_DIGEST_SIZE);
}

// Streaming SHA3-512 (FIPS 202, rate = 72 bytes, digest = 64 bytes).
export class Sha3_512 {
  private st: u64*;
  private bc: u64*;
  private buf: u8*;
  private bufLen: isize;

  constructor() {
    unsafe {
      this.st = alloc(25 * 8) as u64*;
      this.bc = alloc(5 * 8) as u64*;
      this.buf = alloc(SHA3_512_RATE as usize) as u8*;
    }
    this.bufLen = 0;
    this.reset();
  }

  reset(): void {
    zeroBytes(this.st as usize, 25 * 8);
    zeroBytes(this.buf as usize, SHA3_512_RATE as usize);
    this.bufLen = 0;
  }

  update(data: u8*, len: isize): void {
    if (len <= 0 || (data as usize) == 0) return;
    let off: isize = 0;
    if (this.bufLen > 0) {
      let space = SHA3_512_RATE - this.bufLen;
      let take = len if len < space else space;
      copyBytes((this.buf as usize) + (this.bufLen as usize), data as usize, take as usize);
      this.bufLen += take;
      off += take;
      if (this.bufLen == SHA3_512_RATE) {
        absorbBlock(this.st, this.buf, SHA3_512_RATE, this.bc);
        this.bufLen = 0;
      }
    }
    while (off + SHA3_512_RATE <= len) {
      unsafe {
        absorbBlock(this.st, ((data as usize) + (off as usize)) as u8*, SHA3_512_RATE, this.bc);
      }
      off += SHA3_512_RATE;
    }
    let rem = len - off;
    if (rem > 0) {
      copyBytes(this.buf as usize, (data as usize) + (off as usize), rem as usize);
      this.bufLen = rem;
    }
  }

  updateView(sv: String): void {
    this.update(sv.data, sv.len);
  }

  // Idempotent finish: writes the 64-byte digest into `out64` without mutating state.
  finish(out64: u8*): void {
    if ((out64 as usize) == 0) return;
    let saved: u64* = 0 as u64*;
    let pad: u8* = 0 as u8*;
    unsafe {
      saved = alloc(25 * 8) as u64*;
      pad = alloc(SHA3_512_RATE as usize) as u8*;
    }
    copyBytes(saved as usize, this.st as usize, 25 * 8);
    zeroBytes(pad as usize, SHA3_512_RATE as usize);
    if (this.bufLen > 0) {
      copyBytes(pad as usize, this.buf as usize, this.bufLen as usize);
    }
    unsafe {
      pad[this.bufLen] = pad[this.bufLen] ^ 0x06u8;
      pad[SHA3_512_RATE - 1] = pad[SHA3_512_RATE - 1] ^ 0x80u8;
    }
    absorbBlock(saved, pad, SHA3_512_RATE, this.bc);
    unsafe {
      for (let i: isize = 0; i < 8; i += 1) {
        storeLe64(out64, i * 8, saved[i]);
      }
    }
  }
}

export function sha3_512(data: u8*, len: isize, out64: u8*): void {
  let h = new Sha3_512();
  h.update(data, len);
  h.finish(out64);
}

export function sha3_512Hex(sv: String): String {
  let d: u8* = 0 as u8*;
  unsafe {
    d = alloc(SHA3_512_DIGEST_SIZE as usize) as u8*;
  }
  sha3_512(sv.data, sv.len, d);
  return bytesToLowerHex(d, SHA3_512_DIGEST_SIZE);
}
