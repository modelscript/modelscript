// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 19 tests: `@modelscript/std/crypto` (Ed25519 RFC 8032, SHA3-256/512 FIPS 202,
// scrypt RFC 7914, Argon2id RFC 9106, ASN.1 DER & X.509 certificate parser RFC 5280).
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  DerTag,
  ED25519_PUBLIC_KEY_SIZE,
  ED25519_SEED_SIZE,
  ED25519_SIGNATURE_SIZE,
  Ed25519Keypair,
  SHA3_256_DIGEST_SIZE,
  SHA3_256_RATE,
  SHA3_512_DIGEST_SIZE,
  SHA3_512_RATE,
  Sha3_256,
  Sha3_512,
  argon2id,
  constantTimeEqual,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  parseDer,
  parseX509Der,
  parseX509Pem,
  scrypt,
  sha3_256,
  sha3_256Hex,
  sha3_512,
  sha3_512Hex,
} from "@modelscript/std/crypto";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function hexNibble(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c - 48u8) as i32;
  if (c >= 97u8 && c <= 102u8) return (c - 87u8) as i32;
  if (c >= 65u8 && c <= 70u8) return (c - 55u8) as i32;
  return -1;
}

function cstrLen(s: u8*): isize {
  let n: isize = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

function decodeHex(hex: u8*): u8* {
  let n = cstrLen(hex);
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

// ---------- Crypto: RFC 8032 §7.1 Ed25519 ----------

export function test_ed25519_rfc8032_vectors(): i32 {
  arenaInit(32);

  if (ED25519_SEED_SIZE != 32 || ED25519_PUBLIC_KEY_SIZE != 32 || ED25519_SIGNATURE_SIZE != 64) {
    return 1;
  }

  unsafe {
    let pk = alloc(32) as u8*;
    let sig = alloc(64) as u8*;

    // Test 1: empty message ""
    let seed1 = decodeHex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60" as u8*);
    let expPk1 = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a" as u8*;
    let expSig1 = "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b" as u8*;
    ed25519PublicKey(seed1, pk);
    if (!eqHex(pk, 32, expPk1)) return 2;
    ed25519Sign(seed1, 0 as u8*, 0, sig);
    if (!eqHex(sig, 64, expSig1)) return 3;
    if (!ed25519Verify(pk, 0 as u8*, 0, sig)) return 4;

    // Test 2: 1-byte message 0x72
    let seed2 = decodeHex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb" as u8*);
    let expPk2 = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c" as u8*;
    let msg2 = decodeHex("72" as u8*);
    let expSig2 = "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00" as u8*;
    let kp2 = Ed25519Keypair.fromSeed(seed2);
    if (!eqHex(kp2.publicKey, 32, expPk2)) return 5;
    kp2.sign(msg2, 1, sig);
    if (!eqHex(sig, 64, expSig2)) return 6;
    if (!kp2.verify(msg2, 1, sig)) return 7;

    // Test 3: 2-byte message 0xaf82
    let seed3 = decodeHex("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7" as u8*);
    let expPk3 = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025" as u8*;
    let msg3 = decodeHex("af82" as u8*);
    let expSig3 = "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a" as u8*;
    let kp3 = Ed25519Keypair.fromSeed(seed3);
    if (!eqHex(kp3.publicKey, 32, expPk3)) return 8;
    kp3.sign(msg3, 2, sig);
    if (!eqHex(sig, 64, expSig3)) return 9;
    if (!kp3.verify(msg3, 2, sig)) return 10;

    // Tampered message must fail
    msg3[0] = msg3[0] ^ 1u8;
    if (kp3.verify(msg3, 2, sig)) return 11;
    msg3[0] = msg3[0] ^ 1u8;

    // Tampered signature R must fail
    sig[0] = sig[0] ^ 0x01u8;
    if (kp3.verify(msg3, 2, sig)) return 12;
    sig[0] = sig[0] ^ 0x01u8;

    // Tampered signature S must fail
    sig[40] = sig[40] ^ 0x01u8;
    if (kp3.verify(msg3, 2, sig)) return 13;
    sig[40] = sig[40] ^ 0x01u8;

    // Wrong public key must fail
    if (kp2.verify(msg3, 2, sig)) return 14;

    // Non-canonical S >= L must fail (set S = L)
    let nonCanon = alloc(64) as u8*;
    for (let i: isize = 0; i < 64; i += 1) nonCanon[i] = sig[i];
    let orderL = decodeHex("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010" as u8*);
    for (let i: isize = 0; i < 32; i += 1) nonCanon[32 + i] = orderL[i];
    if (kp3.verify(msg3, 2, nonCanon)) return 15;
  }

  return 0;
}

// ---------- Crypto: NIST FIPS 202 SHA3-256 & SHA3-512 ----------

export function test_sha3_fips202_vectors(): i32 {
  arenaInit(16);

  if (SHA3_256_RATE != 136 || SHA3_256_DIGEST_SIZE != 32) return 1;
  if (SHA3_512_RATE != 72 || SHA3_512_DIGEST_SIZE != 64) return 2;

  // SHA3-256("")
  if (!sha3_256Hex(sv("" as u8*)).equals(sv("a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a" as u8*))) {
    return 3;
  }
  // SHA3-256("abc")
  if (!sha3_256Hex(sv("abc" as u8*)).equals(sv("3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532" as u8*))) {
    return 4;
  }

  // SHA3-512("")
  if (!sha3_512Hex(sv("" as u8*)).equals(sv("a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a615b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26" as u8*))) {
    return 5;
  }
  // SHA3-512("abc")
  if (!sha3_512Hex(sv("abc" as u8*)).equals(sv("b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0" as u8*))) {
    return 6;
  }

  // Multi-rate input: 200 bytes (0x00 .. 0xc7), > 136B and > 72B
  unsafe {
    let msg = alloc(200) as u8*;
    for (let i: isize = 0; i < 200; i += 1) {
      msg[i] = i as u8;
    }

    let d256 = alloc(32) as u8*;
    let d256b = alloc(32) as u8*;
    sha3_256(msg, 200, d256);
    if (!eqHex(d256, 32, "5f728f63bf5ee48c77f453c0490398fa645b8d4c4e56be9a41cfec344d6ca899" as u8*)) return 7;

    // Streaming across rate boundary + idempotent finish + reset
    let h256 = new Sha3_256();
    h256.update(msg, 50);
    h256.update(((msg as usize) + 50) as u8*, 100);
    h256.update(((msg as usize) + 150) as u8*, 50);
    h256.finish(d256b);
    if (!constantTimeEqual(d256, d256b, 32)) return 8;
    h256.finish(d256b);
    if (!constantTimeEqual(d256, d256b, 32)) return 9;
    h256.reset();
    h256.updateView(sv("abc" as u8*));
    h256.finish(d256b);
    if (!eqHex(d256b, 32, "3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532" as u8*)) return 10;

    let d512 = alloc(64) as u8*;
    let d512b = alloc(64) as u8*;
    sha3_512(msg, 200, d512);
    if (!eqHex(d512, 64, "ea5d05f19348dd589793354793a15f37a73b4c0bb4e750b9a00757dfce2f8b65a64191bb9b137de00feef6474cfd47abf7880efbc51614a5715df12cfe0caee3" as u8*)) return 11;

    let h512 = new Sha3_512();
    h512.update(msg, 71);
    h512.update(((msg as usize) + 71) as u8*, 2);
    h512.update(((msg as usize) + 73) as u8*, 127);
    h512.finish(d512b);
    if (!constantTimeEqual(d512, d512b, 64)) return 12;
    h512.finish(d512b);
    if (!constantTimeEqual(d512, d512b, 64)) return 13;
    h512.reset();
    h512.updateView(sv("abc" as u8*));
    h512.finish(d512b);
    if (!eqHex(d512b, 64, "b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0" as u8*)) return 14;

    // Exact rate - 1 boundary (135B for SHA3-256) checks 0x06 ^ 0x80 = 0x86 padding
    let hExact = new Sha3_256();
    hExact.update(msg, 135);
    hExact.finish(d256);
    let dDirect = alloc(32) as u8*;
    sha3_256(msg, 135, dDirect);
    if (!constantTimeEqual(d256, dDirect, 32)) return 15;
  }

  return 0;
}

// ---------- Crypto: RFC 7914 scrypt & RFC 9106 Argon2id ----------

export function test_kdf_scrypt_and_argon2id(): i32 {
  arenaInit(32);

  // RFC 7914 §12 Test Vector 1: password="", salt="", N=16, r=1, p=1, dkLen=64
  unsafe {
    let out64 = alloc(64) as u8*;
    scrypt(0 as u8*, 0, 0 as u8*, 0, 16, 1, 1, out64, 64) catch (e) { let _e = e; return 1; };
    let expScrypt = "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906" as u8*;
    if (!eqHex(out64, 64, expScrypt)) return 2;

    // Invalid scrypt parameters must throw InvalidInput
    let badN = false;
    scrypt(0 as u8*, 0, 0 as u8*, 0, 15, 1, 1, out64, 32) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badN = true;
    };
    if (!badN) return 3;

    let badR = false;
    scrypt(0 as u8*, 0, 0 as u8*, 0, 16, 0, 1, out64, 32) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badR = true;
    };
    if (!badR) return 4;
  }

  // RFC 9106 Argon2id (v1.3, lanes=1): password="password", salt="somesalt", t=2, m=32 KiB, outLen=32
  // Cross-checked against OpenSSL `openssl kdf ARGON2ID`.
  let pwd1 = sv("password" as u8*);
  let pwd2 = sv("other" as u8*);
  let salt = sv("somesalt" as u8*);
  unsafe {
    let dk1 = alloc(32) as u8*;
    let dk2 = alloc(32) as u8*;
    let dk3 = alloc(32) as u8*;

    argon2id(pwd1.data, pwd1.len, salt.data, salt.len, 2, 32, dk1, 32) catch (e) { let _e = e; return 5; };
    if (!eqHex(dk1, 32, "31111cc053ba0a799c0884148fd7ec9dc3631f3e8cf476cca9521d4ccc5136e8" as u8*)) return 6;

    // Deterministic check
    argon2id(pwd1.data, pwd1.len, salt.data, salt.len, 2, 32, dk2, 32) catch (e) { let _e = e; return 7; };
    if (!constantTimeEqual(dk1, dk2, 32)) return 8;

    // Distinct password produces distinct expected key
    argon2id(pwd2.data, pwd2.len, salt.data, salt.len, 2, 32, dk3, 32) catch (e) { let _e = e; return 9; };
    if (!eqHex(dk3, 32, "18a5b48ddd9a7c31da5d70791b3d2dbd3390040df3abdb3ba1b064b02b586998" as u8*)) return 10;

    // Invalid Argon2id parameters must throw InvalidInput
    let badMem = false;
    argon2id(pwd1.data, pwd1.len, salt.data, salt.len, 1, 4, dk1, 32) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badMem = true;
    };
    if (!badMem) return 11;

    let badTime = false;
    argon2id(pwd1.data, pwd1.len, salt.data, salt.len, 0, 16, dk1, 32) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badTime = true;
    };
    if (!badTime) return 12;
  }

  return 0;
}

// ---------- Crypto: ASN.1 DER & X.509 Certificate Parser ----------

export function test_der_and_x509_parser(): i32 {
  arenaInit(16);

  // Basic DER TLV parsing
  let derSeq = decodeHex("300502012a0500" as u8*);
  let root = parseDer(derSeq, 7) catch (e) { let _e = e; return 1; };
  if (root.tag != (DerTag.Sequence as i32) || root.headerLen != 2 || root.len != 5 || root.totalLen != 7) {
    return 2;
  }
  let intVal = parseDer(root.data, root.len) catch (e) { let _e = e; return 3; };
  unsafe {
    if (intVal.tag != (DerTag.Integer as i32) || intVal.len != 1 || intVal.data[0] != 0x2au8) {
      return 4;
    }
  }

  // Reject indefinite length (0x80)
  let badIndef = decodeHex("30800000" as u8*);
  let gotIndefErr = false;
  let _ri = parseDer(badIndef, 4) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) gotIndefErr = true;
  };
  if (!gotIndefErr) return 5;

  // Reject non-minimal long-form length (0x81 0x05)
  let badNonMin = decodeHex("0481050102030405" as u8*);
  let gotNonMinErr = false;
  let _rn = parseDer(badNonMin, 8) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) gotNonMinErr = true;
  };
  if (!gotNonMinErr) return 6;

  // Reject truncated DER value
  let badTrunc = decodeHex("04050102" as u8*);
  let gotTruncErr = false;
  let _rt = parseDer(badTrunc, 4) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) gotTruncErr = true;
  };
  if (!gotTruncErr) return 7;

  // Real X.509 v3 Ed25519 certificate (validated via `openssl x509 -inform DER -noout -text`)
  let certPem = new ByteBuffer(512);
  certPem.writeString("-----BEGIN CERTIFICATE-----\n" as u8*);
  certPem.writeString("MIHuMIGhoAMCAQICAwEjRTAFBgMrZXAwHjEcMBoGA1UEAwwTTW9kZWxTY3JpcHQg\n" as u8*);
  certPem.writeString("Um9vdCBDQTAeFw0yNjAxMDEwMDAwMDBaFw0zNjAxMDEwMDAwMDBaMCIxIDAeBgNV\n" as u8*);
  certPem.writeString("BAMMF2V4YW1wbGUubW9kZWxzY3JpcHQub3JnMCowBQYDK2VwAyEA11qYAYKxCrfV\n" as u8*);
  certPem.writeString("S/7TyWQHOg7hcvPapiMlrwIaaPcHURowBQYDK2VwA0EAqqqqqqqqqqqqqqqqqqqq\n" as u8*);
  certPem.writeString("qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\n" as u8*);
  certPem.writeString("qg==\n" as u8*);
  certPem.writeString("-----END CERTIFICATE-----\n" as u8*);

  let cert = parseX509Pem(certPem.toView()) catch (e) { let _e = e; return 8; };
  if (cert.version != 3) return 9;
  if (!cert.serial.equals(sv("012345" as u8*))) return 10;
  if (!cert.signatureOid.equals(sv("1.3.101.112" as u8*))) return 11;
  if (!cert.issuerCn.equals(sv("ModelScript Root CA" as u8*))) return 12;
  if (!cert.subjectCn.equals(sv("example.modelscript.org" as u8*))) return 13;
  if (!cert.notBefore.equals(sv("260101000000Z" as u8*))) return 14;
  if (!cert.notAfter.equals(sv("360101000000Z" as u8*))) return 15;
  if (!cert.spkiOid.equals(sv("1.3.101.112" as u8*))) return 16;
  if (cert.publicKey.len != 32) return 17;
  if (!eqHex(cert.publicKey.data, 32, "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a" as u8*)) {
    return 18;
  }

  // Missing CERTIFICATE block must fail
  let missingPem = false;
  let _mp = parseX509Pem(sv("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n" as u8*)) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) missingPem = true;
  };
  if (!missingPem) return 19;

  // Invalid DER cert bytes must fail
  let badCert = decodeHex("020100" as u8*);
  let gotBadCert = false;
  let _bc = parseX509Der(badCert, 3) catch (e) {
    if (e.kind == ErrorKind.InvalidInput) gotBadCert = true;
  };
  if (!gotBadCert) return 20;

  return 0;
}
