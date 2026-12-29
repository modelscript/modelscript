// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 verification: @modelscript/std/crypto/jwt (HS256 & EdDSA) and openssl-ffi.
import { ErrorKind } from "@modelscript/std/core/error";
import { base64UrlEncode } from "@modelscript/std/encoding/base64";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  ED25519_PUBLIC_KEY_SIZE,
  ED25519_SEED_SIZE,
  OpenSslKeyKind,
  ed25519PublicKey,
  jwtCheckExpiry,
  jwtDecodeUnverified,
  jwtSignEdDsa,
  jwtSignHs256,
  jwtVerifyEdDsa,
  jwtVerifyHs256,
  loadOpenSslFfi,
  openSslIsAvailable,
} from "../src/crypto/index";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function findDot(tok: String, start: isize): isize {
  for (let i: isize = start; i < tok.len; i += 1) {
    unsafe {
      if (tok.data[i] == 46u8) return i;
    }
  }
  return -1;
}

function join3(a: String, b: String, c: String): String {
  let buf = new ByteBuffer(a.len + b.len + c.len + 2);
  buf.writeView(a);
  buf.writeByte(46);
  buf.writeView(b);
  buf.writeByte(46);
  buf.writeView(c);
  return buf.toView();
}

function makeSeed(tag: u8): u8* {
  let seed: u8* = 0 as u8*;
  unsafe {
    seed = alloc(ED25519_SEED_SIZE as usize) as u8*;
    for (let i: isize = 0; i < ED25519_SEED_SIZE; i += 1) {
      seed[i] = ((i as u8) ^ tag) + 0x11u8;
    }
  }
  return seed;
}

function derivePub(seed: u8*): u8* {
  let pubKey: u8* = 0 as u8*;
  unsafe {
    pubKey = alloc(ED25519_PUBLIC_KEY_SIZE as usize) as u8*;
  }
  ed25519PublicKey(seed, pubKey);
  return pubKey;
}

export function test_jwt_hs256_roundtrip_and_tamper_rejection(): i32 {
  arenaInit(16);

  let payload = s("{\"sub\":\"fiscal-device-01\",\"tenant\":\"acme\",\"iat\":1700000000}" as u8*);
  let secret = s("super-secret-hmac-key-2026" as u8*);
  let kid = s("hs256-key-1" as u8*);

  let token = jwtSignHs256(payload, secret, kid);
  let d1 = findDot(token, 0);
  if (assertTrue(d1 > 0) != 0) return 1;
  let d2 = findDot(token, d1 + 1);
  if (assertTrue(d2 > d1 + 1 && d2 + 1 < token.len) != 0) return 2;

  let verifiedOk = false;
  let vt = jwtVerifyHs256(token, secret) catch (_e) {
    return 3;
  };
  verifiedOk = vt.valid;
  if (assertTrue(verifiedOk) != 0) return 4;
  if (assertTrue(vt.alg.equals(s("HS256" as u8*))) != 0) return 5;
  if (assertTrue(vt.kid.equals(kid)) != 0) return 6;
  if (assertTrue(vt.payloadJson.equals(payload)) != 0) return 7;
  if (assertTrue(vt.headerJson.contains(s("\"kid\":\"hs256-key-1\"" as u8*))) != 0) return 8;

  // Wrong secret must fail with PermissionDenied.
  let wrongKind: i32 = -1;
  let _w = jwtVerifyHs256(token, s("wrong-secret" as u8*)) catch (e) {
    wrongKind = e.kind;
  };
  if (assertEqual(wrongKind, ErrorKind.PermissionDenied as i32) != 0) return 9;

  // Tampered header must fail.
  let badHdrJson = s("{\"alg\":\"HS256\",\"typ\":\"JWT\",\"kid\":\"evil-key-99\"}" as u8*);
  let badHdrB64 = base64UrlEncode(badHdrJson.data, badHdrJson.len);
  let origPayloadB64 = token.slice(d1 + 1, d2);
  let origSigB64 = token.slice(d2 + 1, token.len);
  let tamperedHdrTok = join3(badHdrB64, origPayloadB64, origSigB64);
  let thKind: i32 = -1;
  let _th = jwtVerifyHs256(tamperedHdrTok, secret) catch (e) {
    thKind = e.kind;
  };
  if (assertEqual(thKind, ErrorKind.PermissionDenied as i32) != 0) return 10;

  // Tampered payload must fail.
  let badPayloadJson = s("{\"sub\":\"fiscal-device-99\",\"tenant\":\"acme\",\"iat\":1700000000}" as u8*);
  let badPayloadB64 = base64UrlEncode(badPayloadJson.data, badPayloadJson.len);
  let origHdrB64 = token.slice(0, d1);
  let tamperedPayloadTok = join3(origHdrB64, badPayloadB64, origSigB64);
  let tpKind: i32 = -1;
  let _tp = jwtVerifyHs256(tamperedPayloadTok, secret) catch (e) {
    tpKind = e.kind;
  };
  if (assertEqual(tpKind, ErrorKind.PermissionDenied as i32) != 0) return 11;

  // Tampered signature must fail.
  let badSigBuf = new ByteBuffer(origSigB64.len);
  badSigBuf.writeView(origSigB64);
  unsafe {
    let lastIdx = badSigBuf.len - 1;
    let c = badSigBuf.data[lastIdx];
    badSigBuf.data[lastIdx] = (65u8 if c != 65u8 else 66u8);
  }
  let tamperedSigTok = join3(origHdrB64, origPayloadB64, badSigBuf.toView());
  let tsKind: i32 = -1;
  let _ts = jwtVerifyHs256(tamperedSigTok, secret) catch (e) {
    tsKind = e.kind;
  };
  if (assertEqual(tsKind, ErrorKind.PermissionDenied as i32) != 0) return 12;

  // "alg": "none" must be rejected.
  let noneHdrJson = s("{\"alg\":\"none\",\"typ\":\"JWT\"}" as u8*);
  let noneHdrB64 = base64UrlEncode(noneHdrJson.data, noneHdrJson.len);
  let noneTok = join3(noneHdrB64, origPayloadB64, origSigB64);
  let noneKind: i32 = -1;
  let _n = jwtVerifyHs256(noneTok, secret) catch (e) {
    noneKind = e.kind;
  };
  if (assertEqual(noneKind, ErrorKind.InvalidInput as i32) != 0) return 13;

  // Empty kid omits "kid" field in header.
  let noKidTok = jwtSignHs256(payload, secret, String.new(0, 0));
  let noKidVerified = jwtVerifyHs256(noKidTok, secret) catch (_e) {
    return 14;
  };
  if (assertTrue(noKidVerified.valid) != 0) return 15;
  if (assertEqual(noKidVerified.kid.len, 0 as isize) != 0) return 16;
  if (assertFalse(noKidVerified.headerJson.contains(s("\"kid\"" as u8*))) != 0) return 17;

  return 0;
}

export function test_jwt_eddsa_roundtrip_and_alg_rejection(): i32 {
  arenaInit(16);

  let seedA = makeSeed(0x33u8);
  let seedB = makeSeed(0x77u8);
  let pubA = derivePub(seedA);
  let pubB = derivePub(seedB);

  let payload = s("{\"iss\":\"zatca-csid\",\"sub\":\"invoice-42\",\"exp\":1893456000}" as u8*);
  let kid = s("ed25519-prod-2026" as u8*);

  let edTok = jwtSignEdDsa(payload, seedA, kid);
  let verified = jwtVerifyEdDsa(edTok, pubA) catch (_e) {
    return 1;
  };
  if (assertTrue(verified.valid) != 0) return 2;
  if (assertTrue(verified.alg.equals(s("EdDSA" as u8*))) != 0) return 3;
  if (assertTrue(verified.kid.equals(kid)) != 0) return 4;
  if (assertTrue(verified.payloadJson.equals(payload)) != 0) return 5;

  // Wrong public key must fail with PermissionDenied.
  let wrongKeyKind: i32 = -1;
  let _wk = jwtVerifyEdDsa(edTok, pubB) catch (e) {
    wrongKeyKind = e.kind;
  };
  if (assertEqual(wrongKeyKind, ErrorKind.PermissionDenied as i32) != 0) return 6;

  // Wrong algorithm: passing an HS256 token to jwtVerifyEdDsa must fail with InvalidInput.
  let hsTok = jwtSignHs256(payload, s("secret" as u8*), s("hs-k" as u8*));
  let wrongAlgKind1: i32 = -1;
  let _wa1 = jwtVerifyEdDsa(hsTok, pubA) catch (e) {
    wrongAlgKind1 = e.kind;
  };
  if (assertEqual(wrongAlgKind1, ErrorKind.InvalidInput as i32) != 0) return 7;

  // Wrong algorithm: passing an EdDSA token to jwtVerifyHs256 must fail with InvalidInput.
  let wrongAlgKind2: i32 = -1;
  let _wa2 = jwtVerifyHs256(edTok, s("secret" as u8*)) catch (e) {
    wrongAlgKind2 = e.kind;
  };
  if (assertEqual(wrongAlgKind2, ErrorKind.InvalidInput as i32) != 0) return 8;

  // Null public key must fail with InvalidInput.
  let nullKeyKind: i32 = -1;
  let _nk = jwtVerifyEdDsa(edTok, 0 as u8*) catch (e) {
    nullKeyKind = e.kind;
  };
  if (assertEqual(nullKeyKind, ErrorKind.InvalidInput as i32) != 0) return 9;

  return 0;
}

export function test_jwt_decode_unverified_and_expiry(): i32 {
  arenaInit(16);

  let payload = s("{\"sub\":\"u1\",\"nbf\":1000,\"exp\":2000}" as u8*);
  let tok = jwtSignHs256(payload, s("s3cr3t" as u8*), s("k-decode" as u8*));

  let dec = jwtDecodeUnverified(tok) catch (_e) {
    return 1;
  };
  if (assertFalse(dec.valid) != 0) return 2;
  if (assertTrue(dec.alg.equals(s("HS256" as u8*))) != 0) return 3;
  if (assertTrue(dec.kid.equals(s("k-decode" as u8*))) != 0) return 4;
  if (assertTrue(dec.payloadJson.equals(payload)) != 0) return 5;

  // Malformed token must fail.
  let malKind: i32 = -1;
  let _m = jwtDecodeUnverified(s("only.two" as u8*)) catch (e) {
    malKind = e.kind;
  };
  if (assertEqual(malKind, ErrorKind.InvalidInput as i32) != 0) return 6;

  // Valid inside [nbf, exp].
  let okMid = jwtCheckExpiry(payload, 1500 as i64, 0 as i64) catch (_e) {
    return 7;
  };
  if (assertTrue(okMid) != 0) return 8;

  // Exact inclusive bounds with 0 leeway.
  let okNbf = jwtCheckExpiry(payload, 1000 as i64, 0 as i64) catch (_e) { return 9; };
  let okExp = jwtCheckExpiry(payload, 2000 as i64, 0 as i64) catch (_e) { return 10; };
  if (assertTrue(okNbf) != 0) return 11;
  if (assertTrue(okExp) != 0) return 12;

  // Outside bounds without leeway -> false.
  let badBefore = jwtCheckExpiry(payload, 995 as i64, 0 as i64) catch (_e) { return 13; };
  let badAfter = jwtCheckExpiry(payload, 2005 as i64, 0 as i64) catch (_e) { return 14; };
  if (assertFalse(badBefore) != 0) return 15;
  if (assertFalse(badAfter) != 0) return 16;

  // Leeway allows slight clock skew on both ends.
  let okBeforeLeeway = jwtCheckExpiry(payload, 995 as i64, 5 as i64) catch (_e) { return 17; };
  let okAfterLeeway = jwtCheckExpiry(payload, 2005 as i64, 5 as i64) catch (_e) { return 18; };
  let badBeforeLeeway = jwtCheckExpiry(payload, 994 as i64, 5 as i64) catch (_e) { return 19; };
  let badAfterLeeway = jwtCheckExpiry(payload, 2006 as i64, 5 as i64) catch (_e) { return 20; };
  if (assertTrue(okBeforeLeeway) != 0) return 21;
  if (assertTrue(okAfterLeeway) != 0) return 22;
  if (assertFalse(badBeforeLeeway) != 0) return 23;
  if (assertFalse(badAfterLeeway) != 0) return 24;

  // Payload without exp/nbf is valid.
  let noTimeOk = jwtCheckExpiry(s("{\"sub\":\"u2\"}" as u8*), 9999999 as i64, 0 as i64) catch (_e) { return 25; };
  if (assertTrue(noTimeOk) != 0) return 26;

  // Non-numeric exp claim throws InvalidInput.
  let badExpKind: i32 = -1;
  let _be = jwtCheckExpiry(s("{\"exp\":\"tomorrow\"}" as u8*), 1500 as i64, 0 as i64) catch (e) {
    badExpKind = e.kind;
  };
  if (assertEqual(badExpKind, ErrorKind.InvalidInput as i32) != 0) return 27;

  return 0;
}

export function test_openssl_ffi_graceful_probe(): i32 {
  arenaInit(16);

  // Confirm key kind enum variants are accessible and distinct.
  if (assertEqual(OpenSslKeyKind.Secp256k1 as i32, 0) != 0) return 1;
  if (assertEqual(OpenSslKeyKind.P256 as i32, 1) != 0) return 2;
  if (assertEqual(OpenSslKeyKind.Rsa2048 as i32, 2) != 0) return 3;
  if (assertEqual(OpenSslKeyKind.Rsa4096 as i32, 3) != 0) return 4;

  if (!openSslIsAvailable()) {
    let errKind: i32 = -1;
    let _ffi = loadOpenSslFfi() catch (e) {
      errKind = e.kind;
    };
    if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 5;
  } else {
    let ffi = loadOpenSslFfi() catch (_e) {
      return 6;
    };
    if (assertTrue(ffi.isLoaded()) != 0) return 7;
    if (assertTrue(ffi.hasAllSymbols()) != 0) return 8;
    ffi.close();
    if (assertFalse(ffi.isLoaded()) != 0) return 9;
  }

  return 0;
}
