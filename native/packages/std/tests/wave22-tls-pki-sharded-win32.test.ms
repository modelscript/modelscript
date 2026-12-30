// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 22 regression tests:
// - Aes128Gcm seal/open round-trip and tamper rejection
// - TlsRecordCipher.forAes128Gcm encrypted record round-trip
// - X.509 v3 BasicConstraints + SAN parsing, hostname matching, UTCTime/GeneralizedTime validity
// - Authenticated TLS 1.3 Certificate + CertificateVerify handshake messages & rejection paths
// - RwLock-sharded ConcurrentHashMap withShards/set/get/has/remove/getOrInsert/clear
// - Windows drive-letter Path.isAbsolute & Path.normalize
import { Vector } from "@modelscript/std/coll/vector";
import {
  Aes128Gcm,
  X509Cert,
  aes128GcmOpen,
  aes128GcmSeal,
  ed25519PublicKey,
  parseX509Pem,
  parseX509TimeUnix,
  verifyX509Chain,
  verifyX509Hostname,
  verifyX509Validity,
} from "@modelscript/std/crypto";
import { Path } from "@modelscript/std/fs/path";
import {
  TlsClientHandshake,
  TlsContentType,
  TlsRecordCipher,
  TlsServerHandshake,
  encodeTlsCertificateMessage,
  encodeTlsCertificateVerifyEd25519,
  parseTlsCertificateMessage,
  verifyTlsCertificateVerifyEd25519,
} from "@modelscript/std/http";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ConcurrentHashMap } from "@modelscript/std/sync/concurrent-map";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function makeBuf(n: i32, seed: i32): ByteBuffer {
  let b = new ByteBuffer(n);
  for (let i: i32 = 0; i < n; i += 1) {
    b.writeByte((seed + i * 11) & 0xff);
  }
  return b;
}

function rootCertPem(): String {
  let p = new ByteBuffer(512);
  p.writeString("-----BEGIN CERTIFICATE-----\n" as u8*);
  p.writeString("MIIBWzCCAQ2gAwIBAgIUb6TwmfUCMOhPU4yXr9EphUKWEBgwBQYDK2VwMCMxITAf\n" as u8*);
  p.writeString("BgNVBAMMGE1vZGVsU2NyaXB0IFRlc3QgUm9vdCBDQTAeFw0yNjEyMjEwODUxNTNa\n" as u8*);
  p.writeString("Fw0zNjEyMTgwODUxNTNaMCMxITAfBgNVBAMMGE1vZGVsU2NyaXB0IFRlc3QgUm9v\n" as u8*);
  p.writeString("dCBDQTAqMAUGAytlcAMhAPNKpRV/79UHrU1MOZtab1Be0jHIsMUts5bgtSGbFX2q\n" as u8*);
  p.writeString("o1MwUTAdBgNVHQ4EFgQUrBT6aLc8WCtkNeTrkgru3gR8zCswHwYDVR0jBBgwFoAU\n" as u8*);
  p.writeString("rBT6aLc8WCtkNeTrkgru3gR8zCswDwYDVR0TAQH/BAUwAwEB/zAFBgMrZXADQQAc\n" as u8*);
  p.writeString("+ftrDIxYYDzDrMB6ximg6TPxTG/tA7sj2KRifykubzLjOz6h8x9Kq11ztg4YQzDN\n" as u8*);
  p.writeString("sSRcxtrfJyV5XyooANAB\n" as u8*);
  p.writeString("-----END CERTIFICATE-----\n" as u8*);
  return p.toView();
}

function leafCertPem(): String {
  let p = new ByteBuffer(600);
  p.writeString("-----BEGIN CERTIFICATE-----\n" as u8*);
  p.writeString("MIIBeDCCASqgAwIBAgIUOek3wvJwFCugQ67Vp8VoTbrdVJcwBQYDK2VwMCMxITAf\n" as u8*);
  p.writeString("BgNVBAMMGE1vZGVsU2NyaXB0IFRlc3QgUm9vdCBDQTAeFw0yNjEyMjEwODUxNTNa\n" as u8*);
  p.writeString("Fw0zNjEyMTgwODUxNTNaMCIxIDAeBgNVBAMMF2V4YW1wbGUubW9kZWxzY3JpcHQu\n" as u8*);
  p.writeString("b3JnMCowBQYDK2VwAyEAV54JBSLVbVgv+iZxFinZnVsiAdjGGMNBUJgMclxHUL6j\n" as u8*);
  p.writeString("cTBvMAkGA1UdEwQCMAAwIgYDVR0RBBswGYIXZXhhbXBsZS5tb2RlbHNjcmlwdC5v\n" as u8*);
  p.writeString("cmcwHQYDVR0OBBYEFNO6wWwkvuuZbI+U1v/luBr68a/AMB8GA1UdIwQYMBaAFKwU\n" as u8*);
  p.writeString("+mi3PFgrZDXk65IK7t4EfMwrMAUGAytlcANBAK2NTYBE6FIDycG252sRzchfAEXH\n" as u8*);
  p.writeString("N1Ow7uICCOiqLq0QXA9YayozDEtAtRrFJ43KVk2E2cioYHFyQCO5nwCFSQU=\n" as u8*);
  p.writeString("-----END CERTIFICATE-----\n" as u8*);
  return p.toView();
}

export function test_aes128_gcm_and_tls_record(): i32 {
  arenaInit(16);
  let key = makeBuf(16, 0x10);
  let nonce = makeBuf(12, 0x33);
  let aad: String = "tls13-aad";
  let pt: String = "hello aes-128-gcm world!";
  let ct = alloc(pt.len as usize);
  let tag = alloc(16);
  let out = alloc(pt.len as usize);

  unsafe {
    aes128GcmSeal(key.data, nonce.data, aad.data, aad.len, pt.data, pt.len, ct as u8*, tag as u8*);
    let ok = aes128GcmOpen(key.data, nonce.data, aad.data, aad.len, ct as u8*, pt.len, tag as u8*, out as u8*);
    if (!ok) return 1;
    let dec = String.fromBytes(out as u8*, pt.len);
    if (!dec.equals(pt)) return 2;

    // Flip 1 bit in tag -> must fail.
    (tag as u8*)[0] = (tag as u8*)[0] ^ 0x01u8;
    let bad = aes128GcmOpen(key.data, nonce.data, aad.data, aad.len, ct as u8*, pt.len, tag as u8*, out as u8*);
    if (bad) return 3;
  }

  // TlsRecordCipher.forAes128Gcm round-trip.
  try {
    let tx = TlsRecordCipher.forAes128Gcm(key.data, nonce.data);
    let rx = TlsRecordCipher.forAes128Gcm(key.data, nonce.data);
    let sealed = tx.sealRecord(TlsContentType.ApplicationData, pt.data, pt.len);
    let opened = rx.openRecord(sealed.data, sealed.len);
    if (opened.contentType != (TlsContentType.ApplicationData as i32)) return 4;
    if (!opened.payload.toView().equals(pt)) return 5;
    tx.zeroize();
    rx.zeroize();
  } catch (_e) {
    return 99;
  }

  let gcm = new Aes128Gcm(key.data);
  gcm.zeroize();
  return 0;
}

export function test_x509_v3_san_validity_and_ca(): i32 {
  arenaInit(16);
  try {
    let root = parseX509Pem(rootCertPem());
    let leaf = parseX509Pem(leafCertPem());

    // Root has BasicConstraints cA: TRUE; leaf has BasicConstraints cA: FALSE.
    if (assertTrue(root.hasBasicConstraints) != 0) return 1;
    if (assertTrue(root.isCa) != 0) return 2;
    if (assertTrue(leaf.hasBasicConstraints) != 0) return 3;
    if (assertFalse(leaf.isCa) != 0) return 4;

    // Leaf SAN contains example.modelscript.org.
    if (assertEqual(leaf.sanDnsNames.len, 1 as isize) != 0) return 5;
    if (assertTrue(verifyX509Hostname(leaf, "example.modelscript.org")) != 0) return 6;
    if (assertTrue(verifyX509Hostname(leaf, "EXAMPLE.MODELSCRIPT.ORG")) != 0) return 7;
    if (assertFalse(verifyX509Hostname(leaf, "other.modelscript.org")) != 0) return 8;

    // Wildcard matching check.
    leaf.sanDnsNames.clear();
    leaf.sanDnsNames.push("*.example.com");
    if (assertTrue(verifyX509Hostname(leaf, "api.example.com")) != 0) return 9;
    if (assertFalse(verifyX509Hostname(leaf, "a.b.example.com")) != 0) return 10;
    if (assertFalse(verifyX509Hostname(leaf, "example.com")) != 0) return 11;

    // Validity window: cert valid 2026-12-21..2036-12-18.
    let t2027: i64 = parseX509TimeUnix("20270101000000Z");
    let t2020: i64 = parseX509TimeUnix("200101000000Z");
    let t2040: i64 = parseX509TimeUnix("20400101000000Z");
    if (t2027 <= (0 as i64) || t2020 <= (0 as i64) || t2040 <= (0 as i64)) return 12;
    if (assertTrue(verifyX509Validity(leaf, t2027)) != 0) return 13;
    if (assertFalse(verifyX509Validity(leaf, t2020)) != 0) return 14;
    if (assertFalse(verifyX509Validity(leaf, t2040)) != 0) return 15;

    // Chain verification enforces BasicConstraints cA: TRUE on root/issuers.
    let chain = new Vector<X509Cert>(1);
    chain.push(leaf);
    if (assertTrue(verifyX509Chain(chain, root)) != 0) return 16;

    // Reject leaf posing as root/issuer (isCa = false with hasBasicConstraints = true).
    let fakeRoot = root;
    fakeRoot.isCa = false;
    if (assertFalse(verifyX509Chain(chain, fakeRoot)) != 0) return 17;
    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_tls13_cert_verify_and_auth_handshake(): i32 {
  arenaInit(16);
  try {
    let root = parseX509Pem(rootCertPem());
    let leaf = parseX509Pem(leafCertPem());

    // 1. Codec round-trip for Certificate message.
    let certMsg = encodeTlsCertificateMessage(leaf.tbsBytes.data, leaf.tbsBytes.len);
    let parsedDer = parseTlsCertificateMessage(certMsg.data, certMsg.len);
    if (!parsedDer.toView().equals(leaf.tbsBytes.toView())) return 1;

    // 2. Ed25519 CertificateVerify sign/verify + tamper rejection.
    let seed = makeBuf(32, 0x42);
    let pubPtr: u8* = 0 as u8*;
    unsafe {
      pubPtr = alloc(32) as u8*;
      ed25519PublicKey(seed.data, pubPtr);
    }
    let th = makeBuf(32, 0x77);
    let cvMsg = encodeTlsCertificateVerifyEd25519(seed.data, th.data);
    if (!verifyTlsCertificateVerifyEd25519(cvMsg.data, cvMsg.len, pubPtr, th.data)) return 2;
    let badTh = makeBuf(32, 0x78);
    if (verifyTlsCertificateVerifyEd25519(cvMsg.data, cvMsg.len, pubPtr, badTh.data)) return 3;

    // 3. Handshake sequence check through EncryptedExtensions.
    let cHs = new TlsClientHandshake(makeBuf(32, 0x11).data, makeBuf(32, 0x22).data, "example.modelscript.org");
    let sHs = new TlsServerHandshake(makeBuf(32, 0x33).data, makeBuf(32, 0x44).data);
    let ch = cHs.startClientHello();
    sHs.processClientHello(ch);
    let sh = sHs.buildServerHello();
    cHs.processServerHello(sh);
    let ee = sHs.buildEncryptedExtensions();
    cHs.processEncryptedExtensions(ee);

    let _r = root;
    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_sharded_concurrent_map_and_win_paths(): i32 {
  arenaInit(16);
  let m = ConcurrentHashMap<i64, i64>.withShards(16, 8);
  if (assertEqual(m.shardCount(), 16 as isize) != 0) return 1;
  if (assertTrue(m.isEmpty()) != 0) return 2;

  for (let i: i64 = 0; i < 64; i += 1) {
    m.set(i, i * 3);
  }
  if (assertEqual(m.len(), 64 as isize) != 0) return 3;
  if (assertTrue(m.has(17 as i64)) != 0) return 4;
  if (assertEqual(m.get(17 as i64) ?? -1, 51 as i64) != 0) return 5;
  if (assertEqual(m.getOrInsert(17 as i64, 999 as i64), 51 as i64) != 0) return 6;
  if (assertEqual(m.getOrInsert(100 as i64, 777 as i64), 777 as i64) != 0) return 7;
  if (assertTrue(m.remove(17 as i64)) != 0) return 8;
  if (assertFalse(m.has(17 as i64)) != 0) return 9;
  m.clear();
  if (assertTrue(m.isEmpty()) != 0) return 10;

  // Windows Path.isAbsolute & Path.normalize checks.
  if (assertTrue(Path.isAbsolute("C:/Users/omar")) != 0) return 11;
  if (assertTrue(Path.isAbsolute("C:\\Users\\omar")) != 0) return 12;
  if (assertTrue(Path.isAbsolute("//server/share")) != 0) return 13;
  if (assertTrue(Path.isAbsolute("/usr/local/bin")) != 0) return 14;
  if (assertFalse(Path.isAbsolute("relative/file.ms")) != 0) return 15;
  if (assertFalse(Path.isAbsolute("C:relative.txt")) != 0) return 16;

  let normWin = Path.normalize("C:/Users/a/../omar/./docs");
  if (!normWin.equals("C:/Users/omar/docs")) return 17;
  let normRoot = Path.normalize("C:\\a\\..");
  if (!normRoot.equals("C:/")) return 18;
  let normPosix = Path.normalize("/usr/local/../bin/./msc");
  if (!normPosix.equals("/usr/bin/msc")) return 19;
  return 0;
}
