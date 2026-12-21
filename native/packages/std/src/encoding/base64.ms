// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 4648 Standard Base64 and URL-safe Base64 without padding (`@modelscript/std/encoding/base64`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function b64Err(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function encodeImpl(data: u8*, len: isize, alpha: u8*, pad: bool): String {
  if (len <= 0 || (data as usize) == 0) return String.new(0, 0);
  let out = new ByteBuffer(((len + 2) / 3) * 4);
  let i: isize = 0;
  while (i + 3 <= len) {
    unsafe {
      let b0 = data[i] as i32;
      let b1 = data[i + 1] as i32;
      let b2 = data[i + 2] as i32;
      out.writeByte(alpha[(b0 >> 2) & 63] as i32);
      out.writeByte(alpha[((b0 & 3) << 4) | ((b1 >> 4) & 15)] as i32);
      out.writeByte(alpha[((b1 & 15) << 2) | ((b2 >> 6) & 3)] as i32);
      out.writeByte(alpha[b2 & 63] as i32);
    }
    i += 3;
  }
  let rem = len - i;
  if (rem == 1) {
    unsafe {
      let b0 = data[i] as i32;
      out.writeByte(alpha[(b0 >> 2) & 63] as i32);
      out.writeByte(alpha[(b0 & 3) << 4] as i32);
    }
    if (pad) {
      out.writeByte(61);
      out.writeByte(61);
    }
  } else if (rem == 2) {
    unsafe {
      let b0 = data[i] as i32;
      let b1 = data[i + 1] as i32;
      out.writeByte(alpha[(b0 >> 2) & 63] as i32);
      out.writeByte(alpha[((b0 & 3) << 4) | ((b1 >> 4) & 15)] as i32);
      out.writeByte(alpha[(b1 & 15) << 2] as i32);
    }
    if (pad) out.writeByte(61);
  }
  return out.toView();
}

function decodeChar(c: u8, urlSafe: bool): i32 {
  let ch = c as i32;
  if (ch >= 65 && ch <= 90) return ch - 65;       // A-Z
  if (ch >= 97 && ch <= 122) return ch - 71;      // a-z
  if (ch >= 48 && ch <= 57) return ch + 4;        // 0-9
  if (urlSafe) {
    if (ch == 45) return 62; // '-'
    if (ch == 95) return 63; // '_'
  } else {
    if (ch == 43) return 62; // '+'
    if (ch == 47) return 63; // '/'
  }
  return -1;
}

function decodeImpl(text: String, urlSafe: bool): ByteBuffer throws Error {
  let n = text.len;
  if (n == 0) return new ByteBuffer(0);
  if (!urlSafe && (n & 3) != 0) {
    throw b64Err(n, "base64: input length must be a multiple of 4" as u8*);
  }
  if (urlSafe && (n & 3) == 1) {
    throw b64Err(n, "base64url: invalid unpadded length" as u8*);
  }

  let out = new ByteBuffer(((n + 3) / 4) * 3);
  let i: isize = 0;
  while (i < n) {
    let rem = n - i;
    if (rem >= 4) {
      let c0 = byteAt(text.data, i);
      let c1 = byteAt(text.data, i + 1);
      let c2 = byteAt(text.data, i + 2);
      let c3 = byteAt(text.data, i + 3);
      let v0 = decodeChar(c0, urlSafe);
      let v1 = decodeChar(c1, urlSafe);
      if (v0 < 0 || v1 < 0) throw b64Err(i, "base64: invalid character" as u8*);
      let p2 = (!urlSafe) && c2 == 61u8;
      let p3 = (!urlSafe) && c3 == 61u8;
      if (p2 && !p3) throw b64Err(i + 2, "base64: invalid padding" as u8*);
      if ((p2 || p3) && i + 4 != n) throw b64Err(i + 2, "base64: padding before end of input" as u8*);

      out.writeByte((v0 << 2) | (v1 >> 4));
      if (p2) {
        if ((v1 & 15) != 0) throw b64Err(i + 1, "base64: non-zero padding bits" as u8*);
      } else {
        let v2 = decodeChar(c2, urlSafe);
        if (v2 < 0) throw b64Err(i + 2, "base64: invalid character" as u8*);
        out.writeByte(((v1 & 15) << 4) | (v2 >> 2));
        if (p3) {
          if ((v2 & 3) != 0) throw b64Err(i + 2, "base64: non-zero padding bits" as u8*);
        } else {
          let v3 = decodeChar(c3, urlSafe);
          if (v3 < 0) throw b64Err(i + 3, "base64: invalid character" as u8*);
          out.writeByte(((v2 & 3) << 6) | v3);
        }
      }
      i += 4;
    } else if (rem == 2) {
      let v0 = decodeChar(byteAt(text.data, i), urlSafe);
      let v1 = decodeChar(byteAt(text.data, i + 1), urlSafe);
      if (v0 < 0 || v1 < 0) throw b64Err(i, "base64url: invalid character" as u8*);
      if ((v1 & 15) != 0) throw b64Err(i + 1, "base64url: non-zero padding bits" as u8*);
      out.writeByte((v0 << 2) | (v1 >> 4));
      i += 2;
    } else if (rem == 3) {
      let v0 = decodeChar(byteAt(text.data, i), urlSafe);
      let v1 = decodeChar(byteAt(text.data, i + 1), urlSafe);
      let v2 = decodeChar(byteAt(text.data, i + 2), urlSafe);
      if (v0 < 0 || v1 < 0 || v2 < 0) throw b64Err(i, "base64url: invalid character" as u8*);
      if ((v2 & 3) != 0) throw b64Err(i + 2, "base64url: non-zero padding bits" as u8*);
      out.writeByte((v0 << 2) | (v1 >> 4));
      out.writeByte(((v1 & 15) << 4) | (v2 >> 2));
      i += 3;
    } else {
      throw b64Err(i, "base64url: invalid trailing byte" as u8*);
    }
  }
  return out;
}

export function base64Encode(data: u8*, len: isize): String {
  return encodeImpl(data, len, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/" as u8*, true);
}

export function base64Decode(text: String): ByteBuffer throws Error {
  return decodeImpl(text, false);
}

export function base64UrlEncode(data: u8*, len: isize): String {
  return encodeImpl(data, len, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" as u8*, false);
}

export function base64UrlDecode(text: String): ByteBuffer throws Error {
  return decodeImpl(text, true);
}
