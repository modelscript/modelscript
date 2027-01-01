// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 1 Track 1C verification: unified dual-dialect DbValue/DbRow/DbExecutor,
// SQLite & Postgres query builders, and Postgres SSLRequest / SSLResponse helpers.
// Intentionally free of `@external("dl", ...)` / SQLite FFI so it runs on C23, WASM, and elf-x64.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Currency, Money } from "@modelscript/std/core/money";
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  DbExecutor,
  DbRow,
  DbValue,
  SqlDialect,
  dbValueFromSqlite,
  dbValueToSqlite,
} from "../src/db/value";
import {
  DeleteBuilder,
  InsertBuilder,
  SelectBuilder,
  UpdateBuilder,
} from "../src/db/query-builder";
import {
  PG_SSL_REQUEST_CODE,
  PgSslMode,
  pgEncodeSslRequest,
  pgParseSslResponseByte,
} from "../src/db/pg-client";
import { PgCell, PgColumnDesc, PgDataRow } from "../src/db/postgres";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

class MockDbExecutor extends DbExecutor {
  txBegan: i32;
  txCommitted: i32;
  txRolledBack: i32;

  constructor() {
    this.txBegan = 0;
    this.txCommitted = 0;
    this.txRolledBack = 0;
  }

  override dialect(): SqlDialect {
    return SqlDialect.Postgres;
  }

  override execSql(sql: String, params: Vector<DbValue>): i32 throws Error {
    let _s = sql;
    return params.len as i32;
  }

  override querySql(sql: String, params: Vector<DbValue>): Vector<DbRow> throws Error {
    let _s = sql;
    let _p = params;
    return new Vector<DbRow>(0);
  }

  override beginTx(): void throws Error {
    this.txBegan += 1;
  }

  override commitTx(): void throws Error {
    this.txCommitted += 1;
  }

  override rollbackTx(): void throws Error {
    this.txRolledBack += 1;
  }
}

export function test_select_builder_dual_dialect_joins_in_null_group(): i32 {
  arenaInit(16);

  let statuses = new Vector<DbValue>(2);
  statuses.push(DbValue.Text(s("open" as u8*)));
  statuses.push(DbValue.Text(s("pending" as u8*)));

  let builder = new SelectBuilder(s("invoices" as u8*))
    .select(s("invoices.id" as u8*))
    .select(s("customers.name" as u8*))
    .innerJoin(s("customers" as u8*), s("customers.id = invoices.customer_id" as u8*))
    .leftJoin(s("payments" as u8*), s("payments.invoice_id = invoices.id" as u8*))
    .whereDb(s("invoices.tenant_id" as u8*), s("=" as u8*), DbValue.Text(s("t-01" as u8*)))
    .whereIn(s("invoices.status" as u8*), statuses)
    .whereNull(s("invoices.deleted_at" as u8*))
    .whereNotNull(s("invoices.issued_at" as u8*))
    .groupBy(s("invoices.id" as u8*))
    .groupBy(s("customers.name" as u8*))
    .orderBy(s("invoices.id" as u8*), true)
    .limit(25)
    .offset(50);

  let sq = builder.buildFor(SqlDialect.Sqlite);
  let expectedSqlite = s(
    "SELECT invoices.id, customers.name FROM invoices INNER JOIN customers ON customers.id = invoices.customer_id LEFT JOIN payments ON payments.invoice_id = invoices.id WHERE invoices.tenant_id = ? AND invoices.status IN (?, ?) AND invoices.deleted_at IS NULL AND invoices.issued_at IS NOT NULL GROUP BY invoices.id, customers.name ORDER BY invoices.id DESC LIMIT ? OFFSET ?" as u8*
  );
  if (assertTrue(sq.sql.equals(expectedSqlite)) != 0) return 1;
  if (assertEqual(sq.params.len, 5 as isize) != 0) return 2;
  if (assertTrue(sq.dialect == SqlDialect.Sqlite) != 0) return 3;

  let pg = builder.buildFor(SqlDialect.Postgres);
  let expectedPg = s(
    "SELECT invoices.id, customers.name FROM invoices INNER JOIN customers ON customers.id = invoices.customer_id LEFT JOIN payments ON payments.invoice_id = invoices.id WHERE invoices.tenant_id = $1 AND invoices.status IN ($2, $3) AND invoices.deleted_at IS NULL AND invoices.issued_at IS NOT NULL GROUP BY invoices.id, customers.name ORDER BY invoices.id DESC LIMIT $4 OFFSET $5" as u8*
  );
  if (assertTrue(pg.sql.equals(expectedPg)) != 0) return 4;
  if (assertEqual(pg.params.len, 5 as isize) != 0) return 5;
  if (assertTrue(pg.dialect == SqlDialect.Postgres) != 0) return 6;
  return 0;
}

export function test_insert_update_delete_builders_dual_dialect(): i32 {
  arenaInit(16);

  // Insert with ON CONFLICT DO UPDATE + RETURNING
  let updCols = new Vector<String>(2);
  updCols.push(s("balance" as u8*));
  updCols.push(s("active" as u8*));

  let insBuilder = new InsertBuilder(s("accounts" as u8*))
    .setDb(s("id" as u8*), DbValue.Int(101))
    .setDb(s("balance" as u8*), DbValue.Int(5000))
    .setDb(s("active" as u8*), DbValue.Bool(true))
    .onConflictDoUpdate(s("id" as u8*), updCols)
    .returning(s("id, balance" as u8*));

  let insSq = insBuilder.buildFor(SqlDialect.Sqlite);
  let expInsSq = s(
    "INSERT INTO accounts (id, balance, active) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET balance = EXCLUDED.balance, active = EXCLUDED.active RETURNING id, balance" as u8*
  );
  if (assertTrue(insSq.sql.equals(expInsSq)) != 0) return 1;
  if (assertEqual(insSq.params.len, 3 as isize) != 0) return 2;

  let insPg = insBuilder.buildFor(SqlDialect.Postgres);
  let expInsPg = s(
    "INSERT INTO accounts (id, balance, active) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET balance = EXCLUDED.balance, active = EXCLUDED.active RETURNING id, balance" as u8*
  );
  if (assertTrue(insPg.sql.equals(expInsPg)) != 0) return 3;
  if (assertEqual(insPg.params.len, 3 as isize) != 0) return 4;

  // Insert with ON CONFLICT DO NOTHING
  let insNothing = new InsertBuilder(s("tags" as u8*))
    .setDb(s("name" as u8*), DbValue.Text(s("vip" as u8*)))
    .onConflictDoNothing(s("name" as u8*))
    .buildFor(SqlDialect.Postgres);
  if (assertTrue(insNothing.sql.equals(s("INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING" as u8*))) != 0) return 5;

  // UpdateBuilder with setDb, whereDb, returning
  let updBuilder = new UpdateBuilder(s("accounts" as u8*))
    .setDb(s("balance" as u8*), DbValue.Int(9000))
    .setDb(s("active" as u8*), DbValue.Bool(false))
    .whereDb(s("id" as u8*), s("=" as u8*), DbValue.Int(101))
    .returning(s("id" as u8*));

  let updSq = updBuilder.buildFor(SqlDialect.Sqlite);
  if (assertTrue(updSq.sql.equals(s("UPDATE accounts SET balance = ?, active = ? WHERE id = ? RETURNING id" as u8*))) != 0) return 6;

  let updPg = updBuilder.buildFor(SqlDialect.Postgres);
  if (assertTrue(updPg.sql.equals(s("UPDATE accounts SET balance = $1, active = $2 WHERE id = $3 RETURNING id" as u8*))) != 0) return 7;

  // DeleteBuilder with whereEq, whereDb, whereNull, returning
  let delBuilder = new DeleteBuilder(s("sessions" as u8*))
    .whereEq(s("tenant_id" as u8*), dbValueToSqlite(DbValue.Text(s("t-01" as u8*))))
    .whereDb(s("expires_at" as u8*), s("<" as u8*), DbValue.Int(1700000000))
    .whereNull(s("revoked_at" as u8*))
    .returning(s("id" as u8*));

  let delSq = delBuilder.buildFor(SqlDialect.Sqlite);
  if (assertTrue(delSq.sql.equals(s("DELETE FROM sessions WHERE tenant_id = ? AND expires_at < ? AND revoked_at IS NULL RETURNING id" as u8*))) != 0) return 8;
  if (assertEqual(delSq.params.len, 2 as isize) != 0) return 9;

  let delPg = delBuilder.buildFor(SqlDialect.Postgres);
  if (assertTrue(delPg.sql.equals(s("DELETE FROM sessions WHERE tenant_id = $1 AND expires_at < $2 AND revoked_at IS NULL RETURNING id" as u8*))) != 0) return 10;
  if (assertEqual(delPg.params.len, 2 as isize) != 0) return 11;
  return 0;
}

export function test_db_row_from_pg_row_and_typed_accessors(): i32 {
  arenaInit(16);

  let cols = new Vector<PgColumnDesc>(7);
  cols.push(PgColumnDesc.new(s("id" as u8*), 0, 1, 20, 8, -1, 0));         // int8
  cols.push(PgColumnDesc.new(s("active" as u8*), 0, 2, 16, 1, -1, 0));     // bool
  cols.push(PgColumnDesc.new(s("name" as u8*), 0, 3, 25, -1, -1, 0));      // text
  cols.push(PgColumnDesc.new(s("note" as u8*), 0, 4, 25, -1, -1, 0));      // text (NULL)
  cols.push(PgColumnDesc.new(s("price_dec" as u8*), 0, 5, 1700, -1, -1, 0)); // numeric
  cols.push(PgColumnDesc.new(s("price_minor" as u8*), 0, 6, 20, 8, -1, 0));  // int8 minor units
  cols.push(PgColumnDesc.new(s("score" as u8*), 0, 7, 701, 8, -1, 0));     // float8

  let cells = new Vector<PgCell>(7);
  cells.push(PgCell.new(false, s("42" as u8*)));
  cells.push(PgCell.new(false, s("t" as u8*)));
  cells.push(PgCell.new(false, s("Acme Corp" as u8*)));
  cells.push(PgCell.new(true, String.new(0, 0)));
  cells.push(PgCell.new(false, s("12.34" as u8*)));
  cells.push(PgCell.new(false, s("-505" as u8*)));
  cells.push(PgCell.new(false, s("3.5" as u8*)));

  let pgRow = new PgDataRow(cells);
  let row = DbRow.fromPgRow(cols, pgRow);

  if (assertEqual(row.columnCount(), 7 as isize) != 0) return 1;
  if (assertEqual(row.findColumn(s("name" as u8*)), 2 as isize) != 0) return 2;
  if (assertEqual(row.findColumn(s("missing" as u8*)), -1 as isize) != 0) return 3;
  if (assertFalse(row.isNull(0)) != 0) return 4;
  if (assertTrue(row.isNull(3)) != 0) return 5;

  let id = row.getInt(0) catch (_e) { return 6; };
  if (assertEqual(id, 42 as i64) != 0) return 7;

  let optId = row.getOptInt(0) catch (_e) { return 8; };
  if (assertTrue(optId != null) != 0) return 9;
  let optNullInt = row.getOptInt(3) catch (_e) { return 10; };
  if (assertTrue(optNullInt == null) != 0) return 11;

  let active = row.getBool(1) catch (_e) { return 12; };
  if (assertTrue(active) != 0) return 13;

  let name = row.getText(2) catch (_e) { return 14; };
  if (assertTrue(name.equals(s("Acme Corp" as u8*))) != 0) return 15;

  let optNote = row.getOptText(3) catch (_e) { return 16; };
  if (assertTrue(optNote == null) != 0) return 17;

  let mDec = row.getMoney(4, Currency.USD) catch (_e) { return 18; };
  if (assertTrue(mDec.equalsMoney(Money.new(1234, Currency.USD))) != 0) return 19;

  let mInt = row.getMoney(5, Currency.SAR) catch (_e) { return 20; };
  if (assertTrue(mInt.equalsMoney(Money.new(-505, Currency.SAR))) != 0) return 21;

  let score = row.getFloat(6) catch (_e) { return 22; };
  if (assertTrue(score == 3.5) != 0) return 23;

  // Named column lookups
  let idByName = row.getIntByName(s("id" as u8*)) catch (_e) { return 24; };
  if (assertEqual(idByName, 42 as i64) != 0) return 25;

  let nameByName = row.getTextByName(s("name" as u8*)) catch (_e) { return 26; };
  if (assertTrue(nameByName.equals(s("Acme Corp" as u8*))) != 0) return 27;

  let noteByName = row.getOptTextByName(s("note" as u8*)) catch (_e) { return 28; };
  if (assertTrue(noteByName == null) != 0) return 29;

  let activeByName = row.getBoolByName(s("active" as u8*)) catch (_e) { return 30; };
  if (assertTrue(activeByName) != 0) return 31;

  // Missing column throws NotFound
  let notFoundKind: i32 = -1;
  let _missing = row.getIntByName(s("does_not_exist" as u8*)) catch (e) {
    notFoundKind = e.kind;
  };
  if (assertEqual(notFoundKind, ErrorKind.NotFound as i32) != 0) return 32;

  // SqliteValue conversion round-trips (without importing SqliteValue directly)
  let bTrue = dbValueFromSqlite(dbValueToSqlite(DbValue.Bool(true)));
  switch (bTrue) {
    DbValue.Int(v) => { if (assertEqual(v, 1 as i64) != 0) return 33; }
    _ => { return 34; }
  }
  let bFalse = dbValueFromSqlite(dbValueToSqlite(DbValue.Bool(false)));
  switch (bFalse) {
    DbValue.Int(v) => { if (assertEqual(v, 0 as i64) != 0) return 35; }
    _ => { return 36; }
  }
  let rawBytes = new ByteBuffer(4);
  rawBytes.writeString("abc" as u8*);
  let asText = dbValueFromSqlite(dbValueToSqlite(DbValue.Bytes(rawBytes)));
  switch (asText) {
    DbValue.Text(t) => { if (assertTrue(t.equals(s("abc" as u8*))) != 0) return 37; }
    _ => { return 38; }
  }
  let roundInt = dbValueFromSqlite(dbValueToSqlite(DbValue.Int(77)));
  switch (roundInt) {
    DbValue.Int(v) => { if (assertEqual(v, 77 as i64) != 0) return 39; }
    _ => { return 40; }
  }
  return 0;
}

export function test_pg_ssl_request_and_response_and_executor_tx(): i32 {
  arenaInit(16);

  if (assertEqual(PG_SSL_REQUEST_CODE, 80877103) != 0) return 1;
  if (assertTrue(PgSslMode.Disable != PgSslMode.Require) != 0) return 2;

  let req = pgEncodeSslRequest();
  if (assertEqual(req.len, 8 as isize) != 0) return 3;
  // Exact 8 bytes: 00 00 00 08 04 d2 16 2f
  let b0: i32 = 0;
  let b1: i32 = 0;
  let b2: i32 = 0;
  let b3: i32 = 0;
  let b4: i32 = 0;
  let b5: i32 = 0;
  let b6: i32 = 0;
  let b7: i32 = 0;
  unsafe {
    b0 = req.data[0] as i32;
    b1 = req.data[1] as i32;
    b2 = req.data[2] as i32;
    b3 = req.data[3] as i32;
    b4 = req.data[4] as i32;
    b5 = req.data[5] as i32;
    b6 = req.data[6] as i32;
    b7 = req.data[7] as i32;
  }
  if (assertEqual(b0, 0x00) != 0) return 4;
  if (assertEqual(b1, 0x00) != 0) return 5;
  if (assertEqual(b2, 0x00) != 0) return 6;
  if (assertEqual(b3, 0x08) != 0) return 7;
  if (assertEqual(b4, 0x04) != 0) return 8;
  if (assertEqual(b5, 0xd2) != 0) return 9;
  if (assertEqual(b6, 0x16) != 0) return 10;
  if (assertEqual(b7, 0x2f) != 0) return 11;

  let sslYes = pgParseSslResponseByte(83u8) catch (_e) { return 12; }; // 'S'
  if (assertTrue(sslYes) != 0) return 13;

  let sslNo = pgParseSslResponseByte(78u8) catch (_e) { return 14; }; // 'N'
  if (assertFalse(sslNo) != 0) return 15;

  let badSslKind: i32 = -1;
  let _bad = pgParseSslResponseByte(69u8) catch (e) { // 'E'
    badSslKind = e.kind;
  };
  if (assertEqual(badSslKind, ErrorKind.InvalidInput as i32) != 0) return 16;

  // Verify MockDbExecutor direct methods (without dynamic DbExecutor dispatch pulling SqliteDbExecutor in WASM)
  let exec = new MockDbExecutor();
  if (assertTrue(exec.dialect() == SqlDialect.Postgres) != 0) return 17;
  exec.beginTx() catch (_e) { return 18; };
  exec.commitTx() catch (_e) { return 19; };
  exec.rollbackTx() catch (_e) { return 20; };
  if (assertEqual(exec.txBegan, 1) != 0) return 21;
  if (assertEqual(exec.txCommitted, 1) != 0) return 22;
  if (assertEqual(exec.txRolledBack, 1) != 0) return 23;
  return 0;
}
