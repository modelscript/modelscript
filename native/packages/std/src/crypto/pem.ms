// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 7468 PEM encoder and decoder (`@modelscript/std/crypto/pem`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { base64Decode, base64Encode } from "@modelscript/std/encoding/base64";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export struct PemBlock {
  label: String;
  data: ByteBuffer;

  toView(): String {
    return this.data.toView();
  }
}

function pemErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function isWs(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 13u8 || c == 10u8;
}

function byteAt(p: u8*, idx: isize): u8 {
  unsafe {
    return p[idx];
  }
}

function ptrAdd(p: u8*, off: isize): u8* {
  unsafe {
    return ((p as usize) + (off as usize)) as u8*;
  }
}

function startsWithAt(text: String, pos: isize, end: isize, prefix: u8*, prefixLen: isize): bool {
  if (end - pos < prefixLen) return false;
  for (let i: isize = 0; i < prefixLen; i += 1) {
    if (byteAt(text.data, pos + i) != byteAt(prefix, i)) return false;
  }
  return true;
}

function endsWithAt(text: String, pos: isize, end: isize, suffix: u8*, suffixLen: isize): bool {
  if (end - pos < suffixLen) return false;
  let base = end - suffixLen;
  for (let i: isize = 0; i < suffixLen; i += 1) {
    if (byteAt(text.data, base + i) != byteAt(suffix, i)) return false;
  }
  return true;
}

// RFC 7468: Parses all PEM-encoded blocks from `text`.
export function parsePem(text: String): Vector<PemBlock> throws Error {
  let blocks = new Vector<PemBlock>(4);
  let n = text.len;
  let pos: isize = 0;
  let beginPrefix = "-----BEGIN " as u8*;
  let endPrefix = "-----END " as u8*;
  let dashes = "-----" as u8*;

  let inBlock = false;
  let curLabel = String.new(0, 0);
  let b64Buf = new ByteBuffer(256);

  while (pos < n) {
    let lineStart = pos;
    while (pos < n && byteAt(text.data, pos) != 10u8) pos += 1;
    let lineEnd = pos;
    if (pos < n && byteAt(text.data, pos) == 10u8) pos += 1;

    // Trim leading/trailing ASCII whitespace on the line
    while (lineStart < lineEnd && isWs(byteAt(text.data, lineStart))) lineStart += 1;
    while (lineEnd > lineStart && isWs(byteAt(text.data, lineEnd - 1))) lineEnd -= 1;
    if (lineStart == lineEnd) continue;

    if (!inBlock) {
      if (startsWithAt(text, lineStart, lineEnd, beginPrefix, 11) && endsWithAt(text, lineStart, lineEnd, dashes, 5)) {
        let lblStart = lineStart + 11;
        let lblEnd = lineEnd - 5;
        if (lblEnd <= lblStart) {
          throw pemErr(lineStart, "pem: empty BEGIN label" as u8*);
        }
        curLabel = String.fromBytes(ptrAdd(text.data, lblStart), lblEnd - lblStart);
        b64Buf.clear();
        inBlock = true;
      }
    } else {
      if (startsWithAt(text, lineStart, lineEnd, endPrefix, 9) && endsWithAt(text, lineStart, lineEnd, dashes, 5)) {
        let lblStart = lineStart + 9;
        let lblEnd = lineEnd - 5;
        let endLabel = String.fromBytes(ptrAdd(text.data, lblStart), lblEnd - lblStart);
        if (!endLabel.equals(curLabel)) {
          throw pemErr(lineStart, "pem: mismatched END label" as u8*);
        }
        let decoded = base64Decode(b64Buf.toView());
        blocks.push(PemBlock { label: curLabel, data: decoded });
        inBlock = false;
      } else {
        // Strip internal whitespace inside base64 payload lines
        for (let i: isize = lineStart; i < lineEnd; i += 1) {
          let c = byteAt(text.data, i);
          if (!isWs(c)) {
            b64Buf.writeByte(c as i32);
          }
        }
      }
    }
  }

  if (inBlock) {
    throw pemErr(n, "pem: unterminated PEM block" as u8*);
  }

  return blocks;
}

// RFC 7468: Encodes raw bytes as a PEM block with 64-character base64 line wrapping.
export function encodePem(label: String, data: u8*, len: isize): String {
  let actualLen: isize = len if (len > 0 && (data as usize) != 0) else 0;
  let b64 = base64Encode(data, actualLen);
  let out = new ByteBuffer(32 + label.len * 2 + b64.len + (b64.len / 64) + 8);
  out.writeString("-----BEGIN " as u8*);
  out.writeView(label);
  out.writeString("-----\n" as u8*);

  let i: isize = 0;
  while (i < b64.len) {
    let take = b64.len - i;
    if (take > 64) take = 64;
    out.writeBytes(ptrAdd(b64.data, i), take);
    out.writeByte(10); // '\n'
    i += take;
  }

  out.writeString("-----END " as u8*);
  out.writeView(label);
  out.writeString("-----\n" as u8*);
  return out.toView();
}
