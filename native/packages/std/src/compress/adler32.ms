// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 1950 Adler-32 checksum (`@modelscript/std/compress/adler32`).
import { String } from "@modelscript/std/text/string";

const ADLER_MOD: u32 = 65521 as u32;

// Stateful RFC 1950 Adler-32 hasher.
export class Adler32 {
  private a: u32;
  private b: u32;

  constructor() {
    this.a = 1 as u32;
    this.b = 0 as u32;
  }

  reset(): void {
    this.a = 1 as u32;
    this.b = 0 as u32;
  }

  update(data: u8*, len: isize): void {
    if ((data as usize) == 0 || len <= 0) return;
    let a = this.a;
    let b = this.b;
    let pos: isize = 0;
    while (pos < len) {
      let chunkEnd = pos + 5552;
      if (chunkEnd > len) chunkEnd = len;
      while (pos < chunkEnd) {
        unsafe {
          a = a + (data[pos] as u32);
        }
        b = b + a;
        pos += 1;
      }
      a = a % ADLER_MOD;
      b = b % ADLER_MOD;
    }
    this.a = a;
    this.b = b;
  }

  updateView(v: String): void {
    this.update(v.data, v.len);
  }

  finish(): u32 {
    return (this.b << (16 as u32)) | this.a;
  }
}

// RFC 1950 Adler-32 checksum.
export function adler32(data: u8*, len: isize): u32 {
  let h = new Adler32();
  h.update(data, len);
  return h.finish();
}
