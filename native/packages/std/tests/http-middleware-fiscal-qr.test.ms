// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 4 tests: HTTP middleware suite, RFC 8785 JCS, ZATCA Phase 1/2 BER TLV, and pure-MS QR generator.
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { ErrorKind } from "@modelscript/std/core/error";
import { jwtSignHs256 } from "@modelscript/std/crypto/jwt";
import {
  QrEccLevel,
  QrMatrix,
  ZatcaTlvField,
  canonicalizeJson,
  decodeZatcaTlv,
  encodeQrCode,
  encodeZatcaPhase1QrBase64,
  encodeZatcaPhase2QrBase64,
} from "@modelscript/std/data";
import { base64Decode } from "@modelscript/std/encoding/base64";
import {
  CookieOptions,
  CorsConfig,
  HttpHeader,
  HttpRequest,
  HttpResponse,
  HttpRouter,
  RateLimiter,
  RouteContext,
  corsMiddleware,
  extractBearerToken,
  formatSetCookie,
  jwtHs256Middleware,
  parseCookies,
  rateLimitMiddleware,
  securityHeadersMiddleware,
  withResponseHeader,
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

function repeatChar(ch: i32, count: isize): String {
  let buf = new ByteBuffer(count);
  for (let i: isize = 0; i < count; i += 1) {
    buf.writeByte(ch);
  }
  return buf.toView();
}

function checkFinder(qr: QrMatrix, ox: i32, oy: i32): bool {
  for (let dy = 0; dy < 7; dy += 1) {
    for (let dx = 0; dx < 7; dx += 1) {
      let inBorder = dx == 0 || dx == 6 || dy == 0 || dy == 6;
      let inCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
      let expected = inBorder || inCenter;
      if (qr.get(ox + dx, oy + dy) != expected) return false;
    }
  }
  return true;
}

class FakeClock {
  nowMs: i64;
  constructor(ms: i64) {
    this.nowMs = ms;
  }
}

export function test_cors_preflight_and_get(): i32 {
  arenaInit(16);
  let router = new HttpRouter();
  let cfg = CorsConfig.new(
    sv("https://app.example.com" as u8*),
    sv("GET, POST, OPTIONS" as u8*),
    sv("Authorization, Content-Type" as u8*),
    true,
    3600
  );
  router.use(corsMiddleware(cfg));
  router.get(sv("/api/ping" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("pong" as u8*));
  });

  // Preflight OPTIONS -> 204 No Content with CORS headers
  let optRes = router.dispatch(makeReq("OPTIONS" as u8*, "/api/ping" as u8*, new Vector<HttpHeader>(2), "" as u8*));
  if (optRes.statusCode != 204) return 1;
  if (!optRes.reason.equals(sv("No Content" as u8*))) return 2;
  let ao1 = optRes.getHeader(sv("Access-Control-Allow-Origin" as u8*));
  if (ao1 == null || !ao1.equals(sv("https://app.example.com" as u8*))) return 3;
  let am1 = optRes.getHeader(sv("Access-Control-Allow-Methods" as u8*));
  if (am1 == null || !am1.equals(sv("GET, POST, OPTIONS" as u8*))) return 4;
  let ah1 = optRes.getHeader(sv("Access-Control-Allow-Headers" as u8*));
  if (ah1 == null || !ah1.equals(sv("Authorization, Content-Type" as u8*))) return 5;
  let ac1 = optRes.getHeader(sv("Access-Control-Allow-Credentials" as u8*));
  if (ac1 == null || !ac1.equals(sv("true" as u8*))) return 6;
  let ma1 = optRes.getHeader(sv("Access-Control-Max-Age" as u8*));
  if (ma1 == null || !ma1.equals(sv("3600" as u8*))) return 7;

  // Normal GET -> 200 with handler body and CORS headers
  let getRes = router.dispatch(makeReq("GET" as u8*, "/api/ping" as u8*, new Vector<HttpHeader>(2), "" as u8*));
  if (getRes.statusCode != 200) return 8;
  if (!getRes.body.equals(sv("pong" as u8*))) return 9;
  let ao2 = getRes.getHeader(sv("Access-Control-Allow-Origin" as u8*));
  if (ao2 == null || !ao2.equals(sv("https://app.example.com" as u8*))) return 10;
  let ac2 = getRes.getHeader(sv("Access-Control-Allow-Credentials" as u8*));
  if (ac2 == null || !ac2.equals(sv("true" as u8*))) return 11;

  return 0;
}

export function test_cookies_parse_and_format(): i32 {
  arenaInit(16);
  let hdrs = new Vector<HttpHeader>(4);
  hdrs.push(HttpHeader { name: sv("Cookie" as u8*), value: sv("session=abc123; theme = dark ; empty=" as u8*) });
  hdrs.push(HttpHeader { name: sv("cookie" as u8*), value: sv("lang=ar-SA;  flag=1" as u8*) });
  let req = makeReq("GET" as u8*, "/" as u8*, hdrs, "" as u8*);

  let cookies: HashMap<String, String> = parseCookies(req);
  let sess = cookies.get(sv("session" as u8*));
  if (sess == null || !sess.equals(sv("abc123" as u8*))) return 1;
  let theme = cookies.get(sv("theme" as u8*));
  if (theme == null || !theme.equals(sv("dark" as u8*))) return 2;
  let empty = cookies.get(sv("empty" as u8*));
  if (empty == null || !empty.isEmpty()) return 3;
  let lang = cookies.get(sv("lang" as u8*));
  if (lang == null || !lang.equals(sv("ar-SA" as u8*))) return 4;
  let flag = cookies.get(sv("flag" as u8*));
  if (flag == null || !flag.equals(sv("1" as u8*))) return 5;

  let opts = CookieOptions.new(true, true, sv("Strict" as u8*), sv("/" as u8*), 86400);
  let setCookie = formatSetCookie(sv("sid" as u8*), sv("xyz" as u8*), opts);
  let expected = sv("sid=xyz; Path=/; Max-Age=86400; SameSite=Strict; Secure; HttpOnly" as u8*);
  if (!setCookie.equals(expected)) return 6;

  // withResponseHeader leaves original response untouched
  let base = HttpResponse {
    statusCode: 200,
    reason: sv("OK" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(2),
    body: sv("ok" as u8*),
  };
  let mod = withResponseHeader(base, sv("Set-Cookie" as u8*), setCookie);
  if (base.headers.len != 0) return 7;
  if (mod.headers.len != 1) return 8;
  let sc = mod.getHeader(sv("Set-Cookie" as u8*));
  if (sc == null || !sc.equals(expected)) return 9;

  return 0;
}

export function test_jwt_hs256_middleware(): i32 {
  arenaInit(16);
  let secret = sv("track4-super-secret-key" as u8*);
  let nowSec: i64 = 1700000000 as i64;
  let validPayload = sv("{\"sub\":\"u1\",\"exp\":1700003600}" as u8*);
  let expiredPayload = sv("{\"sub\":\"u1\",\"exp\":1699999900}" as u8*);

  let validTok = jwtSignHs256(validPayload, secret, sv("k1" as u8*));
  let expiredTok = jwtSignHs256(expiredPayload, secret, sv("k1" as u8*));
  let wrongTok = jwtSignHs256(validPayload, sv("other-secret" as u8*), sv("k1" as u8*));

  let router = new HttpRouter();
  router.use(jwtHs256Middleware(secret, nowSec));
  router.get(sv("/secure" as u8*), (ctx: RouteContext): HttpResponse => {
    let p = ctx.param(sv("__jwt_payload" as u8*));
    let t = ctx.param(sv("__tenant_id" as u8*));
    if (p == null) return ctx.text(500, sv("missing jwt payload" as u8*));
    if (t == null) return ctx.text(200, p);
    return ctx.text(200, t.add(sv("|" as u8*)).add(p));
  });

  // Case-insensitive Bearer extraction
  let hOk = new Vector<HttpHeader>(2);
  hOk.push(HttpHeader { name: sv("authorization" as u8*), value: sv("bEaReR " as u8*).add(validTok) });
  hOk.push(HttpHeader { name: sv("X-Tenant-Id" as u8*), value: sv("tenant-sa" as u8*) });
  let reqOk = makeReq("GET" as u8*, "/secure" as u8*, hOk, "" as u8*);

  let extracted = extractBearerToken(reqOk);
  if (extracted == null || !extracted.equals(validTok)) return 1;

  let resOk = router.dispatch(reqOk);
  if (resOk.statusCode != 200) return 2;
  if (!resOk.body.equals(sv("tenant-sa|" as u8*).add(validPayload))) return 3;

  // Missing token -> 401 + WWW-Authenticate
  let resMissing = router.dispatch(makeReq("GET" as u8*, "/secure" as u8*, new Vector<HttpHeader>(2), "" as u8*));
  if (resMissing.statusCode != 401) return 4;
  let wa1 = resMissing.getHeader(sv("WWW-Authenticate" as u8*));
  if (wa1 == null || !wa1.equals(sv("Bearer" as u8*))) return 5;

  // Tampered / wrong secret -> 401 + WWW-Authenticate
  let hWrong = new Vector<HttpHeader>(2);
  hWrong.push(HttpHeader { name: sv("Authorization" as u8*), value: sv("Bearer " as u8*).add(wrongTok) });
  let resWrong = router.dispatch(makeReq("GET" as u8*, "/secure" as u8*, hWrong, "" as u8*));
  if (resWrong.statusCode != 401) return 6;
  let wa2 = resWrong.getHeader(sv("WWW-Authenticate" as u8*));
  if (wa2 == null || !wa2.equals(sv("Bearer" as u8*))) return 7;

  // Expired -> 401 + WWW-Authenticate
  let hExp = new Vector<HttpHeader>(2);
  hExp.push(HttpHeader { name: sv("Authorization" as u8*), value: sv("Bearer " as u8*).add(expiredTok) });
  let resExp = router.dispatch(makeReq("GET" as u8*, "/secure" as u8*, hExp, "" as u8*));
  if (resExp.statusCode != 401) return 8;
  let wa3 = resExp.getHeader(sv("WWW-Authenticate" as u8*));
  if (wa3 == null || !wa3.equals(sv("Bearer" as u8*))) return 9;

  return 0;
}

export function test_security_headers_and_rate_limiter(): i32 {
  arenaInit(16);
  let clock = new FakeClock(0 as i64);
  let limiter = new RateLimiter(2, 1);
  let router = new HttpRouter();
  router.use(securityHeadersMiddleware());
  router.use(rateLimitMiddleware(limiter, (): i64 => { return clock.nowMs; }));
  router.get(sv("/hello" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("hi" as u8*));
  });

  let hdrs = new Vector<HttpHeader>(2);
  hdrs.push(HttpHeader { name: sv("X-Forwarded-For" as u8*), value: sv("10.0.0.1, 10.0.0.2" as u8*) });

  // allow #1
  let r1 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs, "" as u8*));
  if (r1.statusCode != 200) return 1;
  let xcto = r1.getHeader(sv("X-Content-Type-Options" as u8*));
  if (xcto == null || !xcto.equals(sv("nosniff" as u8*))) return 2;
  let xfo = r1.getHeader(sv("X-Frame-Options" as u8*));
  if (xfo == null || !xfo.equals(sv("DENY" as u8*))) return 3;
  let rp = r1.getHeader(sv("Referrer-Policy" as u8*));
  if (rp == null || !rp.equals(sv("strict-origin-when-cross-origin" as u8*))) return 4;

  // allow #2
  let r2 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs, "" as u8*));
  if (r2.statusCode != 200) return 5;

  // reject #3 -> 429
  let r3 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs, "" as u8*));
  if (r3.statusCode != 429) return 6;
  if (!r3.reason.equals(sv("Too Many Requests" as u8*))) return 7;

  // still rejected after 500ms (only 0.5 token refilled)
  clock.nowMs = 500 as i64;
  let r4 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs, "" as u8*));
  if (r4.statusCode != 429) return 8;

  // allowed after 1000ms (1.0 token refilled)
  clock.nowMs = 1000 as i64;
  let r5 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs, "" as u8*));
  if (r5.statusCode != 200) return 9;

  // separate client key has its own full bucket
  let hdrs2 = new Vector<HttpHeader>(2);
  hdrs2.push(HttpHeader { name: sv("X-Forwarded-For" as u8*), value: sv("10.0.0.9" as u8*) });
  let r6 = router.dispatch(makeReq("GET" as u8*, "/hello" as u8*, hdrs2, "" as u8*));
  if (r6.statusCode != 200) return 10;

  return 0;
}

export function test_jcs_canonicalize_json(): i32 {
  arenaInit(16);

  // Nested objects, whitespace stripping, minimal escaping, number normalization
  let input = sv(" { \"z\": [ true , false , null , -0 , 1.500 , 1.0 , 1E+2 ], \"a\": { \"b\": \"hi\\/\\u0007\\n\", \"a\": 0.0000005 }, \"big\": 1000000000000000000000 } " as u8*);
  let canon = canonicalizeJson(input) catch (_e) { return 1; };
  let expected = sv("{\"a\":{\"a\":5e-7,\"b\":\"hi/\\u0007\\n\"},\"big\":1e+21,\"z\":[true,false,null,0,1.5,1,100]}" as u8*);
  if (!canon.equals(expected)) return 2;

  // Unicode object key sorting (ASCII < Latin < Arabic)
  let uni = sv("{\"م\":2,\"b\":1,\"é\":3}" as u8*);
  let uniCanon = canonicalizeJson(uni) catch (_e) { return 3; };
  let uniExpected = sv("{\"b\":1,\"é\":3,\"م\":2}" as u8*);
  if (!uniCanon.equals(uniExpected)) return 4;

  // Malformed inputs must throw InvalidInput
  let e1 = 0;
  canonicalizeJson(sv("{" as u8*)) catch (e) { e1 = e.kind; };
  if (e1 != (ErrorKind.InvalidInput as i32)) return 5;

  let e2 = 0;
  canonicalizeJson(sv("[1,2,]" as u8*)) catch (e) { e2 = e.kind; };
  if (e2 != (ErrorKind.InvalidInput as i32)) return 6;

  let e3 = 0;
  canonicalizeJson(sv("{\"a\":1} extra" as u8*)) catch (e) { e3 = e.kind; };
  if (e3 != (ErrorKind.InvalidInput as i32)) return 7;

  let e4 = 0;
  canonicalizeJson(sv("01" as u8*)) catch (e) { e4 = e.kind; };
  if (e4 != (ErrorKind.InvalidInput as i32)) return 8;

  return 0;
}

export function test_zatca_phase1_and_phase2_tlv(): i32 {
  arenaInit(16);

  // Phase 1 with Arabic seller name
  let seller = sv("شركة النور للتجارة" as u8*);
  let vatNo = sv("300000000000003" as u8*);
  let ts = sv("2026-12-29T05:00:00Z" as u8*);
  let total = sv("115.00" as u8*);
  let vatTotal = sv("15.00" as u8*);

  let b64 = encodeZatcaPhase1QrBase64(seller, vatNo, ts, total, vatTotal);
  let raw = base64Decode(b64) catch (_e) { return 1; };
  let fields: Vector<ZatcaTlvField> = decodeZatcaTlv(raw.data, raw.len) catch (_e) { return 2; };
  if (fields.len != 5) return 3;
  if (fields.get(0).tag != 1u8 || !fields.get(0).value.equals(seller)) return 4;
  if (fields.get(1).tag != 2u8 || !fields.get(1).value.equals(vatNo)) return 5;
  if (fields.get(2).tag != 3u8 || !fields.get(2).value.equals(ts)) return 6;
  if (fields.get(3).tag != 4u8 || !fields.get(3).value.equals(total)) return 7;
  if (fields.get(4).tag != 5u8 || !fields.get(4).value.equals(vatTotal)) return 8;

  // Phase 2 with >127-byte signature (BER 0x81) and >255-byte pubKey (BER 0x82)
  let xmlHash = sv("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/==" as u8*);
  let sig = repeatChar(83, 160);    // 160 bytes -> 0x81 0xA0
  let pubKey = repeatChar(80, 280); // 280 bytes -> 0x82 0x01 0x18

  let b64p2 = encodeZatcaPhase2QrBase64(seller, vatNo, ts, total, vatTotal, xmlHash, sig, pubKey);
  let raw2 = base64Decode(b64p2) catch (_e) { return 9; };
  let fields2: Vector<ZatcaTlvField> = decodeZatcaTlv(raw2.data, raw2.len) catch (_e) { return 10; };
  if (fields2.len != 8) return 11;
  if (fields2.get(5).tag != 6u8 || !fields2.get(5).value.equals(xmlHash)) return 12;
  if (fields2.get(6).tag != 7u8 || !fields2.get(6).value.equals(sig)) return 13;
  if (fields2.get(7).tag != 8u8 || !fields2.get(7).value.equals(pubKey)) return 14;

  // Verify BER 0x81 marker exists right before tag 7 payload (skip first 6 fields)
  let offset: isize = 0;
  for (let i = 0; i < 6; i += 1) {
    offset += 2 + fields2.get(i as isize).value.len;
  }
  unsafe {
    if (raw2.data[offset] != 7u8 || raw2.data[offset + 1] != 0x81u8 || raw2.data[offset + 2] != 160u8) {
      return 15;
    }
    let pkOff = offset + 3 + 160;
    if (raw2.data[pkOff] != 8u8 || raw2.data[pkOff + 1] != 0x82u8 || raw2.data[pkOff + 2] != 0x01u8 || raw2.data[pkOff + 3] != 0x18u8) {
      return 16;
    }
  }

  // Truncated TLV throws InvalidInput
  let errKind = 0;
  decodeZatcaTlv(raw.data, raw.len - 2) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 17;

  return 0;
}

export function test_qr_code_matrix_and_svg(): i32 {
  arenaInit(16);

  // Version 1 short payload -> 21x21
  let qr1 = encodeQrCode(sv("HELLO" as u8*), QrEccLevel.M) catch (_e) { return 1; };
  if (qr1.version != 1) return 2;
  if (qr1.size != 21) return 3;
  if (!checkFinder(qr1, 0, 0)) return 4;
  if (!checkFinder(qr1, qr1.size - 7, 0)) return 5;
  if (!checkFinder(qr1, 0, qr1.size - 7)) return 6;
  // Dark module at (8, 4 * version + 9)
  if (!qr1.get(8, 4 * qr1.version + 9)) return 7;
  // Timing pattern alternates on row 6 and col 6
  if (!qr1.get(8, 6) || qr1.get(9, 6)) return 8;
  if (!qr1.get(6, 8) || qr1.get(6, 9)) return 9;

  // Longer ZATCA Phase 1 Base64 payload auto-selects higher version
  let zatcaB64 = encodeZatcaPhase1QrBase64(
    sv("شركة النور للتجارة" as u8*),
    sv("300000000000003" as u8*),
    sv("2026-12-29T05:00:00Z" as u8*),
    sv("115.00" as u8*),
    sv("15.00" as u8*)
  );
  let qrZ = encodeQrCode(zatcaB64, QrEccLevel.M) catch (_e) { return 10; };
  if (qrZ.version < 2 || qrZ.version > 10) return 11;
  if (qrZ.size != 17 + 4 * qrZ.version) return 12;
  if (!checkFinder(qrZ, 0, 0)) return 13;
  if (!checkFinder(qrZ, qrZ.size - 7, 0)) return 14;
  if (!checkFinder(qrZ, 0, qrZ.size - 7)) return 15;
  if (!qrZ.get(8, 4 * qrZ.version + 9)) return 16;

  // SVG output well-formed
  let svg = qr1.toSvg(4, 2);
  if (!svg.startsWith(sv("<svg " as u8*))) return 17;
  if (!svg.contains(sv("<rect " as u8*))) return 18;
  if (!svg.endsWith(sv("</svg>" as u8*))) return 19;

  // Oversized payload > V10 capacity throws InvalidInput
  let tooBig = repeatChar(65, 300);
  let overErr = 0;
  encodeQrCode(tooBig, QrEccLevel.L) catch (e) { overErr = e.kind; };
  if (overErr != (ErrorKind.InvalidInput as i32)) return 20;

  return 0;
}
