// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 request parser, formatter, and validated builder (`@modelscript/std/http/request`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  HttpHeader,
  containsCrLf,
  findHeader,
  hasHeaderNamed,
  httpErr,
  isValidHeaderName,
  isValidHttpVersion,
  parseHeadersAndBody,
} from "./headers";

export struct HttpRequest {
  method: String;
  target: String;
  version: String;
  headers: Vector<HttpHeader>;
  body: String;

  getHeader(name: String): String? {
    return findHeader(this.headers, name);
  }

  header(name: String): String? {
    return findHeader(this.headers, name);
  }

  static parse(raw: String): HttpRequest throws Error {
    return parseHttpRequest(raw);
  }

  static format(req: HttpRequest): String {
    return formatHttpRequest(req);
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
