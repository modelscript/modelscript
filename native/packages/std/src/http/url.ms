// SPDX-License-Identifier: AGPL-3.0-or-later
// URL parser, percent-encoding/decoding, and query string helpers (`@modelscript/std/http/url`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";

export struct UrlParts {
  scheme: String;
  host: String;
  port: i32;
  path: String;
  query: String;
  fragment: String;
}

export struct QueryParam {
  key: String;
  value: String;
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function urlErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function toLowerByte(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return ((b as i32) + 32) as u8;
  return b;
}

function asciiEqualIgnoreCase(a: String, b: String): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    if (toLowerByte(strByteAt(a, i)) != toLowerByte(strByteAt(b, i))) return false;
  }
  return true;
}

function isAsciiAlpha(b: u8): bool {
  return (b >= 65u8 && b <= 90u8) || (b >= 97u8 && b <= 122u8);
}

function isAsciiDigit(b: u8): bool {
  return b >= 48u8 && b <= 57u8;
}

function isUnreserved(b: u8): bool {
  return isAsciiAlpha(b) || isAsciiDigit(b) || b == 45u8 || b == 95u8 || b == 46u8 || b == 126u8;
}

function isValidScheme(scheme: String): bool {
  if (scheme.len <= 0) return false;
  if (!isAsciiAlpha(strByteAt(scheme, 0))) return false;
  for (let i: isize = 1; i < scheme.len; i += 1) {
    let b = strByteAt(scheme, i);
    if (!isAsciiAlpha(b) && !isAsciiDigit(b) && b != 43u8 && b != 45u8 && b != 46u8) {
      return false;
    }
  }
  return true;
}

function hexDigitValue(b: u8): i32 {
  if (b >= 48u8 && b <= 57u8) return (b as i32) - 48;
  if (b >= 65u8 && b <= 70u8) return (b as i32) - 55;
  if (b >= 97u8 && b <= 102u8) return (b as i32) - 87;
  return -1;
}

function hexUpperChar(nibble: i32): i32 {
  if (nibble < 10) return 48 + nibble;
  return 55 + nibble;
}

function lastIndexOfByte(v: String, byte: u8): isize {
  let i = v.len - 1;
  while (i >= 0) {
    if (strByteAt(v, i) == byte) return i;
    i -= 1;
  }
  return -1;
}

export function parseUrl(raw: String): UrlParts throws Error {
  let sep = String.fromCString("://" as usize);
  let sepIdx = raw.find(sep);
  if (sepIdx <= 0) {
    throw urlErr(ErrorKind.InvalidInput, "http: missing URL scheme" as u8*);
  }
  let scheme = raw.slice(0, sepIdx);
  if (!isValidScheme(scheme)) {
    throw urlErr(ErrorKind.InvalidInput, "http: invalid URL scheme" as u8*);
  }

  let rest = raw.slice(sepIdx + 3, raw.len);
  let fragment = String.new(0, 0);
  let hashIdx = rest.indexOf(35u8); // '#'
  if (hashIdx >= 0) {
    fragment = rest.slice(hashIdx + 1, rest.len);
    rest = rest.slice(0, hashIdx);
  }

  let query = String.new(0, 0);
  let qIdx = rest.indexOf(63u8); // '?'
  if (qIdx >= 0) {
    query = rest.slice(qIdx + 1, rest.len);
    rest = rest.slice(0, qIdx);
  }

  let authority = rest;
  let path = String.new(0, 0);
  let slashIdx = rest.indexOf(47u8); // '/'
  if (slashIdx >= 0) {
    authority = rest.slice(0, slashIdx);
    path = rest.slice(slashIdx, rest.len);
  }

  if (authority.isEmpty()) {
    throw urlErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  // Strip optional userinfo@ prefix.
  let atIdx = lastIndexOfByte(authority, 64u8); // '@'
  let hostPort = authority.slice(atIdx + 1, authority.len) if atIdx >= 0 else authority;
  if (hostPort.isEmpty()) {
    throw urlErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  let host = hostPort;
  let portStr = String.new(0, 0);
  let hasPort = false;

  if (strByteAt(hostPort, 0) == 91u8) {
    // IPv6 bracketed literal: [::1] or [::1]:8080
    let closeIdx = hostPort.indexOf(93u8); // ']'
    if (closeIdx <= 1) {
      throw urlErr(ErrorKind.InvalidInput, "http: invalid IPv6 host" as u8*);
    }
    host = hostPort.slice(1, closeIdx);
    if (closeIdx + 1 < hostPort.len) {
      if (strByteAt(hostPort, closeIdx + 1) != 58u8) {
        throw urlErr(ErrorKind.InvalidInput, "http: invalid character after IPv6 host" as u8*);
      }
      portStr = hostPort.slice(closeIdx + 2, hostPort.len);
      hasPort = true;
    }
  } else {
    let colonIdx = lastIndexOfByte(hostPort, 58u8); // ':'
    if (colonIdx >= 0) {
      host = hostPort.slice(0, colonIdx);
      portStr = hostPort.slice(colonIdx + 1, hostPort.len);
      hasPort = true;
    }
  }

  if (host.isEmpty()) {
    throw urlErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  let port = -1;
  if (hasPort) {
    if (portStr.isEmpty()) {
      throw urlErr(ErrorKind.InvalidInput, "http: empty URL port" as u8*);
    }
    for (let i: isize = 0; i < portStr.len; i += 1) {
      if (!isAsciiDigit(strByteAt(portStr, i))) {
        throw urlErr(ErrorKind.InvalidInput, "http: invalid URL port" as u8*);
      }
    }
    let parsedPort = parseI64(portStr) catch (e) {
      throw urlErr(ErrorKind.InvalidInput, "http: invalid URL port" as u8*);
    };
    if (parsedPort < (1 as i64) || parsedPort > (65535 as i64)) {
      throw urlErr(ErrorKind.InvalidInput, "http: URL port out of range" as u8*);
    }
    port = parsedPort as i32;
  } else {
    if (asciiEqualIgnoreCase(scheme, String.fromCString("http" as usize))) {
      port = 80;
    } else if (asciiEqualIgnoreCase(scheme, String.fromCString("https" as usize))) {
      port = 443;
    }
  }

  return UrlParts {
    scheme: scheme,
    host: host,
    port: port,
    path: path,
    query: query,
    fragment: fragment,
  };
}

// Percent-encodes bytes outside RFC 3986 unreserved set (`A-Z a-z 0-9 - _ . ~`).
export function urlEncode(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  for (let i: isize = 0; i < s.len; i += 1) {
    let b = strByteAt(s, i);
    if (isUnreserved(b)) {
      buf.writeByte(b as i32);
    } else {
      let v = b as i32;
      buf.writeByte(37); // '%'
      buf.writeByte(hexUpperChar((v >> 4) & 15));
      buf.writeByte(hexUpperChar(v & 15));
    }
  }
  return buf.toView();
}

// Decodes application/x-www-form-urlencoded text (`+` -> space, `%XX` -> byte).
export function urlDecode(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  let i: isize = 0;
  while (i < s.len) {
    let b = strByteAt(s, i);
    if (b == 43u8) {
      buf.writeByte(32);
      i += 1;
    } else if (b == 37u8 && i + 2 < s.len) {
      let hi = hexDigitValue(strByteAt(s, i + 1));
      let lo = hexDigitValue(strByteAt(s, i + 2));
      if (hi >= 0 && lo >= 0) {
        buf.writeByte((hi << 4) | lo);
        i += 3;
      } else {
        buf.writeByte(37);
        i += 1;
      }
    } else {
      buf.writeByte(b as i32);
      i += 1;
    }
  }
  return buf.toView();
}

export function parseQueryString(query: String): Vector<QueryParam> {
  let params = new Vector<QueryParam>(8);
  let q = query;
  if (q.len > 0 && strByteAt(q, 0) == 63u8) {
    q = q.slice(1, q.len);
  }
  if (q.len <= 0) return params;

  let pos: isize = 0;
  while (pos < q.len) {
    let rest = q.slice(pos, q.len);
    let ampRel = rest.indexOf(38u8); // '&'
    let pair = rest.slice(0, ampRel) if ampRel >= 0 else rest;
    if (pair.len > 0) {
      let eqIdx = pair.indexOf(61u8); // '='
      if (eqIdx >= 0) {
        let key = urlDecode(pair.slice(0, eqIdx));
        let val = urlDecode(pair.slice(eqIdx + 1, pair.len));
        params.push(QueryParam { key: key, value: val });
      } else {
        params.push(QueryParam { key: urlDecode(pair), value: String.new(0, 0) });
      }
    }
    if (ampRel < 0) break;
    pos = pos + ampRel + 1;
  }
  return params;
}

export class Url {
  static parse(raw: String): UrlParts throws Error {
    return parseUrl(raw);
  }

  static encode(s: String): String {
    return urlEncode(s);
  }

  static decode(s: String): String {
    return urlDecode(s);
  }

  static parseQuery(query: String): Vector<QueryParam> {
    return parseQueryString(query);
  }
}
