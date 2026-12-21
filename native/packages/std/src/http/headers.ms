// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 header representation, CRLF-injection guards, and chunked body decoder (`@modelscript/std/http/headers`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";

export struct HttpHeader {
  name: String;
  value: String;
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

export function httpErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function toLowerByte(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return ((b as i32) + 32) as u8;
  return b;
}

function hexDigitValue(b: u8): i32 {
  if (b >= 48u8 && b <= 57u8) return (b as i32) - 48;
  if (b >= 65u8 && b <= 70u8) return (b as i32) - 55;
  if (b >= 97u8 && b <= 102u8) return (b as i32) - 87;
  return -1;
}

export function asciiEqualIgnoreCase(a: String, b: String): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    if (toLowerByte(strByteAt(a, i)) != toLowerByte(strByteAt(b, i))) return false;
  }
  return true;
}

export function findHeader(headers: Vector<HttpHeader>, name: String): String? {
  for (let i: isize = 0; i < headers.len; i += 1) {
    let h = headers.get(i);
    if (asciiEqualIgnoreCase(h.name, name)) return h.value;
  }
  return null;
}

export function hasHeaderNamed(headers: Vector<HttpHeader>, name: String): bool {
  for (let i: isize = 0; i < headers.len; i += 1) {
    if (asciiEqualIgnoreCase(headers.get(i).name, name)) return true;
  }
  return false;
}

// Returns true if `s` contains CR (0x0D) or LF (0x0A) bytes (CRLF-injection guard).
export function containsCrLf(s: String): bool {
  for (let i: isize = 0; i < s.len; i += 1) {
    let b = strByteAt(s, i);
    if (b == 13u8 || b == 10u8) return true;
  }
  return false;
}

export function isValidHeaderName(name: String): bool {
  if (name.len <= 0) return false;
  for (let i: isize = 0; i < name.len; i += 1) {
    let c = strByteAt(name, i) as i32;
    if (c <= 32 || c >= 127) return false;
  }
  return true;
}

export function isValidHttpVersion(version: String): bool {
  let prefix = String.fromCString("HTTP/" as usize);
  if (!version.startsWith(prefix)) return false;
  if (version.len != 8) return false;
  // Expect HTTP/d.d
  let major = strByteAt(version, 5);
  let dot = strByteAt(version, 6);
  let minor = strByteAt(version, 7);
  if (major < 48u8 || major > 57u8) return false;
  if (dot != 46u8) return false;
  if (minor < 48u8 || minor > 57u8) return false;
  return true;
}

export class HttpHeaders {
  entries: Vector<HttpHeader>;

  constructor(initCap: isize = 8) {
    this.entries = new Vector<HttpHeader>(initCap);
  }

  static fromVector(headers: Vector<HttpHeader>): HttpHeaders {
    let hh = new HttpHeaders(headers.len);
    hh.entries = headers;
    return hh;
  }

  get(name: String): String? {
    return findHeader(this.entries, name);
  }

  has(name: String): bool {
    return hasHeaderNamed(this.entries, name);
  }

  // Inserts or replaces a header case-insensitively. Rejects names/values containing CR/LF.
  set(name: String, value: String): void {
    if (!isValidHeaderName(name) || containsCrLf(name) || containsCrLf(value)) {
      return;
    }
    for (let i: isize = 0; i < this.entries.len; i += 1) {
      let existing = this.entries.get(i);
      if (asciiEqualIgnoreCase(existing.name, name)) {
        this.entries.set(i, HttpHeader { name: name, value: value });
        return;
      }
    }
    this.entries.push(HttpHeader { name: name, value: value });
  }

  items(): Vector<HttpHeader> {
    return this.entries;
  }

  len(): isize {
    return this.entries.len;
  }

  static containsCrLf(s: String): bool {
    return containsCrLf(s);
  }
}

// RFC 9112 chunked transfer-coding decoder.
export function decodeChunkedBody(body: String): String throws Error {
  let crlf = String.fromCString("\r\n" as usize);
  let out = new ByteBuffer(body.len);
  let pos: isize = 0;

  while (true) {
    let rest = body.slice(pos, body.len);
    let lineEndRel = rest.find(crlf);
    if (lineEndRel < 0) {
      throw httpErr(ErrorKind.InvalidInput, "http: unterminated chunk size line" as u8*);
    }

    let sizeLine = rest.slice(0, lineEndRel);
    let semiIdx = sizeLine.indexOf(59u8); // ';' chunk extension
    let hexPart = sizeLine.slice(0, semiIdx) if semiIdx >= 0 else sizeLine;
    // Strip optional trailing OWS (space/tab)
    let hLen = hexPart.len;
    while (hLen > 0 && (strByteAt(hexPart, hLen - 1) == 32u8 || strByteAt(hexPart, hLen - 1) == 9u8)) {
      hLen -= 1;
    }
    hexPart = hexPart.slice(0, hLen);
    if (hexPart.isEmpty()) {
      throw httpErr(ErrorKind.InvalidInput, "http: empty chunk size" as u8*);
    }

    let chunkSize: isize = 0;
    for (let i: isize = 0; i < hexPart.len; i += 1) {
      let d = hexDigitValue(strByteAt(hexPart, i));
      if (d < 0) {
        throw httpErr(ErrorKind.InvalidInput, "http: invalid hex digit in chunk size" as u8*);
      }
      if (chunkSize > ((body.len - pos) >> 4) + 1) {
        throw httpErr(ErrorKind.InvalidInput, "http: chunk size exceeds body length" as u8*);
      }
      chunkSize = (chunkSize << 4) | (d as isize);
    }

    pos = pos + lineEndRel + 2;

    if (chunkSize == 0) {
      let trailer = body.slice(pos, body.len);
      if (trailer.startsWith(crlf)) {
        return out.toView();
      }
      let crlfCrlf = String.fromCString("\r\n\r\n" as usize);
      if (trailer.find(crlfCrlf) >= 0) {
        return out.toView();
      }
      throw httpErr(ErrorKind.InvalidInput, "http: missing terminating CRLF after final chunk" as u8*);
    }

    if (pos + chunkSize + 2 > body.len) {
      throw httpErr(ErrorKind.UnexpectedEof, "http: truncated chunk data" as u8*);
    }
    out.writeView(body.slice(pos, pos + chunkSize));
    if (strByteAt(body, pos + chunkSize) != 13u8 || strByteAt(body, pos + chunkSize + 1) != 10u8) {
      throw httpErr(ErrorKind.InvalidInput, "http: missing CRLF after chunk data" as u8*);
    }
    pos = pos + chunkSize + 2;
  }
}

export function parseHeadersAndBody(
  raw: String,
  headerSectionEnd: isize,
  firstLineEnd: isize,
  headers: Vector<HttpHeader>
): String throws Error {
  let crlf = String.fromCString("\r\n" as usize);
  let pos = firstLineEnd + 2;
  let clName = String.fromCString("Content-Length" as usize);
  let teName = String.fromCString("Transfer-Encoding" as usize);
  let clCount: i32 = 0;
  let teCount: i32 = 0;
  let teValue = String.new(0, 0);

  while (pos < headerSectionEnd) {
    let rest = raw.slice(pos, headerSectionEnd);
    let lineEndRel = rest.find(crlf);
    let line = rest.slice(0, lineEndRel) if lineEndRel >= 0 else rest;
    let colon = line.indexOf(58u8);
    if (colon <= 0) throw httpErr(ErrorKind.InvalidInput, "http: malformed header line" as u8*);
    let name = line.slice(0, colon);
    if (!isValidHeaderName(name)) throw httpErr(ErrorKind.InvalidInput, "http: invalid header name" as u8*);
    let value = line.slice(colon + 1, line.len).trim();
    if (containsCrLf(value)) {
      throw httpErr(ErrorKind.InvalidInput, "http: header value contains CR/LF" as u8*);
    }
    if (asciiEqualIgnoreCase(name, clName)) clCount += 1;
    if (asciiEqualIgnoreCase(name, teName)) {
      teCount += 1;
      teValue = value;
    }
    headers.push(HttpHeader { name: name, value: value });
    if (lineEndRel < 0) break;
    pos = pos + lineEndRel + 2;
  }

  // RFC 9112 §6.3 smuggling rejection
  if (clCount > 0 && teCount > 0) {
    throw httpErr(ErrorKind.InvalidInput, "http: smuggling rejected (both Content-Length and Transfer-Encoding)" as u8*);
  }
  if (clCount > 1) {
    throw httpErr(ErrorKind.InvalidInput, "http: duplicate Content-Length header" as u8*);
  }

  let bodyStart = headerSectionEnd + 4;
  let remaining = raw.slice(bodyStart, raw.len);
  if (teCount > 0) {
    if (teCount > 1 || !asciiEqualIgnoreCase(teValue, String.fromCString("chunked" as usize))) {
      throw httpErr(ErrorKind.InvalidInput, "http: unsupported Transfer-Encoding" as u8*);
    }
    return decodeChunkedBody(remaining);
  }
  let clVal = findHeader(headers, clName);
  if (clVal != null) {
    let cl = parseI64(clVal) catch (e) {
      throw httpErr(ErrorKind.InvalidInput, "http: invalid Content-Length" as u8*);
    };
    if (cl < (0 as i64)) throw httpErr(ErrorKind.InvalidInput, "http: negative Content-Length" as u8*);
    if ((remaining.len as i64) < cl) {
      throw httpErr(ErrorKind.UnexpectedEof, "http: body shorter than Content-Length" as u8*);
    }
    return remaining.slice(0, cl as isize);
  }
  return remaining;
}
