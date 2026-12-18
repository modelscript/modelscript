// SPDX-License-Identifier: AGPL-3.0-or-later
// Hashing: the `Hasher` interface, a streaming FNV-1a implementation, and one-shot helpers.

const FNV_OFFSET_BASIS: u64 = 14695981039346656037 as u64;
const FNV_PRIME: u64 = 1099511628211 as u64;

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
      h = h ^ (data[i] as u64);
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
    h = h ^ (data[i] as u64);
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
