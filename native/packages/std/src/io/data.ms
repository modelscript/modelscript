// SPDX-License-Identifier: AGPL-3.0-or-later
// Big-endian and little-endian binary reader/writer (`@modelscript/std/io/data`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

// Bounds-checked cursor over a contiguous byte region for reading BE/LE primitives.
export class DataReader {
  data: u8*;
  len: isize;
  pos: isize;
  private scratch: u8*;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len if len >= 0 else 0;
    this.pos = 0;
    unsafe {
      this.scratch = alloc(8) as u8*;
    }
  }

  static fromBuffer(buffer: ByteBuffer): DataReader {
    return new DataReader(buffer.data, buffer.len);
  }

  static fromView(view: String): DataReader {
    return new DataReader(view.data, view.len);
  }

  position(): isize {
    return this.pos;
  }

  length(): isize {
    return this.len;
  }

  remaining(): isize {
    return this.len - this.pos;
  }

  isEof(): bool {
    return this.pos >= this.len;
  }

  seek(pos: isize): void throws Error {
    if (pos < 0 || pos > this.len) throw Error.new(ErrorKind.OutOfBounds, 0);
    this.pos = pos;
  }

  skip(count: isize): void throws Error {
    if (count < 0 || count > this.len - this.pos) throw Error.new(ErrorKind.UnexpectedEof, 0);
    this.pos += count;
  }

  private ensureAvailable(count: isize): void throws Error {
    if (count < 0 || count > this.len - this.pos) throw Error.new(ErrorKind.UnexpectedEof, 0);
  }

  readU8(): u8 throws Error {
    this.ensureAvailable(1);
    let b: u8 = 0u8;
    unsafe {
      b = this.data[this.pos];
    }
    this.pos += 1;
    return b;
  }

  readU16BE(): u16 throws Error {
    this.ensureAvailable(2);
    let p = this.data;
    let i = this.pos;
    this.pos = i + 2;
    unsafe {
      return (((p[i] as u32) << (8 as u32)) | (p[i + 1] as u32)) as u16;
    }
  }

  readU16LE(): u16 throws Error {
    this.ensureAvailable(2);
    let p = this.data;
    let i = this.pos;
    this.pos = i + 2;
    unsafe {
      return ((p[i] as u32) | ((p[i + 1] as u32) << (8 as u32))) as u16;
    }
  }

  readU32BE(): u32 throws Error {
    this.ensureAvailable(4);
    let p = this.data;
    let i = this.pos;
    this.pos = i + 4;
    unsafe {
      return ((p[i] as u32) << (24 as u32))
        | ((p[i + 1] as u32) << (16 as u32))
        | ((p[i + 2] as u32) << (8 as u32))
        | (p[i + 3] as u32);
    }
  }

  readU32LE(): u32 throws Error {
    this.ensureAvailable(4);
    let p = this.data;
    let i = this.pos;
    this.pos = i + 4;
    unsafe {
      return (p[i] as u32)
        | ((p[i + 1] as u32) << (8 as u32))
        | ((p[i + 2] as u32) << (16 as u32))
        | ((p[i + 3] as u32) << (24 as u32));
    }
  }

  readU64BE(): u64 throws Error {
    this.ensureAvailable(8);
    let hi = this.readU32BE() as u64;
    let lo = this.readU32BE() as u64;
    return (hi << (32 as u64)) | lo;
  }

  readU64LE(): u64 throws Error {
    this.ensureAvailable(8);
    let lo = this.readU32LE() as u64;
    let hi = this.readU32LE() as u64;
    return lo | (hi << (32 as u64));
  }

  readI32BE(): i32 throws Error {
    return this.readU32BE() as i32;
  }

  readI32LE(): i32 throws Error {
    return this.readU32LE() as i32;
  }

  readI64BE(): i64 throws Error {
    return this.readU64BE() as i64;
  }

  readI64LE(): i64 throws Error {
    return this.readU64LE() as i64;
  }

  readF64BE(): f64 throws Error {
    this.ensureAvailable(8);
    let p = this.data;
    let i = this.pos;
    let s = this.scratch;
    this.pos = i + 8;
    unsafe {
      s[0] = p[i + 7];
      s[1] = p[i + 6];
      s[2] = p[i + 5];
      s[3] = p[i + 4];
      s[4] = p[i + 3];
      s[5] = p[i + 2];
      s[6] = p[i + 1];
      s[7] = p[i];
      return load<f64>(s as usize);
    }
  }

  readF64LE(): f64 throws Error {
    this.ensureAvailable(8);
    let p = this.data;
    let i = this.pos;
    let s = this.scratch;
    this.pos = i + 8;
    unsafe {
      s[0] = p[i];
      s[1] = p[i + 1];
      s[2] = p[i + 2];
      s[3] = p[i + 3];
      s[4] = p[i + 4];
      s[5] = p[i + 5];
      s[6] = p[i + 6];
      s[7] = p[i + 7];
      return load<f64>(s as usize);
    }
  }

  // Returns a borrowed view of the next `count` bytes.
  readBytes(count: isize): String throws Error {
    this.ensureAvailable(count);
    let start = (this.data as usize) + (this.pos as usize);
    this.pos += count;
    return String.new(start, count);
  }
}

// Growable binary writer over a `ByteBuffer` supporting BE/LE primitives.
export class DataWriter {
  buf: ByteBuffer;

  constructor(buffer: ByteBuffer) {
    this.buf = buffer;
  }

  static withCapacity(cap: isize): DataWriter {
    return new DataWriter(new ByteBuffer(cap));
  }

  buffer(): ByteBuffer {
    return this.buf;
  }

  len(): isize {
    return this.buf.len;
  }

  clear(): void {
    this.buf.clear();
  }

  toView(): String {
    return this.buf.toView();
  }

  writeU8(v: u8): void {
    this.buf.writeByte(v as i32);
  }

  writeU16BE(v: u16): void {
    this.buf.ensure(2);
    let p = this.buf.data;
    let off = this.buf.len;
    let x = v as u32;
    unsafe {
      p[off] = ((x >> (8 as u32)) & (255 as u32)) as u8;
      p[off + 1] = (x & (255 as u32)) as u8;
    }
    this.buf.len = off + 2;
  }

  writeU16LE(v: u16): void {
    this.buf.ensure(2);
    let p = this.buf.data;
    let off = this.buf.len;
    let x = v as u32;
    unsafe {
      p[off] = (x & (255 as u32)) as u8;
      p[off + 1] = ((x >> (8 as u32)) & (255 as u32)) as u8;
    }
    this.buf.len = off + 2;
  }

  writeU32BE(v: u32): void {
    this.buf.ensure(4);
    let p = this.buf.data;
    let off = this.buf.len;
    unsafe {
      p[off] = ((v >> (24 as u32)) & (255 as u32)) as u8;
      p[off + 1] = ((v >> (16 as u32)) & (255 as u32)) as u8;
      p[off + 2] = ((v >> (8 as u32)) & (255 as u32)) as u8;
      p[off + 3] = (v & (255 as u32)) as u8;
    }
    this.buf.len = off + 4;
  }

  writeU32LE(v: u32): void {
    this.buf.ensure(4);
    let p = this.buf.data;
    let off = this.buf.len;
    unsafe {
      p[off] = (v & (255 as u32)) as u8;
      p[off + 1] = ((v >> (8 as u32)) & (255 as u32)) as u8;
      p[off + 2] = ((v >> (16 as u32)) & (255 as u32)) as u8;
      p[off + 3] = ((v >> (24 as u32)) & (255 as u32)) as u8;
    }
    this.buf.len = off + 4;
  }

  writeU64BE(v: u64): void {
    this.writeU32BE((v >> (32 as u64)) as u32);
    this.writeU32BE(v as u32);
  }

  writeU64LE(v: u64): void {
    this.writeU32LE(v as u32);
    this.writeU32LE((v >> (32 as u64)) as u32);
  }

  writeI32BE(v: i32): void {
    this.writeU32BE(v as u32);
  }

  writeI32LE(v: i32): void {
    this.writeU32LE(v as u32);
  }

  writeI64BE(v: i64): void {
    this.writeU64BE(v as u64);
  }

  writeI64LE(v: i64): void {
    this.writeU64LE(v as u64);
  }

  writeF64BE(v: f64): void {
    this.buf.ensure(8);
    let p = this.buf.data;
    let off = this.buf.len;
    unsafe {
      store<f64>((p as usize) + (off as usize), v);
      let b0 = p[off];
      let b1 = p[off + 1];
      let b2 = p[off + 2];
      let b3 = p[off + 3];
      p[off] = p[off + 7];
      p[off + 1] = p[off + 6];
      p[off + 2] = p[off + 5];
      p[off + 3] = p[off + 4];
      p[off + 4] = b3;
      p[off + 5] = b2;
      p[off + 6] = b1;
      p[off + 7] = b0;
    }
    this.buf.len = off + 8;
  }

  writeF64LE(v: f64): void {
    this.buf.writeF64(v);
  }

  writeBytes(data: u8*, len: isize): void {
    this.buf.writeBytes(data, len);
  }

  writeView(view: String): void {
    this.buf.writeView(view);
  }
}
