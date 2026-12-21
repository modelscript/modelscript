// SPDX-License-Identifier: AGPL-3.0-or-later
// Hashing: the `Hasher` interface, a streaming FNV-1a implementation, and one-shot helpers.

const FNV_OFFSET_BASIS: u64 = 14695981039346656037 as u64;
const FNV_PRIME: u64 = 1099511628211 as u64;

function hashByteAt(data: u8*, idx: usize): u8 {
  unsafe {
    return data[idx];
  }
}

export interface Hasher {
  write(data: u8*, len: usize): void;
  finish(): u64;
}

export class FnvHasher implements Hasher {
  state: u64;

  new(): FnvHasher {
    this.state = FNV_OFFSET_BASIS;
  }

  // Feeds more bytes into the running hash.
  write(data: u8*, len: usize): void {
    let h = this.state;
    for (let i: usize = 0; i < len; i += 1) {
      h = h ^ (hashByteAt(data, i) as u64);
      h = h * FNV_PRIME;
    }
    this.state = h;
  }

  // Feeds a fat byte slice into the running hash.
  writeSlice(bytes: u8[]): void {
    this.write(bytes.data, bytes.len as usize);
  }

  finish(): u64 {
    return this.state;
  }

  reset(): void {
    this.state = FNV_OFFSET_BASIS;
  }

  // One-shot hash of a byte range, independent of the running state.
  hashBytes(data: u8*, len: usize): u64 {
    return hashBytes(data, len);
  }

  // One-shot hash of a fat byte slice, independent of the running state.
  hashSlice(bytes: u8[]): u64 {
    return hashSlice(bytes);
  }
}

export function hashBytes(data: u8*, len: usize): u64 {
  let h = FNV_OFFSET_BASIS;
  for (let i: usize = 0; i < len; i += 1) {
    h = h ^ (hashByteAt(data, i) as u64);
    h = h * FNV_PRIME;
  }
  return h;
}

export function hashSlice(bytes: u8[]): u64 {
  return hashBytes(bytes.data, bytes.len as usize);
}

export function hashInteger(value: i64): u64 {
  let h = FNV_OFFSET_BASIS;
  let v = value as u64;
  for (let i = 0; i < 8; i += 1) {
    h = h ^ (v & (255 as u64));
    h = h * FNV_PRIME;
    v = v >> (8 as u64);
  }
  return h;
}

export extend i64 {
  hash(): u64 { return hashInteger(this); }
  equals(other: i64): bool { return this == other; }
}

export extend i32 {
  hash(): u64 { return hashInteger(this as i64); }
  equals(other: i32): bool { return this == other; }
}

export extend u64 {
  hash(): u64 { return hashInteger(this as i64); }
  equals(other: u64): bool { return this == other; }
}

export extend usize {
  hash(): u64 { return hashInteger(this as i64); }
  equals(other: usize): bool { return this == other; }
}

// ─── SipHash-2-4 (Aumasson-Bernstein, HashDoS-resistant keyed PRF) ──────────

const SIP_INIT0: u64 = 0x736f6d6570736575 as u64;
const SIP_INIT1: u64 = 0x646f72616e646f6d as u64;
const SIP_INIT2: u64 = 0x6c7967656e657261 as u64;
const SIP_INIT3: u64 = 0x7465646279746573 as u64;

function rotl64(x: u64, b: u64): u64 {
  return (x << b) | (x >> ((64 as u64) - b));
}

function loadLe64(p: u8*, off: usize): u64 {
  unsafe {
    return (p[off] as u64) |
      ((p[off + 1] as u64) << (8 as u64)) |
      ((p[off + 2] as u64) << (16 as u64)) |
      ((p[off + 3] as u64) << (24 as u64)) |
      ((p[off + 4] as u64) << (32 as u64)) |
      ((p[off + 5] as u64) << (40 as u64)) |
      ((p[off + 6] as u64) << (48 as u64)) |
      ((p[off + 7] as u64) << (56 as u64));
  }
}

export function sipHash24(k0: u64, k1: u64, data: u8*, len: usize): u64 {
  let v0 = k0 ^ SIP_INIT0;
  let v1 = k1 ^ SIP_INIT1;
  let v2 = k0 ^ SIP_INIT2;
  let v3 = k1 ^ SIP_INIT3;

  let blocks = len >> 3;
  let i: usize = 0;
  while (i < blocks) {
    let m = loadLe64(data, i << 3);
    v3 = v3 ^ m;
    for (let r = 0; r < 2; r += 1) {
      v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
      v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
      v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
      v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
    }
    v0 = v0 ^ m;
    i += 1;
  }

  let remOff = blocks << 3;
  let left = len & (7 as usize);
  let b = (len as u64) << (56 as u64);
  if (left >= 7) b = b | ((hashByteAt(data, remOff + 6) as u64) << (48 as u64));
  if (left >= 6) b = b | ((hashByteAt(data, remOff + 5) as u64) << (40 as u64));
  if (left >= 5) b = b | ((hashByteAt(data, remOff + 4) as u64) << (32 as u64));
  if (left >= 4) b = b | ((hashByteAt(data, remOff + 3) as u64) << (24 as u64));
  if (left >= 3) b = b | ((hashByteAt(data, remOff + 2) as u64) << (16 as u64));
  if (left >= 2) b = b | ((hashByteAt(data, remOff + 1) as u64) << (8 as u64));
  if (left >= 1) b = b | (hashByteAt(data, remOff) as u64);

  v3 = v3 ^ b;
  for (let r = 0; r < 2; r += 1) {
    v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
    v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
    v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
    v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
  }
  v0 = v0 ^ b;
  v2 = v2 ^ (0xff as u64);
  for (let r = 0; r < 4; r += 1) {
    v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
    v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
    v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
    v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
  }
  return v0 ^ v1 ^ v2 ^ v3;
}

export function sipHash24Slice(k0: u64, k1: u64, bytes: u8[]): u64 {
  return sipHash24(k0, k1, bytes.data, bytes.len as usize);
}

export class SipHasher implements Hasher {
  private v0: u64;
  private v1: u64;
  private v2: u64;
  private v3: u64;
  private buf: u64;
  private bufLen: usize;
  private totalLen: usize;

  constructor(k0: u64, k1: u64) {
    this.v0 = k0 ^ SIP_INIT0;
    this.v1 = k1 ^ SIP_INIT1;
    this.v2 = k0 ^ SIP_INIT2;
    this.v3 = k1 ^ SIP_INIT3;
    this.buf = 0 as u64;
    this.bufLen = 0;
    this.totalLen = 0;
  }

  private compress(m: u64): void {
    let v0 = this.v0;
    let v1 = this.v1;
    let v2 = this.v2;
    let v3 = this.v3 ^ m;
    for (let r = 0; r < 2; r += 1) {
      v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
      v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
      v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
      v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
    }
    this.v0 = v0 ^ m;
    this.v1 = v1;
    this.v2 = v2;
    this.v3 = v3;
  }

  write(data: u8*, len: usize): void {
    for (let i: usize = 0; i < len; i += 1) {
      let sh = (this.bufLen as u64) << (3 as u64);
      this.buf = this.buf | ((hashByteAt(data, i) as u64) << sh);
      this.bufLen += 1;
      this.totalLen += 1;
      if (this.bufLen == 8) {
        this.compress(this.buf);
        this.buf = 0 as u64;
        this.bufLen = 0;
      }
    }
  }

  writeSlice(bytes: u8[]): void {
    this.write(bytes.data, bytes.len as usize);
  }

  finish(): u64 {
    let b = ((this.totalLen as u64) << (56 as u64)) | this.buf;
    let v0 = this.v0;
    let v1 = this.v1;
    let v2 = this.v2;
    let v3 = this.v3 ^ b;
    for (let r = 0; r < 2; r += 1) {
      v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
      v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
      v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
      v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
    }
    v0 = v0 ^ b;
    v2 = v2 ^ (0xff as u64);
    for (let r = 0; r < 4; r += 1) {
      v0 = v0 + v1; v1 = rotl64(v1, 13 as u64); v1 = v1 ^ v0; v0 = rotl64(v0, 32 as u64);
      v2 = v2 + v3; v3 = rotl64(v3, 16 as u64); v3 = v3 ^ v2;
      v0 = v0 + v3; v3 = rotl64(v3, 21 as u64); v3 = v3 ^ v0;
      v2 = v2 + v1; v1 = rotl64(v1, 17 as u64); v1 = v1 ^ v2; v2 = rotl64(v2, 32 as u64);
    }
    return v0 ^ v1 ^ v2 ^ v3;
  }
}
