// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 4 verification: pure-ModelScript PostgreSQL Wire Protocol v3 codec & SCRAM-SHA-256 helpers.
import { ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  PG_AUTH_OK,
  PG_AUTH_SASL,
  PG_PROTOCOL_VERSION,
  PgMessageKind,
  SqliteValue,
  pgDecodeMessage,
  pgEncodeBind,
  pgEncodeExecute,
  pgEncodeParse,
  pgEncodePassword,
  pgEncodeQuery,
  pgEncodeStartup,
  pgEncodeSync,
  pgEncodeTerminate,
  pgParseAuthCode,
  pgParseDataRow,
  pgParseErrorResponse,
  pgParseRowDescription,
  pgScramClientFirst,
  pgScramComputeProof,
} from "../src/db/index";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function byteAt(buf: ByteBuffer, idx: isize): i32 {
  unsafe {
    return buf.data[idx] as i32;
  }
}

function beI32At(buf: ByteBuffer, offset: isize): i32 {
  let b0 = byteAt(buf, offset) & 0xff;
  let b1 = byteAt(buf, offset + 1) & 0xff;
  let b2 = byteAt(buf, offset + 2) & 0xff;
  let b3 = byteAt(buf, offset + 3) & 0xff;
  return (((b0 as u32) << (24 as u32)) | ((b1 as u32) << (16 as u32)) | ((b2 as u32) << (8 as u32)) | (b3 as u32)) as i32;
}

function beI16At(buf: ByteBuffer, offset: isize): i32 {
  return ((byteAt(buf, offset) & 0xff) << 8) | (byteAt(buf, offset + 1) & 0xff);
}

function writeTestBeI16(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 8) & 0xff);
  buf.writeByte(v & 0xff);
}

function writeTestBeI32(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 24) & 0xff);
  buf.writeByte((v >> 16) & 0xff);
  buf.writeByte((v >> 8) & 0xff);
  buf.writeByte(v & 0xff);
}

function writeTestCString(buf: ByteBuffer, str: String): void {
  if (str.len > 0) buf.writeView(str);
  buf.writeByte(0);
}

function buildBackendFrame(tag: i32, payload: ByteBuffer): ByteBuffer {
  let frame = new ByteBuffer(5 + payload.len);
  frame.writeByte(tag);
  writeTestBeI32(frame, (4 + payload.len) as i32);
  if (payload.len > 0) frame.writeBytes(payload.data, payload.len);
  return frame;
}

function unwrapOpt(v: String?, fallback: String): String {
  return v if v != null else fallback;
}

export function test_pg_frontend_encoders_basic(): i32 {
  arenaInit(16);

  // StartupMessage
  let startup = pgEncodeStartup(s("alice" as u8*), s("appdb" as u8*));
  // 4(len) + 4(ver) + "user\0" (5) + "alice\0" (6) + "database\0" (9) + "appdb\0" (6) + "\0" (1) = 35
  if (assertEqual(startup.len, 35 as isize) != 0) return 1;
  if (assertEqual(beI32At(startup, 0), 35) != 0) return 2;
  if (assertEqual(beI32At(startup, 4), PG_PROTOCOL_VERSION) != 0) return 3;
  if (assertTrue(String.new((startup.data as usize) + 8, 4).equals(s("user" as u8*))) != 0) return 4;
  if (assertEqual(byteAt(startup, 12), 0) != 0) return 5;
  if (assertTrue(String.new((startup.data as usize) + 13, 5).equals(s("alice" as u8*))) != 0) return 6;
  if (assertEqual(byteAt(startup, 18), 0) != 0) return 7;
  if (assertTrue(String.new((startup.data as usize) + 19, 8).equals(s("database" as u8*))) != 0) return 8;
  if (assertEqual(byteAt(startup, 27), 0) != 0) return 9;
  if (assertTrue(String.new((startup.data as usize) + 28, 5).equals(s("appdb" as u8*))) != 0) return 10;
  if (assertEqual(byteAt(startup, 33), 0) != 0) return 11;
  if (assertEqual(byteAt(startup, 34), 0) != 0) return 12;

  // PasswordMessage
  let pw = pgEncodePassword(s("s3cr3t" as u8*));
  if (assertEqual(byteAt(pw, 0), 112) != 0) return 13; // 'p'
  if (assertEqual(beI32At(pw, 1), 11) != 0) return 14; // 4 + 6 + 1
  if (assertEqual(pw.len, 12 as isize) != 0) return 15;
  if (assertTrue(String.new((pw.data as usize) + 5, 6).equals(s("s3cr3t" as u8*))) != 0) return 16;
  if (assertEqual(byteAt(pw, 11), 0) != 0) return 17;

  // Query
  let qSql = s("SELECT 1" as u8*);
  let q = pgEncodeQuery(qSql);
  if (assertEqual(byteAt(q, 0), 81) != 0) return 18; // 'Q'
  if (assertEqual(beI32At(q, 1), 13) != 0) return 19; // 4 + 8 + 1
  if (assertEqual(q.len, 14 as isize) != 0) return 20;
  if (assertTrue(String.new((q.data as usize) + 5, 8).equals(qSql)) != 0) return 21;
  if (assertEqual(byteAt(q, 13), 0) != 0) return 22;

  // Parse
  let p = pgEncodeParse(s("s1" as u8*), s("SELECT $1" as u8*));
  // 'P'(1) + len(4) + "s1\0"(3) + "SELECT $1\0"(10) + paramCount(2) = 20
  if (assertEqual(byteAt(p, 0), 80) != 0) return 23; // 'P'
  if (assertEqual(beI32At(p, 1), 19) != 0) return 24;
  if (assertEqual(p.len, 20 as isize) != 0) return 25;
  if (assertTrue(String.new((p.data as usize) + 5, 2).equals(s("s1" as u8*))) != 0) return 26;
  if (assertEqual(byteAt(p, 7), 0) != 0) return 27;
  if (assertTrue(String.new((p.data as usize) + 8, 9).equals(s("SELECT $1" as u8*))) != 0) return 28;
  if (assertEqual(byteAt(p, 17), 0) != 0) return 29;
  if (assertEqual(beI16At(p, 18), 0) != 0) return 30;

  // Execute
  let ex = pgEncodeExecute(s("p1" as u8*), 25);
  // 'E'(1) + len(4) + "p1\0"(3) + maxRows(4) = 12
  if (assertEqual(byteAt(ex, 0), 69) != 0) return 31; // 'E'
  if (assertEqual(beI32At(ex, 1), 11) != 0) return 32;
  if (assertEqual(ex.len, 12 as isize) != 0) return 33;
  if (assertTrue(String.new((ex.data as usize) + 5, 2).equals(s("p1" as u8*))) != 0) return 34;
  if (assertEqual(byteAt(ex, 7), 0) != 0) return 35;
  if (assertEqual(beI32At(ex, 8), 25) != 0) return 36;

  // Sync
  let sync = pgEncodeSync();
  if (assertEqual(sync.len, 5 as isize) != 0) return 37;
  if (assertEqual(byteAt(sync, 0), 83) != 0) return 38; // 'S'
  if (assertEqual(beI32At(sync, 1), 4) != 0) return 39;

  // Terminate
  let term = pgEncodeTerminate();
  if (assertEqual(term.len, 5 as isize) != 0) return 40;
  if (assertEqual(byteAt(term, 0), 88) != 0) return 41; // 'X'
  if (assertEqual(beI32At(term, 1), 4) != 0) return 42;

  return 0;
}

export function test_pg_encode_bind_all_types(): i32 {
  arenaInit(16);

  let params = new Vector<SqliteValue>(4);
  params.push(SqliteValue.Int(42));
  params.push(SqliteValue.Float(3.5));
  params.push(SqliteValue.Text(s("hello" as u8*)));
  params.push(SqliteValue.Null);

  let b = pgEncodeBind(s("" as u8*), s("st" as u8*), params);
  if (assertEqual(byteAt(b, 0), 66) != 0) return 1; // 'B'
  if (assertEqual(beI32At(b, 1), (b.len - 1) as i32) != 0) return 2;

  let pos: isize = 5;
  // portal ""\0
  if (assertEqual(byteAt(b, pos), 0) != 0) return 3;
  pos += 1;
  // stmt "st"\0
  if (assertTrue(String.new((b.data as usize) + pos, 2).equals(s("st" as u8*))) != 0) return 4;
  pos += 2;
  if (assertEqual(byteAt(b, pos), 0) != 0) return 5;
  pos += 1;
  // fmtCount = 0
  if (assertEqual(beI16At(b, pos), 0) != 0) return 6;
  pos += 2;
  // paramCount = 4
  if (assertEqual(beI16At(b, pos), 4) != 0) return 7;
  pos += 2;

  // Param 0: Int(42) -> len=2, "42"
  let l0 = beI32At(b, pos);
  pos += 4;
  if (assertEqual(l0, 2) != 0) return 8;
  if (assertTrue(String.new((b.data as usize) + pos, 2).equals(s("42" as u8*))) != 0) return 9;
  pos += 2;

  // Param 1: Float(3.5) -> len=3, "3.5"
  let l1 = beI32At(b, pos);
  pos += 4;
  if (assertEqual(l1, 3) != 0) return 10;
  if (assertTrue(String.new((b.data as usize) + pos, 3).equals(s("3.5" as u8*))) != 0) return 11;
  pos += 3;

  // Param 2: Text("hello") -> len=5, "hello"
  let l2 = beI32At(b, pos);
  pos += 4;
  if (assertEqual(l2, 5) != 0) return 12;
  if (assertTrue(String.new((b.data as usize) + pos, 5).equals(s("hello" as u8*))) != 0) return 13;
  pos += 5;

  // Param 3: Null -> -1
  let l3 = beI32At(b, pos);
  pos += 4;
  if (assertEqual(l3, -1) != 0) return 14;

  // resultFmtCount = 0
  if (assertEqual(beI16At(b, pos), 0) != 0) return 15;
  pos += 2;
  if (assertEqual(pos, b.len) != 0) return 16;

  return 0;
}

export function test_pg_decode_backend_messages(): i32 {
  arenaInit(16);

  // Build stream containing: Auth(Ok), Auth(SASL), RowDescription, DataRow (with null & UTF-8 "مرحبا"),
  // CommandComplete, ErrorResponse (SQLSTATE 23505), ReadyForQuery.
  let stream = new ByteBuffer(256);

  // 1. AuthenticationOk
  let authOkPayload = new ByteBuffer(4);
  writeTestBeI32(authOkPayload, PG_AUTH_OK);
  let fAuthOk = buildBackendFrame(82, authOkPayload); // 'R'
  stream.writeBytes(fAuthOk.data, fAuthOk.len);

  // 2. AuthenticationSASL
  let authSaslPayload = new ByteBuffer(16);
  writeTestBeI32(authSaslPayload, PG_AUTH_SASL);
  writeTestCString(authSaslPayload, s("SCRAM-SHA-256" as u8*));
  authSaslPayload.writeByte(0);
  let fAuthSasl = buildBackendFrame(82, authSaslPayload); // 'R'
  stream.writeBytes(fAuthSasl.data, fAuthSasl.len);

  // 3. RowDescription (2 columns: id int4, greeting text)
  let rdPayload = new ByteBuffer(64);
  writeTestBeI16(rdPayload, 2);
  writeTestCString(rdPayload, s("id" as u8*));
  writeTestBeI32(rdPayload, 16384); // tableOid
  writeTestBeI16(rdPayload, 1);     // attrNum
  writeTestBeI32(rdPayload, 23);    // typeOid (int4)
  writeTestBeI16(rdPayload, 4);     // typeSize
  writeTestBeI32(rdPayload, -1);    // typeMod
  writeTestBeI16(rdPayload, 0);     // formatCode (text)

  writeTestCString(rdPayload, s("greeting" as u8*));
  writeTestBeI32(rdPayload, 16384);
  writeTestBeI16(rdPayload, 2);
  writeTestBeI32(rdPayload, 25);    // typeOid (text)
  writeTestBeI16(rdPayload, -1);
  writeTestBeI32(rdPayload, -1);
  writeTestBeI16(rdPayload, 0);
  let fRd = buildBackendFrame(84, rdPayload); // 'T'
  stream.writeBytes(fRd.data, fRd.len);

  // 4. DataRow (4 cols: "7", null, "مرحبا", "")
  let arabic = s("مرحبا" as u8*);
  let drPayload = new ByteBuffer(40);
  writeTestBeI16(drPayload, 4);
  writeTestBeI32(drPayload, 1);
  drPayload.writeByte(55); // '7'
  writeTestBeI32(drPayload, -1); // NULL
  writeTestBeI32(drPayload, arabic.len as i32);
  drPayload.writeView(arabic);
  writeTestBeI32(drPayload, 0); // empty string ""
  let fDr = buildBackendFrame(68, drPayload); // 'D'
  stream.writeBytes(fDr.data, fDr.len);

  // 5. CommandComplete ("SELECT 1\0")
  let ccPayload = new ByteBuffer(16);
  writeTestCString(ccPayload, s("SELECT 1" as u8*));
  let fCc = buildBackendFrame(67, ccPayload); // 'C'
  stream.writeBytes(fCc.data, fCc.len);

  // 6. ErrorResponse (S=ERROR, C=23505, M=duplicate key value)
  let errPayload = new ByteBuffer(64);
  errPayload.writeByte(83); // 'S'
  writeTestCString(errPayload, s("ERROR" as u8*));
  errPayload.writeByte(67); // 'C'
  writeTestCString(errPayload, s("23505" as u8*));
  errPayload.writeByte(77); // 'M'
  writeTestCString(errPayload, s("duplicate key value" as u8*));
  errPayload.writeByte(0);
  let fErr = buildBackendFrame(69, errPayload); // 'E'
  stream.writeBytes(fErr.data, fErr.len);

  // 7. ReadyForQuery ('I' idle)
  let rfqPayload = new ByteBuffer(1);
  rfqPayload.writeByte(73); // 'I'
  let fRfq = buildBackendFrame(90, rfqPayload); // 'Z'
  stream.writeBytes(fRfq.data, fRfq.len);

  // Decode all 7 messages sequentially.
  let off: isize = 0;

  let r1 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 1; };
  off += r1.bytesConsumed;
  if (assertTrue(r1.message.kind == PgMessageKind.Authentication) != 0) return 2;
  if (assertEqual(pgParseAuthCode(r1.message.payload), PG_AUTH_OK) != 0) return 3;

  let r2 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 4; };
  off += r2.bytesConsumed;
  if (assertTrue(r2.message.kind == PgMessageKind.Authentication) != 0) return 5;
  if (assertEqual(pgParseAuthCode(r2.message.payload), PG_AUTH_SASL) != 0) return 6;

  let r3 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 7; };
  off += r3.bytesConsumed;
  if (assertTrue(r3.message.kind == PgMessageKind.RowDescription) != 0) return 8;
  let cols = pgParseRowDescription(r3.message.payload) catch (e) { return 9; };
  if (assertEqual(cols.len, 2 as isize) != 0) return 10;
  let c0 = cols.get(0);
  if (assertTrue(c0.name.equals(s("id" as u8*))) != 0) return 11;
  if (assertEqual(c0.tableOid, 16384) != 0) return 12;
  if (assertEqual(c0.attrNum as i32, 1) != 0) return 13;
  if (assertEqual(c0.typeOid, 23) != 0) return 14;
  if (assertEqual(c0.typeSize as i32, 4) != 0) return 15;
  if (assertEqual(c0.typeMod, -1) != 0) return 16;
  if (assertEqual(c0.formatCode as i32, 0) != 0) return 17;
  let c1 = cols.get(1);
  if (assertTrue(c1.name.equals(s("greeting" as u8*))) != 0) return 18;
  if (assertEqual(c1.typeOid, 25) != 0) return 19;
  if (assertEqual(c1.typeSize as i32, -1) != 0) return 20;

  let r4 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 21; };
  off += r4.bytesConsumed;
  if (assertTrue(r4.message.kind == PgMessageKind.DataRow) != 0) return 22;
  let row = pgParseDataRow(r4.message.payload) catch (e) { return 23; };
  if (assertEqual(row.len(), 4 as isize) != 0) return 24;
  if (assertFalse(row.isNull(0)) != 0) return 25;
  let v0 = row.get(0);
  if (assertTrue(v0 != null) != 0) return 26;
  if (assertTrue(unwrapOpt(v0, s("" as u8*)).equals(s("7" as u8*))) != 0) return 27;
  if (assertTrue(row.isNull(1)) != 0) return 28;
  let v1 = row.get(1);
  if (assertTrue(v1 == null) != 0) return 29;
  if (assertFalse(row.isNull(2)) != 0) return 30;
  let v2 = row.get(2);
  if (assertTrue(v2 != null) != 0) return 31;
  if (assertTrue(unwrapOpt(v2, s("" as u8*)).equals(arabic)) != 0) return 32;
  if (assertFalse(row.isNull(3)) != 0) return 33;
  let v3 = row.get(3);
  if (assertTrue(v3 != null) != 0) return 34;
  if (assertEqual(unwrapOpt(v3, s("fallback" as u8*)).len, 0 as isize) != 0) return 35;

  let r5 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 36; };
  off += r5.bytesConsumed;
  if (assertTrue(r5.message.kind == PgMessageKind.CommandComplete) != 0) return 37;
  if (assertTrue(String.new(r5.message.payload.data as usize, 8).equals(s("SELECT 1" as u8*))) != 0) return 38;

  let r6 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 39; };
  off += r6.bytesConsumed;
  if (assertTrue(r6.message.kind == PgMessageKind.ErrorResponse) != 0) return 40;
  let errInfo = pgParseErrorResponse(r6.message.payload);
  if (assertTrue(errInfo.severity.equals(s("ERROR" as u8*))) != 0) return 41;
  if (assertTrue(errInfo.code.equals(s("23505" as u8*))) != 0) return 42;
  if (assertTrue(errInfo.message.equals(s("duplicate key value" as u8*))) != 0) return 43;

  let r7 = pgDecodeMessage(stream.data, stream.len, off) catch (e) { return 44; };
  off += r7.bytesConsumed;
  if (assertTrue(r7.message.kind == PgMessageKind.ReadyForQuery) != 0) return 45;
  if (assertEqual(byteAt(r7.message.payload, 0), 73) != 0) return 46;
  if (assertEqual(off, stream.len) != 0) return 47;

  return 0;
}

export function test_pg_decode_truncated_frame_error(): i32 {
  arenaInit(16);

  // Truncated header (only 3 bytes)
  let shortHdr = new ByteBuffer(4);
  shortHdr.writeByte(90);
  shortHdr.writeByte(0);
  shortHdr.writeByte(0);
  let hdrErrKind: i32 = -1;
  let _r1 = pgDecodeMessage(shortHdr.data, shortHdr.len, 0) catch (e) {
    hdrErrKind = e.kind;
  };
  if (assertEqual(hdrErrKind, ErrorKind.UnexpectedEof as i32) != 0) return 1;

  // Truncated payload (declares len=10, only 4 payload bytes present instead of 6)
  let shortBody = new ByteBuffer(16);
  shortBody.writeByte(68);
  writeTestBeI32(shortBody, 10);
  shortBody.writeByte(1);
  shortBody.writeByte(2);
  let bodyErrKind: i32 = -1;
  let _r2 = pgDecodeMessage(shortBody.data, shortBody.len, 0) catch (e) {
    bodyErrKind = e.kind;
  };
  if (assertEqual(bodyErrKind, ErrorKind.UnexpectedEof as i32) != 0) return 2;

  // Invalid message length (< 4)
  let badLen = new ByteBuffer(8);
  badLen.writeByte(90);
  writeTestBeI32(badLen, 3);
  let lenErrKind: i32 = -1;
  let _r3 = pgDecodeMessage(badLen.data, badLen.len, 0) catch (e) {
    lenErrKind = e.kind;
  };
  if (assertEqual(lenErrKind, ErrorKind.InvalidInput as i32) != 0) return 3;

  return 0;
}

export function test_pg_scram_sha256_helpers(): i32 {
  arenaInit(16);

  let clientFirst = pgScramClientFirst(s("user" as u8*), s("fyko+d2lbbFgONRv9qkxdawL" as u8*));
  if (assertTrue(clientFirst.equals(s("n,,n=user,r=fyko+d2lbbFgONRv9qkxdawL" as u8*))) != 0) return 1;

  let salt1 = s("QSXCR+Q6sek8bf92" as u8*);
  let salt2 = s("DIFFERENT_SALT_1" as u8*);
  let auth1 = s("n=user,r=fyko+d2lbbFgONRv9qkxdawL,r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j,s=QSXCR+Q6sek8bf92,i=4096,c=biws,r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j" as u8*);
  let auth2 = s("n=user,r=other,r=other2,s=QSXCR+Q6sek8bf92,i=4096,c=biws,r=other2" as u8*);

  let proof1a = pgScramComputeProof(s("pencil" as u8*), salt1.data, salt1.len, 16, auth1);
  let proof1b = pgScramComputeProof(s("pencil" as u8*), salt1.data, salt1.len, 16, auth1);
  // 32-byte SHA-256 XOR proof Base64-encoded is always 44 chars.
  if (assertEqual(proof1a.len, 44 as isize) != 0) return 2;
  if (assertTrue(proof1a.equals(proof1b)) != 0) return 3;

  // Sensitivity to password, salt, and authMessage.
  let diffPw = pgScramComputeProof(s("pencil!" as u8*), salt1.data, salt1.len, 16, auth1);
  if (assertEqual(diffPw.len, 44 as isize) != 0) return 4;
  if (assertFalse(proof1a.equals(diffPw)) != 0) return 5;

  let diffSalt = pgScramComputeProof(s("pencil" as u8*), salt2.data, salt2.len, 16, auth1);
  if (assertEqual(diffSalt.len, 44 as isize) != 0) return 6;
  if (assertFalse(proof1a.equals(diffSalt)) != 0) return 7;

  let diffAuth = pgScramComputeProof(s("pencil" as u8*), salt1.data, salt1.len, 16, auth2);
  if (assertEqual(diffAuth.len, 44 as isize) != 0) return 8;
  if (assertFalse(proof1a.equals(diffAuth)) != 0) return 9;

  return 0;
}
