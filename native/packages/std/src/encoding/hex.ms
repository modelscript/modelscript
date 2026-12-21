// SPDX-License-Identifier: AGPL-3.0-or-later
// Hexadecimal encoding and strict decoding (`@modelscript/std/encoding/hex`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function hexDigitVal(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c as i32) - 48;
  if (c >= 65u8 && c <= 70u8) return (c as i32) - 55;
  if (c >= 97u8 && c <= 102u8) return (c as i32) - 87;
  return -1;
}

function encodeWithAlphabet(data: u8*, len: isize, alpha: u8*): String {
  if (len <= 0 || (data as usize) == 0) return String.new(0, 0);
  let out = new ByteBuffer(len * 2);
  for (let i: isize = 0; i < len; i += 1) {
    unsafe {
      let b = data[i] as i32;
      out.writeByte(alpha[(b >> 4) & 15] as i32);
      out.writeByte(alpha[b & 15] as i32);
    }
  }
  return out.toView();
}

export function hexEncode(data: u8*, len: isize): String {
  return encodeWithAlphabet(data, len, "0123456789abcdef" as u8*);
}

export function hexEncodeUpper(data: u8*, len: isize): String {
  return encodeWithAlphabet(data, len, "0123456789ABCDEF" as u8*);
}

export function hexDecode(text: String): ByteBuffer throws Error {
  if ((text.len & 1) != 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, text.len as i32, String.fromCString("hex: odd input length" as usize));
  }
  let out = new ByteBuffer(text.len / 2);
  let i: isize = 0;
  while (i < text.len) {
    let hi = hexDigitVal(byteAt(text.data, i));
    if (hi < 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("hex: invalid hex character" as usize));
    }
    let lo = hexDigitVal(byteAt(text.data, i + 1));
    if (lo < 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, (i + 1) as i32, String.fromCString("hex: invalid hex character" as usize));
    }
    out.writeByte((hi << 4) | lo);
    i += 2;
  }
  return out;
}
