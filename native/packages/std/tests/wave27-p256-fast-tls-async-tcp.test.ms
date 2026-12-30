// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 27 regression tests:
// - Fast 64-bit schoolbook + FIPS 186-4 §D.2.3 NIST P-256 Solinas reduction & constant-time scalar mul
// - Known NIST P-256 1*G and 2*G vectors + sign/verify + TLS 1.3 CertificateVerify
// - verifyX509AgainstBundle multi-root dispatch (Ed25519 / ECDSA P-256)
// - AsyncTcpStream / AsyncTcpListener Reactor readiness integration
// - HttpServer read timeout configuration
import { Vector } from "@modelscript/std/coll/vector";
import {
  X509Cert,
  p256PublicKeyFromPrivate,
  p256SignDeterministic,
  p256Verify,
  sha256,
  verifyX509AgainstBundle,
} from "@modelscript/std/crypto";
import {
  HttpServer,
  encodeTlsCertificateVerifyEcdsaP256,
  verifyTlsCertificateVerifyEcdsaP256,
} from "@modelscript/std/http";
import { arenaInit } from "@modelscript/std/mem/arena";
import { AsyncTcpListener, AsyncTcpStream, TcpListener, TcpStream } from "@modelscript/std/net";
import { Reactor } from "@modelscript/std/sync";
import { Descriptor } from "@modelscript/std/sys/pal";
import { POLL_READ } from "@modelscript/std/sys/pal/poll";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

function setBeU256Small(buf: ByteBuffer, val: u8): void {
  for (let i: i32 = 0; i < 31; i += 1) buf.writeByte(0);
  buf.writeByte(val as i32);
}

export function test_p256_solinas_vectors_and_constant_time_mul(): i32 {
  arenaInit(16);
  // 1. priv = 1 -> G
  let priv1 = new ByteBuffer(32);
  setBeU256Small(priv1, 1u8);
  let pub1 = new ByteBuffer(65);
  pub1.len = 65;
  unsafe {
    if (!p256PublicKeyFromPrivate(priv1.data, pub1.data)) return 1;
    if (pub1.data[0] != 0x04u8) return 2;
    if (pub1.data[1] != 0x6Bu8 || pub1.data[2] != 0x17u8 || pub1.data[3] != 0xD1u8 || pub1.data[4] != 0xF2u8) {
      return 3;
    }
  }

  // 2. priv = 2 -> 2*G (NIST P-256 vector)
  // x: 7CF27B18 8D034F7E 8A523803 04B51AC3 C08969E2 77F21B35 A60B48FC 47669978
  // y: 07775510 DB8ED040 293D9AC6 9F7430DB BA7DADE6 3CE98229 9E04B79D 227873D1
  let priv2 = new ByteBuffer(32);
  setBeU256Small(priv2, 2u8);
  let pub2 = new ByteBuffer(65);
  pub2.len = 65;
  unsafe {
    if (!p256PublicKeyFromPrivate(priv2.data, pub2.data)) return 4;
    if (pub2.data[0] != 0x04u8) return 5;
    if (pub2.data[1] != 0x7Cu8 || pub2.data[2] != 0xF2u8 || pub2.data[3] != 0x7Bu8 || pub2.data[4] != 0x18u8) {
      return 6;
    }
    if (pub2.data[29] != 0x47u8 || pub2.data[30] != 0x66u8 || pub2.data[31] != 0x99u8 || pub2.data[32] != 0x78u8) {
      return 7;
    }
    if (pub2.data[33] != 0x07u8 || pub2.data[34] != 0x77u8 || pub2.data[35] != 0x55u8 || pub2.data[36] != 0x10u8) {
      return 8;
    }
    if (pub2.data[61] != 0x22u8 || pub2.data[62] != 0x78u8 || pub2.data[63] != 0x73u8 || pub2.data[64] != 0xD1u8) {
      return 9;
    }
  }

  // 3. Sign + verify + TLS 1.3 CertificateVerify round-trip.
  let priv = new ByteBuffer(32);
  setBeU256Small(priv, 123u8);
  let k = new ByteBuffer(32);
  setBeU256Small(k, 45u8);
  let pubKey = new ByteBuffer(65);
  pubKey.len = 65;
  let digest = new ByteBuffer(32);
  digest.len = 32;
  let rBuf = new ByteBuffer(32);
  let sBuf = new ByteBuffer(32);
  rBuf.len = 32;
  sBuf.len = 32;
  unsafe {
    if (!p256PublicKeyFromPrivate(priv.data, pubKey.data)) return 10;
    sha256("solinas-fast-p256".data, 17, digest.data);
    if (!p256SignDeterministic(priv.data, digest.data, k.data, rBuf.data, sBuf.data)) return 11;
    if (!p256Verify(pubKey.data, digest.data, rBuf.data, sBuf.data)) return 12;
  }

  let th = new ByteBuffer(32);
  th.len = 32;
  unsafe { sha256("wave27-th".data, 9, th.data); }
  try {
    let cv = encodeTlsCertificateVerifyEcdsaP256(priv.data, k.data, th.data);
    let ok = verifyTlsCertificateVerifyEcdsaP256(cv.data, cv.len, pubKey.data, th.data);
    if (assertTrue(ok) != 0) return 13;
  } catch (_e) {
    return 99;
  }

  // 4. Empty root bundle rejects safely.
  let emptyChain = new Vector<X509Cert>(0);
  let emptyRoots = new Vector<X509Cert>(0);
  if (verifyX509AgainstBundle(emptyChain, emptyRoots)) return 14;
  return 0;
}

function fakeTask(_ctx: usize): bool {
  return true;
}

function fakeBatchPoll(fdsPtr: usize, count: i32, _timeoutMs: i32): i32 {
  unsafe {
    for (let i: i32 = 0; i < count; i += 1) {
      let slot = fdsPtr + (i as usize) * 8;
      let fd = load<i32>(slot);
      if (fd == 42 || fd == 43) {
        store<i16>(slot + 6, POLL_READ as i16);
      }
    }
  }
  return count;
}

export function test_async_tcp_and_http_server_timeout(): i32 {
  arenaInit(16);
  let reactor = new Reactor();
  reactor.setBatchPollBackend(fakeBatchPoll);
  let t1 = reactor.executor.spawn(fakeTask, 0);
  let t2 = reactor.executor.spawn(fakeTask, 0);

  let s = new TcpStream((-1) as Descriptor);
  let l = new TcpListener((-1) as Descriptor);
  let astream = new AsyncTcpStream(s, reactor);
  let al = new AsyncTcpListener(l, reactor);
  if (assertEqual(astream.rawFd(), -1) != 0) return 1;
  if (assertEqual(al.rawFd(), -1) != 0) return 2;

  // Test interest registration/cancellation via Reactor.
  let ir = reactor.registerInterest(42, 1, reactor.executor.waker(t1));
  let ia = reactor.registerInterest(43, 1, reactor.executor.waker(t2));
  let woken = reactor.pollOs(1000000 as u64);
  if (assertEqual(woken, 2) != 0) return 3;
  astream.cancelInterest(ir);
  al.cancelInterest(ia);
  if (assertEqual(reactor.interestCount() as i32, 0) != 0) return 4;

  // HttpServer read timeout getter/setter.
  let srv = new HttpServer(l);
  if (assertEqual(srv.getReadTimeoutMs(), 0) != 0) return 5;
  srv.setReadTimeoutMs(2500);
  if (assertEqual(srv.getReadTimeoutMs(), 2500) != 0) return 6;
  srv.setReadTimeoutMs(-10);
  if (assertEqual(srv.getReadTimeoutMs(), 0) != 0) return 7;
  return 0;
}
