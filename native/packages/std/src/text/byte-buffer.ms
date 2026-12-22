// SPDX-License-Identifier: AGPL-3.0-or-later
// Arena-backed growable byte/text buffer (`ByteBuffer`).
//
// Naming: `writeDecimal*` / `writeHex*` append ASCII text; `writeU32` / `writeF32` / `writeF64` append the
// little-endian binary encoding. Lengths and capacities are `isize` (signed) like every container in `coll`/`str`.
import { alloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { growCapacity } from "@modelscript/std/core/num";
import { String } from "@modelscript/std/text/string";

export class ByteBuffer {
  data: u8*;
  len: isize;
  cap: isize;
  pool: i32; // 0 = arena (default), 1 = scratch pool 0, 2 = scratch pool 1

  constructor(cap: isize) {
    let c: isize = cap if cap > 0 else 16;
    this.pool = 0;
    unsafe {
      this.data = alloc(c) as u8*;
    }
    this.len = 0;
    this.cap = c;
  }

  static allocBuf(pool: i32, bytes: isize): u8* {
    unsafe {
      if (pool == 1) return scratchAllocPool(0, bytes as usize) as u8*;
      if (pool == 2) return scratchAllocPool(1, bytes as usize) as u8*;
      return alloc(bytes as usize) as u8*;
    }
  }

  initWithPool(cap: isize, pool: i32): void {
    let c: isize = cap if cap > 0 else 16;
    this.pool = pool;
    this.data = ByteBuffer.allocBuf(pool, c);
    this.len = 0;
    this.cap = c;
  }

  ensure(need: isize): void {
    if (need <= 0) return;
    if (need <= this.cap - this.len) return;
    let total = (this.len as usize) + (need as usize);
    let nc = growCapacity(this.cap as usize, total, 16) as isize;
    let nd = ByteBuffer.allocBuf(this.pool, nc);
    copyBytes(nd as usize, this.data as usize, this.len as usize);
    this.data = nd;
    this.cap = nc;
  }

  clear(): void {
    this.len = 0;
  }

  // Borrowed view of the written bytes (invalidated by later writes that grow the buffer).
  toView(): String {
    return String.new(this.data as usize, this.len);
  }

  writeByte(v: i32): void {
    this.ensure(1);
    unsafe {
      this.data[this.len] = v as u8;
    }
    this.len += 1;
  }

  writeBytes(src: u8*, n: isize): void {
    if (n <= 0) return;
    this.ensure(n);
    copyBytes((this.data as usize) + (this.len as usize), src as usize, n);
    this.len += n;
  }

  // Appends a NUL-terminated C string.
  writeString(s: u8*): void {
    if ((s as usize) == 0) return;
    let i = 0;
    unsafe {
      while (s[i] != 0u8) {
        this.writeByte(s[i] as i32);
        i += 1;
      }
    }
  }

  writeView(view: String): void {
    this.writeBytes(view.data, view.len);
  }

  // Appends the bytes of a `String` without requiring a raw pointer or NUL scan.
  write(s: String): void {
    this.writeView(s);
  }

  writeDecimalU64(v: u64): void {
    let ten = 10 as u64;
    let divisor = 1 as u64;
    while (v / divisor >= ten) divisor = divisor * ten;
    while (divisor > (0 as u64)) {
      this.writeByte(48 + ((v / divisor) % ten) as i32);
      divisor = divisor / ten;
    }
  }

  writeDecimalI64(v: i64): void {
    if (v < (0 as i64)) {
      this.writeByte(45);
      this.writeDecimalU64((0 as u64) - (v as u64));
      return;
    }
    this.writeDecimalU64(v as u64);
  }

  // Decimal text for a signed 32-bit integer (e.g. `-42`).
  writeDecimalI32(v: i32): void {
    this.writeDecimalI64(v as i64);
  }

  // Fixed-point decimal text with `digits` fractional digits; NaN / infinities are spelled out.
  // Finite values >= 2^63 are formatted in scientific notation so they never print as `"inf"`.
  writeDecimalF64(v: f64, digits: i32): void {
    if (v != v) {
      this.writeString("nan" as u8*);
      return;
    }
    let x = v;
    if (x < 0.0) {
      this.writeByte(45);
      x = -x;
    }
    if (x == 1.0 / 0.0) {
      this.writeString("inf" as u8*);
      return;
    }
    let d = digits;
    if (d < 0) d = 0;
    if (d > 15) d = 15;
    if (x >= 9223372036854774784.0) {
      let m = x;
      let exp = 0;
      while (m >= 10.0) {
        m = m / 10.0;
        exp += 1;
      }
      let scale: i64 = 1 as i64;
      let scaleF = 1.0;
      for (let i = 0; i < d; i += 1) {
        scale = scale * (10 as i64);
        scaleF = scaleF * 10.0;
      }
      let whole = m as i64;
      let frac = m - (whole as f64);
      let scaledFrac = ((frac * scaleF) + 0.5) as i64;
      if (scaledFrac >= scale) {
        whole = whole + (1 as i64);
        scaledFrac = scaledFrac - scale;
      }
      if (whole >= (10 as i64)) {
        whole = 1 as i64;
        scaledFrac = 0 as i64;
        exp += 1;
      }
      this.writeDecimalU64(whole as u64);
      if (d > 0) {
        this.writeByte(46);
        let place = scale / (10 as i64);
        while (place > (0 as i64)) {
          this.writeByte(48 + ((scaledFrac / place) % (10 as i64)) as i32);
          place = place / (10 as i64);
        }
      }
      this.writeByte(101);
      this.writeByte(43);
      this.writeDecimalI32(exp);
      return;
    }
    if (x >= 9007199254740992.0) {
      this.writeDecimalU64(x as u64);
      if (d > 0) {
        this.writeByte(46);
        for (let i = 0; i < d; i += 1) this.writeByte(48);
      }
      return;
    }
    let whole = x as i64;
    let frac = x - (whole as f64);
    let scale: i64 = 1 as i64;
    let scaleF = 1.0;
    for (let i = 0; i < d; i += 1) {
      scale = scale * (10 as i64);
      scaleF = scaleF * 10.0;
    }
    let scaledFrac = ((frac * scaleF) + 0.5) as i64;
    if (scaledFrac >= scale) {
      whole = whole + (1 as i64);
      scaledFrac = scaledFrac - scale;
    }
    this.writeDecimalU64(whole as u64);
    if (d <= 0) return;
    this.writeByte(46);
    let place = scale / (10 as i64);
    while (place > (0 as i64)) {
      this.writeByte(48 + ((scaledFrac / place) % (10 as i64)) as i32);
      place = place / (10 as i64);
    }
  }

  // Lowercase hexadecimal without prefix, padded with zeros to at least `minDigits` digits.
  writeHexU32(v: i32, minDigits: i32): void {
    let minD = minDigits if minDigits > 1 else 1;
    let started = false;
    for (let shift = 28; shift >= 0; shift -= 4) {
      let nibble = (v >> shift) & 15;
      if (nibble != 0 || started || shift < minD * 4) {
        started = true;
        this.writeByte((48 + nibble) if nibble < 10 else (87 + nibble));
      }
    }
  }

  writeU32(v: i32): void {
    this.writeByte(v & 255);
    this.writeByte((v >> 8) & 255);
    this.writeByte((v >> 16) & 255);
    this.writeByte((v >> 24) & 255);
  }

  // Appends `v` narrowed to a little-endian binary32.
  writeF32(v: f64): void {
    this.ensure(4);
    unsafe {
      store<f32>((this.data as usize) + (this.len as usize), v as f32);
    }
    this.len += 4;
  }

  writeF64(v: f64): void {
    this.ensure(8);
    unsafe {
      store<f64>((this.data as usize) + (this.len as usize), v);
    }
    this.len += 8;
  }
}

// Appends the raw in-memory bytes of `value`.
export function writeToBuffer<T>(buffer: ByteBuffer, value: T): void {
  let size = sizeof(T);
  buffer.ensure(size);
  unsafe {
    let dst = ((buffer.data as usize) + (buffer.len as usize)) as T*;
    dst[0] = value;
  }
  buffer.len += size;
}
