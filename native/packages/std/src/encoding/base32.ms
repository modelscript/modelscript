// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 4648 Standard Base32 encoding and strict decoding (`@modelscript/std/encoding/base32`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function b32Err(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function decodeChar(c: u8): i32 {
  let ch = c as i32;
  if (ch >= 65 && ch <= 90) return ch - 65;   // A-Z -> 0..25
  if (ch >= 50 && ch <= 55) return ch - 24;   // 2-7 -> 26..31
  return -1;
}

export function base32Encode(data: u8*, len: isize): String {
  if (len <= 0 || (data as usize) == 0) return String.new(0, 0);
  let alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567" as u8*;
  let out = new ByteBuffer(((len + 4) / 5) * 8);
  let i: isize = 0;
  while (i < len) {
    let rem = len - i;
    unsafe {
      let b0 = data[i] as i32;
      let b1 = (data[i + 1] as i32) if rem > 1 else 0;
      let b2 = (data[i + 2] as i32) if rem > 2 else 0;
      let b3 = (data[i + 3] as i32) if rem > 3 else 0;
      let b4 = (data[i + 4] as i32) if rem > 4 else 0;

      out.writeByte(alpha[(b0 >> 3) & 31] as i32);
      out.writeByte(alpha[((b0 & 7) << 2) | ((b1 >> 6) & 3)] as i32);

      if (rem == 1) {
        out.writeByte(61); out.writeByte(61); out.writeByte(61);
        out.writeByte(61); out.writeByte(61); out.writeByte(61);
      } else if (rem == 2) {
        out.writeByte(alpha[(b1 >> 1) & 31] as i32);
        out.writeByte(alpha[(b1 & 1) << 4] as i32);
        out.writeByte(61); out.writeByte(61); out.writeByte(61); out.writeByte(61);
      } else if (rem == 3) {
        out.writeByte(alpha[(b1 >> 1) & 31] as i32);
        out.writeByte(alpha[((b1 & 1) << 4) | ((b2 >> 4) & 15)] as i32);
        out.writeByte(alpha[(b2 & 15) << 1] as i32);
        out.writeByte(61); out.writeByte(61); out.writeByte(61);
      } else if (rem == 4) {
        out.writeByte(alpha[(b1 >> 1) & 31] as i32);
        out.writeByte(alpha[((b1 & 1) << 4) | ((b2 >> 4) & 15)] as i32);
        out.writeByte(alpha[((b2 & 15) << 1) | ((b3 >> 7) & 1)] as i32);
        out.writeByte(alpha[(b3 >> 2) & 31] as i32);
        out.writeByte(alpha[(b3 & 3) << 3] as i32);
        out.writeByte(61);
      } else {
        out.writeByte(alpha[(b1 >> 1) & 31] as i32);
        out.writeByte(alpha[((b1 & 1) << 4) | ((b2 >> 4) & 15)] as i32);
        out.writeByte(alpha[((b2 & 15) << 1) | ((b3 >> 7) & 1)] as i32);
        out.writeByte(alpha[(b3 >> 2) & 31] as i32);
        out.writeByte(alpha[((b3 & 3) << 3) | ((b4 >> 5) & 7)] as i32);
        out.writeByte(alpha[b4 & 31] as i32);
      }
    }
    i += 5;
  }
  return out.toView();
}

export function base32Decode(text: String): ByteBuffer throws Error {
  let n = text.len;
  if (n == 0) return new ByteBuffer(0);
  if ((n & 7) != 0) {
    throw b32Err(n, "base32: input length must be a multiple of 8" as u8*);
  }

  let out = new ByteBuffer((n / 8) * 5);
  let i: isize = 0;
  while (i < n) {
    let isLast = (i + 8) == n;
    let pad = 0;
    for (let k = 7; k >= 0; k -= 1) {
      if (byteAt(text.data, i + (k as isize)) == 61u8) {
        pad += 1;
      } else {
        break;
      }
    }
    if (pad > 0 && !isLast) {
      throw b32Err(i + (8 - pad), "base32: padding before end of input" as u8*);
    }
    if (pad != 0 && pad != 1 && pad != 3 && pad != 4 && pad != 6) {
      throw b32Err(i + (8 - pad), "base32: invalid padding length" as u8*);
    }
    let dataChars = 8 - pad;
    let v0 = decodeChar(byteAt(text.data, i));
    let v1 = decodeChar(byteAt(text.data, i + 1));
    if (v0 < 0 || v1 < 0) throw b32Err(i, "base32: invalid character" as u8*);
    let v2 = 0;
    let v3 = 0;
    let v4 = 0;
    let v5 = 0;
    let v6 = 0;
    let v7 = 0;
    if (dataChars >= 4) {
      v2 = decodeChar(byteAt(text.data, i + 2));
      v3 = decodeChar(byteAt(text.data, i + 3));
      if (v2 < 0 || v3 < 0) throw b32Err(i + 2, "base32: invalid character" as u8*);
    }
    if (dataChars >= 5) {
      v4 = decodeChar(byteAt(text.data, i + 4));
      if (v4 < 0) throw b32Err(i + 4, "base32: invalid character" as u8*);
    }
    if (dataChars >= 7) {
      v5 = decodeChar(byteAt(text.data, i + 5));
      v6 = decodeChar(byteAt(text.data, i + 6));
      if (v5 < 0 || v6 < 0) throw b32Err(i + 5, "base32: invalid character" as u8*);
    }
    if (dataChars == 8) {
      v7 = decodeChar(byteAt(text.data, i + 7));
      if (v7 < 0) throw b32Err(i + 7, "base32: invalid character" as u8*);
    }

    if (pad == 6) {
      if ((v1 & 3) != 0) throw b32Err(i + 1, "base32: non-zero padding bits" as u8*);
      out.writeByte((v0 << 3) | (v1 >> 2));
    } else if (pad == 4) {
      if ((v3 & 15) != 0) throw b32Err(i + 3, "base32: non-zero padding bits" as u8*);
      out.writeByte((v0 << 3) | (v1 >> 2));
      out.writeByte(((v1 & 3) << 6) | (v2 << 1) | (v3 >> 4));
    } else if (pad == 3) {
      if ((v4 & 1) != 0) throw b32Err(i + 4, "base32: non-zero padding bits" as u8*);
      out.writeByte((v0 << 3) | (v1 >> 2));
      out.writeByte(((v1 & 3) << 6) | (v2 << 1) | (v3 >> 4));
      out.writeByte(((v3 & 15) << 4) | (v4 >> 1));
    } else if (pad == 1) {
      if ((v6 & 7) != 0) throw b32Err(i + 6, "base32: non-zero padding bits" as u8*);
      out.writeByte((v0 << 3) | (v1 >> 2));
      out.writeByte(((v1 & 3) << 6) | (v2 << 1) | (v3 >> 4));
      out.writeByte(((v3 & 15) << 4) | (v4 >> 1));
      out.writeByte(((v4 & 1) << 7) | (v5 << 2) | (v6 >> 3));
    } else {
      out.writeByte((v0 << 3) | (v1 >> 2));
      out.writeByte(((v1 & 3) << 6) | (v2 << 1) | (v3 >> 4));
      out.writeByte(((v3 & 15) << 4) | (v4 >> 1));
      out.writeByte(((v4 & 1) << 7) | (v5 << 2) | (v6 >> 3));
      out.writeByte(((v6 & 7) << 5) | v7);
    }
    i += 8;
  }
  return out;
}
