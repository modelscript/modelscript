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

function writeBinaryU64To(buf: ByteBuffer, value: u64): void {
  if (value == (0 as u64)) {
    buf.writeByte(48);
    return;
  }
  let started = false;
  for (let shift = 63; shift >= 0; shift -= 1) {
    let bit = ((value >> (shift as u64)) & (1 as u64)) as i32;
    if (bit != 0 || started) {
      started = true;
      buf.writeByte(48 + bit);
    }
  }
}

function writeOctalU64To(buf: ByteBuffer, value: u64): void {
  if (value == (0 as u64)) {
    buf.writeByte(48);
    return;
  }
  let top = ((value >> (63 as u64)) & (1 as u64)) as i32;
  let started = false;
  if (top != 0) {
    started = true;
    buf.writeByte(48 + top);
  }
  for (let shift = 60; shift >= 0; shift -= 3) {
    let digit = ((value >> (shift as u64)) & (7 as u64)) as i32;
    if (digit != 0 || started) {
      started = true;
      buf.writeByte(48 + digit);
    }
  }
}

// Formats a non-negative finite `mag` in scientific notation (`d.ddd...e+XX` / `E-XX`).
function writeScientificF64To(buf: ByteBuffer, mag: f64, digits: i32, upper: bool): void {
  let d = digits;
  if (d < 0) d = 0;
  if (d > 15) d = 15;
  let expChar = 69 if upper else 101; // 'E' or 'e'

  if (mag == 0.0) {
    buf.writeByte(48);
    if (d > 0) {
      buf.writeByte(46);
      writeRepeatByte(buf, 48u8, d as isize);
    }
    buf.writeByte(expChar);
    buf.writeByte(43); // '+'
    buf.writeByte(48);
    buf.writeByte(48);
    return;
  }

  let m = mag;
  let exp = 0;
  while (m >= 1.0e16) {
    m = m / 1.0e16;
    exp += 16;
  }
  while (m >= 1.0e8) {
    m = m / 1.0e8;
    exp += 8;
  }
  while (m >= 1.0e4) {
    m = m / 1.0e4;
    exp += 4;
  }
  while (m >= 10.0) {
    m = m / 10.0;
    exp += 1;
  }
  while (m < 1.0e-16) {
    m = m * 1.0e16;
    exp -= 16;
  }
  while (m < 1.0e-8) {
    m = m * 1.0e8;
    exp -= 8;
  }
  while (m < 1.0e-4) {
    m = m * 1.0e4;
    exp -= 4;
  }
  while (m < 1.0) {
    m = m * 10.0;
    exp -= 1;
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

  buf.writeDecimalU64(whole as u64);
  if (d > 0) {
    buf.writeByte(46);
    let place = scale / (10 as i64);
    while (place > (0 as i64)) {
      buf.writeByte(48 + ((scaledFrac / place) % (10 as i64)) as i32);
      place = place / (10 as i64);
    }
  }
  buf.writeByte(expChar);
  if (exp >= 0) {
    buf.writeByte(43); // '+'
  } else {
    buf.writeByte(45); // '-'
    exp = -exp;
  }
  if (exp < 10) {
    buf.writeByte(48);
  }
  buf.writeDecimalI32(exp);
}

struct FormatSpec {
  hasFill: bool;
  fill: u8;
  align: i32; // 0 = default, 1 = left ('<'), 2 = right ('>'), 3 = center ('^')
  sign: i32; // 0 = default ('-'), 1 = plus ('+'), 2 = space (' ')
  altForm: bool; // '#'
  zeroPad: bool;
  width: isize;
  hasPrecision: bool;
  precision: i32;
  kind: u8; // 'x', 'X', 'b', 'o', 'f', 'e', 'E', 'd', 's', or 0
}

function isAlignChar(c: u8): bool {
  return c == 60u8 || c == 62u8 || c == 94u8; // '<', '>', '^'
}

function alignCode(c: u8): i32 {
  if (c == 60u8) return 1; // '<'
  if (c == 62u8) return 2; // '>'
  if (c == 94u8) return 3; // '^'
  return 0;
}

// Grammar: [:] [[fill]align] [sign] [#] [0] [width] [.precision] [type]
function parseFormatSpec(spec: StringView): FormatSpec {
  let hasFill = false;
  let fill: u8 = 32u8;
  let align: i32 = 0;
  let sign: i32 = 0;
  let altForm = false;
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
  if (i + 1 < n && isAlignChar(spec.data[i + 1])) {
    hasFill = true;
    fill = spec.data[i];
    align = alignCode(spec.data[i + 1]);
    i += 2;
  } else if (i < n && isAlignChar(spec.data[i])) {
    align = alignCode(spec.data[i]);
    i += 1;
  }
  if (i < n) {
    let sc = spec.data[i];
    if (sc == 43u8) {
      sign = 1; // '+'
      i += 1;
    } else if (sc == 32u8) {
      sign = 2; // ' '
      i += 1;
    } else if (sc == 45u8) {
      sign = 0; // '-'
      i += 1;
    }
  }
  if (i < n && spec.data[i] == 35u8) {
    altForm = true; // '#'
    i += 1;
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
    hasFill: hasFill,
    fill: fill,
    align: align,
    sign: sign,
    altForm: altForm,
    zeroPad: zeroPad,
    width: width,
    hasPrecision: hasPrecision,
    precision: precision,
    kind: kind,
  };
}

function signByteFor(isNeg: bool, signFlag: i32): u8 {
  if (isNeg) return 45u8; // '-'
  if (signFlag == 1) return 43u8; // '+'
  if (signFlag == 2) return 32u8; // ' '
  return 0u8;
}

function writeAlignedNumber(
  buf: ByteBuffer,
  signByte: u8,
  prefix: StringView,
  body: StringView,
  s: FormatSpec,
  isSpecial: bool
): void {
  let signLen: isize = (1 as isize) if signByte != 0u8 else (0 as isize);
  let total = signLen + prefix.len + body.len;
  let pad = (s.width - total) if s.width > total else (0 as isize);
  let effAlign = s.align if s.align != 0 else 2; // default right for numbers
  let signAwareZero = !isSpecial && s.zeroPad && !s.hasFill && s.align == 0;
  let fillByte: u8 = s.fill if s.hasFill else (48u8 if signAwareZero else 32u8);

  if (effAlign == 1) {
    if (signByte != 0u8) buf.writeByte(signByte as i32);
    if (prefix.len > 0) buf.writeView(prefix);
    buf.writeView(body);
    writeRepeatByte(buf, fillByte, pad);
    return;
  }
  if (effAlign == 3) {
    let leftPad = pad / (2 as isize);
    let rightPad = pad - leftPad;
    writeRepeatByte(buf, fillByte, leftPad);
    if (signByte != 0u8) buf.writeByte(signByte as i32);
    if (prefix.len > 0) buf.writeView(prefix);
    buf.writeView(body);
    writeRepeatByte(buf, fillByte, rightPad);
    return;
  }
  if (signAwareZero) {
    if (signByte != 0u8) buf.writeByte(signByte as i32);
    if (prefix.len > 0) buf.writeView(prefix);
    writeRepeatByte(buf, 48u8, pad);
    buf.writeView(body);
    return;
  }
  writeRepeatByte(buf, fillByte, pad);
  if (signByte != 0u8) buf.writeByte(signByte as i32);
  if (prefix.len > 0) buf.writeView(prefix);
  buf.writeView(body);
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
    let tmp = new ByteBuffer(64);
    let prefix = StringView.new(0, 0);
    let signByte = signByteFor(false, s.sign);
    if (s.kind == 120u8 || s.kind == 88u8) {
      // 'x' or 'X'
      let upper = s.kind == 88u8;
      if (s.altForm) {
        prefix = StringView.fromCString(("0X" if upper else "0x") as usize);
      }
      writeHexU64To(tmp, value, 1, upper);
    } else if (s.kind == 98u8) {
      // 'b'
      if (s.altForm) {
        prefix = StringView.fromCString("0b" as usize);
      }
      writeBinaryU64To(tmp, value);
    } else if (s.kind == 111u8) {
      // 'o'
      if (s.altForm) {
        prefix = StringView.fromCString("0o" as usize);
      }
      writeOctalU64To(tmp, value);
    } else {
      tmp.writeDecimalU64(value);
    }
    writeAlignedNumber(this.buffer, signByte, prefix, tmp.toView(), s, false);
    return this;
  }

  intSpec(value: i64, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    if (s.kind == 120u8 || s.kind == 88u8 || s.kind == 98u8 || s.kind == 111u8) {
      return this.u64Spec(value as u64, spec);
    }
    let neg = value < (0 as i64);
    let mag: u64 = (0 as u64) - (value as u64) if neg else (value as u64);
    let tmp = new ByteBuffer(32);
    tmp.writeDecimalU64(mag);
    let signByte = signByteFor(neg, s.sign);
    writeAlignedNumber(this.buffer, signByte, StringView.new(0, 0), tmp.toView(), s, false);
    return this;
  }

  floatSpec(value: f64, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    let prec: i32 = s.precision if s.hasPrecision else 6;
    let isSci = s.kind == 101u8 || s.kind == 69u8; // 'e' or 'E'
    let upper = s.kind == 69u8;
    let tmp = new ByteBuffer(48);
    let emptyPrefix = StringView.new(0, 0);

    if (value != value) {
      tmp.writeString(("NAN" if upper else "nan") as u8*);
      writeAlignedNumber(this.buffer, 0u8, emptyPrefix, tmp.toView(), s, true);
      return this;
    }

    let isNeg = value < 0.0 || (value == 0.0 && (1.0 / value) < 0.0);
    let mag = -value if value < 0.0 else value;
    let signByte = signByteFor(isNeg, s.sign);

    if (mag == 1.0 / 0.0) {
      tmp.writeString(("INF" if upper else "inf") as u8*);
      writeAlignedNumber(this.buffer, signByte, emptyPrefix, tmp.toView(), s, true);
      return this;
    }

    if (isSci) {
      writeScientificF64To(tmp, mag, prec, upper);
    } else {
      tmp.writeDecimalF64(mag, prec);
    }
    writeAlignedNumber(this.buffer, signByte, emptyPrefix, tmp.toView(), s, false);
    return this;
  }

  strSpec(text: StringView, spec: StringView): Formatter {
    let s = parseFormatSpec(spec);
    if (s.width <= 0) {
      this.buffer.writeView(text);
      return this;
    }
    let charLen = text.charCount();
    let pad = (s.width - charLen) if s.width > charLen else (0 as isize);
    let fill: u8 = s.fill if s.hasFill else (48u8 if (s.zeroPad && s.align == 2) else 32u8);
    if (s.align == 2) {
      writeRepeatByte(this.buffer, fill, pad);
      this.buffer.writeView(text);
      return this;
    }
    if (s.align == 3) {
      let leftPad = pad / (2 as isize);
      let rightPad = pad - leftPad;
      writeRepeatByte(this.buffer, fill, leftPad);
      this.buffer.writeView(text);
      writeRepeatByte(this.buffer, fill, rightPad);
      return this;
    }
    this.buffer.writeView(text);
    writeRepeatByte(this.buffer, fill, pad);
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
