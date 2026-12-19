// SPDX-License-Identifier: AGPL-3.0-or-later
// Text formatting (`@modelscript/std/fmt`): a chainable `Formatter` plus one-shot number/spec helpers.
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

function writeRepeatByte(buf: ByteBuffer, byteVal: u8, count: isize): void {
  if (count <= 0) return;
  let b = byteVal as i32;
  for (let i: isize = 0; i < count; i += 1) {
    buf.writeByte(b);
  }
}

function countDecimalDigitsU64(v: u64): isize {
  let count: isize = 1;
  let tmp = v;
  let ten = 10 as u64;
  while (tmp >= ten) {
    tmp = tmp / ten;
    count += 1;
  }
  return count;
}

function countHexDigitsU64(v: u64): isize {
  let count: isize = 1;
  let tmp = v;
  while (tmp >= (16 as u64)) {
    tmp = tmp >> (4 as u64);
    count += 1;
  }
  return count;
}

function writeHexU64To(buf: ByteBuffer, value: u64, minDigits: i32, upper: bool): void {
  let minD = minDigits if minDigits > 1 else 1;
  if (minD > 16) {
    writeRepeatByte(buf, 48u8, (minD - 16) as isize);
    minD = 16;
  }
  let alphaBase = 55 if upper else 87;
  let started = false;
  for (let shift = 60; shift >= 0; shift -= 4) {
    let nibble = ((value >> (shift as u64)) & (15 as u64)) as i32;
    if (nibble != 0 || started || shift < minD * 4) {
      started = true;
      buf.writeByte((48 + nibble) if nibble < 10 else (alphaBase + nibble));
    }
  }
}

struct FormatSpec {
  align: i32; // 0 = default, 1 = left ('<'), 2 = right ('>')
  zeroPad: bool;
  width: isize;
  hasPrecision: bool;
  precision: i32;
  kind: u8; // 'x', 'X', 'f', 'd', 's', or 0
}

function parseFormatSpec(spec: StringView): FormatSpec {
  let align: i32 = 0;
  let zeroPad = false;
  let width: isize = 0;
  let hasPrecision = false;
  let precision: i32 = 0;
  let kind: u8 = 0u8;

  let n = spec.len if spec.len > 0 else 0;
  let i: isize = 0;
  if (i < n && spec.data[i] == 58u8) {
    i += 1; // optional leading ':'
  }
  if (i < n) {
    let c = spec.data[i];
    if (c == 60u8) {
      align = 1; // '<'
      i += 1;
    } else if (c == 62u8) {
      align = 2; // '>'
      i += 1;
    }
  }
  if (i < n && spec.data[i] == 48u8) {
    zeroPad = true;
    i += 1;
  }
  while (i < n && spec.data[i] >= 48u8 && spec.data[i] <= 57u8) {
    width = width * 10 + ((spec.data[i] - 48u8) as isize);
    i += 1;
  }
  if (i < n && spec.data[i] == 46u8) {
    hasPrecision = true;
    i += 1;
    while (i < n && spec.data[i] >= 48u8 && spec.data[i] <= 57u8) {
      precision = precision * 10 + ((spec.data[i] - 48u8) as i32);
      i += 1;
    }
  }
  if (i < n) {
    kind = spec.data[i];
  }
  return FormatSpec {
    align: align,
    zeroPad: zeroPad,
    width: width,
    hasPrecision: hasPrecision,
    precision: precision,
    kind: kind,
  };
}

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

  fixed(value: f64, precision: i32): Formatter {
    this.buffer.writeDecimalF64(value, precision);
    return this;
  }

  hex(value: i32, minDigits: i32): Formatter {
    this.buffer.writeHexU32(value, minDigits);
    return this;
  }

  hexI32(value: i32): Formatter {
    let masked = (value as u64) & (0xFFFFFFFF as u64);
    writeHexU64To(this.buffer, masked, 1, false);
    return this;
  }

  hexU64(value: u64): Formatter {
    writeHexU64To(this.buffer, value, 1, false);
    return this;
  }

  hexUpper(value: u64): Formatter {
    writeHexU64To(this.buffer, value, 1, true);
    return this;
  }

  hexPadded(value: u64, minDigits: i32, upper: bool): Formatter {
    writeHexU64To(this.buffer, value, minDigits, upper);
    return this;
  }

  padLeft(text: StringView, width: isize, fill: u8): Formatter {
    let charLen = text.charCount();
    if (width > charLen) {
      writeRepeatByte(this.buffer, fill, width - charLen);
    }
    this.buffer.writeView(text);
    return this;
  }

  padRight(text: StringView, width: isize, fill: u8): Formatter {
    let charLen = text.charCount();
    this.buffer.writeView(text);
    if (width > charLen) {
      writeRepeatByte(this.buffer, fill, width - charLen);
    }
    return this;
  }

  u64Padded(value: u64, width: isize, fill: u8): Formatter {
    let digits = countDecimalDigitsU64(value);
    if (width > digits) {
      writeRepeatByte(this.buffer, fill, width - digits);
    }
    this.buffer.writeDecimalU64(value);
    return this;
  }

  intPadded(value: i64, width: isize, fill: u8): Formatter {
    let neg = value < (0 as i64);
    let mag: u64 = (0 as u64) - (value as u64) if neg else (value as u64);
    let total = countDecimalDigitsU64(mag) + ((1 as isize) if neg else (0 as isize));
    let pad = (width - total) if width > total else (0 as isize);
    if (neg && fill == 48u8) {
      this.buffer.writeByte(45);
      writeRepeatByte(this.buffer, fill, pad);
      this.buffer.writeDecimalU64(mag);
      return this;
    }
    writeRepeatByte(this.buffer, fill, pad);
    if (neg) this.buffer.writeByte(45);
    this.buffer.writeDecimalU64(mag);
    return this;
  }

  u64Spec(value: u64, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    if (s.kind == 120u8 || s.kind == 88u8) {
      // 'x' or 'X'
      let upper = s.kind == 88u8;
      if (s.zeroPad && s.align != 1) {
        let minD = (s.width as i32) if s.width > 1 else 1;
        writeHexU64To(this.buffer, value, minD, upper);
        return this;
      }
      let digits = countHexDigitsU64(value);
      let pad = (s.width - digits) if s.width > digits else (0 as isize);
      if (s.align == 1) {
        writeHexU64To(this.buffer, value, 1, upper);
        writeRepeatByte(this.buffer, 32u8, pad);
      } else {
        writeRepeatByte(this.buffer, 32u8, pad);
        writeHexU64To(this.buffer, value, 1, upper);
      }
      return this;
    }
    if (s.align == 1) {
      let digits = countDecimalDigitsU64(value);
      this.buffer.writeDecimalU64(value);
      if (s.width > digits) writeRepeatByte(this.buffer, 32u8, s.width - digits);
      return this;
    }
    let fill: u8 = 48u8 if s.zeroPad else 32u8;
    return this.u64Padded(value, s.width, fill);
  }

  intSpec(value: i64, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    if (s.kind == 120u8 || s.kind == 88u8) {
      return this.u64Spec(value as u64, spec);
    }
    if (s.align == 1) {
      let neg = value < (0 as i64);
      let mag: u64 = (0 as u64) - (value as u64) if neg else (value as u64);
      let total = countDecimalDigitsU64(mag) + ((1 as isize) if neg else (0 as isize));
      this.buffer.writeDecimalI64(value);
      if (s.width > total) writeRepeatByte(this.buffer, 32u8, s.width - total);
      return this;
    }
    let fill: u8 = 48u8 if s.zeroPad else 32u8;
    return this.intPadded(value, s.width, fill);
  }

  floatSpec(value: f64, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    let prec: i32 = s.precision if s.hasPrecision else 6;
    if (s.width <= 0) {
      this.buffer.writeDecimalF64(value, prec);
      return this;
    }
    let tmp = new ByteBuffer(32);
    tmp.writeDecimalF64(value, prec);
    let v = tmp.toView();
    if (s.align == 1) {
      return this.padRight(v, s.width, 32u8);
    }
    if (s.zeroPad && v.len > 0 && v.data[0] == 45u8) {
      this.buffer.writeByte(45);
      let rest = v.slice(1, v.len);
      if (s.width > v.len) writeRepeatByte(this.buffer, 48u8, s.width - v.len);
      this.buffer.writeView(rest);
      return this;
    }
    let fill: u8 = 48u8 if s.zeroPad else 32u8;
    return this.padLeft(v, s.width, fill);
  }

  strSpec(text: StringView, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    if (s.width <= 0) {
      this.buffer.writeView(text);
      return this;
    }
    if (s.align == 2) {
      let fill: u8 = 48u8 if s.zeroPad else 32u8;
      return this.padLeft(text, s.width, fill);
    }
    return this.padRight(text, s.width, 32u8);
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

export function fmtInt(value: i64, spec: StringView): StringView {
  let f = new Formatter();
  f.intSpec(value, spec);
  return f.toView();
}

export function fmtU64(value: u64, spec: StringView): StringView {
  let f = new Formatter();
  f.u64Spec(value, spec);
  return f.toView();
}

export function fmtFloat(value: f64, spec: StringView): StringView {
  let f = new Formatter();
  f.floatSpec(value, spec);
  return f.toView();
}

export function fmtStr(text: StringView, spec: StringView): StringView {
  let f = new Formatter();
  f.strSpec(text, spec);
  return f.toView();
}
