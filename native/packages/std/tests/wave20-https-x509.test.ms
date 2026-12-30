// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 20 tests: X.509 Ed25519 signature & chain verification, TlsConfig,
// TlsClientHandshake.verifyServerCert, TlsStream (InputStream + OutputStream),
// and HTTPS client helpers (`httpRequestOverTls`, `httpsGet`, `httpsPost`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { constantTimeEqual } from "@modelscript/std/crypto";
import {
  X509Cert,
  parseX509Der,
  parseX509Pem,
  verifyX509Chain,
  verifyX509Ed25519,
} from "@modelscript/std/crypto/x509";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { httpRequestOverTls, httpsGet, httpsPost } from "@modelscript/std/http/client";
import { HttpHeader } from "@modelscript/std/http/headers";
import { HttpRequest, parseHttpRequest } from "@modelscript/std/http/request";
import { HttpResponse, formatHttpResponse } from "@modelscript/std/http/response";
import {
  TlsClientHandshake,
  TlsConfig,
  TlsContentType,
  TlsServerHandshake,
  TlsStream,
} from "@modelscript/std/http/tls";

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

function decodeHexBuf(hex: u8*): ByteBuffer {
  let n = cstrLen(hex);
  let byteLen = n / 2;
  let out = new ByteBuffer(byteLen if byteLen > 0 else 1);
  for (let i: isize = 0; i < byteLen; i += 1) {
    unsafe { out.writeByte((hexNibble(hex[i * 2]) << 4) | hexNibble(hex[i * 2 + 1])); }
  }
  return out;
}

function makeBuf32(seed: i32): ByteBuffer {
  let b = new ByteBuffer(32);
  for (let i: i32 = 0; i < 32; i += 1) {
    b.writeByte((seed + i * 7) & 0xff);
  }
  return b;
}

// OpenSSL 3.5.10 generated Ed25519 Root CA -> Leaf chain (verified with `openssl verify`).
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

function evilCertPem(): String {
  let p = new ByteBuffer(512);
  p.writeString("-----BEGIN CERTIFICATE-----\n" as u8*);
  p.writeString("MIIBVzCCAQmgAwIBAgIUWkdWBPtSMn862nBdNleD8aP4fXgwBQYDK2VwMCExHzAd\n" as u8*);
  p.writeString("BgNVBAMMFlVudHJ1c3RlZCBUZXN0IFJvb3QgQ0EwHhcNMjYxMjIxMDg1MTUzWhcN\n" as u8*);
  p.writeString("MzYxMjE4MDg1MTUzWjAhMR8wHQYDVQQDDBZVbnRydXN0ZWQgVGVzdCBSb290IENB\n" as u8*);
  p.writeString("MCowBQYDK2VwAyEAFOQbahaAnVYtKqYv42qVfEcXvGIMtYhcQgyaIV16NqOjUzBR\n" as u8*);
  p.writeString("MB0GA1UdDgQWBBTqNPbyqVnw9L4lYkV/nkzpLRx2IjAfBgNVHSMEGDAWgBTqNPby\n" as u8*);
  p.writeString("qVnw9L4lYkV/nkzpLRx2IjAPBgNVHRMBAf8EBTADAQH/MAUGAytlcANBAFUab5kZ\n" as u8*);
  p.writeString("Sz5SyASv+fViD8RLQhsaGN2q6HiEaZGmG6bW/tmjROi/EhfAD8gdYbdkJn5Gkar2\n" as u8*);
  p.writeString("AF3OgPjxTHH+OgE=\n" as u8*);
  p.writeString("-----END CERTIFICATE-----\n" as u8*);
  return p.toView();
}

function leafCertDer(): ByteBuffer {
  return decodeHexBuf(
    "308201783082012aa003020102021439e937c2f270142ba043aed5a7c5684dbadd5497300506032b657030233121301f06035504030c184d6f64656c536372697074205465737420526f6f74204341301e170d3236313232313038353135335a170d3336313231383038353135335a30223120301e06035504030c176578616d706c652e6d6f64656c7363726970742e6f7267302a300506032b6570032100579e090522d56d582ffa26711629d99d5b2201d8c618c34150980c725c4750bea371306f30090603551d130402300030220603551d11041b301982176578616d706c652e6d6f64656c7363726970742e6f7267301d0603551d0e04160414d3bac16c24beeb996c8f94d6ffe5b81afaf1afc0301f0603551d23041830168014ac14fa68b73c582b6435e4eb920aeede047ccc2b300506032b6570034100ad8d4d8044e85203c9c1b6e76b11cdc85f0045c73753b0eee20208e8aa2ead105c0f586b2a330c4b40b51ac5278dca564d84d9c8a86071724023b99f00854905" as u8*
  );
}

// ---------- In-Memory Bidirectional Pipe & Reactive TLS Server Transport ----------

class MemoryPipe implements InputStream, OutputStream {
  buf: ByteBuffer;
  pos: isize;

  constructor() {
    this.buf = new ByteBuffer(256);
    this.pos = 0;
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (len > 0) {
      this.buf.writeBytes(data, len as isize);
    }
    return len as i32;
  }

  flush(): void throws Error {}

  read(buffer: u8*, len: usize): i32 throws Error {
    let avail = this.buf.len - this.pos;
    if (avail <= 0 || len == 0) {
      return 0;
    }
    let take = len as isize;
    if (take > avail) {
      take = avail;
    }
    copyBytes(buffer as usize, (this.buf.data as usize) + (this.pos as usize), take as usize);
    this.pos += take;
    return take as i32;
  }

  reset(): void {
    this.buf = new ByteBuffer(256);
    this.pos = 0;
  }
}

// Reactive single-threaded TLS 1.3 + HTTP/1.1 mock server implementing InputStream/OutputStream
// so `TlsStream.connect` and `httpsGet`/`httpsPost`/`httpRequestOverTls` execute end-to-end
// over the real record framing and AEAD wire format without threads.
class MockHttpsTransport implements InputStream, OutputStream {
  private serverHs: TlsServerHandshake;
  private c2s: MemoryPipe;
  private s2c: MemoryPipe;
  private serverTls: TlsStream?;
  private phase: i32; // 0=await CH, 1=await CF, 2=app data
  private responseStatus: i32;
  private responseReason: String;
  private responseContentType: String;
  private responseBody: String;
  private capturedRawReq: ByteBuffer;
  private capturedCiphertext: ByteBuffer;
  private responseSent: bool;

  constructor(
    serverPriv32: u8*,
    serverRand32: u8*,
    status: i32,
    reason: String,
    contentType: String,
    body: String
  ) {
    this.serverHs = new TlsServerHandshake(serverPriv32, serverRand32);
    this.c2s = new MemoryPipe();
    this.s2c = new MemoryPipe();
    this.serverTls = null;
    this.phase = 0;
    this.responseStatus = status;
    this.responseReason = reason;
    this.responseContentType = contentType;
    this.responseBody = body;
    this.capturedRawReq = new ByteBuffer(256);
    this.capturedCiphertext = new ByteBuffer(256);
    this.responseSent = false;
  }

  private pump(): void throws Error {
    if (this.phase == 0 && this.c2s.buf.len > this.c2s.pos) {
      unsafe {
        let ch = new ByteBuffer(this.c2s.buf.len - this.c2s.pos);
        ch.writeBytes(
          ((this.c2s.buf.data as usize) + (this.c2s.pos as usize)) as u8*,
          this.c2s.buf.len - this.c2s.pos
        );
        this.c2s.pos = this.c2s.buf.len;
        this.serverHs.processClientHello(ch);
      }
      let sh = this.serverHs.buildServerHello();
      let ee = this.serverHs.buildEncryptedExtensions();
      let sf = this.serverHs.buildServerFinished();
      this.s2c.write(sh.data, sh.len as usize);
      this.s2c.write(ee.data, ee.len as usize);
      this.s2c.write(sf.data, sf.len as usize);
      this.phase = 1;
      return;
    }

    if (this.phase == 1 && this.c2s.buf.len > this.c2s.pos) {
      unsafe {
        let cf = new ByteBuffer(this.c2s.buf.len - this.c2s.pos);
        cf.writeBytes(
          ((this.c2s.buf.data as usize) + (this.c2s.pos as usize)) as u8*,
          this.c2s.buf.len - this.c2s.pos
        );
        this.c2s.pos = this.c2s.buf.len;
        this.serverHs.processClientFinished(cf);
      }
      this.serverTls = new TlsStream(
        this.serverHs.clientAppCipher(),
        this.serverHs.serverAppCipher(),
        this.c2s,
        this.s2c
      );
      this.phase = 2;
      return;
    }

    if (this.phase == 2 && !this.responseSent && this.c2s.buf.len > this.c2s.pos) {
      let st = this.serverTls;
      if (st == null) return;
      unsafe {
        // Save encrypted wire bytes to prove plaintext is not sent in the clear.
        this.capturedCiphertext.writeBytes(
          ((this.c2s.buf.data as usize) + (this.c2s.pos as usize)) as u8*,
          this.c2s.buf.len - this.c2s.pos
        );
      }
      unsafe {
        let chunk = alloc(4096) as u8*;
        let n = st.read(chunk, 4096);
        if (n > 0) {
          this.capturedRawReq.writeBytes(chunk, n as isize);
      }
      }
      let hdrs = new Vector<HttpHeader>(2);
      hdrs.push(HttpHeader {
        name: sv("Content-Type" as u8*),
        value: this.responseContentType,
      });
      let res = HttpResponse {
        statusCode: this.responseStatus,
        reason: this.responseReason,
        version: sv("HTTP/1.1" as u8*),
        headers: hdrs,
        body: this.responseBody,
      };
      let wire = formatHttpResponse(res);
      st.write(wire.data, wire.len as usize);
      st.close();
      this.responseSent = true;
    }
  }

  write(data: u8*, len: usize): i32 throws Error {
    let n = this.c2s.write(data, len);
    return n;
  }

  flush(): void throws Error {
    this.pump();
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    if (this.s2c.buf.len <= this.s2c.pos) {
      this.pump();
    }
    return this.s2c.read(buffer, len);
  }

  capturedRequest(): String {
    return this.capturedRawReq.toView();
  }

  capturedWireCiphertext(): String {
    return this.capturedCiphertext.toView();
  }

  serverSni(): String {
    return this.serverHs.serverName();
  }
}

// ---------- Tests ----------

export function test_x509_ed25519_verify_and_tamper_rejection(): i32 {
  arenaInit(64);

  let root = parseX509Pem(rootCertPem()) catch (_e) { return 1; };
  let leaf = parseX509Pem(leafCertPem()) catch (_e) { return 2; };
  let evil = parseX509Pem(evilCertPem()) catch (_e) { return 3; };

  let expRootPub = decodeHexBuf("f34aa5157fefd507ad4d4c399b5a6f505ed231c8b0c52db396e0b5219b157daa" as u8*);
  if (root.publicKey.len != 32 || !constantTimeEqual(root.publicKey.data, expRootPub.data, 32)) {
    return 4;
  }
  if (root.tbsBytes.len <= 0 || root.signatureBytes.len != 64) return 5;
  if (leaf.tbsBytes.len <= 0 || leaf.signatureBytes.len != 64) return 6;
  if (!leaf.issuerCn.equals(sv("ModelScript Test Root CA" as u8*))) return 7;
  if (!leaf.subjectCn.equals(sv("example.modelscript.org" as u8*))) return 8;

  // Real OpenSSL self-signed root and CA-signed leaf must verify.
  if (!verifyX509Ed25519(root, root.publicKey.data)) return 9;
  if (!verifyX509Ed25519(leaf, root.publicKey.data)) return 10;
  if (!verifyX509Ed25519(evil, evil.publicKey.data)) return 11;

  // Wrong issuer public key must be rejected.
  if (verifyX509Ed25519(leaf, evil.publicKey.data)) return 12;
  if (verifyX509Ed25519(leaf, leaf.publicKey.data)) return 13;

  // Null issuer key must be rejected.
  if (verifyX509Ed25519(leaf, 0 as u8*)) return 14;

  // Tampered TBS bytes must be rejected.
  let badTbs = new ByteBuffer(leaf.tbsBytes.len);
  badTbs.writeBytes(leaf.tbsBytes.data, leaf.tbsBytes.len);
  unsafe { badTbs.data[badTbs.len - 1] = badTbs.data[badTbs.len - 1] ^ 0x01u8; }
  let leafTamperedTbs = X509Cert {
    version: leaf.version,
    serial: leaf.serial,
    signatureOid: leaf.signatureOid,
    issuerCn: leaf.issuerCn,
    subjectCn: leaf.subjectCn,
    notBefore: leaf.notBefore,
    notAfter: leaf.notAfter,
    spkiOid: leaf.spkiOid,
    publicKey: leaf.publicKey,
    tbsBytes: badTbs,
    signatureBytes: leaf.signatureBytes,
    isCa: leaf.isCa,
    hasBasicConstraints: leaf.hasBasicConstraints,
    sanDnsNames: leaf.sanDnsNames,
  };
  if (verifyX509Ed25519(leafTamperedTbs, root.publicKey.data)) return 15;

  // Tampered signature bytes must be rejected.
  let badSig = new ByteBuffer(leaf.signatureBytes.len);
  badSig.writeBytes(leaf.signatureBytes.data, leaf.signatureBytes.len);
  unsafe { badSig.data[0] = badSig.data[0] ^ 0x80u8; }
  let leafTamperedSig = X509Cert {
    version: leaf.version,
    serial: leaf.serial,
    signatureOid: leaf.signatureOid,
    issuerCn: leaf.issuerCn,
    subjectCn: leaf.subjectCn,
    notBefore: leaf.notBefore,
    notAfter: leaf.notAfter,
    spkiOid: leaf.spkiOid,
    publicKey: leaf.publicKey,
    tbsBytes: leaf.tbsBytes,
    signatureBytes: badSig,
    isCa: leaf.isCa,
    hasBasicConstraints: leaf.hasBasicConstraints,
    sanDnsNames: leaf.sanDnsNames,
  };
  if (verifyX509Ed25519(leafTamperedSig, root.publicKey.data)) return 16;

  // Wrong OID must be rejected.
  let leafBadOid = X509Cert {
    version: leaf.version,
    serial: leaf.serial,
    signatureOid: sv("1.2.840.113549.1.1.11" as u8*),
    issuerCn: leaf.issuerCn,
    subjectCn: leaf.subjectCn,
    notBefore: leaf.notBefore,
    notAfter: leaf.notAfter,
    spkiOid: leaf.spkiOid,
    publicKey: leaf.publicKey,
    tbsBytes: leaf.tbsBytes,
    signatureBytes: leaf.signatureBytes,
    isCa: leaf.isCa,
    hasBasicConstraints: leaf.hasBasicConstraints,
    sanDnsNames: leaf.sanDnsNames,
  };
  if (verifyX509Ed25519(leafBadOid, root.publicKey.data)) return 17;

  // Wrong key length (31 bytes) must be rejected.
  let shortKey = new ByteBuffer(31);
  shortKey.writeBytes(leaf.publicKey.data, 31);
  let leafShortKey = X509Cert {
    version: leaf.version,
    serial: leaf.serial,
    signatureOid: leaf.signatureOid,
    issuerCn: leaf.issuerCn,
    subjectCn: leaf.subjectCn,
    notBefore: leaf.notBefore,
    notAfter: leaf.notAfter,
    spkiOid: leaf.spkiOid,
    publicKey: shortKey,
    tbsBytes: leaf.tbsBytes,
    signatureBytes: leaf.signatureBytes,
    isCa: leaf.isCa,
    hasBasicConstraints: leaf.hasBasicConstraints,
    sanDnsNames: leaf.sanDnsNames,
  };
  if (verifyX509Ed25519(leafShortKey, root.publicKey.data)) return 18;

  // Wrong signature length (63 bytes) must be rejected.
  let shortSig = new ByteBuffer(63);
  shortSig.writeBytes(leaf.signatureBytes.data, 63);
  let leafShortSig = X509Cert {
    version: leaf.version,
    serial: leaf.serial,
    signatureOid: leaf.signatureOid,
    issuerCn: leaf.issuerCn,
    subjectCn: leaf.subjectCn,
    notBefore: leaf.notBefore,
    notAfter: leaf.notAfter,
    spkiOid: leaf.spkiOid,
    publicKey: leaf.publicKey,
    tbsBytes: leaf.tbsBytes,
    signatureBytes: shortSig,
    isCa: leaf.isCa,
    hasBasicConstraints: leaf.hasBasicConstraints,
    sanDnsNames: leaf.sanDnsNames,
  };
  if (verifyX509Ed25519(leafShortSig, root.publicKey.data)) return 19;

  // TlsClientHandshake.verifyServerCert parses DER and verifies against issuer key.
  let hs = new TlsClientHandshake(
    makeBuf32(0x11).data,
    makeBuf32(0x22).data,
    sv("example.modelscript.org" as u8*)
  );
  let der = leafCertDer();
  if (!hs.verifyServerCert(der.data, der.len, root.publicKey.data)) return 20;
  if (hs.verifyServerCert(der.data, der.len, evil.publicKey.data)) return 21;
  if (hs.verifyServerCert(der.data, 10, root.publicKey.data)) return 22;

  return 0;
}

export function test_x509_chain_verification(): i32 {
  arenaInit(64);

  let root = parseX509Pem(rootCertPem()) catch (_e) { return 1; };
  let leaf = parseX509Pem(leafCertPem()) catch (_e) { return 2; };
  let evil = parseX509Pem(evilCertPem()) catch (_e) { return 3; };

  // 2-cert chain [leaf, root] anchored at trusted root must succeed.
  let fullChain = new Vector<X509Cert>(2);
  fullChain.push(leaf);
  fullChain.push(root);
  if (!verifyX509Chain(fullChain, root)) return 4;

  // 1-cert chain [leaf] anchored directly at trusted root must succeed.
  let leafOnly = new Vector<X509Cert>(1);
  leafOnly.push(leaf);
  if (!verifyX509Chain(leafOnly, root)) return 5;

  // Untrusted root must be rejected.
  if (verifyX509Chain(fullChain, evil)) return 6;
  if (verifyX509Chain(leafOnly, evil)) return 7;

  // Non-self-signed trustedRoot must be rejected.
  if (verifyX509Chain(leafOnly, leaf)) return 8;

  // Empty chain must be rejected.
  let empty = new Vector<X509Cert>(1);
  if (verifyX509Chain(empty, root)) return 9;

  // Reversed chain [root, leaf] must be rejected.
  let reversed = new Vector<X509Cert>(2);
  reversed.push(root);
  reversed.push(leaf);
  if (verifyX509Chain(reversed, root)) return 10;

  return 0;
}

export function test_tls_stream_and_https_get_post(): i32 {
  arenaInit(64);

  let host = sv("example.modelscript.org" as u8*);
  let cfg = TlsConfig.defaults(host);
  if (!cfg.serverName.equals(host)) return 1;
  if (!cfg.verifyCertificates) return 2;
  if (cfg.trustedRoot != null) return 3;
  let rootCert = parseX509Pem(rootCertPem()) catch (_e) { return 50; };
  let cfgWithRoot = TlsConfig.withTrustedRoot(host, rootCert);
  let tr = cfgWithRoot.trustedRoot;
  if (tr == null) return 51;
  if (!tr.subjectCn.equals(sv("ModelScript Test Root CA" as u8*))) return 52;

  // 1) Full TLS 1.3 handshake via TlsStream.connect + httpsGet
  let getServer = new MockHttpsTransport(
    makeBuf32(0x5d).data,
    makeBuf32(0x90).data,
    200,
    sv("OK" as u8*),
    sv("application/json" as u8*),
    sv("{\"hello\":\"https\"}" as u8*)
  );
  let getTls = TlsStream.connect(
    getServer,
    getServer,
    cfg,
    makeBuf32(0x77).data,
    makeBuf32(0x10).data
  ) catch (_e) {
    return 4;
  };
  if (!getServer.serverSni().equals(host)) return 5;

  let getRes = httpsGet(getTls, host, sv("/api/hello" as u8*)) catch (_e) {
    return 6;
  };
  if (getRes.statusCode != 200) return 7;
  if (!getRes.body.equals(sv("{\"hello\":\"https\"}" as u8*))) return 8;

  let ctHdr = getRes.getHeader(sv("content-type" as u8*));
  if (ctHdr == null || !ctHdr.equals(sv("application/json" as u8*))) return 9;

  // Verify the server received a valid decrypted GET request.
  let parsedGet = parseHttpRequest(getServer.capturedRequest()) catch (_e) { return 10; };
  if (!parsedGet.method.equals(sv("GET" as u8*))) return 11;
  if (!parsedGet.target.equals(sv("/api/hello" as u8*))) return 12;
  let hostHdr = parsedGet.getHeader(sv("host" as u8*));
  if (hostHdr == null || !hostHdr.equals(host)) return 13;

  // Verify wire ciphertext does not leak plaintext HTTP request path.
  let wireGet = getServer.capturedWireCiphertext();
  if (wireGet.len == 0 || wireGet.find(sv("/api/hello" as u8*)) >= 0) return 14;

  // Writing after close must fail with BrokenPipe.
  getTls.close() catch (_e) { return 15; };
  let writeErr = 0;
  getTls.write("x" as u8*, 1) catch (e) { writeErr = e.kind; };
  if (writeErr != (ErrorKind.BrokenPipe as i32)) return 16;

  // 2) Full TLS 1.3 handshake + httpsPost with JSON body
  let postBody = sv("{\"value\":42}" as u8*);
  let postServer = new MockHttpsTransport(
    makeBuf32(0x63).data,
    makeBuf32(0xa1).data,
    201,
    sv("Created" as u8*),
    sv("text/plain" as u8*),
    sv("created-ok" as u8*)
  );
  let postTls = TlsStream.connect(
    postServer,
    postServer,
    cfg,
    makeBuf32(0x88).data,
    makeBuf32(0x21).data
  ) catch (_e) {
    return 17;
  };
  let postRes = httpsPost(
    postTls,
    host,
    sv("/api/items" as u8*),
    sv("application/json" as u8*),
    postBody
  ) catch (_e) {
    return 18;
  };
  if (postRes.statusCode != 201) return 19;
  if (!postRes.body.equals(sv("created-ok" as u8*))) return 20;

  let parsedPost = parseHttpRequest(postServer.capturedRequest()) catch (_e) { return 21; };
  if (!parsedPost.method.equals(sv("POST" as u8*))) return 22;
  if (!parsedPost.target.equals(sv("/api/items" as u8*))) return 23;
  if (!parsedPost.body.equals(postBody)) return 24;
  let postCt = parsedPost.getHeader(sv("content-type" as u8*));
  if (postCt == null || !postCt.equals(sv("application/json" as u8*))) return 25;

  // Verify wire ciphertext does not leak POST body.
  let wirePost = postServer.capturedWireCiphertext();
  if (wirePost.find(postBody) >= 0) return 26;

  // 3) httpRequestOverTls with explicit HttpRequest and custom header
  let reqServer = new MockHttpsTransport(
    makeBuf32(0x33).data,
    makeBuf32(0x44).data,
    200,
    sv("OK" as u8*),
    sv("text/plain" as u8*),
    sv("pong" as u8*)
  );
  let reqTls = TlsStream.connect(
    reqServer,
    reqServer,
    cfg,
    makeBuf32(0x55).data,
    makeBuf32(0x66).data
  ) catch (_e) {
    return 27;
  };
  let reqHdrs = new Vector<HttpHeader>(2);
  reqHdrs.push(HttpHeader { name: sv("Host" as u8*), value: host });
  reqHdrs.push(HttpHeader { name: sv("X-Trace" as u8*), value: sv("wave20" as u8*) });
  let req = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/ping" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: reqHdrs,
    body: sv("" as u8*),
  };
  let reqRes = httpRequestOverTls(reqTls, req) catch (_e) { return 28; };
  if (reqRes.statusCode != 200 || !reqRes.body.equals(sv("pong" as u8*))) return 29;
  let parsedCustom = parseHttpRequest(reqServer.capturedRequest()) catch (_e) { return 30; };
  let traceHdr = parsedCustom.getHeader(sv("x-trace" as u8*));
  if (traceHdr == null || !traceHdr.equals(sv("wave20" as u8*))) return 31;

  // 4) Verify TlsStream.accept completes a TLS 1.3 handshake cleanly over MemoryPipe
  let c2s = new MemoryPipe();
  let s2c = new MemoryPipe();
  let cHs = new TlsClientHandshake(makeBuf32(0x12).data, makeBuf32(0x34).data, host);
  let sHs = new TlsServerHandshake(makeBuf32(0x56).data, makeBuf32(0x78).data);
  let chRec = cHs.startClientHello() catch (_e) { return 32; };
  sHs.processClientHello(chRec) catch (_e) { return 33; };
  let shRec = sHs.buildServerHello() catch (_e) { return 34; };
  let eeRec = sHs.buildEncryptedExtensions() catch (_e) { return 35; };
  let sfRec = sHs.buildServerFinished() catch (_e) { return 36; };
  cHs.processServerHello(shRec) catch (_e) { return 37; };
  cHs.processEncryptedExtensions(eeRec) catch (_e) { return 38; };
  cHs.processServerFinished(sfRec) catch (_e) { return 39; };
  let cfRec = cHs.buildClientFinished() catch (_e) { return 40; };
  c2s.write(chRec.data, chRec.len as usize) catch (_e) { return 41; };
  c2s.write(cfRec.data, cfRec.len as usize) catch (_e) { return 42; };

  let accepted = TlsStream.accept(c2s, s2c, makeBuf32(0x56).data, makeBuf32(0x78).data) catch (_e) {
    return 43;
  };
  let cSrvCipher = cHs.serverAppCipher() catch (_e) { return 48; };
  let cCliCipher = cHs.clientAppCipher() catch (_e) { return 49; };
  let clientStream = new TlsStream(
    cSrvCipher,
    cCliCipher,
    s2c,
    c2s
  );
  let pingMsg = sv("encrypted-echo" as u8*);
  clientStream.write(pingMsg.data, pingMsg.len as usize) catch (_e) { return 44; };
  unsafe {
    let rx = alloc(64) as u8*;
    let rxLen = accepted.read(rx, 64) catch (_e) { return 45; };
    if (rxLen != (pingMsg.len as i32)) return 46;
    if (!String.new(rx as usize, rxLen as isize).equals(pingMsg)) return 47;
  }

  return 0;
}
