// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 tests: `@modelscript/std/crypto` (AES-128/256, AES-256-GCM, BLAKE3, X25519, PEM)
// and `@modelscript/std/compress` (streaming Deflate/Inflate/Gzip encoders & decoders, ZIP archives).
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesEqual, fillBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { BufferOutputStream, SliceInputStream } from "@modelscript/std/io/memory";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  Aes256Gcm,
  Blake3,
  aes256GcmOpen,
  aes256GcmSeal,
  aesDecryptBlock,
  aesEncryptBlock,
  blake3,
  blake3Hex,
  constantTimeEqual,
  encodePem,
  parsePem,
  x25519,
  x25519Base,
} from "@modelscript/std/crypto";
import {
  DeflateEncoder,
  GzipDecoder,
  GzipEncoder,
  InflateDecoder,
  ZipReader,
  ZipWriter,
} from "@modelscript/std/compress";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function hexNibble(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c - 48u8) as i32;
  if (c >= 97u8 && c <= 102u8) return (c - 87u8) as i32;
  if (c >= 65u8 && c <= 70u8) return (c - 55u8) as i32;
  return -1;
}

function decodeHex(hex: u8*): u8* {
  let n: isize = 0;
  unsafe { while (hex[n] != 0u8) n += 1; }
  let byteLen = n / 2;
  unsafe {
    let out = alloc((byteLen if byteLen > 0 else 1) as usize) as u8*;
    for (let i: isize = 0; i < byteLen; i += 1) {
      out[i] = ((hexNibble(hex[i * 2]) << 4) | hexNibble(hex[i * 2 + 1])) as u8;
    }
    return out;
  }
}

function cstrLen(s: u8*): isize {
  let n: isize = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

function eqHex(actual: u8*, len: isize, expectedHex: u8*): bool {
  return constantTimeEqual(actual, decodeHex(expectedHex), len);
}

// ---------- Crypto: FIPS 197 AES-128 & AES-256 block cipher ----------

export function test_aes_128_256_block_fips197(): i32 {
  arenaInit(16);
  let pt = decodeHex("00112233445566778899aabbccddeeff" as u8*);
  let k128 = decodeHex("000102030405060708090a0b0c0d0e0f" as u8*);
  let k256 = decodeHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" as u8*);
  unsafe {
    let ct = alloc(16) as u8*;
    let rt = alloc(16) as u8*;

    // AES-128 FIPS 197 Appendix B / C.1
    aesEncryptBlock(k128, 16, pt, ct);
    if (!eqHex(ct, 16, "69c4e0d86a7b0430d8cdb78070b4c55a" as u8*)) return 1;
    aesDecryptBlock(k128, 16, ct, rt);
    if (!constantTimeEqual(rt, pt, 16)) return 2;

    // AES-256 FIPS 197 Appendix C.3
    aesEncryptBlock(k256, 32, pt, ct);
    if (!eqHex(ct, 16, "8ea2b7ca516745bfeafc49904b496089" as u8*)) return 3;
    aesDecryptBlock(k256, 32, ct, rt);
    if (!constantTimeEqual(rt, pt, 16)) return 4;
  }

  // In-place encrypt/decrypt
  unsafe {
    let inplace = alloc(16) as u8*;
    for (let i: isize = 0; i < 16; i += 1) inplace[i] = pt[i];
    aesEncryptBlock(k256, 32, inplace, inplace);
    if (!eqHex(inplace, 16, "8ea2b7ca516745bfeafc49904b496089" as u8*)) return 5;
    aesDecryptBlock(k256, 32, inplace, inplace);
    if (!constantTimeEqual(inplace, pt, 16)) return 6;
  }

  return 0;
}

// ---------- Crypto: NIST SP 800-38D AES-256-GCM AEAD ----------

export function test_aes_256_gcm_nist_vectors(): i32 {
  arenaInit(16);

  // Test Case 13: K=0, IV=0, PT=empty, AAD=empty
  unsafe {
    let k0 = alloc(32) as u8*;
    let iv0 = alloc(12) as u8*;
    let tag = alloc(16) as u8*;
    zeroBytes(k0 as usize, 32);
    zeroBytes(iv0 as usize, 12);
    aes256GcmSeal(k0, iv0, 0 as u8*, 0, 0 as u8*, 0, 0 as u8*, tag);
    if (!eqHex(tag, 16, "530f8afbc74536b9a963b4f1c4cb738b" as u8*)) return 1;
    if (!aes256GcmOpen(k0, iv0, 0 as u8*, 0, 0 as u8*, 0, tag, 0 as u8*)) return 2;

    // Test Case 14: K=0, IV=0, PT=16 zero bytes, AAD=empty
    let pt14 = alloc(16) as u8*;
    let ct14 = alloc(16) as u8*;
    let out14 = alloc(16) as u8*;
    zeroBytes(pt14 as usize, 16);
    aes256GcmSeal(k0, iv0, 0 as u8*, 0, pt14, 16, ct14, tag);
    if (!eqHex(ct14, 16, "cea7403d4d606b6e074ec5d3baf39d18" as u8*)) return 3;
    if (!eqHex(tag, 16, "d0d1c8a799996bf0265b98b5d48ab919" as u8*)) return 4;
    if (!aes256GcmOpen(k0, iv0, 0 as u8*, 0, ct14, 16, tag, out14)) return 5;
    if (!constantTimeEqual(out14, pt14, 16)) return 6;

    // Test Case 15: 64-byte PT, no AAD
    let k15 = decodeHex("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308" as u8*);
    let iv15 = decodeHex("cafebabefacedbaddecaf888" as u8*);
    let pt15 = decodeHex("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255" as u8*);
    let ct15 = alloc(64) as u8*;
    let out15 = alloc(64) as u8*;
    let gcm = new Aes256Gcm(k15);
    gcm.seal(iv15, 0 as u8*, 0, pt15, 64, ct15, tag);
    if (!eqHex(ct15, 64, "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad" as u8*)) return 7;
    if (!eqHex(tag, 16, "b094dac5d93471bdec1a502270e3cc6c" as u8*)) return 8;
    if (!gcm.open(iv15, 0 as u8*, 0, ct15, 64, tag, out15)) return 9;
    if (!constantTimeEqual(out15, pt15, 64)) return 10;

    // Test Case 16: 60-byte PT, 20-byte AAD
    let aad16 = decodeHex("feedfacedeadbeeffeedfacedeadbeefabaddad2" as u8*);
    let ct16 = alloc(60) as u8*;
    let out16 = alloc(60) as u8*;
    gcm.seal(iv15, aad16, 20, pt15, 60, ct16, tag);
    if (!eqHex(ct16, 60, "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662" as u8*)) return 11;
    if (!eqHex(tag, 16, "76fc6ece0f4e1768cddf8853bb2d551b" as u8*)) return 12;
    if (!gcm.open(iv15, aad16, 20, ct16, 60, tag, out16)) return 13;
    if (!constantTimeEqual(out16, pt15, 60)) return 14;

    // Tamper tag -> must fail and NOT overwrite plaintextOut
    let sentinel = alloc(60) as u8*;
    fillBytes(sentinel as usize, 0xa5u8, 60);
    tag[0] = tag[0] ^ 1u8;
    if (gcm.open(iv15, aad16, 20, ct16, 60, tag, sentinel)) return 15;
    if (sentinel[0] != 0xa5u8 || sentinel[59] != 0xa5u8) return 16;
    tag[0] = tag[0] ^ 1u8;

    // Tamper AAD -> must fail
    aad16[19] = aad16[19] ^ 1u8;
    if (gcm.open(iv15, aad16, 20, ct16, 60, tag, sentinel)) return 17;
    aad16[19] = aad16[19] ^ 1u8;

    // Tamper ciphertext -> must fail
    ct16[10] = ct16[10] ^ 0x80u8;
    if (gcm.open(iv15, aad16, 20, ct16, 60, tag, sentinel)) return 18;
    ct16[10] = ct16[10] ^ 0x80u8;

    // zeroize() disables further open calls
    gcm.zeroize();
    if (gcm.open(iv15, aad16, 20, ct16, 60, tag, out16)) return 19;
  }

  return 0;
}

// ---------- Crypto: BLAKE3 ----------

export function test_blake3_official_vectors(): i32 {
  arenaInit(16);

  // Empty string ""
  if (!blake3Hex(sv("" as u8*)).equals(sv("af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262" as u8*))) {
    return 1;
  }

  // "abc"
  if (!blake3Hex(sv("abc" as u8*)).equals(sv("6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85" as u8*))) {
    return 2;
  }

  // Official input pattern: byte[i] = i % 251
  unsafe {
    let buf = alloc(3073) as u8*;
    for (let i: isize = 0; i < 3073; i += 1) {
      buf[i] = (i % 251) as u8;
    }
    let digest = alloc(32) as u8*;

    // 1024 bytes (exact single chunk)
    blake3(buf, 1024, digest);
    if (!eqHex(digest, 32, "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7" as u8*)) return 3;

    // 1025 bytes (2 chunks, first parent merge)
    blake3(buf, 1025, digest);
    if (!eqHex(digest, 32, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444" as u8*)) return 4;

    // 3073 bytes (4 chunks: 3 full + 1 byte, deeper Merkle tree)
    blake3(buf, 3073, digest);
    if (!eqHex(digest, 32, "7124b49501012f81cc7f11ca069ec9226cecb8a2c850cfe644e327d22d3e1cd3" as u8*)) return 5;

    // Incremental streaming with awkward chunk boundaries + idempotent finish + reset
    let h = new Blake3();
    h.update(buf, 17);
    h.update((buf as usize + 17) as u8*, 1024);
    h.update((buf as usize + 1041) as u8*, 500);
    h.update((buf as usize + 1541) as u8*, 3073 - 1541);
    let d2 = alloc(32) as u8*;
    let d3 = alloc(32) as u8*;
    h.finish(d2);
    if (!constantTimeEqual(digest, d2, 32)) return 6;
    h.finish(d3);
    if (!constantTimeEqual(digest, d3, 32)) return 7;

    h.reset();
    h.updateView(sv("abc" as u8*));
    h.finish(d2);
    if (!eqHex(d2, 32, "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85" as u8*)) return 8;
  }

  return 0;
}

// ---------- Crypto: RFC 7748 §6.1 X25519 ----------

export function test_x25519_rfc7748(): i32 {
  arenaInit(16);

  let aliceSk = decodeHex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a" as u8*);
  let bobSk = decodeHex("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb" as u8*);
  unsafe {
    let alicePk = alloc(32) as u8*;
    let bobPk = alloc(32) as u8*;
    let sharedAB = alloc(32) as u8*;
    let sharedBA = alloc(32) as u8*;

    x25519Base(aliceSk, alicePk);
    if (!eqHex(alicePk, 32, "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a" as u8*)) return 1;

    x25519Base(bobSk, bobPk);
    if (!eqHex(bobPk, 32, "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f" as u8*)) return 2;

    x25519(aliceSk, bobPk, sharedAB);
    if (!eqHex(sharedAB, 32, "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742" as u8*)) return 3;

    x25519(bobSk, alicePk, sharedBA);
    if (!constantTimeEqual(sharedAB, sharedBA, 32)) return 4;
  }

  return 0;
}

// ---------- Crypto: RFC 7468 PEM encoder/decoder ----------

export function test_pem_encode_decode(): i32 {
  arenaInit(16);

  // Single block > 48 bytes so base64 wraps across multiple 64-char lines
  unsafe {
    let payload = alloc(95) as u8*;
    for (let i: isize = 0; i < 95; i += 1) {
      payload[i] = ((i * 13 + 7) & 255) as u8;
    }
    let lbl = sv("PUBLIC KEY" as u8*);
    let pem = encodePem(lbl, payload, 95);

    let blocks = parsePem(pem) catch (e) { let _e = e; return 1; };
    if (blocks.len != 1) return 2;
    let b0 = blocks.get(0);
    if (!b0.label.equals(lbl)) return 3;
    if (b0.data.len != 95 || !bytesEqual(b0.data.data as usize, payload as usize, 95)) return 4;

    // Empty block roundtrip
    let emptyPem = encodePem(sv("EMPTY" as u8*), 0 as u8*, 0);
    let emptyBlocks = parsePem(emptyPem) catch (e) { let _e = e; return 5; };
    if (emptyBlocks.len != 1 || emptyBlocks.get(0).data.len != 0) return 6;

    // Multiple blocks with surrounding noise and CRLF
    let multi = new ByteBuffer(256);
    multi.writeString("Some comment header\r\n" as u8*);
    multi.writeString("-----BEGIN CERTIFICATE-----\r\n" as u8*);
    multi.writeString("SGVsbG8s\r\n" as u8*);
    multi.writeString("IFBFTSE=\r\n" as u8*);
    multi.writeString("-----END CERTIFICATE-----\r\n\r\n" as u8*);
    multi.writeView(pem);
    let mb = parsePem(multi.toView()) catch (e) { let _e = e; return 7; };
    if (mb.len != 2) return 8;
    if (!mb.get(0).label.equals(sv("CERTIFICATE" as u8*))) return 9;
    if (!mb.get(0).toView().equals(sv("Hello, PEM!" as u8*))) return 10;
    if (!mb.get(1).label.equals(lbl) || mb.get(1).data.len != 95) return 11;
  }

  // Mismatched END label must fail
  let badMismatch = false;
  let _bm = parsePem(sv("-----BEGIN FOO-----\nAQID\n-----END BAR-----\n" as u8*)) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) badMismatch = true;
  };
  if (!badMismatch) return 12;

  // Unterminated block must fail
  let badUnterm = false;
  let _bu = parsePem(sv("-----BEGIN FOO-----\nAQID\n" as u8*)) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) badUnterm = true;
  };
  if (!badUnterm) return 13;

  // Empty BEGIN label must fail
  let badEmptyLbl = false;
  let _be = parsePem(sv("-----BEGIN -----\n-----END -----\n" as u8*)) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) badEmptyLbl = true;
  };
  if (!badEmptyLbl) return 14;

  return 0;
}

// ---------- Compress: streaming Deflate / Inflate / Gzip ----------

export function test_compress_streams(): i32 {
  arenaInit(16);

  let payload = new ByteBuffer(2048);
  for (let i: i32 = 0; i < 64; i += 1) {
    payload.writeString("streaming compression test line!\n" as u8*);
  }
  let raw = payload.toView();

  // DeflateEncoder -> InflateDecoder (chunked write & chunked read)
  let defOutBuf = new ByteBuffer(512);
  let defOut = new BufferOutputStream(defOutBuf);
  let dEnc = new DeflateEncoder(defOut);
  dEnc.write(raw.data, 100) catch (e) { let _e = e; return 1; };
  unsafe {
    dEnc.write((raw.data as usize + 100) as u8*, (raw.len - 100) as usize) catch (e) { let _e = e; return 2; };
  }
  dEnc.finish() catch (e) { let _e = e; return 3; };
  // Idempotent finish()
  dEnc.finish() catch (e) { let _e = e; return 4; };
  // Writing after finish() must fail
  let writeAfterFinish = false;
  let _waf = dEnc.write(raw.data, 1) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) writeAfterFinish = true;
  };
  if (!writeAfterFinish) return 5;

  let defIn = new SliceInputStream(defOutBuf.toView());
  let dDec = new InflateDecoder(defIn);
  let collected = new ByteBuffer(raw.len);
  unsafe {
    let chunk = alloc(64) as u8*;
    while (true) {
      let n = dDec.read(chunk, 64) catch (e) { let _e = e; return 6; };
      if (n <= 0) break;
      collected.writeBytes(chunk, n as isize);
  }
  }
  if (!collected.toView().equals(raw)) return 7;

  // InflateDecoder output limit
  let defInLim = new SliceInputStream(defOutBuf.toView());
  let dDecLim = new InflateDecoder(defInLim, 100);
  let capped = false;
  let _dc = dDecLim.readAll() catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) capped = true;
  };
  if (!capped) return 8;

  // GzipEncoder -> GzipDecoder
  let gzOutBuf = new ByteBuffer(512);
  let gzOut = new BufferOutputStream(gzOutBuf);
  let gEnc = new GzipEncoder(gzOut);
  gEnc.write(raw.data, raw.len as usize) catch (e) { let _e = e; return 9; };
  gEnc.finish() catch (e) { let _e = e; return 10; };

  let gzIn = new SliceInputStream(gzOutBuf.toView());
  let gDec = new GzipDecoder(gzIn);
  let gzDecoded = gDec.readAll() catch (e) { let _e = e; return 11; };
  if (!gzDecoded.toView().equals(raw)) return 12;

  // GzipDecoder output limit
  let gzInLim = new SliceInputStream(gzOutBuf.toView());
  let gDecLim = new GzipDecoder(gzInLim, 128);
  let gzCapped = false;
  let _gc = gDecLim.readAll() catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) gzCapped = true;
  };
  if (!gzCapped) return 13;

  return 0;
}

// ---------- Compress: ZIP archive writer & reader + Python zipfile interop ----------

export function test_zip_roundtrip_and_interop(): i32 {
  arenaInit(16);

  // 1. Writer roundtrip with Store, Deflate, Auto, and Empty entries
  let zw = new ZipWriter();
  let hello = sv("Hello stored ZIP entry!" as u8*);
  zw.addStored(sv("stored.txt" as u8*), hello.data, hello.len);

  let repBuf = new ByteBuffer(1024);
  for (let i: i32 = 0; i < 64; i += 1) {
    repBuf.writeString("ZIP_DEFLATE_DATA" as u8*);
  }
  let rep = repBuf.toView();
  zw.addDeflated(sv("deflated.txt" as u8*), rep.data, rep.len);
  zw.addFile(sv("auto.txt" as u8*), rep.data, rep.len);
  zw.addFile(sv("empty.txt" as u8*), 0 as u8*, 0);

  let archive = zw.finish();
  let archive2 = zw.finish();
  if (archive2.len != archive.len) return 1;

  let zr = ZipReader.open(archive.data, archive.len) catch (e) { let _e = e; return 2; };
  let cnt = zr.count() catch (e) { let _e = e; return 3; };
  if (cnt != 4) return 4;

  let entries = zr.entries() catch (e) { let _e = e; return 5; };
  if (entries.get(0).method != 0) return 6;
  if (entries.get(1).method != 8) return 7;
  if (entries.get(2).method != 8 || entries.get(2).compressedSize >= entries.get(2).uncompressedSize) return 8;
  if (entries.get(3).method != 0 || entries.get(3).uncompressedSize != 0) return 9;

  let sOut = zr.extract(sv("stored.txt" as u8*)) catch (e) { let _e = e; return 10; };
  if (!sOut.toView().equals(hello)) return 11;

  let dOut = zr.extract(sv("deflated.txt" as u8*)) catch (e) { let _e = e; return 12; };
  if (!dOut.toView().equals(rep)) return 13;

  let aOut = zr.extract(sv("auto.txt" as u8*)) catch (e) { let _e = e; return 14; };
  if (!aOut.toView().equals(rep)) return 15;

  let eOut = zr.extract(sv("empty.txt" as u8*)) catch (e) { let _e = e; return 16; };
  if (eOut.len != 0) return 17;

  // Missing entry -> NotFound
  let notFound = false;
  let _nf = zr.extract(sv("nope.txt" as u8*)) catch (e) {
    if (e.kind == ErrorKind.NotFound) notFound = true;
  };
  if (!notFound) return 18;

  // Output limit enforcement
  let capped = false;
  let _zc = zr.extractWithLimit(sv("deflated.txt" as u8*), 64) catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) capped = true;
  };
  if (!capped) return 19;

  // 2. Interop: real Python zipfile archive (hello.txt stored + repeat.txt deflated)
  let pyZipHex = "504b030414000000000067ad945dfa7141bb1a0000001a0000000900000068656c6c6f2e74787448656c6c6f2066726f6d20507974686f6e207a697066696c6521504b030414000000080067ad945d1d7d7bb909000000a00000000a0000007265706561742e74787473747276711cc41800504b0102140314000000000067ad945dfa7141bb1a0000001a00000009000000000000000000000080010000000068656c6c6f2e747874504b0102140314000000080067ad945d1d7d7bb909000000a00000000a00000000000000000000008001410000007265706561742e747874504b050600000000020002006f000000720000000000" as u8*;
  let pyZip = decodeHex(pyZipHex);
  let pyZipLen = cstrLen(pyZipHex) / 2;
  let pyReader = new ZipReader(pyZip, pyZipLen);
  let pyHello = pyReader.extract(sv("hello.txt" as u8*)) catch (e) { let _e = e; return 20; };
  if (!pyHello.toView().equals(sv("Hello from Python zipfile!" as u8*))) return 21;

  let pyRep = pyReader.extract(sv("repeat.txt" as u8*)) catch (e) { let _e = e; return 22; };
  let expRep = new ByteBuffer(160);
  for (let i: i32 = 0; i < 40; i += 1) expRep.writeString("ABCD" as u8*);
  if (!pyRep.toView().equals(expRep.toView())) return 23;

  // 3. Corrupted stored byte must trigger CRC-32 mismatch
  unsafe {
    let badZip = alloc(archive.len as usize) as u8*;
    for (let i: isize = 0; i < archive.len; i += 1) badZip[i] = archive.data[i];
    let storedOff = entries.get(0).dataOffset;
    badZip[storedOff] = badZip[storedOff] ^ 0xffu8;
    let badReader = ZipReader.open(badZip, archive.len) catch (e) { let _e = e; return 24; };
    let badCrc = false;
    let _bc = badReader.extract(sv("stored.txt" as u8*)) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badCrc = true;
    };
    if (!badCrc) return 25;
  }

  return 0;
}
