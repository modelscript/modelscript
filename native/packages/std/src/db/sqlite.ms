// SPDX-License-Identifier: AGPL-3.0-or-later
// High-level safe SQLite3 wrapper (`@modelscript/std/db/sqlite`).
import { Closeable } from "@modelscript/std/core/closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { allocUninit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  SQLITE_DONE,
  SQLITE_FLOAT,
  SQLITE_INTEGER,
  SQLITE_NULL,
  SQLITE_OK,
  SQLITE_OPEN_CREATE,
  SQLITE_OPEN_MEMORY,
  SQLITE_OPEN_READWRITE,
  SQLITE_ROW,
  SQLITE_TEXT,
  SQLITE_TRANSIENT,
  SqliteFfi,
  loadSqliteFfi,
  sqliteBindDouble,
  sqliteBindInt64,
  sqliteBindNull,
  sqliteBindText,
  sqliteChanges,
  sqliteCloseV2,
  sqliteColumnCount,
  sqliteColumnDouble,
  sqliteColumnInt64,
  sqliteColumnText,
  sqliteColumnType,
  sqliteErrmsg,
  sqliteExec,
  sqliteFinalize,
  sqliteOpenV2,
  sqlitePrepareV2,
  sqliteReset,
  sqliteStep,
} from "./sqlite-ffi";
import { DbExecutor, DbRow, DbValue, SqlDialect, dbValueFromSqlite, dbValueToSqlite } from "./value";

// Dynamic SQLite cell value.
export enum SqliteValue {
  Null,
  Int(i64),
  Float(f64),
  Text(String),
}

// Single row returned by `SqliteStatement.queryAll()`.
export class SqliteRow {
  columns: Vector<SqliteValue>;

  constructor(columns: Vector<SqliteValue>) {
    this.columns = columns;
  }

  columnCount(): isize {
    return this.columns.len;
  }

  get(index: isize): SqliteValue {
    return this.columns.get(index);
  }
}

// Schema migration descriptor applied sequentially by `SqliteDatabase.applyMigrations`.
export struct Migration {
  version: i32;
  sql: String;

  new(version: i32, sql: String): Migration {
    return Migration { version: version, sql: sql };
  }
}

function toCString(s: String): usize {
  let n = s.len if s.len > 0 else 0;
  let dst = allocUninit((n + 1) as usize);
  if (n > 0) {
    copyBytes(dst, s.data as usize, n as usize);
  }
  unsafe {
    (dst as u8*)[n] = 0u8;
  }
  return dst;
}

function copyOwnedString(src: String): String {
  let n = src.len if src.len > 0 else 0;
  if (n <= 0) return String.new(0, 0);
  let dst = allocUninit(n as usize);
  copyBytes(dst, src.data as usize, n as usize);
  return String.new(dst, n);
}

function sqliteErrorFromHandle(dbHandle: usize, rc: i32, fallback: u8*): Error {
  let msgPtr = sqliteErrmsg(dbHandle);
  if (msgPtr != (0 as usize)) {
    let raw = String.fromCString(msgPtr);
    if (!raw.isEmpty()) {
      return Error.withMessage(ErrorKind.Other, rc, copyOwnedString(raw));
    }
  }
  return Error.withMessage(ErrorKind.Other, rc, String.fromCString(fallback as usize));
}

export class SqliteStatement implements Closeable {
  private dbHandle: usize;
  private stmtHandle: usize;
  private closed: bool;

  constructor(dbHandle: usize, stmtHandle: usize) {
    this.dbHandle = dbHandle;
    this.stmtHandle = stmtHandle;
    this.closed = stmtHandle == (0 as usize);
  }

  close(): void {
    this.dispose();
  }

  dispose(): void {
    if (!this.closed && this.stmtHandle != (0 as usize)) {
      let _rc = sqliteFinalize(this.stmtHandle);
      this.stmtHandle = 0 as usize;
    }
    this.closed = true;
  }

  isOpen(): bool {
    return !this.closed && this.stmtHandle != (0 as usize);
  }

  private ensureOpen(): void throws Error {
    if (!this.isOpen()) {
      throw Error.withMessage(ErrorKind.InvalidDescriptor, 0, String.fromCString("sqlite3: statement is closed" as usize));
    }
  }

  bindInt(index: i32, value: i64): void throws Error {
    this.ensureOpen();
    let rc = sqliteBindInt64(this.stmtHandle, index, value);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_bind_int64 failed" as u8*);
    }
  }

  bindFloat(index: i32, value: f64): void throws Error {
    this.ensureOpen();
    let rc = sqliteBindDouble(this.stmtHandle, index, value);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_bind_double failed" as u8*);
    }
  }

  bindText(index: i32, value: String): void throws Error {
    this.ensureOpen();
    let ptr = value.data as usize;
    let n = value.len if value.len > 0 else 0;
    let rc = sqliteBindText(this.stmtHandle, index, ptr, n as i32, SQLITE_TRANSIENT);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_bind_text failed" as u8*);
    }
  }

  bindNull(index: i32): void throws Error {
    this.ensureOpen();
    let rc = sqliteBindNull(this.stmtHandle, index);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_bind_null failed" as u8*);
    }
  }

  bindValue(index: i32, value: SqliteValue): void throws Error {
    switch (value) {
      SqliteValue.Null => { this.bindNull(index); }
      SqliteValue.Int(v) => { this.bindInt(index, v); }
      SqliteValue.Float(v) => { this.bindFloat(index, v); }
      SqliteValue.Text(s) => { this.bindText(index, s); }
    }
  }

  bindAll(params: Vector<SqliteValue>): void throws Error {
    for (let i: isize = 0; i < params.len; i += 1) {
      this.bindValue((i + 1) as i32, params.get(i));
    }
  }

  // Advances to the next row. Returns `true` for `SQLITE_ROW`, `false` for `SQLITE_DONE`.
  step(): bool throws Error {
    this.ensureOpen();
    let rc = sqliteStep(this.stmtHandle);
    if (rc == SQLITE_ROW) return true;
    if (rc == SQLITE_DONE) return false;
    throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_step failed" as u8*);
  }

  reset(): void throws Error {
    this.ensureOpen();
    let rc = sqliteReset(this.stmtHandle);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.dbHandle, rc, "sqlite3_reset failed" as u8*);
    }
  }

  private readCurrentRow(): SqliteRow {
    let count = sqliteColumnCount(this.stmtHandle);
    let cols = new Vector<SqliteValue>(count as isize);
    for (let i: i32 = 0; i < count; i += 1) {
      let colTy = sqliteColumnType(this.stmtHandle, i);
      if (colTy == SQLITE_INTEGER) {
        cols.push(SqliteValue.Int(sqliteColumnInt64(this.stmtHandle, i)));
      } else if (colTy == SQLITE_FLOAT) {
        cols.push(SqliteValue.Float(sqliteColumnDouble(this.stmtHandle, i)));
      } else if (colTy == SQLITE_TEXT) {
        let ptr = sqliteColumnText(this.stmtHandle, i);
        if (ptr == (0 as usize)) {
          cols.push(SqliteValue.Text(String.new(0, 0)));
        } else {
          cols.push(SqliteValue.Text(copyOwnedString(String.fromCString(ptr))));
        }
      } else {
        cols.push(SqliteValue.Null);
      }
    }
    return new SqliteRow(cols);
  }

  queryAll(): Vector<SqliteRow> throws Error {
    this.ensureOpen();
    let rows = new Vector<SqliteRow>(8);
    while (this.step()) {
      rows.push(this.readCurrentRow());
    }
    return rows;
  }
}

export class SqliteDatabase implements Closeable {
  private handle: usize;
  private ffi: SqliteFfi;
  private closed: bool;

  constructor(handle: usize, ffi: SqliteFfi) {
    this.handle = handle;
    this.ffi = ffi;
    this.closed = handle == (0 as usize);
  }

  close(): void {
    this.dispose();
  }

  dispose(): void {
    if (!this.closed && this.handle != (0 as usize)) {
      let _rc = sqliteCloseV2(this.handle);
      this.handle = 0 as usize;
    }
    this.ffi.close();
    this.closed = true;
  }

  isOpen(): bool {
    return !this.closed && this.handle != (0 as usize);
  }

  private ensureOpen(): void throws Error {
    if (!this.isOpen()) {
      throw Error.withMessage(ErrorKind.InvalidDescriptor, 0, String.fromCString("sqlite3: database is closed" as usize));
    }
  }

  private static openWithFlags(path: String, flags: i32): SqliteDatabase throws Error {
    let ffi = loadSqliteFfi();
    let cPath = toCString(path);
    let outPtr = allocUninit(sizeof(usize));
    unsafe {
      (outPtr as usize*)[0] = 0 as usize;
    }
    let rc = sqliteOpenV2(cPath, outPtr, flags, 0 as usize);
    let dbHandle: usize = 0 as usize;
    unsafe {
      dbHandle = (outPtr as usize*)[0];
    }
    if (rc != SQLITE_OK || dbHandle == (0 as usize)) {
      let err = sqliteErrorFromHandle(dbHandle, rc, "sqlite3_open_v2 failed" as u8*);
      if (dbHandle != (0 as usize)) {
        let _closeRc = sqliteCloseV2(dbHandle);
      }
      ffi.close();
      throw err;
    }
    return new SqliteDatabase(dbHandle, ffi);
  }

  static open(path: String): SqliteDatabase throws Error {
    return SqliteDatabase.openWithFlags(path, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
  }

  static openMemory(): SqliteDatabase throws Error {
    return SqliteDatabase.openWithFlags(
      String.fromCString(":memory:" as usize),
      SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_MEMORY
    );
  }

  enableWal(): void throws Error {
    this.exec(String.fromCString("PRAGMA journal_mode=WAL;" as usize));
  }

  setBusyTimeout(ms: i32): void throws Error {
    let buf = new ByteBuffer(32);
    buf.writeString("PRAGMA busy_timeout=" as u8*);
    buf.writeDecimalI32(ms);
    buf.writeByte(59); // ';'
    this.exec(buf.toView());
  }

  configureServerDefaults(busyTimeoutMs: i32): void throws Error {
    this.enableWal();
    this.exec(String.fromCString("PRAGMA synchronous=NORMAL;" as usize));
    this.exec(String.fromCString("PRAGMA foreign_keys=ON;" as usize));
    this.setBusyTimeout(busyTimeoutMs);
  }

  exec(sql: String): void throws Error {
    this.ensureOpen();
    let cSql = toCString(sql);
    let rc = sqliteExec(this.handle, cSql, 0 as usize, 0 as usize, 0 as usize);
    if (rc != SQLITE_OK) {
      throw sqliteErrorFromHandle(this.handle, rc, "sqlite3_exec failed" as u8*);
    }
  }

  changes(): i32 throws Error {
    this.ensureOpen();
    return sqliteChanges(this.handle);
  }

  prepare(sql: String): SqliteStatement throws Error {
    this.ensureOpen();
    let outPtr = allocUninit(sizeof(usize));
    unsafe {
      (outPtr as usize*)[0] = 0 as usize;
    }
    let cSql = toCString(sql);
    let rc = sqlitePrepareV2(this.handle, cSql, (sql.len + 1) as i32, outPtr, 0 as usize);
    let stmtHandle: usize = 0 as usize;
    unsafe {
      stmtHandle = (outPtr as usize*)[0];
    }
    if (rc != SQLITE_OK || stmtHandle == (0 as usize)) {
      throw sqliteErrorFromHandle(this.handle, rc, "sqlite3_prepare_v2 failed" as u8*);
    }
    return new SqliteStatement(this.handle, stmtHandle);
  }

  beginTransaction(): void throws Error {
    this.exec(String.fromCString("BEGIN TRANSACTION;" as usize));
  }

  commit(): void throws Error {
    this.exec(String.fromCString("COMMIT;" as usize));
  }

  rollback(): void throws Error {
    this.exec(String.fromCString("ROLLBACK;" as usize));
  }

  runInTransaction(fn: (SqliteDatabase) => bool): bool throws Error {
    this.beginTransaction();
    let shouldCommit = false;
    try {
      shouldCommit = fn(this);
    } catch (e) {
      this.rollback() catch (_rbErr) {};
      throw e;
    }
    if (shouldCommit) {
      this.commit();
      return true;
    }
    this.rollback();
    return false;
  }

  // Creates `_ms_schema_migrations` if needed and applies each unapplied migration in its own transaction.
  // Returns the number of newly applied migrations.
  applyMigrations(migrations: Vector<Migration>): i32 throws Error {
    this.ensureOpen();
    this.exec(String.fromCString("CREATE TABLE IF NOT EXISTS _ms_schema_migrations (version INTEGER PRIMARY KEY NOT NULL);" as usize));
    let applied: i32 = 0;
    for (let i: isize = 0; i < migrations.len; i += 1) {
      let m = migrations.get(i);
      let checkStmt = this.prepare(String.fromCString("SELECT version FROM _ms_schema_migrations WHERE version = ?;" as usize));
      checkStmt.bindInt(1, m.version as i64);
      let alreadyApplied = checkStmt.step();
      checkStmt.dispose();
      if (alreadyApplied) continue;

      this.beginTransaction();
      this.exec(m.sql) catch (e) {
        this.rollback() catch (_rbErr) {};
        throw e;
      };
      let recStmt = this.prepare(String.fromCString("INSERT INTO _ms_schema_migrations (version) VALUES (?);" as usize)) catch (e) {
        this.rollback() catch (_rbErr) {};
        throw e;
      };
      recStmt.bindInt(1, m.version as i64) catch (e) {
        recStmt.dispose();
        this.rollback() catch (_rbErr) {};
        throw e;
      };
      let _done = recStmt.step() catch (e) {
        recStmt.dispose();
        this.rollback() catch (_rbErr) {};
        throw e;
      };
      recStmt.dispose();
      this.commit();
      applied += 1;
    }
    return applied;
  }
}

export function sqliteRowToDbRow(colNames: Vector<String>, row: SqliteRow): DbRow {
  let vals = new Vector<DbValue>(row.columns.len if row.columns.len > 0 else 4);
  for (let i: isize = 0; i < row.columns.len; i += 1) {
    vals.push(dbValueFromSqlite(row.columns.get(i)));
  }
  return new DbRow(colNames, vals);
}

export class SqliteDbExecutor extends DbExecutor implements Closeable {
  private db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  override dialect(): SqlDialect {
    return SqlDialect.Sqlite;
  }

  override execSql(sql: String, params: Vector<DbValue>): i32 throws Error {
    if (params.len <= 0) {
      this.db.exec(sql);
      return this.db.changes();
    }
    let stmt = this.db.prepare(sql);
    let sqParams = new Vector<SqliteValue>(params.len);
    for (let i: isize = 0; i < params.len; i += 1) {
      sqParams.push(dbValueToSqlite(params.get(i)));
    }
    stmt.bindAll(sqParams) catch (e) {
      stmt.dispose();
      throw e;
    };
    while (true) {
      let hasRow = stmt.step() catch (e) {
        stmt.dispose();
        throw e;
      };
      if (!hasRow) break;
    }
    stmt.dispose();
    return this.db.changes();
  }

  override querySql(sql: String, params: Vector<DbValue>): Vector<DbRow> throws Error {
    let stmt = this.db.prepare(sql);
    let sqParams = new Vector<SqliteValue>(params.len);
    for (let i: isize = 0; i < params.len; i += 1) {
      sqParams.push(dbValueToSqlite(params.get(i)));
    }
    stmt.bindAll(sqParams) catch (e) {
      stmt.dispose();
      throw e;
    };
    let rawRows = stmt.queryAll() catch (e) {
      stmt.dispose();
      throw e;
    };
    stmt.dispose();
    let out = new Vector<DbRow>(rawRows.len if rawRows.len > 0 else 4);
    for (let i: isize = 0; i < rawRows.len; i += 1) {
      out.push(sqliteRowToDbRow(new Vector<String>(0), rawRows.get(i)));
    }
    return out;
  }

  override beginTx(): void throws Error {
    this.db.beginTransaction();
  }

  override commitTx(): void throws Error {
    this.db.commit();
  }

  override rollbackTx(): void throws Error {
    this.db.rollback();
  }

  // `SqliteDbExecutor` borrows `db`; callers still own `db.dispose()`.
  close(): void {
    this.release();
  }

  release(): void {}
}
