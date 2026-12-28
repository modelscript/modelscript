// SPDX-License-Identifier: AGPL-3.0-or-later
// Production HTTP/1.1 router with path params, wildcards, 404/405 + Allow, and middleware (`@modelscript/std/http/router`).
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { HttpHeader, asciiEqualIgnoreCase } from "./headers";
import { HttpRequest } from "./request";
import { HttpResponse } from "./response";
import { statusReason } from "./status";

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
