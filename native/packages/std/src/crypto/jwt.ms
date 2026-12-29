// SPDX-License-Identifier: AGPL-3.0-or-later
// JSON Web Token / JSON Web Signature (RFC 7515 / RFC 7519 / RFC 8037)
// supporting HS256 (HMAC-SHA256) and EdDSA (Ed25519) (`@modelscript/std/crypto/jwt`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { base64UrlDecode, base64UrlEncode } from "@modelscript/std/encoding/base64";
import { JsonValue, parseJson } from "@modelscript/std/json/value";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ED25519_SIGNATURE_SIZE, ed25519Sign, ed25519Verify } from "./ed25519";
import { hmacSha256View } from "./hmac";
import { SHA256_DIGEST_SIZE } from "./sha256";
import { constantTimeEqual, memZeroize } from "./subtle";

export struct JwtHeader {
  alg: String;
  typ: String;
  kid: String;
}

export struct JwtToken {
  headerJson: String;
  payloadJson: String;
  alg: String;
  kid: String;
  valid: bool;
}

struct JwtParts {
  headerB64: String;
  payloadB64: String;
  sigB64: String;
  signingInput: String;
}

function jwtErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function cstr(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function isFiniteF64(v: f64): bool {
  if (v != v) return false;
  let inf = 1.0 / 0.0;
  return v != inf && v != -inf;
}

function writeHexLowerByte(buf: ByteBuffer, b: i32): void {
  let digits = "0123456789abcdef" as u8*;
  unsafe {
    buf.writeByte(digits[(b >> 4) & 15] as i32);
    buf.writeByte(digits[b & 15] as i32);
  }
}

function writeJsonEscapedString(buf: ByteBuffer, s: String): void {
  buf.writeByte(34); // '"'
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i) as i32;
    if (c == 34) buf.writeString("\\\"" as u8*);
    else if (c == 92) buf.writeString("\\\\" as u8*);
    else if (c == 8) buf.writeString("\\b" as u8*);
    else if (c == 12) buf.writeString("\\f" as u8*);
    else if (c == 10) buf.writeString("\\n" as u8*);
    else if (c == 13) buf.writeString("\\r" as u8*);
    else if (c == 9) buf.writeString("\\t" as u8*);
    else if (c < 32) {
      buf.writeString("\\u00" as u8*);
      writeHexLowerByte(buf, c);
    } else {
      buf.writeByte(c);
    }
  }
  buf.writeByte(34); // '"'
}

function buildHeaderJson(alg: u8*, kid: String): String {
  let buf = new ByteBuffer(48 + kid.len);
  buf.writeString("{\"alg\":\"" as u8*);
  buf.writeString(alg);
  buf.writeString("\",\"typ\":\"JWT\"" as u8*);
  if (kid.len > 0) {
    buf.writeString(",\"kid\":" as u8*);
    writeJsonEscapedString(buf, kid);
  }
  buf.writeByte(125); // '}'
  return buf.toView();
}

function buildSigningInput(headerJson: String, payloadJson: String): String {
  let headerB64 = base64UrlEncode(headerJson.data, headerJson.len);
  let payloadB64 = base64UrlEncode(payloadJson.data, payloadJson.len);
  let buf = new ByteBuffer(headerB64.len + 1 + payloadB64.len);
  buf.writeView(headerB64);
  buf.writeByte(46); // '.'
  buf.writeView(payloadB64);
  return buf.toView();
}

function joinToken(signingInput: String, sigBytes: u8*, sigLen: isize): String {
  let sigB64 = base64UrlEncode(sigBytes, sigLen);
  let buf = new ByteBuffer(signingInput.len + 1 + sigB64.len);
  buf.writeView(signingInput);
  buf.writeByte(46); // '.'
  buf.writeView(sigB64);
  return buf.toView();
}

function splitJwtParts(token: String): JwtParts throws Error {
  let dot1: isize = -1;
  let dot2: isize = -1;
  for (let i: isize = 0; i < token.len; i += 1) {
    if (byteAt(token.data, i) == 46u8) {
      if (dot1 < 0) {
        dot1 = i;
      } else if (dot2 < 0) {
        dot2 = i;
      } else {
        throw jwtErr(ErrorKind.InvalidInput, "jwt: token must have exactly 3 dot-separated parts" as u8*);
      }
    }
  }
  if (dot1 <= 0 || dot2 <= dot1 + 1 || dot2 + 1 >= token.len) {
    throw jwtErr(ErrorKind.InvalidInput, "jwt: token must have 3 non-empty dot-separated parts" as u8*);
  }
  return JwtParts {
    headerB64: token.slice(0, dot1),
    payloadB64: token.slice(dot1 + 1, dot2),
    sigB64: token.slice(dot2 + 1, token.len),
    signingInput: token.slice(0, dot2),
  };
}

function lookupObjectValue(map: HashMap<String, JsonValue>, key: u8*): isize {
  return map.find(cstr(key));
}

function parseJwtHeader(headerJson: String): JwtHeader throws Error {
  let parsed = parseJson(headerJson);
  switch (parsed) {
    JsonValue.Object(obj) => {
      let algIdx = lookupObjectValue(obj, "alg" as u8*);
      if (algIdx < 0) {
        throw jwtErr(ErrorKind.InvalidInput, "jwt: header missing 'alg' claim" as u8*);
      }
      let algVal = JsonValue.Null;
      unsafe {
        algVal = obj.values[algIdx];
      }
      let alg = String.new(0, 0);
      switch (algVal) {
        JsonValue.Str(s) => { alg = s; }
        _ => {
          throw jwtErr(ErrorKind.InvalidInput, "jwt: header 'alg' claim must be a string" as u8*);
        }
      }
      if (alg.len <= 0) {
        throw jwtErr(ErrorKind.InvalidInput, "jwt: header 'alg' claim must not be empty" as u8*);
      }

      let typ = String.new(0, 0);
      let typIdx = lookupObjectValue(obj, "typ" as u8*);
      if (typIdx >= 0) {
        let typVal = JsonValue.Null;
        unsafe {
          typVal = obj.values[typIdx];
        }
        switch (typVal) {
          JsonValue.Str(s) => { typ = s; }
          _ => {
            throw jwtErr(ErrorKind.InvalidInput, "jwt: header 'typ' claim must be a string" as u8*);
          }
        }
      }

      let kid = String.new(0, 0);
      let kidIdx = lookupObjectValue(obj, "kid" as u8*);
      if (kidIdx >= 0) {
        let kidVal = JsonValue.Null;
        unsafe {
          kidVal = obj.values[kidIdx];
        }
        switch (kidVal) {
          JsonValue.Str(s) => { kid = s; }
          _ => {
            throw jwtErr(ErrorKind.InvalidInput, "jwt: header 'kid' claim must be a string" as u8*);
          }
        }
      }

      return JwtHeader { alg: alg, typ: typ, kid: kid };
    }
    _ => {
      throw jwtErr(ErrorKind.InvalidInput, "jwt: header must be a JSON object" as u8*);
    }
  }
}

// Signs `payloadJson` using HS256 (HMAC-SHA256) and returns a compact JWS string.
// If `kid` is non-empty, includes `"kid":"..."` in the protected header.
export function jwtSignHs256(payloadJson: String, secret: String, kid: String): String {
  let headerJson = buildHeaderJson("HS256" as u8*, kid);
  let signingInput = buildSigningInput(headerJson, payloadJson);
  let mac: u8* = 0 as u8*;
  unsafe {
    mac = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }
  hmacSha256View(secret, signingInput, mac);
  let token = joinToken(signingInput, mac, SHA256_DIGEST_SIZE);
  memZeroize(mac, SHA256_DIGEST_SIZE);
  return token;
}

// Verifies a compact HS256 JWT/JWS using constant-time HMAC comparison.
// Rejects malformed tokens, non-HS256 algorithms (including `"none"`), and tampered inputs.
export function jwtVerifyHs256(token: String, secret: String): JwtToken throws Error {
  let parts = splitJwtParts(token);
  let headerBuf = base64UrlDecode(parts.headerB64);
  let headerJson = headerBuf.toView();
  let header = parseJwtHeader(headerJson);
  if (!header.alg.equals(cstr("HS256" as u8*))) {
    throw jwtErr(ErrorKind.InvalidInput, "jwt: unexpected algorithm, expected HS256" as u8*);
  }
  let sigBuf = base64UrlDecode(parts.sigB64);
  if (sigBuf.len != SHA256_DIGEST_SIZE) {
    throw jwtErr(ErrorKind.PermissionDenied, "jwt: invalid HS256 signature length" as u8*);
  }
  let expected: u8* = 0 as u8*;
  unsafe {
    expected = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }
  hmacSha256View(secret, parts.signingInput, expected);
  let ok = constantTimeEqual(expected, sigBuf.data, SHA256_DIGEST_SIZE);
  memZeroize(expected, SHA256_DIGEST_SIZE);
  if (!ok) {
    throw jwtErr(ErrorKind.PermissionDenied, "jwt: HS256 signature verification failed" as u8*);
  }
  let payloadBuf = base64UrlDecode(parts.payloadB64);
  return JwtToken {
    headerJson: headerJson,
    payloadJson: payloadBuf.toView(),
    alg: header.alg,
    kid: header.kid,
    valid: true,
  };
}

// Signs `payloadJson` using EdDSA (RFC 8037 / Ed25519) with a 32-byte seed and returns a compact JWS string.
// If `kid` is non-empty, includes `"kid":"..."` in the protected header.
export function jwtSignEdDsa(payloadJson: String, seedPtr: u8*, kid: String): String {
  let headerJson = buildHeaderJson("EdDSA" as u8*, kid);
  let signingInput = buildSigningInput(headerJson, payloadJson);
  let sig: u8* = 0 as u8*;
  unsafe {
    sig = alloc(ED25519_SIGNATURE_SIZE as usize) as u8*;
  }
  ed25519Sign(seedPtr, signingInput.data, signingInput.len, sig);
  return joinToken(signingInput, sig, ED25519_SIGNATURE_SIZE);
}

// Verifies a compact EdDSA (Ed25519) JWT/JWS against a 32-byte public key.
// Rejects malformed tokens, non-EdDSA algorithms, null public keys, and invalid signatures.
export function jwtVerifyEdDsa(token: String, pubKeyPtr: u8*): JwtToken throws Error {
  if ((pubKeyPtr as usize) == 0) {
    throw jwtErr(ErrorKind.InvalidInput, "jwt: EdDSA public key pointer is null" as u8*);
  }
  let parts = splitJwtParts(token);
  let headerBuf = base64UrlDecode(parts.headerB64);
  let headerJson = headerBuf.toView();
  let header = parseJwtHeader(headerJson);
  if (!header.alg.equals(cstr("EdDSA" as u8*))) {
    throw jwtErr(ErrorKind.InvalidInput, "jwt: unexpected algorithm, expected EdDSA" as u8*);
  }
  let sigBuf = base64UrlDecode(parts.sigB64);
  if (sigBuf.len != ED25519_SIGNATURE_SIZE) {
    throw jwtErr(ErrorKind.PermissionDenied, "jwt: invalid EdDSA signature length" as u8*);
  }
  let ok = ed25519Verify(pubKeyPtr, parts.signingInput.data, parts.signingInput.len, sigBuf.data);
  if (!ok) {
    throw jwtErr(ErrorKind.PermissionDenied, "jwt: EdDSA signature verification failed" as u8*);
  }
  let payloadBuf = base64UrlDecode(parts.payloadB64);
  return JwtToken {
    headerJson: headerJson,
    payloadJson: payloadBuf.toView(),
    alg: header.alg,
    kid: header.kid,
    valid: true,
  };
}

// Decodes a compact JWT header and payload without verifying its signature.
// Always returns `valid: false` so callers cannot confuse decoded output with verified tokens.
export function jwtDecodeUnverified(token: String): JwtToken throws Error {
  let parts = splitJwtParts(token);
  let headerBuf = base64UrlDecode(parts.headerB64);
  let headerJson = headerBuf.toView();
  let header = parseJwtHeader(headerJson);
  let payloadBuf = base64UrlDecode(parts.payloadB64);
  return JwtToken {
    headerJson: headerJson,
    payloadJson: payloadBuf.toView(),
    alg: header.alg,
    kid: header.kid,
    valid: false,
  };
}

// Checks RFC 7519 `exp` and `nbf` numeric claims in `payloadJson` against `nowUnixSec`.
// Negative `leewaySec` is clamped to 0. Uses inclusive bounds:
//   - `exp`: valid iff `nowUnixSec - leeway <= exp`
//   - `nbf`: valid iff `nowUnixSec + leeway >= nbf`
// Returns `true` when all present time claims are satisfied (or neither claim is present).
export function jwtCheckExpiry(payloadJson: String, nowUnixSec: i64, leewaySec: i64): bool throws Error {
  let parsed = parseJson(payloadJson);
  let leeway: i64 = leewaySec if leewaySec > (0 as i64) else (0 as i64);
  switch (parsed) {
    JsonValue.Object(obj) => {
      let expIdx = lookupObjectValue(obj, "exp" as u8*);
      if (expIdx >= 0) {
        let expVal = JsonValue.Null;
        unsafe {
          expVal = obj.values[expIdx];
        }
        switch (expVal) {
          JsonValue.Number(n) => {
            if (!isFiniteF64(n)) {
              throw jwtErr(ErrorKind.InvalidInput, "jwt: 'exp' claim must be a finite number" as u8*);
            }
            let expSec = n as i64;
            if (nowUnixSec > expSec && (nowUnixSec - expSec) > leeway) {
              return false;
            }
          }
          _ => {
            throw jwtErr(ErrorKind.InvalidInput, "jwt: 'exp' claim must be a number" as u8*);
          }
        }
      }

      let nbfIdx = lookupObjectValue(obj, "nbf" as u8*);
      if (nbfIdx >= 0) {
        let nbfVal = JsonValue.Null;
        unsafe {
          nbfVal = obj.values[nbfIdx];
        }
        switch (nbfVal) {
          JsonValue.Number(n) => {
            if (!isFiniteF64(n)) {
              throw jwtErr(ErrorKind.InvalidInput, "jwt: 'nbf' claim must be a finite number" as u8*);
            }
            let nbfSec = n as i64;
            if (nowUnixSec < nbfSec && (nbfSec - nowUnixSec) > leeway) {
              return false;
            }
          }
          _ => {
            throw jwtErr(ErrorKind.InvalidInput, "jwt: 'nbf' claim must be a number" as u8*);
          }
        }
      }
      return true;
    }
    _ => {
      throw jwtErr(ErrorKind.InvalidInput, "jwt: payload must be a JSON object" as u8*);
    }
  }
}
