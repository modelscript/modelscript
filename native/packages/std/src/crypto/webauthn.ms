// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript FIDO2 / WebAuthn Passkey assertion verification
// (`@modelscript/std/crypto/webauthn`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { CborReader } from "@modelscript/std/data/cbor";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { p256Verify } from "./p256";
import { SHA256_DIGEST_SIZE, sha256 } from "./sha256";
import { constantTimeEqual } from "./subtle";

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function webauthnErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, cstr(msg));
}

export struct WebAuthnAuthData {
  rpIdHash: ByteBuffer;
  flags: u8;
  userPresent: bool;
  userVerified: bool;
  signCount: u32;
}

// Parses the fixed 37-byte prefix of WebAuthn authenticatorData:
// `rpIdHash (32B) || flags (1B) || signCount (4B big-endian)`.
export function parseAuthenticatorData(data: u8*, len: isize): WebAuthnAuthData throws Error {
  if ((data as usize) == 0 || len < 37) {
    throw webauthnErr("webauthn: authenticatorData must be at least 37 bytes" as u8*);
  }
  let rpIdHash = new ByteBuffer(32);
  rpIdHash.writeBytes(data, 32);
  let flags: u8 = 0u8;
  let signCount: u32 = 0u32;
  unsafe {
    flags = data[32];
    signCount = ((data[33] as u32) << 24u32)
      | ((data[34] as u32) << 16u32)
      | ((data[35] as u32) << 8u32)
      | (data[36] as u32);
  }
  return WebAuthnAuthData {
    rpIdHash: rpIdHash,
    flags: flags,
    userPresent: (flags & 0x01u8) != 0u8,
    userVerified: (flags & 0x04u8) != 0u8,
    signCount: signCount,
  };
}

// Parses a COSE EC2 P-256 public key map `{1: 2, 3: -7, -1: 1, -2: x(32B), -3: y(32B)}`
// and returns the 65-byte uncompressed SEC1 public key `0x04 || x || y`.
export function extractCoseP256PublicKey(coseBytes: u8*, len: isize): ByteBuffer throws Error {
  if ((coseBytes as usize) == 0 || len <= 0) {
    throw webauthnErr("webauthn: empty COSE key" as u8*);
  }
  let reader = new CborReader(coseBytes, len);
  let pairs = reader.readMapLen();

  let hasKty = false;
  let hasAlg = false;
  let hasCrv = false;
  let hasX = false;
  let hasY = false;
  let xBuf = new ByteBuffer(32);
  let yBuf = new ByteBuffer(32);

  let i: u64 = 0u64;
  while (i < pairs) {
    let label = reader.readI64();
    if (label == (1 as i64)) {
      let kty = reader.readI64();
      if (kty != (2 as i64)) {
        throw webauthnErr("webauthn: COSE kty must be 2 (EC2)" as u8*);
      }
      hasKty = true;
    } else if (label == (3 as i64)) {
      let alg = reader.readI64();
      if (alg != (-7 as i64)) {
        throw webauthnErr("webauthn: COSE alg must be -7 (ES256)" as u8*);
      }
      hasAlg = true;
    } else if (label == (-1 as i64)) {
      let crv = reader.readI64();
      if (crv != (1 as i64)) {
        throw webauthnErr("webauthn: COSE crv must be 1 (P-256)" as u8*);
      }
      hasCrv = true;
    } else if (label == (-2 as i64)) {
      let xSlice = reader.readBytes();
      if (xSlice.len != 32) {
        throw webauthnErr("webauthn: COSE x coordinate must be 32 bytes" as u8*);
      }
      xBuf.clear();
      xBuf.writeBytes(xSlice.data, 32);
      hasX = true;
    } else if (label == (-3 as i64)) {
      let ySlice = reader.readBytes();
      if (ySlice.len != 32) {
        throw webauthnErr("webauthn: COSE y coordinate must be 32 bytes" as u8*);
      }
      yBuf.clear();
      yBuf.writeBytes(ySlice.data, 32);
      hasY = true;
    } else {
      reader.skipValue();
    }
    i += 1u64;
  }

  if (!hasKty || !hasAlg || !hasCrv || !hasX || !hasY) {
    throw webauthnErr("webauthn: incomplete COSE EC2 P-256 key" as u8*);
  }

  let pub65 = new ByteBuffer(65);
  pub65.writeByte(0x04);
  pub65.writeBytes(xBuf.data, 32);
  pub65.writeBytes(yBuf.data, 32);
  return pub65;
}

function jsonByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function isJsonWs(b: u8): bool {
  return b == 32u8 || b == 9u8 || b == 10u8 || b == 13u8;
}

// Extracts the exact string value of a top-level JSON string property from `json`.
// Returns empty String if not found or malformed; sets `foundOut` via non-empty check helper.
function extractTopLevelJsonString(json: String, targetKey: String, outBuf: ByteBuffer): bool {
  let n = json.len;
  let pos: isize = 0;
  while (pos < n && isJsonWs(jsonByteAt(json, pos))) pos += 1;
  if (pos >= n || jsonByteAt(json, pos) != 123u8) return false; // '{'
  pos += 1;

  while (pos < n) {
    while (pos < n && isJsonWs(jsonByteAt(json, pos))) pos += 1;
    if (pos >= n) return false;
    let c = jsonByteAt(json, pos);
    if (c == 125u8) return false; // '}'
    if (c == 44u8) { // ','
      pos += 1;
      continue;
    }
    if (c != 34u8) return false; // expected '"' for key
    pos += 1;
    let keyStart = pos;
    while (pos < n && jsonByteAt(json, pos) != 34u8) {
      if (jsonByteAt(json, pos) == 92u8) pos += 1; // skip escaped char
      pos += 1;
    }
    if (pos >= n) return false;
    let key = json.slice(keyStart, pos);
    pos += 1; // skip closing '"'

    while (pos < n && isJsonWs(jsonByteAt(json, pos))) pos += 1;
    if (pos >= n || jsonByteAt(json, pos) != 58u8) return false; // ':'
    pos += 1;
    while (pos < n && isJsonWs(jsonByteAt(json, pos))) pos += 1;
    if (pos >= n) return false;

    let vc = jsonByteAt(json, pos);
    if (vc == 34u8) {
      pos += 1;
      let valBuf = new ByteBuffer(32);
      while (pos < n && jsonByteAt(json, pos) != 34u8) {
        let ch = jsonByteAt(json, pos);
        if (ch == 92u8) {
          pos += 1;
          if (pos >= n) return false;
          let esc = jsonByteAt(json, pos);
          if (esc == 34u8 || esc == 92u8 || esc == 47u8) {
            valBuf.writeByte(esc as i32);
          } else if (esc == 110u8) {
            valBuf.writeByte(10);
          } else if (esc == 114u8) {
            valBuf.writeByte(13);
          } else if (esc == 116u8) {
            valBuf.writeByte(9);
          } else {
            valBuf.writeByte(esc as i32);
          }
          pos += 1;
        } else {
          valBuf.writeByte(ch as i32);
          pos += 1;
        }
      }
      if (pos >= n) return false;
      pos += 1; // skip closing '"'
      if (key.equals(targetKey)) {
        outBuf.clear();
        outBuf.writeBytes(valBuf.data, valBuf.len);
        return true;
      }
    } else if (vc == 123u8 || vc == 91u8) {
      // Skip nested object/array cleanly.
      let depth = 1;
      pos += 1;
      while (pos < n && depth > 0) {
        let ch = jsonByteAt(json, pos);
        if (ch == 34u8) {
          pos += 1;
          while (pos < n && jsonByteAt(json, pos) != 34u8) {
            if (jsonByteAt(json, pos) == 92u8) pos += 1;
            pos += 1;
          }
        } else if (ch == 123u8 || ch == 91u8) {
          depth += 1;
        } else if (ch == 125u8 || ch == 93u8) {
          depth -= 1;
        }
        pos += 1;
      }
    } else {
      // Skip primitive (number, bool, null)
      while (pos < n) {
        let ch = jsonByteAt(json, pos);
        if (ch == 44u8 || ch == 125u8 || isJsonWs(ch)) break;
        pos += 1;
      }
    }
  }
  return false;
}

// Verifies a WebAuthn ES256 (P-256) authentication assertion:
// 1. Parses `authData`, checks User Present (`UP`) flag and `rpIdHash == SHA256(expectedRpId)`.
// 2. Validates `clientDataJson` top-level `type == "webauthn.get"`, `challenge`, and `origin`.
// 3. Computes `SHA256(authData || SHA256(clientDataJson))` and verifies P-256 ECDSA `(sigR, sigS)`.
export function verifyWebAuthnP256Assertion(
  expectedRpId: String,
  expectedChallengeB64Url: String,
  expectedOrigin: String,
  clientDataJson: String,
  authData: u8*,
  authDataLen: isize,
  sigR: u8*,
  sigS: u8*,
  pubKey65: u8*,
): bool throws Error {
  let parsed = parseAuthenticatorData(authData, authDataLen);
  if (!parsed.userPresent) return false;

  let expectedRpHash: u8* = 0 as u8*;
  let clientDataHash: u8* = 0 as u8*;
  let verifyDigest: u8* = 0 as u8*;
  unsafe {
    expectedRpHash = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    clientDataHash = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    verifyDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }

  sha256(expectedRpId.data, expectedRpId.len, expectedRpHash);
  if (!constantTimeEqual(parsed.rpIdHash.data, expectedRpHash, SHA256_DIGEST_SIZE)) {
    return false;
  }

  let fieldBuf = new ByteBuffer(64);
  if (!extractTopLevelJsonString(clientDataJson, cstr("type" as u8*), fieldBuf)) return false;
  if (!fieldBuf.toView().equals(cstr("webauthn.get" as u8*))) return false;

  if (!extractTopLevelJsonString(clientDataJson, cstr("challenge" as u8*), fieldBuf)) return false;
  if (!fieldBuf.toView().equals(expectedChallengeB64Url)) return false;

  if (!extractTopLevelJsonString(clientDataJson, cstr("origin" as u8*), fieldBuf)) return false;
  if (!fieldBuf.toView().equals(expectedOrigin)) return false;

  sha256(clientDataJson.data, clientDataJson.len, clientDataHash);

  let signedData = new ByteBuffer(authDataLen + SHA256_DIGEST_SIZE);
  signedData.writeBytes(authData, authDataLen);
  signedData.writeBytes(clientDataHash, SHA256_DIGEST_SIZE);
  sha256(signedData.data, signedData.len, verifyDigest);

  return p256Verify(pubKey65, verifyDigest, sigR, sigS);
}
