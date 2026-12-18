// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned, growable, always NUL-terminated UTF-8 string (`String`). Use `view()` to pass it as a `StringView`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

export class String {
  buffer: ByteBuffer;

  constructor(cap: isize) {
    this.buffer = new ByteBuffer(cap + 1);
    this.buffer.writeByte(0);
    this.buffer.len = 0;
  }

  static fromView(view: StringView): String {
    let s = new String(view.len);
    s.append(view);
    return s;
  }

  static fromCString(text: u8*): String {
    return String.fromView(StringView.fromCString(text as usize));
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

  append(view: StringView): void {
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

  appendF64(value: f64, digits: i32): void {
    this.buffer.writeDecimalF64(value, digits);
    this.terminate();
  }

  clear(): void {
    this.buffer.len = 0;
    this.terminate();
  }

  // Borrowed view; invalidated by appends that grow the string.
  view(): StringView {
    return StringView.new(this.buffer.data as usize, this.buffer.len);
  }

  cString(): u8* {
    return this.buffer.data;
  }

  equals(other: StringView): bool {
    return this.view().equals(other);
  }
}
