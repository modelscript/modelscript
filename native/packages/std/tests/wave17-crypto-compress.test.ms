// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 tests: refactored `@modelscript/std/crypto` (SHA-512, HmacSha256, HkdfSha256,
// PBKDF2-HMAC-SHA256, ChaCha20Poly1305, Uuid) and `@modelscript/std/compress`
// (Crc32, Adler32, Deflate, Gzip, Zlib, TarWriter/TarReader, overloads).
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesEqual, fillBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  ChaCha20Poly1305,
  HkdfSha256,
  HmacSha256,
  SecretBytes,
  Sha512,
  Uuid,
  constantTimeEqual,
  ctSelectU32,
  memZeroize,
  pbkdf2HmacSha256,
  secureZeroBytes,
  sha512,
  sha512Hex,
} from "@modelscript/std/crypto";
import {
  Adler32,
  Crc32,
  Deflate,
  Gzip,
  TarEntry,
  TarReader,
  TarWriter,
  Zlib,
  adler32,
  crc32,
  crc32View,
  deflateRaw,
  gzipCompress,
  gzipDecompress,
  gzipDecompressWithLimit,
  inflateRaw,
  inflateRawWithLimit,
  zlibCompress,
  zlibDecompress,
  zlibDecompressWithLimit,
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

function eqHex(actual: u8*, len: isize, expectedHex: u8*): bool {
  return constantTimeEqual(actual, decodeHex(expectedHex), len);
}

function cstrLen(s: u8*): isize {
  let n: isize = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

// ---------- Crypto: subtle / SecretBytes ----------

export function test_crypto_subtle_and_secret(): i32 {
  arenaInit(16);
  if (ctSelectU32(1 as u32, 0xaaaa as u32, 0xbbbb as u32) != (0xaaaa as u32)) return 1;
  if (ctSelectU32(0 as u32, 0xaaaa as u32, 0xbbbb as u32) != (0xbbbb as u32)) return 2;

  unsafe {
    let buf = alloc(16) as u8*;
    fillBytes(buf as usize, 0x5au8, 16);
    memZeroize(buf, 8);
    for (let i: isize = 0; i < 8; i += 1) if (buf[i] != 0u8) return 3;
    if (buf[8] != 0x5au8) return 4;
    secureZeroBytes((buf as usize) + 8, 8);
    for (let i: isize = 8; i < 16; i += 1) if (buf[i] != 0u8) return 5;
  }

  let s = SecretBytes.fromBytes("hello-secret" as u8*, 12);
  s.close();
  unsafe { if (!s.wiped || s.data[0] != 0u8 || s.data[11] != 0u8) return 6; }
  return 0;
}

// ---------- Crypto: SHA-512 (FIPS 180-4) ----------

export function test_sha512_nist_vectors(): i32 {
  arenaInit(16);

  // Vector 1: ""
  if (!sha512Hex(sv("" as u8*)).equals(sv("cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e" as u8*))) {
    return 1;
  }

  // Vector 2: "abc"
  if (!sha512Hex(sv("abc" as u8*)).equals(sv("ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f" as u8*))) {
    return 2;
  }

  // Vector 3: 112-byte message (crosses 112-byte padding boundary into 2nd block)
  let m112 = sv("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu" as u8*);
  if (!sha512Hex(m112).equals(sv("8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909" as u8*))) {
    return 3;
  }

  // Incremental update + idempotent finish + reset
  unsafe {
    let d1 = alloc(64) as u8*;
    let d2 = alloc(64) as u8*;
    let d3 = alloc(64) as u8*;
    sha512(m112.data, m112.len, d1);

    let h = new Sha512();
    h.update(m112.data, 37);
    h.update((m112.data as usize + 37) as u8*, m112.len - 37);
    h.finish(d2);
    if (!constantTimeEqual(d1, d2, 64)) return 4;
    h.finish(d3);
    if (!constantTimeEqual(d1, d3, 64)) return 5;

    h.reset();
    h.updateView(sv("abc" as u8*));
    let dAbc = alloc(64) as u8*;
    h.finish(dAbc);
    if (!eqHex(dAbc, 64, "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f" as u8*)) {
      return 6;
    }
  }
  return 0;
}

// ---------- Crypto: HmacSha256, HkdfSha256, PBKDF2-HMAC-SHA256 ----------

export function test_hmac_hkdf_pbkdf2_classes_and_vectors(): i32 {
  arenaInit(16);

  // HmacSha256 streaming + static mac (RFC 4231 test case #2)
  let key2 = sv("Jefe" as u8*);
  let msg2 = sv("what do ya want for nothing?" as u8*);
  unsafe {
    let macA = alloc(32) as u8*;
    let macB = alloc(32) as u8*;
    let macC = alloc(32) as u8*;
    HmacSha256.mac(key2.data, key2.len, msg2.data, msg2.len, macA);
    let hm = new HmacSha256(key2.data, key2.len);
    hm.update(msg2.data, 10);
    hm.update((msg2.data as usize + 10) as u8*, msg2.len - 10);
    hm.finish(macB);
    hm.reset();
    hm.updateView(msg2);
    hm.finish(macC);
    hm.zeroize();
    let expHmac2 = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843" as u8*;
    if (!eqHex(macA, 32, expHmac2)) return 1;
    if (!constantTimeEqual(macA, macB, 32)) return 2;
    if (!constantTimeEqual(macA, macC, 32)) return 3;
  }

  // HkdfSha256 class (RFC 5869 test case #1)
  unsafe {
    let ikm1 = alloc(22) as u8*;
    fillBytes(ikm1 as usize, 0x0bu8, 22);
    let salt1 = decodeHex("000102030405060708090a0b0c" as u8*);
    let info1 = decodeHex("f0f1f2f3f4f5f6f7f8f9" as u8*);
    let prk = alloc(32) as u8*;
    let okm1 = alloc(42) as u8*;
    let okm2 = alloc(42) as u8*;
    HkdfSha256.extract(salt1, 13, ikm1, 22, prk);
    if (!eqHex(prk, 32, "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5" as u8*)) return 4;
    if (!HkdfSha256.expand(prk, 32, info1, 10, okm1, 42)) return 5;
    if (!HkdfSha256.derive(salt1, 13, ikm1, 22, info1, 10, okm2, 42)) return 6;
    if (!constantTimeEqual(okm1, okm2, 42)) return 7;
    if (!eqHex(okm1, 42, "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865" as u8*)) return 8;
  }

  // PBKDF2-HMAC-SHA256 RFC 7914 vectors
  let pw = sv("password" as u8*);
  let salt = sv("salt" as u8*);
  unsafe {
    let dk32 = alloc(32) as u8*;

    if (!pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 1 as u32, dk32, 32)) return 9;
    if (!eqHex(dk32, 32, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b" as u8*)) return 10;

    if (!pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 2 as u32, dk32, 32)) return 11;
    if (!eqHex(dk32, 32, "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43" as u8*)) return 12;

    if (!pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 4096 as u32, dk32, 32)) return 13;
    if (!eqHex(dk32, 32, "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a" as u8*)) return 14;

    // Multi-block output (dkLen = 40 > 32)
    let pwLong = sv("passwordPASSWORDpassword" as u8*);
    let saltLong = sv("saltSALTsaltSALTsaltSALTsaltSALTsalt" as u8*);
    let dk40 = alloc(40) as u8*;
    if (!pbkdf2HmacSha256(pwLong.data, pwLong.len, saltLong.data, saltLong.len, 4096 as u32, dk40, 40)) return 15;
    if (!eqHex(dk40, 40, "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9" as u8*)) return 16;

    // Bounds / invalid inputs
    if (pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 0 as u32, dk32, 32)) return 17;
    if (pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 1 as u32, dk32, -1)) return 18;
    if (!pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 1 as u32, dk32, 0)) return 19;
  }
  if (pbkdf2HmacSha256(pw.data, pw.len, salt.data, salt.len, 1 as u32, 0 as u8*, 32)) return 20;

  return 0;
}

// ---------- Crypto: ChaCha20Poly1305 class ----------

export function test_chacha20_poly1305_class(): i32 {
  arenaInit(16);
  let key = decodeHex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f" as u8*);
  let nonce = decodeHex("070000004041424344454647" as u8*);
  let aad = decodeHex("50515253c0c1c2c3c4c5c6c7" as u8*);
  let pt = "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it." as u8*;
  let len = cstrLen(pt);
  unsafe {
    let ct = alloc(len as usize) as u8*;
    let tag = alloc(16) as u8*;
    let out = alloc(len as usize) as u8*;

    let aead = new ChaCha20Poly1305(key);
    aead.seal(nonce, aad, 12, pt, len, ct, tag);
    if (!eqHex(tag, 16, "1ae10b594f09e26a7e902ecbd0600691" as u8*)) return 1;
    if (!aead.open(nonce, aad, 12, ct, len, tag, out)) return 2;
    if (!constantTimeEqual(out, pt, len)) return 3;
    tag[0] = tag[0] ^ 1u8;
    if (aead.open(nonce, aad, 12, ct, len, tag, out)) return 4;
    aead.close();
  }
  return 0;
}

// ---------- Crypto: UUID (RFC 9562) ----------

export function test_uuid_rfc9562(): i32 {
  arenaInit(16);

  // Nil UUID
  let z = Uuid.nil();
  if (!z.isNil()) return 1;
  if (!z.toString().equals(sv("00000000-0000-0000-0000-000000000000" as u8*))) return 2;

  // RFC 9562 Appendix A.6 UUIDv7 test vector:
  // unix_ts_ms = 0x017F22E279B0, rand_a = 0xCC3, rand_b = 0x18C4DC0C0C07398F
  // Expected: 017f22e2-79b0-7cc3-98c4-dc0c0c07398f
  let rand10 = decodeHex("0cc318c4dc0c0c07398f" as u8*);
  let v7Vec = Uuid.v7FromBytes(0x017f22e279b0 as u64, rand10);
  if (v7Vec.version() != 7) return 3;
  if (v7Vec.variant() != 2) return 4;
  if (v7Vec.timestampMs() != (0x017f22e279b0 as u64)) return 5;
  let v7Str = v7Vec.toString();
  if (!v7Str.equals(sv("017f22e2-79b0-7cc3-98c4-dc0c0c07398f" as u8*))) return 6;

  // Parse roundtrip (lowercase and uppercase)
  let parsedLower = Uuid.parse(v7Str) catch (e) { let _e = e; return 7; };
  if (!parsedLower.equals(v7Vec)) return 8;
  let parsedUpper = Uuid.parse(sv("017F22E2-79B0-7CC3-98C4-DC0C0C07398F" as u8*)) catch (e) { let _e = e; return 9; };
  if (!parsedUpper.equals(v7Vec)) return 10;

  // Parse invalid inputs
  let bad1 = false;
  let _b1 = Uuid.parse(sv("too-short" as u8*)) catch (e) { let _e = e; bad1 = true; };
  if (!bad1) return 11;
  let bad2 = false;
  let _b2 = Uuid.parse(sv("017f22e2x79b0-7cc3-98c4-dc0c0c07398f" as u8*)) catch (e) { let _e = e; bad2 = true; };
  if (!bad2) return 12;
  let bad3 = false;
  let _b3 = Uuid.parse(sv("017f22e2-79b0-7cc3-98c4-dc0c0c07398z" as u8*)) catch (e) { let _e = e; bad3 = true; };
  if (!bad3) return 13;

  // Deterministic v4FromBytes
  let raw16 = decodeHex("f47ac10b58cc037285670e02b2c3d479" as u8*);
  let v4Det = Uuid.v4FromBytes(raw16);
  if (v4Det.version() != 4 || v4Det.variant() != 2) return 14;
  if (!v4Det.toString().equals(sv("f47ac10b-58cc-4372-8567-0e02b2c3d479" as u8*))) return 15;

  // OS-entropy v4() and v7()
  let a = Uuid.v4();
  let b = Uuid.v4();
  if (a.version() != 4 || a.variant() != 2 || a.toString().len != 36) return 16;
  if (b.version() != 4 || b.variant() != 2) return 17;
  if (a.equals(b)) return 18;

  let t1 = Uuid.v7(1700000000000 as u64);
  let t2 = Uuid.v7(1700000000100 as u64);
  if (t1.version() != 7 || t1.variant() != 2 || t1.timestampMs() != (1700000000000 as u64)) return 19;
  if (t2.version() != 7 || t2.variant() != 2 || t2.timestampMs() != (1700000000100 as u64)) return 20;
  if (t1.hi >= t2.hi) return 21;

  return 0;
}

// ---------- Compress: Crc32 / Adler32 stateful classes ----------

export function test_compress_checksum_classes(): i32 {
  arenaInit(16);
  let d = sv("123456789" as u8*);

  let c = new Crc32();
  c.update(d.data, 4);
  unsafe { c.update((d.data as usize + 4) as u8*, 5); }
  if (c.finish() != (0xCBF43926 as u32)) return 1;
  if (crc32View(d) != (0xCBF43926 as u32)) return 2;

  c.reset();
  let rep = sv("123456789123456789123456789123456789123456789" as u8*);
  c.updateView(rep);
  if (c.finish() != crc32(rep.data, rep.len)) return 3;

  let a = new Adler32();
  a.update(d.data, 3);
  unsafe { a.update((d.data as usize + 3) as u8*, 6); }
  if (a.finish() != (0x091E01DE as u32)) return 4;
  if (a.finish() != adler32(d.data, d.len)) return 5;
  a.reset();
  if (a.finish() != (1 as u32)) return 6;
  return 0;
}

// ---------- Compress: Deflate / Gzip classes & overloads ----------

export function test_deflate_gzip_classes_and_overloads(): i32 {
  arenaInit(16);
  unsafe {
    let big = alloc(2048) as u8*;
    fillBytes(big as usize, 65u8, 2048); // 'A' * 2048

    let def = Deflate.compress(big, 2048);
    let inf1 = Deflate.decompress(def.data, def.len) catch (e) { let _e = e; return 1; };
    if (inf1.len != 2048 || !bytesEqual(inf1.data as usize, big as usize, 2048)) return 2;

    // inflateRaw / inflateRawWithLimit (and Deflate.decompressWithLimit)
    let inf2 = inflateRaw(def.data, def.len) catch (e) { let _e = e; return 3; };
    if (inf2.len != 2048) return 4;
    let infCapped = false;
    let _ifail = inflateRawWithLimit(def.data, def.len, 512) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) infCapped = true;
    };
    if (!infCapped) return 5;
    let infClassCapped = false;
    let _icfail = Deflate.decompressWithLimit(def.data, def.len, 512) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) infClassCapped = true;
    };
    if (!infClassCapped) return 11;

    let gz = Gzip.compress(big, 2048);
    let gz1 = Gzip.decompress(gz.data, gz.len) catch (e) { let _e = e; return 6; };
    if (gz1.len != 2048 || !bytesEqual(gz1.data as usize, big as usize, 2048)) return 7;

    // gzipDecompress / gzipDecompressWithLimit (and Gzip.decompressWithLimit)
    let gz2 = gzipDecompress(gz.data, gz.len) catch (e) { let _e = e; return 8; };
    if (gz2.len != 2048) return 9;
    let gzCapped = false;
    let _gfail = gzipDecompressWithLimit(gz.data, gz.len, 512) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) gzCapped = true;
    };
    if (!gzCapped) return 10;
    let gzClassCapped = false;
    let _gcfail = Gzip.decompressWithLimit(gz.data, gz.len, 512) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) gzClassCapped = true;
    };
    if (!gzClassCapped) return 12;

    let _defRaw = deflateRaw(big, 2048);
    let _gzRaw = gzipCompress(big, 2048);
  }
  return 0;
}

// ---------- Compress: Zlib (RFC 1950) ----------

export function test_zlib_rfc1950(): i32 {
  arenaInit(16);

  // Empty roundtrip
  let ez = zlibCompress(0 as u8*, 0);
  let eout = zlibDecompress(ez.data, ez.len) catch (e) { let _e = e; return 1; };
  if (eout.len != 0) return 2;

  // Verify header bytes 0x78 0x9C and roundtrip via Zlib class
  let msg = sv("hello, zlib in modelscript! hello, zlib in modelscript!" as u8*);
  let z = Zlib.compress(msg.data, msg.len);
  unsafe { if (z.data[0] != 0x78u8 || z.data[1] != 0x9Cu8) return 3; }
  let out = Zlib.decompress(z.data, z.len) catch (e) { let _e = e; return 4; };
  if (out.len != msg.len || !bytesEqual(out.data as usize, msg.data as usize, msg.len as usize)) return 5;

  // Interop: decode real Python zlib.compress(b"hello, zlib in modelscript!", 6) output
  let pyZlibHex = "789ccb48cdc9c9d751a8cac94c52c8cc53c8cd4f49cd294e2eca2c285104008a0109f0" as u8*;
  let pyZlib = decodeHex(pyZlibHex);
  let pyLen = cstrLen(pyZlibHex) / 2;
  let pyOut = zlibDecompress(pyZlib, pyLen) catch (e) { let _e = e; return 6; };
  if (!pyOut.toView().equals(sv("hello, zlib in modelscript!" as u8*))) return 7;

  // Tamper Adler-32 trailer
  unsafe { z.data[z.len - 1] = z.data[z.len - 1] ^ 1u8; }
  let badAdler = false;
  let _ba = zlibDecompress(z.data, z.len) catch (e) { let _e = e; badAdler = true; };
  if (!badAdler) return 8;
  unsafe { z.data[z.len - 1] = z.data[z.len - 1] ^ 1u8; }

  // Bad header checksum
  unsafe { z.data[1] = 0x00u8; }
  let badHdr = false;
  let _bh = zlibDecompress(z.data, z.len) catch (e) { let _e = e; badHdr = true; };
  if (!badHdr) return 9;
  unsafe { z.data[1] = 0x9Cu8; }

  // Output limit
  let capped = false;
  let _zc = zlibDecompressWithLimit(z.data, z.len, 10) catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) capped = true;
  };
  if (!capped) return 10;

  return 0;
}

// ---------- Compress: TarWriter / TarReader (USTAR 512-byte format) ----------

export function test_tar_ustar_roundtrip(): i32 {
  arenaInit(16);

  let tw = new TarWriter();
  tw.addDirectory(sv("src/" as u8*));
  let f1 = sv("hello tar world!" as u8*);
  tw.addFile(sv("src/hello.txt" as u8*), f1.data, f1.len);

  // Empty file
  tw.addFile(sv("src/empty.txt" as u8*), 0 as u8*, 0);

  // Multi-block file (> 512 bytes)
  let bigLen: isize = 1234;
  unsafe {
    let big = alloc(bigLen as usize) as u8*;
    for (let i: isize = 0; i < bigLen; i += 1) big[i] = ((i * 7 + 13) & 255) as u8;
    tw.addFileWithMeta(sv("src/data.bin" as u8*), big, bigLen, 0o600 as u32, 1700000000 as u64);

    // Long path (> 100 bytes) exercising USTAR prefix split
    let longNameBuf = new ByteBuffer(160);
    longNameBuf.writeView(sv("very/deep/directory/hierarchy/for/testing/posix/ustar/prefix/splitting/in/modelscript/archive/reader/and/writer/" as u8*));
    longNameBuf.writeView(sv("payload.txt" as u8*));
    let longName = longNameBuf.toView();
    let longData = sv("ustar prefix ok" as u8*);
    tw.addFile(longName, longData.data, longData.len);

    let archive = tw.finish();
    if (archive.len % 512 != 0) return 1;
    // Calling finish() twice must be idempotent
    let archive2 = tw.finish();
    if (archive2.len != archive.len) return 2;

    let tr = new TarReader(archive.data, archive.len);

    // Entry 1: directory
    let e1Opt = tr.next() catch (e) { let _e = e; return 3; };
    let e1 = e1Opt ?? TarEntry { name: sv("" as u8*), mode: 0 as u32, uid: 0 as u32, gid: 0 as u32, size: -1, mtime: 0 as u64, typeFlag: 0u8, data: 0 as u8* };
    if (e1.size != 0 || !e1.isDirectory() || !e1.name.equals(sv("src/" as u8*))) return 4;

    // Entry 2: small file
    let e2Opt = tr.next() catch (e) { let _e = e; return 5; };
    let e2 = e2Opt ?? TarEntry { name: sv("" as u8*), mode: 0 as u32, uid: 0 as u32, gid: 0 as u32, size: -1, mtime: 0 as u64, typeFlag: 0u8, data: 0 as u8* };
    if (!e2.isFile() || !e2.name.equals(sv("src/hello.txt" as u8*)) || !e2.toView().equals(f1)) return 6;
    if (e2.mode != (0o644 as u32)) return 7;

    // Entry 3: empty file
    let e3Opt = tr.next() catch (e) { let _e = e; return 8; };
    let e3 = e3Opt ?? TarEntry { name: sv("" as u8*), mode: 0 as u32, uid: 0 as u32, gid: 0 as u32, size: -1, mtime: 0 as u64, typeFlag: 0u8, data: 0 as u8* };
    if (!e3.isFile() || e3.size != 0 || !e3.name.equals(sv("src/empty.txt" as u8*))) return 9;

    // Entry 4: multi-block file with metadata
    let e4Opt = tr.next() catch (e) { let _e = e; return 10; };
    let e4 = e4Opt ?? TarEntry { name: sv("" as u8*), mode: 0 as u32, uid: 0 as u32, gid: 0 as u32, size: -1, mtime: 0 as u64, typeFlag: 0u8, data: 0 as u8* };
    if (!e4.name.equals(sv("src/data.bin" as u8*)) || e4.size != bigLen) return 11;
    if (e4.mode != (0o600 as u32) || e4.mtime != (1700000000 as u64)) return 12;
    if (!bytesEqual(e4.data as usize, big as usize, bigLen as usize)) return 13;

    // Entry 5: long path split across USTAR prefix
    let e5Opt = tr.next() catch (e) { let _e = e; return 14; };
    let e5 = e5Opt ?? TarEntry { name: sv("" as u8*), mode: 0 as u32, uid: 0 as u32, gid: 0 as u32, size: -1, mtime: 0 as u64, typeFlag: 0u8, data: 0 as u8* };
    if (!e5.name.equals(longName) || !e5.toView().equals(longData)) return 15;

    // EOF returns null
    let eofOpt = tr.next() catch (e) { let _e = e; return 16; };
    if (eofOpt != null) return 17;

    // Corrupted header checksum must fail
    archive.data[0] = archive.data[0] ^ 1u8;
    let badReader = new TarReader(archive.data, archive.len);
    let badChk = false;
    let _bc = badReader.next() catch (e) { let _e = e; badChk = true; };
    if (!badChk) return 18;
  }

  return 0;
}
