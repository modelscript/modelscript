// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2C tests: WebSocket upgrade, Problem Details, gzip/zstd compression middleware,
// static asset helpers, and isomorphic CBOR/JSON RPC router.
import { Vector } from "@modelscript/std/coll/vector";
import { gzipDecompress, zstdDecompress } from "@modelscript/std/compress";
import { ErrorKind } from "@modelscript/std/core/error";
import {
  HttpHeader,
  HttpRequest,
  HttpResponse,
  HttpRouter,
  RouteContext,
  RpcEncoding,
  RpcRequest,
  RpcResponse,
  RpcRouter,
  buildStaticResponse,
  buildWsUpgradeResponse,
  compressionMiddleware,
  computeETag,
  decodeRpcEnvelopeCbor,
  detectMimeType,
  encodeRpcEnvelopeCbor,
  encodeRpcEnvelopeJson,
  isSafeStaticSubpath,
  negotiateRpcEncoding,
  problemDetailsResponse,
} from "@modelscript/std/http";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function makeReq(method: u8*, target: u8*, headers: Vector<HttpHeader>, body: u8*): HttpRequest {
  return HttpRequest {
    method: sv(method),
    target: sv(target),
    version: sv("HTTP/1.1" as u8*),
    headers: headers,
    body: sv(body),
  };
}

function makeReqView(method: u8*, target: u8*, headers: Vector<HttpHeader>, body: String): HttpRequest {
  return HttpRequest {
    method: sv(method),
    target: sv(target),
    version: sv("HTTP/1.1" as u8*),
    headers: headers,
    body: body,
  };
}

function repeatPhrase(phrase: u8*, count: i32): String {
  let buf = new ByteBuffer(count * 32);
  for (let i = 0; i < count; i += 1) {
    buf.writeString(phrase);
  }
  return buf.toView();
}

export function test_ws_upgrade_and_router_route(): i32 {
  arenaInit(16);

  // RFC 6455 §1.3 test vector
  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader {
    name: sv("Sec-WebSocket-Key" as u8*),
    value: sv("dGhlIHNhbXBsZSBub25jZQ==" as u8*),
  });
  let req = makeReq("GET" as u8*, "/ws" as u8*, headers, "" as u8*);
  let res = buildWsUpgradeResponse(req) catch (_e) { return 1; };

  if (res.statusCode != 101) return 2;
  if (!res.reason.equals(sv("Switching Protocols" as u8*))) return 3;
  let up = res.getHeader(sv("Upgrade" as u8*));
  if (up == null || !up.equals(sv("websocket" as u8*))) return 4;
  let conn = res.getHeader(sv("Connection" as u8*));
  if (conn == null || !conn.equals(sv("Upgrade" as u8*))) return 5;
  let accept = res.getHeader(sv("Sec-WebSocket-Accept" as u8*));
  if (accept == null || !accept.equals(sv("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" as u8*))) return 6;

  // Missing key throws InvalidInput
  let errKind = 0;
  let badReq = makeReq("GET" as u8*, "/ws" as u8*, new Vector<HttpHeader>(1), "" as u8*);
  buildWsUpgradeResponse(badReq) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 7;

  // HttpRouter.ws route with subprotocol
  let router = new HttpRouter();
  router.ws(sv("/stream" as u8*), sv("chat.v1" as u8*));
  let rOk = router.dispatch(makeReq("GET" as u8*, "/stream" as u8*, headers, "" as u8*));
  if (rOk.statusCode != 101) return 8;
  let acc2 = rOk.getHeader(sv("Sec-WebSocket-Accept" as u8*));
  if (acc2 == null || !acc2.equals(sv("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" as u8*))) return 9;
  let proto = rOk.getHeader(sv("Sec-WebSocket-Protocol" as u8*));
  if (proto == null || !proto.equals(sv("chat.v1" as u8*))) return 10;

  // Missing key via router returns RFC 7807 400
  let rBad = router.dispatch(makeReq("GET" as u8*, "/stream" as u8*, new Vector<HttpHeader>(1), "" as u8*));
  if (rBad.statusCode != 400) return 11;
  let badCt = rBad.getHeader(sv("Content-Type" as u8*));
  if (badCt == null || !badCt.equals(sv("application/problem+json" as u8*))) return 12;

  return 0;
}

export function test_problem_details_response(): i32 {
  arenaInit(16);

  let res = problemDetailsResponse(
    422,
    sv("Validation Failed" as u8*),
    sv("field \"name\" is required" as u8*),
    sv("ERR_INVALID" as u8*)
  );
  if (res.statusCode != 422) return 1;
  let ct = res.getHeader(sv("Content-Type" as u8*));
  if (ct == null || !ct.equals(sv("application/problem+json" as u8*))) return 2;
  let expected = sv(
    "{\"type\":\"about:blank\",\"title\":\"Validation Failed\",\"status\":422,\"detail\":\"field \\\"name\\\" is required\",\"code\":\"ERR_INVALID\"}" as u8*
  );
  if (!res.body.equals(expected)) return 3;
  return 0;
}

export function test_compression_middleware_gzip_and_zstd(): i32 {
  arenaInit(16);

  let payload = repeatPhrase("modelscript-http-compression-test-payload-" as u8*, 16);
  let router = new HttpRouter();
  router.use(compressionMiddleware(128));
  router.get(sv("/big" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, payload);
  });
  router.get(sv("/small" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("tiny" as u8*));
  });

  // gzip round-trip
  let gzHdrs = new Vector<HttpHeader>(1);
  gzHdrs.push(HttpHeader { name: sv("Accept-Encoding" as u8*), value: sv("gzip, deflate" as u8*) });
  let rGz = router.dispatch(makeReq("GET" as u8*, "/big" as u8*, gzHdrs, "" as u8*));
  if (rGz.statusCode != 200) return 1;
  let ceGz = rGz.getHeader(sv("Content-Encoding" as u8*));
  if (ceGz == null || !ceGz.equals(sv("gzip" as u8*))) return 2;
  let varyGz = rGz.getHeader(sv("Vary" as u8*));
  if (varyGz == null || !varyGz.equals(sv("Accept-Encoding" as u8*))) return 3;
  let deGz = gzipDecompress(rGz.body.data, rGz.body.len) catch (_e) { return 4; };
  if (!deGz.toView().equals(payload)) return 5;

  // zstd round-trip
  let zsHdrs = new Vector<HttpHeader>(1);
  zsHdrs.push(HttpHeader { name: sv("Accept-Encoding" as u8*), value: sv("zstd" as u8*) });
  let rZs = router.dispatch(makeReq("GET" as u8*, "/big" as u8*, zsHdrs, "" as u8*));
  if (rZs.statusCode != 200) return 6;
  let ceZs = rZs.getHeader(sv("Content-Encoding" as u8*));
  if (ceZs == null || !ceZs.equals(sv("zstd" as u8*))) return 7;
  let varyZs = rZs.getHeader(sv("Vary" as u8*));
  if (varyZs == null || !varyZs.equals(sv("Accept-Encoding" as u8*))) return 8;
  let deZs = zstdDecompress(rZs.body.data, rZs.body.len) catch (_e) { return 9; };
  if (!deZs.toView().equals(payload)) return 10;

  // Below minBytes is skipped
  let rSmall = router.dispatch(makeReq("GET" as u8*, "/small" as u8*, gzHdrs, "" as u8*));
  if (rSmall.getHeader(sv("Content-Encoding" as u8*)) != null) return 11;
  if (!rSmall.body.equals(sv("tiny" as u8*))) return 12;

  return 0;
}

export function test_static_helpers_and_security(): i32 {
  arenaInit(16);

  // MIME detection
  if (!detectMimeType(sv("index.html" as u8*)).equals(sv("text/html; charset=utf-8" as u8*))) return 1;
  if (!detectMimeType(sv("app.mjs" as u8*)).equals(sv("application/javascript; charset=utf-8" as u8*))) return 2;
  if (!detectMimeType(sv("bundle.js" as u8*)).equals(sv("application/javascript; charset=utf-8" as u8*))) return 3;
  if (!detectMimeType(sv("site.css" as u8*)).equals(sv("text/css; charset=utf-8" as u8*))) return 4;
  if (!detectMimeType(sv("mod.wasm" as u8*)).equals(sv("application/wasm" as u8*))) return 5;
  if (!detectMimeType(sv("data.json" as u8*)).equals(sv("application/json" as u8*))) return 6;
  if (!detectMimeType(sv("icon.svg" as u8*)).equals(sv("image/svg+xml" as u8*))) return 7;
  if (!detectMimeType(sv("img.png" as u8*)).equals(sv("image/png" as u8*))) return 8;
  if (!detectMimeType(sv("photo.jpg" as u8*)).equals(sv("image/jpeg" as u8*))) return 9;
  if (!detectMimeType(sv("readme.txt" as u8*)).equals(sv("text/plain; charset=utf-8" as u8*))) return 10;
  if (!detectMimeType(sv("feed.xml" as u8*)).equals(sv("application/xml" as u8*))) return 11;
  if (!detectMimeType(sv("doc.pdf" as u8*)).equals(sv("application/pdf" as u8*))) return 12;

  // Path safety
  if (!isSafeStaticSubpath(sv("assets/app.js" as u8*))) return 13;
  if (!isSafeStaticSubpath(sv("foo..bar.txt" as u8*))) return 14;
  if (isSafeStaticSubpath(sv("../etc/passwd" as u8*))) return 15;
  if (isSafeStaticSubpath(sv("a/../b" as u8*))) return 16;
  if (isSafeStaticSubpath(sv("\\win\\system32" as u8*))) return 17;
  if (isSafeStaticSubpath(sv("/abs/path" as u8*))) return 18;
  if (isSafeStaticSubpath(sv("" as u8*))) return 19;

  // ETag + buildStaticResponse (200, 304, 403)
  let body = sv("console.log('hi');" as u8*);
  let etag = computeETag(body);
  if (etag.len < 4) return 20;
  let b0: u8 = 0u8;
  let bLast: u8 = 0u8;
  unsafe {
    b0 = etag.data[0];
    bLast = etag.data[etag.len - 1];
  }
  if (b0 != 34u8 || bLast != 34u8) return 21;

  let req200 = makeReq("GET" as u8*, "/assets/app.js" as u8*, new Vector<HttpHeader>(1), "" as u8*);
  let r200 = buildStaticResponse(req200, sv("assets/app.js" as u8*), body, sv("max-age=3600" as u8*));
  if (r200.statusCode != 200) return 22;
  if (!r200.body.equals(body)) return 23;
  let r200Tag = r200.getHeader(sv("ETag" as u8*));
  if (r200Tag == null || !r200Tag.equals(etag)) return 24;
  let r200Cc = r200.getHeader(sv("Cache-Control" as u8*));
  if (r200Cc == null || !r200Cc.equals(sv("max-age=3600" as u8*))) return 25;

  let hdr304 = new Vector<HttpHeader>(1);
  hdr304.push(HttpHeader { name: sv("If-None-Match" as u8*), value: etag });
  let req304 = makeReq("GET" as u8*, "/assets/app.js" as u8*, hdr304, "" as u8*);
  let r304 = buildStaticResponse(req304, sv("assets/app.js" as u8*), body, sv("max-age=3600" as u8*));
  if (r304.statusCode != 304) return 26;
  if (!r304.body.isEmpty()) return 27;

  let r403 = buildStaticResponse(req200, sv("../secret.txt" as u8*), body, sv("no-store" as u8*));
  if (r403.statusCode != 403) return 28;

  return 0;
}

export function test_rpc_cbor_and_json_roundtrip(): i32 {
  arenaInit(16);

  // Build binary payload with zero byte and high bytes (non-UTF-8).
  let binBuf = new ByteBuffer(4);
  binBuf.writeByte(0x00);
  binBuf.writeByte(0xff);
  binBuf.writeByte(0x80);
  binBuf.writeByte(0x42);
  let binPayload = binBuf.toView();

  // Exact 64-bit ID beyond JS safe-integer range (2^53)
  let exactId: i64 = 9007199254740993 as i64;

  // CBOR envelope direct round-trip
  let directResp = RpcResponse {
    id: exactId,
    ok: true,
    body: binPayload,
    errorCode: sv("" as u8*),
    errorMessage: sv("" as u8*),
    encoding: RpcEncoding.Cbor,
  };
  let encoded = encodeRpcEnvelopeCbor(directResp);
  let decoded = decodeRpcEnvelopeCbor(encoded.data, encoded.len) catch (_e) { return 1; };
  if (decoded.id != exactId) return 2;
  if (!decoded.ok) return 3;
  if (decoded.encoding != RpcEncoding.Cbor) return 4;
  if (!decoded.body.equals(binPayload)) return 5;

  // JSON envelope check
  let jsonEnv = encodeRpcEnvelopeJson(RpcResponse {
    id: exactId,
    ok: true,
    body: sv("hello" as u8*),
    errorCode: sv("" as u8*),
    errorMessage: sv("" as u8*),
    encoding: RpcEncoding.Json,
  });
  let expectedJson = sv("{\"id\":9007199254740993,\"ok\":true,\"body\":\"hello\",\"errorCode\":\"\",\"errorMessage\":\"\"}" as u8*);
  if (!jsonEnv.equals(expectedJson)) return 6;

  // RpcRouter negotiation + dispatch (CBOR)
  let router = new RpcRouter();
  router.register(sv("echo.bin" as u8*), (r: RpcRequest): RpcResponse => {
    return RpcResponse {
      id: r.id,
      ok: true,
      body: r.body,
      errorCode: sv("" as u8*),
      errorMessage: sv("" as u8*),
      encoding: r.encoding,
    };
  });

  let cborHdrs = new Vector<HttpHeader>(3);
  cborHdrs.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("application/cbor" as u8*) });
  cborHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: sv("9007199254740993" as u8*) });
  let cborReq = makeReqView("POST" as u8*, "/rpc/echo.bin" as u8*, cborHdrs, binPayload);
  if (negotiateRpcEncoding(cborReq) != RpcEncoding.Cbor) return 7;
  let cborHttpRes = router.dispatch(cborReq);
  if (cborHttpRes.statusCode != 200) return 8;
  let cborCt = cborHttpRes.getHeader(sv("Content-Type" as u8*));
  if (cborCt == null || !cborCt.equals(sv("application/cbor" as u8*))) return 9;
  let decRes = decodeRpcEnvelopeCbor(cborHttpRes.body.data, cborHttpRes.body.len) catch (_e) { return 10; };
  if (decRes.id != exactId || !decRes.ok || !decRes.body.equals(binPayload)) return 11;

  // RpcRouter negotiation + dispatch (JSON default)
  let jsonHdrs = new Vector<HttpHeader>(1);
  jsonHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: sv("42" as u8*) });
  let jsonReq = makeReq("POST" as u8*, "/rpc/echo.bin" as u8*, jsonHdrs, "ping" as u8*);
  if (negotiateRpcEncoding(jsonReq) != RpcEncoding.Json) return 12;
  let jsonHttpRes = router.dispatch(jsonReq);
  if (jsonHttpRes.statusCode != 200) return 13;
  let jsonCt = jsonHttpRes.getHeader(sv("Content-Type" as u8*));
  if (jsonCt == null || !jsonCt.equals(sv("application/json" as u8*))) return 14;
  if (!jsonHttpRes.body.equals(sv("{\"id\":42,\"ok\":true,\"body\":\"ping\",\"errorCode\":\"\",\"errorMessage\":\"\"}" as u8*))) {
    return 15;
  }

  // Unknown method -> METHOD_NOT_FOUND envelope (CBOR & JSON)
  let missCbor = router.dispatch(makeReq("POST" as u8*, "/rpc/nope" as u8*, cborHdrs, "" as u8*));
  if (missCbor.statusCode != 400) return 16;
  let missDec = decodeRpcEnvelopeCbor(missCbor.body.data, missCbor.body.len) catch (_e) { return 17; };
  if (missDec.ok || !missDec.errorCode.equals(sv("METHOD_NOT_FOUND" as u8*))) return 18;

  let missJson = router.dispatch(makeReq("POST" as u8*, "/rpc/nope" as u8*, jsonHdrs, "" as u8*));
  if (missJson.statusCode != 400) return 19;
  if (!missJson.body.contains(sv("\"errorCode\":\"METHOD_NOT_FOUND\"" as u8*))) return 20;

  return 0;
}
