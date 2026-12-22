// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.4: @modelscript/std 1.0 memory hygiene, security hardening, and new modules.
import { sortVector, Vector } from "@modelscript/std/coll/vector";
import { crc32, deflateRaw, inflateRawWithLimit } from "@modelscript/std/compress";
import { ErrorKind } from "@modelscript/std/core/error";
import { sipHash24, SipHasher } from "@modelscript/std/core/hash";
import { abs, checkedSubUsize, clampI64 } from "@modelscript/std/core/math";
import { SecretBytes } from "@modelscript/std/crypto";
import { base64Decode, base64Encode, base64UrlDecode, base64UrlEncode, hexDecode, hexEncode, hexEncodeUpper } from "@modelscript/std/encoding";
import { parseHttpRequest } from "@modelscript/std/http";
import { JsonValue, parseJson, stringifyJson } from "@modelscript/std/json";
import { JsonReader, JsonTokenKind, unescapeJsonString } from "@modelscript/std/json/stream";
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { compileRegex } from "@modelscript/std/regex";
import { Condvar, OnceLock } from "@modelscript/std/sync";
import { assertEqualI64Diff, assertEqualStringDiff } from "@modelscript/std/test/assert";
import { parseF64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";

export function test_arena_leak_fixes(): i32 {
  arenaInit(16);
  let buf: u8*;
  unsafe { buf = alloc(64) as u8*; }
  unsafe { for (let i = 0; i < 64; i += 1) buf[i] = i as u8; }
  // Warm up CRC-32 cached table and regex
  let _w = crc32(buf, 64);
  let re = compileRegex(String.fromCString("ab+c" as usize)) catch (e) { let _e = e; return 1; };
  let sample = String.fromCString("zzabbbczz" as usize);
  let fStr = String.fromCString("3.14159265358979323846e-12" as usize);
  let v = new Vector<i32>(128);
  for (let i = 0; i < 128; i += 1) v.push(128 - i);

  let m0 = arenaAllocatedBytes();
  for (let i = 0; i < 200; i += 1) {
    let _c = crc32(buf, 64);
  }
  for (let i = 0; i < 100; i += 1) {
    let _f = parseF64(fStr) catch (e) { let _e = e; return 2; };
  }
  for (let i = 0; i < 20; i += 1) {
    v.setUnchecked(0, 200 - i);
    sortVector<i32>(v);
  }
  for (let i = 0; i < 50; i += 1) {
    if (re.find(sample) != 2) return 3;
  }
  let m1 = arenaAllocatedBytes();
  if (m1 != m0) return 4;
  return 0;
}

export function test_siphash24_official_vector(): i32 {
  arenaInit(16);
  let k0: u64 = 0x0706050403020100 as u64;
  let k1: u64 = 0x0f0e0d0c0b0a0908 as u64;
  unsafe {
    let msg = alloc(15) as u8*;
    for (let i = 0; i < 15; i += 1) msg[i] = i as u8;
    let expected: u64 = 0xa129ca6149be45e5 as u64;

    let h1 = sipHash24(k0, k1, msg, 15);
    if (h1 != expected) return 1;

    // Streaming SipHasher across uneven chunks MUST match one-shot
    let sh = new SipHasher(k0, k1);
    sh.write(msg, 3);
    sh.write((msg as usize + 3) as u8*, 5);
    sh.write((msg as usize + 8) as u8*, 7);
    if (sh.finish() != expected) return 2;

    // Different key must produce different output
    let h2 = sipHash24(k0 + (1 as u64), k1, msg, 15);
    if (h2 == expected) return 3;
  }
  return 0;
}

export function test_secret_bytes_zeroize(): i32 {
  arenaInit(16);
  let raw = "topsecret-key-42" as u8*;
  let s1 = SecretBytes.fromBytes(raw, 16);
  let s2 = SecretBytes.fromBytes(raw, 16);
  if (!s1.equalsConstantTime(s2)) return 1;
  s1.zeroize();
  if (!s1.wiped) return 2;
  for (let i = 0; i < 16; i += 1) {
    unsafe { if (s1.data[i] != 0u8) return 3; }
  }
  s2.close();
  unsafe { if (!s2.wiped || s2.data[0] != 0u8) return 4; }
  return 0;
}

export function test_http_smuggling_and_chunked(): i32 {
  arenaInit(16);
  // Reject CL + TE smuggling
  let bad1 = String.fromCString("POST / HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\nhello" as usize);
  let rej1 = false;
  let _r1 = parseHttpRequest(bad1) catch (e) { let _e = e; rej1 = true; };
  if (!rej1) return 1;

  // Reject duplicate Content-Length
  let bad2 = String.fromCString("POST / HTTP/1.1\r\nContent-Length: 4\r\nContent-Length: 5\r\n\r\nhello" as usize);
  let rej2 = false;
  let _r2 = parseHttpRequest(bad2) catch (e) { let _e = e; rej2 = true; };
  if (!rej2) return 2;

  // Accept & decode valid chunked request
  let ok = String.fromCString("POST /up HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n" as usize);
  let req = parseHttpRequest(ok) catch (e) { let _e = e; return 3; };
  if (!req.body.equals(String.fromCString("Wikipedia" as usize))) return 4;
  return 0;
}

export function test_inflate_zip_bomb_cap(): i32 {
  arenaInit(16);
  unsafe {
    let big = alloc(4096) as u8*;
    for (let i = 0; i < 4096; i += 1) big[i] = 65u8; // 'A'
    let comp = deflateRaw(big, 4096);

    let capped = false;
    let _fail = inflateRawWithLimit(comp.data, comp.len, 1024) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) capped = true;
    };
    if (!capped) return 1;

    let ok = inflateRawWithLimit(comp.data, comp.len, 8192) catch (e) { let _e = e; return 2; };
    if (ok.len != 4096) return 3;
    if (ok.data[0] != 65u8 || ok.data[4095] != 65u8) return 4;
  }
  return 0;
}

export function test_json_precision_and_stream_unescape(): i32 {
  arenaInit(16);
  let vals = [3.141592653589793, 1.25e-10, -6.02214076e23, 0.000123456789, 42.0];
  for (let i = 0; i < 5; i += 1) {
    let orig = vals[i];
    let s = stringifyJson(JsonValue.Number(orig));
    let parsed = parseJson(s) catch (e) { let _e = e; return 10 + i; };
    switch (parsed) {
      JsonValue.Number(v) => {
        let rel = abs(v - orig) / abs(orig);
        if (rel > 1.0e-13) return 20 + i;
      }
      _ => { return 30 + i; }
    }
  }

  let rawEsc = String.fromCString("hello\\n\\t\\\"world\\\" \\u0041 \\uD83D\\uDE00" as usize);
  let dec = unescapeJsonString(rawEsc) catch (e) { let _e = e; return 40; };
  // Check \n, \t, ", 'A', and 4-byte UTF-8 emoji F0 9F 98 80
  unsafe {
    if (dec.data[5] != 10u8 || dec.data[6] != 9u8 || dec.data[7] != 34u8) return 41;
    if (dec.data[15] != 65u8) return 42;
  }
  let el = dec.len;
  unsafe {
    if (dec.data[el - 4] != 0xF0u8 || dec.data[el - 3] != 0x9Fu8 || dec.data[el - 2] != 0x98u8 || dec.data[el - 1] != 0x80u8) return 43;
  }

  let jr = new JsonReader(String.fromCString("\"a\\nb\"" as usize));
  let tok = jr.nextToken() catch (e) { let _e = e; return 44; };
  if (tok.kind != JsonTokenKind.String) return 45;
  let ut = tok.unescapedText() catch (e) { let _e = e; return 46; };
  unsafe { if (ut.len != 3 || ut.data[1] != 10u8) return 47; }
  return 0;
}

export function test_encoding_hex_and_base64(): i32 {
  arenaInit(16);
  // RFC 4648 Base64 vectors
  if (!base64Encode("" as u8*, 0).equals(String.fromCString("" as usize))) return 1;
  if (!base64Encode("f" as u8*, 1).equals(String.fromCString("Zg==" as usize))) return 2;
  if (!base64Encode("fo" as u8*, 2).equals(String.fromCString("Zm8=" as usize))) return 3;
  if (!base64Encode("foo" as u8*, 3).equals(String.fromCString("Zm9v" as usize))) return 4;
  if (!base64Encode("foobar" as u8*, 6).equals(String.fromCString("Zm9vYmFy" as usize))) return 5;

  let dec = base64Decode(String.fromCString("Zm9vYmFy" as usize)) catch (e) { let _e = e; return 6; };
  if (!dec.toView().equals(String.fromCString("foobar" as usize))) return 7;

  // URL-safe base64 round-trip on bytes producing '-' and '_'
  let bin = [0xFBu8, 0xFFu8, 0xFEu8];
  let uenc = base64UrlEncode(&bin[0], 3);
  if (!uenc.equals(String.fromCString("-__-" as usize))) return 8;
  let udec = base64UrlDecode(uenc) catch (e) { let _e = e; return 9; };
  unsafe { if (udec.len != 3 || udec.data[0] != 0xFBu8 || udec.data[2] != 0xFEu8) return 10; }

  let badB64 = false;
  let _bb = base64Decode(String.fromCString("abc" as usize)) catch (e) { let _e = e; badB64 = true; };
  if (!badB64) return 11;

  // Hex round-trip & invalid rejection
  if (!hexEncode(&bin[0], 3).equals(String.fromCString("fbfffe" as usize))) return 12;
  if (!hexEncodeUpper(&bin[0], 3).equals(String.fromCString("FBFFFE" as usize))) return 13;
  let hdec = hexDecode(String.fromCString("fbFFfe" as usize)) catch (e) { let _e = e; return 14; };
  unsafe { if (hdec.len != 3 || hdec.data[1] != 0xFFu8) return 15; }
  let badHex = false;
  let _bh = hexDecode(String.fromCString("zz" as usize)) catch (e) { let _e = e; badHex = true; };
  if (!badHex) return 16;
  return 0;
}

export function test_sync_condvar_oncelock_and_contracts(): i32 {
  arenaInit(16);
  let cell = new OnceLock<i64>(0);
  if (cell.isInitialized()) return 1;
  let v1 = cell.getOrInit(() => 12345 as i64);
  let v2 = cell.getOrInit(() => 99999 as i64);
  if (v1 != 12345 || v2 != 12345 || !cell.isInitialized()) return 2;

  let cv = new Condvar();
  cv.notifyOne();
  cv.notifyAll();

  if (clampI64(-5, 0, 10) != 0) return 3;
  if (clampI64(25, 0, 10) != 10) return 4;
  if (clampI64(7, 0, 10) != 7) return 5;
  if (checkedSubUsize(10, 4) != 6) return 6;

  if (assertEqualI64Diff(42, 42, String.fromCString("eq_i64" as usize)) != 0) return 7;
  if (assertEqualStringDiff(String.fromCString("ok" as usize), String.fromCString("ok" as usize), String.fromCString("eq_str" as usize)) != 0) return 8;
  return 0;
}
