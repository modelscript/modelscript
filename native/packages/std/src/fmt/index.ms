// SPDX-License-Identifier: AGPL-3.0-or-later
// Text formatting (`@modelscript/std/fmt`): a chainable `Formatter` plus one-shot number helpers.
//
//   let f = new Formatter();
//   f.text("x = ").i32(42).text(", y = ").f64(2.5, 2).newline();
//   printView(f.view());
import { printView } from "@modelscript/std/io";
import { allocUninit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { StringView } from "@modelscript/std/text/string-view";

export class Formatter {
  buffer: ByteBuffer;

  constructor() {
    this.buffer = new ByteBuffer(64);
  }

  text(value: String): Formatter {
    this.buffer.writeView(value);
    return this;
  }

  textCString(value: u8*): Formatter {
    this.buffer.writeString(value);
    return this;
  }

  view(text: StringView): Formatter {
    this.buffer.writeView(text);
    return this;
  }

  i32(value: i32): Formatter {
    this.buffer.writeDecimalI32(value);
    return this;
  }

  i64(value: i64): Formatter {
    this.buffer.writeDecimalI64(value);
    return this;
  }

  u64(value: u64): Formatter {
    this.buffer.writeDecimalU64(value);
    return this;
  }

  f64(value: f64, digits: i32): Formatter {
    this.buffer.writeDecimalF64(value, digits);
    return this;
  }

  hex(value: i32, minDigits: i32): Formatter {
    this.buffer.writeHexU32(value, minDigits);
    return this;
  }

  bool(value: bool): Formatter {
    if (value) {
      this.buffer.writeBytes("true" as u8*, 4);
    } else {
      this.buffer.writeBytes("false" as u8*, 5);
    }
    return this;
  }

  byte(value: i32): Formatter {
    this.buffer.writeByte(value);
    return this;
  }

  newline(): Formatter {
    this.buffer.writeByte(10);
    return this;
  }

  clear(): void {
    this.buffer.clear();
  }

  // Borrowed view of everything written so far.
  toView(): StringView {
    return this.buffer.toView();
  }

  // Allocates an immutable `String` snapshot of everything written so far.
  toString(): String {
    let n = this.buffer.len;
    if (n <= 0) return String.new(0, 0);
    let dst = allocUninit(n as usize);
    copyBytes(dst, this.buffer.data as usize, n);
    return String.new(dst, n);
  }

  // Writes the accumulated text to standard output and clears the formatter.
  print(): void {
    printView(this.buffer.toView());
    this.buffer.clear();
  }
}

export function formatI32(value: i32): StringView {
  let f = new Formatter();
  f.i32(value);
  return f.toView();
}

export function formatF64(value: f64, digits: i32): StringView {
  let f = new Formatter();
  f.f64(value, digits);
  return f.toView();
}
