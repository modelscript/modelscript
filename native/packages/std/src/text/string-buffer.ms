// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned, growable, always NUL-terminated UTF-8 string builder (`StringBuffer`).
// Use `view()` for a zero-copy borrowed `String`, or `toString()` for an immutable copy.
import { allocUninit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Display } from "@modelscript/std/core/ops";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export class StringBuffer implements Display {
  buffer: ByteBuffer;

  constructor(cap: isize) {
    this.buffer = new ByteBuffer(cap + 1);
    this.buffer.writeByte(0);
    this.buffer.len = 0;
  }

  static fromView(view: String): StringBuffer {
    let s = new StringBuffer(view.len);
    s.append(view);
    return s;
  }

  static fromCString(text: u8*): StringBuffer {
    return StringBuffer.fromView(String.fromCString(text as usize));
  }

  len(): isize {
    return this.buffer.len;
  }

  isEmpty(): bool {
    return this.buffer.len == 0;
  }

  // Keeps the byte just past the end equal to 0 so `cString()` is always valid.
  terminate(): void {
    this.buffer.ensure(1);
    this.buffer.data[this.buffer.len] = 0u8;
  }

  append(view: String): void {
    this.buffer.writeView(view);
    this.terminate();
  }

  appendCString(text: u8*): void {
    this.buffer.writeString(text);
    this.terminate();
  }

  appendByte(value: i32): void {
    this.buffer.writeByte(value);
    this.terminate();
  }

  appendI32(value: i32): void {
    this.buffer.writeDecimalI32(value);
    this.terminate();
  }

  appendI64(value: i64): void {
    this.buffer.writeDecimalI64(value);
    this.terminate();
  }

  appendBool(value: bool): void {
    if (value) {
      this.buffer.writeBytes("true" as u8*, 4);
    } else {
      this.buffer.writeBytes("false" as u8*, 5);
    }
    this.terminate();
  }

  appendF64(value: f64, digits: i32): void {
    this.buffer.writeDecimalF64(value, digits);
    this.terminate();
  }

  clear(): void {
    this.buffer.len = 0;
    this.terminate();
  }

  // Borrowed view; invalidated by appends that grow or mutate the buffer.
  view(): String {
    return String.new(this.buffer.data as usize, this.buffer.len);
  }

  // Allocates an immutable copy of the current bytes so subsequent mutations never affect the returned `String`.
  toString(): String {
    let n = this.buffer.len;
    if (n <= 0) return String.new(0, 0);
    let dst = allocUninit(n as usize);
    copyBytes(dst, this.buffer.data as usize, n);
    return String.new(dst, n);
  }

  cString(): u8* {
    return this.buffer.data;
  }

  equals(other: String): bool {
    return this.view().equals(other);
  }
}
