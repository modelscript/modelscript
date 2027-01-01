// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 4226 HOTP and RFC 6238 TOTP (SHA-1 and SHA-256) (`@modelscript/std/crypto/totp`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { base32Decode } from "@modelscript/std/encoding/base32";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { hmacSha256 } from "./hmac";
import { constantTimeEqual, memZeroize } from "./subtle";

const SHA1_BLOCK_SIZE: isize = 64;
const SHA1_DIGEST_SIZE: isize = 20;

export enum TotpAlgorithm {
  Sha1 = 0,
  Sha256 = 1,
}

export struct TotpConfig {
  digits: i32;
  periodSec: i64;
  algorithm: TotpAlgorithm;

  new(digits: i32, periodSec: i64, algorithm: TotpAlgorithm): TotpConfig {
    return TotpConfig { digits: digits, periodSec: periodSec, algorithm: algorithm };
  }
}

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function totpErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, cstr(msg));
}

function rotl32(x: u32, n: u32): u32 {
  return (x << n) | (x >> (32u32 - n));
}

function loadBe32(p: u8*, off: isize): u32 {
  unsafe {
    return ((p[off] as u32) << 24u32)
      | ((p[off + 1] as u32) << 16u32)
      | ((p[off + 2] as u32) << 8u32)
      | (p[off + 3] as u32);
  }
}

function storeBe32(p: u8*, off: isize, v: u32): void {
  unsafe {
    p[off] = ((v >> 24u32) & 0xFFu32) as u8;
    p[off + 1] = ((v >> 16u32) & 0xFFu32) as u8;
    p[off + 2] = ((v >> 8u32) & 0xFFu32) as u8;
    p[off + 3] = (v & 0xFFu32) as u8;
  }
}

// Compact pure-ModelScript FIPS 180-4 SHA-1 for RFC 4226 / RFC 6238 TOTP/HOTP.
function sha1(data: u8*, len: isize, out20: u8*): void {
  let h0: u32 = 0x67452301u32;
  let h1: u32 = 0xEFCDAB89u32;
  let h2: u32 = 0x98BADCFEu32;
  let h3: u32 = 0x10325476u32;
  let h4: u32 = 0xC3D2E1F0u32;

  let safeLen: isize = len if (len > 0 && (data as usize) != 0) else 0;
  let paddedLen = ((safeLen + 9 + 63) / 64) * 64;
  let msg: u8* = 0 as u8*;
  let w: u32* = 0 as u32*;
  unsafe {
    msg = alloc(paddedLen as usize) as u8*;
    w = alloc(80 * 4) as u32*;
  }
  zeroBytes(msg as usize, paddedLen as usize);
  if (safeLen > 0) {
    copyBytes(msg as usize, data as usize, safeLen as usize);
  }
  unsafe {
    msg[safeLen] = 0x80u8;
    let bitLen: u64 = (safeLen as u64) * 8u64;
    let lo = paddedLen - 8;
    msg[lo] = ((bitLen >> 56u64) & 0xFFu64) as u8;
    msg[lo + 1] = ((bitLen >> 48u64) & 0xFFu64) as u8;
    msg[lo + 2] = ((bitLen >> 40u64) & 0xFFu64) as u8;
    msg[lo + 3] = ((bitLen >> 32u64) & 0xFFu64) as u8;
    msg[lo + 4] = ((bitLen >> 24u64) & 0xFFu64) as u8;
    msg[lo + 5] = ((bitLen >> 16u64) & 0xFFu64) as u8;
    msg[lo + 6] = ((bitLen >> 8u64) & 0xFFu64) as u8;
    msg[lo + 7] = (bitLen & 0xFFu64) as u8;
  }

  let off: isize = 0;
  while (off < paddedLen) {
    unsafe {
      for (let i: isize = 0; i < 16; i += 1) {
        w[i] = loadBe32(msg, off + i * 4);
      }
      for (let i: isize = 16; i < 80; i += 1) {
        w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1u32);
      }
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i: isize = 0; i < 80; i += 1) {
      let f: u32 = 0u32;
      let k: u32 = 0u32;
      if (i < 20) {
        f = (b & c) | ((~b) & d);
        k = 0x5A827999u32;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ED9EBA1u32;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8F1BBCDCu32;
      } else {
        f = b ^ c ^ d;
        k = 0xCA62C1D6u32;
      }
      let wi: u32 = 0u32;
      unsafe {
        wi = w[i];
      }
      let temp = rotl32(a, 5u32) + f + e + k + wi;
      e = d;
      d = c;
      c = rotl32(b, 30u32);
      b = a;
      a = temp;
    }

    h0 = h0 + a;
    h1 = h1 + b;
    h2 = h2 + c;
    h3 = h3 + d;
    h4 = h4 + e;
    off += 64;
  }

  storeBe32(out20, 0, h0);
  storeBe32(out20, 4, h1);
  storeBe32(out20, 8, h2);
  storeBe32(out20, 12, h3);
  storeBe32(out20, 16, h4);
  memZeroize(msg, paddedLen);
}

function hmacSha1(key: u8*, keyLen: isize, msg: u8*, msgLen: isize, out20: u8*): void {
  let keyBlock: u8* = 0 as u8*;
  let innerBuf: u8* = 0 as u8*;
  let outerBuf: u8* = 0 as u8*;
  let safeMsgLen: isize = msgLen if (msgLen > 0 && (msg as usize) != 0) else 0;
  unsafe {
    keyBlock = alloc(SHA1_BLOCK_SIZE as usize) as u8*;
    innerBuf = alloc((SHA1_BLOCK_SIZE + safeMsgLen) as usize) as u8*;
    outerBuf = alloc((SHA1_BLOCK_SIZE + SHA1_DIGEST_SIZE) as usize) as u8*;
  }
  zeroBytes(keyBlock as usize, SHA1_BLOCK_SIZE as usize);

  if (keyLen > SHA1_BLOCK_SIZE) {
    sha1(key, keyLen, keyBlock);
  } else if (keyLen > 0 && (key as usize) != 0) {
    copyBytes(keyBlock as usize, key as usize, keyLen as usize);
  }

  unsafe {
    for (let i: isize = 0; i < SHA1_BLOCK_SIZE; i += 1) {
      innerBuf[i] = keyBlock[i] ^ 0x36u8;
      outerBuf[i] = keyBlock[i] ^ 0x5cu8;
    }
  }
  if (safeMsgLen > 0) {
    copyBytes((innerBuf as usize) + (SHA1_BLOCK_SIZE as usize), msg as usize, safeMsgLen as usize);
  }

  unsafe {
    let innerDigestDst = ((outerBuf as usize) + (SHA1_BLOCK_SIZE as usize)) as u8*;
    sha1(innerBuf, SHA1_BLOCK_SIZE + safeMsgLen, innerDigestDst);
  }
  sha1(outerBuf, SHA1_BLOCK_SIZE + SHA1_DIGEST_SIZE, out20);

  memZeroize(keyBlock, SHA1_BLOCK_SIZE);
  memZeroize(innerBuf, SHA1_BLOCK_SIZE + safeMsgLen);
  memZeroize(outerBuf, SHA1_BLOCK_SIZE + SHA1_DIGEST_SIZE);
}

function normalizeBase32Secret(secret: String): String {
  let clean = new ByteBuffer(secret.len + 8);
  for (let i: isize = 0; i < secret.len; i += 1) {
    let b: i32 = 0;
    unsafe {
      b = secret.data[i] as i32;
    }
    if (b == 32 || b == 45 || b == 9 || b == 10 || b == 13) continue; // skip whitespace/hyphens
    if (b >= 97 && b <= 122) {
      clean.writeByte(b - 32);
    } else {
      clean.writeByte(b);
    }
  }
  while ((clean.len & 7) != 0) {
    clean.writeByte(61); // '='
  }
  return clean.toView();
}

function pow10U32(digits: i32): u32 {
  let r: u32 = 1u32;
  for (let i: i32 = 0; i < digits; i += 1) {
    r = r * 10u32;
  }
  return r;
}

// RFC 4226 HOTP code generation for raw secret bytes and 64-bit moving counter.
export function generateHotp(secret: u8*, secretLen: isize, counter: u64, cfg: TotpConfig): String {
  let digits = cfg.digits;
  if (digits < 1) digits = 6;
  if (digits > 9) digits = 9;

  let counterBytes: u8* = 0 as u8*;
  let digest: u8* = 0 as u8*;
  unsafe {
    counterBytes = alloc(8) as u8*;
    digest = alloc(32) as u8*;
    counterBytes[0] = ((counter >> 56u64) & 0xFFu64) as u8;
    counterBytes[1] = ((counter >> 48u64) & 0xFFu64) as u8;
    counterBytes[2] = ((counter >> 40u64) & 0xFFu64) as u8;
    counterBytes[3] = ((counter >> 32u64) & 0xFFu64) as u8;
    counterBytes[4] = ((counter >> 24u64) & 0xFFu64) as u8;
    counterBytes[5] = ((counter >> 16u64) & 0xFFu64) as u8;
    counterBytes[6] = ((counter >> 8u64) & 0xFFu64) as u8;
    counterBytes[7] = (counter & 0xFFu64) as u8;
  }

  let digestLen: isize = 20;
  if (cfg.algorithm == TotpAlgorithm.Sha256) {
    hmacSha256(secret, secretLen, counterBytes, 8, digest);
    digestLen = 32;
  } else {
    hmacSha1(secret, secretLen, counterBytes, 8, digest);
    digestLen = 20;
  }

  let binCode: u32 = 0u32;
  unsafe {
    let offset = (digest[digestLen - 1] & 0x0Fu8) as isize;
    binCode = (((digest[offset] & 0x7Fu8) as u32) << 24u32)
      | ((digest[offset + 1] as u32) << 16u32)
      | ((digest[offset + 2] as u32) << 8u32)
      | (digest[offset + 3] as u32);
  }
  memZeroize(digest, 32);

  let otp = binCode % pow10U32(digits);
  let out = new ByteBuffer(digits as isize);
  let divisor = pow10U32(digits - 1);
  for (let i: i32 = 0; i < digits; i += 1) {
    let d = (otp / divisor) % 10u32;
    out.writeByte(48 + (d as i32));
    if (divisor > 1u32) divisor = divisor / 10u32;
  }
  return out.toView();
}

// RFC 6238 TOTP code generation from a Base32-encoded shared secret and Unix epoch seconds.
export function generateTotp(base32Secret: String, epochSec: i64, cfg: TotpConfig): String throws Error {
  if (cfg.periodSec <= (0 as i64)) {
    throw totpErr("totp: periodSec must be positive" as u8*);
  }
  if (epochSec < (0 as i64)) {
    throw totpErr("totp: epochSec must be non-negative" as u8*);
  }
  let norm = normalizeBase32Secret(base32Secret);
  let keyBuf = base32Decode(norm);
  let counter = (epochSec / cfg.periodSec) as u64;
  let code = generateHotp(keyBuf.data, keyBuf.len, counter, cfg);
  memZeroize(keyBuf.data, keyBuf.len);
  return code;
}

// Constant-time TOTP verification across `[step - windowSteps, step + windowSteps]`.
export function verifyTotp(
  base32Secret: String,
  code: String,
  epochSec: i64,
  windowSteps: i32,
  cfg: TotpConfig,
): bool throws Error {
  if (cfg.periodSec <= (0 as i64)) {
    throw totpErr("totp: periodSec must be positive" as u8*);
  }
  if (epochSec < (0 as i64)) {
    throw totpErr("totp: epochSec must be non-negative" as u8*);
  }
  let digits = cfg.digits;
  if (digits < 1) digits = 6;
  if (digits > 9) digits = 9;

  let norm = normalizeBase32Secret(base32Secret);
  let keyBuf = base32Decode(norm);
  if (code.len != (digits as isize)) {
    memZeroize(keyBuf.data, keyBuf.len);
    return false;
  }

  let win = windowSteps if windowSteps >= 0 else 0;
  let baseStep = epochSec / cfg.periodSec;
  let matched = false;
  for (let delta: i32 = -win; delta <= win; delta += 1) {
    let step = baseStep + (delta as i64);
    if (step < (0 as i64)) continue;
    let candidate = generateHotp(keyBuf.data, keyBuf.len, step as u64, cfg);
    if (candidate.len == code.len && constantTimeEqual(candidate.data, code.data, code.len)) {
      matched = true;
    }
  }
  memZeroize(keyBuf.data, keyBuf.len);
  return matched;
}

function writeUrlEncoded(buf: ByteBuffer, s: String): void {
  let hex = "0123456789ABCDEF" as u8*;
  for (let i: isize = 0; i < s.len; i += 1) {
    let b: i32 = 0;
    unsafe {
      b = s.data[i] as i32;
    }
    let unreserved = (b >= 65 && b <= 90)
      || (b >= 97 && b <= 122)
      || (b >= 48 && b <= 57)
      || b == 45 || b == 95 || b == 46 || b == 126;
    if (unreserved) {
      buf.writeByte(b);
    } else {
      buf.writeByte(37); // '%'
      unsafe {
        buf.writeByte(hex[(b >> 4) & 15] as i32);
        buf.writeByte(hex[b & 15] as i32);
      }
    }
  }
}

// Builds a standard `otpauth://totp/...` provisioning URI for authenticator apps.
export function buildOtpAuthUri(
  issuer: String,
  account: String,
  base32Secret: String,
  cfg: TotpConfig,
): String {
  let digits = cfg.digits;
  if (digits < 1) digits = 6;
  if (digits > 9) digits = 9;
  let period = cfg.periodSec if cfg.periodSec > (0 as i64) else (30 as i64);

  let buf = new ByteBuffer(128);
  buf.writeView(cstr("otpauth://totp/" as u8*));
  if (issuer.len > 0) {
    writeUrlEncoded(buf, issuer);
    buf.writeByte(58); // ':'
  }
  writeUrlEncoded(buf, account);
  buf.writeView(cstr("?secret=" as u8*));
  buf.writeView(base32Secret);
  if (issuer.len > 0) {
    buf.writeView(cstr("&issuer=" as u8*));
    writeUrlEncoded(buf, issuer);
  }
  buf.writeView(cstr("&algorithm=" as u8*));
  if (cfg.algorithm == TotpAlgorithm.Sha256) {
    buf.writeView(cstr("SHA256" as u8*));
  } else {
    buf.writeView(cstr("SHA1" as u8*));
  }
  buf.writeView(cstr("&digits=" as u8*));
  buf.writeDecimalI32(digits);
  buf.writeView(cstr("&period=" as u8*));
  buf.writeDecimalI64(period);
  return buf.toView();
}
