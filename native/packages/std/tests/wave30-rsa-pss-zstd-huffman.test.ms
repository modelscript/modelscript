// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 30 regression tests:
// - Pure-MS RSA-1024 PKCS#1 v1.5 SHA-256 & RSA-PSS SHA-256 (RFC 8017) with real OpenSSL vectors
// - X.509 RSA-SHA256 self-signed certificate verification & chain validation
// - TLS 1.3 CertificateVerify RSA-PSS-RSAE-SHA256 (0x0804) verification & tamper rejection
// - Zstd Huffman-compressed literals encoder (1-stream <1 KiB & 4-stream >2 KiB) round-trip & ratio
import { Vector } from "@modelscript/std/coll/vector";
import { ZstdDecoder, zstdCompress, zstdDecompress } from "@modelscript/std/compress";
import { Error } from "@modelscript/std/core/error";
import {
  X509Cert,
  parseRsaPublicKeyDer,
  parseX509Pem,
  rsaVerifyPkcs1v15Sha256,
  rsaVerifyPssSha256,
  sha256,
  verifyX509Chain,
  verifyX509RsaSha256,
  verifyX509Signature,
} from "@modelscript/std/crypto";
import { base64Decode } from "@modelscript/std/encoding";
import {
  TLS_HS_CERTIFICATE_VERIFY,
  TLS_SIG_RSA_PSS_RSAE_SHA256,
  verifyTlsCertificateVerifyRsaPssSha256,
} from "@modelscript/std/http";
import { InputStream } from "@modelscript/std/io/stream";
import { arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function rsaCertPem(): String {
  let p = new ByteBuffer(800);
  p.writeString("-----BEGIN CERTIFICATE-----\n" as u8*);
  p.writeString("MIICGDCCAYGgAwIBAgIUSUIKFLv3EThm9+cktwLgrw2bwNQwDQYJKoZIhvcNAQEL\n" as u8*);
  p.writeString("BQAwHjEcMBoGA1UEAwwTcnNhLm1vZGVsc2NyaXB0Lm9yZzAeFw0yNjEyMjkxOTIy\n" as u8*);
  p.writeString("NTNaFw0yNzEyMjkxOTIyNTNaMB4xHDAaBgNVBAMME3JzYS5tb2RlbHNjcmlwdC5v\n" as u8*);
  p.writeString("cmcwgZ8wDQYJKoZIhvcNAQEBBQADgY0AMIGJAoGBAMf7paEo1AXZ6nvacXlKyhcc\n" as u8*);
  p.writeString("uUUWBEzWIOaVCiTWpdz2S5onEGuy5cOtB0p+9e5rev9VAXzcbclgfPeH5PSpbr6q\n" as u8*);
  p.writeString("JWccLQfpb8wXrJLZlUCfaTNfIYwAcmPq2ZTkX9n91te+GEZ27sdghb6iRGt0MOk6\n" as u8*);
  p.writeString("I4WJUlNZb+QoezPDQZHlAgMBAAGjUzBRMB0GA1UdDgQWBBR6odmnTf3vMmPSn3Ls\n" as u8*);
  p.writeString("MXU9ROB1RDAfBgNVHSMEGDAWgBR6odmnTf3vMmPSn3LsMXU9ROB1RDAPBgNVHRMB\n" as u8*);
  p.writeString("Af8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4GBAH+EOqp5Owb5Oh/Jo/Z1NfoH3xe9\n" as u8*);
  p.writeString("G8d+5M1oN/MiuHpPzQGEnyHOpuQqEQ7q8GhJyQKNeXfao/ARpRSBY279HrYxgYEG\n" as u8*);
  p.writeString("UeWue5O4p8xIlNlvNGAwKrD76ownURejz0MxClzBJFuP2MpLN4czXWaaX9/6DmWJ\n" as u8*);
  p.writeString("0Rx5uMHOgWRUCh4c\n" as u8*);
  p.writeString("-----END CERTIFICATE-----\n" as u8*);
  return p.toView();
}

function rsaPubDerB64(): String {
  return "MIGJAoGBAMf7paEo1AXZ6nvacXlKyhccuUUWBEzWIOaVCiTWpdz2S5onEGuy5cOtB0p+9e5rev9VAXzcbclgfPeH5PSpbr6qJWccLQfpb8wXrJLZlUCfaTNfIYwAcmPq2ZTkX9n91te+GEZ27sdghb6iRGt0MOk6I4WJUlNZb+QoezPDQZHlAgMBAAE=";
}

function sigV15B64(): String {
  return "Q3aLzBDvZAyJjdvV9b709JGgjPhesQ3L6yNYTTCodE7qJcPJ6bLXyNF3o0Fk5VPdPyVYH7ICyg5hO+eS+8Ey2G2lg63KX9FVqR/zjqXRgT3hZv1t7bHdNarEFzL8fWeZzgZtvIDcnGlUysEwdUWxgvmR5RPreDeyG+yEvBta3Ic=";
}

function sigPssB64(): String {
  return "iitKQMSLUDSsajxDoHxISYxgOgoLkqwvmfGw9euo66nGiSwhl6MIHxQAfa9S1l4N/j1LcDmreK/k7ifAcFKMQ78QQ26TEUS+6/eZKGyMtO6bZlTRiERxUBBwB63NJThQ9mdsHXyVHkCqxSS3vjI/kr4c5QriufFOtTZ8fIbOCQU=";
}

function sigCvB64(): String {
  return "dNKCUjEUqGhe2xWnRsQmwAvc5mrhqSYC4uMsKLHgoR3rQ6snVhg6Tm1WqcTTtCNY71FlsJJTo0QfxqN8qiOaSnxUWBlAo17/7dwF+cqIwhtyxIVO0yMz9kEPo3WeSZL3PX6RIbDY9FY2gMP/77yjWzZKWRCCTCzy29tSAgmhBaA=";
}

function writeU24BE(buf: ByteBuffer, v: isize): void {
  buf.writeByte(((v >> 16) & 0xFF) as i32);
  buf.writeByte(((v >> 8) & 0xFF) as i32);
  buf.writeByte((v & 0xFF) as i32);
}

function writeU16BE(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 8) & 0xFF);
  buf.writeByte(v & 0xFF);
}

export function test_rsa_pkcs1v15_and_pss_sha256(): i32 {
  arenaInit(16);
  try {
    let pubDer = base64Decode(rsaPubDerB64());
    let pk = parseRsaPublicKeyDer(pubDer.data, pubDer.len);
    if (assertTrue(pk.ok) != 0) return 1;
    if (assertEqual(pk.n.len, 128 as isize) != 0) return 2;

    let msg: String = "modelscript-wave30-rsa-test-message";
    let digest = new ByteBuffer(32);
    digest.len = 32;
    let badMsg: String = "modelscript-wave30-rsa-tampered-msg";
    let badDigest = new ByteBuffer(32);
    badDigest.len = 32;
    unsafe {
      sha256(msg.data, msg.len, digest.data);
      sha256(badMsg.data, badMsg.len, badDigest.data);
    }

    // 1. RSASSA-PKCS1-v1_5 SHA-256 verify + tamper checks.
    let sigV15 = base64Decode(sigV15B64());
    if (assertTrue(rsaVerifyPkcs1v15Sha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, sigV15.data, sigV15.len)) != 0) return 3;
    if (assertFalse(rsaVerifyPkcs1v15Sha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, badDigest.data, sigV15.data, sigV15.len)) != 0) return 4;
    let badV15 = new ByteBuffer(sigV15.len);
    badV15.writeBytes(sigV15.data, sigV15.len);
    unsafe { badV15.data[badV15.len - 1] = badV15.data[badV15.len - 1] ^ 1u8; }
    if (assertFalse(rsaVerifyPkcs1v15Sha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, badV15.data, badV15.len)) != 0) return 5;

    // 2. RSASSA-PSS SHA-256 (saltLen=32 & auto=-1) verify + tamper checks.
    let sigPss = base64Decode(sigPssB64());
    if (assertTrue(rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, sigPss.data, sigPss.len, 32)) != 0) return 6;
    if (assertTrue(rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, sigPss.data, sigPss.len, -1)) != 0) return 7;
    if (assertFalse(rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, badDigest.data, sigPss.data, sigPss.len, 32)) != 0) return 8;
    if (assertFalse(rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, sigPss.data, sigPss.len, 16)) != 0) return 9;

    // 3. TLS 1.3 CertificateVerify RSA-PSS-RSAE-SHA256 (0x0804).
    let th = new ByteBuffer(32);
    th.len = 32;
    let badTh = new ByteBuffer(32);
    badTh.len = 32;
    unsafe {
      sha256("wave30-transcript".data, 17, th.data);
      sha256("wave30-bad-transc".data, 17, badTh.data);
    }
    let sigCv = base64Decode(sigCvB64());
    let cvMsg = new ByteBuffer(8 + sigCv.len);
    cvMsg.writeByte(TLS_HS_CERTIFICATE_VERIFY);
    writeU24BE(cvMsg, 4 + sigCv.len);
    writeU16BE(cvMsg, TLS_SIG_RSA_PSS_RSAE_SHA256);
    writeU16BE(cvMsg, sigCv.len as i32);
    cvMsg.writeBytes(sigCv.data, sigCv.len);

    if (assertTrue(verifyTlsCertificateVerifyRsaPssSha256(cvMsg.data, cvMsg.len, pubDer.data, pubDer.len, th.data)) != 0) return 10;
    if (assertFalse(verifyTlsCertificateVerifyRsaPssSha256(cvMsg.data, cvMsg.len, pubDer.data, pubDer.len, badTh.data)) != 0) return 11;

    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_x509_rsa_sha256_verification(): i32 {
  arenaInit(16);
  try {
    let cert = parseX509Pem(rsaCertPem());
    if (assertTrue(verifyX509RsaSha256(cert, cert.publicKey.data, cert.publicKey.len)) != 0) return 1;
    if (assertTrue(verifyX509Signature(cert, cert)) != 0) return 2;

    let chain = new Vector<X509Cert>(1);
    chain.push(cert);
    if (assertTrue(verifyX509Chain(chain, cert)) != 0) return 3;

    // Flip 1 byte in signature -> must fail.
    unsafe {
      cert.signatureBytes.data[0] = cert.signatureBytes.data[0] ^ 0xFFu8;
    }
    if (assertFalse(verifyX509RsaSha256(cert, cert.publicKey.data, cert.publicKey.len)) != 0) return 4;
    return 0;
  } catch (_e) {
    return 99;
  }
}

class BufIn implements InputStream {
  buf: ByteBuffer;
  pos: isize;

  constructor(buf: ByteBuffer) {
    this.buf = buf;
    this.pos = 0;
  }

  read(out: u8*, len: usize): i32 throws Error {
    let rem = this.buf.len - this.pos;
    if (rem <= 0 || len == 0) return 0;
    let take = rem;
    if ((len as isize) < take) take = len as isize;
    unsafe {
      copyBytes(out as usize, (this.buf.data as usize) + (this.pos as usize), take as usize);
    }
    this.pos += take;
    return take as i32;
  }
}

function buildSkewedAsciiPayload(targetLen: isize): ByteBuffer {
  let out = new ByteBuffer(targetLen);
  let pattern: String = "aaaaaaaaeeeeeeeiiiiioooouuunnnsssttt{\"key\":\"value\",\"ok\":true}\n";
  let pLen = pattern.len;
  let i: isize = 0;
  while (out.len < targetLen) {
    let b: u8 = 0u8;
    unsafe { b = pattern.data[i % pLen]; }
    out.writeByte(b as i32);
    // Mix in deterministic non-repeating bytes every 13 chars so LZ77 leaves skewed literals behind.
    if ((i % 13) == 0) {
      let extra = 97 + ((i / 13) % 5) as i32;
      out.writeByte(extra);
    }
    i += 1;
  }
  out.len = targetLen;
  return out;
}

export function test_zstd_huffman_literals_roundtrip_and_ratio(): i32 {
  arenaInit(32);
  try {
    // 1. 1-stream Huffman literals (<1024 literals).
    let pSmall = buildSkewedAsciiPayload(800);
    let cSmall = zstdCompress(pSmall.data, pSmall.len);
    if (cSmall.len >= pSmall.len) return 1;
    let dSmall = zstdDecompress(cSmall.data, cSmall.len);
    if (dSmall.len != pSmall.len) return 2;
    if (!dSmall.toView().equals(pSmall.toView())) return 3;

    // 2. 4-stream Huffman literals (>2048 bytes).
    let pLarge = buildSkewedAsciiPayload(6000);
    let cLarge = zstdCompress(pLarge.data, pLarge.len);
    if (cLarge.len >= pLarge.len) return 4;
    // Header: magic(4) + FHD(1) + FCS(2 for 256..65791) + blockHdr(3) = 10.
    // Check block type == 2 (Compressed) and literals block type == 2 (Huffman compressed).
    unsafe {
      let bh = (cLarge.data[7] as u32) | ((cLarge.data[8] as u32) << (8 as u32)) | ((cLarge.data[9] as u32) << (16 as u32));
      let blockType = (bh >> (1 as u32)) & (3 as u32);
      if (blockType != (2 as u32)) return 5;
      let litType = (cLarge.data[10] as u32) & (3 as u32);
      if (litType != (2 as u32)) return 6;
    }

    let dLarge = zstdDecompress(cLarge.data, cLarge.len);
    if (dLarge.len != pLarge.len) return 7;
    if (!dLarge.toView().equals(pLarge.toView())) return 8;

    // Also verify pull-streaming ZstdDecoder decodes Huffman literals cleanly.
    let sDec = new ZstdDecoder(new BufIn(cLarge));
    let dStream = sDec.readAll();
    if (dStream.len != pLarge.len) return 9;
    if (!dStream.toView().equals(pLarge.toView())) return 10;

    return 0;
  } catch (_e) {
    return 99;
  }
}
