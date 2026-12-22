// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 14C tests: HKDF-SHA256 (RFC 5869), zero-alloc ChaCha20-Poly1305 AEAD
// (RFC 8439), and extended `@modelscript/std/fmt` specifiers.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { bytesEqual, copyBytes } from "@modelscript/std/mem/bytes";
import {
  chacha20Block,
  chacha20Poly1305Open,
  chacha20Poly1305Seal,
  chacha20Xor,
  constantTimeEqual,
  hkdfExpandSha256,
  hkdfExtractSha256,
  hkdfSha256,
  poly1305Mac,
} from "@modelscript/std/crypto";
import { fmtFloat, fmtInt, fmtStr, fmtU64 } from "@modelscript/std/fmt";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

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
      let hi = hexNibble(hex[i * 2]);
      let lo = hexNibble(hex[i * 2 + 1]);
      out[i] = ((hi << 4) | lo) as u8;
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
  let exp = decodeHex(expectedHex);
  return constantTimeEqual(actual, exp, len);
}

// ---------- RFC 5869 HKDF-SHA256 ----------

export function test_hkdf_sha256_rfc5869(): i32 {
  arenaInit(16);

  // Test Case 1: Basic test case with SHA-256
  unsafe {
    let ikm1 = alloc(22) as u8*;
    for (let i: isize = 0; i < 22; i += 1) ikm1[i] = 0x0bu8;
    let salt1 = decodeHex("000102030405060708090a0b0c" as u8*);
    let info1 = decodeHex("f0f1f2f3f4f5f6f7f8f9" as u8*);
    let prk1 = alloc(32) as u8*;
    let okm1 = alloc(42) as u8*;
    let okm1OneShot = alloc(42) as u8*;

    hkdfExtractSha256(salt1, 13, ikm1, 22, prk1);
    if (!eqHex(prk1, 32, "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5" as u8*)) return 1;
    if (!hkdfExpandSha256(prk1, 32, info1, 10, okm1, 42)) return 2;
    if (!eqHex(okm1, 42, "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865" as u8*)) return 3;
    if (!hkdfSha256(salt1, 13, ikm1, 22, info1, 10, okm1OneShot, 42)) return 4;
    if (!constantTimeEqual(okm1, okm1OneShot, 42)) return 5;

    // Test Case 2: Longer inputs/outputs
    let ikm2 = alloc(80) as u8*;
    let salt2 = alloc(80) as u8*;
    let info2 = alloc(80) as u8*;
    for (let i: isize = 0; i < 80; i += 1) {
      ikm2[i] = i as u8;
      salt2[i] = (0x60 + i) as u8;
      info2[i] = (0xb0 + i) as u8;
    }
    let prk2 = alloc(32) as u8*;
    let okm2 = alloc(82) as u8*;
    hkdfExtractSha256(salt2, 80, ikm2, 80, prk2);
    if (!eqHex(prk2, 32, "06a6b88c5853361a06104c9ceb35b45cef760014904671014a193f40c15fc244" as u8*)) return 6;
    if (!hkdfExpandSha256(prk2, 32, info2, 80, okm2, 82)) return 7;
    if (!eqHex(okm2, 82, "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87" as u8*)) return 8;

    // Test Case 3: Zero-length salt/info
    let prk3 = alloc(32) as u8*;
    let okm3 = alloc(42) as u8*;
    hkdfExtractSha256(0 as u8*, 0, ikm1, 22, prk3);
    if (!eqHex(prk3, 32, "19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04" as u8*)) return 9;
    if (!hkdfExpandSha256(prk3, 32, 0 as u8*, 0, okm3, 42)) return 10;
    if (!eqHex(okm3, 42, "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8" as u8*)) return 11;

    // Bounds checks
    if (!hkdfExpandSha256(prk3, 32, 0 as u8*, 0, okm3, 0)) return 12;
    if (hkdfExpandSha256(prk3, 32, 0 as u8*, 0, okm3, -1)) return 13;
    if (hkdfExpandSha256(prk3, 32, 0 as u8*, 0, okm3, 255 * 32 + 1)) return 14;
    if (hkdfSha256(0 as u8*, 0, ikm1, 22, 0 as u8*, 0, okm3, 255 * 32 + 1)) return 15;
  }

  return 0;
}

// ---------- RFC 8439 ChaCha20, Poly1305 & AEAD (0 arena bytes!) ----------

@effects(no_alloc)
function runRfc8439AeadKernel(
  blockKey: u8*,
  blockNonce: u8*,
  blockOut: u8*,
  encKey: u8*,
  encNonce: u8*,
  pt: u8*,
  ptLen: isize,
  ctOut: u8*,
  ptDecOut: u8*,
  polyKey: u8*,
  polyMsg: u8*,
  polyMsgLen: isize,
  polyTagOut: u8*,
  aeadKey: u8*,
  aeadNonce: u8*,
  aeadAad: u8*,
  aeadAadLen: isize,
  aeadCtOut: u8*,
  aeadTagOut: u8*,
  aeadDecOut: u8*,
  inplaceBuf: u8*,
  inplaceTag: u8*
): i32 {
  chacha20Block(blockKey, 1 as u32, blockNonce, blockOut);
  chacha20Xor(encKey, 1 as u32, encNonce, pt, ctOut, ptLen);
  chacha20Xor(encKey, 1 as u32, encNonce, ctOut, ptDecOut, ptLen);
  poly1305Mac(polyKey, polyMsg, polyMsgLen, polyTagOut);
  chacha20Poly1305Seal(aeadKey, aeadNonce, aeadAad, aeadAadLen, pt, ptLen, aeadCtOut, aeadTagOut);
  if (!chacha20Poly1305Open(aeadKey, aeadNonce, aeadAad, aeadAadLen, aeadCtOut, ptLen, aeadTagOut, aeadDecOut)) {
    return 1;
  }
  // In-place seal & open
  chacha20Poly1305Seal(aeadKey, aeadNonce, aeadAad, aeadAadLen, inplaceBuf, ptLen, inplaceBuf, inplaceTag);
  if (!chacha20Poly1305Open(aeadKey, aeadNonce, aeadAad, aeadAadLen, inplaceBuf, ptLen, inplaceTag, inplaceBuf)) {
    return 2;
  }
  return 0;
}

export function test_chacha20_poly1305_rfc8439_no_alloc(): i32 {
  arenaInit(16);

  // §2.3.2 ChaCha20 block
  let blockKey = decodeHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" as u8*);
  let blockNonce = decodeHex("000000090000004a00000000" as u8*);
  unsafe {
    let blockOut = alloc(64) as u8*;

    // §2.4.2 ChaCha20 encryption
    let encKey = blockKey;
    let encNonce = decodeHex("000000000000004a00000000" as u8*);
    let ptStr = "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it." as u8*;
    let ptLen = cstrLen(ptStr);
    if (assertEqual(ptLen, 114 as isize) != 0) return 1;
    let ctOut = alloc(ptLen as usize) as u8*;
    let ptDecOut = alloc(ptLen as usize) as u8*;

    // §2.5.2 Poly1305
    let polyKey = decodeHex("85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b" as u8*);
    let polyMsg = "Cryptographic Forum Research Group" as u8*;
    let polyMsgLen = cstrLen(polyMsg);
    let polyTagOut = alloc(16) as u8*;

    // §2.8.2 ChaCha20-Poly1305 AEAD
    let aeadKey = decodeHex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f" as u8*);
    let aeadNonce = decodeHex("070000004041424344454647" as u8*);
    let aeadAad = decodeHex("50515253c0c1c2c3c4c5c6c7" as u8*);
    let aeadCtOut = alloc(ptLen as usize) as u8*;
    let aeadTagOut = alloc(16) as u8*;
    let aeadDecOut = alloc(ptLen as usize) as u8*;

    let inplaceBuf = alloc(ptLen as usize) as u8*;
    copyBytes(inplaceBuf as usize, ptStr as usize, ptLen as usize);
    let inplaceTag = alloc(16) as u8*;

    // Verify 0 arena bytes allocated across all ChaCha20 / Poly1305 / AEAD calls
    let m0 = arenaAllocatedBytes();
    let krc = runRfc8439AeadKernel(
      blockKey,
      blockNonce,
      blockOut,
      encKey,
      encNonce,
      ptStr,
      ptLen,
      ctOut,
      ptDecOut,
      polyKey,
      polyMsg,
      polyMsgLen,
      polyTagOut,
      aeadKey,
      aeadNonce,
      aeadAad,
      12,
      aeadCtOut,
      aeadTagOut,
      aeadDecOut,
      inplaceBuf,
      inplaceTag
    );
    let m1 = arenaAllocatedBytes();
    if (krc != 0) return 2;
    if (m1 != m0) return 3;

    // Check §2.3.2 block output
    if (!eqHex(blockOut, 64, "10f1e7e4d13b5915500fdd1fa32071c4c7d1f4c733c068030422aa9ac3d46c4ed2826446079faa0914c2d705d98b02a2b5129cd1de164eb9cbd083e8a2503c4e" as u8*)) return 4;

    // Check §2.4.2 ciphertext + roundtrip
    if (!eqHex(ctOut, 114, "6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0bf91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d807ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab77937365af90bbf74a35be6b40b8eedf2785e42874d" as u8*)) return 5;
    if (!constantTimeEqual(ptDecOut, ptStr, ptLen)) return 6;

    // Check §2.5.2 Poly1305 tag
    if (!eqHex(polyTagOut, 16, "a8061dc1305136c6c22b8baf0c0127a9" as u8*)) return 7;

    // Check §2.8.2 AEAD ciphertext, tag, decrypted plaintext, and in-place result
    if (!eqHex(aeadCtOut, 114, "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc3ff4def08e4b7a9de576d26586cec64b6116" as u8*)) return 8;
    if (!eqHex(aeadTagOut, 16, "1ae10b594f09e26a7e902ecbd0600691" as u8*)) return 9;
    if (!constantTimeEqual(aeadDecOut, ptStr, ptLen)) return 10;
    if (!constantTimeEqual(inplaceTag, aeadTagOut, 16)) return 11;
    if (!constantTimeEqual(inplaceBuf, ptStr, ptLen)) return 12;

    // 1-bit tamper rejection on ciphertext, AAD, and tag without modifying plaintextOut
    let sentinel = alloc(ptLen as usize) as u8*;
    for (let i: isize = 0; i < ptLen; i += 1) sentinel[i] = 0x5au8;
    let guardBuf = alloc(ptLen as usize) as u8*;

    copyBytes(guardBuf as usize, sentinel as usize, ptLen as usize);
    aeadCtOut[0] = aeadCtOut[0] ^ 1u8;
    if (chacha20Poly1305Open(aeadKey, aeadNonce, aeadAad, 12, aeadCtOut, ptLen, aeadTagOut, guardBuf)) return 13;
    if (!bytesEqual(guardBuf as usize, sentinel as usize, ptLen as usize)) return 14;
    aeadCtOut[0] = aeadCtOut[0] ^ 1u8;

    copyBytes(guardBuf as usize, sentinel as usize, ptLen as usize);
    aeadAad[5] = aeadAad[5] ^ 0x80u8;
    if (chacha20Poly1305Open(aeadKey, aeadNonce, aeadAad, 12, aeadCtOut, ptLen, aeadTagOut, guardBuf)) return 15;
    if (!bytesEqual(guardBuf as usize, sentinel as usize, ptLen as usize)) return 16;
    aeadAad[5] = aeadAad[5] ^ 0x80u8;

    copyBytes(guardBuf as usize, sentinel as usize, ptLen as usize);
    aeadTagOut[15] = aeadTagOut[15] ^ 1u8;
    if (chacha20Poly1305Open(aeadKey, aeadNonce, aeadAad, 12, aeadCtOut, ptLen, aeadTagOut, guardBuf)) return 17;
    if (!bytesEqual(guardBuf as usize, sentinel as usize, ptLen as usize)) return 18;
  }

  return 0;
}

// ---------- Extended `@modelscript/std/fmt` specifiers ----------

export function test_fmt_extended_specifiers(): i32 {
  arenaInit(16);

  // Center alignment & custom fill chars (extra odd pad byte on right)
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":^5" as u8*)).equals(sv(" hi  " as u8*))) != 0) return 1;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":*^9" as u8*)).equals(sv("***hi****" as u8*))) != 0) return 2;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":*^10" as u8*)).equals(sv("****hi****" as u8*))) != 0) return 3;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":_<8" as u8*)).equals(sv("hi______" as u8*))) != 0) return 4;
  if (assertTrue(fmtStr(sv("hi" as u8*), sv(":.>6" as u8*)).equals(sv("....hi" as u8*))) != 0) return 5;
  if (assertTrue(fmtInt(42 as i64, sv(":*^7d" as u8*)).equals(sv("**42***" as u8*))) != 0) return 6;
  if (assertTrue(fmtInt(42 as i64, sv(":_<6d" as u8*)).equals(sv("42____" as u8*))) != 0) return 7;

  // Sign flags '+' and ' '
  if (assertTrue(fmtInt(42 as i64, sv(":+d" as u8*)).equals(sv("+42" as u8*))) != 0) return 8;
  if (assertTrue(fmtInt(-42 as i64, sv(":+d" as u8*)).equals(sv("-42" as u8*))) != 0) return 9;
  if (assertTrue(fmtInt(0 as i64, sv(":+d" as u8*)).equals(sv("+0" as u8*))) != 0) return 10;
  if (assertTrue(fmtInt(42 as i64, sv(":+05d" as u8*)).equals(sv("+0042" as u8*))) != 0) return 11;
  if (assertTrue(fmtInt(42 as i64, sv(": d" as u8*)).equals(sv(" 42" as u8*))) != 0) return 12;
  if (assertTrue(fmtInt(-42 as i64, sv(": d" as u8*)).equals(sv("-42" as u8*))) != 0) return 13;
  if (assertTrue(fmtInt(42 as i64, sv(": 5d" as u8*)).equals(sv("   42" as u8*))) != 0) return 14;
  if (assertTrue(fmtInt(42 as i64, sv(": 05d" as u8*)).equals(sv(" 0042" as u8*))) != 0) return 15;
  if (assertTrue(fmtU64(42 as u64, sv(":+d" as u8*)).equals(sv("+42" as u8*))) != 0) return 16;

  // Alternate form '#' and radix specifiers 'b' / 'o'
  if (assertTrue(fmtU64(0xff as u64, sv(":#x" as u8*)).equals(sv("0xff" as u8*))) != 0) return 17;
  if (assertTrue(fmtU64(0xff as u64, sv(":#X" as u8*)).equals(sv("0XFF" as u8*))) != 0) return 18;
  if (assertTrue(fmtU64(0x2a as u64, sv(":#08x" as u8*)).equals(sv("0x00002a" as u8*))) != 0) return 19;
  if (assertTrue(fmtU64(0x2a as u64, sv(":#8X" as u8*)).equals(sv("    0X2A" as u8*))) != 0) return 20;
  if (assertTrue(fmtU64(10 as u64, sv(":b" as u8*)).equals(sv("1010" as u8*))) != 0) return 21;
  if (assertTrue(fmtU64(10 as u64, sv(":#b" as u8*)).equals(sv("0b1010" as u8*))) != 0) return 22;
  if (assertTrue(fmtU64(10 as u64, sv(":#010b" as u8*)).equals(sv("0b00001010" as u8*))) != 0) return 23;
  if (assertTrue(fmtU64(0 as u64, sv(":#b" as u8*)).equals(sv("0b0" as u8*))) != 0) return 24;
  if (assertTrue(fmtU64(493 as u64, sv(":o" as u8*)).equals(sv("755" as u8*))) != 0) return 25;
  if (assertTrue(fmtU64(493 as u64, sv(":#o" as u8*)).equals(sv("0o755" as u8*))) != 0) return 26;
  if (assertTrue(fmtU64(493 as u64, sv(":#07o" as u8*)).equals(sv("0o00755" as u8*))) != 0) return 27;
  if (assertTrue(fmtInt(10 as i64, sv(":b" as u8*)).equals(sv("1010" as u8*))) != 0) return 28;
  if (assertTrue(fmtInt(63 as i64, sv(":#o" as u8*)).equals(sv("0o77" as u8*))) != 0) return 29;
  if (assertTrue(fmtU64(18446744073709551615 as u64, sv(":o" as u8*)).equals(sv("1777777777777777777777" as u8*))) != 0) return 30;

  // Scientific notation 'e' / 'E' (including 0.0, -0.0, NaN, +Inf, -Inf, carry)
  if (assertTrue(fmtFloat(1234.5, sv(":e" as u8*)).equals(sv("1.234500e+03" as u8*))) != 0) return 31;
  if (assertTrue(fmtFloat(0.0001234, sv(":.2E" as u8*)).equals(sv("1.23E-04" as u8*))) != 0) return 32;
  if (assertTrue(fmtFloat(-1234.5, sv(":.2e" as u8*)).equals(sv("-1.23e+03" as u8*))) != 0) return 33;
  if (assertTrue(fmtFloat(1234.5, sv(":+.2e" as u8*)).equals(sv("+1.23e+03" as u8*))) != 0) return 34;
  if (assertTrue(fmtFloat(1234.5, sv(": .2e" as u8*)).equals(sv(" 1.23e+03" as u8*))) != 0) return 35;
  if (assertTrue(fmtFloat(0.0, sv(":e" as u8*)).equals(sv("0.000000e+00" as u8*))) != 0) return 36;
  if (assertTrue(fmtFloat(-0.0, sv(":.2e" as u8*)).equals(sv("-0.00e+00" as u8*))) != 0) return 37;
  if (assertTrue(fmtFloat(0.0, sv(":.0E" as u8*)).equals(sv("0E+00" as u8*))) != 0) return 38;
  if (assertTrue(fmtFloat(9.999, sv(":.2e" as u8*)).equals(sv("1.00e+01" as u8*))) != 0) return 39;

  let nanVal = 0.0 / 0.0;
  let posInf = 1.0 / 0.0;
  let negInf = -1.0 / 0.0;
  if (assertTrue(fmtFloat(nanVal, sv(":e" as u8*)).equals(sv("nan" as u8*))) != 0) return 40;
  if (assertTrue(fmtFloat(nanVal, sv(":E" as u8*)).equals(sv("NAN" as u8*))) != 0) return 41;
  if (assertTrue(fmtFloat(posInf, sv(":e" as u8*)).equals(sv("inf" as u8*))) != 0) return 42;
  if (assertTrue(fmtFloat(posInf, sv(":+E" as u8*)).equals(sv("+INF" as u8*))) != 0) return 43;
  if (assertTrue(fmtFloat(negInf, sv(":e" as u8*)).equals(sv("-inf" as u8*))) != 0) return 44;
  if (assertTrue(fmtFloat(negInf, sv(":08E" as u8*)).equals(sv("    -INF" as u8*))) != 0) return 45;
  if (assertTrue(fmtFloat(nanVal, sv(":06e" as u8*)).equals(sv("   nan" as u8*))) != 0) return 46;

  // Verify Poly1305 edge case: empty message yields `s = key[16..31]` mod 2^128
  unsafe {
    let zeroTag = alloc(16) as u8*;
    let dummyKey = decodeHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" as u8*);
    poly1305Mac(dummyKey, 0 as u8*, 0, zeroTag);
    if (assertTrue(eqHex(zeroTag, 16, "101112131415161718191a1b1c1d1e1f" as u8*)) != 0) return 47;
  }

  return 0;
}
