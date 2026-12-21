// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 tests: modular `@modelscript/std/http`, `Dns`, and `Ipv6Address` in `@modelscript/std/net`.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import {
  HttpClient,
  HttpHeader,
  HttpHeaders,
  HttpRequest,
  HttpResponse,
  HttpServer,
  HttpStatus,
  QueryParam,
  Url,
  UrlParts,
  buildHttpRequest,
  containsCrLf,
  decodeChunkedBody,
  formatHttpRequest,
  formatHttpResponse,
  parseHttpRequest,
  parseHttpResponse,
  parseQueryString,
  parseUrl,
  statusReason,
  urlDecode,
  urlEncode,
} from "@modelscript/std/http";
import { Dns, Ipv6Address, SocketAddress } from "@modelscript/std/net";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function echoHandler(req: HttpRequest): HttpResponse {
  let headers = new Vector<HttpHeader>(2);
  headers.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("text/plain" as u8*) });
  return HttpResponse {
    statusCode: 200,
    reason: sv("OK" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: headers,
    body: req.body,
  };
}

export function test_http_status_helper(): i32 {
  arenaInit(16);
  if (!HttpStatus.reason(200).equals(sv("OK" as u8*))) return 1;
  if (!statusReason(404).equals(sv("Not Found" as u8*))) return 2;
  if (!HttpStatus.reason(503).equals(sv("Service Unavailable" as u8*))) return 3;
  if (!HttpStatus.isInformational(101)) return 4;
  if (HttpStatus.isInformational(200)) return 5;
  if (!HttpStatus.isSuccess(200)) return 6;
  if (!HttpStatus.isSuccess(204)) return 7;
  if (HttpStatus.isSuccess(301)) return 8;
  if (!HttpStatus.isRedirect(302)) return 9;
  if (!HttpStatus.isClientError(400)) return 10;
  if (!HttpStatus.isClientError(429)) return 11;
  if (!HttpStatus.isServerError(500)) return 12;
  if (!HttpStatus.isError(404)) return 13;
  if (!HttpStatus.isError(502)) return 14;
  if (HttpStatus.isError(200)) return 15;
  if (!HttpStatus.isValid(100)) return 16;
  if (!HttpStatus.isValid(599)) return 17;
  if (HttpStatus.isValid(99)) return 18;
  if (HttpStatus.isValid(600)) return 19;
  return 0;
}

export function test_http_url_encode_decode_roundtrip(): i32 {
  arenaInit(16);
  // Empty string
  if (!urlEncode(sv("" as u8*)).isEmpty()) return 1;
  if (!urlDecode(sv("" as u8*)).isEmpty()) return 2;

  // Unreserved characters remain unchanged
  let unres = sv("AZaz09-_.~" as u8*);
  if (!Url.encode(unres).equals(unres)) return 3;
  if (!Url.decode(Url.encode(unres)).equals(unres)) return 4;

  // Reserved characters and spaces encode as uppercase %XX and round-trip
  let raw = sv("hello world!/a?b=c&d=100%#frag" as u8*);
  let enc = urlEncode(raw);
  if (!enc.equals(sv("hello%20world%21%2Fa%3Fb%3Dc%26d%3D100%25%23frag" as u8*))) return 5;
  if (!urlDecode(enc).equals(raw)) return 6;

  // Form `+` decoding still works
  if (!Url.decode(sv("a+b%20c" as u8*)).equals(sv("a b c" as u8*))) return 7;

  // Url.parse and Url.parseQuery
  let parts: UrlParts = Url.parse(sv("https://user:pw@example.com:8443/v1/items?k=a+b&flag#s" as u8*)) catch (e) {
    let _e = e;
    return 8;
  };
  if (!parts.scheme.equals(sv("https" as u8*))) return 9;
  if (!parts.host.equals(sv("example.com" as u8*))) return 10;
  if (parts.port != 8443) return 11;
  if (!parts.path.equals(sv("/v1/items" as u8*))) return 12;
  if (!parts.fragment.equals(sv("s" as u8*))) return 13;

  let q1: Vector<QueryParam> = Url.parseQuery(parts.query);
  let q2: Vector<QueryParam> = parseQueryString(parts.query);
  if (q1.len != 2 || q2.len != 2) return 14;
  if (!q1.get(0).key.equals(sv("k" as u8*)) || !q1.get(0).value.equals(sv("a b" as u8*))) return 15;
  if (!q1.get(1).key.equals(sv("flag" as u8*)) || !q1.get(1).value.isEmpty()) return 16;

  let pFree = parseUrl(sv("http://localhost/ping" as u8*)) catch (e) { let _e = e; return 17; };
  if (pFree.port != 80) return 18;
  return 0;
}

export function test_http_headers_and_crlf(): i32 {
  arenaInit(16);
  let hdrs = new HttpHeaders(4);
  if (hdrs.len() != 0) return 1;
  if (hdrs.has(sv("Host" as u8*))) return 2;

  hdrs.set(sv("Content-Type" as u8*), sv("application/json" as u8*));
  hdrs.set(sv("X-Custom" as u8*), sv("one" as u8*));
  if (hdrs.len() != 2) return 3;
  if (!hdrs.has(sv("content-type" as u8*))) return 4;
  let ct = hdrs.get(sv("CONTENT-TYPE" as u8*));
  if (ct == null || !ct.equals(sv("application/json" as u8*))) return 5;

  // Case-insensitive overwrite keeps single entry
  hdrs.set(sv("x-custom" as u8*), sv("two" as u8*));
  if (hdrs.len() != 2) return 6;
  let xc = hdrs.get(sv("X-CUSTOM" as u8*));
  if (xc == null || !xc.equals(sv("two" as u8*))) return 7;
  if (hdrs.items().len != 2) return 8;

  // CRLF injection guards
  if (!containsCrLf(sv("a\r\nb" as u8*))) return 9;
  if (!HttpHeaders.containsCrLf(sv("a\nb" as u8*))) return 10;
  if (!HttpHeaders.containsCrLf(sv("a\rb" as u8*))) return 11;
  if (containsCrLf(sv("clean-value" as u8*))) return 12;

  hdrs.set(sv("X-Bad\r\nName" as u8*), sv("v" as u8*));
  hdrs.set(sv("X-BadVal" as u8*), sv("v1\r\nInjected: 1" as u8*));
  if (hdrs.len() != 2) return 13;
  if (hdrs.has(sv("X-BadVal" as u8*))) return 14;
  return 0;
}

export function test_http_request_and_response_methods(): i32 {
  arenaInit(16);
  let rawReq = sv("POST /items HTTP/1.1\r\nHost: api.local\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello" as u8*);
  let req = HttpRequest.parse(rawReq) catch (e) { let _e = e; return 1; };
  if (!req.method.equals(sv("POST" as u8*))) return 2;
  let hostVal = req.header(sv("host" as u8*));
  if (hostVal == null || !hostVal.equals(sv("api.local" as u8*))) return 3;
  let ctVal = req.getHeader(sv("CONTENT-TYPE" as u8*));
  if (ctVal == null || !ctVal.equals(sv("text/plain" as u8*))) return 4;
  if (!HttpRequest.format(req).equals(rawReq)) return 5;
  if (!formatHttpRequest(req).equals(rawReq)) return 6;
  let req2 = parseHttpRequest(rawReq) catch (e) { let _e = e; return 7; };
  if (!req2.body.equals(sv("hello" as u8*))) return 8;

  // buildHttpRequest CRLF rejection
  let badHost = false;
  buildHttpRequest(sv("GET" as u8*), sv("a\r\nb" as u8*), sv("/" as u8*), sv("" as u8*), sv("" as u8*)) catch (e) {
    badHost = e.kind == (ErrorKind.InvalidInput as i32);
  };
  if (!badHost) return 9;

  let badPath = false;
  buildHttpRequest(sv("GET" as u8*), sv("a" as u8*), sv("/x\n" as u8*), sv("" as u8*), sv("" as u8*)) catch (e) {
    badPath = e.kind == (ErrorKind.InvalidInput as i32);
  };
  if (!badPath) return 10;

  let rawRes = sv("HTTP/1.1 200 OK\r\nX-Id: 7\r\nContent-Length: 2\r\n\r\nhi" as u8*);
  let res = HttpResponse.parse(rawRes) catch (e) { let _e = e; return 11; };
  if (res.statusCode != 200) return 12;
  let xid = res.header(sv("x-id" as u8*));
  if (xid == null || !xid.equals(sv("7" as u8*))) return 13;
  let xid2 = res.getHeader(sv("X-ID" as u8*));
  if (xid2 == null || !xid2.equals(sv("7" as u8*))) return 14;
  if (!HttpResponse.format(res).equals(rawRes)) return 15;
  if (!formatHttpResponse(res).equals(rawRes)) return 16;
  let res2 = parseHttpResponse(rawRes) catch (e) { let _e = e; return 17; };
  if (!res2.body.equals(sv("hi" as u8*))) return 18;

  let chunked = decodeChunkedBody(sv("2\r\nhi\r\n0\r\n\r\n" as u8*)) catch (e) { let _e = e; return 19; };
  if (!chunked.equals(sv("hi" as u8*))) return 20;
  return 0;
}

export function test_http_client_and_server_api(): i32 {
  arenaInit(16);
  let client = new HttpClient(SocketAddress.loopback(1), sv("127.0.0.1" as u8*));
  if (client.address.port != 1) return 1;
  if (!client.host.equals(sv("127.0.0.1" as u8*))) return 2;

  let getErr = 0;
  client.get(sv("/health" as u8*)) catch (e) { getErr = e.kind; };
  if (getErr != (ErrorKind.Unsupported as i32) &&
    getErr != (ErrorKind.ConnectionRefused as i32) &&
    getErr != (ErrorKind.PermissionDenied as i32)) {
    return 3;
  }

  let postErr = 0;
  client.post(sv("/echo" as u8*), sv("text/plain" as u8*), sv("ping" as u8*)) catch (e) { postErr = e.kind; };
  if (postErr != (ErrorKind.Unsupported as i32) &&
    postErr != (ErrorKind.ConnectionRefused as i32) &&
    postErr != (ErrorKind.PermissionDenied as i32)) {
    return 4;
  }

  let bindErr = 0;
  let bound = false;
  try {
    let server = HttpServer.bind(SocketAddress.loopback(0));
    bound = true;
    let p = server.localPort();
    if (p <= 0) {
      server.close() catch (_ce) {};
      return 5;
    }
    // Keep serveOnce type-checked without blocking on accept in single-threaded WASI tests.
    let never = false;
    if (never) {
      server.serveOnce(echoHandler);
    }
    server.close();
  } catch (e) {
    bindErr = e.kind;
  }
  if (!bound && bindErr != (ErrorKind.Unsupported as i32)) return 6;
  return 0;
}

export function test_ipv6_address(): i32 {
  arenaInit(16);
  let lo = Ipv6Address.loopback();
  let unspec = Ipv6Address.unspecified();
  if (!lo.toString().equals(sv("::1" as u8*))) return 1;
  if (!unspec.toString().equals(sv("::" as u8*))) return 2;
  if (lo.equals(unspec)) return 3;
  if (unspec.compare(lo) >= 0) return 4;
  if (lo.compare(unspec) <= 0) return 5;
  if (lo.compare(lo) != 0) return 6;

  // Parse loopback and unspecified
  let pLo = Ipv6Address.parse(sv("::1" as u8*)) catch (e) { let _e = e; return 7; };
  if (!pLo.equals(lo)) return 8;
  let pUnspec = Ipv6Address.parse(sv("::" as u8*)) catch (e) { let _e = e; return 9; };
  if (!pUnspec.equals(unspec)) return 10;

  // Full 8-group uppercase + leading zeros normalizes to RFC 5952 compressed lowercase
  let full = Ipv6Address.parse(sv("2001:0DB8:0000:0000:0000:0000:0000:0001" as u8*)) catch (e) {
    let _e = e;
    return 11;
  };
  let comp = Ipv6Address.parse(sv("2001:db8::1" as u8*)) catch (e) { let _e = e; return 12; };
  if (!full.equals(comp)) return 13;
  if (!full.toString().equals(sv("2001:db8::1" as u8*))) return 14;

  // Trailing compression
  let fe80 = Ipv6Address.parse(sv("fe80::" as u8*)) catch (e) { let _e = e; return 15; };
  if (!fe80.toString().equals(sv("fe80::" as u8*))) return 16;
  if ((fe80.s0 as i32) != 0xfe80 || (fe80.s7 as i32) != 0) return 17;

  // Tie between two equal zero runs compresses the leftmost run
  let tie = Ipv6Address.parse(sv("2001:db8:0:0:1:0:0:1" as u8*)) catch (e) { let _e = e; return 18; };
  if (!tie.toString().equals(sv("2001:db8::1:0:0:1" as u8*))) return 19;

  // Single zero group must NOT be compressed
  let singleZero = Ipv6Address.parse(sv("2001:db8:0:1:1:1:1:1" as u8*)) catch (e) { let _e = e; return 20; };
  if (!singleZero.toString().equals(sv("2001:db8:0:1:1:1:1:1" as u8*))) return 21;

  // Invalid IPv6 inputs
  let bad = false;
  Ipv6Address.parse(sv("" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 22;

  bad = false;
  Ipv6Address.parse(sv(":::" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 23;

  bad = false;
  Ipv6Address.parse(sv("1::2::3" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 24;

  bad = false;
  Ipv6Address.parse(sv(":1:2" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 25;

  bad = false;
  Ipv6Address.parse(sv("1:2:" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 26;

  bad = false;
  Ipv6Address.parse(sv("1:2:3:4:5:6:7" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 27;

  bad = false;
  Ipv6Address.parse(sv("1:2:3:4:5:6:7:8:9" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 28;

  bad = false;
  Ipv6Address.parse(sv("1::2:3:4:5:6:7:8" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 29;

  bad = false;
  Ipv6Address.parse(sv("2001:db8::zzzz" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 30;

  bad = false;
  Ipv6Address.parse(sv("2001:db8::12345" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 31;

  return 0;
}

export function test_dns_resolve_ipv4(): i32 {
  arenaInit(16);
  let a1 = Dns.resolveIpv4(sv("127.0.0.1" as u8*)) catch (e) { let _e = e; return 1; };
  if (!a1.equals(SocketAddress.loopback(0))) return 2;

  let a2 = Dns.resolveIpv4(sv("192.168.10.20" as u8*)) catch (e) { let _e = e; return 3; };
  if (a2.octet(0) != 192 || a2.octet(1) != 168 || a2.octet(2) != 10 || a2.octet(3) != 20) return 4;
  if (a2.port != 0) return 5;

  let a3 = Dns.resolveIpv4(sv("0.0.0.0" as u8*)) catch (e) { let _e = e; return 6; };
  if (!a3.equals(SocketAddress.ipv4(0, 0, 0, 0, 0))) return 7;

  let a4 = Dns.resolveIpv4(sv("255.255.255.255" as u8*)) catch (e) { let _e = e; return 8; };
  if (!a4.equals(SocketAddress.ipv4(255, 255, 255, 255, 0))) return 9;

  // Invalid inputs
  let bad = false;
  Dns.resolveIpv4(sv("" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 10;

  bad = false;
  Dns.resolveIpv4(sv("1.2.3" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 11;

  bad = false;
  Dns.resolveIpv4(sv("1.2.3.4.5" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 12;

  bad = false;
  Dns.resolveIpv4(sv("256.0.0.1" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 13;

  bad = false;
  Dns.resolveIpv4(sv("1.2.3." as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 14;

  bad = false;
  Dns.resolveIpv4(sv(".1.2.3" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 15;

  bad = false;
  Dns.resolveIpv4(sv("1..2.3" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 16;

  bad = false;
  Dns.resolveIpv4(sv("bad host" as u8*)) catch (e) { bad = e.kind == (ErrorKind.InvalidInput as i32); };
  if (!bad) return 17;

  // Hostname resolution delegates to PAL: returns Unsupported on WASI, resolves loopback on POSIX.
  let hostErr = 0;
  let hostResolved = false;
  try {
    let loHost = Dns.resolveIpv4(sv("localhost" as u8*));
    if (!loHost.equals(SocketAddress.loopback(0))) return 18;
    hostResolved = true;
  } catch (e) {
    hostErr = e.kind;
  }
  if (!hostResolved && hostErr != (ErrorKind.Unsupported as i32) && hostErr != (ErrorKind.NotFound as i32)) return 19;

  return 0;
}
