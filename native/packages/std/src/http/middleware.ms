// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP middleware suite: cookies, CORS, Bearer/JWT HS256 auth, security headers, and rate limiting (`@modelscript/std/http/middleware`).
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { gzipCompress, zstdCompress } from "@modelscript/std/compress";
import { jwtCheckExpiry, jwtVerifyHs256 } from "@modelscript/std/crypto/jwt";
import { sha256Hex } from "@modelscript/std/crypto/sha256";
import { rcRetain } from "@modelscript/std/mem/rc";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { HttpHeader, asciiEqualIgnoreCase, containsCrLf, isValidHeaderName } from "./headers";
import { HttpRequest } from "./request";
import { HttpResponse } from "./response";
import { RouteContext } from "./router";
import { statusReason } from "./status";

function cstr(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function makeSimpleResponse(status: i32, contentType: u8*, body: u8*): HttpResponse {
  let headers = new Vector<HttpHeader>(4);
  if ((contentType as usize) != 0) {
    headers.push(HttpHeader {
      name: cstr("Content-Type" as u8*),
      value: cstr(contentType),
    });
  }
  return HttpResponse {
    statusCode: status,
    reason: statusReason(status),
    version: cstr("HTTP/1.1" as u8*),
    headers: headers,
    body: cstr(body) if (body as usize) != 0 else String.new(0, 0),
  };
}

function makeUnauthorizedResponse(body: u8*): HttpResponse {
  let res = makeSimpleResponse(401, "text/plain; charset=utf-8" as u8*, body);
  return withResponseHeader(res, cstr("WWW-Authenticate" as u8*), cstr("Bearer" as u8*));
}

export struct CookieOptions {
  httpOnly: bool;
  secure: bool;
  sameSite: String;
  path: String;
  maxAgeSec: i32;

  new(httpOnly: bool, secure: bool, sameSite: String, path: String, maxAgeSec: i32): CookieOptions {
    return CookieOptions {
      httpOnly: httpOnly,
      secure: secure,
      sameSite: sameSite,
      path: path,
      maxAgeSec: maxAgeSec,
    };
  }
}

export function withResponseHeader(res: HttpResponse, name: String, value: String): HttpResponse {
  let headers = new Vector<HttpHeader>(res.headers.len + 1);
  for (let i: isize = 0; i < res.headers.len; i += 1) {
    headers.push(res.headers.get(i));
  }
  if (isValidHeaderName(name) && !containsCrLf(name) && !containsCrLf(value)) {
    headers.push(HttpHeader { name: name, value: value });
  }
  // Retain `headers` so the returned `HttpResponse` struct keeps a live RC reference
  // when the local scope drops `headers` on return.
  let ptr: usize = 0;
  unsafe {
    ptr = headers as usize;
  }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: res.statusCode,
    reason: res.reason,
    version: res.version,
    headers: headers,
    body: res.body,
  };
}

// Parses all `Cookie` request headers separated by `;`, trimming whitespace around names and values.
export function parseCookies(req: HttpRequest): HashMap<String, String> {
  let out = new HashMap<String, String>(8);
  let cookieHdrName = cstr("Cookie" as u8*);
  for (let h: isize = 0; h < req.headers.len; h += 1) {
    let hdr = req.headers.get(h);
    if (!asciiEqualIgnoreCase(hdr.name, cookieHdrName)) continue;
    let raw = hdr.value;
    let pos: isize = 0;
    while (pos <= raw.len) {
      let rest = raw.slice(pos, raw.len);
      let semi = rest.indexOf(59u8); // ';'
      let part = rest.slice(0, semi) if semi >= 0 else rest;
      let trimmed = part.trim();
      if (trimmed.len > 0) {
        let eq = trimmed.indexOf(61u8); // '='
        if (eq > 0) {
          let name = trimmed.slice(0, eq).trim();
          let val = trimmed.slice(eq + 1, trimmed.len).trim();
          if (name.len > 0) {
            out.put(name, val);
          }
        }
      }
      if (semi < 0) break;
      pos = pos + semi + 1;
    }
  }
  return out;
}

// Formats a `Set-Cookie` header value from name, value, and attributes.
export function formatSetCookie(name: String, value: String, opts: CookieOptions): String {
  let buf = new ByteBuffer(64 + name.len + value.len + opts.path.len + opts.sameSite.len);
  buf.writeView(name);
  buf.writeByte(61); // '='
  buf.writeView(value);
  if (opts.path.len > 0 && !containsCrLf(opts.path)) {
    buf.writeString("; Path=" as u8*);
    buf.writeView(opts.path);
  }
  if (opts.maxAgeSec >= 0) {
    buf.writeString("; Max-Age=" as u8*);
    buf.writeDecimalI32(opts.maxAgeSec);
  }
  if (opts.sameSite.len > 0 && !containsCrLf(opts.sameSite)) {
    buf.writeString("; SameSite=" as u8*);
    buf.writeView(opts.sameSite);
  }
  if (opts.secure) {
    buf.writeString("; Secure" as u8*);
  }
  if (opts.httpOnly) {
    buf.writeString("; HttpOnly" as u8*);
  }
  return buf.toView();
}

export struct CorsConfig {
  allowOrigin: String;
  allowMethods: String;
  allowHeaders: String;
  allowCredentials: bool;
  maxAgeSec: i32;

  new(
    allowOrigin: String,
    allowMethods: String,
    allowHeaders: String,
    allowCredentials: bool,
    maxAgeSec: i32
  ): CorsConfig {
    return CorsConfig {
      allowOrigin: allowOrigin,
      allowMethods: allowMethods,
      allowHeaders: allowHeaders,
      allowCredentials: allowCredentials,
      maxAgeSec: maxAgeSec,
    };
  }
}

function appendCorsHeaders(res: HttpResponse, cfg: CorsConfig, includeMaxAge: bool): HttpResponse {
  let out = res;
  if (cfg.allowOrigin.len > 0) {
    out = withResponseHeader(out, cstr("Access-Control-Allow-Origin" as u8*), cfg.allowOrigin);
  }
  if (cfg.allowMethods.len > 0) {
    out = withResponseHeader(out, cstr("Access-Control-Allow-Methods" as u8*), cfg.allowMethods);
  }
  if (cfg.allowHeaders.len > 0) {
    out = withResponseHeader(out, cstr("Access-Control-Allow-Headers" as u8*), cfg.allowHeaders);
  }
  if (cfg.allowCredentials) {
    out = withResponseHeader(out, cstr("Access-Control-Allow-Credentials" as u8*), cstr("true" as u8*));
  }
  if (includeMaxAge && cfg.maxAgeSec >= 0) {
    let ageBuf = new ByteBuffer(16);
    ageBuf.writeDecimalI32(cfg.maxAgeSec);
    out = withResponseHeader(out, cstr("Access-Control-Max-Age" as u8*), ageBuf.toView());
  }
  return out;
}

// Middleware handling CORS preflight (`OPTIONS` -> `204 No Content`) and appending CORS headers to responses.
export function corsMiddleware(cfg: CorsConfig): (RouteContext, (RouteContext) => HttpResponse) => HttpResponse {
  return (ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    if (asciiEqualIgnoreCase(ctx.req.method, cstr("OPTIONS" as u8*))) {
      let preflight = makeSimpleResponse(204, 0 as u8*, 0 as u8*);
      return appendCorsHeaders(preflight, cfg, true);
    }
    let res = next(ctx);
    return appendCorsHeaders(res, cfg, false);
  };
}

// Extracts the token from a case-insensitive `Authorization: Bearer <token>` header.
export function extractBearerToken(req: HttpRequest): String? {
  let auth = req.getHeader(cstr("Authorization" as u8*));
  if (auth == null) return null;
  let trimmed = auth.trim();
  if (trimmed.len < 7) return null;
  let prefix = trimmed.slice(0, 6);
  if (!asciiEqualIgnoreCase(prefix, cstr("Bearer" as u8*))) return null;
  let sep = strByteAt(trimmed, 6);
  if (sep != 32u8 && sep != 9u8) return null;
  let token = trimmed.slice(7, trimmed.len).trim();
  if (token.isEmpty()) return null;
  return token;
}

class JwtMiddlewareState {
  secret: String;
  nowEpochSec: i64;

  constructor(secret: String, nowEpochSec: i64) {
    this.secret = secret;
    this.nowEpochSec = nowEpochSec;
  }
}

// Verifies HS256 Bearer JWT and expiry, records `__jwt_payload` and optional `__tenant_id` in `ctx.params`.
export function jwtHs256Middleware(
  secret: String,
  nowEpochSec: i64
): (RouteContext, (RouteContext) => HttpResponse) => HttpResponse {
  let state = new JwtMiddlewareState(secret, nowEpochSec);
  return (ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    let token = extractBearerToken(ctx.req);
    if (token == null) {
      return makeUnauthorizedResponse("Unauthorized: missing bearer token" as u8*);
    }
    let tok = jwtVerifyHs256(token, state.secret) catch (_e) {
      return makeUnauthorizedResponse("Unauthorized: invalid token" as u8*);
    };
    let fresh = jwtCheckExpiry(tok.payloadJson, state.nowEpochSec, 0 as i64) catch (_e) {
      return makeUnauthorizedResponse("Unauthorized: invalid token claims" as u8*);
    };
    if (!fresh) {
      return makeUnauthorizedResponse("Unauthorized: token expired" as u8*);
    }
    ctx.params.put(cstr("__jwt_payload" as u8*), tok.payloadJson);
    let tenant = ctx.req.getHeader(cstr("X-Tenant-Id" as u8*));
    if (tenant != null && !tenant.isEmpty()) {
      ctx.params.put(cstr("__tenant_id" as u8*), tenant);
    }
    return next(ctx);
  };
}

// Appends standard defensive security headers to every response.
export function securityHeadersMiddleware(): (RouteContext, (RouteContext) => HttpResponse) => HttpResponse {
  return (ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    let res = next(ctx);
    res = withResponseHeader(res, cstr("X-Content-Type-Options" as u8*), cstr("nosniff" as u8*));
    res = withResponseHeader(res, cstr("X-Frame-Options" as u8*), cstr("DENY" as u8*));
    res = withResponseHeader(res, cstr("Referrer-Policy" as u8*), cstr("strict-origin-when-cross-origin" as u8*));
    return res;
  };
}

struct RateBucket {
  tokensMilli: i64;
  lastMs: i64;
}

// Per-key integer token bucket rate limiter (1 token = 1000 milli-tokens).
export class RateLimiter {
  capacity: i32;
  refillPerSec: i32;
  buckets: HashMap<String, RateBucket>;

  constructor(capacity: i32, refillPerSec: i32) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec if refillPerSec > 0 else 0;
    this.buckets = new HashMap<String, RateBucket>(16);
  }

  allow(key: String, nowMs: i64): bool {
    if (this.capacity <= 0) return false;
    let capMilli: i64 = (this.capacity as i64) * (1000 as i64);
    let oneTokenMilli: i64 = 1000 as i64;
    let tokensMilli: i64 = capMilli;
    let lastMs: i64 = nowMs;

    let idx = this.buckets.find(key);
    if (idx >= 0) {
      let existing = RateBucket { tokensMilli: 0 as i64, lastMs: 0 as i64 };
      unsafe {
        existing = this.buckets.values[idx];
      }
      tokensMilli = existing.tokensMilli;
      lastMs = existing.lastMs;
      if (nowMs > lastMs) {
        let elapsedMs = nowMs - lastMs;
        let refillRate = this.refillPerSec as i64;
        if (refillRate > (0 as i64)) {
          let maxUsefulMs = (capMilli / refillRate) + (1 as i64);
          let clampedMs = elapsedMs if elapsedMs < maxUsefulMs else maxUsefulMs;
          let added = clampedMs * refillRate;
          let nextTokens = tokensMilli + added;
          tokensMilli = capMilli if nextTokens > capMilli else nextTokens;
        }
        lastMs = nowMs;
      }
    }

    if (tokensMilli >= oneTokenMilli) {
      this.buckets.put(key, RateBucket {
        tokensMilli: tokensMilli - oneTokenMilli,
        lastMs: lastMs,
      });
      return true;
    }

    this.buckets.put(key, RateBucket {
      tokensMilli: tokensMilli,
      lastMs: lastMs,
    });
    return false;
  }
}

function rateLimitKey(req: HttpRequest): String {
  let xff = req.getHeader(cstr("X-Forwarded-For" as u8*));
  if (xff != null) {
    let comma = xff.indexOf(44u8); // ','
    let first = (xff.slice(0, comma) if comma >= 0 else xff).trim();
    if (!first.isEmpty()) return first;
  }
  let xri = req.getHeader(cstr("X-Real-IP" as u8*));
  if (xri != null) {
    let trimmed = xri.trim();
    if (!trimmed.isEmpty()) return trimmed;
  }
  let host = req.getHeader(cstr("Host" as u8*));
  if (host != null) {
    let trimmed = host.trim();
    if (!trimmed.isEmpty()) return trimmed;
  }
  return cstr("default" as u8*);
}

// Middleware enforcing per-client rate limiting, rejecting excess traffic with `429 Too Many Requests`.
export function rateLimitMiddleware(
  limiter: RateLimiter,
  nowMsFn: () => i64
): (RouteContext, (RouteContext) => HttpResponse) => HttpResponse {
  return (ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    let key = rateLimitKey(ctx.req);
    let nowMs = nowMsFn();
    if (!limiter.allow(key, nowMs)) {
      return makeSimpleResponse(429, "text/plain; charset=utf-8" as u8*, "Too Many Requests" as u8*);
    }
    return next(ctx);
  };
}

class CompressionMiddlewareState {
  minBytes: isize;

  constructor(minBytes: isize) {
    this.minBytes = minBytes if minBytes > 0 else 0;
  }
}

function replaceBodyWithEncoding(res: HttpResponse, body: String, encoding: String): HttpResponse {
  let ceName = cstr("Content-Encoding" as u8*);
  let clName = cstr("Content-Length" as u8*);
  let varyName = cstr("Vary" as u8*);
  let headers = new Vector<HttpHeader>(res.headers.len + 2);
  let hasVary = false;
  for (let i: isize = 0; i < res.headers.len; i += 1) {
    let h = res.headers.get(i);
    if (asciiEqualIgnoreCase(h.name, clName)) continue;
    if (asciiEqualIgnoreCase(h.name, ceName)) continue;
    if (asciiEqualIgnoreCase(h.name, varyName)) hasVary = true;
    headers.push(h);
  }
  headers.push(HttpHeader { name: ceName, value: encoding });
  if (!hasVary) {
    headers.push(HttpHeader { name: varyName, value: cstr("Accept-Encoding" as u8*) });
  }
  let ptr: usize = 0;
  unsafe { ptr = headers as usize; }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: res.statusCode,
    reason: res.reason,
    version: res.version,
    headers: headers,
    body: body,
  };
}

// Middleware negotiating `zstd` or `gzip` response compression via `Accept-Encoding`.
export function compressionMiddleware(
  minBytes: isize
): (RouteContext, (RouteContext) => HttpResponse) => HttpResponse {
  let state = new CompressionMiddlewareState(minBytes);
  return (ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    let res = next(ctx);
    if (res.body.len <= 0 || res.body.len < state.minBytes) {
      return res;
    }
    if (res.getHeader(cstr("Content-Encoding" as u8*)) != null) {
      return res;
    }
    let ae = ctx.req.getHeader(cstr("Accept-Encoding" as u8*));
    if (ae == null) return res;
    let aeLower = ae.toLowerCase();
    if (aeLower.contains(cstr("zstd" as u8*))) {
      let compressed = zstdCompress(res.body.data, res.body.len);
      return replaceBodyWithEncoding(res, compressed.toView(), cstr("zstd" as u8*));
    }
    if (aeLower.contains(cstr("gzip" as u8*))) {
      let compressed = gzipCompress(res.body.data, res.body.len);
      return replaceBodyWithEncoding(res, compressed.toView(), cstr("gzip" as u8*));
    }
    return res;
  };
}

// Detects common web MIME types from file extension (case-insensitive).
export function detectMimeType(path: String): String {
  let lower = path.toLowerCase();
  if (lower.endsWith(cstr(".html" as u8*)) || lower.endsWith(cstr(".htm" as u8*))) {
    return cstr("text/html; charset=utf-8" as u8*);
  }
  if (lower.endsWith(cstr(".js" as u8*)) || lower.endsWith(cstr(".mjs" as u8*))) {
    return cstr("application/javascript; charset=utf-8" as u8*);
  }
  if (lower.endsWith(cstr(".css" as u8*))) {
    return cstr("text/css; charset=utf-8" as u8*);
  }
  if (lower.endsWith(cstr(".wasm" as u8*))) {
    return cstr("application/wasm" as u8*);
  }
  if (lower.endsWith(cstr(".json" as u8*))) {
    return cstr("application/json" as u8*);
  }
  if (lower.endsWith(cstr(".svg" as u8*))) {
    return cstr("image/svg+xml" as u8*);
  }
  if (lower.endsWith(cstr(".png" as u8*))) {
    return cstr("image/png" as u8*);
  }
  if (lower.endsWith(cstr(".jpg" as u8*)) || lower.endsWith(cstr(".jpeg" as u8*))) {
    return cstr("image/jpeg" as u8*);
  }
  if (lower.endsWith(cstr(".txt" as u8*))) {
    return cstr("text/plain; charset=utf-8" as u8*);
  }
  if (lower.endsWith(cstr(".xml" as u8*))) {
    return cstr("application/xml" as u8*);
  }
  if (lower.endsWith(cstr(".pdf" as u8*))) {
    return cstr("application/pdf" as u8*);
  }
  return cstr("application/octet-stream" as u8*);
}

// Validates that `relPath` is a safe relative subpath without traversal (`..`), NUL, backslashes, or leading `/`.
export function isSafeStaticSubpath(relPath: String): bool {
  if (relPath.isEmpty()) return false;
  let first = strByteAt(relPath, 0);
  if (first == 47u8 || first == 92u8) return false; // '/' or '\'

  let segStart: isize = 0;
  for (let i: isize = 0; i < relPath.len; i += 1) {
    let b = strByteAt(relPath, i);
    if (b == 0u8 || b == 92u8) return false; // NUL or '\'
    if (b == 47u8) { // '/'
      let segLen = i - segStart;
      if (segLen == 2 && strByteAt(relPath, segStart) == 46u8 && strByteAt(relPath, segStart + 1) == 46u8) {
        return false;
      }
      segStart = i + 1;
    }
  }
  let tailLen = relPath.len - segStart;
  if (tailLen == 2 && strByteAt(relPath, segStart) == 46u8 && strByteAt(relPath, segStart + 1) == 46u8) {
    return false;
  }
  return true;
}

// Computes a strong quoted HTTP ETag from the first 16 hex characters of SHA-256(body).
export function computeETag(body: String): String {
  let fullHex = sha256Hex(body);
  let prefix = fullHex.slice(0, 16);
  let buf = new ByteBuffer(20);
  buf.writeByte(34); // '"'
  buf.writeView(prefix);
  buf.writeByte(34); // '"'
  return buf.toView();
}

// Builds a static asset response with traversal protection (`403`), conditional `304 Not Modified`,
// MIME detection, `ETag`, and `Cache-Control`.
export function buildStaticResponse(
  req: HttpRequest,
  relPath: String,
  content: String,
  cacheControl: String
): HttpResponse {
  if (!isSafeStaticSubpath(relPath)) {
    return makeSimpleResponse(403, "text/plain; charset=utf-8" as u8*, "Forbidden" as u8*);
  }
  let etag = computeETag(content);
  let inm = req.getHeader(cstr("If-None-Match" as u8*));
  if (inm != null && inm.trim().equals(etag)) {
    let headers304 = new Vector<HttpHeader>(2);
    headers304.push(HttpHeader { name: cstr("ETag" as u8*), value: etag });
    if (!cacheControl.isEmpty() && !containsCrLf(cacheControl)) {
      headers304.push(HttpHeader { name: cstr("Cache-Control" as u8*), value: cacheControl });
    }
    let ptr304: usize = 0;
    unsafe { ptr304 = headers304 as usize; }
    rcRetain(ptr304);
    return HttpResponse {
      statusCode: 304,
      reason: statusReason(304),
      version: cstr("HTTP/1.1" as u8*),
      headers: headers304,
      body: String.new(0, 0),
    };
  }

  let headers = new Vector<HttpHeader>(4);
  headers.push(HttpHeader { name: cstr("Content-Type" as u8*), value: detectMimeType(relPath) });
  headers.push(HttpHeader { name: cstr("ETag" as u8*), value: etag });
  if (!cacheControl.isEmpty() && !containsCrLf(cacheControl)) {
    headers.push(HttpHeader { name: cstr("Cache-Control" as u8*), value: cacheControl });
  }
  let ptr: usize = 0;
  unsafe { ptr = headers as usize; }
  rcRetain(ptr);
  return HttpResponse {
    statusCode: 200,
    reason: statusReason(200),
    version: cstr("HTTP/1.1" as u8*),
    headers: headers,
    body: content,
  };
}
