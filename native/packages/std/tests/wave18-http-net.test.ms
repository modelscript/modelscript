// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 tests: WebSocket (RFC 6455), TLS 1.3 (RFC 8446), DNS PAL resolution, and SocketOptions.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit, alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  TLS_RECORD_HEADER_SIZE,
  TlsClientHello,
  TlsContentType,
  TlsKeySchedule,
  TlsRecord,
  TlsRecordCipher,
  TlsVersion,
  WsFrame,
  WsOpcode,
  decodeTlsRecord,
  encodeTlsRecord,
  wsAcceptKey,
  wsDecodeFrame,
  wsEncodeFrame,
  wsEncodeFrameEx,
} from "@modelscript/std/http";
import { Dns, SocketAddress, SocketOptions } from "@modelscript/std/net";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_ws_accept_key_rfc6455(): i32 {
  arenaInit(16);
  // RFC 6455 §1.3 official test vector
  let accept = wsAcceptKey(sv("dGhlIHNhbXBsZSBub25jZQ==" as u8*));
  if (!accept.equals(sv("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" as u8*))) return 1;
  // Different client key must produce a different 28-byte Base64 SHA-1 accept key
  let accept2 = wsAcceptKey(sv("x3JJHMbDL1EzLkh9GBhXDw==" as u8*));
  if (accept2.len != 28) return 2;
  if (accept2.equals(accept)) return 3;
  return 0;
}

export function test_ws_frame_encode_decode_7_16_64bit(): i32 {
  arenaInit(32);

  // 1) Empty unmasked Close frame (7-bit length = 0)
  let emptyEnc = wsEncodeFrame(WsOpcode.Close, sv("" as u8*), false, 0 as u32);
  if (emptyEnc.len != 2) return 1;
  unsafe { if (emptyEnc.data[0] != 0x88u8 || emptyEnc.data[1] != 0x00u8) return 2; }
  let emptyDec = wsDecodeFrame(emptyEnc.data, emptyEnc.len) catch (_e) { return 3; };
  if (!emptyDec.fin || emptyDec.opcode != (WsOpcode.Close as i32) || emptyDec.masked) return 4;
  if (emptyDec.payload.len != 0 || emptyDec.bytesConsumed != 2) return 5;

  // 2) Short masked Text frame (7-bit length)
  let hello = sv("Hello" as u8*);
  let maskKey: u32 = 0x37fa213d as u32;
  let enc7 = wsEncodeFrame(WsOpcode.Text, hello, true, maskKey);
  // 2 header + 4 mask + 5 payload = 11 bytes
  if (enc7.len != 11) return 6;
  unsafe { if (enc7.data[0] != 0x81u8 || enc7.data[1] != 0x85u8) return 7; }
  // Verify payload bytes match RFC 6455 §5.7 masked example: 7f 9f 4d 51 58
  unsafe {
    if (enc7.data[6] != 0x7fu8 || enc7.data[7] != 0x9fu8 || enc7.data[8] != 0x4du8 || enc7.data[9] != 0x51u8 || enc7.data[10] != 0x58u8) {
      return 8;
    }
  }
  let dec7 = wsDecodeFrame(enc7.data, enc7.len) catch (_e) { return 9; };
  if (!dec7.fin || dec7.opcode != (WsOpcode.Text as i32) || !dec7.masked) return 10;
  if (dec7.bytesConsumed != 11 || !dec7.payload.toView().equals(hello)) return 11;

  // 3) Medium masked Binary frame (16-bit extended length = 126, payload = 300 bytes)
  let med = new ByteBuffer(300);
  for (let i = 0; i < 300; i += 1) med.writeByte((i * 7 + 3) & 0xff);
  let enc16 = wsEncodeFrame(WsOpcode.Binary, med.toView(), true, 0xa1b2c3d4 as u32);
  if (enc16.len != 2 + 2 + 4 + 300) return 12;
  unsafe {
    if ((enc16.data[1] & 0x7fu8) != 126u8) return 13;
    if (enc16.data[2] != 0x01u8 || enc16.data[3] != 0x2cu8) return 14; // 300 = 0x012c
  }
  let dec16 = wsDecodeFrame(enc16.data, enc16.len) catch (_e) { return 15; };
  if (dec16.opcode != (WsOpcode.Binary as i32) || !dec16.masked || dec16.bytesConsumed != enc16.len) return 16;
  if (!dec16.payload.toView().equals(med.toView())) return 17;

  // 4) Large unmasked Binary frame (64-bit extended length = 127, payload = 70000 bytes)
  let bigLen: isize = 70000;
  let big = new ByteBuffer(bigLen);
  for (let i: isize = 0; i < bigLen; i += 1) big.writeByte(((i as i32) * 13) & 0xff);
  let enc64 = wsEncodeFrame(WsOpcode.Binary, big.toView(), false, 0 as u32);
  if (enc64.len != 2 + 8 + bigLen) return 18;
  unsafe { if (enc64.data[1] != 127u8) return 19; }
  // 70000 = 0x0000000000011170
  unsafe { if (enc64.data[7] != 0x01u8 || enc64.data[8] != 0x11u8 || enc64.data[9] != 0x70u8) return 20; }
  let dec64 = wsDecodeFrame(enc64.data, enc64.len) catch (_e) { return 21; };
  if (dec64.opcode != (WsOpcode.Binary as i32) || dec64.masked || dec64.bytesConsumed != enc64.len) return 22;
  if (!dec64.payload.toView().equals(big.toView())) return 23;

  // 5) Continuation non-final frame via wsEncodeFrameEx
  let contEnc = wsEncodeFrameEx(false, WsOpcode.Continuation, hello.data, hello.len, false, 0 as u32);
  let contDec = wsDecodeFrame(contEnc.data, contEnc.len) catch (_e) { return 24; };
  if (contDec.fin || contDec.opcode != (WsOpcode.Continuation as i32)) return 25;

  // 6) Trailing extra byte ignored by bytesConsumed
  enc7.writeByte(0xaa);
  let decTrail = wsDecodeFrame(enc7.data, enc7.len) catch (_e) { return 26; };
  if (decTrail.bytesConsumed != 11) return 27;

  // 7) Bounds and protocol validation errors
  let errKind = 0;
  wsDecodeFrame(enc7.data, 1) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 28;

  // Truncated payload
  errKind = 0;
  wsDecodeFrame(enc7.data, 9) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 29;

  // Truncated 16-bit extended length
  errKind = 0;
  wsDecodeFrame(enc16.data, 3) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 30;

  // Truncated 64-bit extended length
  errKind = 0;
  wsDecodeFrame(enc64.data, 6) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 31;

  // Truncated masking key
  errKind = 0;
  wsDecodeFrame(enc7.data, 4) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 32;

  // Reserved RSV bit set
  let badRsv = new ByteBuffer(2);
  badRsv.writeByte(0xc1); // FIN | RSV1 | Text
  badRsv.writeByte(0x00);
  errKind = 0;
  wsDecodeFrame(badRsv.data, badRsv.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 33;

  // 64-bit payload length MSB set
  let badMsb = new ByteBuffer(10);
  badMsb.writeByte(0x82);
  badMsb.writeByte(127);
  badMsb.writeByte(0x80);
  for (let i = 0; i < 7; i += 1) badMsb.writeByte(0);
  errKind = 0;
  wsDecodeFrame(badMsb.data, badMsb.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 34;

  return 0;
}

export function test_tls_record_codec(): i32 {
  arenaInit(16);
  let body = sv("handshake-bytes" as u8*);
  let wire = encodeTlsRecord(TlsContentType.Handshake, TlsVersion.Tls12, body.data, body.len) catch (_e) {
    return 1;
  };
  if (wire.len != TLS_RECORD_HEADER_SIZE + body.len) return 2;
  unsafe {
    if (wire.data[0] != (TlsContentType.Handshake as u8)) return 3;
    if (wire.data[1] != 0x03u8 || wire.data[2] != 0x03u8) return 4;
  }

  let dec = decodeTlsRecord(wire.data, wire.len) catch (_e) { return 5; };
  if (dec.contentType != (TlsContentType.Handshake as i32)) return 6;
  if (dec.legacyVersion != (TlsVersion.Tls12 as i32)) return 7;
  if (dec.bytesConsumed != wire.len) return 8;
  if (!dec.payload.toView().equals(body)) return 9;

  // Truncated header & payload rejected
  let errKind = 0;
  decodeTlsRecord(wire.data, 4) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 10;

  errKind = 0;
  decodeTlsRecord(wire.data, wire.len - 1) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 11;

  // Oversized record rejected
  errKind = 0;
  encodeTlsRecord(TlsContentType.ApplicationData, TlsVersion.Tls12, body.data, 17000) catch (e) {
    errKind = e.kind;
  };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 12;

  return 0;
}

export function test_tls_key_schedule_and_record_cipher(): i32 {
  arenaInit(16);
  unsafe {
    let secret = alloc(32) as u8*;
    let transcript = alloc(32) as u8*;
    for (let i = 0; i < 32; i += 1) {
      secret[i] = (i * 5 + 1) as u8;
      transcript[i] = (i * 3 + 7) as u8;
    }

    let derived = alloc(32) as u8*;
    let ok = TlsKeySchedule.deriveSecret(secret, sv("c hs traffic" as u8*), transcript, derived);
    if (!ok) return 1;

    let derived2 = alloc(32) as u8*;
    let ok2 = TlsKeySchedule.deriveSecret(secret, sv("s hs traffic" as u8*), transcript, derived2);
    if (!ok2) return 2;
    // Different labels must yield distinct secrets
    let diff = false;
    for (let i = 0; i < 32; i += 1) {
      if (derived[i] != derived2[i]) diff = true;
    }
    if (!diff) return 3;

    let key = alloc(32) as u8*;
    let iv = alloc(12) as u8*;
    if (!TlsKeySchedule.trafficKeyIv(derived, key, iv)) return 4;

    // Round-trip two sequential records (verifies nonce XOR seq increment)
    let sealer = new TlsRecordCipher(key, iv);
    let opener = new TlsRecordCipher(key, iv);

    let msg1 = sv("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n" as u8*);
    let ct1 = sealer.sealRecord(TlsContentType.ApplicationData, msg1.data, msg1.len) catch (_e) { return 5; };
    if (sealer.sequenceNumber() != (1 as u64)) return 6;
    let pt1 = opener.openRecord(ct1.data, ct1.len) catch (_e) { return 7; };
    if (opener.sequenceNumber() != (1 as u64)) return 8;
    if (pt1.contentType != (TlsContentType.ApplicationData as i32)) return 9;
    if (!pt1.payload.toView().equals(msg1)) return 10;

    // Second record with inner padding and Handshake inner content type
    let msg2 = sv("finished-verify-data" as u8*);
    let ct2 = sealer.sealRecordPadded(TlsContentType.Handshake, msg2.data, msg2.len, 16) catch (_e) { return 11; };
    let pt2 = opener.openRecord(ct2.data, ct2.len) catch (_e) { return 12; };
    if (pt2.contentType != (TlsContentType.Handshake as i32)) return 13;
    if (!pt2.payload.toView().equals(msg2)) return 14;

    // Tamper rejection: flipping a ciphertext byte must fail and not advance opener seq
    let msg3 = sv("secret-payload" as u8*);
    let ct3 = sealer.sealRecord(TlsContentType.ApplicationData, msg3.data, msg3.len) catch (_e) { return 15; };
    let badBuf = new ByteBuffer(ct3.len);
    badBuf.writeBytes(ct3.data, ct3.len);
    badBuf.data[TLS_RECORD_HEADER_SIZE + 2] = badBuf.data[TLS_RECORD_HEADER_SIZE + 2] ^ 0x01u8;

    let tamperErr = 0;
    opener.openRecord(badBuf.data, badBuf.len) catch (e) { tamperErr = e.kind; };
    if (tamperErr != (ErrorKind.InvalidInput as i32)) return 16;
    if (opener.sequenceNumber() != (2 as u64)) return 17;

    // Tamper rejection: modifying AAD header must fail
    let badAad = new ByteBuffer(ct3.len);
    badAad.writeBytes(ct3.data, ct3.len);
    badAad.data[1] = 0x04u8;
    tamperErr = 0;
    opener.openRecord(badAad.data, badAad.len) catch (e) { tamperErr = e.kind; };
    if (tamperErr != (ErrorKind.InvalidInput as i32)) return 18;

    // Unmodified record still opens cleanly at seq 2
    let pt3 = opener.openRecord(ct3.data, ct3.len) catch (_e) { return 19; };
    if (!pt3.payload.toView().equals(msg3)) return 20;
    if (opener.sequenceNumber() != (3 as u64)) return 21;

    sealer.zeroize();
    opener.zeroize();
  }
  return 0;
}

export function test_tls_client_hello(): i32 {
  arenaInit(16);
  let rnd = new ByteBuffer(32);
  for (let i = 0; i < 32; i += 1) rnd.writeByte(i + 16);

  let sni = sv("api.example.com" as u8*);
  let ch = TlsClientHello.new(rnd, sni);
  let wire = ch.encode() catch (_e) { return 1; };
  unsafe { if (wire.data[0] != 1u8) return 2; }

  let parsed = TlsClientHello.parse(wire.data, wire.len) catch (_e) { return 3; };
  if (!parsed.random.toView().equals(rnd.toView())) return 4;
  if (!parsed.serverName.equals(sni)) return 5;

  // Without SNI
  let chNoSni = TlsClientHello.new(rnd, sv("" as u8*));
  let wireNoSni = chNoSni.encode() catch (_e) { return 6; };
  let parsedNoSni = TlsClientHello.parse(wireNoSni.data, wireNoSni.len) catch (_e) { return 7; };
  if (!parsedNoSni.serverName.isEmpty()) return 8;

  // Reject wrong random length
  let shortRnd = new ByteBuffer(16);
  for (let i = 0; i < 16; i += 1) shortRnd.writeByte(1);
  let badCh = TlsClientHello.new(shortRnd, sni);
  let errKind = 0;
  badCh.encode() catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 9;

  // Reject truncated parse
  errKind = 0;
  TlsClientHello.parse(wire.data, 10) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 10;

  return 0;
}

export function test_dns_resolve_localhost_and_validation(): i32 {
  arenaInit(16);
  // Wave 18A PAL resolves "localhost" -> 127.0.0.1
  let lo = Dns.resolveIpv4(sv("localhost" as u8*)) catch (_e) { return 1; };
  if (!lo.equals(SocketAddress.loopback(0))) return 2;

  // Dotted quad still works
  let quad = Dns.resolveIpv4(sv("10.20.30.40" as u8*)) catch (_e) { return 3; };
  if (!quad.equals(SocketAddress.ipv4(10, 20, 30, 40, 0))) return 4;

  // Malformed numeric quad still returns InvalidInput
  let badErr = 0;
  Dns.resolveIpv4(sv("999.0.0.1" as u8*)) catch (e) { badErr = e.kind; };
  if (badErr != (ErrorKind.InvalidInput as i32)) return 5;

  badErr = 0;
  Dns.resolveIpv4(sv("" as u8*)) catch (e) { badErr = e.kind; };
  if (badErr != (ErrorKind.InvalidInput as i32)) return 6;

  return 0;
}

export function test_socket_options(): i32 {
  arenaInit(16);
  let defs = SocketOptions.defaults();
  if (defs.readTimeoutMs != 0 || defs.writeTimeoutMs != 0) return 1;
  if (defs.noDelay || defs.reuseAddr || defs.nonBlocking) return 2;

  let custom = SocketOptions.defaults()
    .withReadTimeoutMs(5000)
    .withWriteTimeoutMs(2500)
    .withNoDelay(true)
    .withReuseAddr(true)
    .withNonBlocking(true);
  if (custom.readTimeoutMs != 5000) return 3;
  if (custom.writeTimeoutMs != 2500) return 4;
  if (!custom.noDelay || !custom.reuseAddr || !custom.nonBlocking) return 5;

  // Negative timeout clamps to 0
  let clamped = custom.withReadTimeoutMs(-10).withWriteTimeoutMs(-5);
  if (clamped.readTimeoutMs != 0 || clamped.writeTimeoutMs != 0) return 6;
  // Other fields preserved and original immutable
  if (!clamped.noDelay || custom.readTimeoutMs != 5000) return 7;

  return 0;
}
