// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy HTTP/1.1 request and response parser and serializer (`@modelscript/std/http`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpStream } from "@modelscript/std/net/tcp";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { parseI64 } from "@modelscript/std/text/parse";

export struct HttpHeader {
  name: String;
  value: String;
}

function toLowerByte(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return ((b as i32) + 32) as u8;
  return b;
}

function asciiEqualIgnoreCase(a: String, b: String): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    if (toLowerByte(a.data[i]) != toLowerByte(b.data[i])) return false;
  }
  return true;
}

function findHeader(headers: Vector<HttpHeader>, name: String): String? {
  for (let i: isize = 0; i < headers.len; i += 1) {
    let h = headers.get(i);
    if (asciiEqualIgnoreCase(h.name, name)) return h.value;
  }
  return null;
}

function hasHeaderNamed(headers: Vector<HttpHeader>, name: String): bool {
  for (let i: isize = 0; i < headers.len; i += 1) {
    if (asciiEqualIgnoreCase(headers.get(i).name, name)) return true;
  }
  return false;
}

function httpErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function isValidHeaderName(name: String): bool {
  if (name.len <= 0) return false;
  for (let i: isize = 0; i < name.len; i += 1) {
    let c = name.data[i] as i32;
    if (c <= 32 || c >= 127) return false;
  }
  return true;
}

function isValidHttpVersion(version: String): bool {
  let prefix = String.fromCString("HTTP/" as usize);
  if (!version.startsWith(prefix)) return false;
  if (version.len < 8) return false;
  // Expect HTTP/d.d
  let major = version.data[5];
  let dot = version.data[6];
  let minor = version.data[7];
  if (version.len != 8) return false;
  if (major < 48u8 || major > 57u8) return false;
  if (dot != 46u8) return false;
  if (minor < 48u8 || minor > 57u8) return false;
  return true;
}

function parseHexChunkSize(line: String): isize throws Error {
  let semi = line.indexOf(59u8);
  let sizeView = line.slice(0, semi) if semi >= 0 else line;
  let trimmed = sizeView.trim();
  if (trimmed.len <= 0) throw httpErr(ErrorKind.InvalidInput, "http: empty chunk size" as u8*);
  let acc: isize = 0;
  for (let i: isize = 0; i < trimmed.len; i += 1) {
    let c = trimmed.data[i] as i32;
    let d = -1;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 65 && c <= 70) d = c - 55;
    else if (c >= 97 && c <= 102) d = c - 87;
    if (d < 0) throw httpErr(ErrorKind.InvalidInput, "http: invalid hex digit in chunk size" as u8*);
    if (acc > 0x07FFFFFF) throw httpErr(ErrorKind.OutOfBounds, "http: chunk size overflow" as u8*);
    acc = (acc << 4) | (d as isize);
  }
  return acc;
}

function decodeChunkedBody(raw: String): String throws Error {
  let crlf = String.fromCString("\r\n" as usize);
  let out = new ByteBuffer(raw.len);
  let pos: isize = 0;
  while (true) {
    if (pos >= raw.len) throw httpErr(ErrorKind.UnexpectedEof, "http: truncated chunked body" as u8*);
    let rest = raw.slice(pos, raw.len);
    let lineEndRel = rest.find(crlf);
    if (lineEndRel < 0) throw httpErr(ErrorKind.UnexpectedEof, "http: missing CRLF after chunk size" as u8*);
    let sizeLine = rest.slice(0, lineEndRel);
    let chunkLen = parseHexChunkSize(sizeLine);
    pos = pos + lineEndRel + 2;
    if (chunkLen == 0) {
      if (pos + 2 > raw.len || raw.data[pos] != 13u8 || raw.data[pos + 1] != 10u8) {
        throw httpErr(ErrorKind.UnexpectedEof, "http: missing terminating CRLF in chunked body" as u8*);
      }
      return out.toView();
    }
    if (pos + chunkLen + 2 > raw.len) {
      throw httpErr(ErrorKind.UnexpectedEof, "http: truncated chunk payload" as u8*);
    }
    out.writeBytes((raw.data as usize + pos as usize) as u8*, chunkLen);
    pos += chunkLen;
    if (raw.data[pos] != 13u8 || raw.data[pos + 1] != 10u8) {
      throw httpErr(ErrorKind.InvalidInput, "http: missing CRLF after chunk payload" as u8*);
    }
    pos += 2;
  }
}

function parseHeadersAndBody(raw: String, headerSectionEnd: isize, firstLineEnd: isize, headers: Vector<HttpHeader>): String throws Error {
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
    for (let vi: isize = 0; vi < value.len; vi += 1) {
      let vc = value.data[vi];
      if (vc == 13u8 || vc == 10u8) {
        throw httpErr(ErrorKind.InvalidInput, "http: header value contains CR/LF" as u8*);
      }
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

export struct HttpRequest {
  method: String;
  target: String;
  version: String;
  headers: Vector<HttpHeader>;
  body: String;

  getHeader(name: String): String? {
    return findHeader(this.headers, name);
  }
}

export struct HttpResponse {
  statusCode: i32;
  reason: String;
  version: String;
  headers: Vector<HttpHeader>;
  body: String;

  getHeader(name: String): String? {
    return findHeader(this.headers, name);
  }
}

export function statusReason(code: i32): String {
  switch (code) {
    case 100: return String.fromCString("Continue" as usize);
    case 101: return String.fromCString("Switching Protocols" as usize);
    case 200: return String.fromCString("OK" as usize);
    case 201: return String.fromCString("Created" as usize);
    case 202: return String.fromCString("Accepted" as usize);
    case 204: return String.fromCString("No Content" as usize);
    case 301: return String.fromCString("Moved Permanently" as usize);
    case 302: return String.fromCString("Found" as usize);
    case 304: return String.fromCString("Not Modified" as usize);
    case 307: return String.fromCString("Temporary Redirect" as usize);
    case 308: return String.fromCString("Permanent Redirect" as usize);
    case 400: return String.fromCString("Bad Request" as usize);
    case 401: return String.fromCString("Unauthorized" as usize);
    case 403: return String.fromCString("Forbidden" as usize);
    case 404: return String.fromCString("Not Found" as usize);
    case 405: return String.fromCString("Method Not Allowed" as usize);
    case 408: return String.fromCString("Request Timeout" as usize);
    case 409: return String.fromCString("Conflict" as usize);
    case 413: return String.fromCString("Payload Too Large" as usize);
    case 415: return String.fromCString("Unsupported Media Type" as usize);
    case 422: return String.fromCString("Unprocessable Entity" as usize);
    case 429: return String.fromCString("Too Many Requests" as usize);
    case 500: return String.fromCString("Internal Server Error" as usize);
    case 501: return String.fromCString("Not Implemented" as usize);
    case 502: return String.fromCString("Bad Gateway" as usize);
    case 503: return String.fromCString("Service Unavailable" as usize);
    case 504: return String.fromCString("Gateway Timeout" as usize);
    default: return String.fromCString("Unknown" as usize);
  }
}

export function parseHttpRequest(raw: String): HttpRequest throws Error {
  let sep = String.fromCString("\r\n\r\n" as usize);
  let headerEnd = raw.find(sep);
  if (headerEnd < 0) throw httpErr(ErrorKind.InvalidInput, "http: missing CRLFCRLF terminator" as u8*);

  let crlf = String.fromCString("\r\n" as usize);
  let lineEnd = raw.slice(0, headerEnd).find(crlf);
  let reqLineEnd = lineEnd if lineEnd >= 0 else headerEnd;
  let reqLine = raw.slice(0, reqLineEnd);

  let sp1 = reqLine.indexOf(32u8);
  if (sp1 <= 0) throw httpErr(ErrorKind.InvalidInput, "http: malformed request line" as u8*);
  let afterMethod = reqLine.slice(sp1 + 1, reqLine.len);
  let sp2 = afterMethod.indexOf(32u8);
  if (sp2 <= 0) throw httpErr(ErrorKind.InvalidInput, "http: malformed request line" as u8*);

  let method = reqLine.slice(0, sp1);
  let target = afterMethod.slice(0, sp2);
  let version = afterMethod.slice(sp2 + 1, afterMethod.len);
  if (!isValidHeaderName(method)) throw httpErr(ErrorKind.InvalidInput, "http: invalid request method" as u8*);
  if (target.isEmpty() || target.indexOf(32u8) >= 0) throw httpErr(ErrorKind.InvalidInput, "http: invalid request target" as u8*);
  if (!isValidHttpVersion(version)) throw httpErr(ErrorKind.InvalidInput, "http: invalid HTTP version" as u8*);

  let headers = new Vector<HttpHeader>(8);
  let body = parseHeadersAndBody(raw, headerEnd, reqLineEnd, headers);
  return HttpRequest {
    method: method,
    target: target,
    version: version,
    headers: headers,
    body: body,
  };
}

export function parseHttpResponse(raw: String): HttpResponse throws Error {
  let sep = String.fromCString("\r\n\r\n" as usize);
  let headerEnd = raw.find(sep);
  if (headerEnd < 0) throw httpErr(ErrorKind.InvalidInput, "http: missing CRLFCRLF terminator" as u8*);

  let crlf = String.fromCString("\r\n" as usize);
  let lineEnd = raw.slice(0, headerEnd).find(crlf);
  let statusLineEnd = lineEnd if lineEnd >= 0 else headerEnd;
  let statusLine = raw.slice(0, statusLineEnd);

  let sp1 = statusLine.indexOf(32u8);
  if (sp1 <= 0) throw httpErr(ErrorKind.InvalidInput, "http: malformed status line" as u8*);
  let version = statusLine.slice(0, sp1);
  if (!isValidHttpVersion(version)) throw httpErr(ErrorKind.InvalidInput, "http: invalid HTTP version" as u8*);

  let afterVersion = statusLine.slice(sp1 + 1, statusLine.len);
  let sp2 = afterVersion.indexOf(32u8);
  let codeText = afterVersion.slice(0, sp2) if sp2 >= 0 else afterVersion;
  let reason = afterVersion.slice(sp2 + 1, afterVersion.len) if sp2 >= 0 else String.new(0, 0);

  if (codeText.len != 3) throw httpErr(ErrorKind.InvalidInput, "http: invalid status code" as u8*);
  let codeWide = parseI64(codeText) catch (e) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid status code" as u8*);
  };
  let statusCode = codeWide as i32;
  if (statusCode < 100 || statusCode > 599) throw httpErr(ErrorKind.InvalidInput, "http: status code out of range" as u8*);

  let headers = new Vector<HttpHeader>(8);
  let body = parseHeadersAndBody(raw, headerEnd, statusLineEnd, headers);
  return HttpResponse {
    statusCode: statusCode,
    reason: reason,
    version: version,
    headers: headers,
    body: body,
  };
}

export function formatHttpRequest(req: HttpRequest): String {
  let buf = new ByteBuffer(128 + req.body.len);
  let version = req.version if !req.version.isEmpty() else String.fromCString("HTTP/1.1" as usize);
  buf.writeView(req.method);
  buf.writeByte(32);
  buf.writeView(req.target);
  buf.writeByte(32);
  buf.writeView(version);
  buf.writeString("\r\n" as u8*);

  for (let i: isize = 0; i < req.headers.len; i += 1) {
    let h = req.headers.get(i);
    buf.writeView(h.name);
    buf.writeString(": " as u8*);
    buf.writeView(h.value);
    buf.writeString("\r\n" as u8*);
  }

  let clName = String.fromCString("Content-Length" as usize);
  if (req.body.len > 0 && !hasHeaderNamed(req.headers, clName)) {
    buf.writeString("Content-Length: " as u8*);
    buf.writeDecimalI64(req.body.len as i64);
    buf.writeString("\r\n" as u8*);
  }

  buf.writeString("\r\n" as u8*);
  if (req.body.len > 0) buf.writeView(req.body);
  return buf.toView();
}

export function formatHttpResponse(res: HttpResponse): String {
  let buf = new ByteBuffer(128 + res.body.len);
  let version = res.version if !res.version.isEmpty() else String.fromCString("HTTP/1.1" as usize);
  let reason = res.reason if !res.reason.isEmpty() else statusReason(res.statusCode);
  buf.writeView(version);
  buf.writeByte(32);
  buf.writeDecimalI32(res.statusCode);
  buf.writeByte(32);
  buf.writeView(reason);
  buf.writeString("\r\n" as u8*);

  for (let i: isize = 0; i < res.headers.len; i += 1) {
    let h = res.headers.get(i);
    buf.writeView(h.name);
    buf.writeString(": " as u8*);
    buf.writeView(h.value);
    buf.writeString("\r\n" as u8*);
  }

  let clName = String.fromCString("Content-Length" as usize);
  if (res.body.len > 0 && !hasHeaderNamed(res.headers, clName)) {
    buf.writeString("Content-Length: " as u8*);
    buf.writeDecimalI64(res.body.len as i64);
    buf.writeString("\r\n" as u8*);
  }

  buf.writeString("\r\n" as u8*);
  if (res.body.len > 0) buf.writeView(res.body);
  return buf.toView();
}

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

function isAsciiAlpha(b: u8): bool {
  return (b >= 65u8 && b <= 90u8) || (b >= 97u8 && b <= 122u8);
}

function isAsciiDigit(b: u8): bool {
  return b >= 48u8 && b <= 57u8;
}

function isValidScheme(scheme: String): bool {
  if (scheme.len <= 0) return false;
  if (!isAsciiAlpha(scheme.data[0])) return false;
  for (let i: isize = 1; i < scheme.len; i += 1) {
    let b = scheme.data[i];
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

function lastIndexOfByte(v: String, byte: u8): isize {
  let i = v.len - 1;
  while (i >= 0) {
    if (v.data[i] == byte) return i;
    i -= 1;
  }
  return -1;
}

export function parseUrl(raw: String): UrlParts throws Error {
  let sep = String.fromCString("://" as usize);
  let sepIdx = raw.find(sep);
  if (sepIdx <= 0) {
    throw httpErr(ErrorKind.InvalidInput, "http: missing URL scheme" as u8*);
  }
  let scheme = raw.slice(0, sepIdx);
  if (!isValidScheme(scheme)) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid URL scheme" as u8*);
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
    throw httpErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  // Strip optional userinfo@ prefix.
  let atIdx = lastIndexOfByte(authority, 64u8); // '@'
  let hostPort = authority.slice(atIdx + 1, authority.len) if atIdx >= 0 else authority;
  if (hostPort.isEmpty()) {
    throw httpErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  let host = hostPort;
  let portStr = String.new(0, 0);
  let hasPort = false;

  if (hostPort.data[0] == 91u8) {
    // IPv6 bracketed literal: [::1] or [::1]:8080
    let closeIdx = hostPort.indexOf(93u8); // ']'
    if (closeIdx <= 1) {
      throw httpErr(ErrorKind.InvalidInput, "http: invalid IPv6 host" as u8*);
    }
    host = hostPort.slice(1, closeIdx);
    if (closeIdx + 1 < hostPort.len) {
      if (hostPort.data[closeIdx + 1] != 58u8) {
        throw httpErr(ErrorKind.InvalidInput, "http: invalid character after IPv6 host" as u8*);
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
    throw httpErr(ErrorKind.InvalidInput, "http: missing URL host" as u8*);
  }

  let port = -1;
  if (hasPort) {
    if (portStr.isEmpty()) {
      throw httpErr(ErrorKind.InvalidInput, "http: empty URL port" as u8*);
    }
    for (let i: isize = 0; i < portStr.len; i += 1) {
      if (!isAsciiDigit(portStr.data[i])) {
        throw httpErr(ErrorKind.InvalidInput, "http: invalid URL port" as u8*);
      }
    }
    let parsedPort = parseI64(portStr) catch (e) {
      throw httpErr(ErrorKind.InvalidInput, "http: invalid URL port" as u8*);
    };
    if (parsedPort < (1 as i64) || parsedPort > (65535 as i64)) {
      throw httpErr(ErrorKind.InvalidInput, "http: URL port out of range" as u8*);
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

// Decodes application/x-www-form-urlencoded text (`+` -> space, `%XX` -> byte).
export function urlDecode(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len);
  let i: isize = 0;
  while (i < s.len) {
    let b = s.data[i];
    if (b == 43u8) {
      buf.writeByte(32);
      i += 1;
    } else if (b == 37u8 && i + 2 < s.len) {
      let hi = hexDigitValue(s.data[i + 1]);
      let lo = hexDigitValue(s.data[i + 2]);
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
  if (q.len > 0 && q.data[0] == 63u8) {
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
    while (hLen > 0 && (hexPart.data[hLen - 1] == 32u8 || hexPart.data[hLen - 1] == 9u8)) {
      hLen -= 1;
    }
    hexPart = hexPart.slice(0, hLen);
    if (hexPart.isEmpty()) {
      throw httpErr(ErrorKind.InvalidInput, "http: empty chunk size" as u8*);
    }

    let chunkSize: isize = 0;
    for (let i: isize = 0; i < hexPart.len; i += 1) {
      let d = hexDigitValue(hexPart.data[i]);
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
    if (body.data[pos + chunkSize] != 13u8 || body.data[pos + chunkSize + 1] != 10u8) {
      throw httpErr(ErrorKind.InvalidInput, "http: missing CRLF after chunk data" as u8*);
    }
    pos = pos + chunkSize + 2;
  }
}

// Returns true if `s` contains CR (0x0D) or LF (0x0A) bytes (CRLF-injection guard).
export function containsCrLf(s: String): bool {
  for (let i: isize = 0; i < s.len; i += 1) {
    let b = s.data[i];
    if (b == 13u8 || b == 10u8) return true;
  }
  return false;
}

// Builds a validated HTTP/1.1 wire request string with `Host`, optional `Content-Type`,
// and `Connection: close`. Rejects CR/LF injection in header/request-line fields.
export function buildHttpRequest(
  method: String,
  host: String,
  path: String,
  contentType: String,
  body: String
): String throws Error {
  if (method.isEmpty() || containsCrLf(method) || method.indexOf(32u8) >= 0) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid request method" as u8*);
  }
  if (host.isEmpty() || containsCrLf(host)) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid Host header" as u8*);
  }
  if (containsCrLf(path) || path.indexOf(32u8) >= 0) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid request path" as u8*);
  }
  if (containsCrLf(contentType)) {
    throw httpErr(ErrorKind.InvalidInput, "http: invalid Content-Type header" as u8*);
  }
  let target = path if !path.isEmpty() else String.fromCString("/" as usize);
  let headers = new Vector<HttpHeader>(4);
  headers.push(HttpHeader { name: String.fromCString("Host" as usize), value: host });
  if (!contentType.isEmpty()) {
    headers.push(HttpHeader { name: String.fromCString("Content-Type" as usize), value: contentType });
  }
  headers.push(HttpHeader {
    name: String.fromCString("Connection" as usize),
    value: String.fromCString("close" as usize),
  });
  return formatHttpRequest(HttpRequest {
    method: method,
    target: target,
    version: String.fromCString("HTTP/1.1" as usize),
    headers: headers,
    body: body,
  });
}

// Performs an HTTP/1.1 request over a TCP connection, reading until peer close and
// parsing via `parseHttpResponse` (enforces CL+TE smuggling rejection and chunk decoding).
@alloc(ManualScratch)
export function httpRequestOverTcp(
  address: SocketAddress,
  host: String,
  method: String,
  path: String,
  contentType: String,
  body: String
): HttpResponse throws Error {
  let wire = buildHttpRequest(method, host, path, contentType, body);
  let stream = TcpStream.connect(address);
  let respBuf = new ByteBuffer(4096);
  let mark = scratchMark();
  let chunkCap: usize = 4096;
  let chunk = scratchAlloc(chunkCap) as u8*;
  try {
    let sent: isize = 0;
    while (sent < wire.len) {
      let n = stream.write(((wire.data as usize) + (sent as usize)) as u8*, (wire.len - sent) as usize);
      if (n <= 0) {
        throw httpErr(ErrorKind.BrokenPipe, "http: short write on TCP stream" as u8*);
      }
      sent += n as isize;
    }
    while (true) {
      let n = stream.read(chunk, chunkCap);
      if (n == 0) break;
      respBuf.writeBytes(chunk, n as isize);
    }
  } finally {
    scratchReset(mark);
    stream.close() catch (_ce) {};
  }
  return parseHttpResponse(respBuf.toView());
}

export function httpGet(address: SocketAddress, host: String, path: String): HttpResponse throws Error {
  return httpRequestOverTcp(
    address,
    host,
    String.fromCString("GET" as usize),
    path,
    String.new(0, 0),
    String.new(0, 0)
  );
}

export function httpPost(
  address: SocketAddress,
  host: String,
  path: String,
  contentType: String,
  body: String
): HttpResponse throws Error {
  return httpRequestOverTcp(address, host, String.fromCString("POST" as usize), path, contentType, body);
}
