// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy HTTP/1.1 request and response parser and serializer (`@modelscript/std/http`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { parseI64 } from "@modelscript/std/text/parse";

export struct HttpHeader {
  name: StringView;
  value: StringView;
}

function toLowerByte(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return ((b as i32) + 32) as u8;
  return b;
}

function asciiEqualIgnoreCase(a: StringView, b: StringView): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    if (toLowerByte(a.data[i]) != toLowerByte(b.data[i])) return false;
  }
  return true;
}

function findHeader(headers: Vector<HttpHeader>, name: StringView): StringView? {
  for (let i: isize = 0; i < headers.len; i += 1) {
    let h = headers.get(i);
    if (asciiEqualIgnoreCase(h.name, name)) return h.value;
  }
  return null;
}

function hasHeaderNamed(headers: Vector<HttpHeader>, name: StringView): bool {
  for (let i: isize = 0; i < headers.len; i += 1) {
    if (asciiEqualIgnoreCase(headers.get(i).name, name)) return true;
  }
  return false;
}

function httpErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, StringView.fromCString(msg as usize));
}

function isValidHeaderName(name: StringView): bool {
  if (name.len <= 0) return false;
  for (let i: isize = 0; i < name.len; i += 1) {
    let c = name.data[i] as i32;
    if (c <= 32 || c >= 127) return false;
  }
  return true;
}

function isValidHttpVersion(version: StringView): bool {
  let prefix = StringView.fromCString("HTTP/" as usize);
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

function parseHeadersAndBody(raw: StringView, headerSectionEnd: isize, firstLineEnd: isize, headers: Vector<HttpHeader>): StringView throws Error {
  let crlf = StringView.fromCString("\r\n" as usize);
  let pos = firstLineEnd + 2;

  while (pos < headerSectionEnd) {
    let rest = raw.slice(pos, headerSectionEnd);
    let lineEndRel = rest.find(crlf);
    let line = rest.slice(0, lineEndRel) if lineEndRel >= 0 else rest;
    let colon = line.indexOf(58u8);
    if (colon <= 0) throw httpErr(ErrorKind.InvalidInput, "http: malformed header line" as u8*);
    let name = line.slice(0, colon);
    if (!isValidHeaderName(name)) throw httpErr(ErrorKind.InvalidInput, "http: invalid header name" as u8*);
    let value = line.slice(colon + 1, line.len).trim();
    headers.push(HttpHeader { name: name, value: value });
    if (lineEndRel < 0) break;
    pos = pos + lineEndRel + 2;
  }

  let bodyStart = headerSectionEnd + 4;
  let remaining = raw.slice(bodyStart, raw.len);
  let clName = StringView.fromCString("Content-Length" as usize);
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
  method: StringView;
  target: StringView;
  version: StringView;
  headers: Vector<HttpHeader>;
  body: StringView;

  getHeader(name: StringView): StringView? {
    return findHeader(this.headers, name);
  }
}

export struct HttpResponse {
  statusCode: i32;
  reason: StringView;
  version: StringView;
  headers: Vector<HttpHeader>;
  body: StringView;

  getHeader(name: StringView): StringView? {
    return findHeader(this.headers, name);
  }
}

export function statusReason(code: i32): StringView {
  switch (code) {
    case 100: return StringView.fromCString("Continue" as usize);
    case 101: return StringView.fromCString("Switching Protocols" as usize);
    case 200: return StringView.fromCString("OK" as usize);
    case 201: return StringView.fromCString("Created" as usize);
    case 202: return StringView.fromCString("Accepted" as usize);
    case 204: return StringView.fromCString("No Content" as usize);
    case 301: return StringView.fromCString("Moved Permanently" as usize);
    case 302: return StringView.fromCString("Found" as usize);
    case 304: return StringView.fromCString("Not Modified" as usize);
    case 307: return StringView.fromCString("Temporary Redirect" as usize);
    case 308: return StringView.fromCString("Permanent Redirect" as usize);
    case 400: return StringView.fromCString("Bad Request" as usize);
    case 401: return StringView.fromCString("Unauthorized" as usize);
    case 403: return StringView.fromCString("Forbidden" as usize);
    case 404: return StringView.fromCString("Not Found" as usize);
    case 405: return StringView.fromCString("Method Not Allowed" as usize);
    case 408: return StringView.fromCString("Request Timeout" as usize);
    case 409: return StringView.fromCString("Conflict" as usize);
    case 413: return StringView.fromCString("Payload Too Large" as usize);
    case 415: return StringView.fromCString("Unsupported Media Type" as usize);
    case 422: return StringView.fromCString("Unprocessable Entity" as usize);
    case 429: return StringView.fromCString("Too Many Requests" as usize);
    case 500: return StringView.fromCString("Internal Server Error" as usize);
    case 501: return StringView.fromCString("Not Implemented" as usize);
    case 502: return StringView.fromCString("Bad Gateway" as usize);
    case 503: return StringView.fromCString("Service Unavailable" as usize);
    case 504: return StringView.fromCString("Gateway Timeout" as usize);
    default: return StringView.fromCString("Unknown" as usize);
  }
}

export function parseHttpRequest(raw: StringView): HttpRequest throws Error {
  let sep = StringView.fromCString("\r\n\r\n" as usize);
  let headerEnd = raw.find(sep);
  if (headerEnd < 0) throw httpErr(ErrorKind.InvalidInput, "http: missing CRLFCRLF terminator" as u8*);

  let crlf = StringView.fromCString("\r\n" as usize);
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

export function parseHttpResponse(raw: StringView): HttpResponse throws Error {
  let sep = StringView.fromCString("\r\n\r\n" as usize);
  let headerEnd = raw.find(sep);
  if (headerEnd < 0) throw httpErr(ErrorKind.InvalidInput, "http: missing CRLFCRLF terminator" as u8*);

  let crlf = StringView.fromCString("\r\n" as usize);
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
  let reason = afterVersion.slice(sp2 + 1, afterVersion.len) if sp2 >= 0 else StringView.new(0, 0);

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

export function formatHttpRequest(req: HttpRequest): StringView {
  let buf = new ByteBuffer(128 + req.body.len);
  let version = req.version if !req.version.isEmpty() else StringView.fromCString("HTTP/1.1" as usize);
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

  let clName = StringView.fromCString("Content-Length" as usize);
  if (req.body.len > 0 && !hasHeaderNamed(req.headers, clName)) {
    buf.writeString("Content-Length: " as u8*);
    buf.writeDecimalI64(req.body.len as i64);
    buf.writeString("\r\n" as u8*);
  }

  buf.writeString("\r\n" as u8*);
  if (req.body.len > 0) buf.writeView(req.body);
  return buf.toView();
}

export function formatHttpResponse(res: HttpResponse): StringView {
  let buf = new ByteBuffer(128 + res.body.len);
  let version = res.version if !res.version.isEmpty() else StringView.fromCString("HTTP/1.1" as usize);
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

  let clName = StringView.fromCString("Content-Length" as usize);
  if (res.body.len > 0 && !hasHeaderNamed(res.headers, clName)) {
    buf.writeString("Content-Length: " as u8*);
    buf.writeDecimalI64(res.body.len as i64);
    buf.writeString("\r\n" as u8*);
  }

  buf.writeString("\r\n" as u8*);
  if (res.body.len > 0) buf.writeView(res.body);
  return buf.toView();
}
