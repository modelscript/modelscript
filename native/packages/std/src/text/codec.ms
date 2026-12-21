// SPDX-License-Identifier: AGPL-3.0-or-later
// UTF-16LE, UTF-16BE, and Latin-1 (ISO-8859-1) codecs (`@modelscript/std/text/codec`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "./byte-buffer";
import { String } from "./string";
import { utf8DecodeAt, utf8EncodeChar, utf8SeqLen } from "./utf8";

function writeU16Le(buf: ByteBuffer, unit: i32): void {
  buf.writeByte(unit & 0xFF);
  buf.writeByte((unit >> 8) & 0xFF);
}

function writeU16Be(buf: ByteBuffer, unit: i32): void {
  buf.writeByte((unit >> 8) & 0xFF);
  buf.writeByte(unit & 0xFF);
}

function readU16Le(data: u8*, off: isize): i32 {
  unsafe {
    return (data[off] as i32) | ((data[off + 1] as i32) << 8);
  }
}

function readU16Be(data: u8*, off: isize): i32 {
  unsafe {
    return ((data[off] as i32) << 8) | (data[off + 1] as i32);
  }
}

function appendUtf8CodePoint(buf: ByteBuffer, cp: i32): void {
  buf.ensure(4);
  let written: isize = 0;
  unsafe {
    let dst = ((buf.data as usize) + (buf.len as usize)) as u8*;
    written = utf8EncodeChar(cp, dst);
  }
  buf.len += written;
}

export function utf16LeEncode(s: String): ByteBuffer {
  let out = new ByteBuffer(s.len * 2 + 2);
  let off: isize = 0;
  while (off < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, off);
    let step = utf8SeqLen(s.data, s.len, off);
    if (cp < 0) cp = 0xFFFD;
    if (cp <= 0xFFFF) {
      writeU16Le(out, cp);
    } else {
      let u = cp - 0x10000;
      writeU16Le(out, 0xD800 + (u >> 10));
      writeU16Le(out, 0xDC00 + (u & 0x3FF));
    }
    off += step if step > 0 else 1;
  }
  return out;
}

export function utf16BeEncode(s: String): ByteBuffer {
  let out = new ByteBuffer(s.len * 2 + 2);
  let off: isize = 0;
  while (off < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, off);
    let step = utf8SeqLen(s.data, s.len, off);
    if (cp < 0) cp = 0xFFFD;
    if (cp <= 0xFFFF) {
      writeU16Be(out, cp);
    } else {
      let u = cp - 0x10000;
      writeU16Be(out, 0xD800 + (u >> 10));
      writeU16Be(out, 0xDC00 + (u & 0x3FF));
    }
    off += step if step > 0 else 1;
  }
  return out;
}

function utf16DecodeImpl(data: u8*, len: isize, bigEndian: bool): String throws Error {
  if (len == 0) return String.new(0, 0);
  if (len < 0 || (data as usize) == 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("utf16: invalid buffer" as usize));
  }
  if ((len & 1) != 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, len as i32, String.fromCString("utf16: odd byte length" as usize));
  }

  let out = new ByteBuffer(len + 8);
  let i: isize = 0;
  while (i < len) {
    let u1 = readU16Be(data, i) if bigEndian else readU16Le(data, i);
    if (u1 >= 0xD800 && u1 <= 0xDBFF) {
      if (i + 2 >= len) {
        throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("utf16: truncated surrogate pair" as usize));
      }
      let u2 = readU16Be(data, i + 2) if bigEndian else readU16Le(data, i + 2);
      if (u2 < 0xDC00 || u2 > 0xDFFF) {
        throw Error.withMessage(ErrorKind.InvalidInput, (i + 2) as i32, String.fromCString("utf16: invalid low surrogate" as usize));
      }
      let cp = 0x10000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
      appendUtf8CodePoint(out, cp);
      i += 4;
    } else if (u1 >= 0xDC00 && u1 <= 0xDFFF) {
      throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("utf16: unexpected low surrogate" as usize));
    } else {
      appendUtf8CodePoint(out, u1);
      i += 2;
    }
  }
  return out.toView();
}

export function utf16LeDecode(data: u8*, len: isize): String throws Error {
  return utf16DecodeImpl(data, len, false);
}

export function utf16BeDecode(data: u8*, len: isize): String throws Error {
  return utf16DecodeImpl(data, len, true);
}

// Encodes UTF-8 `s` to ISO-8859-1 (Latin-1); code points > 0xFF or invalid bytes map to '?'.
export function latin1Encode(s: String): ByteBuffer {
  let out = new ByteBuffer(s.len + 1);
  let off: isize = 0;
  while (off < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, off);
    let step = utf8SeqLen(s.data, s.len, off);
    if (cp >= 0 && cp <= 0xFF) {
      out.writeByte(cp);
    } else {
      out.writeByte(63); // '?'
    }
    off += step if step > 0 else 1;
  }
  return out;
}

// Decodes ISO-8859-1 (Latin-1) bytes to a UTF-8 `String`.
export function latin1Decode(data: u8*, len: isize): String {
  if ((data as usize) == 0 || len <= 0) return String.new(0, 0);
  let out = new ByteBuffer(len);
  for (let i: isize = 0; i < len; i += 1) {
    let b: i32 = 0;
    unsafe {
      b = data[i] as i32;
    }
    if (b < 0x80) {
      out.writeByte(b);
    } else {
      out.writeByte(0xC0 | (b >> 6));
      out.writeByte(0x80 | (b & 0x3F));
    }
  }
  return out.toView();
}
