// SPDX-License-Identifier: AGPL-3.0-or-later
// Isomorphic CBOR/JSON RPC envelopes, content negotiation, and router (`@modelscript/std/http/rpc`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { CborKind, CborReader, CborWriter } from "@modelscript/std/data/cbor";
import { rcRetain } from "@modelscript/std/mem/rc";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { HttpHeader, httpErr } from "./headers";
import { HttpRequest } from "./request";
import { HttpResponse } from "./response";
import { statusReason } from "./status";

function cstr(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function writeJsonEscaped(buf: ByteBuffer, s: String): void {
  buf.writeByte(34); // '"'
  for (let i: isize = 0; i < s.len; i += 1) {
    let b: u8 = 0u8;
    unsafe { b = s.data[i]; }
    let c = b as i32;
    if (c == 34) {
      buf.writeString("\\\"" as u8*);
    } else if (c == 92) {
      buf.writeString("\\\\" as u8*);
    } else if (c == 8) {
      buf.writeString("\\b" as u8*);
    } else if (c == 12) {
      buf.writeString("\\f" as u8*);
    } else if (c == 10) {
      buf.writeString("\\n" as u8*);
    } else if (c == 13) {
      buf.writeString("\\r" as u8*);
    } else if (c == 9) {
      buf.writeString("\\t" as u8*);
    } else if (c < 32) {
      buf.writeString("\\u00" as u8*);
      let hi = (c >> 4) & 0x0f;
      let lo = c & 0x0f;
      buf.writeByte((48 + hi) if hi < 10 else (87 + hi));
      buf.writeByte((48 + lo) if lo < 10 else (87 + lo));
    } else {
      buf.writeByte(c);
    }
  }
  buf.writeByte(34); // '"'
}

export enum RpcEncoding {
  Json = 0,
  Cbor = 1,
}

export struct RpcRequest {
  id: i64;
  method: String;
  body: String;
  encoding: RpcEncoding;
}

export struct RpcResponse {
  id: i64;
  ok: bool;
  body: String;
  errorCode: String;
  errorMessage: String;
  encoding: RpcEncoding;
}

// Selects `Cbor` when `Content-Type` or `Accept` contains `application/cbor`, else `Json`.
export function negotiateRpcEncoding(req: HttpRequest): RpcEncoding {
  let cborMime = cstr("application/cbor" as u8*);
  let ct = req.getHeader(cstr("Content-Type" as u8*));
  if (ct != null && ct.toLowerCase().contains(cborMime)) {
    return RpcEncoding.Cbor;
  }
  let accept = req.getHeader(cstr("Accept" as u8*));
  if (accept != null && accept.toLowerCase().contains(cborMime)) {
    return RpcEncoding.Cbor;
  }
  return RpcEncoding.Json;
}

// Encodes an `RpcResponse` envelope as a canonical RFC 8949 CBOR map preserving exact `i64` IDs
// and raw binary payload bytes.
export function encodeRpcEnvelopeCbor(resp: RpcResponse): ByteBuffer {
  let w = new CborWriter();
  w.writeMapHeader(5u64);

  w.writeText(cstr("id" as u8*));
  w.writeI64(resp.id);

  w.writeText(cstr("ok" as u8*));
  w.writeBool(resp.ok);

  w.writeText(cstr("body" as u8*));
  w.writeBytes(resp.body.data, resp.body.len);

  w.writeText(cstr("errorCode" as u8*));
  w.writeText(resp.errorCode);

  w.writeText(cstr("errorMessage" as u8*));
  w.writeText(resp.errorMessage);

  let encoded = w.toBytes();
  let out = new ByteBuffer(encoded.len);
  out.writeBytes(encoded.data, encoded.len);
  return out;
}

// Decodes a CBOR-encoded `RpcResponse` envelope preserving exact `i64` IDs and binary payloads.
export function decodeRpcEnvelopeCbor(bytes: u8*, len: isize): RpcResponse throws Error {
  let r = new CborReader(bytes, len);
  if (r.peekKind() != CborKind.Map) {
    throw httpErr(ErrorKind.InvalidInput, "rpc: expected CBOR map envelope" as u8*);
  }
  let pairs = r.readMapLen();

  let id: i64 = 0 as i64;
  let ok = false;
  let body = String.new(0, 0);
  let errorCode = String.new(0, 0);
  let errorMessage = String.new(0, 0);

  let kId = cstr("id" as u8*);
  let kOk = cstr("ok" as u8*);
  let kBody = cstr("body" as u8*);
  let kErrCode = cstr("errorCode" as u8*);
  let kErrMsg = cstr("errorMessage" as u8*);

  let i: u64 = 0u64;
  while (i < pairs) {
    let key = r.readText();
    if (key.equals(kId)) {
      id = r.readI64();
    } else if (key.equals(kOk)) {
      ok = r.readBool();
    } else if (key.equals(kBody)) {
      let kind = r.peekKind();
      if (kind == CborKind.Bytes) {
        let raw = r.readBytes();
        body = String.fromBytes(raw.data, raw.len);
      } else if (kind == CborKind.Text) {
        body = r.readText();
      } else {
        throw httpErr(ErrorKind.InvalidInput, "rpc: expected byte or text string for body" as u8*);
      }
    } else if (key.equals(kErrCode)) {
      errorCode = r.readText();
    } else if (key.equals(kErrMsg)) {
      errorMessage = r.readText();
    } else {
      r.skipValue();
    }
    i += 1u64;
  }

  return RpcResponse {
    id: id,
    ok: ok,
    body: body,
    errorCode: errorCode,
    errorMessage: errorMessage,
    encoding: RpcEncoding.Cbor,
  };
}

// Encodes an `RpcResponse` envelope as JSON.
export function encodeRpcEnvelopeJson(resp: RpcResponse): String {
  let buf = new ByteBuffer(96 + resp.body.len + resp.errorCode.len + resp.errorMessage.len);
  buf.writeString("{\"id\":" as u8*);
  buf.writeDecimalI64(resp.id);
  buf.writeString(",\"ok\":" as u8*);
  buf.writeString("true" as u8* if resp.ok else "false" as u8*);
  buf.writeString(",\"body\":" as u8*);
  writeJsonEscaped(buf, resp.body);
  buf.writeString(",\"errorCode\":" as u8*);
  writeJsonEscaped(buf, resp.errorCode);
  buf.writeString(",\"errorMessage\":" as u8*);
  writeJsonEscaped(buf, resp.errorMessage);
  buf.writeByte(125); // '}'
  return buf.toView();
}

function errorStatusForCode(errorCode: String): i32 {
  if (errorCode.equals(cstr("METHOD_NOT_FOUND" as u8*))) return 400;
  if (errorCode.equals(cstr("INVALID_REQUEST" as u8*))) return 400;
  if (errorCode.equals(cstr("BAD_REQUEST" as u8*))) return 400;
  return 500;
}

// Converts an `RpcResponse` into an `HttpResponse` with `application/cbor` or `application/json`.
export function buildRpcHttpResponse(resp: RpcResponse): HttpResponse {
  let isCbor = resp.encoding == RpcEncoding.Cbor;
  let contentType = cstr("application/cbor" as u8* if isCbor else "application/json" as u8*);
  let body = encodeRpcEnvelopeCbor(resp).toView() if isCbor else encodeRpcEnvelopeJson(resp);
  let status = 200 if resp.ok else errorStatusForCode(resp.errorCode);

  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader {
    name: cstr("Content-Type" as u8*),
    value: contentType,
  });
  let ptr: usize = 0;
  unsafe { ptr = headers as usize; }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: status,
    reason: statusReason(status),
    version: cstr("HTTP/1.1" as u8*),
    headers: headers,
    body: body,
  };
}

struct RpcHandlerEntry {
  method: String;
  handler: (RpcRequest) => RpcResponse;
}

function invokeRpcHandler(
  handler: (RpcRequest) => RpcResponse,
  req: RpcRequest
): RpcResponse {
  return handler(req);
}

function extractRpcMethod(req: HttpRequest): String {
  let hdr = req.getHeader(cstr("X-Rpc-Method" as u8*));
  if (hdr != null) {
    let trimmed = hdr.trim();
    if (!trimmed.isEmpty()) return trimmed;
  }
  let target = req.target;
  let q = target.indexOf(63u8); // '?'
  let h = target.indexOf(35u8); // '#'
  let cut = target.len;
  if (q >= 0 && q < cut) cut = q;
  if (h >= 0 && h < cut) cut = h;
  let path = target.slice(0, cut);
  let rpcPrefix = cstr("/rpc/" as u8*);
  if (path.startsWith(rpcPrefix)) {
    return path.slice(rpcPrefix.len, path.len);
  }
  if (path.len > 0) {
    let b0: u8 = 0u8;
    unsafe { b0 = path.data[0]; }
    if (b0 == 47u8) return path.slice(1, path.len);
  }
  return path;
}

function extractRpcId(req: HttpRequest): i64 {
  let hdr = req.getHeader(cstr("X-Rpc-Id" as u8*));
  if (hdr == null) return 0 as i64;
  return parseI64(hdr.trim()) catch (0 as i64);
}

export class RpcRouter {
  handlers: Vector<RpcHandlerEntry>;

  constructor() {
    this.handlers = new Vector<RpcHandlerEntry>(16);
  }

  register(method: String, handler: (RpcRequest) => RpcResponse): void {
    for (let i: isize = 0; i < this.handlers.len; i += 1) {
      let existing = this.handlers.get(i);
      if (existing.method.equals(method)) {
        this.handlers.set(i, RpcHandlerEntry { method: method, handler: handler });
        return;
      }
    }
    this.handlers.push(RpcHandlerEntry { method: method, handler: handler });
  }

  dispatchRpc(rpcReq: RpcRequest): RpcResponse {
    for (let i: isize = 0; i < this.handlers.len; i += 1) {
      let entry = this.handlers.get(i);
      if (entry.method.equals(rpcReq.method)) {
        return invokeRpcHandler(entry.handler, rpcReq);
      }
    }
    return RpcResponse {
      id: rpcReq.id,
      ok: false,
      body: String.new(0, 0),
      errorCode: cstr("METHOD_NOT_FOUND" as u8*),
      errorMessage: cstr("Unknown RPC method: " as u8*).add(rpcReq.method),
      encoding: rpcReq.encoding,
    };
  }

  dispatch(req: HttpRequest): HttpResponse {
    let encoding = negotiateRpcEncoding(req);
    let method = extractRpcMethod(req);
    let id = extractRpcId(req);
    let rpcReq = RpcRequest {
      id: id,
      method: method,
      body: req.body,
      encoding: encoding,
    };
    let resp = this.dispatchRpc(rpcReq);
    return buildRpcHttpResponse(resp);
  }
}
