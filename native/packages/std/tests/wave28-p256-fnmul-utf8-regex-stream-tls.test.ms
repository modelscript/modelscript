// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 28 regression tests:
// - Fast CIOS Montgomery P-256 fnMul & constant-time fnInv (multiple keys/messages/nonces + tamper checks)
// - TLS 1.3 certificate chain codec, processCertificateWithRoots, TlsStream.connectWithRoots,
//   TlsServerHandshake.buildCertificateChain & buildCertificateVerifyEcdsaP256, connectWithSystemRoots smoke test
// - True pull-streaming InflateDecoder & GzipDecoder (reads first chunk before EOF of >64 KiB stream + CRC32/ISIZE check)
// - UTF-8 multi-byte regex character classes ([α-ω]+, [أ-ي]+, [éè], [^α-ω])
import { Vector } from "@modelscript/std/coll/vector";
import { DeflateEncoder, GzipDecoder, GzipEncoder, InflateDecoder } from "@modelscript/std/compress";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import {
  X509Cert,
  p256PublicKeyFromPrivate,
  p256SignDeterministic,
  p256Verify,
  parsePem,
  parseX509Der,
  parseX509Pem,
  parseX509TimeUnix,
  sha256,
} from "@modelscript/std/crypto";
import {
  TlsClientHandshake,
  TlsConfig,
  TlsServerHandshake,
  TlsStream,
  encodeTlsCertificateChainMessage,
  parseTlsCertificateChain,
} from "@modelscript/std/http";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Regex } from "@modelscript/std/regex";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

class MemOut implements OutputStream {
  buf: ByteBuffer;

  constructor(cap: isize = 1024) {
    this.buf = new ByteBuffer(cap);
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (len == 0) return 0;
    this.buf.writeBytes(data, len as isize);
    return len as i32;
  }

  flush(): void throws Error {}
}

class ChunkedIn implements InputStream {
  buf: ByteBuffer;
  pos: isize;
  chunkSize: isize;
  chunksRead: i32;
  totalChunks: i32;

  constructor(buf: ByteBuffer, chunkSize: isize) {
    this.buf = buf;
    this.pos = 0;
    this.chunkSize = chunkSize;
    this.chunksRead = 0;
    if (buf.len <= 0) {
      this.totalChunks = 0;
    } else {
      this.totalChunks = ((buf.len + chunkSize - 1) / chunkSize) as i32;
    }
  }

  read(out: u8*, len: usize): i32 throws Error {
    let rem = this.buf.len - this.pos;
    if (rem <= 0 || len == 0) return 0;
    let take = rem;
    if (this.chunkSize < take) take = this.chunkSize;
    if ((len as isize) < take) take = len as isize;
    unsafe {
      copyBytes(out as usize, (this.buf.data as usize) + (this.pos as usize), take as usize);
    }
    this.pos += take;
    if (take > 0) this.chunksRead += 1;
    return take as i32;
  }
}

function makeBuf(n: i32, seed: i32): ByteBuffer {
  let b = new ByteBuffer(n);
  for (let i: i32 = 0; i < n; i += 1) {
    b.writeByte((seed + i * 17) & 0xff);
  }
  return b;
}

function makeScalar32(v0: u8, v1: u8, v2: u8, v3: u8): ByteBuffer {
  let b = new ByteBuffer(32);
  for (let i: i32 = 0; i < 28; i += 1) b.writeByte((i * 3) & 0x7f);
  b.writeByte(v0 as i32);
  b.writeByte(v1 as i32);
  b.writeByte(v2 as i32);
  b.writeByte(v3 as i32);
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

export function test_p256_montgomery_fnmul_fninv(): i32 {
  arenaInit(16);
  // Test multiple distinct private keys, nonces, and messages exercising Montgomery fnMul & fnInv.
  let keys = new Vector<ByteBuffer>(3);
  keys.push(makeScalar32(0x01u8, 0x23u8, 0x45u8, 0x67u8));
  keys.push(makeScalar32(0xF0u8, 0xE1u8, 0xD2u8, 0xC3u8));
  keys.push(makeScalar32(0x9Au8, 0xBCu8, 0xDEu8, 0xF1u8));

  let nonces = new Vector<ByteBuffer>(3);
  nonces.push(makeScalar32(0x11u8, 0x22u8, 0x33u8, 0x44u8));
  nonces.push(makeScalar32(0xAAu8, 0xBBu8, 0xCCu8, 0xDDu8));
  nonces.push(makeScalar32(0x77u8, 0x66u8, 0x55u8, 0x44u8));

  let pub0 = new ByteBuffer(65);
  pub0.len = 65;

  for (let i: isize = 0; i < 3; i += 1) {
    let priv = keys.get(i);
    let k = nonces.get(i);
    let pubKey = new ByteBuffer(65);
    pubKey.len = 65;
    let digest = new ByteBuffer(32);
    digest.len = 32;
    let badDigest = new ByteBuffer(32);
    badDigest.len = 32;
    let rBuf = new ByteBuffer(32);
    let sBuf = new ByteBuffer(32);
    rBuf.len = 32;
    sBuf.len = 32;
    let msg = makeBuf(48, (i as i32) * 31 + 5);
    let badMsg = makeBuf(48, (i as i32) * 31 + 6);

    unsafe {
      if (!p256PublicKeyFromPrivate(priv.data, pubKey.data)) return 1 + (i as i32) * 10;
      if (i == 0) copyBytes(pub0.data as usize, pubKey.data as usize, 65);
      sha256(msg.data, msg.len, digest.data);
      sha256(badMsg.data, badMsg.len, badDigest.data);
      if (!p256SignDeterministic(priv.data, digest.data, k.data, rBuf.data, sBuf.data)) return 2 + (i as i32) * 10;
      if (!p256Verify(pubKey.data, digest.data, rBuf.data, sBuf.data)) return 3 + (i as i32) * 10;
      if (p256Verify(pubKey.data, badDigest.data, rBuf.data, sBuf.data)) return 4 + (i as i32) * 10;
      if (i > 0 && p256Verify(pub0.data, digest.data, rBuf.data, sBuf.data)) return 5 + (i as i32) * 10;
    }
  }
  return 0;
}

export function test_tls_connect_with_roots_and_chain(): i32 {
  arenaInit(16);
  try {
    let rootBlocks = parsePem(rootCertPem());
    let leafBlocks = parsePem(leafCertPem());
    if (rootBlocks.len != 1 || leafBlocks.len != 1) return 1;
    let rootDer = rootBlocks.get(0).data;
    let leafDer = leafBlocks.get(0).data;
    let rootCert = parseX509Der(rootDer.data, rootDer.len);
    let _leafCert = parseX509Der(leafDer.data, leafDer.len);

    // 1. Certificate chain codec round-trip (2 entries).
    let chainDer = new Vector<ByteBuffer>(2);
    chainDer.push(leafDer);
    chainDer.push(rootDer);
    let encodedChain = encodeTlsCertificateChainMessage(chainDer);
    let decodedChain = parseTlsCertificateChain(encodedChain.data, encodedChain.len);
    if (assertEqual(decodedChain.len, 2 as isize) != 0) return 2;
    if (!decodedChain.get(0).toView().equals(leafDer.toView())) return 3;
    if (!decodedChain.get(1).toView().equals(rootDer.toView())) return 4;

    // 2. processCertificateWithRoots verifies chain + hostname + validity, rejects wrong root & wrong host.
    let cPriv = makeBuf(32, 0x11);
    let cRand = makeBuf(32, 0x22);
    let sPriv = makeBuf(32, 0x33);
    let sRand = makeBuf(32, 0x44);

    let cHs = new TlsClientHandshake(cPriv.data, cRand.data, "example.modelscript.org");
    let sHs = new TlsServerHandshake(sPriv.data, sRand.data);
    let ch = cHs.startClientHello();
    sHs.processClientHello(ch);
    let sh = sHs.buildServerHello();
    cHs.processServerHello(sh);
    let ee = sHs.buildEncryptedExtensions();
    cHs.processEncryptedExtensions(ee);
    let certRec = sHs.buildCertificateChain(chainDer);

    let t2027 = parseX509TimeUnix("20270101000000Z");
    let roots = new Vector<X509Cert>(1);
    roots.push(rootCert);

    // Wrong hostname must throw.
    let badHostThrew = false;
    try {
      let cHsBad = new TlsClientHandshake(cPriv.data, cRand.data, "wrong.example.org");
      let _ch2 = cHsBad.startClientHello();
      cHsBad.processServerHello(sh);
      cHsBad.processEncryptedExtensions(ee);
      cHsBad.processCertificateWithRoots(certRec, roots, "wrong.example.org", t2027);
    } catch (_e) {
      badHostThrew = true;
    }
    if (!badHostThrew) return 5;

    // Empty/untrusted roots must throw.
    let badRootThrew = false;
    try {
      let emptyRoots = new Vector<X509Cert>(0);
      let cHsBad2 = new TlsClientHandshake(cPriv.data, cRand.data, "example.modelscript.org");
      let _ch3 = cHsBad2.startClientHello();
      cHsBad2.processServerHello(sh);
      cHsBad2.processEncryptedExtensions(ee);
      cHsBad2.processCertificateWithRoots(certRec, emptyRoots, "example.modelscript.org", t2027);
    } catch (_e) {
      badRootThrew = true;
    }
    if (!badRootThrew) return 6;

    // Valid chain + trusted root succeeds.
    cHs.processCertificateWithRoots(certRec, roots, "example.modelscript.org", t2027);

    // 3. TlsServerHandshake.buildCertificateVerifyEcdsaP256 emits a valid encrypted record.
    let ecdsaPriv = makeScalar32(0x12u8, 0x34u8, 0x56u8, 0x78u8);
    let ecdsaK = makeScalar32(0x09u8, 0x0Au8, 0x0Bu8, 0x0Cu8);
    let cvEcdsa = sHs.buildCertificateVerifyEcdsaP256(ecdsaPriv.data, ecdsaK.data);
    if (cvEcdsa.len <= 16) return 7;

    // 4. TlsStream.connectWithRoots rejects invalid cert signature cleanly over paired stream.
    let sOut = new MemOut(2048);
    let sHs2 = new TlsServerHandshake(sPriv.data, sRand.data);
    let cHs2 = new TlsClientHandshake(cPriv.data, cRand.data, "example.modelscript.org");
    let ch2 = cHs2.startClientHello();
    sHs2.processClientHello(ch2);
    let sh2 = sHs2.buildServerHello();
    let ee2 = sHs2.buildEncryptedExtensions();
    let cert2 = sHs2.buildCertificateChain(chainDer);
    let cv2 = sHs2.buildCertificateVerify(makeBuf(32, 0x55).data); // wrong key vs leaf cert
    let sf2 = sHs2.buildServerFinished();
    sOut.buf.writeBytes(sh2.data, sh2.len);
    sOut.buf.writeBytes(ee2.data, ee2.len);
    sOut.buf.writeBytes(cert2.data, cert2.len);
    sOut.buf.writeBytes(cv2.data, cv2.len);
    sOut.buf.writeBytes(sf2.data, sf2.len);

    let clientIn = new ChunkedIn(sOut.buf, 64);
    let clientOut = new MemOut(512);
    let cvFailThrew = false;
    try {
      let _st = TlsStream.connectWithRoots(
        clientIn,
        clientOut,
        TlsConfig.defaults("example.modelscript.org"),
        cPriv.data,
        cRand.data,
        roots,
        t2027
      );
    } catch (_e) {
      cvFailThrew = true;
    }
    if (!cvFailThrew) return 8;

    // 5. TlsStream.connectWithSystemRoots smoke test on empty transport (must throw cleanly).
    let sysThrew = false;
    try {
      let emptyIn = new ChunkedIn(new ByteBuffer(0), 64);
      let emptyOut = new MemOut(64);
      let _st2 = TlsStream.connectWithSystemRoots(emptyIn, emptyOut, "example.modelscript.org", t2027);
    } catch (_e) {
      sysThrew = true;
    }
    if (!sysThrew) return 9;

    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_pull_streaming_inflate_and_gzip(): i32 {
  arenaInit(32);
  // Build >96 KiB of varied + repetitive payload spanning multiple 32 KiB encoder blocks.
  let payload = new ByteBuffer(98304);
  for (let i: i32 = 0; i < 98304; i += 1) {
    let b = ((i * 3) + (i / 137)) & 0x7f;
    if ((i & 255) < 192) b = 65 + (i & 15);
    payload.writeByte(b);
  }

  try {
    // 1. Raw DEFLATE pull-streaming check.
    let defOut = new MemOut(16384);
    let defEnc = new DeflateEncoder(defOut);
    defEnc.write(payload.data, payload.len as usize);
    defEnc.finish();

    // Use small chunk size (256 bytes) so reading first 1024 output bytes pulls only a prefix.
    let defIn = new ChunkedIn(defOut.buf, 256);
    let inf = new InflateDecoder(defIn);
    let firstPtr: u8* = 0 as u8*;
    unsafe { firstPtr = alloc(1024) as u8*; }
    let firstN = inf.read(firstPtr, 1024);
    if (firstN <= 0) return 1;
    if (defIn.chunksRead >= defIn.totalChunks) return 2;

    let restoredDef = new ByteBuffer(payload.len);
    restoredDef.writeBytes(firstPtr, firstN as isize);
    let restDef = inf.readAll();
    restoredDef.writeBytes(restDef.data, restDef.len);
    if (restoredDef.len != payload.len) return 3;
    unsafe {
      for (let i: isize = 0; i < payload.len; i += 1) {
        if (restoredDef.data[i] != payload.data[i]) return 4;
      }
    }

    // 2. Gzip pull-streaming check.
    let gzOut = new MemOut(16384);
    let gzEnc = new GzipEncoder(gzOut);
    gzEnc.write(payload.data, payload.len as usize);
    gzEnc.finish();

    let gzIn = new ChunkedIn(gzOut.buf, 256);
    let gzDec = new GzipDecoder(gzIn);
    let gzFirstN = gzDec.read(firstPtr, 1024);
    if (gzFirstN <= 0) return 5;
    if (gzIn.chunksRead >= gzIn.totalChunks) return 6;

    let restoredGz = new ByteBuffer(payload.len);
    restoredGz.writeBytes(firstPtr, gzFirstN as isize);
    let restGz = gzDec.readAll();
    restoredGz.writeBytes(restGz.data, restGz.len);
    if (restoredGz.len != payload.len) return 7;
    unsafe {
      for (let i: isize = 0; i < payload.len; i += 1) {
        if (restoredGz.data[i] != payload.data[i]) return 8;
      }
    }

    // 3. Corrupted gzip CRC32 trailer must throw ErrorKind.InvalidInput.
    let corrupt = new ByteBuffer(gzOut.buf.len);
    corrupt.writeBytes(gzOut.buf.data, gzOut.buf.len);
    unsafe {
      corrupt.data[corrupt.len - 8] = corrupt.data[corrupt.len - 8] ^ 0xFFu8;
    }
    let badCrc = false;
    try {
      let cIn = new ChunkedIn(corrupt, 256);
      let cDec = new GzipDecoder(cIn);
      let _d = cDec.readAll();
    } catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badCrc = true;
    }
    if (!badCrc) return 9;

    // 4. Corrupted gzip ISIZE trailer must throw ErrorKind.InvalidInput.
    let corruptSize = new ByteBuffer(gzOut.buf.len);
    corruptSize.writeBytes(gzOut.buf.data, gzOut.buf.len);
    unsafe {
      corruptSize.data[corruptSize.len - 1] = corruptSize.data[corruptSize.len - 1] ^ 0x01u8;
    }
    let badSize = false;
    try {
      let sIn = new ChunkedIn(corruptSize, 256);
      let sDec = new GzipDecoder(sIn);
      let _d2 = sDec.readAll();
    } catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badSize = true;
    }
    if (!badSize) return 10;

    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_utf8_multibyte_regex_char_classes(): i32 {
  arenaInit(16);
  try {
    // Greek range [α-ω]+
    let reGreek = Regex.compile("[α-ω]+");
    let greekText: String = "123 αβγ xyz δεζ";
    if (assertTrue(reGreek.isMatch(greekText)) != 0) return 1;
    if (assertEqual(reGreek.find(greekText), 4) != 0) return 2;
    let gMatches = reGreek.findAll(greekText);
    if (assertEqual(gMatches.len, 2 as isize) != 0) return 3;
    if (!gMatches.get(0).groupText(greekText, 0).equals("αβγ")) return 4;
    if (!gMatches.get(1).groupText(greekText, 0).equals("δεζ")) return 5;
    let gRepl = reGreek.replaceAll(greekText, "G");
    if (!gRepl.equals("123 G xyz G")) return 6;

    // Arabic range [أ-ي]+
    let reArabic = Regex.compile("[أ-ي]+");
    let arText: String = "id:مرحبا!";
    if (assertTrue(reArabic.isMatch(arText)) != 0) return 7;
    let aMatches = reArabic.findAll(arText);
    if (assertEqual(aMatches.len, 1 as isize) != 0) return 8;
    if (!aMatches.get(0).groupText(arText, 0).equals("مرحبا")) return 9;

    // Explicit multi-byte set [éè]
    let reAcc = Regex.compile("[éè]");
    let frText: String = "café et père";
    let fMatches = reAcc.findAll(frText);
    if (assertEqual(fMatches.len, 2 as isize) != 0) return 10;
    if (!fMatches.get(0).groupText(frText, 0).equals("é")) return 11;
    if (!fMatches.get(1).groupText(frText, 0).equals("è")) return 12;

    // Negated multi-byte class [^α-ω]+
    let reNotGreek = Regex.compile("[^α-ω]+");
    let ngText: String = "αβ12γ";
    let ngMatches = reNotGreek.findAll(ngText);
    if (assertEqual(ngMatches.len, 1 as isize) != 0) return 13;
    if (!ngMatches.get(0).groupText(ngText, 0).equals("12")) return 14;

    // Non-matching ASCII text
    if (assertFalse(reGreek.isMatch("hello 123")) != 0) return 15;
    return 0;
  } catch (_e) {
    return 99;
  }
}
