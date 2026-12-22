// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 20 tests: RFC 7541 Appendix B canonical Huffman codec, strict EOS padding checks,
// and stateful HpackEncoder / HpackDecoder verified against RFC 7541 Appendix C.3-C.6.
import { Vector } from "@modelscript/std/coll/vector";
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  HpackDecoder,
  HpackEncoder,
  hpackDecodeHeaders,
  hpackHuffmanDecode,
  hpackHuffmanEncode,
} from "@modelscript/std/http/h2";
import { HttpHeader } from "@modelscript/std/http/headers";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function makeHeader(name: u8*, value: u8*): HttpHeader {
  return HttpHeader { name: sv(name), value: sv(value) };
}

function hexVal(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c as i32) - 48;
  if (c >= 65u8 && c <= 70u8) return (c as i32) - 55;
  if (c >= 97u8 && c <= 102u8) return (c as i32) - 87;
  return -1;
}

function fromHex(hexCstr: u8*): ByteBuffer {
  let s = sv(hexCstr);
  let out = new ByteBuffer(s.len / 2);
  let hi = -1;
  for (let i: isize = 0; i < s.len; i += 1) {
    let v: i32 = 0;
    unsafe { v = hexVal(s.data[i]); }
    if (v < 0) continue;
    if (hi < 0) {
      hi = v;
    } else {
      out.writeByte((hi << 4) | v);
      hi = -1;
    }
  }
  return out;
}

function bufEqualsHex(buf: ByteBuffer, hexCstr: u8*): bool {
  let exp = fromHex(hexCstr);
  if (buf.len != exp.len) return false;
  for (let i: isize = 0; i < buf.len; i += 1) {
    unsafe { if (buf.data[i] != exp.data[i]) return false; }
  }
  return true;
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

export function test_hpack_huffman_roundtrip_and_vectors(): i32 {
  arenaInit(32);

  // Empty input
  let emptyEnc = hpackHuffmanEncode(0 as u8*, 0);
  if (emptyEnc.len != 0) return 1;
  let emptyDec = hpackHuffmanDecode(0 as u8*, 0) catch (_e) { return 2; };
  if (emptyDec.len != 0) return 3;

  // All 256 byte values individually
  let single = new ByteBuffer(1);
  single.writeByte(0);
  for (let v: i32 = 0; v < 256; v += 1) {
    unsafe { single.data[0] = v as u8; }
    let enc = hpackHuffmanEncode(single.data, 1);
    let dec = hpackHuffmanDecode(enc.data, enc.len) catch (_e) { return 4; };
    unsafe { if (dec.len != 1 || (dec.data[0] as i32) != v) return 5; }
  }

  // All 256 byte values in sequence
  let all = new ByteBuffer(256);
  for (let v: i32 = 0; v < 256; v += 1) {
    all.writeByte(v);
  }
  let allEnc = hpackHuffmanEncode(all.data, all.len);
  let allDec = hpackHuffmanDecode(allEnc.data, allEnc.len) catch (_e) { return 6; };
  if (!allDec.equals(all.toView())) return 7;

  // Exact RFC 7541 C.4 & C.6 Huffman vectors
  let w1 = sv("www.example.com" as u8*);
  let e1 = hpackHuffmanEncode(w1.data, w1.len);
  if (!bufEqualsHex(e1, "f1e3c2e5f23a6ba0ab90f4ff" as u8*)) return 8;
  let d1 = hpackHuffmanDecode(e1.data, e1.len) catch (_e) { return 9; };
  if (!d1.equals(w1)) return 10;

  let w2 = sv("no-cache" as u8*);
  let e2 = hpackHuffmanEncode(w2.data, w2.len);
  if (!bufEqualsHex(e2, "a8eb10649cbf" as u8*)) return 11;
  let d2 = hpackHuffmanDecode(e2.data, e2.len) catch (_e) { return 12; };
  if (!d2.equals(w2)) return 13;

  let w3 = sv("Mon, 21 Oct 2013 20:13:21 GMT" as u8*);
  let e3 = hpackHuffmanEncode(w3.data, w3.len);
  if (!bufEqualsHex(e3, "d07abe941054d444a8200595040b8166e082a62d1bff" as u8*)) return 14;
  let d3 = hpackHuffmanDecode(e3.data, e3.len) catch (_e) { return 15; };
  if (!d3.equals(w3)) return 16;

  let w4 = sv("https://www.example.com" as u8*);
  let e4 = hpackHuffmanEncode(w4.data, w4.len);
  if (!bufEqualsHex(e4, "9d29ad171863c78f0b97c8e9ae82ae43d3" as u8*)) return 17;
  let d4 = hpackHuffmanDecode(e4.data, e4.len) catch (_e) { return 18; };
  if (!d4.equals(w4)) return 19;

  // Stateless hpackDecodeHeaders must now decode H=1 Huffman-encoded strings seamlessly
  let wire = new ByteBuffer(32);
  wire.writeByte(0x01); // literal without indexing, name index 1 (:authority)
  wire.writeByte(0x80 | e1.len as i32);
  wire.writeBytes(e1.data, e1.len);
  wire.writeByte(0x00); // literal without indexing, new name
  let kEnc = hpackHuffmanEncode(sv("custom-key" as u8*).data, 10);
  let vEnc = hpackHuffmanEncode(sv("custom-value" as u8*).data, 12);
  wire.writeByte(0x80 | kEnc.len as i32);
  wire.writeBytes(kEnc.data, kEnc.len);
  wire.writeByte(0x80 | vEnc.len as i32);
  wire.writeBytes(vEnc.data, vEnc.len);
  let sDec = hpackDecodeHeaders(wire.data, wire.len) catch (_e) { return 20; };
  if (sDec.len != 2) return 21;
  if (!sDec.get(0).name.equals(sv(":authority" as u8*)) || !sDec.get(0).value.equals(w1)) return 22;
  if (!sDec.get(1).name.equals(sv("custom-key" as u8*)) || !sDec.get(1).value.equals(sv("custom-value" as u8*))) return 23;

  return 0;
}

export function test_hpack_huffman_strict_errors(): i32 {
  arenaInit(32);

  // Valid maximum 7-bit EOS padding: 5 * '0' (5 * 5 = 25 bits) + 7 ones = 32 bits
  let maxPadOk = fromHex("0000007f" as u8*);
  let dOk = hpackHuffmanDecode(maxPadOk.data, maxPadOk.len) catch (_e) { return 1; };
  if (!dOk.equals(sv("00000" as u8*))) return 2;

  // Reject padding strictly longer than 7 bits (8 ones)
  let pad8 = fromHex("ff" as u8*);
  let errKind = 0;
  hpackHuffmanDecode(pad8.data, pad8.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 3;

  // Reject padding strictly longer than 7 bits after a valid symbol ('0' = 5 bits + 11 ones)
  let pad11 = fromHex("07ff" as u8*);
  errKind = 0;
  hpackHuffmanDecode(pad11.data, pad11.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 4;

  // Reject 0 bit in padding ('0' = 00000 + 000 / 101 / 110)
  let zeroPad1 = fromHex("00" as u8*);
  errKind = 0;
  hpackHuffmanDecode(zeroPad1.data, zeroPad1.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 5;

  let zeroPad2 = fromHex("05" as u8*);
  errKind = 0;
  hpackHuffmanDecode(zeroPad2.data, zeroPad2.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 6;

  let zeroPad3 = fromHex("06" as u8*);
  errKind = 0;
  hpackHuffmanDecode(zeroPad3.data, zeroPad3.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 7;

  // Reject 0 bit in 2-bit padding (' ' = 010100 + 00 = 0x50)
  let zeroPad4 = fromHex("50" as u8*);
  errKind = 0;
  hpackHuffmanDecode(zeroPad4.data, zeroPad4.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 8;

  // Reject EOS symbol (256: 30 ones) alone and with trailing padding
  let eosOnly = fromHex("ffffffff" as u8*);
  errKind = 0;
  hpackHuffmanDecode(eosOnly.data, eosOnly.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 9;

  // Reject EOS symbol following valid symbol ('a' = 00011 + 30 ones + 5 ones)
  let aThenEos = fromHex("1fffffffff" as u8*);
  errKind = 0;
  hpackHuffmanDecode(aThenEos.data, aThenEos.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 10;

  // Reject EOS symbol followed by another valid symbol ('a' = 00011 + 30 ones + 'a' = 00011)
  // 00011 111 | 11111111 | 11111111 | 11111111 | 111 00011 = 1f ff ff ff e3
  let aEosA = fromHex("1fffffffe3" as u8*);
  errKind = 0;
  hpackHuffmanDecode(aEosA.data, aEosA.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 11;

  // Reject negative length and null pointer with len > 0
  errKind = 0;
  hpackHuffmanDecode(pad8.data, -1) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 12;

  errKind = 0;
  hpackHuffmanDecode(0 as u8*, 4) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 13;

  return 0;
}

export function test_hpack_rfc7541_c3_requests_no_huffman(): i32 {
  arenaInit(32);
  let enc = new HpackEncoder(4096, false);
  let dec = new HpackDecoder(4096);

  // C.3.1 First Request
  let r1 = new Vector<HttpHeader>(4);
  r1.push(makeHeader(":method" as u8*, "GET" as u8*));
  r1.push(makeHeader(":scheme" as u8*, "http" as u8*));
  r1.push(makeHeader(":path" as u8*, "/" as u8*));
  r1.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  let b1 = enc.encode(r1);
  if (!bufEqualsHex(b1, "828684410f7777772e6578616d706c652e636f6d" as u8*)) return 1;
  let d1 = dec.decode(b1.data, b1.len) catch (_e) { return 2; };
  if (!headersEqual(r1, d1)) return 3;
  if (enc.dynamicTableSize() != 57 || enc.dynamicTableCount() != 1) return 4;
  if (dec.dynamicTableSize() != 57 || dec.dynamicTableCount() != 1) return 5;

  // C.3.2 Second Request
  let r2 = new Vector<HttpHeader>(5);
  r2.push(makeHeader(":method" as u8*, "GET" as u8*));
  r2.push(makeHeader(":scheme" as u8*, "http" as u8*));
  r2.push(makeHeader(":path" as u8*, "/" as u8*));
  r2.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  r2.push(makeHeader("cache-control" as u8*, "no-cache" as u8*));
  let b2 = enc.encode(r2);
  if (!bufEqualsHex(b2, "828684be58086e6f2d6361636865" as u8*)) return 6;
  let d2 = dec.decode(b2.data, b2.len) catch (_e) { return 7; };
  if (!headersEqual(r2, d2)) return 8;
  if (enc.dynamicTableSize() != 110 || enc.dynamicTableCount() != 2) return 9;
  if (dec.dynamicTableSize() != 110 || dec.dynamicTableCount() != 2) return 10;

  // C.3.3 Third Request
  let r3 = new Vector<HttpHeader>(5);
  r3.push(makeHeader(":method" as u8*, "GET" as u8*));
  r3.push(makeHeader(":scheme" as u8*, "https" as u8*));
  r3.push(makeHeader(":path" as u8*, "/index.html" as u8*));
  r3.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  r3.push(makeHeader("custom-key" as u8*, "custom-value" as u8*));
  let b3 = enc.encode(r3);
  if (!bufEqualsHex(b3, "828785bf400a637573746f6d2d6b65790c637573746f6d2d76616c7565" as u8*)) return 11;
  let d3 = dec.decode(b3.data, b3.len) catch (_e) { return 12; };
  if (!headersEqual(r3, d3)) return 13;
  if (enc.dynamicTableSize() != 164 || enc.dynamicTableCount() != 3) return 14;
  if (dec.dynamicTableSize() != 164 || dec.dynamicTableCount() != 3) return 15;

  return 0;
}

export function test_hpack_rfc7541_c4_requests_huffman(): i32 {
  arenaInit(32);
  let enc = new HpackEncoder(); // defaults: maxDynamicSize = 4096, useHuffman = true
  let dec = new HpackDecoder(); // default: maxDynamicSize = 4096

  // C.4.1 First Request
  let r1 = new Vector<HttpHeader>(4);
  r1.push(makeHeader(":method" as u8*, "GET" as u8*));
  r1.push(makeHeader(":scheme" as u8*, "http" as u8*));
  r1.push(makeHeader(":path" as u8*, "/" as u8*));
  r1.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  let b1 = enc.encode(r1);
  if (!bufEqualsHex(b1, "828684418cf1e3c2e5f23a6ba0ab90f4ff" as u8*)) return 1;
  let d1 = dec.decode(b1.data, b1.len) catch (_e) { return 2; };
  if (!headersEqual(r1, d1)) return 3;
  if (enc.dynamicTableSize() != 57 || enc.dynamicTableCount() != 1) return 4;
  if (dec.dynamicTableSize() != 57 || dec.dynamicTableCount() != 1) return 5;

  // C.4.2 Second Request
  let r2 = new Vector<HttpHeader>(5);
  r2.push(makeHeader(":method" as u8*, "GET" as u8*));
  r2.push(makeHeader(":scheme" as u8*, "http" as u8*));
  r2.push(makeHeader(":path" as u8*, "/" as u8*));
  r2.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  r2.push(makeHeader("cache-control" as u8*, "no-cache" as u8*));
  let b2 = enc.encode(r2);
  if (!bufEqualsHex(b2, "828684be5886a8eb10649cbf" as u8*)) return 6;
  let d2 = dec.decode(b2.data, b2.len) catch (_e) { return 7; };
  if (!headersEqual(r2, d2)) return 8;
  if (enc.dynamicTableSize() != 110 || enc.dynamicTableCount() != 2) return 9;
  if (dec.dynamicTableSize() != 110 || dec.dynamicTableCount() != 2) return 10;

  // C.4.3 Third Request
  let r3 = new Vector<HttpHeader>(5);
  r3.push(makeHeader(":method" as u8*, "GET" as u8*));
  r3.push(makeHeader(":scheme" as u8*, "https" as u8*));
  r3.push(makeHeader(":path" as u8*, "/index.html" as u8*));
  r3.push(makeHeader(":authority" as u8*, "www.example.com" as u8*));
  r3.push(makeHeader("custom-key" as u8*, "custom-value" as u8*));
  let b3 = enc.encode(r3);
  if (!bufEqualsHex(b3, "828785bf408825a849e95ba97d7f8925a849e95bb8e8b4bf" as u8*)) return 11;
  let d3 = dec.decode(b3.data, b3.len) catch (_e) { return 12; };
  if (!headersEqual(r3, d3)) return 13;
  if (enc.dynamicTableSize() != 164 || enc.dynamicTableCount() != 3) return 14;
  if (dec.dynamicTableSize() != 164 || dec.dynamicTableCount() != 3) return 15;

  return 0;
}

export function test_hpack_rfc7541_c5_responses_no_huffman(): i32 {
  arenaInit(32);
  let enc = new HpackEncoder(256, false);
  let dec = new HpackDecoder(256);

  // C.5.1 First Response
  let r1 = new Vector<HttpHeader>(4);
  r1.push(makeHeader(":status" as u8*, "302" as u8*));
  r1.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r1.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:21 GMT" as u8*));
  r1.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  let b1 = enc.encode(r1);
  if (!bufEqualsHex(
    b1,
    "4803333032580770726976617465611d4d6f6e2c203231204f637420323031332032303a31333a323120474d546e1768747470733a2f2f7777772e6578616d706c652e636f6d" as u8*
  )) return 1;
  let d1 = dec.decode(b1.data, b1.len) catch (_e) { return 2; };
  if (!headersEqual(r1, d1)) return 3;
  if (enc.dynamicTableSize() != 222 || enc.dynamicTableCount() != 4) return 4;
  if (dec.dynamicTableSize() != 222 || dec.dynamicTableCount() != 4) return 5;

  // C.5.2 Second Response (evicts :status: 302)
  let r2 = new Vector<HttpHeader>(4);
  r2.push(makeHeader(":status" as u8*, "307" as u8*));
  r2.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r2.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:21 GMT" as u8*));
  r2.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  let b2 = enc.encode(r2);
  if (!bufEqualsHex(b2, "4803333037c1c0bf" as u8*)) return 6;
  let d2 = dec.decode(b2.data, b2.len) catch (_e) { return 7; };
  if (!headersEqual(r2, d2)) return 8;
  if (enc.dynamicTableSize() != 222 || enc.dynamicTableCount() != 4) return 9;
  if (dec.dynamicTableSize() != 222 || dec.dynamicTableCount() != 4) return 10;

  // C.5.3 Third Response (multiple evictions -> table size 215, count 3)
  let r3 = new Vector<HttpHeader>(6);
  r3.push(makeHeader(":status" as u8*, "200" as u8*));
  r3.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r3.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:22 GMT" as u8*));
  r3.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  r3.push(makeHeader("content-encoding" as u8*, "gzip" as u8*));
  r3.push(makeHeader("set-cookie" as u8*, "foo=ASDJKHQKBZXOQWEOPIUAXQWEOIU; max-age=3600; version=1" as u8*));
  let b3 = enc.encode(r3);
  if (!bufEqualsHex(
    b3,
    "88c1611d4d6f6e2c203231204f637420323031332032303a31333a323220474d54c05a04677a69707738666f6f3d4153444a4b48514b425a584f5157454f50495541585157454f49553b206d61782d6167653d333630303b2076657273696f6e3d31" as u8*
  )) return 11;
  let d3 = dec.decode(b3.data, b3.len) catch (_e) { return 12; };
  if (!headersEqual(r3, d3)) return 13;
  if (enc.dynamicTableSize() != 215 || enc.dynamicTableCount() != 3) return 14;
  if (dec.dynamicTableSize() != 215 || dec.dynamicTableCount() != 3) return 15;

  return 0;
}

export function test_hpack_rfc7541_c6_responses_huffman(): i32 {
  arenaInit(32);
  let enc = new HpackEncoder(256, true);
  let dec = new HpackDecoder(256);

  // C.6.1 First Response
  let r1 = new Vector<HttpHeader>(4);
  r1.push(makeHeader(":status" as u8*, "302" as u8*));
  r1.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r1.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:21 GMT" as u8*));
  r1.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  let b1 = enc.encode(r1);
  if (!bufEqualsHex(
    b1,
    "488264025885aec3771a4b6196d07abe941054d444a8200595040b8166e082a62d1bff6e919d29ad171863c78f0b97c8e9ae82ae43d3" as u8*
  )) return 1;
  let d1 = dec.decode(b1.data, b1.len) catch (_e) { return 2; };
  if (!headersEqual(r1, d1)) return 3;
  if (enc.dynamicTableSize() != 222 || enc.dynamicTableCount() != 4) return 4;
  if (dec.dynamicTableSize() != 222 || dec.dynamicTableCount() != 4) return 5;

  // C.6.2 Second Response (evicts :status: 302)
  let r2 = new Vector<HttpHeader>(4);
  r2.push(makeHeader(":status" as u8*, "307" as u8*));
  r2.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r2.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:21 GMT" as u8*));
  r2.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  let b2 = enc.encode(r2);
  if (!bufEqualsHex(b2, "4883640effc1c0bf" as u8*)) return 6;
  let d2 = dec.decode(b2.data, b2.len) catch (_e) { return 7; };
  if (!headersEqual(r2, d2)) return 8;
  if (enc.dynamicTableSize() != 222 || enc.dynamicTableCount() != 4) return 9;
  if (dec.dynamicTableSize() != 222 || dec.dynamicTableCount() != 4) return 10;

  // C.6.3 Third Response (multiple evictions -> table size 215, count 3)
  let r3 = new Vector<HttpHeader>(6);
  r3.push(makeHeader(":status" as u8*, "200" as u8*));
  r3.push(makeHeader("cache-control" as u8*, "private" as u8*));
  r3.push(makeHeader("date" as u8*, "Mon, 21 Oct 2013 20:13:22 GMT" as u8*));
  r3.push(makeHeader("location" as u8*, "https://www.example.com" as u8*));
  r3.push(makeHeader("content-encoding" as u8*, "gzip" as u8*));
  r3.push(makeHeader("set-cookie" as u8*, "foo=ASDJKHQKBZXOQWEOPIUAXQWEOIU; max-age=3600; version=1" as u8*));
  let b3 = enc.encode(r3);
  if (!bufEqualsHex(
    b3,
    "88c16196d07abe941054d444a8200595040b8166e084a62d1bffc05a839bd9ab77ad94e7821dd7f2e6c7b335dfdfcd5b3960d5af27087f3672c1ab270fb5291f9587316065c003ed4ee5b1063d5007" as u8*
  )) return 11;
  let d3 = dec.decode(b3.data, b3.len) catch (_e) { return 12; };
  if (!headersEqual(r3, d3)) return 13;
  if (enc.dynamicTableSize() != 215 || enc.dynamicTableCount() != 3) return 14;
  if (dec.dynamicTableSize() != 215 || dec.dynamicTableCount() != 3) return 15;

  return 0;
}

export function test_hpack_table_size_updates_and_errors(): i32 {
  arenaInit(32);
  let enc = new HpackEncoder(4096, true);
  let dec = new HpackDecoder(4096);

  let h1 = new Vector<HttpHeader>(2);
  h1.push(makeHeader("x-alpha" as u8*, "one" as u8*)); // size = 7 + 3 + 32 = 42
  h1.push(makeHeader("x-beta" as u8*, "two" as u8*)); // size = 6 + 3 + 32 = 41
  let w1 = enc.encode(h1);
  let r1 = dec.decode(w1.data, w1.len) catch (_e) { return 1; };
  if (!headersEqual(h1, r1)) return 2;
  if (enc.dynamicTableSize() != 83 || dec.dynamicTableSize() != 83) return 3;

  // Shrink max table size so oldest entry (x-alpha) is evicted -> size = 41
  enc.setMaxTableSize(60);
  if (enc.dynamicTableSize() != 41 || enc.dynamicTableCount() != 1) return 4;
  let h2 = new Vector<HttpHeader>(1);
  h2.push(makeHeader("x-beta" as u8*, "two" as u8*));
  let w2 = enc.encode(h2);
  // First bytes must be dynamic table size update 60 (0x20 | 31 = 0x3f, 60 - 31 = 29 = 0x1d)
  unsafe { if (w2.data[0] != 0x3fu8 || w2.data[1] != 0x1du8) return 5; }
  let r2 = dec.decode(w2.data, w2.len) catch (_e) { return 6; };
  if (!headersEqual(h2, r2)) return 7;
  if (dec.dynamicTableSize() != 41 || dec.dynamicTableCount() != 1) return 8;

  // Double update: shrink to 0 then raise to 128 -> emits 0x20 then 0x3f 0x61
  enc.setMaxTableSize(0);
  enc.setMaxTableSize(128);
  if (enc.dynamicTableSize() != 0 || enc.dynamicTableCount() != 0) return 9;
  let w3 = enc.encode(h2);
  unsafe { if (w3.data[0] != 0x20u8 || w3.data[1] != 0x3fu8 || w3.data[2] != 0x61u8) return 10; }
  let r3 = dec.decode(w3.data, w3.len) catch (_e) { return 11; };
  if (!headersEqual(h2, r3)) return 12;
  if (dec.dynamicTableSize() != 41 || dec.dynamicTableCount() != 1) return 13;

  // Entry larger than max table size clears the table (RFC 7541 §4.4)
  let hugeVal = new ByteBuffer(120);
  for (let i = 0; i < 120; i += 1) hugeVal.writeByte(97 + (i % 26));
  let hHuge = new Vector<HttpHeader>(1);
  hHuge.push(HttpHeader { name: sv("x-huge" as u8*), value: hugeVal.toView() }); // 6+120+32 = 158 > 128
  let wHuge = enc.encode(hHuge);
  let rHuge = dec.decode(wHuge.data, wHuge.len) catch (_e) { return 14; };
  if (!headersEqual(hHuge, rHuge)) return 15;
  if (enc.dynamicTableSize() != 0 || enc.dynamicTableCount() != 0) return 16;
  if (dec.dynamicTableSize() != 0 || dec.dynamicTableCount() != 0) return 17;

  // Decoder rejects size update exceeding maxAllowedSize
  dec.setMaxTableSize(64);
  let badUpd = new ByteBuffer(2);
  badUpd.writeByte(0x3f); // 31
  badUpd.writeByte(34); // 31 + 34 = 65 > 64
  let errKind = 0;
  dec.decode(badUpd.data, badUpd.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 18;

  // Decoder rejects size update appearing after a header field
  let midUpd = new ByteBuffer(2);
  midUpd.writeByte(0x82); // :method: GET
  midUpd.writeByte(0x20); // size update = 0 after header field
  errKind = 0;
  dec.decode(midUpd.data, midUpd.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 19;

  // Decoder rejects out-of-range dynamic index (62 when table is empty)
  let badIdx = new ByteBuffer(1);
  badIdx.writeByte(0xbe); // indexed 62
  errKind = 0;
  dec.decode(badIdx.data, badIdx.len) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 20;

  return 0;
}
