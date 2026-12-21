// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 response parser and formatter (`@modelscript/std/http/response`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import {
  HttpHeader,
  decodeChunkedBody,
  findHeader,
  hasHeaderNamed,
  httpErr,
  isValidHttpVersion,
  parseHeadersAndBody,
} from "./headers";
import { statusReason } from "./status";

export { decodeChunkedBody } from "./headers";

export struct HttpResponse {
  statusCode: i32;
  reason: String;
  version: String;
  headers: Vector<HttpHeader>;
  body: String;

  getHeader(name: String): String? {
    return findHeader(this.headers, name);
  }

  header(name: String): String? {
    return findHeader(this.headers, name);
  }

  static parse(raw: String): HttpResponse throws Error {
    return parseHttpResponse(raw);
  }

  static format(res: HttpResponse): String {
    return formatHttpResponse(res);
  }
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
