// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S11C tests: @modelscript/std/crypto, @modelscript/std/cli, and @modelscript/std/http.
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { fillBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import {
  Sha256,
  constantTimeEqual,
  hmacSha256,
  hmacSha256Hex,
  hmacSha256View,
  sha256,
  sha256Hex,
  sha256View,
} from "@modelscript/std/crypto";
import { CliParser } from "@modelscript/std/cli";
import {
  HttpHeader,
  HttpResponse,
  formatHttpRequest,
  formatHttpResponse,
  parseHttpRequest,
  parseHttpResponse,
  statusReason,
} from "@modelscript/std/http";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_sha256_nist_vectors(): i32 {
  // Vector 1: ""
  let hEmpty = sha256Hex(sv("" as u8*));
  if (!hEmpty.equals(sv("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" as u8*))) {
    return 1;
  }

  // Vector 2: "abc"
  let hAbc = sha256Hex(sv("abc" as u8*));
  if (!hAbc.equals(sv("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" as u8*))) {
    return 2;
  }

  // Vector 3: 448-bit (56-byte) message crossing padding boundary
  let m448 = sv("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq" as u8*);
  let h448 = sha256Hex(m448);
  if (!h448.equals(sv("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1" as u8*))) {
    return 3;
  }

  // Incremental update matches one-shot digest (and reset works)
  unsafe {
    let dOne = alloc(32) as u8*;
    let dInc = alloc(32) as u8*;
    sha256View(m448, dOne);

    let hasher = new Sha256();
    hasher.updateView(sv("abcdbcdecdefdefg" as u8*));
    hasher.updateView(sv("efghfghighijhijkijkljklmklmnlmnomnopnopq" as u8*));
    hasher.finalize(dInc);
    if (!constantTimeEqual(dOne, dInc, 32)) return 4;

    // Idempotent finalize check
    let dAgain = alloc(32) as u8*;
    hasher.finalize(dAgain);
    if (!constantTimeEqual(dOne, dAgain, 32)) return 5;

    // Reset + raw update
    hasher.reset();
    let abc = sv("abc" as u8*);
    hasher.update(abc.data, abc.len);
    let dAbc1 = alloc(32) as u8*;
    let dAbc2 = alloc(32) as u8*;
    hasher.finalize(dAbc1);
    sha256(abc.data, abc.len, dAbc2);
    if (!constantTimeEqual(dAbc1, dAbc2, 32)) return 6;

    // Constant-time mismatch detection
    dAbc2[31] = dAbc2[31] ^ 1u8;
    if (constantTimeEqual(dAbc1, dAbc2, 32)) return 7;
    if (constantTimeEqual(dAbc1, dAbc2, -1)) return 8;
    if (!constantTimeEqual(dAbc1, dAbc2, 0)) return 9;
  }

  return 0;
}

export function test_hmac_sha256_vectors(): i32 {
  // RFC 4231 test case #2: "Jefe" / "what do ya want for nothing?"
  let key2 = sv("Jefe" as u8*);
  let msg2 = sv("what do ya want for nothing?" as u8*);
  let mac2Hex = hmacSha256Hex(key2, msg2);
  if (!mac2Hex.equals(sv("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843" as u8*))) {
    return 1;
  }

  unsafe {
    let d1 = alloc(32) as u8*;
    let d2 = alloc(32) as u8*;
    hmacSha256(key2.data, key2.len, msg2.data, msg2.len, d1);
    hmacSha256View(key2, msg2, d2);
    if (!constantTimeEqual(d1, d2, 32)) return 2;
  }

  // RFC 4231 test case #6: key longer than 64-byte block size (131 bytes of 0xaa)
  unsafe {
    let longKey = alloc(131) as u8*;
    fillBytes(longKey as usize, 0xaau8, 131);
    let msg6 = sv("Test Using Larger Than Block-Size Key - Hash Key First" as u8*);
    let mac6Hex = hmacSha256Hex(String.fromBytes(longKey, 131), msg6);
    if (!mac6Hex.equals(sv("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54" as u8*))) {
      return 3;
    }
  }

  return 0;
}

export function test_cli_parser(): i32 {
  let parser = new CliParser();
  parser.addBool(sv("verbose" as u8*), sv("v" as u8*));
  parser.addBool(sv("dry-run" as u8*), sv("d" as u8*));
  parser.addInt(sv("port" as u8*), sv("p" as u8*), 8080 as i64);
  parser.addStr(sv("host" as u8*), sv("h" as u8*), sv("127.0.0.1" as u8*));
  parser.addSubcommand(sv("serve" as u8*));
  parser.addSubcommand(sv("build" as u8*));

  let args = new Vector<String>(16);
  args.push(sv("serve" as u8*));
  args.push(sv("-v" as u8*));
  args.push(sv("--port=9090" as u8*));
  args.push(sv("-h" as u8*));
  args.push(sv("0.0.0.0" as u8*));
  args.push(sv("--" as u8*));
  args.push(sv("--not-a-flag" as u8*));
  args.push(sv("extra.ms" as u8*));

  let res = parser.parse(args) catch (e) { return 1; };
  if (!res.subcommand.equals(sv("serve" as u8*))) return 2;
  if (!res.getBool(sv("verbose" as u8*))) return 3;
  if (!res.hasFlag(sv("verbose" as u8*))) return 4;
  if (res.getBool(sv("dry-run" as u8*))) return 5;
  if (res.hasFlag(sv("dry-run" as u8*))) return 6;
  if (res.getInt(sv("port" as u8*)) != (9090 as i64)) return 7;
  if (!res.getStr(sv("host" as u8*)).equals(sv("0.0.0.0" as u8*))) return 8;
  if (res.positionals.len != 2) return 9;
  if (!res.positionals.get(0).equals(sv("--not-a-flag" as u8*))) return 10;
  if (!res.positionals.get(1).equals(sv("extra.ms" as u8*))) return 11;

  // Defaults + --flag val + -p val
  let args2 = new Vector<String>(8);
  args2.push(sv("-p" as u8*));
  args2.push(sv("3000" as u8*));
  args2.push(sv("build" as u8*));
  let res2 = parser.parse(args2) catch (e) { return 12; };
  if (!res2.subcommand.equals(sv("build" as u8*))) return 13;
  if (res2.getInt(sv("port" as u8*)) != (3000 as i64)) return 14;
  if (!res2.getStr(sv("host" as u8*)).equals(sv("127.0.0.1" as u8*))) return 15;
  if (res2.hasFlag(sv("host" as u8*))) return 16;

  // Long flag with separate value (--port 4000 --host example.org)
  let args3 = new Vector<String>(8);
  args3.push(sv("--port" as u8*));
  args3.push(sv("4000" as u8*));
  args3.push(sv("--host" as u8*));
  args3.push(sv("example.org" as u8*));
  args3.push(sv("-vd" as u8*));
  let res3 = parser.parse(args3) catch (e) { return 17; };
  if (res3.getInt(sv("port" as u8*)) != (4000 as i64)) return 18;
  if (!res3.getStr(sv("host" as u8*)).equals(sv("example.org" as u8*))) return 19;
  if (!res3.getBool(sv("verbose" as u8*)) || !res3.getBool(sv("dry-run" as u8*))) return 20;

  return 0;
}

export function test_cli_errors(): i32 {
  let parser = new CliParser();
  parser.addInt(sv("count" as u8*), sv("c" as u8*), 1 as i64);
  parser.addStr(sv("out" as u8*), sv("o" as u8*), sv("" as u8*));

  let gotUnknown = false;
  let a1 = new Vector<String>(4);
  a1.push(sv("--nope" as u8*));
  parser.parse(a1) catch (e) {
    if (e.kind == (ErrorKind.InvalidInput as i32)) gotUnknown = true;
  };
  if (!gotUnknown) return 1;

  let gotBadInt = false;
  let a2 = new Vector<String>(4);
  a2.push(sv("--count=abc" as u8*));
  parser.parse(a2) catch (e) {
    if (e.kind == (ErrorKind.InvalidInput as i32)) gotBadInt = true;
  };
  if (!gotBadInt) return 2;

  let gotMissing = false;
  let a3 = new Vector<String>(4);
  a3.push(sv("-o" as u8*));
  parser.parse(a3) catch (e) {
    if (e.kind == (ErrorKind.InvalidInput as i32)) gotMissing = true;
  };
  if (!gotMissing) return 3;

  return 0;
}

export function test_http_request_and_response(): i32 {
  let rawReq = sv("POST /api/items HTTP/1.1\r\nHost: example.com\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}" as u8*);
  let req = parseHttpRequest(rawReq) catch (e) { return 1; };
  if (!req.method.equals(sv("POST" as u8*))) return 2;
  if (!req.target.equals(sv("/api/items" as u8*))) return 3;
  if (!req.version.equals(sv("HTTP/1.1" as u8*))) return 4;
  if (req.headers.len != 3) return 5;
  let ct = req.getHeader(sv("content-type" as u8*));
  if (ct == null || !ct.equals(sv("application/json" as u8*))) return 6;
  let h = req.getHeader(sv("HOST" as u8*));
  if (h == null || !h.equals(sv("example.com" as u8*))) return 7;
  if (req.getHeader(sv("X-Missing" as u8*)) != null) return 8;
  if (!req.body.equals(sv("{\"ok\":true}" as u8*))) return 9;

  // Round-trip request
  let formattedReq = formatHttpRequest(req);
  if (!formattedReq.equals(rawReq)) return 10;

  // Parse & round-trip response
  let rawRes = sv("HTTP/1.1 201 Created\r\nX-Trace: abc123\r\nContent-Length: 5\r\n\r\nhello" as u8*);
  let res = parseHttpResponse(rawRes) catch (e) { return 11; };
  if (res.statusCode != 201) return 12;
  if (!res.reason.equals(sv("Created" as u8*))) return 13;
  if (!res.version.equals(sv("HTTP/1.1" as u8*))) return 14;
  let tr = res.getHeader(sv("x-trace" as u8*));
  if (tr == null || !tr.equals(sv("abc123" as u8*))) return 15;
  if (!res.body.equals(sv("hello" as u8*))) return 16;

  let formattedRes = formatHttpResponse(res);
  if (!formattedRes.equals(rawRes)) return 17;

  // statusReason helper
  if (!statusReason(200).equals(sv("OK" as u8*))) return 18;
  if (!statusReason(204).equals(sv("No Content" as u8*))) return 19;
  if (!statusReason(400).equals(sv("Bad Request" as u8*))) return 20;
  if (!statusReason(404).equals(sv("Not Found" as u8*))) return 21;
  if (!statusReason(500).equals(sv("Internal Server Error" as u8*))) return 22;

  // Auto Content-Length when formatting a response with body & empty reason
  let emptyHeaders = new Vector<HttpHeader>(2);
  let autoRes = HttpResponse {
    statusCode: 200,
    reason: String.new(0, 0),
    version: String.new(0, 0),
    headers: emptyHeaders,
    body: sv("ok" as u8*),
  };
  let autoWire = formatHttpResponse(autoRes);
  if (!autoWire.equals(sv("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok" as u8*))) return 23;

  return 0;
}

export function test_http_errors(): i32 {
  // Missing CRLFCRLF
  let bad1 = false;
  parseHttpRequest(sv("GET / HTTP/1.1\r\nHost: a" as u8*)) catch (e) { bad1 = true; };
  if (!bad1) return 1;

  // Malformed header line (no colon)
  let bad2 = false;
  parseHttpRequest(sv("GET / HTTP/1.1\r\nBadHeader\r\n\r\n" as u8*)) catch (e) { bad2 = true; };
  if (!bad2) return 2;

  // Bad status code
  let bad3 = false;
  parseHttpResponse(sv("HTTP/1.1 999 Weird\r\n\r\n" as u8*)) catch (e) { bad3 = true; };
  if (!bad3) return 3;

  // Missing CRLFCRLF on response
  let bad4 = false;
  parseHttpResponse(sv("HTTP/1.1 200 OK\r\n" as u8*)) catch (e) { bad4 = true; };
  if (!bad4) return 4;

  // Body shorter than Content-Length
  let bad5 = false;
  parseHttpRequest(sv("POST / HTTP/1.1\r\nContent-Length: 20\r\n\r\nshort" as u8*)) catch (e) { bad5 = true; };
  if (!bad5) return 5;

  return 0;
}
