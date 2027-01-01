// SPDX-License-Identifier: AGPL-3.0-or-later
// Production HTTP/1.1 router with path params, wildcards, 404/405 + Allow, and middleware (`@modelscript/std/http/router`).
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { ThrowingCloseable } from "@modelscript/std/core/throwing-closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { moveBytes } from "@modelscript/std/mem/bytes";
import { rcRetain } from "@modelscript/std/mem/rc";
import { TcpStream } from "@modelscript/std/net/tcp";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { HttpHeader, asciiEqualIgnoreCase, httpErr } from "./headers";
import { HttpRequest } from "./request";
import { HttpResponse } from "./response";
import { statusReason } from "./status";
import { WsFrame, WsOpcode, wsAcceptKey, wsDecodeFrame, wsEncodeFrame, wsEncodeFrameEx } from "./ws";

function makeResponse(status: i32, contentType: String, body: String): HttpResponse {
  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader {
    name: String.fromCString("Content-Type" as usize),
    value: contentType,
  });
  return HttpResponse {
    statusCode: status,
    reason: statusReason(status),
    version: String.fromCString("HTTP/1.1" as usize),
    headers: headers,
    body: body,
  };
}

export class RouteContext {
  req: HttpRequest;
  params: HashMap<String, String>;

  constructor(req: HttpRequest, params: HashMap<String, String>) {
    this.req = req;
    this.params = params;
  }

  param(name: String): String? {
    return this.params.get(name);
  }

  json(status: i32, body: String): HttpResponse {
    return makeResponse(status, String.fromCString("application/json" as usize), body);
  }

  text(status: i32, body: String): HttpResponse {
    return makeResponse(status, String.fromCString("text/plain; charset=utf-8" as usize), body);
  }
}

struct PathSegment {
  text: String;
  startOffset: isize;
}

function stripQueryAndFragment(target: String): String {
  let q = target.indexOf(63u8); // '?'
  let h = target.indexOf(35u8); // '#'
  let cut = target.len;
  if (q >= 0 && q < cut) cut = q;
  if (h >= 0 && h < cut) cut = h;
  return target.slice(0, cut);
}

function splitPathSegments(path: String): Vector<PathSegment> {
  let segs = new Vector<PathSegment>(8);
  let i: isize = 0;
  while (i < path.len) {
    while (i < path.len) {
      let b: u8 = 0u8;
      unsafe { b = path.data[i]; }
      if (b != 47u8) break; // '/'
      i += 1;
    }
    if (i >= path.len) break;
    let start = i;
    while (i < path.len) {
      let b: u8 = 0u8;
      unsafe { b = path.data[i]; }
      if (b == 47u8) break; // '/'
      i += 1;
    }
    segs.push(PathSegment {
      text: path.slice(start, i),
      startOffset: start,
    });
  }
  return segs;
}

function isParamSegment(seg: String): bool {
  if (seg.len <= 1) return false;
  let b: u8 = 0u8;
  unsafe { b = seg.data[0]; }
  return b == 58u8; // ':'
}

function isWildcardSegment(seg: String): bool {
  if (seg.len != 1) return false;
  let b: u8 = 0u8;
  unsafe { b = seg.data[0]; }
  return b == 42u8; // '*'
}

function matchPattern(
  patternSegs: Vector<PathSegment>,
  path: String,
  pathSegs: Vector<PathSegment>,
  outParams: HashMap<String, String>?
): bool {
  let pLen = patternSegs.len;
  let sLen = pathSegs.len;
  for (let i: isize = 0; i < pLen; i += 1) {
    let pSeg = patternSegs.get(i).text;
    if (isWildcardSegment(pSeg)) {
      if (outParams != null) {
        let starKey = String.fromCString("*" as usize);
        if (i < sLen) {
          let remStart = pathSegs.get(i).startOffset;
          outParams.put(starKey, path.slice(remStart, path.len));
        } else {
          outParams.put(starKey, String.new(0, 0));
        }
      }
      return true;
    }
    if (i >= sLen) return false;
    let sSeg = pathSegs.get(i).text;
    if (isParamSegment(pSeg)) {
      if (outParams != null) {
        outParams.put(pSeg.slice(1, pSeg.len), sSeg);
      }
    } else if (!pSeg.equals(sSeg)) {
      return false;
    }
  }
  return pLen == sLen;
}

struct RouteEntry {
  method: String;
  pattern: String;
  patternSegs: Vector<PathSegment>;
  handler: (RouteContext) => HttpResponse;
}

struct MiddlewareEntry {
  mw: (RouteContext, (RouteContext) => HttpResponse) => HttpResponse;
}

function invokeMiddleware(
  mw: (RouteContext, (RouteContext) => HttpResponse) => HttpResponse,
  ctx: RouteContext,
  next: (RouteContext) => HttpResponse
): HttpResponse {
  return mw(ctx, next);
}

function runMiddlewareChain(
  middlewares: Vector<MiddlewareEntry>,
  index: isize,
  ctx: RouteContext,
  terminal: (RouteContext) => HttpResponse
): HttpResponse {
  if (index >= middlewares.len) {
    return terminal(ctx);
  }
  let entry = middlewares.get(index);
  let nextIdx = index + 1;
  let next = (nextCtx: RouteContext): HttpResponse => {
    return runMiddlewareChain(middlewares, nextIdx, nextCtx, terminal);
  };
  return invokeMiddleware(entry.mw, ctx, next);
}

function containsMethod(methods: Vector<String>, method: String): bool {
  for (let i: isize = 0; i < methods.len; i += 1) {
    if (asciiEqualIgnoreCase(methods.get(i), method)) return true;
  }
  return false;
}

function joinMethods(methods: Vector<String>): String {
  let buf = new ByteBuffer(64);
  for (let i: isize = 0; i < methods.len; i += 1) {
    if (i > 0) buf.writeString(", " as u8*);
    buf.writeView(methods.get(i));
  }
  return buf.toView();
}

function defaultNotFound(ctx: RouteContext): HttpResponse {
  return ctx.text(404, String.fromCString("Not Found" as usize));
}

function methodNotAllowedResponse(allow: String): HttpResponse {
  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader {
    name: String.fromCString("Allow" as usize),
    value: allow,
  });
  headers.push(HttpHeader {
    name: String.fromCString("Content-Type" as usize),
    value: String.fromCString("text/plain; charset=utf-8" as usize),
  });
  return HttpResponse {
    statusCode: 405,
    reason: statusReason(405),
    version: String.fromCString("HTTP/1.1" as usize),
    headers: headers,
    body: String.fromCString("Method Not Allowed" as usize),
  };
}

function writeJsonString(buf: ByteBuffer, s: String): void {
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

// RFC 6455 §4.2.2 WebSocket HTTP/1.1 Upgrade handshake response (`101 Switching Protocols`).
export function buildWsUpgradeResponse(req: HttpRequest): HttpResponse throws Error {
  let keyHdr = req.getHeader(String.fromCString("Sec-WebSocket-Key" as usize));
  if (keyHdr == null) {
    throw httpErr(ErrorKind.InvalidInput, "ws: missing Sec-WebSocket-Key header" as u8*);
  }
  let key = keyHdr.trim();
  if (key.isEmpty()) {
    throw httpErr(ErrorKind.InvalidInput, "ws: empty Sec-WebSocket-Key header" as u8*);
  }
  let accept = wsAcceptKey(key);
  let headers = new Vector<HttpHeader>(4);
  headers.push(HttpHeader {
    name: String.fromCString("Upgrade" as usize),
    value: String.fromCString("websocket" as usize),
  });
  headers.push(HttpHeader {
    name: String.fromCString("Connection" as usize),
    value: String.fromCString("Upgrade" as usize),
  });
  headers.push(HttpHeader {
    name: String.fromCString("Sec-WebSocket-Accept" as usize),
    value: accept,
  });
  let ptr: usize = 0;
  unsafe { ptr = headers as usize; }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: 101,
    reason: statusReason(101),
    version: String.fromCString("HTTP/1.1" as usize),
    headers: headers,
    body: String.new(0, 0),
  };
}

// RFC 7807 Problem Details (`application/problem+json`) response builder.
export function problemDetailsResponse(status: i32, title: String, detail: String, code: String): HttpResponse {
  let buf = new ByteBuffer(96 + title.len + detail.len + code.len);
  buf.writeString("{\"type\":\"about:blank\",\"title\":" as u8*);
  writeJsonString(buf, title);
  buf.writeString(",\"status\":" as u8*);
  buf.writeDecimalI32(status);
  buf.writeString(",\"detail\":" as u8*);
  writeJsonString(buf, detail);
  buf.writeString(",\"code\":" as u8*);
  writeJsonString(buf, code);
  buf.writeByte(125); // '}'

  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader {
    name: String.fromCString("Content-Type" as usize),
    value: String.fromCString("application/problem+json" as usize),
  });
  let ptr: usize = 0;
  unsafe { ptr = headers as usize; }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: status,
    reason: statusReason(status),
    version: String.fromCString("HTTP/1.1" as usize),
    headers: headers,
    body: buf.toView(),
  };
}

function writeStreamAll(stream: TcpStream, data: u8*, len: isize): void throws Error {
  let sent: isize = 0;
  while (sent < len) {
    let ptr: u8* = 0 as u8*;
    unsafe {
      ptr = ((data as usize) + (sent as usize)) as u8*;
    }
    let w = stream.write(ptr, (len - sent) as usize);
    if (w <= 0) {
      throw httpErr(ErrorKind.BrokenPipe, "ws: short write on TCP stream" as u8*);
    }
    sent += w as isize;
  }
}

export class WsConnection implements ThrowingCloseable {
  stream: TcpStream;
  private rxBuf: ByteBuffer;

  constructor(stream: TcpStream) {
    this.stream = stream;
    this.rxBuf = new ByteBuffer(4096);
  }

  sendText(msg: String): void throws Error {
    let frame = wsEncodeFrame(WsOpcode.Text as i32, msg, false, 0 as u32);
    writeStreamAll(this.stream, frame.data, frame.len);
  }

  sendBinary(data: u8*, len: isize): void throws Error {
    let frame = wsEncodeFrameEx(true, WsOpcode.Binary as i32, data, len, false, 0 as u32);
    writeStreamAll(this.stream, frame.data, frame.len);
  }

  recvFrame(): WsFrame throws Error {
    let tmp = new ByteBuffer(4096);
    while (true) {
      if (this.rxBuf.len >= 2) {
        let errKind: i32 = 0;
        let hasErr = false;
        let savedErr: Error = httpErr(ErrorKind.UnexpectedEof, "ws: incomplete frame" as u8*);
        let frame = WsFrame {
          fin: false,
          opcode: 0,
          masked: false,
          payload: new ByteBuffer(0),
          bytesConsumed: 0,
        };
        try {
          frame = wsDecodeFrame(this.rxBuf.data, this.rxBuf.len);
        } catch (e) {
          hasErr = true;
          errKind = e.kind;
          savedErr = e;
        }
        if (!hasErr) {
          let rem = this.rxBuf.len - frame.bytesConsumed;
          if (rem > 0) {
            moveBytes(
              this.rxBuf.data as usize,
              (this.rxBuf.data as usize) + (frame.bytesConsumed as usize),
              rem as usize
            );
          }
          this.rxBuf.len = rem;
          return frame;
        }
        if (errKind != (ErrorKind.UnexpectedEof as i32)) {
          throw savedErr;
        }
      }
      let n = this.stream.read(tmp.data, 4096);
      if (n <= 0) {
        throw httpErr(ErrorKind.UnexpectedEof, "ws: connection closed before frame completed" as u8*);
      }
      this.rxBuf.writeBytes(tmp.data, n as isize);
    }
    throw httpErr(ErrorKind.UnexpectedEof, "ws: connection closed before frame completed" as u8*);
  }

  dispose(): void {
    this.stream.dispose();
  }

  close(): void throws Error {
    let closeFrame = wsEncodeFrameEx(true, WsOpcode.Close as i32, 0 as u8*, 0, false, 0 as u32);
    writeStreamAll(this.stream, closeFrame.data, closeFrame.len) catch (_e) {};
    this.stream.close();
  }
}

class WsUpgradeState {
  subprotocol: String;

  constructor(subprotocol: String) {
    this.subprotocol = subprotocol;
  }
}

export class HttpRouter {
  routes: Vector<RouteEntry>;
  middlewares: Vector<MiddlewareEntry>;

  constructor() {
    this.routes = new Vector<RouteEntry>(16);
    this.middlewares = new Vector<MiddlewareEntry>(8);
  }

  use(mw: (RouteContext, (RouteContext) => HttpResponse) => HttpResponse): void {
    this.middlewares.push(MiddlewareEntry { mw: mw });
  }

  route(method: String, pattern: String, handler: (RouteContext) => HttpResponse): void {
    let normMethod = method.toUpperCase();
    let normPattern = stripQueryAndFragment(pattern);
    this.routes.push(RouteEntry {
      method: normMethod,
      pattern: normPattern,
      patternSegs: splitPathSegments(normPattern),
      handler: handler,
    });
  }

  get(pattern: String, handler: (RouteContext) => HttpResponse): void {
    this.route(String.fromCString("GET" as usize), pattern, handler);
  }

  post(pattern: String, handler: (RouteContext) => HttpResponse): void {
    this.route(String.fromCString("POST" as usize), pattern, handler);
  }

  put(pattern: String, handler: (RouteContext) => HttpResponse): void {
    this.route(String.fromCString("PUT" as usize), pattern, handler);
  }

  patch(pattern: String, handler: (RouteContext) => HttpResponse): void {
    this.route(String.fromCString("PATCH" as usize), pattern, handler);
  }

  // Named `del` because `delete` is a reserved statement keyword in ModelScript.
  del(pattern: String, handler: (RouteContext) => HttpResponse): void {
    this.route(String.fromCString("DELETE" as usize), pattern, handler);
  }

  // Registers a GET WebSocket upgrade route returning `101 Switching Protocols`.
  ws(pattern: String, subprotocol: String): void {
    let state = new WsUpgradeState(subprotocol);
    this.get(pattern, (ctx: RouteContext): HttpResponse => {
      try {
        let res = buildWsUpgradeResponse(ctx.req);
        if (!state.subprotocol.isEmpty()) {
          res.headers.push(HttpHeader {
            name: String.fromCString("Sec-WebSocket-Protocol" as usize),
            value: state.subprotocol,
          });
        }
        return res;
      } catch (e) {
        return problemDetailsResponse(
          400,
          String.fromCString("WebSocket Upgrade Failed" as usize),
          e.message,
          String.fromCString("WS_UPGRADE_FAILED" as usize)
        );
      }
    });
  }

  dispatch(req: HttpRequest): HttpResponse {
    let path = stripQueryAndFragment(req.target);
    let pathSegs = splitPathSegments(path);
    let methodUpper = req.method.toUpperCase();
    let allowed = new Vector<String>(4);

    for (let i: isize = 0; i < this.routes.len; i += 1) {
      let entry = this.routes.get(i);
      if (asciiEqualIgnoreCase(entry.method, methodUpper)) {
        let params = new HashMap<String, String>(8);
        if (matchPattern(entry.patternSegs, path, pathSegs, params)) {
          let ctx = new RouteContext(req, params);
          return runMiddlewareChain(this.middlewares, 0, ctx, entry.handler);
        }
      } else {
        if (matchPattern(entry.patternSegs, path, pathSegs, null)) {
          if (!containsMethod(allowed, entry.method)) {
            allowed.push(entry.method);
          }
        }
      }
    }

    let emptyParams = new HashMap<String, String>(4);
    let ctx = new RouteContext(req, emptyParams);
    if (allowed.len > 0) {
      let allowHeader = joinMethods(allowed);
      let handler405 = (_c: RouteContext): HttpResponse => {
        return methodNotAllowedResponse(allowHeader);
      };
      return runMiddlewareChain(this.middlewares, 0, ctx, handler405);
    }
    return runMiddlewareChain(this.middlewares, 0, ctx, defaultNotFound);
  }
}
