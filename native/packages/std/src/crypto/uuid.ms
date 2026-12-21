// SPDX-License-Identifier: AGPL-3.0-or-later
// UUID value type (RFC 9562 v4 random & v7 Unix-timestamp-ordered) (`@modelscript/std/crypto/uuid`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function hexNibble(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c - 48u8) as i32;
  if (c >= 97u8 && c <= 102u8) return (c - 87u8) as i32;
  if (c >= 65u8 && c <= 70u8) return (c - 55u8) as i32;
  return -1;
}

function byteAt(p: u8*, offset: isize): u8 {
  unsafe {
    return p[offset];
  }
}

function loadBe64(p: u8*, offset: isize): u64 {
  unsafe {
    return ((p[offset] as u64) << (56 as u64))
      | ((p[offset + 1] as u64) << (48 as u64))
      | ((p[offset + 2] as u64) << (40 as u64))
      | ((p[offset + 3] as u64) << (32 as u64))
      | ((p[offset + 4] as u64) << (24 as u64))
      | ((p[offset + 5] as u64) << (16 as u64))
      | ((p[offset + 6] as u64) << (8 as u64))
      | (p[offset + 7] as u64);
  }
}

function storeBe64(p: u8*, offset: isize, v: u64): void {
  unsafe {
    p[offset] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
    p[offset + 1] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[offset + 2] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[offset + 3] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[offset + 4] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[offset + 5] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[offset + 6] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[offset + 7] = (v & (0xff as u64)) as u8;
  }
}

function writeHexByte(out: ByteBuffer, b: u8): void {
  let digits = "0123456789abcdef" as u8*;
  let v = b as i32;
  unsafe {
    out.writeByte(digits[(v >> 4) & 15] as i32);
    out.writeByte(digits[v & 15] as i32);
  }
}

// 128-bit UUID stored as big-endian `(hi, lo)` words.
export struct Uuid {
  hi: u64;
  lo: u64;

  static nil(): Uuid {
    return Uuid { hi: 0 as u64, lo: 0 as u64 };
  }

  static fromParts(hi: u64, lo: u64): Uuid {
    return Uuid { hi: hi, lo: lo };
  }

  static fromBytes(bytes16: u8*): Uuid {
    return Uuid {
      hi: loadBe64(bytes16, 0),
      lo: loadBe64(bytes16, 8),
    };
  }

  // RFC 9562 §5.4: Builds a version 4 UUID from 16 caller-supplied random bytes.
  static v4FromBytes(bytes16: u8*): Uuid {
    let hi = loadBe64(bytes16, 0);
    let lo = loadBe64(bytes16, 8);
    // Set version = 4 (bits 48..51 of hi from MSB => mask 0x0000_0000_0000_f000)
    hi = (hi & (0xffffffffffff0fff as u64)) | (0x0000000000004000 as u64);
    // Set variant = 10xx (bits 62..63 of lo from LSB => top 2 bits of byte 8)
    lo = (lo & (0x3fffffffffffffff as u64)) | (0x8000000000000000 as u64);
    return Uuid { hi: hi, lo: lo };
  }

  // RFC 9562 §5.4: Generates a random version 4 UUID using OS entropy.
  static v4(): Uuid {
    let buf: u8* = 0 as u8*;
    unsafe {
      buf = alloc(16) as u8*;
    }
    let _rc = fillRandomBytes(buf as usize, 16);
    return Uuid.v4FromBytes(buf);
  }

  // RFC 9562 §5.7: Builds a version 7 UUID from a 48-bit Unix timestamp (ms) and 10 random bytes.
  // `rand10[0..2]` supplies `rand_a` (lower 12 bits used); `rand10[2..10]` supplies `rand_b` (lower 62 bits used).
  static v7FromBytes(unixMs: u64, rand10: u8*): Uuid {
    let randA: u64 = (((byteAt(rand10, 0) as u64) & (0x0f as u64)) << (8 as u64)) | (byteAt(rand10, 1) as u64);
    let hi: u64 = ((unixMs & (0xffffffffffff as u64)) << (16 as u64)) | (0x7000 as u64) | randA;
    let randB: u64 = loadBe64(rand10, 2);
    let lo: u64 = (randB & (0x3fffffffffffffff as u64)) | (0x8000000000000000 as u64);
    return Uuid { hi: hi, lo: lo };
  }

  // RFC 9562 §5.7: Generates a Unix-timestamp-ordered version 7 UUID using OS entropy.
  static v7(unixMs: u64): Uuid {
    let rand10: u8* = 0 as u8*;
    unsafe {
      rand10 = alloc(10) as u8*;
    }
    let _rc = fillRandomBytes(rand10 as usize, 10);
    return Uuid.v7FromBytes(unixMs, rand10);
  }

  // Parses canonical hyphenated UUID string (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`).
  static parse(s: String): Uuid throws Error {
    if (s.len != 36 || (s.data as usize) == 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, s.len as i32, String.fromCString("uuid: invalid length" as usize));
    }
    if (byteAt(s.data, 8) != 45u8 || byteAt(s.data, 13) != 45u8 || byteAt(s.data, 18) != 45u8 || byteAt(s.data, 23) != 45u8) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("uuid: invalid hyphen position" as usize));
    }

    let bytes: u8* = 0 as u8*;
    unsafe {
      bytes = alloc(16) as u8*;
    }
    let pos: isize = 0;
    let outIdx: isize = 0;
    while (outIdx < 16) {
      if (pos == 8 || pos == 13 || pos == 18 || pos == 23) {
        pos += 1;
      }
      let hi = hexNibble(byteAt(s.data, pos));
      let lo = hexNibble(byteAt(s.data, pos + 1));
      if (hi < 0 || lo < 0) {
        throw Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString("uuid: invalid hex digit" as usize));
      }
      unsafe {
        bytes[outIdx] = ((hi << 4) | lo) as u8;
      }
      pos += 2;
      outIdx += 1;
    }
    return Uuid.fromBytes(bytes);
  }

  toBytes(out16: u8*): void {
    storeBe64(out16, 0, this.hi);
    storeBe64(out16, 8, this.lo);
  }

  version(): i32 {
    return ((this.hi >> (12 as u64)) & (0x0f as u64)) as i32;
  }

  variant(): i32 {
    return ((this.lo >> (62 as u64)) & (0x03 as u64)) as i32;
  }

  timestampMs(): u64 {
    return this.hi >> (16 as u64);
  }

  isNil(): bool {
    return (this.hi | this.lo) == (0 as u64);
  }

  equals(other: Uuid): bool {
    return ((this.hi ^ other.hi) | (this.lo ^ other.lo)) == (0 as u64);
  }

  toString(): String {
    let bytes: u8* = 0 as u8*;
    unsafe {
      bytes = alloc(16) as u8*;
    }
    this.toBytes(bytes);
    let out = new ByteBuffer(36);
    for (let i: isize = 0; i < 16; i += 1) {
      if (i == 4 || i == 6 || i == 8 || i == 10) {
        out.writeByte(45); // '-'
      }
      writeHexByte(out, byteAt(bytes, i));
    }
    return out.toView();
  }
}
