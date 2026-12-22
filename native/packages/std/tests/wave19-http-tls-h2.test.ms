// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 19 tests: TLS 1.3 full X25519 handshake state machine (RFC 8446),
// HTTP/2 binary framing (RFC 9113), and HPACK static-table header codec (RFC 7541).
import { Vector } from "@modelscript/std/coll/vector";
import { ErrorKind } from "@modelscript/std/core/error";
import { Sha256, sha256 } from "@modelscript/std/crypto";
import { arenaInit, alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  H2_CONNECTION_PREFACE,
  H2_CONNECTION_PREFACE_LEN,
  H2_DEFAULT_MAX_FRAME_SIZE,
  H2_FRAME_HEADER_SIZE,
  H2Flags,
  H2Frame,
  H2FrameType,
  HttpHeader,
  HttpRequest,
  HttpResponse,
  TLS_CHACHA20_POLY1305_SHA256,
  TLS_GROUP_X25519,
  TLS_RECORD_HEADER_SIZE,
  TlsClientHandshake,
  TlsContentType,
  TlsHandshakeTranscript,
  TlsKeySchedule,
  TlsRecordCipher,
  TlsServerHandshake,
  TlsServerHello,
  TlsVersion,
  formatHttpRequest,
  formatHttpResponse,
  h2DecodeFrame,
  h2EncodeFrame,
  hpackDecodeHeaders,
  hpackEncodeHeaders,
  parseHttpRequest,
  parseHttpResponse,
} from "@modelscript/std/http";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function makeBuf32(seed: i32): ByteBuffer {
  let b = new ByteBuffer(32);
  for (let i: i32 = 0; i < 32; i += 1) {
    b.writeByte((seed + i * 7) & 0xff);
  }
  return b;
}

function makeHeader(name: u8*, value: u8*): HttpHeader {
  return HttpHeader { name: sv(name), value: sv(value) };
}

function headersEqual(a: Vector<HttpHeader>, b: Vector<HttpHeader>): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    let ha = a.get(i);
    let hb = b.get(i);
    if (!ha.name.equals(hb.name) || !ha.value.equals(hb.value)) return false;
  }
  return true;
}

export function test_tls_server_hello_codec(): i32 {
  arenaInit(32);
  let rnd = makeBuf32(0x11);
  let ks = makeBuf32(0x42);

  let sh = TlsServerHello.new(rnd, ks, TLS_CHACHA20_POLY1305_SHA256);
  let wire = sh.encode() catch (_e) { return 1; };
  unsafe { if (wire.data[0] != 2u8) return 2; }

  let parsed = TlsServerHello.parse(wire.data, wire.len) catch (_e) { return 3; };
  if (!parsed.random.toView().equals(rnd.toView())) return 4;
  if (!parsed.serverKeyShare.toView().equals(ks.toView())) return 5;
  if (parsed.cipherSuite != TLS_CHACHA20_POLY1305_SHA256) return 6;

  // Reject wrong random length
  let shortBuf = new ByteBuffer(16);
  for (let i = 0; i < 16; i += 1) shortBuf.writeByte(1);
  let errKind = 0;
  TlsServerHello.new(shortBuf, ks).encode() catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 7;

  // Reject wrong key_share length
  errKind = 0;
  TlsServerHello.new(rnd, shortBuf).encode() catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 8;

  // Reject truncated ServerHello
  errKind = 0;
  TlsServerHello.parse(wire.data, 12) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 9;

  // Reject wrong handshake type
  let badType = new ByteBuffer(wire.len);
  badType.writeBytes(wire.data, wire.len);
  unsafe { badType.data[0] = 1u8; }
  errKind = 0;
  TlsServerHello.parse(badType.data, badType.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 10;

  // Verify TLS_GROUP_X25519 constant
  if (TLS_GROUP_X25519 != 0x001d) return 11;

  return 0;
}

export function test_tls_handshake_transcript(): i32 {
  arenaInit(32);
  let tx = new TlsHandshakeTranscript();

  unsafe {
    let emptyOut = alloc(32) as u8*;
    let emptyRef = alloc(32) as u8*;
    tx.currentHash(emptyOut);
    sha256(0 as u8*, 0, emptyRef);
    for (let i: isize = 0; i < 32; i += 1) {
      if (emptyOut[i] != emptyRef[i]) return 1;
    }

    let part1 = sv("ClientHello-bytes" as u8*);
    let part2 = sv("ServerHello-bytes" as u8*);
    tx.update(part1.data, part1.len);
    let snap1 = tx.currentHashBuffer();
    let ref1 = new Sha256();
    ref1.update(part1.data, part1.len);
    let ref1Bytes = alloc(32) as u8*;
    ref1.finalize(ref1Bytes);
    for (let i: isize = 0; i < 32; i += 1) {
      if (snap1.data[i] != ref1Bytes[i]) return 2;
    }

    // Updating after snapshot must continue the running hash cleanly
    let part2Buf = new ByteBuffer(part2.len);
    part2Buf.writeView(part2);
    tx.updateBuffer(part2Buf);
    let snap2 = tx.currentHashBuffer();
    ref1.update(part2.data, part2.len);
    let ref2Bytes = alloc(32) as u8*;
    ref1.finalize(ref2Bytes);
    for (let i: isize = 0; i < 32; i += 1) {
      if (snap2.data[i] != ref2Bytes[i]) return 3;
    }

    // Reset returns to empty SHA-256
    tx.reset();
    let afterReset = alloc(32) as u8*;
    tx.currentHash(afterReset);
    for (let i: isize = 0; i < 32; i += 1) {
      if (afterReset[i] != emptyRef[i]) return 4;
  }
  }

  return 0;
}

export function test_tls13_full_handshake_and_http_exchange(): i32 {
  arenaInit(64);
  // RFC 7748 §6.1 Alice and Bob private scalars
  let clientPriv = makeBuf32(0x77);
  let serverPriv = makeBuf32(0x5d);
  let clientRand = makeBuf32(0x10);
  let serverRand = makeBuf32(0x90);
  let sni = sv("h2.example.com" as u8*);

  let client = new TlsClientHandshake(clientPriv.data, clientRand.data, sni);
  let server = new TlsServerHandshake(serverPriv.data, serverRand.data);

  if (client.isComplete() || server.isComplete()) return 1;

  // Accessing app ciphers before derivation must fail
  let preErr = 0;
  client.clientAppCipher() catch (e) { preErr = e.kind; };
  if (preErr != (ErrorKind.InvalidInput as i32)) return 2;

  preErr = 0;
  server.serverAppCipher() catch (e) { preErr = e.kind; };
  if (preErr != (ErrorKind.InvalidInput as i32)) return 3;

  // 1) ClientHello
  let chRec = client.startClientHello() catch (_e) { return 4; };
  server.processClientHello(chRec) catch (_e) { return 5; };
  if (!server.serverName().equals(sni)) return 6;

  // Out-of-order call must fail
  let orderErr = 0;
  client.buildClientFinished() catch (e) { orderErr = e.kind; };
  if (orderErr != (ErrorKind.InvalidInput as i32)) return 7;

  // 2) ServerHello
  let shRec = server.buildServerHello() catch (_e) { return 8; };
  client.processServerHello(shRec) catch (_e) { return 9; };

  // Handshake traffic secrets must match byte-for-byte
  let cHsClient = client.clientHsTrafficSecret() catch (_e) { return 10; };
  let cHsServer = server.clientHsTrafficSecret() catch (_e) { return 11; };
  let sHsClient = client.serverHsTrafficSecret() catch (_e) { return 12; };
  let sHsServer = server.serverHsTrafficSecret() catch (_e) { return 13; };
  if (!cHsClient.toView().equals(cHsServer.toView())) return 14;
  if (!sHsClient.toView().equals(sHsServer.toView())) return 15;
  if (cHsClient.toView().equals(sHsClient.toView())) return 16;

  // 3) EncryptedExtensions
  let eeRec = server.buildEncryptedExtensions() catch (_e) { return 17; };
  client.processEncryptedExtensions(eeRec) catch (_e) { return 18; };

  // 4) Server Finished
  let sfRec = server.buildServerFinished() catch (_e) { return 19; };
  client.processServerFinished(sfRec) catch (_e) { return 20; };

  // Application traffic secrets must match byte-for-byte
  let cApClient = client.clientAppTrafficSecret() catch (_e) { return 21; };
  let cApServer = server.clientAppTrafficSecret() catch (_e) { return 22; };
  let sApClient = client.serverAppTrafficSecret() catch (_e) { return 23; };
  let sApServer = server.serverAppTrafficSecret() catch (_e) { return 24; };
  if (!cApClient.toView().equals(cApServer.toView())) return 25;
  if (!sApClient.toView().equals(sApServer.toView())) return 26;
  if (cApClient.toView().equals(sApClient.toView())) return 27;

  // 5) Client Finished
  let cfRec = client.buildClientFinished() catch (_e) { return 28; };
  if (!client.isComplete() || server.isComplete()) return 29;
  server.processClientFinished(cfRec) catch (_e) { return 30; };
  if (!server.isComplete()) return 31;

  // 6) Exchange encrypted HTTP/1.1 request and response over resulting ciphers
  let cSend = client.clientAppCipher() catch (_e) { return 32; };
  let sRecv = server.clientAppCipher() catch (_e) { return 33; };
  let sSend = server.serverAppCipher() catch (_e) { return 34; };
  let cRecv = client.serverAppCipher() catch (_e) { return 35; };

  let reqHeaders = new Vector<HttpHeader>(2);
  reqHeaders.push(makeHeader("Host" as u8*, "h2.example.com" as u8*));
  reqHeaders.push(makeHeader("Accept" as u8*, "application/json" as u8*));
  let req = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/status" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: reqHeaders,
    body: sv("" as u8*),
  };
  let reqWire = formatHttpRequest(req);
  let reqCt = cSend.sealRecord(TlsContentType.ApplicationData, reqWire.data, reqWire.len) catch (_e) { return 36; };
  let reqPt = sRecv.openRecord(reqCt.data, reqCt.len) catch (_e) { return 37; };
  if (reqPt.contentType != (TlsContentType.ApplicationData as i32)) return 38;
  let parsedReq = parseHttpRequest(reqPt.payload.toView()) catch (_e) { return 39; };
  if (!parsedReq.method.equals(sv("GET" as u8*)) || !parsedReq.target.equals(sv("/status" as u8*))) return 40;

  let resHeaders = new Vector<HttpHeader>(2);
  resHeaders.push(makeHeader("Content-Type" as u8*, "application/json" as u8*));
  let resBody = sv("{\"ok\":true}" as u8*);
  let res = HttpResponse {
    statusCode: 200,
    reason: sv("OK" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: resHeaders,
    body: resBody,
  };
  let resWire = formatHttpResponse(res);
  let resCt = sSend.sealRecord(TlsContentType.ApplicationData, resWire.data, resWire.len) catch (_e) { return 41; };
  let resPt = cRecv.openRecord(resCt.data, resCt.len) catch (_e) { return 42; };
  if (resPt.contentType != (TlsContentType.ApplicationData as i32)) return 43;
  let parsedRes = parseHttpResponse(resPt.payload.toView()) catch (_e) { return 44; };
  if (parsedRes.statusCode != 200 || !parsedRes.body.equals(resBody)) return 45;

  // Second sequential request verifies nonce sequence advancement
  let req2Wire = formatHttpRequest(HttpRequest {
    method: sv("POST" as u8*),
    target: sv("/echo" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: reqHeaders,
    body: sv("hello-tls13" as u8*),
  });
  let req2Ct = cSend.sealRecord(TlsContentType.ApplicationData, req2Wire.data, req2Wire.len) catch (_e) { return 46; };
  let req2Pt = sRecv.openRecord(req2Ct.data, req2Ct.len) catch (_e) { return 47; };
  let parsedReq2 = parseHttpRequest(req2Pt.payload.toView()) catch (_e) { return 48; };
  if (!parsedReq2.body.equals(sv("hello-tls13" as u8*))) return 49;

  client.zeroize();
  server.zeroize();
  return 0;
}

export function test_tls13_rejects_tampered_finished(): i32 {
  arenaInit(64);
  let client = new TlsClientHandshake(makeBuf32(0x21).data, makeBuf32(0x22).data, sv("sec.example" as u8*));
  let server = new TlsServerHandshake(makeBuf32(0x31).data, makeBuf32(0x32).data);

  let ch = client.startClientHello() catch (_e) { return 1; };
  server.processClientHello(ch) catch (_e) { return 2; };
  let sh = server.buildServerHello() catch (_e) { return 3; };
  client.processServerHello(sh) catch (_e) { return 4; };
  let ee = server.buildEncryptedExtensions() catch (_e) { return 5; };
  client.processEncryptedExtensions(ee) catch (_e) { return 6; };

  // Build valid ServerFinished, then tamper ciphertext byte
  let sf = server.buildServerFinished() catch (_e) { return 7; };
  let badCt = new ByteBuffer(sf.len);
  badCt.writeBytes(sf.data, sf.len);
  unsafe { badCt.data[TLS_RECORD_HEADER_SIZE + 3] = badCt.data[TLS_RECORD_HEADER_SIZE + 3] ^ 0x01u8; }
  let errKind = 0;
  client.processServerFinished(badCt) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 8;
  if (client.isComplete()) return 9;

  // Build a VALID-AEAD Finished record with corrupted verify_data (seq = 1 after EE)
  let sHsSecret = server.serverHsTrafficSecret() catch (_e) { return 10; };
  unsafe {
    let sHsKey = alloc(32) as u8*;
    let sHsIv = alloc(12) as u8*;
    if (!TlsKeySchedule.trafficKeyIv(sHsSecret.data, sHsKey, sHsIv)) return 11;
    let spoofSealer = new TlsRecordCipher(sHsKey, sHsIv);
    let dummy = new ByteBuffer(6);
    dummy.writeByte(8);
    dummy.writeByte(0);
    dummy.writeByte(0);
    dummy.writeByte(2);
    dummy.writeByte(0);
    dummy.writeByte(0);
    // Advance spoofSealer seq from 0 -> 1 to match EncryptedExtensions
    let _skip = spoofSealer.sealRecord(TlsContentType.Handshake, dummy.data, dummy.len) catch (_e) { return 12; };
    let badFinMsg = new ByteBuffer(36);
    badFinMsg.writeByte(20);
    badFinMsg.writeByte(0);
    badFinMsg.writeByte(0);
    badFinMsg.writeByte(32);
    for (let i = 0; i < 32; i += 1) badFinMsg.writeByte(0xaa);
    let forgedSf = spoofSealer.sealRecord(TlsContentType.Handshake, badFinMsg.data, badFinMsg.len) catch (_e) { return 13; };

    errKind = 0;
    client.processServerFinished(forgedSf) catch (e) { errKind = e.kind; };
    if (errKind != (ErrorKind.InvalidInput as i32)) return 14;
    if (client.isComplete()) return 15;

    // Fresh handshake to test tampered ClientFinished verify_data rejection
    let c2 = new TlsClientHandshake(makeBuf32(0x41).data, makeBuf32(0x42).data, sv("sec.example" as u8*));
    let s2 = new TlsServerHandshake(makeBuf32(0x51).data, makeBuf32(0x52).data);
    let ch2 = c2.startClientHello() catch (_e) { return 16; };
    s2.processClientHello(ch2) catch (_e) { return 17; };
    let sh2 = s2.buildServerHello() catch (_e) { return 18; };
    c2.processServerHello(sh2) catch (_e) { return 19; };
    let ee2 = s2.buildEncryptedExtensions() catch (_e) { return 20; };
    c2.processEncryptedExtensions(ee2) catch (_e) { return 21; };
    let sf2 = s2.buildServerFinished() catch (_e) { return 22; };
    c2.processServerFinished(sf2) catch (_e) { return 23; };

    let cHsSecret2 = c2.clientHsTrafficSecret() catch (_e) { return 24; };
    let cHsKey2 = alloc(32) as u8*;
    let cHsIv2 = alloc(12) as u8*;
    if (!TlsKeySchedule.trafficKeyIv(cHsSecret2.data, cHsKey2, cHsIv2)) return 25;
    let spoofClient = new TlsRecordCipher(cHsKey2, cHsIv2);
    let forgedCf = spoofClient.sealRecord(TlsContentType.Handshake, badFinMsg.data, badFinMsg.len) catch (_e) { return 26; };

    errKind = 0;
    s2.processClientFinished(forgedCf) catch (e) { errKind = e.kind; };
    if (errKind != (ErrorKind.InvalidInput as i32)) return 27;
    if (s2.isComplete()) return 28;
  }

  return 0;
}

export function test_h2_preface_and_frame_codec(): i32 {
  arenaInit(32);
  let preface = sv(H2_CONNECTION_PREFACE);
  if (preface.len != H2_CONNECTION_PREFACE_LEN) return 1;
  if (!preface.equals(sv("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" as u8*))) return 2;
  if (H2_FRAME_HEADER_SIZE != 9 || H2_DEFAULT_MAX_FRAME_SIZE != 16384) return 3;

  // Verify enum & flags values
  if ((H2FrameType.Data as i32) != 0 || (H2FrameType.Headers as i32) != 1 || (H2FrameType.Continuation as i32) != 9) return 4;
  if ((H2Flags.EndStream as i32) != 1 || (H2Flags.Ack as i32) != 1) return 5;
  if ((H2Flags.EndHeaders as i32) != 4 || (H2Flags.Padded as i32) != 8 || (H2Flags.Priority as i32) != 32) return 6;

  // 1) Empty SETTINGS ACK frame on stream 0
  let sEnc = h2EncodeFrame(H2FrameType.Settings, H2Flags.Ack, 0 as u32, 0 as u8*, 0) catch (_e) { return 7; };
  if (sEnc.len != 9) return 8;
  let sDec = h2DecodeFrame(sEnc.data, sEnc.len) catch (_e) { return 9; };
  if (sDec.frameType != (H2FrameType.Settings as i32) || sDec.flags != (H2Flags.Ack as i32)) return 10;
  if (sDec.streamId != (0 as u32) || sDec.payload.len != 0 || sDec.bytesConsumed != 9) return 11;

  // 2) DATA frame with payload and trailing bytes
  let body = sv("hello-http2" as u8*);
  let dEnc = h2EncodeFrame(H2FrameType.Data, H2Flags.EndStream, 7 as u32, body.data, body.len) catch (_e) { return 12; };
  dEnc.writeByte(0xee); // trailing byte belonging to next frame
  let dDec = h2DecodeFrame(dEnc.data, dEnc.len) catch (_e) { return 13; };
  if (dDec.frameType != (H2FrameType.Data as i32) || dDec.flags != (H2Flags.EndStream as i32)) return 14;
  if (dDec.streamId != (7 as u32) || !dDec.payload.toView().equals(body)) return 15;
  if (dDec.bytesConsumed != 9 + body.len) return 16;

  // 3) Reserved R bit ignored on decode, rejected on encode
  let rEnc = new ByteBuffer(9);
  for (let i = 0; i < 5; i += 1) rEnc.writeByte(0);
  rEnc.writeByte(0x80);
  rEnc.writeByte(0x00);
  rEnc.writeByte(0x00);
  rEnc.writeByte(0x05);
  let rDec = h2DecodeFrame(rEnc.data, rEnc.len) catch (_e) { return 17; };
  if (rDec.streamId != (5 as u32)) return 18;

  let errKind = 0;
  h2EncodeFrame(H2FrameType.Ping, 0, 0x80000001 as u32, 0 as u8*, 0) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 19;

  // 4) Bounds validation errors
  errKind = 0;
  h2DecodeFrame(dEnc.data, 8) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 20;

  errKind = 0;
  h2DecodeFrame(dEnc.data, 12) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 21;

  errKind = 0;
  h2EncodeFrame(300, 0, 0 as u32, 0 as u8*, 0) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 22;

  errKind = 0;
  h2EncodeFrame(H2FrameType.Data, 0, 1 as u32, body.data, 16777216) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 23;

  return 0;
}

export function test_hpack_static_table_and_headers_frame(): i32 {
  arenaInit(32);

  // 1) Round-trip mix of indexed static entries, indexed-name literals, and new-name literals
  let hdrs = new Vector<HttpHeader>(8);
  hdrs.push(makeHeader(":method" as u8*, "GET" as u8*)); // static #2 -> 0x82
  hdrs.push(makeHeader(":scheme" as u8*, "https" as u8*)); // static #7 -> 0x87
  hdrs.push(makeHeader(":path" as u8*, "/" as u8*)); // static #4 -> 0x84
  hdrs.push(makeHeader(":authority" as u8*, "example.com" as u8*)); // static name #1
  hdrs.push(makeHeader("accept-encoding" as u8*, "gzip, deflate" as u8*)); // static #16 -> 0x90
  hdrs.push(makeHeader("content-type" as u8*, "application/json" as u8*)); // static name #31
  hdrs.push(makeHeader("x-trace-id" as u8*, "abc-123" as u8*)); // new name

  let encoded = hpackEncodeHeaders(hdrs);
  // First 3 bytes MUST be exact RFC 7541 indexed static entries: 0x82, 0x87, 0x84
  unsafe { if (encoded.data[0] != 0x82u8 || encoded.data[1] != 0x87u8 || encoded.data[2] != 0x84u8) return 1; }

  // Wrap inside HTTP/2 HEADERS frame and round-trip both framing + HPACK
  let frameBytes = h2EncodeFrame(
    H2FrameType.Headers,
    (H2Flags.EndHeaders as i32) | (H2Flags.EndStream as i32),
    1 as u32,
    encoded.data,
    encoded.len
  ) catch (_e) { return 2; };
  let frame = h2DecodeFrame(frameBytes.data, frameBytes.len) catch (_e) { return 3; };
  if (frame.frameType != (H2FrameType.Headers as i32) || frame.streamId != (1 as u32)) return 4;

  let decoded = hpackDecodeHeaders(frame.payload.data, frame.payload.len) catch (_e) { return 5; };
  if (!headersEqual(hdrs, decoded)) return 6;

  // 2) Multi-byte HPACK integer encoding/decoding (value length = 200 >= 127)
  let longVal = new ByteBuffer(200);
  for (let i = 0; i < 200; i += 1) longVal.writeByte(65 + (i % 26));
  let longHdrs = new Vector<HttpHeader>(2);
  longHdrs.push(makeHeader(":status" as u8*, "200" as u8*));
  longHdrs.push(HttpHeader { name: sv("x-big" as u8*), value: longVal.toView() });
  let longEnc = hpackEncodeHeaders(longHdrs);
  unsafe { if (longEnc.data[0] != 0x88u8) return 7; } // :status: 200 -> index 8
  let longDec = hpackDecodeHeaders(longEnc.data, longEnc.len) catch (_e) { return 8; };
  if (!headersEqual(longHdrs, longDec)) return 9;

  // 3) RFC 7541 §6.2.1 incremental indexing, §6.2.3 never indexed, §6.3 table size update
  let mixed = new ByteBuffer(64);
  mixed.writeByte(0x20); // dynamic table size update = 0
  mixed.writeByte(0x82); // indexed :method: GET
  mixed.writeByte(0x41); // incremental indexing, name index 1 (:authority)
  mixed.writeByte(7);
  mixed.writeString("api.org" as u8*);
  mixed.writeByte(0x1f); // never indexed, 4-bit prefix escape (15)
  mixed.writeByte(8); // 15 + 8 = 23 (authorization)
  mixed.writeByte(3);
  mixed.writeString("tok" as u8*);
  let mixedDec = hpackDecodeHeaders(mixed.data, mixed.len) catch (_e) { return 10; };
  if (mixedDec.len != 3) return 11;
  if (!mixedDec.get(0).name.equals(sv(":method" as u8*)) || !mixedDec.get(0).value.equals(sv("GET" as u8*))) return 12;
  if (!mixedDec.get(1).name.equals(sv(":authority" as u8*)) || !mixedDec.get(1).value.equals(sv("api.org" as u8*))) return 13;
  if (!mixedDec.get(2).name.equals(sv("authorization" as u8*)) || !mixedDec.get(2).value.equals(sv("tok" as u8*))) return 14;

  // 4) Error handling: invalid static index 0 and 62, Huffman bit rejected, truncated input
  let badZero = new ByteBuffer(1);
  badZero.writeByte(0x80); // indexed 0 (invalid)
  let errKind = 0;
  hpackDecodeHeaders(badZero.data, badZero.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 15;

  let badRange = new ByteBuffer(1);
  badRange.writeByte(0x80 | 62); // index 62 > 61
  errKind = 0;
  hpackDecodeHeaders(badRange.data, badRange.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 16;

  let badHuff = new ByteBuffer(3);
  badHuff.writeByte(0x01); // literal without indexing, name index 1 (:authority)
  badHuff.writeByte(0x81); // Huffman bit set, len 1
  badHuff.writeByte(0x00);
  errKind = 0;
  hpackDecodeHeaders(badHuff.data, badHuff.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 17;

  let trunc = new ByteBuffer(2);
  trunc.writeByte(0x01); // literal without indexing, name index 1
  trunc.writeByte(0x05); // claims 5 bytes, 0 present
  errKind = 0;
  hpackDecodeHeaders(trunc.data, trunc.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.UnexpectedEof as i32)) return 18;

  // Empty block decodes to empty vector
  let emptyDec = hpackDecodeHeaders(0 as u8*, 0) catch (_e) { return 19; };
  if (emptyDec.len != 0) return 20;

  return 0;
}
