// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 verification: pure-ModelScript PgConfig, pgCollectQueryResult, and PgPool lifecycle.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { PG_AUTH_OK } from "../src/db/postgres";
import { PgConfig, PgPool, pgCollectQueryResult } from "../src/db/pg-client";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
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

function appendBackendFrame(stream: ByteBuffer, tag: i32, payload: ByteBuffer): void {
  stream.writeByte(tag);
  writeTestBeI32(stream, (4 + payload.len) as i32);
  if (payload.len > 0) stream.writeBytes(payload.data, payload.len);
}

function unwrapOpt(v: String?, fallback: String): String {
  return v if v != null else fallback;
}

export function test_pg_config_and_pool_lifecycle(): i32 {
  arenaInit(16);

  let cfg = PgConfig.new(
    s("127.0.0.1" as u8*),
    5432,
    s("postgres" as u8*),
    s("secret" as u8*),
    s("modelscript" as u8*),
    4
  );
  if (assertTrue(cfg.host.equals(s("127.0.0.1" as u8*))) != 0) return 1;
  if (assertEqual(cfg.port, 5432) != 0) return 2;
  if (assertTrue(cfg.user.equals(s("postgres" as u8*))) != 0) return 3;
  if (assertTrue(cfg.password.equals(s("secret" as u8*))) != 0) return 4;
  if (assertTrue(cfg.database.equals(s("modelscript" as u8*))) != 0) return 5;
  if (assertEqual(cfg.maxConnections, 4) != 0) return 6;

  let pool = new PgPool(cfg);
  if (assertEqual(pool.idleCount(), 0 as isize) != 0) return 7;
  if (assertEqual(pool.maxConnections(), 4) != 0) return 8;
  pool.closeAll();
  if (assertEqual(pool.idleCount(), 0 as isize) != 0) return 9;
  return 0;
}

export function test_pg_collect_query_result_multi_row_utf8(): i32 {
  arenaInit(16);

  let stream = new ByteBuffer(256);

  // Ignored preamble frames: ParseComplete ('1'), BindComplete ('2'), ParameterStatus ('S'), AuthenticationOk ('R')
  appendBackendFrame(stream, 49, new ByteBuffer(0));
  appendBackendFrame(stream, 50, new ByteBuffer(0));

  let psPayload = new ByteBuffer(32);
  writeTestCString(psPayload, s("server_version" as u8*));
  writeTestCString(psPayload, s("16.2" as u8*));
  appendBackendFrame(stream, 83, psPayload);

  let authPayload = new ByteBuffer(4);
  writeTestBeI32(authPayload, PG_AUTH_OK);
  appendBackendFrame(stream, 82, authPayload);

  // RowDescription: id (int4), label (text), note (text)
  let rdPayload = new ByteBuffer(96);
  writeTestBeI16(rdPayload, 3);
  writeTestCString(rdPayload, s("id" as u8*));
  writeTestBeI32(rdPayload, 16384);
  writeTestBeI16(rdPayload, 1);
  writeTestBeI32(rdPayload, 23);
  writeTestBeI16(rdPayload, 4);
  writeTestBeI32(rdPayload, -1);
  writeTestBeI16(rdPayload, 0);

  writeTestCString(rdPayload, s("label" as u8*));
  writeTestBeI32(rdPayload, 16384);
  writeTestBeI16(rdPayload, 2);
  writeTestBeI32(rdPayload, 25);
  writeTestBeI16(rdPayload, -1);
  writeTestBeI32(rdPayload, -1);
  writeTestBeI16(rdPayload, 0);

  writeTestCString(rdPayload, s("note" as u8*));
  writeTestBeI32(rdPayload, 16384);
  writeTestBeI16(rdPayload, 3);
  writeTestBeI32(rdPayload, 25);
  writeTestBeI16(rdPayload, -1);
  writeTestBeI32(rdPayload, -1);
  writeTestBeI16(rdPayload, 0);
  appendBackendFrame(stream, 84, rdPayload);

  // DataRow 1: "1", "مرحبا", ""
  let arabic = s("مرحبا" as u8*);
  let dr1 = new ByteBuffer(48);
  writeTestBeI16(dr1, 3);
  writeTestBeI32(dr1, 1);
  dr1.writeByte(49); // '1'
  writeTestBeI32(dr1, arabic.len as i32);
  dr1.writeView(arabic);
  writeTestBeI32(dr1, 0); // ""
  appendBackendFrame(stream, 68, dr1);

  // DataRow 2: "2", NULL, "ok"
  let dr2 = new ByteBuffer(32);
  writeTestBeI16(dr2, 3);
  writeTestBeI32(dr2, 1);
  dr2.writeByte(50); // '2'
  writeTestBeI32(dr2, -1); // NULL
  writeTestBeI32(dr2, 2);
  dr2.writeString("ok" as u8*);
  appendBackendFrame(stream, 68, dr2);

  // CommandComplete: "SELECT 2\0"
  let ccPayload = new ByteBuffer(16);
  writeTestCString(ccPayload, s("SELECT 2" as u8*));
  appendBackendFrame(stream, 67, ccPayload);

  // ReadyForQuery: 'I'
  let rfqPayload = new ByteBuffer(1);
  rfqPayload.writeByte(73);
  appendBackendFrame(stream, 90, rfqPayload);

  let res = pgCollectQueryResult(stream) catch (_e) { return 1; };
  if (assertEqual(res.columns.len, 3 as isize) != 0) return 2;
  if (assertTrue(res.columns.get(0).name.equals(s("id" as u8*))) != 0) return 3;
  if (assertTrue(res.columns.get(1).name.equals(s("label" as u8*))) != 0) return 4;
  if (assertTrue(res.columns.get(2).name.equals(s("note" as u8*))) != 0) return 5;
  if (assertEqual(res.rowCount(), 2 as isize) != 0) return 6;
  if (assertTrue(res.commandTag.equals(s("SELECT 2" as u8*))) != 0) return 7;

  let row0 = res.rows.get(0);
  if (assertTrue(unwrapOpt(row0.get(0), s("" as u8*)).equals(s("1" as u8*))) != 0) return 8;
  if (assertTrue(unwrapOpt(row0.get(1), s("" as u8*)).equals(arabic)) != 0) return 9;
  if (assertFalse(row0.isNull(2)) != 0) return 10;
  if (assertEqual(unwrapOpt(row0.get(2), s("fallback" as u8*)).len, 0 as isize) != 0) return 11;

  let row1 = res.rows.get(1);
  if (assertTrue(unwrapOpt(row1.get(0), s("" as u8*)).equals(s("2" as u8*))) != 0) return 12;
  if (assertTrue(row1.isNull(1)) != 0) return 13;
  if (assertTrue(row1.get(1) == null) != 0) return 14;
  if (assertTrue(unwrapOpt(row1.get(2), s("" as u8*)).equals(s("ok" as u8*))) != 0) return 15;
  return 0;
}

export function test_pg_collect_query_result_error_response(): i32 {
  arenaInit(16);

  let stream = new ByteBuffer(128);
  let errPayload = new ByteBuffer(64);
  errPayload.writeByte(83); // 'S'
  writeTestCString(errPayload, s("ERROR" as u8*));
  errPayload.writeByte(67); // 'C'
  writeTestCString(errPayload, s("42P01" as u8*));
  errPayload.writeByte(77); // 'M'
  writeTestCString(errPayload, s("relation does not exist" as u8*));
  errPayload.writeByte(0);
  appendBackendFrame(stream, 69, errPayload);

  let rfqPayload = new ByteBuffer(1);
  rfqPayload.writeByte(73);
  appendBackendFrame(stream, 90, rfqPayload);

  let errKind: i32 = -1;
  let errMsg = String.new(0, 0);
  let _res = pgCollectQueryResult(stream) catch (e) {
    errKind = e.kind;
    errMsg = e.describe();
  };
  if (assertEqual(errKind, ErrorKind.Other as i32) != 0) return 1;
  if (assertTrue(errMsg.contains(s("42P01" as u8*))) != 0) return 2;
  if (assertTrue(errMsg.contains(s("relation does not exist" as u8*))) != 0) return 3;
  return 0;
}

export function test_pg_collect_query_result_missing_ready(): i32 {
  arenaInit(16);

  let stream = new ByteBuffer(32);
  let ccPayload = new ByteBuffer(16);
  writeTestCString(ccPayload, s("SELECT 0" as u8*));
  appendBackendFrame(stream, 67, ccPayload);

  let errKind: i32 = -1;
  let _res = pgCollectQueryResult(stream) catch (e) {
    errKind = e.kind;
  };
  if (assertEqual(errKind, ErrorKind.UnexpectedEof as i32) != 0) return 1;
  return 0;
}
