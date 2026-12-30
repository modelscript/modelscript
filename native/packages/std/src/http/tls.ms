// SPDX-License-Identifier: AGPL-3.0-or-later
// TLS 1.3 record layer, key schedule, AEAD record cipher, and ClientHello codec (RFC 8446)
// (`@modelscript/std/http/tls`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import {
  Aes128Gcm,
  ChaCha20Poly1305,
  ED25519_PUBLIC_KEY_SIZE,
  ED25519_SIGNATURE_SIZE,
  HkdfSha256,
  HmacSha256,
  Sha256,
  constantTimeEqual,
  decodeEcdsaDerSig,
  ed25519Sign,
  ed25519Verify,
  encodeEcdsaDerSig,
  memZeroize,
  p256SignDeterministic,
  p256Verify,
  parseRsaPublicKeyDer,
  rsaVerifyPssSha256,
  sha256,
  x25519,
  x25519Base,
} from "@modelscript/std/crypto";
import { Vector } from "@modelscript/std/coll/vector";
import {
  X509Cert,
  loadSystemCaRoots,
  parseX509Der,
  verifyX509AgainstBundle,
  verifyX509Ed25519,
  verifyX509Hostname,
  verifyX509Validity,
} from "@modelscript/std/crypto/x509";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { httpErr } from "./headers";

export const TLS_RECORD_HEADER_SIZE: isize = 5;
export const TLS_MAX_PLAINTEXT_SIZE: isize = 16384;
export const TLS_MAX_CIPHERTEXT_SIZE: isize = 16384 + 256;
export const TLS_AEAD_TAG_SIZE: isize = 16;
export const TLS_AES_128_GCM_SHA256: i32 = 0x1301;
export const TLS_CHACHA20_POLY1305_SHA256: i32 = 0x1303;
export const TLS_GROUP_X25519: i32 = 0x001d;
export const TLS_HS_CERTIFICATE: i32 = 11;
export const TLS_HS_CERTIFICATE_VERIFY: i32 = 15;
export const TLS_SIG_ECDSA_SECP256R1_SHA256: i32 = 0x0403;
export const TLS_SIG_RSA_PSS_RSAE_SHA256: i32 = 0x0804;
export const TLS_SIG_ED25519: i32 = 0x0807;

export enum TlsVersion {
  Tls12 = 0x0303,
  Tls13 = 0x0304,
}

export enum TlsContentType {
  ChangeCipherSpec = 20,
  Alert = 21,
  Handshake = 22,
  ApplicationData = 23,
}

export struct TlsRecord {
  contentType: i32;
  legacyVersion: i32;
  payload: ByteBuffer;
  bytesConsumed: isize;
}

function byteAt(p: u8*, offset: isize): u8 {
  unsafe {
    return p[offset];
  }
}

function ptrAdd(p: u8*, off: isize): u8* {
  unsafe {
    return ((p as usize) + (off as usize)) as u8*;
  }
}

function allocBytes(n: usize): u8* {
  unsafe {
    return alloc(n) as u8*;
  }
}

function readU16BE(p: u8*, offset: isize): i32 {
  unsafe {
    return ((p[offset] as i32) << 8) | (p[offset + 1] as i32);
  }
}

function readU24BE(p: u8*, offset: isize): isize {
  unsafe {
    return (((p[offset] as i32) << 16)
      | ((p[offset + 1] as i32) << 8)
      | (p[offset + 2] as i32)) as isize;
  }
}

function writeU16BE(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 8) & 0xff);
  buf.writeByte(v & 0xff);
}

function writeU24BE(buf: ByteBuffer, v: isize): void {
  let n = v as i32;
  buf.writeByte((n >> 16) & 0xff);
  buf.writeByte((n >> 8) & 0xff);
  buf.writeByte(n & 0xff);
}

// Encodes a TLS plaintext/ciphertext record with 5-byte header.
export function encodeTlsRecord(
  contentType: i32,
  legacyVersion: i32,
  payload: u8*,
  payloadLen: isize
): ByteBuffer throws Error {
  if (payloadLen < 0 || payloadLen > TLS_MAX_CIPHERTEXT_SIZE) {
    throw httpErr(ErrorKind.InvalidInput, "tls: record payload length out of range" as u8*);
  }
  let out = new ByteBuffer(TLS_RECORD_HEADER_SIZE + payloadLen);
  out.writeByte(contentType & 0xff);
  writeU16BE(out, legacyVersion);
  writeU16BE(out, payloadLen as i32);
  if (payloadLen > 0 && (payload as usize) != 0) {
    out.writeBytes(payload, payloadLen);
  }
  return out;
}

// Decodes a single TLS record from `data[0..len]`, validating header and payload bounds.
export function decodeTlsRecord(data: u8*, len: isize): TlsRecord throws Error {
  if ((data as usize) == 0 || len < TLS_RECORD_HEADER_SIZE) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated record header" as u8*);
  }
  let contentType = byteAt(data, 0) as i32;
  let legacyVersion = readU16BE(data, 1);
  let recLen = readU16BE(data, 3) as isize;
  if (recLen > TLS_MAX_CIPHERTEXT_SIZE) {
    throw httpErr(ErrorKind.InvalidInput, "tls: record exceeds maximum length" as u8*);
  }
  if (len < TLS_RECORD_HEADER_SIZE + recLen) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated record payload" as u8*);
  }
  let payload = new ByteBuffer(recLen);
  if (recLen > 0) {
    payload.writeBytes(ptrAdd(data, TLS_RECORD_HEADER_SIZE), recLen);
  }
  return TlsRecord {
    contentType: contentType,
    legacyVersion: legacyVersion,
    payload: payload,
    bytesConsumed: TLS_RECORD_HEADER_SIZE + recLen,
  };
}

// ---------------------------------------------------------------------------
// RFC 8446 §7.1 Key Schedule (HKDF-SHA256)
// ---------------------------------------------------------------------------

export class TlsKeySchedule {
  // RFC 8446 §7.1: HKDF-Extract(salt, ikm) -> 32-byte PRK.
  static extract(salt: u8*, saltLen: isize, ikm: u8*, ikmLen: isize, prkOut32: u8*): void {
    HkdfSha256.extract(salt, saltLen, ikm, ikmLen, prkOut32);
  }

  // RFC 8446 §7.1: HKDF-Expand-Label(Secret, Label, Context, Length).
  static hkdfExpandLabel(
    secret32: u8*,
    label: String,
    context: u8*,
    contextLen: isize,
    outBuf: u8*,
    outLen: isize
  ): bool {
    let safeCtxLen: isize = contextLen if contextLen > 0 && (context as usize) != 0 else 0;
    if (outLen < 0 || outLen > 65535) return false;
    if (label.len < 0 || label.len > 249) return false;
    if (safeCtxLen > 255) return false;

    let info = new ByteBuffer(2 + 1 + 6 + label.len + 1 + safeCtxLen);
    writeU16BE(info, outLen as i32);
    info.writeByte((6 + label.len) as i32);
    info.writeString("tls13 " as u8*);
    if (label.len > 0) {
      info.writeView(label);
    }
    info.writeByte(safeCtxLen as i32);
    if (safeCtxLen > 0) {
      info.writeBytes(context, safeCtxLen);
    }
    return HkdfSha256.expand(secret32, 32, info.data, info.len, outBuf, outLen);
  }

  // RFC 8446 §7.1: Derive-Secret(Secret, Label, Transcript-Hash).
  static deriveSecret(
    secret32: u8*,
    label: String,
    transcriptHash32: u8*,
    out32: u8*
  ): bool {
    return TlsKeySchedule.hkdfExpandLabel(secret32, label, transcriptHash32, 32, out32, 32);
  }

  // RFC 8446 §7.3: Derives ChaCha20-Poly1305 32-byte traffic key and 12-byte IV.
  static trafficKeyIv(trafficSecret32: u8*, keyOut32: u8*, ivOut12: u8*): bool {
    let keyLabel = String.fromCString("key" as usize);
    let ivLabel = String.fromCString("iv" as usize);
    let nullPtr = 0 as u8*;
    if (!TlsKeySchedule.hkdfExpandLabel(trafficSecret32, keyLabel, nullPtr, 0, keyOut32, 32)) {
      return false;
    }
    return TlsKeySchedule.hkdfExpandLabel(trafficSecret32, ivLabel, nullPtr, 0, ivOut12, 12);
  }

  // RFC 8446 §7.3: Derives traffic key (16 B for AES-128-GCM, 32 B for ChaCha20-Poly1305) and 12-byte IV.
  static trafficKeyIvForSuite(suite: i32, trafficSecret32: u8*, keyOut: u8*, ivOut12: u8*): bool {
    let keyLen: isize = 16 if suite == TLS_AES_128_GCM_SHA256 else 32;
    if (suite != TLS_AES_128_GCM_SHA256 && suite != TLS_CHACHA20_POLY1305_SHA256) return false;
    let keyLabel = String.fromCString("key" as usize);
    let ivLabel = String.fromCString("iv" as usize);
    let nullPtr = 0 as u8*;
    if (!TlsKeySchedule.hkdfExpandLabel(trafficSecret32, keyLabel, nullPtr, 0, keyOut, keyLen)) {
      return false;
    }
    return TlsKeySchedule.hkdfExpandLabel(trafficSecret32, ivLabel, nullPtr, 0, ivOut12, 12);
  }
}

// ---------------------------------------------------------------------------
// RFC 8446 §5.2 / §5.3 Record Layer Cipher (ChaCha20-Poly1305)
// ---------------------------------------------------------------------------

function buildRecordNonce(iv12: u8*, seq: u64, nonceOut12: u8*): void {
  copyBytes(nonceOut12 as usize, iv12 as usize, 12);
  unsafe {
    nonceOut12[4] = nonceOut12[4] ^ (((seq >> (56 as u64)) & (0xff as u64)) as u8);
    nonceOut12[5] = nonceOut12[5] ^ (((seq >> (48 as u64)) & (0xff as u64)) as u8);
    nonceOut12[6] = nonceOut12[6] ^ (((seq >> (40 as u64)) & (0xff as u64)) as u8);
    nonceOut12[7] = nonceOut12[7] ^ (((seq >> (32 as u64)) & (0xff as u64)) as u8);
    nonceOut12[8] = nonceOut12[8] ^ (((seq >> (24 as u64)) & (0xff as u64)) as u8);
    nonceOut12[9] = nonceOut12[9] ^ (((seq >> (16 as u64)) & (0xff as u64)) as u8);
    nonceOut12[10] = nonceOut12[10] ^ (((seq >> (8 as u64)) & (0xff as u64)) as u8);
    nonceOut12[11] = nonceOut12[11] ^ ((seq & (0xff as u64)) as u8);
  }
}

export class TlsRecordCipher {
  private cipher: ChaCha20Poly1305;
  private aesCipher: Aes128Gcm?;
  private useAes128: bool;
  private iv: u8*;
  private seq: u64;
  private wiped: bool;

  constructor(key32: u8*, iv12: u8*) {
    this.cipher = new ChaCha20Poly1305(key32);
    this.aesCipher = null;
    this.useAes128 = false;
    this.iv = allocBytes(12);
    if ((iv12 as usize) != 0) {
      copyBytes(this.iv as usize, iv12 as usize, 12);
    }
    this.seq = 0 as u64;
    this.wiped = false;
  }

  static forAes128Gcm(key16: u8*, iv12: u8*): TlsRecordCipher {
    let rc = new TlsRecordCipher(0 as u8*, iv12);
    rc.aesCipher = new Aes128Gcm(key16);
    rc.useAes128 = true;
    return rc;
  }

  sequenceNumber(): u64 {
    return this.seq;
  }

  // Encrypts `plaintext[0..plaintextLen]` with inner `innerType` and optional trailing zero padding.
  sealRecordPadded(
    innerType: i32,
    plaintext: u8*,
    plaintextLen: isize,
    padBytes: isize
  ): ByteBuffer throws Error {
    let safePlainLen: isize = plaintextLen if plaintextLen > 0 && (plaintext as usize) != 0 else 0;
    let safePad: isize = padBytes if padBytes > 0 else 0;
    if (plaintextLen < 0 || safePlainLen + safePad > TLS_MAX_PLAINTEXT_SIZE) {
      throw httpErr(ErrorKind.InvalidInput, "tls: plaintext length out of range" as u8*);
    }

    let innerLen = safePlainLen + 1 + safePad;
    let encryptedLen = innerLen + TLS_AEAD_TAG_SIZE;
    let out = new ByteBuffer(TLS_RECORD_HEADER_SIZE + encryptedLen);

    // RFC 8446 §5.2: TLSCiphertext outer header used as AEAD associated data.
    out.writeByte(TlsContentType.ApplicationData);
    writeU16BE(out, TlsVersion.Tls12);
    writeU16BE(out, encryptedLen as i32);

    let inner = new ByteBuffer(innerLen);
    if (safePlainLen > 0) {
      inner.writeBytes(plaintext, safePlainLen);
    }
    inner.writeByte(innerType & 0xff);
    for (let i: isize = 0; i < safePad; i += 1) {
      inner.writeByte(0);
    }

    let nonce = allocBytes(12);
    buildRecordNonce(this.iv, this.seq, nonce);
    let ctOut = allocBytes(innerLen as usize);
    let tagOut = allocBytes(TLS_AEAD_TAG_SIZE as usize);
    let aes = this.aesCipher;
    if (this.useAes128 && aes != null) {
      aes.seal(nonce, out.data, TLS_RECORD_HEADER_SIZE, inner.data, innerLen, ctOut, tagOut);
    } else {
      this.cipher.seal(nonce, out.data, TLS_RECORD_HEADER_SIZE, inner.data, innerLen, ctOut, tagOut);
    }
    memZeroize(inner.data, innerLen);
    memZeroize(nonce, 12);

    out.writeBytes(ctOut, innerLen);
    out.writeBytes(tagOut, TLS_AEAD_TAG_SIZE);
    this.seq = this.seq + (1 as u64);
    return out;
  }

  // Encrypts `plaintext[0..plaintextLen]` with inner `innerType` and zero padding.
  sealRecord(innerType: i32, plaintext: u8*, plaintextLen: isize): ByteBuffer throws Error {
    return this.sealRecordPadded(innerType, plaintext, plaintextLen, 0);
  }

  // Decrypts and authenticates a `TLSCiphertext` record, stripping trailing inner zero padding.
  openRecord(recordBytes: u8*, recordLen: isize): TlsRecord throws Error {
    let rec = decodeTlsRecord(recordBytes, recordLen);
    if (rec.contentType != TlsContentType.ApplicationData) {
      throw httpErr(ErrorKind.InvalidInput, "tls: encrypted record must use application_data" as u8*);
    }
    if (rec.payload.len < 1 + TLS_AEAD_TAG_SIZE) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: ciphertext record too short" as u8*);
    }

    let innerLen = rec.payload.len - TLS_AEAD_TAG_SIZE;
    let tagPtr = ptrAdd(rec.payload.data, innerLen);
    let nonce = allocBytes(12);
    buildRecordNonce(this.iv, this.seq, nonce);
    let plainOut = allocBytes(innerLen as usize);

    let aes = this.aesCipher;
    let ok = false;
    if (this.useAes128 && aes != null) {
      ok = aes.open(nonce, recordBytes, TLS_RECORD_HEADER_SIZE, rec.payload.data, innerLen, tagPtr, plainOut);
    } else {
      ok = this.cipher.open(
        nonce,
        recordBytes,
        TLS_RECORD_HEADER_SIZE,
        rec.payload.data,
        innerLen,
        tagPtr,
        plainOut
      );
    }
    memZeroize(nonce, 12);
    if (!ok) {
      memZeroize(plainOut, innerLen);
      throw httpErr(ErrorKind.InvalidInput, "tls: record authentication failed" as u8*);
    }

    this.seq = this.seq + (1 as u64);

    // RFC 8446 §5.4: strip trailing zero padding bytes to locate inner content type.
    let endIdx = innerLen - 1;
    while (endIdx >= 0 && byteAt(plainOut, endIdx) == 0u8) {
      endIdx -= 1;
    }
    if (endIdx < 0) {
      memZeroize(plainOut, innerLen);
      throw httpErr(ErrorKind.InvalidInput, "tls: missing inner content type" as u8*);
    }

    let innerType = byteAt(plainOut, endIdx) as i32;
    let payload = new ByteBuffer(endIdx);
    if (endIdx > 0) {
      payload.writeBytes(plainOut, endIdx);
    }
    memZeroize(plainOut, innerLen);

    return TlsRecord {
      contentType: innerType,
      legacyVersion: rec.legacyVersion,
      payload: payload,
      bytesConsumed: rec.bytesConsumed,
    };
  }

  zeroize(): void {
    if (!this.wiped) {
      this.cipher.zeroize();
      let aes = this.aesCipher;
      if (aes != null) aes.zeroize();
      memZeroize(this.iv, 12);
      this.wiped = true;
    }
  }

  close(): void {
    this.zeroize();
  }
}

// ---------------------------------------------------------------------------
// RFC 8446 §4.1.2 ClientHello Handshake Message Codec
// ---------------------------------------------------------------------------

export struct TlsClientHello {
  random: ByteBuffer;
  serverName: String;

  static new(random: ByteBuffer, serverName: String): TlsClientHello {
    return TlsClientHello { random: random, serverName: serverName };
  }

  encode(): ByteBuffer throws Error {
    if (this.random.len != 32) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello random must be 32 bytes" as u8*);
    }
    if (this.serverName.len > 255) {
      throw httpErr(ErrorKind.InvalidInput, "tls: SNI server name too long" as u8*);
    }

    let exts = new ByteBuffer(64 + this.serverName.len);
    // Extension: supported_versions (0x002b) -> [TLS 1.3 (0x0304)]
    writeU16BE(exts, 0x002b);
    writeU16BE(exts, 3);
    exts.writeByte(2);
    writeU16BE(exts, TlsVersion.Tls13);

    // Extension: server_name (0x0000) if present
    if (!this.serverName.isEmpty()) {
      let nameLen = this.serverName.len as i32;
      writeU16BE(exts, 0x0000);
      writeU16BE(exts, nameLen + 5);
      writeU16BE(exts, nameLen + 3);
      exts.writeByte(0); // name_type = host_name
      writeU16BE(exts, nameLen);
      exts.writeView(this.serverName);
    }

    let body = new ByteBuffer(48 + exts.len);
    writeU16BE(body, TlsVersion.Tls12); // legacy_version
    body.writeBytes(this.random.data, 32);
    body.writeByte(0); // legacy_session_id length = 0
    writeU16BE(body, 2); // cipher_suites length = 2
    writeU16BE(body, 0x1303); // TLS_CHACHA20_POLY1305_SHA256
    body.writeByte(1); // legacy_compression_methods length = 1
    body.writeByte(0); // null compression
    writeU16BE(body, exts.len as i32);
    body.writeBytes(exts.data, exts.len);

    let msg = new ByteBuffer(4 + body.len);
    msg.writeByte(1); // HandshakeType.client_hello
    writeU24BE(msg, body.len);
    msg.writeBytes(body.data, body.len);
    return msg;
  }

  static parse(data: u8*, len: isize): TlsClientHello throws Error {
    if ((data as usize) == 0 || len < 4) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello header" as u8*);
    }
    if (byteAt(data, 0) != 1u8) {
      throw httpErr(ErrorKind.InvalidInput, "tls: expected ClientHello handshake message" as u8*);
    }
    let bodyLen = readU24BE(data, 1);
    if (len < 4 + bodyLen) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello body" as u8*);
    }
    let end = 4 + bodyLen;
    let pos: isize = 4;

    if (end - pos < 35) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: ClientHello too short" as u8*);
    }
    let legacyVersion = readU16BE(data, pos);
    if (legacyVersion != TlsVersion.Tls12) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientHello legacy_version" as u8*);
    }
    pos += 2;

    let random = new ByteBuffer(32);
    random.writeBytes(ptrAdd(data, pos), 32);
    pos += 32;

    // legacy_session_id
    let sidLen = byteAt(data, pos) as isize;
    pos += 1;
    if (pos + sidLen > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello session_id" as u8*);
    }
    pos += sidLen;

    // cipher_suites
    if (pos + 2 > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello cipher_suites" as u8*);
    }
    let csLen = readU16BE(data, pos) as isize;
    pos += 2;
    if (csLen < 2 || (csLen & 1) != 0 || pos + csLen > end) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientHello cipher_suites" as u8*);
    }
    pos += csLen;

    // legacy_compression_methods
    if (pos + 1 > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello compression_methods" as u8*);
    }
    let cmLen = byteAt(data, pos) as isize;
    pos += 1;
    if (cmLen < 1 || pos + cmLen > end) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientHello compression_methods" as u8*);
    }
    pos += cmLen;

    let serverName = String.new(0, 0);
    if (pos < end) {
      if (pos + 2 > end) {
        throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello extensions length" as u8*);
      }
      let extsLen = readU16BE(data, pos) as isize;
      pos += 2;
      if (pos + extsLen > end) {
        throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello extensions" as u8*);
      }
      let extsEnd = pos + extsLen;
      while (pos < extsEnd) {
        if (pos + 4 > extsEnd) {
          throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated TLS extension header" as u8*);
        }
        let extType = readU16BE(data, pos);
        let extLen = readU16BE(data, pos + 2) as isize;
        pos += 4;
        if (pos + extLen > extsEnd) {
          throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated TLS extension body" as u8*);
        }
        if (extType == 0x0000 && extLen >= 2) {
          let listLen = readU16BE(data, pos) as isize;
          if (2 + listLen <= extLen) {
            let sp = pos + 2;
            let listEnd = sp + listLen;
            while (sp + 3 <= listEnd) {
              let nameType = byteAt(data, sp) as i32;
              let nameLen = readU16BE(data, sp + 1) as isize;
              sp += 3;
              if (sp + nameLen > listEnd) {
                throw httpErr(ErrorKind.InvalidInput, "tls: truncated SNI entry" as u8*);
              }
              if (nameType == 0) {
                let sniBuf = new ByteBuffer(nameLen);
                if (nameLen > 0) {
                  sniBuf.writeBytes(ptrAdd(data, sp), nameLen);
                }
                serverName = sniBuf.toView();
                break;
              }
              sp += nameLen;
            }
          }
        }
        pos += extLen;
      }
    }

    return TlsClientHello.new(random, serverName);
  }
}

// ---------------------------------------------------------------------------
// RFC 8446 §4.1.3 ServerHello, §4.4.1 Transcript Hash & Full In-Memory Handshake
// ---------------------------------------------------------------------------

const TLS_HS_CLIENT_HELLO: i32 = 1;
const TLS_HS_SERVER_HELLO: i32 = 2;
const TLS_HS_ENCRYPTED_EXTENSIONS: i32 = 8;
const TLS_HS_FINISHED: i32 = 20;

const TLS_EXT_SERVER_NAME: i32 = 0x0000;
const TLS_EXT_SUPPORTED_VERSIONS: i32 = 0x002b;
const TLS_EXT_KEY_SHARE: i32 = 0x0033;

function copySecretBuffer(src32: u8*): ByteBuffer {
  let out = new ByteBuffer(32);
  out.writeBytes(src32, 32);
  return out;
}

function isAllZero32(p: u8*): bool {
  let acc: i32 = 0;
  for (let i: isize = 0; i < 32; i += 1) {
    acc = acc | (byteAt(p, i) as i32);
  }
  return acc == 0;
}

function makeDummyCipher(): TlsRecordCipher {
  let zKey = allocBytes(32);
  let zIv = allocBytes(12);
  zeroBytes(zKey as usize, 32);
  zeroBytes(zIv as usize, 12);
  return new TlsRecordCipher(zKey, zIv);
}

function makeCipherFromTrafficSecret(trafficSecret32: u8*): TlsRecordCipher throws Error {
  let key = allocBytes(32);
  let iv = allocBytes(12);
  let ok = TlsKeySchedule.trafficKeyIv(trafficSecret32, key, iv);
  if (!ok) {
    memZeroize(key, 32);
    memZeroize(iv, 12);
    throw httpErr(ErrorKind.InvalidInput, "tls: failed to derive traffic key/iv" as u8*);
  }
  let cipher = new TlsRecordCipher(key, iv);
  memZeroize(key, 32);
  memZeroize(iv, 12);
  return cipher;
}

function computeEmptySha256(out32: u8*): void {
  let h = new Sha256();
  h.finalize(out32);
}

function deriveHandshakeTrafficSecrets(
  sharedSecret32: u8*,
  thServerHello32: u8*,
  hsSecretOut32: u8*,
  cHsTrafficOut32: u8*,
  sHsTrafficOut32: u8*
): void throws Error {
  let zeros = allocBytes(32);
  zeroBytes(zeros as usize, 32);
  let earlySecret = allocBytes(32);
  TlsKeySchedule.extract(zeros, 32, zeros, 32, earlySecret);

  let emptyHash = allocBytes(32);
  computeEmptySha256(emptyHash);

  let derivedEarly = allocBytes(32);
  let ok1 = TlsKeySchedule.deriveSecret(earlySecret, String.fromCString("derived" as usize), emptyHash, derivedEarly);
  TlsKeySchedule.extract(derivedEarly, 32, sharedSecret32, 32, hsSecretOut32);

  let ok2 = TlsKeySchedule.deriveSecret(hsSecretOut32, String.fromCString("c hs traffic" as usize), thServerHello32, cHsTrafficOut32);
  let ok3 = TlsKeySchedule.deriveSecret(hsSecretOut32, String.fromCString("s hs traffic" as usize), thServerHello32, sHsTrafficOut32);

  memZeroize(earlySecret, 32);
  memZeroize(derivedEarly, 32);
  memZeroize(emptyHash, 32);
  memZeroize(zeros, 32);
  if (!ok1 || !ok2 || !ok3) {
    throw httpErr(ErrorKind.InvalidInput, "tls: failed to derive handshake traffic secrets" as u8*);
  }
}

function deriveAppTrafficSecrets(
  hsSecret32: u8*,
  thServerFinished32: u8*,
  cAppTrafficOut32: u8*,
  sAppTrafficOut32: u8*
): void throws Error {
  let zeros = allocBytes(32);
  zeroBytes(zeros as usize, 32);
  let emptyHash = allocBytes(32);
  computeEmptySha256(emptyHash);

  let derivedHs = allocBytes(32);
  let ok1 = TlsKeySchedule.deriveSecret(hsSecret32, String.fromCString("derived" as usize), emptyHash, derivedHs);

  let masterSecret = allocBytes(32);
  TlsKeySchedule.extract(derivedHs, 32, zeros, 32, masterSecret);

  let ok2 = TlsKeySchedule.deriveSecret(masterSecret, String.fromCString("c ap traffic" as usize), thServerFinished32, cAppTrafficOut32);
  let ok3 = TlsKeySchedule.deriveSecret(masterSecret, String.fromCString("s ap traffic" as usize), thServerFinished32, sAppTrafficOut32);

  memZeroize(derivedHs, 32);
  memZeroize(masterSecret, 32);
  memZeroize(emptyHash, 32);
  memZeroize(zeros, 32);
  if (!ok1 || !ok2 || !ok3) {
    throw httpErr(ErrorKind.InvalidInput, "tls: failed to derive application traffic secrets" as u8*);
  }
}

function computeFinishedVerifyData(trafficSecret32: u8*, transcriptHash32: u8*, out32: u8*): void throws Error {
  let finishedKey = allocBytes(32);
  let ok = TlsKeySchedule.hkdfExpandLabel(
    trafficSecret32,
    String.fromCString("finished" as usize),
    0 as u8*,
    0,
    finishedKey,
    32
  );
  if (!ok) {
    memZeroize(finishedKey, 32);
    throw httpErr(ErrorKind.InvalidInput, "tls: failed to derive finished key" as u8*);
  }
  HmacSha256.mac(finishedKey, 32, transcriptHash32, 32, out32);
  memZeroize(finishedKey, 32);
}

function encodeFinishedMessage(verifyData32: u8*): ByteBuffer {
  let msg = new ByteBuffer(36);
  msg.writeByte(TLS_HS_FINISHED);
  writeU24BE(msg, 32);
  msg.writeBytes(verifyData32, 32);
  return msg;
}

function parseFinishedMessage(data: u8*, len: isize): u8* throws Error {
  if ((data as usize) == 0 || len < 4) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated Finished header" as u8*);
  }
  if (byteAt(data, 0) != (TLS_HS_FINISHED as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected Finished handshake message" as u8*);
  }
  let bodyLen = readU24BE(data, 1);
  if (bodyLen != 32 || len != 36) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid Finished message length" as u8*);
  }
  return ptrAdd(data, 4);
}

// ---------------------------------------------------------------------------
// RFC 8446 §4.4.2 / §4.4.3 Certificate & CertificateVerify (Ed25519)
// ---------------------------------------------------------------------------

export function encodeTlsCertificateMessage(certDer: u8*, certLen: isize): ByteBuffer {
  // Handshake(Certificate): ctx(1=0) + listLen(3) + [certDataLen(3) + certDer + extsLen(2=0)]
  let entryLen = 3 + certLen + 2;
  let bodyLen = 1 + 3 + entryLen;
  let msg = new ByteBuffer(4 + bodyLen);
  msg.writeByte(TLS_HS_CERTIFICATE);
  writeU24BE(msg, bodyLen);
  msg.writeByte(0); // empty certificate_request_context
  writeU24BE(msg, entryLen);
  writeU24BE(msg, certLen);
  if (certLen > 0 && (certDer as usize) != 0) {
    msg.writeBytes(certDer, certLen);
  }
  writeU16BE(msg, 0); // empty CertificateEntry extensions
  return msg;
}

export function encodeTlsCertificateChainMessage(certsDer: Vector<ByteBuffer>): ByteBuffer {
  let listLen: isize = 0;
  for (let i: isize = 0; i < certsDer.len; i += 1) {
    let certBuf = certsDer.get(i);
    listLen += 3 + certBuf.len + 2;
  }
  let bodyLen = 1 + 3 + listLen;
  let msg = new ByteBuffer(4 + bodyLen);
  msg.writeByte(TLS_HS_CERTIFICATE);
  writeU24BE(msg, bodyLen);
  msg.writeByte(0); // empty certificate_request_context
  writeU24BE(msg, listLen);
  for (let i: isize = 0; i < certsDer.len; i += 1) {
    let certBuf = certsDer.get(i);
    writeU24BE(msg, certBuf.len);
    if (certBuf.len > 0 && (certBuf.data as usize) != 0) {
      msg.writeBytes(certBuf.data, certBuf.len);
    }
    writeU16BE(msg, 0); // empty CertificateEntry extensions
  }
  return msg;
}

export function parseTlsCertificateChain(msg: u8*, msgLen: isize): Vector<ByteBuffer> throws Error {
  if ((msg as usize) == 0 || msgLen < 13) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated Certificate message" as u8*);
  }
  if (byteAt(msg, 0) != (TLS_HS_CERTIFICATE as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected Certificate handshake message" as u8*);
  }
  let bodyLen = readU24BE(msg, 1);
  if (msgLen != 4 + bodyLen) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid Certificate body length" as u8*);
  }
  let pos: isize = 4;
  let ctxLen = byteAt(msg, pos) as isize;
  pos += 1 + ctxLen;
  if (pos + 3 > msgLen) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated certificate_list length" as u8*);
  }
  let listLen = readU24BE(msg, pos);
  pos += 3;
  if (listLen < 5 || pos + listLen > msgLen) {
    throw httpErr(ErrorKind.InvalidInput, "tls: empty or truncated certificate_list" as u8*);
  }
  let listEnd = pos + listLen;
  let certs = new Vector<ByteBuffer>(4);
  while (pos < listEnd) {
    if (pos + 3 > listEnd) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated CertificateEntry length" as u8*);
    }
    let certLen = readU24BE(msg, pos);
    pos += 3;
    if (certLen <= 0 || pos + certLen + 2 > listEnd) {
      throw httpErr(ErrorKind.InvalidInput, "tls: truncated CertificateEntry DER" as u8*);
    }
    let entry = new ByteBuffer(certLen);
    entry.writeBytes(ptrAdd(msg, pos), certLen);
    certs.push(entry);
    pos += certLen;
    let extsLen = readU16BE(msg, pos) as isize;
    pos += 2;
    if (pos + extsLen > listEnd) {
      throw httpErr(ErrorKind.InvalidInput, "tls: truncated CertificateEntry extensions" as u8*);
    }
    pos += extsLen;
  }
  if (certs.len <= 0) {
    throw httpErr(ErrorKind.InvalidInput, "tls: empty certificate_list" as u8*);
  }
  return certs;
}

export function parseTlsCertificateMessage(msg: u8*, msgLen: isize): ByteBuffer throws Error {
  let chain = parseTlsCertificateChain(msg, msgLen);
  return chain.get(0);
}

// RFC 8446 §4.4.3: 64 * 0x20 + "TLS 1.3, server CertificateVerify\0" + transcriptHash32.
export function buildTls13CertVerifyInput(transcriptHash32: u8*): ByteBuffer {
  let out = new ByteBuffer(130);
  for (let i: i32 = 0; i < 64; i += 1) {
    out.writeByte(0x20);
  }
  out.writeString("TLS 1.3, server CertificateVerify" as u8*);
  out.writeByte(0);
  if ((transcriptHash32 as usize) != 0) {
    out.writeBytes(transcriptHash32, 32);
  }
  return out;
}

export function encodeTlsCertificateVerifyEd25519(ed25519Seed32: u8*, transcriptHash32: u8*): ByteBuffer {
  let signingInput = buildTls13CertVerifyInput(transcriptHash32);
  let sig = allocBytes(ED25519_SIGNATURE_SIZE as usize);
  ed25519Sign(ed25519Seed32, signingInput.data, signingInput.len, sig);
  // Handshake(CertificateVerify): sigScheme(2) + sigLen(2) + sig(64) = 68 bytes
  let msg = new ByteBuffer(72);
  msg.writeByte(TLS_HS_CERTIFICATE_VERIFY);
  writeU24BE(msg, 4 + ED25519_SIGNATURE_SIZE);
  writeU16BE(msg, TLS_SIG_ED25519);
  writeU16BE(msg, ED25519_SIGNATURE_SIZE as i32);
  msg.writeBytes(sig, ED25519_SIGNATURE_SIZE);
  memZeroize(sig, ED25519_SIGNATURE_SIZE);
  return msg;
}

export function verifyTlsCertificateVerifyEd25519(
  msg: u8*,
  msgLen: isize,
  certPubKey32: u8*,
  transcriptHash32: u8*
): bool throws Error {
  if ((msg as usize) == 0 || msgLen < 8) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated CertificateVerify message" as u8*);
  }
  if (byteAt(msg, 0) != (TLS_HS_CERTIFICATE_VERIFY as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected CertificateVerify handshake message" as u8*);
  }
  let bodyLen = readU24BE(msg, 1);
  if (msgLen != 4 + bodyLen || bodyLen < 4) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid CertificateVerify length" as u8*);
  }
  let scheme = readU16BE(msg, 4);
  if (scheme != TLS_SIG_ED25519) {
    throw httpErr(ErrorKind.InvalidInput, "tls: unsupported CertificateVerify signature scheme" as u8*);
  }
  let sigLen = readU16BE(msg, 6) as isize;
  if (sigLen != ED25519_SIGNATURE_SIZE || 4 + sigLen != bodyLen) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid Ed25519 signature length" as u8*);
  }
  if ((certPubKey32 as usize) == 0) {
    return false;
  }
  let signingInput = buildTls13CertVerifyInput(transcriptHash32);
  return ed25519Verify(certPubKey32, signingInput.data, signingInput.len, ptrAdd(msg, 8));
}

// Encodes an RFC 8446 §4.4.3 TLS 1.3 `CertificateVerify` handshake message using ECDSA P-256 + SHA-256.
export function encodeTlsCertificateVerifyEcdsaP256(
  priv32: u8*,
  k32: u8*,
  transcriptHash32: u8*,
): ByteBuffer throws Error {
  let signingInput = buildTls13CertVerifyInput(transcriptHash32);
  let digest = new ByteBuffer(32);
  let rBuf = new ByteBuffer(32);
  let sBuf = new ByteBuffer(32);
  let ok = false;
  unsafe {
    sha256(signingInput.data, signingInput.len, digest.data);
    ok = p256SignDeterministic(priv32, digest.data, k32, rBuf.data, sBuf.data);
  }
  if (!ok) {
    throw httpErr(ErrorKind.InvalidInput, "tls: ECDSA P-256 signing failed" as u8*);
  }
  let der = encodeEcdsaDerSig(rBuf.data, sBuf.data);
  let msg = new ByteBuffer(8 + der.len);
  msg.writeByte(TLS_HS_CERTIFICATE_VERIFY);
  writeU24BE(msg, 4 + der.len);
  writeU16BE(msg, TLS_SIG_ECDSA_SECP256R1_SHA256);
  writeU16BE(msg, der.len as i32);
  msg.writeBytes(der.data, der.len);
  return msg;
}

// Verifies an RFC 8446 §4.4.3 TLS 1.3 `CertificateVerify` handshake message signed with ECDSA P-256 + SHA-256.
export function verifyTlsCertificateVerifyEcdsaP256(
  msg: u8*,
  msgLen: isize,
  pub65: u8*,
  transcriptHash32: u8*,
): bool throws Error {
  if ((msg as usize) == 0 || msgLen < 12) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ECDSA CertificateVerify message" as u8*);
  }
  if (byteAt(msg, 0) != (TLS_HS_CERTIFICATE_VERIFY as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected CertificateVerify handshake message" as u8*);
  }
  let bodyLen = readU24BE(msg, 1);
  if (msgLen != 4 + bodyLen || bodyLen < 4) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid CertificateVerify length" as u8*);
  }
  let scheme = readU16BE(msg, 4);
  if (scheme != TLS_SIG_ECDSA_SECP256R1_SHA256) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected ecdsa_secp256r1_sha256 signature scheme" as u8*);
  }
  let sigLen = readU16BE(msg, 6) as isize;
  if (4 + sigLen != bodyLen || sigLen < 8) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid ECDSA DER signature length" as u8*);
  }
  if ((pub65 as usize) == 0) return false;
  let signingInput = buildTls13CertVerifyInput(transcriptHash32);
  let digest = new ByteBuffer(32);
  let rBuf = new ByteBuffer(32);
  let sBuf = new ByteBuffer(32);
  unsafe {
    sha256(signingInput.data, signingInput.len, digest.data);
    if (!decodeEcdsaDerSig(ptrAdd(msg, 8), sigLen, rBuf.data, sBuf.data)) {
      return false;
    }
    return p256Verify(pub65, digest.data, rBuf.data, sBuf.data);
  }
}

// Verifies an RFC 8446 §4.4.3 TLS 1.3 `CertificateVerify` handshake message signed with RSA-PSS-RSAE-SHA256 (`0x0804`).
export function verifyTlsCertificateVerifyRsaPssSha256(
  msg: u8*,
  msgLen: isize,
  rsaPubDer: u8*,
  rsaPubLen: isize,
  transcriptHash32: u8*,
): bool throws Error {
  if ((msg as usize) == 0 || msgLen < 72) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated RSA-PSS CertificateVerify message" as u8*);
  }
  if (byteAt(msg, 0) != (TLS_HS_CERTIFICATE_VERIFY as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected CertificateVerify handshake message" as u8*);
  }
  let bodyLen = readU24BE(msg, 1);
  if (msgLen != 4 + bodyLen || bodyLen < 4) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid CertificateVerify length" as u8*);
  }
  let scheme = readU16BE(msg, 4);
  if (scheme != TLS_SIG_RSA_PSS_RSAE_SHA256) {
    throw httpErr(ErrorKind.InvalidInput, "tls: unsupported CertificateVerify signature scheme" as u8*);
  }
  let sigLen = readU16BE(msg, 6) as isize;
  if (sigLen < 64 || 4 + sigLen != bodyLen) {
    throw httpErr(ErrorKind.InvalidInput, "tls: invalid RSA-PSS signature length" as u8*);
  }
  if ((rsaPubDer as usize) == 0 || rsaPubLen < 16) return false;
  let pk = parseRsaPublicKeyDer(rsaPubDer, rsaPubLen);
  if (!pk.ok) return false;
  let signingInput = buildTls13CertVerifyInput(transcriptHash32);
  let digest = new ByteBuffer(32);
  unsafe {
    sha256(signingInput.data, signingInput.len, digest.data);
  }
  return rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, ptrAdd(msg, 8), sigLen, 32);
}

function encodeClientHelloWithKeyShare(hello: TlsClientHello, clientKeyShare32: u8*): ByteBuffer throws Error {
  if (hello.random.len != 32) {
    throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello random must be 32 bytes" as u8*);
  }
  if (hello.serverName.len > 255) {
    throw httpErr(ErrorKind.InvalidInput, "tls: SNI server name too long" as u8*);
  }

  let exts = new ByteBuffer(128 + hello.serverName.len);
  // Extension: supported_versions (0x002b) -> [TLS 1.3 (0x0304)]
  writeU16BE(exts, TLS_EXT_SUPPORTED_VERSIONS);
  writeU16BE(exts, 3);
  exts.writeByte(2);
  writeU16BE(exts, TlsVersion.Tls13);

  // Extension: server_name (0x0000) if present
  if (!hello.serverName.isEmpty()) {
    let nameLen = hello.serverName.len as i32;
    writeU16BE(exts, TLS_EXT_SERVER_NAME);
    writeU16BE(exts, nameLen + 5);
    writeU16BE(exts, nameLen + 3);
    exts.writeByte(0); // name_type = host_name
    writeU16BE(exts, nameLen);
    exts.writeView(hello.serverName);
  }

  // Extension: key_share (0x0033) -> client_shares: [KeyShareEntry(x25519, 32-byte key_exchange)]
  writeU16BE(exts, TLS_EXT_KEY_SHARE);
  writeU16BE(exts, 38); // client_shares length (2) + group (2) + key len (2) + key (32)
  writeU16BE(exts, 36); // client_shares length
  writeU16BE(exts, TLS_GROUP_X25519);
  writeU16BE(exts, 32);
  exts.writeBytes(clientKeyShare32, 32);

  let body = new ByteBuffer(48 + exts.len);
  writeU16BE(body, TlsVersion.Tls12); // legacy_version
  body.writeBytes(hello.random.data, 32);
  body.writeByte(0); // legacy_session_id length = 0
  writeU16BE(body, 2); // cipher_suites length = 2
  writeU16BE(body, TLS_CHACHA20_POLY1305_SHA256);
  body.writeByte(1); // legacy_compression_methods length = 1
  body.writeByte(0); // null compression
  writeU16BE(body, exts.len as i32);
  body.writeBytes(exts.data, exts.len);

  let msg = new ByteBuffer(4 + body.len);
  msg.writeByte(TLS_HS_CLIENT_HELLO);
  writeU24BE(msg, body.len);
  msg.writeBytes(body.data, body.len);
  return msg;
}

function extractClientHelloKeyShare(data: u8*, len: isize): ByteBuffer throws Error {
  if ((data as usize) == 0 || len < 4 || byteAt(data, 0) != (TLS_HS_CLIENT_HELLO as u8)) {
    throw httpErr(ErrorKind.InvalidInput, "tls: expected ClientHello handshake message" as u8*);
  }
  let bodyLen = readU24BE(data, 1);
  if (len < 4 + bodyLen) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello body" as u8*);
  }
  let end = 4 + bodyLen;
  let pos: isize = 4 + 2 + 32; // legacy_version + random
  if (pos >= end) throw httpErr(ErrorKind.UnexpectedEof, "tls: ClientHello too short" as u8*);

  let sidLen = byteAt(data, pos) as isize;
  pos += 1 + sidLen;
  if (pos + 2 > end) throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello cipher_suites" as u8*);
  let csLen = readU16BE(data, pos) as isize;
  pos += 2 + csLen;
  if (pos + 1 > end) throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello compression_methods" as u8*);
  let cmLen = byteAt(data, pos) as isize;
  pos += 1 + cmLen;
  if (pos + 2 > end) throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello missing extensions" as u8*);

  let extsLen = readU16BE(data, pos) as isize;
  pos += 2;
  let extsEnd = pos + extsLen;
  if (extsEnd > end) throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello extensions" as u8*);

  let hasTls13 = false;
  let keyShare = new ByteBuffer(0);
  while (pos < extsEnd) {
    if (pos + 4 > extsEnd) throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello extension header" as u8*);
    let extType = readU16BE(data, pos);
    let extLen = readU16BE(data, pos + 2) as isize;
    pos += 4;
    if (pos + extLen > extsEnd) throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ClientHello extension body" as u8*);

    if (extType == TLS_EXT_SUPPORTED_VERSIONS && extLen >= 3) {
      let listLen = byteAt(data, pos) as isize;
      if (1 + listLen <= extLen && (listLen & 1) == 0) {
        let vp = pos + 1;
        let vEnd = vp + listLen;
        while (vp + 2 <= vEnd) {
          if (readU16BE(data, vp) == TlsVersion.Tls13) {
            hasTls13 = true;
          }
          vp += 2;
        }
      }
    } else if (extType == TLS_EXT_KEY_SHARE && extLen >= 2) {
      let listLen = readU16BE(data, pos) as isize;
      if (2 + listLen > extLen) {
        throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientHello key_share length" as u8*);
      }
      let kp = pos + 2;
      let kEnd = kp + listLen;
      while (kp + 4 <= kEnd) {
        let group = readU16BE(data, kp);
        let kLen = readU16BE(data, kp + 2) as isize;
        kp += 4;
        if (kp + kLen > kEnd) {
          throw httpErr(ErrorKind.InvalidInput, "tls: truncated ClientHello key_share entry" as u8*);
        }
        if (group == TLS_GROUP_X25519 && kLen == 32) {
          let ks = new ByteBuffer(32);
          ks.writeBytes(ptrAdd(data, kp), 32);
          keyShare = ks;
        }
        kp += kLen;
      }
    }
    pos += extLen;
  }

  if (!hasTls13) {
    throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello does not offer TLS 1.3" as u8*);
  }
  if (keyShare.len != 32) {
    throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello missing X25519 key_share" as u8*);
  }
  return keyShare;
}

export struct TlsServerHello {
  random: ByteBuffer;
  serverKeyShare: ByteBuffer;
  cipherSuite: i32;

  static new(random: ByteBuffer, serverKeyShare: ByteBuffer, cipherSuite: i32 = TLS_CHACHA20_POLY1305_SHA256): TlsServerHello {
    return TlsServerHello {
      random: random,
      serverKeyShare: serverKeyShare,
      cipherSuite: cipherSuite,
    };
  }

  encode(): ByteBuffer throws Error {
    if (this.random.len != 32) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello random must be 32 bytes" as u8*);
    }
    if (this.serverKeyShare.len != 32) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello key_share must be 32 bytes" as u8*);
    }

    let exts = new ByteBuffer(64);
    // Extension: supported_versions (0x002b) -> TLS 1.3 (0x0304)
    writeU16BE(exts, TLS_EXT_SUPPORTED_VERSIONS);
    writeU16BE(exts, 2);
    writeU16BE(exts, TlsVersion.Tls13);

    // Extension: key_share (0x0033) -> KeyShareEntry(x25519, 32-byte key_exchange)
    writeU16BE(exts, TLS_EXT_KEY_SHARE);
    writeU16BE(exts, 36);
    writeU16BE(exts, TLS_GROUP_X25519);
    writeU16BE(exts, 32);
    exts.writeBytes(this.serverKeyShare.data, 32);

    let body = new ByteBuffer(48 + exts.len);
    writeU16BE(body, TlsVersion.Tls12); // legacy_version
    body.writeBytes(this.random.data, 32);
    body.writeByte(0); // legacy_session_id_echo length = 0
    writeU16BE(body, this.cipherSuite);
    body.writeByte(0); // legacy_compression_method = null
    writeU16BE(body, exts.len as i32);
    body.writeBytes(exts.data, exts.len);

    let msg = new ByteBuffer(4 + body.len);
    msg.writeByte(TLS_HS_SERVER_HELLO);
    writeU24BE(msg, body.len);
    msg.writeBytes(body.data, body.len);
    return msg;
  }

  static parse(data: u8*, len: isize): TlsServerHello throws Error {
    if ((data as usize) == 0 || len < 4) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello header" as u8*);
    }
    if (byteAt(data, 0) != (TLS_HS_SERVER_HELLO as u8)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: expected ServerHello handshake message" as u8*);
    }
    let bodyLen = readU24BE(data, 1);
    if (len < 4 + bodyLen) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello body" as u8*);
    }
    let end = 4 + bodyLen;
    let pos: isize = 4;

    if (end - pos < 38) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: ServerHello too short" as u8*);
    }
    let legacyVersion = readU16BE(data, pos);
    if (legacyVersion != TlsVersion.Tls12) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerHello legacy_version" as u8*);
    }
    pos += 2;

    let random = new ByteBuffer(32);
    random.writeBytes(ptrAdd(data, pos), 32);
    pos += 32;

    let sidLen = byteAt(data, pos) as isize;
    pos += 1;
    if (pos + sidLen > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello session_id_echo" as u8*);
    }
    pos += sidLen;

    if (pos + 3 > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello cipher_suite" as u8*);
    }
    let cipherSuite = readU16BE(data, pos);
    pos += 2;
    let compression = byteAt(data, pos) as i32;
    pos += 1;
    if (compression != 0) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerHello compression method" as u8*);
    }

    if (pos + 2 > end) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello missing extensions" as u8*);
    }
    let extsLen = readU16BE(data, pos) as isize;
    pos += 2;
    let extsEnd = pos + extsLen;
    if (extsEnd > end) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello extensions" as u8*);
    }

    let hasTls13 = false;
    let serverKeyShare = new ByteBuffer(0);
    while (pos < extsEnd) {
      if (pos + 4 > extsEnd) {
        throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello extension header" as u8*);
      }
      let extType = readU16BE(data, pos);
      let extLen = readU16BE(data, pos + 2) as isize;
      pos += 4;
      if (pos + extLen > extsEnd) {
        throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated ServerHello extension body" as u8*);
      }
      if (extType == TLS_EXT_SUPPORTED_VERSIONS) {
        if (extLen != 2) {
          throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerHello supported_versions length" as u8*);
        }
        if (readU16BE(data, pos) != TlsVersion.Tls13) {
          throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello did not select TLS 1.3" as u8*);
        }
        hasTls13 = true;
      } else if (extType == TLS_EXT_KEY_SHARE) {
        if (extLen < 4) {
          throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerHello key_share length" as u8*);
        }
        let group = readU16BE(data, pos);
        let kLen = readU16BE(data, pos + 2) as isize;
        if (4 + kLen != extLen || group != TLS_GROUP_X25519 || kLen != 32) {
          throw httpErr(ErrorKind.InvalidInput, "tls: unsupported ServerHello key_share" as u8*);
        }
        let ks = new ByteBuffer(32);
        ks.writeBytes(ptrAdd(data, pos + 4), 32);
        serverKeyShare = ks;
      }
      pos += extLen;
    }

    if (!hasTls13) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello missing TLS 1.3 supported_versions" as u8*);
    }
    if (serverKeyShare.len != 32) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ServerHello missing X25519 key_share" as u8*);
    }

    return TlsServerHello.new(random, serverKeyShare, cipherSuite);
  }
}

export struct TlsConfig {
  serverName: String;
  trustedRoot: X509Cert?;
  verifyCertificates: bool;

  static defaults(serverName: String): TlsConfig {
    return TlsConfig {
      serverName: serverName,
      trustedRoot: null,
      verifyCertificates: true,
    };
  }

  static withTrustedRoot(serverName: String, root: X509Cert): TlsConfig {
    let maybeRoot: X509Cert? = root;
    return TlsConfig {
      serverName: serverName,
      trustedRoot: maybeRoot,
      verifyCertificates: true,
    };
  }
}

export class TlsHandshakeTranscript {
  private hasher: Sha256;

  constructor() {
    this.hasher = new Sha256();
  }

  reset(): void {
    this.hasher.reset();
  }

  update(data: u8*, len: isize): void {
    this.hasher.update(data, len);
  }

  updateBuffer(buf: ByteBuffer): void {
    if (buf.len > 0) {
      this.hasher.update(buf.data, buf.len);
    }
  }

  currentHash(out32: u8*): void {
    this.hasher.finalize(out32);
  }

  currentHashBuffer(): ByteBuffer {
    let out = new ByteBuffer(32);
    let tmp = allocBytes(32);
    this.hasher.finalize(tmp);
    out.writeBytes(tmp, 32);
    return out;
  }
}

export class TlsClientHandshake {
  private state: i32;
  private privKey: u8*;
  private pubKey: u8*;
  private clientRandom: ByteBuffer;
  private serverName: String;
  private transcript: TlsHandshakeTranscript;
  private hsSecret: u8*;
  private cHsTraffic: u8*;
  private sHsTraffic: u8*;
  private cAppTraffic: u8*;
  private sAppTraffic: u8*;
  private cHsCipher: TlsRecordCipher;
  private sHsCipher: TlsRecordCipher;
  private cAppCipher: TlsRecordCipher;
  private sAppCipher: TlsRecordCipher;
  private hasHsKeys: bool;
  private hasAppKeys: bool;
  private authState: i32;
  private serverCertPubKey: ByteBuffer;

  constructor(privateKey32: u8*, clientRandom32: u8*, serverName: String) {
    this.state = 0;
    this.privKey = allocBytes(32);
    this.pubKey = allocBytes(32);
    if ((privateKey32 as usize) != 0) {
      copyBytes(this.privKey as usize, privateKey32 as usize, 32);
    } else {
      zeroBytes(this.privKey as usize, 32);
    }
    x25519Base(this.privKey, this.pubKey);

    this.clientRandom = new ByteBuffer(32);
    if ((clientRandom32 as usize) != 0) {
      this.clientRandom.writeBytes(clientRandom32, 32);
    } else {
      for (let i: isize = 0; i < 32; i += 1) this.clientRandom.writeByte(0);
    }
    this.serverName = serverName;
    this.transcript = new TlsHandshakeTranscript();

    this.hsSecret = allocBytes(32);
    this.cHsTraffic = allocBytes(32);
    this.sHsTraffic = allocBytes(32);
    this.cAppTraffic = allocBytes(32);
    this.sAppTraffic = allocBytes(32);
    zeroBytes(this.hsSecret as usize, 32);
    zeroBytes(this.cHsTraffic as usize, 32);
    zeroBytes(this.sHsTraffic as usize, 32);
    zeroBytes(this.cAppTraffic as usize, 32);
    zeroBytes(this.sAppTraffic as usize, 32);

    this.cHsCipher = makeDummyCipher();
    this.sHsCipher = makeDummyCipher();
    this.cAppCipher = makeDummyCipher();
    this.sAppCipher = makeDummyCipher();
    this.hasHsKeys = false;
    this.hasAppKeys = false;
    this.authState = 0;
    this.serverCertPubKey = new ByteBuffer(0);
  }

  startClientHello(): ByteBuffer throws Error {
    if (this.state != 0) {
      throw httpErr(ErrorKind.InvalidInput, "tls: ClientHello already started" as u8*);
    }
    let ch = TlsClientHello.new(this.clientRandom, this.serverName);
    let msg = encodeClientHelloWithKeyShare(ch, this.pubKey);
    this.transcript.updateBuffer(msg);
    let rec = encodeTlsRecord(TlsContentType.Handshake, TlsVersion.Tls12, msg.data, msg.len);
    this.state = 1;
    return rec;
  }

  processServerHello(rec: ByteBuffer): void throws Error {
    if (this.state != 1) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected ServerHello state" as u8*);
    }
    let decoded = decodeTlsRecord(rec.data, rec.len);
    if (decoded.contentType != (TlsContentType.Handshake as i32) || decoded.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerHello record" as u8*);
    }
    let sh = TlsServerHello.parse(decoded.payload.data, decoded.payload.len);
    if (sh.cipherSuite != TLS_CHACHA20_POLY1305_SHA256) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unsupported cipher suite" as u8*);
    }

    let shared = allocBytes(32);
    x25519(this.privKey, sh.serverKeyShare.data, shared);
    if (isAllZero32(shared)) {
      memZeroize(shared, 32);
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid X25519 shared secret" as u8*);
    }

    this.transcript.updateBuffer(decoded.payload);
    let thSh = allocBytes(32);
    this.transcript.currentHash(thSh);

    deriveHandshakeTrafficSecrets(shared, thSh, this.hsSecret, this.cHsTraffic, this.sHsTraffic);
    memZeroize(shared, 32);
    memZeroize(thSh, 32);

    this.cHsCipher = makeCipherFromTrafficSecret(this.cHsTraffic);
    this.sHsCipher = makeCipherFromTrafficSecret(this.sHsTraffic);
    this.hasHsKeys = true;
    this.state = 2;
  }

  processEncryptedExtensions(rec: ByteBuffer): void throws Error {
    if (this.state != 2) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected EncryptedExtensions state" as u8*);
    }
    let plain = this.sHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid EncryptedExtensions record" as u8*);
    }
    if (plain.payload.len < 6 || byteAt(plain.payload.data, 0) != (TLS_HS_ENCRYPTED_EXTENSIONS as u8)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: expected EncryptedExtensions handshake message" as u8*);
    }
    let bodyLen = readU24BE(plain.payload.data, 1);
    if (plain.payload.len != 4 + bodyLen || bodyLen < 2) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid EncryptedExtensions length" as u8*);
    }
    let extsLen = readU16BE(plain.payload.data, 4) as isize;
    if (2 + extsLen != bodyLen) {
      throw httpErr(ErrorKind.InvalidInput, "tls: malformed EncryptedExtensions body" as u8*);
    }
    this.transcript.updateBuffer(plain.payload);
    this.state = 3;
  }

  // RFC 8446 §4.4.2: Validates server Certificate against issuer key, optional hostname, and optional unix timestamp.
  processCertificate(
    rec: ByteBuffer,
    trustedIssuerPub32: u8*,
    expectedHostname: String,
    nowUnixSec: i64
  ): void throws Error {
    if (this.state != 3 || this.authState != 0) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected Certificate state" as u8*);
    }
    let plain = this.sHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid Certificate record" as u8*);
    }
    let certDer = parseTlsCertificateMessage(plain.payload.data, plain.payload.len);
    let cert = parseX509Der(certDer.data, certDer.len);
    if (!verifyX509Ed25519(cert, trustedIssuerPub32)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate signature verification failed" as u8*);
    }
    if (!expectedHostname.isEmpty() && !verifyX509Hostname(cert, expectedHostname)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate hostname mismatch" as u8*);
    }
    if (nowUnixSec > (0 as i64) && !verifyX509Validity(cert, nowUnixSec)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate expired or not yet valid" as u8*);
    }
    let isEd = cert.publicKey.len == ED25519_PUBLIC_KEY_SIZE;
    let isP256 = cert.publicKey.len == 65;
    let isRsa = parseRsaPublicKeyDer(cert.publicKey.data, cert.publicKey.len).ok;
    if (!isEd && !isP256 && !isRsa) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unsupported server certificate public key length" as u8*);
    }
    this.serverCertPubKey = cert.publicKey;
    this.transcript.updateBuffer(plain.payload);
    this.authState = 1;
  }

  // RFC 8446 §4.4.2: Validates server certificate chain against a trusted root CA bundle
  // (supporting Ed25519 and ECDSA P-256 signatures, BasicConstraints cA: TRUE, hostname, and validity).
  processCertificateWithRoots(
    rec: ByteBuffer,
    trustedRoots: Vector<X509Cert>,
    expectedHostname: String,
    nowUnixSec: i64
  ): void throws Error {
    if (this.state != 3 || this.authState != 0) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected Certificate state" as u8*);
    }
    let plain = this.sHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid Certificate record" as u8*);
    }
    let chainDer = parseTlsCertificateChain(plain.payload.data, plain.payload.len);
    let chain = new Vector<X509Cert>(chainDer.len);
    for (let i: isize = 0; i < chainDer.len; i += 1) {
      let buf = chainDer.get(i);
      chain.push(parseX509Der(buf.data, buf.len));
    }
    if (!verifyX509AgainstBundle(chain, trustedRoots)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate chain verification failed" as u8*);
    }
    let leaf = chain.get(0);
    if (!expectedHostname.isEmpty() && !verifyX509Hostname(leaf, expectedHostname)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate hostname mismatch" as u8*);
    }
    if (nowUnixSec > (0 as i64) && !verifyX509Validity(leaf, nowUnixSec)) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server certificate expired or not yet valid" as u8*);
    }
    let isEd = leaf.publicKey.len == ED25519_PUBLIC_KEY_SIZE;
    let isP256 = leaf.publicKey.len == 65;
    let isRsa = parseRsaPublicKeyDer(leaf.publicKey.data, leaf.publicKey.len).ok;
    if (!isEd && !isP256 && !isRsa) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unsupported server certificate public key length" as u8*);
    }
    this.serverCertPubKey = leaf.publicKey;
    this.transcript.updateBuffer(plain.payload);
    this.authState = 1;
  }

  // RFC 8446 §4.4.3: Verifies Ed25519, ECDSA P-256, or RSA-PSS-SHA256 CertificateVerify over the current handshake transcript hash.
  processCertificateVerify(rec: ByteBuffer): void throws Error {
    if (this.state != 3 || this.authState != 1) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected CertificateVerify state" as u8*);
    }
    let plain = this.sHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid CertificateVerify record" as u8*);
    }
    if (plain.payload.len < 8) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated CertificateVerify message" as u8*);
    }
    let scheme = readU16BE(plain.payload.data, 4);
    let thBefore = allocBytes(32);
    this.transcript.currentHash(thBefore);
    let ok = false;
    if (scheme == TLS_SIG_ED25519 && this.serverCertPubKey.len == ED25519_PUBLIC_KEY_SIZE) {
      ok = verifyTlsCertificateVerifyEd25519(
        plain.payload.data,
        plain.payload.len,
        this.serverCertPubKey.data,
        thBefore
      );
    } else if (scheme == TLS_SIG_ECDSA_SECP256R1_SHA256 && this.serverCertPubKey.len == 65) {
      ok = verifyTlsCertificateVerifyEcdsaP256(
        plain.payload.data,
        plain.payload.len,
        this.serverCertPubKey.data,
        thBefore
      );
    } else if (scheme == TLS_SIG_RSA_PSS_RSAE_SHA256) {
      ok = verifyTlsCertificateVerifyRsaPssSha256(
        plain.payload.data,
        plain.payload.len,
        this.serverCertPubKey.data,
        this.serverCertPubKey.len,
        thBefore
      );
    } else {
      memZeroize(thBefore, 32);
      throw httpErr(ErrorKind.InvalidInput, "tls: unsupported CertificateVerify signature scheme" as u8*);
    }
    memZeroize(thBefore, 32);
    if (!ok) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server CertificateVerify signature failed" as u8*);
    }
    this.transcript.updateBuffer(plain.payload);
    this.authState = 2;
  }

  processServerFinished(rec: ByteBuffer): void throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected ServerFinished state" as u8*);
    }
    let plain = this.sHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ServerFinished record" as u8*);
    }
    let recvVerify = parseFinishedMessage(plain.payload.data, plain.payload.len);

    let thBefore = allocBytes(32);
    let expectedVerify = allocBytes(32);
    this.transcript.currentHash(thBefore);
    computeFinishedVerifyData(this.sHsTraffic, thBefore, expectedVerify);
    memZeroize(thBefore, 32);

    let ok = constantTimeEqual(expectedVerify, recvVerify, 32);
    memZeroize(expectedVerify, 32);
    if (!ok) {
      throw httpErr(ErrorKind.InvalidInput, "tls: server Finished verification failed" as u8*);
    }

    this.transcript.updateBuffer(plain.payload);
    let thAfter = allocBytes(32);
    this.transcript.currentHash(thAfter);
    deriveAppTrafficSecrets(this.hsSecret, thAfter, this.cAppTraffic, this.sAppTraffic);
    memZeroize(thAfter, 32);

    this.cAppCipher = makeCipherFromTrafficSecret(this.cAppTraffic);
    this.sAppCipher = makeCipherFromTrafficSecret(this.sAppTraffic);
    this.hasAppKeys = true;
    this.state = 4;
  }

  buildClientFinished(): ByteBuffer throws Error {
    if (this.state != 4) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build ClientFinished in current state" as u8*);
    }
    let thBefore = allocBytes(32);
    let verifyData = allocBytes(32);
    this.transcript.currentHash(thBefore);
    computeFinishedVerifyData(this.cHsTraffic, thBefore, verifyData);
    memZeroize(thBefore, 32);

    let msg = encodeFinishedMessage(verifyData);
    memZeroize(verifyData, 32);
    let rec = this.cHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    this.state = 5;
    return rec;
  }

  clientAppCipher(): TlsRecordCipher throws Error {
    if (!this.hasAppKeys) {
      throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    }
    return this.cAppCipher;
  }

  serverAppCipher(): TlsRecordCipher throws Error {
    if (!this.hasAppKeys) {
      throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    }
    return this.sAppCipher;
  }

  isComplete(): bool {
    return this.state == 5;
  }

  // Parses a DER-encoded X.509 server certificate and verifies its Ed25519 signature.
  verifyServerCert(certDer: u8*, len: isize, issuerPub32: u8*): bool {
    if ((certDer as usize) == 0 || len <= 0 || (issuerPub32 as usize) == 0) {
      return false;
    }
    let cert = parseX509Der(certDer, len) catch (_e) {
      return false;
    };
    return verifyX509Ed25519(cert, issuerPub32);
  }

  clientHsTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasHsKeys) throw httpErr(ErrorKind.InvalidInput, "tls: handshake keys not yet derived" as u8*);
    return copySecretBuffer(this.cHsTraffic);
  }

  serverHsTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasHsKeys) throw httpErr(ErrorKind.InvalidInput, "tls: handshake keys not yet derived" as u8*);
    return copySecretBuffer(this.sHsTraffic);
  }

  clientAppTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasAppKeys) throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    return copySecretBuffer(this.cAppTraffic);
  }

  serverAppTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasAppKeys) throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    return copySecretBuffer(this.sAppTraffic);
  }

  zeroize(): void {
    memZeroize(this.privKey, 32);
    memZeroize(this.hsSecret, 32);
    memZeroize(this.cHsTraffic, 32);
    memZeroize(this.sHsTraffic, 32);
    memZeroize(this.cAppTraffic, 32);
    memZeroize(this.sAppTraffic, 32);
    this.cHsCipher.zeroize();
    this.sHsCipher.zeroize();
    this.cAppCipher.zeroize();
    this.sAppCipher.zeroize();
  }
}

export class TlsServerHandshake {
  private state: i32;
  private privKey: u8*;
  private pubKey: u8*;
  private serverRandom: ByteBuffer;
  private peerKeyShare: ByteBuffer;
  private peerServerName: String;
  private transcript: TlsHandshakeTranscript;
  private hsSecret: u8*;
  private cHsTraffic: u8*;
  private sHsTraffic: u8*;
  private cAppTraffic: u8*;
  private sAppTraffic: u8*;
  private cHsCipher: TlsRecordCipher;
  private sHsCipher: TlsRecordCipher;
  private cAppCipher: TlsRecordCipher;
  private sAppCipher: TlsRecordCipher;
  private hasHsKeys: bool;
  private hasAppKeys: bool;

  constructor(privateKey32: u8*, serverRandom32: u8*) {
    this.state = 0;
    this.privKey = allocBytes(32);
    this.pubKey = allocBytes(32);
    if ((privateKey32 as usize) != 0) {
      copyBytes(this.privKey as usize, privateKey32 as usize, 32);
    } else {
      zeroBytes(this.privKey as usize, 32);
    }
    x25519Base(this.privKey, this.pubKey);

    this.serverRandom = new ByteBuffer(32);
    if ((serverRandom32 as usize) != 0) {
      this.serverRandom.writeBytes(serverRandom32, 32);
    } else {
      for (let i: isize = 0; i < 32; i += 1) this.serverRandom.writeByte(0);
    }
    this.peerKeyShare = new ByteBuffer(0);
    this.peerServerName = String.new(0, 0);
    this.transcript = new TlsHandshakeTranscript();

    this.hsSecret = allocBytes(32);
    this.cHsTraffic = allocBytes(32);
    this.sHsTraffic = allocBytes(32);
    this.cAppTraffic = allocBytes(32);
    this.sAppTraffic = allocBytes(32);
    zeroBytes(this.hsSecret as usize, 32);
    zeroBytes(this.cHsTraffic as usize, 32);
    zeroBytes(this.sHsTraffic as usize, 32);
    zeroBytes(this.cAppTraffic as usize, 32);
    zeroBytes(this.sAppTraffic as usize, 32);

    this.cHsCipher = makeDummyCipher();
    this.sHsCipher = makeDummyCipher();
    this.cAppCipher = makeDummyCipher();
    this.sAppCipher = makeDummyCipher();
    this.hasHsKeys = false;
    this.hasAppKeys = false;
  }

  processClientHello(rec: ByteBuffer): void throws Error {
    if (this.state != 0) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected ClientHello state" as u8*);
    }
    let decoded = decodeTlsRecord(rec.data, rec.len);
    if (decoded.contentType != (TlsContentType.Handshake as i32) || decoded.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientHello record" as u8*);
    }
    let parsed = TlsClientHello.parse(decoded.payload.data, decoded.payload.len);
    let ks = extractClientHelloKeyShare(decoded.payload.data, decoded.payload.len);
    this.peerServerName = parsed.serverName;
    this.peerKeyShare = ks;
    this.transcript.updateBuffer(decoded.payload);
    this.state = 1;
  }

  buildServerHello(): ByteBuffer throws Error {
    if (this.state != 1) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build ServerHello in current state" as u8*);
    }
    let ks = new ByteBuffer(32);
    ks.writeBytes(this.pubKey, 32);
    let sh = TlsServerHello.new(this.serverRandom, ks, TLS_CHACHA20_POLY1305_SHA256);
    let msg = sh.encode();

    let shared = allocBytes(32);
    x25519(this.privKey, this.peerKeyShare.data, shared);
    if (isAllZero32(shared)) {
      memZeroize(shared, 32);
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid X25519 shared secret" as u8*);
    }

    this.transcript.updateBuffer(msg);
    let thSh = allocBytes(32);
    this.transcript.currentHash(thSh);

    deriveHandshakeTrafficSecrets(shared, thSh, this.hsSecret, this.cHsTraffic, this.sHsTraffic);
    memZeroize(shared, 32);
    memZeroize(thSh, 32);

    this.cHsCipher = makeCipherFromTrafficSecret(this.cHsTraffic);
    this.sHsCipher = makeCipherFromTrafficSecret(this.sHsTraffic);
    this.hasHsKeys = true;
    this.state = 2;
    return encodeTlsRecord(TlsContentType.Handshake, TlsVersion.Tls12, msg.data, msg.len);
  }

  buildEncryptedExtensions(): ByteBuffer throws Error {
    if (this.state != 2) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build EncryptedExtensions in current state" as u8*);
    }
    let msg = new ByteBuffer(6);
    msg.writeByte(TLS_HS_ENCRYPTED_EXTENSIONS);
    writeU24BE(msg, 2);
    writeU16BE(msg, 0); // empty extensions list
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    this.state = 3;
    return rec;
  }

  // RFC 8446 §4.4.2: Emits encrypted Certificate record immediately after EncryptedExtensions.
  buildCertificate(certDer: u8*, certLen: isize): ByteBuffer throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build Certificate in current state" as u8*);
    }
    let msg = encodeTlsCertificateMessage(certDer, certLen);
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    return rec;
  }

  // RFC 8446 §4.4.2: Emits encrypted Certificate record with a full DER chain immediately after EncryptedExtensions.
  buildCertificateChain(certsDer: Vector<ByteBuffer>): ByteBuffer throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build Certificate in current state" as u8*);
    }
    let msg = encodeTlsCertificateChainMessage(certsDer);
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    return rec;
  }

  // RFC 8446 §4.4.3: Emits encrypted Ed25519 CertificateVerify record immediately after Certificate.
  buildCertificateVerify(ed25519Seed32: u8*): ByteBuffer throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build CertificateVerify in current state" as u8*);
    }
    let thBefore = allocBytes(32);
    this.transcript.currentHash(thBefore);
    let msg = encodeTlsCertificateVerifyEd25519(ed25519Seed32, thBefore);
    memZeroize(thBefore, 32);
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    return rec;
  }

  // RFC 8446 §4.4.3: Emits encrypted ECDSA P-256 CertificateVerify record immediately after Certificate.
  buildCertificateVerifyEcdsaP256(priv32: u8*, k32: u8*): ByteBuffer throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build CertificateVerify in current state" as u8*);
    }
    let thBefore = allocBytes(32);
    this.transcript.currentHash(thBefore);
    let msg = encodeTlsCertificateVerifyEcdsaP256(priv32, k32, thBefore);
    memZeroize(thBefore, 32);
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);
    this.transcript.updateBuffer(msg);
    return rec;
  }

  buildServerFinished(): ByteBuffer throws Error {
    if (this.state != 3) {
      throw httpErr(ErrorKind.InvalidInput, "tls: cannot build ServerFinished in current state" as u8*);
    }
    let thBefore = allocBytes(32);
    let verifyData = allocBytes(32);
    this.transcript.currentHash(thBefore);
    computeFinishedVerifyData(this.sHsTraffic, thBefore, verifyData);
    memZeroize(thBefore, 32);

    let msg = encodeFinishedMessage(verifyData);
    memZeroize(verifyData, 32);
    let rec = this.sHsCipher.sealRecord(TlsContentType.Handshake, msg.data, msg.len);

    this.transcript.updateBuffer(msg);
    let thAfter = allocBytes(32);
    this.transcript.currentHash(thAfter);
    deriveAppTrafficSecrets(this.hsSecret, thAfter, this.cAppTraffic, this.sAppTraffic);
    memZeroize(thAfter, 32);

    this.cAppCipher = makeCipherFromTrafficSecret(this.cAppTraffic);
    this.sAppCipher = makeCipherFromTrafficSecret(this.sAppTraffic);
    this.hasAppKeys = true;
    this.state = 4;
    return rec;
  }

  processClientFinished(rec: ByteBuffer): void throws Error {
    if (this.state != 4) {
      throw httpErr(ErrorKind.InvalidInput, "tls: unexpected ClientFinished state" as u8*);
    }
    let plain = this.cHsCipher.openRecord(rec.data, rec.len);
    if (plain.contentType != (TlsContentType.Handshake as i32) || plain.bytesConsumed != rec.len) {
      throw httpErr(ErrorKind.InvalidInput, "tls: invalid ClientFinished record" as u8*);
    }
    let recvVerify = parseFinishedMessage(plain.payload.data, plain.payload.len);

    let thBefore = allocBytes(32);
    let expectedVerify = allocBytes(32);
    this.transcript.currentHash(thBefore);
    computeFinishedVerifyData(this.cHsTraffic, thBefore, expectedVerify);
    memZeroize(thBefore, 32);

    let ok = constantTimeEqual(expectedVerify, recvVerify, 32);
    memZeroize(expectedVerify, 32);
    if (!ok) {
      throw httpErr(ErrorKind.InvalidInput, "tls: client Finished verification failed" as u8*);
    }

    this.transcript.updateBuffer(plain.payload);
    this.state = 5;
  }

  clientAppCipher(): TlsRecordCipher throws Error {
    if (!this.hasAppKeys) {
      throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    }
    return this.cAppCipher;
  }

  serverAppCipher(): TlsRecordCipher throws Error {
    if (!this.hasAppKeys) {
      throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    }
    return this.sAppCipher;
  }

  serverName(): String {
    return this.peerServerName;
  }

  isComplete(): bool {
    return this.state == 5;
  }

  clientHsTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasHsKeys) throw httpErr(ErrorKind.InvalidInput, "tls: handshake keys not yet derived" as u8*);
    return copySecretBuffer(this.cHsTraffic);
  }

  serverHsTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasHsKeys) throw httpErr(ErrorKind.InvalidInput, "tls: handshake keys not yet derived" as u8*);
    return copySecretBuffer(this.sHsTraffic);
  }

  clientAppTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasAppKeys) throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    return copySecretBuffer(this.cAppTraffic);
  }

  serverAppTrafficSecret(): ByteBuffer throws Error {
    if (!this.hasAppKeys) throw httpErr(ErrorKind.InvalidInput, "tls: application keys not yet derived" as u8*);
    return copySecretBuffer(this.sAppTraffic);
  }

  zeroize(): void {
    memZeroize(this.privKey, 32);
    memZeroize(this.hsSecret, 32);
    memZeroize(this.cHsTraffic, 32);
    memZeroize(this.sHsTraffic, 32);
    memZeroize(this.cAppTraffic, 32);
    memZeroize(this.sAppTraffic, 32);
    this.cHsCipher.zeroize();
    this.sHsCipher.zeroize();
    this.cAppCipher.zeroize();
    this.sAppCipher.zeroize();
  }
}

// ---------------------------------------------------------------------------
// TLS 1.3 Encrypted Stream Wrapper (`InputStream` + `OutputStream`)
// ---------------------------------------------------------------------------

function writeAllStream(out: OutputStream, data: u8*, len: isize): void throws Error {
  let sent: isize = 0;
  while (sent < len) {
    let n = out.write(ptrAdd(data, sent), (len - sent) as usize);
    if (n <= 0) {
      throw httpErr(ErrorKind.BrokenPipe, "tls: short write on transport stream" as u8*);
    }
    sent += n as isize;
  }
}

function readTlsRecordOrEof(inp: InputStream): ByteBuffer? throws Error {
  let hdr = allocBytes(TLS_RECORD_HEADER_SIZE as usize);
  let first = inp.read(hdr, TLS_RECORD_HEADER_SIZE as usize);
  if (first < 0) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: transport read failed" as u8*);
  }
  if (first == 0) {
    return null;
  }
  let done: isize = first as isize;
  while (done < TLS_RECORD_HEADER_SIZE) {
    let n = inp.read(ptrAdd(hdr, done), (TLS_RECORD_HEADER_SIZE - done) as usize);
    if (n <= 0) {
      throw httpErr(ErrorKind.UnexpectedEof, "tls: truncated record header" as u8*);
    }
    done += n as isize;
  }
  let recLen = readU16BE(hdr, 3) as isize;
  if (recLen > TLS_MAX_CIPHERTEXT_SIZE) {
    throw httpErr(ErrorKind.InvalidInput, "tls: record exceeds maximum length" as u8*);
  }
  let out = new ByteBuffer(TLS_RECORD_HEADER_SIZE + recLen);
  out.writeBytes(hdr, TLS_RECORD_HEADER_SIZE);
  if (recLen > 0) {
    let payload = allocBytes(recLen as usize);
    inp.readExact(payload, recLen as usize);
    out.writeBytes(payload, recLen);
  }
  return out;
}

function readTlsRecordFromStream(inp: InputStream): ByteBuffer throws Error {
  let maybeRec = readTlsRecordOrEof(inp);
  if (maybeRec == null) {
    throw httpErr(ErrorKind.UnexpectedEof, "tls: unexpected EOF during handshake" as u8*);
  }
  return maybeRec;
}

export class TlsStream implements InputStream, OutputStream {
  private readCipher: TlsRecordCipher;
  private writeCipher: TlsRecordCipher;
  private transportIn: InputStream;
  private transportOut: OutputStream;
  private readBuf: ByteBuffer;
  private readPos: isize;
  private closed: bool;

  constructor(
    readCipher: TlsRecordCipher,
    writeCipher: TlsRecordCipher,
    transportIn: InputStream,
    transportOut: OutputStream
  ) {
    this.readCipher = readCipher;
    this.writeCipher = writeCipher;
    this.transportIn = transportIn;
    this.transportOut = transportOut;
    this.readBuf = new ByteBuffer(0);
    this.readPos = 0;
    this.closed = false;
  }

  // Runs the full TLS 1.3 client handshake over `(transportIn, transportOut)` and returns
  // an encrypted `TlsStream` configured with the derived application traffic ciphers.
  static connect(
    transportIn: InputStream,
    transportOut: OutputStream,
    config: TlsConfig,
    clientPrivKey32: u8*,
    clientRandom32: u8*
  ): TlsStream throws Error {
    let hs = new TlsClientHandshake(clientPrivKey32, clientRandom32, config.serverName);
    let chRec = hs.startClientHello();
    writeAllStream(transportOut, chRec.data, chRec.len);
    transportOut.flush();

    let shRec = readTlsRecordFromStream(transportIn);
    hs.processServerHello(shRec);

    let eeRec = readTlsRecordFromStream(transportIn);
    hs.processEncryptedExtensions(eeRec);

    let sfRec = readTlsRecordFromStream(transportIn);
    hs.processServerFinished(sfRec);

    let cfRec = hs.buildClientFinished();
    writeAllStream(transportOut, cfRec.data, cfRec.len);
    transportOut.flush();

    let sAppSecret = hs.serverAppTrafficSecret();
    let cAppSecret = hs.clientAppTrafficSecret();
    let readCipher = makeCipherFromTrafficSecret(sAppSecret.data);
    let writeCipher = makeCipherFromTrafficSecret(cAppSecret.data);
    memZeroize(sAppSecret.data, sAppSecret.len);
    memZeroize(cAppSecret.data, cAppSecret.len);
    hs.zeroize();

    return new TlsStream(readCipher, writeCipher, transportIn, transportOut);
  }

  // Runs the full authenticated RFC 8446 TLS 1.3 client handshake verifying server
  // `Certificate` (Ed25519 signature, hostname, validity) and `CertificateVerify`.
  static connectAuthenticated(
    transportIn: InputStream,
    transportOut: OutputStream,
    config: TlsConfig,
    clientPrivKey32: u8*,
    clientRandom32: u8*,
    trustedIssuerPub32: u8*,
    nowUnixSec: i64
  ): TlsStream throws Error {
    let hs = new TlsClientHandshake(clientPrivKey32, clientRandom32, config.serverName);
    let chRec = hs.startClientHello();
    writeAllStream(transportOut, chRec.data, chRec.len);
    transportOut.flush();

    let shRec = readTlsRecordFromStream(transportIn);
    hs.processServerHello(shRec);

    let eeRec = readTlsRecordFromStream(transportIn);
    hs.processEncryptedExtensions(eeRec);

    let certRec = readTlsRecordFromStream(transportIn);
    hs.processCertificate(certRec, trustedIssuerPub32, config.serverName, nowUnixSec);

    let cvRec = readTlsRecordFromStream(transportIn);
    hs.processCertificateVerify(cvRec);

    let sfRec = readTlsRecordFromStream(transportIn);
    hs.processServerFinished(sfRec);

    let cfRec = hs.buildClientFinished();
    writeAllStream(transportOut, cfRec.data, cfRec.len);
    transportOut.flush();

    let sAppSecret = hs.serverAppTrafficSecret();
    let cAppSecret = hs.clientAppTrafficSecret();
    let readCipher = makeCipherFromTrafficSecret(sAppSecret.data);
    let writeCipher = makeCipherFromTrafficSecret(cAppSecret.data);
    memZeroize(sAppSecret.data, sAppSecret.len);
    memZeroize(cAppSecret.data, cAppSecret.len);
    hs.zeroize();

    return new TlsStream(readCipher, writeCipher, transportIn, transportOut);
  }

  // Runs the full authenticated RFC 8446 TLS 1.3 client handshake verifying the server's
  // certificate chain against `trustedRoots` (Ed25519 or ECDSA P-256), hostname, and validity.
  static connectWithRoots(
    transportIn: InputStream,
    transportOut: OutputStream,
    config: TlsConfig,
    clientPrivKey32: u8*,
    clientRandom32: u8*,
    trustedRoots: Vector<X509Cert>,
    nowUnixSec: i64
  ): TlsStream throws Error {
    let hs = new TlsClientHandshake(clientPrivKey32, clientRandom32, config.serverName);
    let chRec = hs.startClientHello();
    writeAllStream(transportOut, chRec.data, chRec.len);
    transportOut.flush();

    let shRec = readTlsRecordFromStream(transportIn);
    hs.processServerHello(shRec);

    let eeRec = readTlsRecordFromStream(transportIn);
    hs.processEncryptedExtensions(eeRec);

    let certRec = readTlsRecordFromStream(transportIn);
    hs.processCertificateWithRoots(certRec, trustedRoots, config.serverName, nowUnixSec);

    let cvRec = readTlsRecordFromStream(transportIn);
    hs.processCertificateVerify(cvRec);

    let sfRec = readTlsRecordFromStream(transportIn);
    hs.processServerFinished(sfRec);

    let cfRec = hs.buildClientFinished();
    writeAllStream(transportOut, cfRec.data, cfRec.len);
    transportOut.flush();

    let sAppSecret = hs.serverAppTrafficSecret();
    let cAppSecret = hs.clientAppTrafficSecret();
    let readCipher = makeCipherFromTrafficSecret(sAppSecret.data);
    let writeCipher = makeCipherFromTrafficSecret(cAppSecret.data);
    memZeroize(sAppSecret.data, sAppSecret.len);
    memZeroize(cAppSecret.data, cAppSecret.len);
    hs.zeroize();

    return new TlsStream(readCipher, writeCipher, transportIn, transportOut);
  }

  // Loads OS root CA certificates via `loadSystemCaRoots()`, generates fresh ephemeral X25519
  // and random bytes via `fillRandomBytes`, and performs an authenticated TLS 1.3 handshake.
  static connectWithSystemRoots(
    transportIn: InputStream,
    transportOut: OutputStream,
    hostname: String,
    nowUnixSec: i64
  ): TlsStream throws Error {
    let roots = loadSystemCaRoots();
    let privKey = allocBytes(32);
    let rand = allocBytes(32);
    let r1 = fillRandomBytes(privKey as usize, 32);
    let r2 = fillRandomBytes(rand as usize, 32);
    if (r1 < 0 || r2 < 0) {
      memZeroize(privKey, 32);
      memZeroize(rand, 32);
      throw httpErr(ErrorKind.Other, "tls: failed to generate ephemeral random bytes" as u8*);
    }
    try {
      let stream = TlsStream.connectWithRoots(
        transportIn,
        transportOut,
        TlsConfig.defaults(hostname),
        privKey,
        rand,
        roots,
        nowUnixSec
      );
      memZeroize(privKey, 32);
      memZeroize(rand, 32);
      return stream;
    } catch (e) {
      memZeroize(privKey, 32);
      memZeroize(rand, 32);
      throw e;
    }
  }

  // Runs the full TLS 1.3 server handshake including `Certificate` and `CertificateVerify`.
  static acceptWithCert(
    transportIn: InputStream,
    transportOut: OutputStream,
    serverPrivKey32: u8*,
    serverRandom32: u8*,
    certDer: u8*,
    certLen: isize,
    ed25519Seed32: u8*
  ): TlsStream throws Error {
    let hs = new TlsServerHandshake(serverPrivKey32, serverRandom32);
    let chRec = readTlsRecordFromStream(transportIn);
    hs.processClientHello(chRec);

    let shRec = hs.buildServerHello();
    writeAllStream(transportOut, shRec.data, shRec.len);

    let eeRec = hs.buildEncryptedExtensions();
    writeAllStream(transportOut, eeRec.data, eeRec.len);

    let certRec = hs.buildCertificate(certDer, certLen);
    writeAllStream(transportOut, certRec.data, certRec.len);

    let cvRec = hs.buildCertificateVerify(ed25519Seed32);
    writeAllStream(transportOut, cvRec.data, cvRec.len);

    let sfRec = hs.buildServerFinished();
    writeAllStream(transportOut, sfRec.data, sfRec.len);
    transportOut.flush();

    let cfRec = readTlsRecordFromStream(transportIn);
    hs.processClientFinished(cfRec);

    let cAppSecret = hs.clientAppTrafficSecret();
    let sAppSecret = hs.serverAppTrafficSecret();
    let readCipher = makeCipherFromTrafficSecret(cAppSecret.data);
    let writeCipher = makeCipherFromTrafficSecret(sAppSecret.data);
    memZeroize(cAppSecret.data, cAppSecret.len);
    memZeroize(sAppSecret.data, sAppSecret.len);
    hs.zeroize();

    return new TlsStream(readCipher, writeCipher, transportIn, transportOut);
  }

  // Runs the full TLS 1.3 server handshake over `(transportIn, transportOut)` and returns
  // an encrypted `TlsStream` configured with the derived application traffic ciphers.
  static accept(
    transportIn: InputStream,
    transportOut: OutputStream,
    serverPrivKey32: u8*,
    serverRandom32: u8*
  ): TlsStream throws Error {
    let hs = new TlsServerHandshake(serverPrivKey32, serverRandom32);
    let chRec = readTlsRecordFromStream(transportIn);
    hs.processClientHello(chRec);

    let shRec = hs.buildServerHello();
    writeAllStream(transportOut, shRec.data, shRec.len);

    let eeRec = hs.buildEncryptedExtensions();
    writeAllStream(transportOut, eeRec.data, eeRec.len);

    let sfRec = hs.buildServerFinished();
    writeAllStream(transportOut, sfRec.data, sfRec.len);
    transportOut.flush();

    let cfRec = readTlsRecordFromStream(transportIn);
    hs.processClientFinished(cfRec);

    let cAppSecret = hs.clientAppTrafficSecret();
    let sAppSecret = hs.serverAppTrafficSecret();
    let readCipher = makeCipherFromTrafficSecret(cAppSecret.data);
    let writeCipher = makeCipherFromTrafficSecret(sAppSecret.data);
    memZeroize(cAppSecret.data, cAppSecret.len);
    memZeroize(sAppSecret.data, sAppSecret.len);
    hs.zeroize();

    return new TlsStream(readCipher, writeCipher, transportIn, transportOut);
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    if (this.closed || len == 0) {
      return 0;
    }
    while (this.readPos >= this.readBuf.len) {
      let maybeRec = readTlsRecordOrEof(this.transportIn);
      if (maybeRec == null) {
        return 0;
      }
      let plain = this.readCipher.openRecord(maybeRec.data, maybeRec.len);
      if (plain.contentType == (TlsContentType.Alert as i32)) {
        if (plain.payload.len >= 2 && byteAt(plain.payload.data, 1) == 0u8) {
          this.closed = true;
          return 0;
        }
        throw httpErr(ErrorKind.InvalidInput, "tls: received fatal alert" as u8*);
      }
      if (plain.contentType != (TlsContentType.ApplicationData as i32)) {
        throw httpErr(ErrorKind.InvalidInput, "tls: unexpected record content type" as u8*);
      }
      this.readBuf = plain.payload;
      this.readPos = 0;
    }
    let avail = this.readBuf.len - this.readPos;
    let take = len as isize;
    if (take > avail) {
      take = avail;
    }
    copyBytes(buffer as usize, (this.readBuf.data as usize) + (this.readPos as usize), take as usize);
    this.readPos += take;
    return take as i32;
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (this.closed) {
      throw httpErr(ErrorKind.BrokenPipe, "tls: stream is closed" as u8*);
    }
    if (len == 0) {
      return 0;
    }
    let total = len as isize;
    let sent: isize = 0;
    while (sent < total) {
      let chunk = total - sent;
      if (chunk > TLS_MAX_PLAINTEXT_SIZE) {
        chunk = TLS_MAX_PLAINTEXT_SIZE;
      }
      let ptr = ptrAdd(data, sent);
      let ct = this.writeCipher.sealRecord(TlsContentType.ApplicationData, ptr, chunk);
      writeAllStream(this.transportOut, ct.data, ct.len);
      sent += chunk;
    }
    return sent as i32;
  }

  flush(): void throws Error {
    this.transportOut.flush();
  }

  close(): void throws Error {
    if (this.closed) {
      return;
    }
    this.closed = true;
    let alert = allocBytes(2);
    unsafe {
      alert[0] = 1u8; // AlertLevel.warning
      alert[1] = 0u8; // AlertDescription.close_notify
    }
    let ct = this.writeCipher.sealRecord(TlsContentType.Alert, alert, 2) catch (_e) {
      this.readCipher.zeroize();
      this.writeCipher.zeroize();
      return;
    };
    writeAllStream(this.transportOut, ct.data, ct.len) catch (_e) {};
    this.transportOut.flush() catch (_e) {};
    this.readCipher.zeroize();
    this.writeCipher.zeroize();
  }
}
